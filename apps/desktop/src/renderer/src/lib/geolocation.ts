/**
 * 浏览器 Geolocation API 的显式定位封装。
 *
 * 只在用户点击按钮时调用，不在面板打开或共享开始时静默获取。定位返回 WGS-84；
 * 位置卡片、在线地图与腾讯位置服务使用 GCJ-02，这里一并给出转换后的坐标。
 */

export interface DeviceCoordinates {
  latitude: number;
  longitude: number;
}

export interface DeviceLocation {
  wgs84: DeviceCoordinates;
  gcj02: DeviceCoordinates;
}

const PI = Math.PI;
const GCJ_A = 6378245;
const GCJ_EE = 0.006693421622965943;

function outOfChina(latitude: number, longitude: number) {
  return longitude < 72.004 || longitude > 137.8347 || latitude < 0.8293 || latitude > 55.8271;
}

function transformLatitude(x: number, y: number) {
  let result = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  result += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
  result += ((20 * Math.sin(y * PI) + 40 * Math.sin((y / 3) * PI)) * 2) / 3;
  result += ((160 * Math.sin((y / 12) * PI) + 320 * Math.sin((y * PI) / 30)) * 2) / 3;
  return result;
}

function transformLongitude(x: number, y: number) {
  let result = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  result += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3;
  result += ((20 * Math.sin(x * PI) + 40 * Math.sin((x / 3) * PI)) * 2) / 3;
  result += ((150 * Math.sin((x / 12) * PI) + 300 * Math.sin((x / 30) * PI)) * 2) / 3;
  return result;
}

/** WGS-84 → GCJ-02；境外坐标原样返回。 */
export function wgs84ToGcj02(latitude: number, longitude: number): DeviceCoordinates {
  if (outOfChina(latitude, longitude)) return { latitude, longitude };
  let deltaLat = transformLatitude(longitude - 105, latitude - 35);
  let deltaLng = transformLongitude(longitude - 105, latitude - 35);
  const radLat = (latitude / 180) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  deltaLat = (deltaLat * 180) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * PI);
  deltaLng = (deltaLng * 180) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * PI);
  return {
    latitude: latitude + deltaLat,
    longitude: longitude + deltaLng,
  };
}

export function geolocationErrorMessage(cause: unknown) {
  const code =
    cause && typeof cause === 'object' && 'code' in cause ? Number(cause.code) : undefined;
  if (code === 1) return '未授予定位权限，请在系统或浏览器设置中允许定位';
  if (code === 2) return '暂时无法获取当前位置，请检查定位服务或手动选择位置';
  if (code === 3) return '定位超时，请重试或手动选择位置';
  if (cause instanceof Error && cause.message) return cause.message;
  return '定位失败，请手动选择位置';
}

/** 用户主动触发时获取一次当前设备位置。 */
export function getDeviceLocation(): Promise<DeviceLocation> {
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
        resolve({
          wgs84: { latitude, longitude },
          gcj02: wgs84ToGcj02(latitude, longitude),
        });
      },
      (error) => reject(error),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 },
    );
  });
}
