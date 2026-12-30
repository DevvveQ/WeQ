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

import { DEFAULT_ZOOM, project, unproject } from './locationPicker.shared';
export const MIN_ZOOM = 3;
export const MAX_ZOOM = 18;
/** Web Mercator 纬度上限；超出会让整块地图空掉。 */
const MAX_LAT = 85.05112878;
/** 瓦片整数级切换迟滞半宽：避免在 z+0.5 临界点轻微抖动时反复拆建瓦片。 */
const TILE_ZOOM_HYSTERESIS = 0.15;
/** 普通纵向滚轮 / 触控板双指滑动每缩放 1 级对应的像素位移。 */
const WHEEL_ZOOM_PX_PER_LEVEL = 240;
/** 触控板双指捏合（ctrlKey=true）每缩放 1 级对应的像素位移。 */
const PINCH_WHEEL_ZOOM_PX_PER_LEVEL = 100;
/** 单次 wheel 事件允许的最大缩放跳变，防止异常大脉冲瞬间飞离视野。 */
const MAX_WHEEL_ZOOM_STEP = 1.5;

export type MapView = { lng: number; lat: number; zoom: number };

function wrapLng(lng: number): number {
  if (lng >= -180 && lng < 180) return lng;
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/**
 * 规整视口坐标与连续缩放级：
 * - `zoom` 允许保留小数（无极缩放），仅夹在 `[MIN_ZOOM, MAX_ZOOM]` 区间；
 * - 真正请求高德栅格瓦片时再通过 {@link resolveTileZoom} 映射到整数 `z`。
 */
export function clampView(view: MapView): MapView {
  const rawZoom = Number.isFinite(view.zoom) ? view.zoom : DEFAULT_ZOOM;
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, rawZoom));
  const lat = Math.max(-MAX_LAT, Math.min(MAX_LAT, view.lat));
  const lng = wrapLng(view.lng);
  // 三个分量都没变就原样返回，避免调用方拿到新对象触发多余重渲染。
  if (zoom === view.zoom && lat === view.lat && lng === view.lng) return view;
  return { lng, lat, zoom };
}

/**
 * 为连续缩放级选择整数瓦片层级 `z`（高德栅格瓦片只接受整数 `z`）。
 *
 * 传入 `currentTileZoom` 时在临界点 `±(0.5 + 0.15)` 外才切换层级，
 * 避免手指或触控板停在半级附近时来回重挂载整屏瓦片。
 */
export function resolveTileZoom(zoom: number, currentTileZoom?: number | null): number {
  const clamped = Math.max(
    MIN_ZOOM,
    Math.min(MAX_ZOOM, Number.isFinite(zoom) ? zoom : DEFAULT_ZOOM),
  );
  if (
    currentTileZoom !== undefined &&
    currentTileZoom !== null &&
    Number.isInteger(currentTileZoom) &&
    currentTileZoom >= MIN_ZOOM &&
    currentTileZoom <= MAX_ZOOM &&
    Math.abs(clamped - currentTileZoom) <= 0.5 + TILE_ZOOM_HYSTERESIS
  ) {
    return currentTileZoom;
  }
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(clamped)));
}

/**
 * 以相对容器中心的屏幕偏移 `(offsetX, offsetY)` 为锚点缩放到 `targetZoom`：
 * 缩放前后该屏幕点对应的地理坐标保持不变。
 */
export function zoomViewAt(
  current: MapView,
  targetZoom: number,
  offsetX = 0,
  offsetY = 0,
): MapView {
  const safe = clampView(current);
  const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
  if (Math.abs(nextZoom - safe.zoom) < 1e-6) return safe;
  if (offsetX === 0 && offsetY === 0) {
    return clampView({ ...safe, zoom: nextZoom });
  }
  const curCenterPx = project(safe.lng, safe.lat, safe.zoom);
  const anchorGeo = unproject(curCenterPx.x + offsetX, curCenterPx.y + offsetY, safe.zoom);
  const nextAnchorPx = project(anchorGeo.lng, anchorGeo.lat, nextZoom);
  const nextCenter = unproject(nextAnchorPx.x - offsetX, nextAnchorPx.y - offsetY, nextZoom);
  return clampView({ lng: nextCenter.lng, lat: nextCenter.lat, zoom: nextZoom });
}

/**
 * 把一组坐标收进视野：算出让所有点都可见的中心与连续缩放级。
 *
 * `padding` 是给标记留的边距（像素），否则贴边的头像会被裁掉一半。
 * 瓦片层级由渲染层通过 {@link resolveTileZoom} 统一取整，这里可直接使用精确连续值。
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
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.min(zoomX, zoomY)));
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

/**
 * 将滚轮 / 触控板 `wheel` 事件的 `deltaY` 换算为连续浮点缩放增量 `dz`：
 * - 忽略非有限值与 `deltaY === 0`；
 * - 触控板双指捏合（`ctrlKey === true`）按更灵敏的比例直接输出细粒度增量；
 * - 触控板双指平滑滚动（`deltaMode === 0`）按像素连续映射，保留系统原生惯性；
 * - 机械鼠标按行/页（`deltaMode === 1/2`）归一化到等效像素并限制单事件最大跨度。
 */
export function computeWheelZoomDelta(deltaY: number, deltaMode: number, ctrlKey: boolean): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  const px = deltaMode === 1 ? deltaY * 40 : deltaMode === 2 ? deltaY * 240 : deltaY;
  const pxPerLevel =
    ctrlKey && deltaMode === 0 ? PINCH_WHEEL_ZOOM_PX_PER_LEVEL : WHEEL_ZOOM_PX_PER_LEVEL;
  const raw = -px / pxPerLevel;
  return Math.max(-MAX_WHEEL_ZOOM_STEP, Math.min(MAX_WHEEL_ZOOM_STEP, raw));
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
 * 双指捏合（及 Safari 触控板 gesture）连续缩放计算：
 * - 直接输出连续浮点 `zoom`（夹在 `[MIN_ZOOM, MAX_ZOOM]`），松手无需归整回弹；
 * - 保持起始捏合点 `anchorGeo` 精准贴合当前双指中点 `(offsetX, offsetY)`（相对容器中心）。
 */
export function computePinchMapView(
  session: MapPinchSession,
  currentDist: number,
  offsetX: number,
  offsetY: number,
): MapView {
  const safeStart = Math.max(1e-4, session.startDist);
  const ratio = Math.max(0.05, currentDist / safeStart);
  const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, session.startZoom + Math.log2(ratio)));
  const anchorPx = project(session.anchorGeo.lng, session.anchorGeo.lat, nextZoom);
  const center = unproject(anchorPx.x - offsetX, anchorPx.y - offsetY, nextZoom);
  return clampView({ lng: center.lng, lat: center.lat, zoom: nextZoom });
}
