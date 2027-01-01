/**
 * 主导航与左下角菜单工具区布局单源（跨端共享偏好）。
 *
 * - 锁定入口（消息、设置、菜单）不可移除或移出原位，防止用户误操作弄丢核心入口。
 * - 其余入口支持自由放在「左栏（rail）」或左下角「菜单 → 工具区（workspace）」并调整顺序。
 * - 默认左栏保持精干：低频页（个性装扮、群交集、年度报告）与 3 个新独立页默认收进菜单工具区。
 */

export const LOCKED_MAIN_NAVIGATION_IDS = ['messages', 'settings', 'menu'] as const;
export type LockedMainNavigationId = (typeof LOCKED_MAIN_NAVIGATION_IDS)[number];

export const CUSTOMIZABLE_MAIN_NAVIGATION_IDS = [
  'contacts',
  'qzone',
  'channel',
  'mail',
  'collections',
  'analysis',
  'export',
  'composition',
  'dressup',
  'group-intersection',
  'annual',
  'star-orbit',
  'meme-museum',
  'on-this-day',
] as const;

export type CustomizableMainNavigationId = (typeof CUSTOMIZABLE_MAIN_NAVIGATION_IDS)[number];
export type MainNavigationZone = 'rail' | 'workspace';

export interface MainNavigationLayout {
  rail: CustomizableMainNavigationId[];
  workspace: CustomizableMainNavigationId[];
}

export const DEFAULT_MAIN_NAVIGATION_LAYOUT: MainNavigationLayout = {
  rail: ['contacts', 'qzone', 'channel', 'mail', 'collections'],
  workspace: [
    'analysis',
    'export',
    'composition',
    'dressup',
    'group-intersection',
    'annual',
    'star-orbit',
    'meme-museum',
    'on-this-day',
  ],
};

const CUSTOMIZABLE_SET = new Set<string>(CUSTOMIZABLE_MAIN_NAVIGATION_IDS);
const DEFAULT_ZONE_BY_ID = new Map<CustomizableMainNavigationId, MainNavigationZone>([
  ...DEFAULT_MAIN_NAVIGATION_LAYOUT.rail.map((id) => [id, 'rail'] as const),
  ...DEFAULT_MAIN_NAVIGATION_LAYOUT.workspace.map((id) => [id, 'workspace'] as const),
]);

export function isCustomizableMainNavigationId(
  value: unknown,
): value is CustomizableMainNavigationId {
  return typeof value === 'string' && CUSTOMIZABLE_SET.has(value);
}

/** 校验跨端共享偏好 patch（允许旧端缺少新版本新增入口，读取时由 normalize 补齐）。 */
export function isValidMainNavigationLayout(value: unknown): value is MainNavigationLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('rail') || !keys.includes('workspace')) return false;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.rail) || !Array.isArray(record.workspace)) return false;
  const seen = new Set<string>();
  for (const list of [record.rail, record.workspace]) {
    if (list.length > CUSTOMIZABLE_MAIN_NAVIGATION_IDS.length) return false;
    for (const item of list) {
      if (!isCustomizableMainNavigationId(item) || seen.has(item)) return false;
      seen.add(item);
    }
  }
  return true;
}

/**
 * 归一化布局：去重、忽略未知或锁定项，并将当前版本新增但未出现在旧偏好里的入口
 * 自动补回其默认分区末尾，确保升级后不会丢失入口。
 */
export function normalizeMainNavigationLayout(value: unknown): MainNavigationLayout {
  const input =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (!input || (!Array.isArray(input.rail) && !Array.isArray(input.workspace))) {
    return {
      rail: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.rail],
      workspace: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.workspace],
    };
  }
  const seen = new Set<CustomizableMainNavigationId>();
  const collect = (raw: unknown): CustomizableMainNavigationId[] => {
    if (!Array.isArray(raw)) return [];
    const result: CustomizableMainNavigationId[] = [];
    for (const item of raw) {
      if (!isCustomizableMainNavigationId(item) || seen.has(item)) continue;
      seen.add(item);
      result.push(item);
    }
    return result;
  };
  const rail = collect(input.rail);
  const workspace = collect(input.workspace);
  for (const id of CUSTOMIZABLE_MAIN_NAVIGATION_IDS) {
    if (seen.has(id)) continue;
    if (DEFAULT_ZONE_BY_ID.get(id) === 'rail') rail.push(id);
    else workspace.push(id);
  }
  return { rail, workspace };
}

export function mainNavigationZoneOf(
  layout: MainNavigationLayout,
  id: CustomizableMainNavigationId,
): MainNavigationZone {
  const normalized = normalizeMainNavigationLayout(layout);
  return normalized.rail.includes(id) ? 'rail' : 'workspace';
}

/** 将入口移动到指定分区和目标索引（省略 targetIndex 时追加到目标分区末尾）。 */
export function moveMainNavigationItem(
  layout: MainNavigationLayout,
  id: CustomizableMainNavigationId,
  targetZone: MainNavigationZone,
  targetIndex?: number,
): MainNavigationLayout {
  const normalized = normalizeMainNavigationLayout(layout);
  const rail = normalized.rail.filter((item) => item !== id);
  const workspace = normalized.workspace.filter((item) => item !== id);
  const destination = targetZone === 'rail' ? rail : workspace;
  const clampedIndex =
    targetIndex === undefined
      ? destination.length
      : Math.max(0, Math.min(destination.length, targetIndex));
  destination.splice(clampedIndex, 0, id);
  return { rail, workspace };
}

/** 在所属分区内按偏移量移动入口（上移 -1 / 下移 +1 / 拖拽重排）。 */
export function reorderMainNavigationItem(
  layout: MainNavigationLayout,
  zone: MainNavigationZone,
  id: CustomizableMainNavigationId,
  offset: number,
): MainNavigationLayout {
  const normalized = normalizeMainNavigationLayout(layout);
  const list = normalized[zone];
  const index = list.indexOf(id);
  if (index < 0 || offset === 0) return normalized;
  const nextIndex = Math.max(0, Math.min(list.length - 1, index + offset));
  if (nextIndex === index) return normalized;
  return moveMainNavigationItem(normalized, id, zone, nextIndex);
}

/** 在左栏与左下角菜单工具区之间一键切换固定状态。 */
export function toggleMainNavigationZone(
  layout: MainNavigationLayout,
  id: CustomizableMainNavigationId,
): MainNavigationLayout {
  const normalized = normalizeMainNavigationLayout(layout);
  const nextZone: MainNavigationZone = normalized.rail.includes(id) ? 'workspace' : 'rail';
  return moveMainNavigationItem(normalized, id, nextZone);
}
