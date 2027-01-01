/**
 * 设备定位的坐标模型与 WGS-84 ↔ GCJ-02 换算（主进程、预加载与渲染层共用）。
 *
 * 浏览器 Geolocation API 返回 WGS-84，腾讯位置服务（IP 定位、逆地理、位置卡片）
 * 使用 GCJ-02；两个入口统一成 {@link DeviceLocation}，调用方按用途取对应坐标。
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

/** GCJ-02 → WGS-84；境外坐标原样返回。迭代反解，精度远高于单次近似。 */
export function gcj02ToWgs84(latitude: number, longitude: number): DeviceCoordinates {
  if (outOfChina(latitude, longitude)) return { latitude, longitude };
  let wgsLat = latitude;
  let wgsLng = longitude;
  for (let index = 0; index < 8; index += 1) {
    const converted = wgs84ToGcj02(wgsLat, wgsLng);
    const deltaLat = converted.latitude - latitude;
    const deltaLng = converted.longitude - longitude;
    wgsLat -= deltaLat;
    wgsLng -= deltaLng;
    if (Math.abs(deltaLat) < 1e-9 && Math.abs(deltaLng) < 1e-9) break;
  }
  return { latitude: wgsLat, longitude: wgsLng };
}

export function deviceLocationFromWgs84(latitude: number, longitude: number): DeviceLocation {
  return {
    wgs84: { latitude, longitude },
    gcj02: wgs84ToGcj02(latitude, longitude),
  };
}

export function deviceLocationFromGcj02(latitude: number, longitude: number): DeviceLocation {
  return {
    wgs84: gcj02ToWgs84(latitude, longitude),
    gcj02: { latitude, longitude },
  };
}
