/**
 * 位置共享地图 —— 多成员头像标记 + 可交互的 slippy map。
 *
 * 与 `locationPicker.tsx` 同源（同一套高德栅格瓦片与 Web Mercator 投影），但那个
 * 组件是「选一个点」的受控输入框（固定 150px 高、视口不可控、单图钉），位置共享
 * 要的是「看一屋子人在哪 + 自己随时能挪」：
 *
 *   - 视口（中心 / 缩放）由外部控制，便于「跟随我」；
 *   - 每个成员一个头像标记，自己高亮；
 *   - 点击地图 = 把自己挪过去（可选）；
 *   - 拖拽平移、滚轮/按钮缩放。
 *
 * CSP：瓦片是纯 `<img>`，`img-src` 已放行 `https://*.is.autonavi.com`。
 * 坐标全程 GCJ-02 —— 瓦片与 QQ 的共享协议是同一套，不需要火星坐标转换。
 */

import { project, unproject } from './locationPicker.shared';
export const MIN_ZOOM = 3;
export const MAX_ZOOM = 18;
/** Web Mercator 纬度上限；超出会让整块地图空掉。 */
const MAX_LAT = 85.05112878;

export type MapView = { lng: number; lat: number; zoom: number };

function wrapLng(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

export function clampView(view: MapView): MapView {
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(view.zoom)));
  const lat = Math.max(-MAX_LAT, Math.min(MAX_LAT, view.lat));
  const lng = wrapLng(view.lng);
  // 三个分量都没变就原样返回，避免调用方拿到新对象触发多余重渲染。
  if (zoom === view.zoom && lat === view.lat && lng === view.lng) return view;
  return { lng, lat, zoom };
}

/**
 * 把一组坐标收进视野：算出让所有点都可见的中心与缩放。
 *
 * `padding` 是给标记留的边距（像素），否则贴边的头像会被裁掉一半。
 * 高德栅格瓦片只接受整数 `z`，因此这里向下取整，确保所有点都留在可视范围内且瓦片不裂。
 */
export function fitView(
  points: Array<{ longitude: number; latitude: number }>,
  size: { width: number; height: number },
  padding = 56,
): MapView | null {
  if (!points.length || size.width <= 0 || size.height <= 0) return null;
  if (points.length === 1) {
    return clampView({
      lng: points[0]!.longitude,
      lat: points[0]!.latitude,
      zoom: 16,
    });
  }
  const usableW = Math.max(1, size.width - padding * 2);
  const usableH = Math.max(1, size.height - padding * 2);
  // 先在最细粒度上投影，再按「需要缩多少」反推 zoom。
  const baseZoom = 18;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    const px = project(point.longitude, point.latitude, baseZoom);
    minX = Math.min(minX, px.x);
    maxX = Math.max(maxX, px.x);
    minY = Math.min(minY, px.y);
    maxY = Math.max(maxY, px.y);
  }
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const zoomX = baseZoom + Math.log2(usableW / spanX);
  const zoomY = baseZoom + Math.log2(usableH / spanY);
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.floor(Math.min(zoomX, zoomY))));
  const center = unproject((minX + maxX) / 2, (minY + maxY) / 2, baseZoom);
  return clampView({ lng: center.lng, lat: center.lat, zoom });
}

const EARTH_RADIUS_METERS = 6_371_000;

/** 两点间的球面距离（米，Haversine 公式）。 */
export function distanceMeters(
  a: { longitude: number; latitude: number },
  b: { longitude: number; latitude: number },
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 人读的距离文案。 */
export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '';
  if (meters < 10) return '不到 10 米';
  if (meters < 1000) return `${Math.round(meters)} 米`;
  if (meters < 100_000) return `${(meters / 1000).toFixed(1)} 公里`;
  return `${Math.round(meters / 1000)} 公里`;
}

