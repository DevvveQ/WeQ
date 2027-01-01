/**
 * 桌面端设备定位兜底。
 *
 * 渲染层的 `navigator.geolocation` 在 Electron 里依赖 Chromium 的 Google 网络定位
 * 服务：Electron 不再内置 API key，Linux 又没有系统定位提供方，请求会直接以
 * POSITION_UNAVAILABLE 失败。这里在主进程按用户出口 IP 查询腾讯位置服务，
 * 作为浏览器定位失败后的后备；只在用户主动点击定位时调用，不缓存坐标。
 */

import type { DeviceLocationResult } from '../shared/device_location';
import { deviceLocationFromGcj02 } from '../shared/geolocation';
import { getLogger, locateByIp } from '@weq/service';
import { accountIpc } from './window_account_runtime';

const logger = getLogger().child({ scope: 'device-location' });

export async function resolveDeviceLocation(
  provider: () => Promise<{ latitude: number; longitude: number }> = locateByIp,
): Promise<DeviceLocationResult> {
  try {
    const point = await provider();
    if (
      !Number.isFinite(point.latitude) ||
      !Number.isFinite(point.longitude) ||
      (point.latitude === 0 && point.longitude === 0)
    ) {
      return { ok: false, error: '定位坐标无效，请重试或手动选择位置' };
    }
    return { ok: true, location: deviceLocationFromGcj02(point.latitude, point.longitude) };
  } catch (cause) {
    logger.warn('network device location failed', {
      event: 'ip-locate-failed',
      error: cause instanceof Error ? cause.message : String(cause),
    });
    return { ok: false, error: '无法通过网络获取当前位置，请检查网络后重试或手动选择位置' };
  }
}

export function registerDeviceLocationIpc(): void {
  accountIpc.handle('deviceLocation:getCurrent', () => resolveDeviceLocation());
}
