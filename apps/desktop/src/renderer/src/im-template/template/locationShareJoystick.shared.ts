/**
 * 虚拟摇杆与无极速度 —— 拖动改变自己的位置（模拟「走动」）。
 *
 * 只负责「方向 + 强度」与速度映射的纯数学换算，**不含 DOM / 协议逻辑**，方便单测。
 */

/** 快捷速度预设（米/秒）：供滑条下方的快速吸附锚点使用。 */
export const JOYSTICK_SPEEDS = [
  { id: 'walk', label: '步行', metersPerSecond: 1.4 },
  { id: 'run', label: '跑步', metersPerSecond: 4 },
  { id: 'bike', label: '骑行', metersPerSecond: 8 },
  { id: 'car', label: '驾车', metersPerSecond: 22 },
] as const;

/** 无极滑条最小速度（米/秒，约 1.8 km/h 慢走）。 */
export const MIN_JOYSTICK_SPEED = 0.5;
/** 无极滑条最大速度（米/秒，180 km/h 高速）。 */
export const MAX_JOYSTICK_SPEED = 50;
/** 默认速度（米/秒，约 5.0 km/h 步行）。 */
export const DEFAULT_JOYSTICK_SPEED = 1.4;
/** 摇杆中心死区比例：避免手指刚按上轻微抖动就误位移。 */
export const JOYSTICK_DEAD_ZONE = 0.08;

const SPEED_LOG_SPAN = Math.log(MAX_JOYSTICK_SPEED / MIN_JOYSTICK_SPEED);

/** 把速度夹在合法无极区间内，非法输入回落默认步行速度。 */
export function clampJoystickSpeed(metersPerSecond: number): number {
  if (!Number.isFinite(metersPerSecond)) return DEFAULT_JOYSTICK_SPEED;
  return Math.max(MIN_JOYSTICK_SPEED, Math.min(MAX_JOYSTICK_SPEED, metersPerSecond));
}

/** 速度（m/s）→ 对数滑条进度 `[0, 1]`，让低速步行区与高速驾车区同样细腻可调。 */
export function speedToSlider(metersPerSecond: number): number {
  const clamped = clampJoystickSpeed(metersPerSecond);
  return Math.max(0, Math.min(1, Math.log(clamped / MIN_JOYSTICK_SPEED) / SPEED_LOG_SPAN));
}

/** 对数滑条进度 `[0, 1]` → 速度（m/s），保留三位小数确保 1000 步低速微调严格单调不卡死。 */
export function sliderToSpeed(progress: number): number {
  const t = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  const raw = MIN_JOYSTICK_SPEED * Math.exp(t * SPEED_LOG_SPAN);
  return clampJoystickSpeed(Math.round(raw * 1000) / 1000);
}

/** 速度可读文案（km/h + m/s + 场景语义标签）。 */
export function describeJoystickSpeed(metersPerSecond: number): {
  kmhText: string;
  mpsText: string;
  label: string;
} {
  const speed = clampJoystickSpeed(metersPerSecond);
  const kmh = speed * 3.6;
  const kmhText = kmh < 10 ? `${kmh.toFixed(1)} km/h` : `${Math.round(kmh)} km/h`;
  const mpsText = `${speed < 10 ? speed.toFixed(1) : Math.round(speed)} m/s`;
  const label =
    speed < 1.0
      ? '慢走'
      : speed < 2.4
        ? '步行'
        : speed < 5.5
          ? '跑步'
          : speed < 12
            ? '骑行'
            : speed < 33
              ? '驾车'
              : '高速';
  return { kmhText, mpsText, label };
}

/**
 * 把指针相对摇杆中心的像素位移换算为归一化方向向量（模长 0..1）。
 *
 * - 死区内归零，防止轻触抖动；
 * - 超过半径任意距离均稳定夹在单位圆上，保持精准方向不跳变；
 * - 轻度缓启动曲线让小幅度轻推更易微调，满推仍为 1.0。
 */
export function computeJoystickVector(
  dxPx: number,
  dyPx: number,
  radiusPx: number,
  deadZone = JOYSTICK_DEAD_ZONE,
): { x: number; y: number } {
  if (
    !Number.isFinite(dxPx) ||
    !Number.isFinite(dyPx) ||
    !Number.isFinite(radiusPx) ||
    radiusPx <= 0
  ) {
    return { x: 0, y: 0 };
  }
  const distPx = Math.hypot(dxPx, dyPx);
  if (distPx === 0) return { x: 0, y: 0 };
  const normalized = distPx / radiusPx;
  const safeDeadZone = Math.max(0, Math.min(0.5, deadZone));
  if (normalized <= safeDeadZone) return { x: 0, y: 0 };
  const linear = Math.min(1, (normalized - safeDeadZone) / (1 - safeDeadZone));
  const magnitude = linear * (0.45 + 0.55 * linear);
  return {
    x: (dxPx / distPx) * magnitude,
    y: (dyPx / distPx) * magnitude,
  };
}

/**
 * 经纬度按「米」偏移。
 *
 * 纬度每度约 111320 米；经度随纬度收缩（乘 cos）。这是**球面近似**，在几公里的
 * 尺度上与真实距离的误差可以忽略，且不需要引入大地测量库。
 */
export function offsetLatLng(
  latitude: number,
  longitude: number,
  northMeters: number,
  eastMeters: number,
): { latitude: number; longitude: number } {
  const latRad = (latitude * Math.PI) / 180;
  const nextLat = latitude + northMeters / 111320;
  const cos = Math.cos(latRad);
  // 极点附近 cos 趋近 0，经度会爆炸 —— 夹一个下限（约 ±89.99°）。
  const nextLng = longitude + eastMeters / (111320 * Math.max(0.0001, Math.abs(cos)));
  return {
    latitude: Math.max(-85, Math.min(85, nextLat)),
    longitude: ((((nextLng + 180) % 360) + 360) % 360) - 180,
  };
}
