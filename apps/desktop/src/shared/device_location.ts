import type { DeviceLocation } from './geolocation';

/** 主进程设备定位（Electron 无浏览器网络定位能力时使用）的返回结果。 */
export type DeviceLocationResult =
  | { ok: true; location: DeviceLocation }
  | { ok: false; error: string };

export interface DeviceLocationBridge {
  getCurrent(): Promise<DeviceLocationResult>;
}
