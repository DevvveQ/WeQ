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

export function locationPoint(latitude: unknown, longitude: unknown) {
  const lat = locationCoordinate(latitude, 90);
  const lng = locationCoordinate(longitude, 180);
  return lat === null || lng === null ? null : { lat, lng };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function field(block: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = block[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function locationLink(block: Record<string, unknown>) {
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
export function readLocationArk(card: unknown) {
  if (!record(card) || !record(card.meta)) return;
  const meta = card.meta;
  const view =
    typeof card.view === 'string' && Object.hasOwn(meta, card.view) ? meta[card.view] : null;
  const named = record(meta.LocationShare) ? meta.LocationShare : undefined;
  const isMap = card.app === 'com.tencent.map' || card.view === 'LocationShare';
  // 仅无应用标识的旧卡片需要按坐标推断类型。
  if (card.app && !isMap) return;
  let block = view ?? named ?? Object.values(meta)[0];
  if (isMap && named) block = named;
  else if (isMap && !(record(view) && ('lat' in view || 'lng' in view))) {
    block =
      Object.values(meta).find((item) => record(item) && 'lat' in item && 'lng' in item) ?? block;
  }
  if (!record(block)) return;
  const point = locationPoint(block.lat, block.lng);
  // 明确的位置卡保留地址文本。其他类型的卡片不能因缺失或占位坐标切换成地图。
  if (!isMap && block !== named && (!point || (!point.lat && !point.lng))) return;
  return {
    point,
    name: field(block, 'name', 'title'),
    address: field(block, 'address', 'desc'),
    jump: point ? locationLink(block) : undefined,
  };
}
