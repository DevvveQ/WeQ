/**
 * 显式定位封装：优先浏览器 Geolocation API，失败时在桌面端回退到主进程网络定位。
 *
 * 只在用户点击按钮时调用，不在面板打开或共享开始时静默获取。浏览器定位返回
 * WGS-84；位置卡片、在线地图与腾讯位置服务使用 GCJ-02，统一在
 * `shared/geolocation` 里换算后给出两套坐标。
 */

import {
  deviceLocationFromWgs84,
  wgs84ToGcj02,
  type DeviceCoordinates,
  type DeviceLocation,
} from '../../../shared/geolocation';

export { wgs84ToGcj02 };
export type { DeviceCoordinates, DeviceLocation };

function geolocationErrorCode(cause: unknown) {
  return cause && typeof cause === 'object' && 'code' in cause ? Number(cause.code) : undefined;
}

export function geolocationErrorMessage(cause: unknown) {
  const code = geolocationErrorCode(cause);
  if (code === 1) return '未授予定位权限，请在系统或浏览器设置中允许定位';
  if (code === 2) return '暂时无法获取当前位置，请检查定位服务或手动选择位置';
  if (code === 3) return '定位超时，请重试或手动选择位置';
  if (cause instanceof Error && cause.message) return cause.message;
  return '定位失败，请手动选择位置';
}

function browserDeviceLocation(): Promise<DeviceLocation> {
  return new Promise((resolve, reject) => {
    if (
      typeof navigator === 'undefined' ||
      !('geolocation' in navigator) ||
      !navigator.geolocation
    ) {
      reject(new Error('当前环境不支持定位，请手动选择位置'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude } = position.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
          reject(new Error('定位坐标无效，请重试或手动选择位置'));
          return;
        }
        resolve(deviceLocationFromWgs84(latitude, longitude));
      },
      (error) => reject(error),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 },
    );
  });
}

async function desktopDeviceLocation(): Promise<DeviceLocation | undefined> {
  const bridge = typeof window === 'undefined' ? undefined : window.weq?.deviceLocation;
  if (!bridge) return undefined;
  const result = await bridge.getCurrent();
  if (!result.ok) throw new Error(result.error);
  return result.location;
}

/** 用户主动触发时获取一次当前设备位置。 */
export async function getDeviceLocation(): Promise<DeviceLocation> {
  try {
    return await browserDeviceLocation();
  } catch (cause) {
    // 明确拒绝授权时尊重用户选择；不支持 / 网络定位不可用则尝试桌面端兜底。
    if (geolocationErrorCode(cause) === 1) throw cause;
    const fallback = await desktopDeviceLocation();
    if (fallback) return fallback;
    throw cause;
  }
}