/** 上报新鲜度文案。 */
export function formatReportAge(ageSeconds?: number): string {
  if (ageSeconds === undefined || !Number.isFinite(ageSeconds)) return '刚刚更新';
  const secs = Math.max(0, Math.round(ageSeconds));
  if (secs < 5) return '刚刚更新';
  if (secs < 60) return `${secs} 秒前更新`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} 分钟前更新`;
  return '超过 1 小时前';
}

export interface WheelZoomState {
  acc: number;
  lastStepAt: number;
  lastEventAt: number;
}

export function createWheelZoomState(): WheelZoomState {
  return { acc: 0, lastStepAt: 0, lastEventAt: 0 };
}

/** 连续触控板事件的静止重置时间（毫秒）。 */
const WHEEL_IDLE_RESET_MS = 220;
/** 触发单级缩放的最小冷却时间（毫秒），防止触控板惯性一次滑过头。 */
const WHEEL_STEP_COOLDOWN_MS = 90;
/** 普通滚动触发一级缩放的像素阈值（鼠标滚轮单格通常 ≥ 50px，一次即触发）。 */
const WHEEL_THRESHOLD_PX = 48;
/** 触控板双指捏合（ctrlKey=true）通常 deltaY 较小，用更灵敏的阈值。 */
const PINCH_THRESHOLD_PX = 20;

/**
 * 归一化滚轮 / 触控板缩放输入：
 * - 忽略纯横向滚动（`deltaY === 0`）；
 * - 鼠标滚轮单格（`deltaMode === 1` 或大 `deltaY`）立即缩放一级；
 * - 触控板连续细粒度事件累计到阈值后再缩放一级，带方向反转清空与短冷却。
 */
export function stepWheelZoom(
  state: WheelZoomState,
  deltaY: number,
  deltaMode: number,
  ctrlKey: boolean,
  now: number,
): { delta: -1 | 0 | 1; nextState: WheelZoomState } {
  if (!Number.isFinite(deltaY) || deltaY === 0) {
    return { delta: 0, nextState: state };
  }
  const px = deltaMode === 1 ? deltaY * 48 : deltaMode === 2 ? deltaY * 120 : deltaY;
  const idle = state.lastEventAt > 0 && now - state.lastEventAt > WHEEL_IDLE_RESET_MS;
  const reversed = state.acc !== 0 && Math.sign(px) !== Math.sign(state.acc);
  let acc = idle || reversed ? px : state.acc + px;
  const threshold = ctrlKey ? PINCH_THRESHOLD_PX : WHEEL_THRESHOLD_PX;

  if (Math.abs(acc) < threshold) {
    return { delta: 0, nextState: { acc, lastStepAt: state.lastStepAt, lastEventAt: now } };
  }
  if (state.lastStepAt > 0 && now - state.lastStepAt < WHEEL_STEP_COOLDOWN_MS) {
    // 冷却期只封顶累加值，避免惯性结束后还留着残余跳变。
    const capped = Math.sign(acc) * (threshold * 0.5);
    return { delta: 0, nextState: { acc: capped, lastStepAt: state.lastStepAt, lastEventAt: now } };
  }
  const delta: -1 | 1 = acc < 0 ? 1 : -1;
  acc = 0;
  return { delta, nextState: { acc, lastStepAt: now, lastEventAt: now } };
}

export interface PinchPoint {
  x: number;
  y: number;
}

export interface MapPinchSession {
  startDist: number;
  startZoom: number;
  anchorGeo: { lng: number; lat: number };
}

/** 计算双指中点与间距（屏幕/容器坐标均可，只需与后续调用保持同一坐标系）。 */
export function computePinchPair(
  a: PinchPoint,
  b: PinchPoint,
): { midX: number; midY: number; dist: number } {
  return {
    midX: (a.x + b.x) / 2,
    midY: (a.y + b.y) / 2,
    dist: Math.hypot(a.x - b.x, a.y - b.y),
  };
}

/**
 * 双指捏合缩放计算（供高德整数瓦片地图共用）：
 * - 按 `Math.log2(dist / startDist)` 平滑跨整数级切换 `zoom`，
 * - 同时输出相对当前整数 `zoom` 的 `visualScale`（范围约 0.5~2，边界带柔和阻尼），
 * - 并保证起始捏合点 `anchorGeo` 始终贴合当前双指中点 `(offsetX, offsetY)`（相对容器中心）。
 *
 * `commitScaleOne` 为真时按 `visualScale = 1` 解算最终落稳中心（用于松手收口，避免回弹漂移）。
 */
export function computePinchMapView(
  session: MapPinchSession,
  currentDist: number,
  offsetX: number,
  offsetY: number,
  options?: { commitScaleOne?: boolean },
): { view: MapView; visualScale: number } {
  const safeStart = Math.max(1, session.startDist);
  const ratio = Math.max(0.05, currentDist / safeStart);
  const rawContinuousZoom = session.startZoom + Math.log2(ratio);
  const clampedContinuous = Math.max(MIN_ZOOM - 0.35, Math.min(MAX_ZOOM + 0.35, rawContinuousZoom));
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(clampedContinuous)));
  const visualScale = options?.commitScaleOne
    ? 1
    : Math.max(0.5, Math.min(2, 2 ** (clampedContinuous - zoom)));
  const anchorPx = project(session.anchorGeo.lng, session.anchorGeo.lat, zoom);
  const center = unproject(
    anchorPx.x - offsetX / visualScale,
    anchorPx.y - offsetY / visualScale,
    zoom,
  );
  return {
    view: clampView({ lng: center.lng, lat: center.lat, zoom }),
    visualScale,
  };
}
