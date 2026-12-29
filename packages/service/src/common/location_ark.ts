/**
 * 位置 ARK 卡片的零 DOM 纯解析逻辑。
 *
 * 选点、收件展示、导出与乐观消息对账共用同一坐标与卡片判据。
 */

export interface LocationPoint {
  lat: number;
  lng: number;
}

export interface LocationArk {
  point: LocationPoint | null;
  name: string;
  address: string;
  jump: string | undefined;
}

/** 选点、收件展示和乐观消息对账共用同一坐标判据。 */
export function locationCoordinate(value: unknown, limit: number): number | null {
  if (typeof value === 'string') {
    const text = value.trim();
    // Number('') 和 Number('0x10') 都是有限数，但不属于卡片的十进制度格式。
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
    value = Number(text);
  }
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit
    ? value
    : null;
}

export function locationPoint(latitude: unknown, longitude: unknown): LocationPoint | null {
  const lat = locationCoordinate(latitude, 90);
  const lng = locationCoordinate(longitude, 180);
  return lat === null || lng === null ? null : { lat, lng };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function field(block: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = block[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function locationLink(block: Record<string, unknown>): string | undefined {
  const link = field(block, 'jumpUrl', 'jump_url', 'qqdocurl', 'url');
  if (!/^https?:\/\//i.test(link)) return undefined;
  try {
    const url = new URL(link);
    return url.username || url.password ? undefined : link;
  } catch {
    return undefined;
  }
}

/** 只使用同一个 meta 块里的位置、文案和链接，不能将另一张卡的地址拼到地图上。 */
export function readLocationArk(card: unknown): LocationArk | undefined {
  if (!isRecord(card) || !isRecord(card.meta)) return undefined;
  const meta = card.meta;
  const view =
    typeof card.view === 'string' && Object.hasOwn(meta, card.view) ? meta[card.view] : null;
  const named = isRecord(meta.LocationShare) ? meta.LocationShare : undefined;
  const isMap = card.app === 'com.tencent.map' || card.view === 'LocationShare';
  // 仅无应用标识的旧卡片需要按坐标推断类型。
  if (card.app && !isMap) return undefined;
  let block = view ?? named ?? Object.values(meta)[0];
  if (isMap && named) block = named;
  else if (isMap && !(isRecord(view) && ('lat' in view || 'lng' in view))) {
    block =
      Object.values(meta).find((item) => isRecord(item) && 'lat' in item && 'lng' in item) ?? block;
  }
  if (!isRecord(block)) return undefined;
  const point = locationPoint(block.lat, block.lng);
  // 明确的位置卡保留地址文本。其他类型的卡片不能因缺失或占位坐标切换成地图。
  if (!isMap && block !== named && (!point || (!point.lat && !point.lng))) return undefined;
  return {
    point,
    name: field(block, 'name', 'title'),
    address: field(block, 'address', 'desc'),
    jump: point ? locationLink(block) : undefined,
  };
}
