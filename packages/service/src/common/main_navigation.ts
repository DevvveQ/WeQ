/**
 * 主导航与左下角菜单四档布局单源（跨端共享偏好）。
 *
 * 四档分区：
 * - `top`（置顶的 / 左栏上半）
 * - `bottom`（置底的 / 左栏下半）
 * - `menu`（收纳进左下角菜单的）
 * - `hidden`（彻底隐藏的）
 *
 * 边界规则：
 * - 菜单按钮（`tools`）唯一固定在左栏最底，不在可配列表中、不可隐藏或移出。
 * - `settings`（设置）可在 `top` / `bottom` / `menu` 三档自由摆放与排序，但不可放入 `hidden`。
 * - 12 个有独立页面的入口支持全部四档（`top` / `bottom` / `menu` / `hidden`）。
 *   其中 `analysis`（「分析与洞察」）收拢定向分析、年度报告、群交集、社交星轨与表情包博物馆；
 *   `calendar`（「时光日历」）融合全会话、指定联系人/群聊与历年同日记忆。
 * - 2 个无独立页面的工具（`announcements` / `assistant`）
 *   严禁放入 `top` / `bottom` 主导航，仅允许 `menu` / `hidden`。
 * - 任务（`tasks`）严禁放入主导航，独立由 `tasksPlacement` 控制三态：
 *   `'menu-expanded'`（菜单内直接展开卡片）/ `'menu-entry'`（菜单工具区入口）/ `'hidden'`（隐藏）。
 */

export const LOCKED_MAIN_NAVIGATION_IDS = ['tools'] as const;
export type LockedMainNavigationId = (typeof LOCKED_MAIN_NAVIGATION_IDS)[number];

export const PAGE_NAVIGATION_IDS = [
  'home',
  'messages',
  'contacts',
  'qzone',
  'channel',
  'mail',
  'collections',
  'dressup',
  'analysis',
  'export',
  'calendar',
  'composition',
] as const;
export type PageNavigationId = (typeof PAGE_NAVIGATION_IDS)[number];

/** 旧版独立一级入口折叠映射：读取历史偏好时平滑归并至新聚合页。 */
const LEGACY_CONSOLIDATED_NAVIGATION_MAP: Readonly<Record<string, PageNavigationId>> = {
  'group-intersection': 'analysis',
  annual: 'analysis',
  'star-orbit': 'analysis',
  'meme-museum': 'analysis',
  'on-this-day': 'calendar',
};
const LEGACY_CONSOLIDATED_IDS = Object.keys(LEGACY_CONSOLIDATED_NAVIGATION_MAP);

function isLegacyConsolidatedNavigationId(value: unknown): value is string {
  return typeof value === 'string' && Object.hasOwn(LEGACY_CONSOLIDATED_NAVIGATION_MAP, value);
}

export const SETTINGS_NAVIGATION_ID = 'settings' as const;
export type SettingsNavigationId = typeof SETTINGS_NAVIGATION_ID;

export const TOOL_NAVIGATION_IDS = ['announcements', 'assistant'] as const;
export type ToolNavigationId = (typeof TOOL_NAVIGATION_IDS)[number];

export const MAIN_NAVIGATION_ITEM_IDS = [
  ...PAGE_NAVIGATION_IDS,
  SETTINGS_NAVIGATION_ID,
  ...TOOL_NAVIGATION_IDS,
] as const;
export type MainNavigationItemId = (typeof MAIN_NAVIGATION_ITEM_IDS)[number];
const MAX_STORED_ZONE_ITEMS = MAIN_NAVIGATION_ITEM_IDS.length + LEGACY_CONSOLIDATED_IDS.length;

/** 兼容旧引用别名 */
export const CUSTOMIZABLE_MAIN_NAVIGATION_IDS = MAIN_NAVIGATION_ITEM_IDS;
export type CustomizableMainNavigationId = MainNavigationItemId;

export type MainNavigationRailId = PageNavigationId | SettingsNavigationId;
export type MainNavigationHideableId = PageNavigationId | ToolNavigationId;

export const MAIN_NAVIGATION_ZONES = ['top', 'bottom', 'menu', 'hidden'] as const;
export type MainNavigationZone = (typeof MAIN_NAVIGATION_ZONES)[number];

export const TASKS_PLACEMENTS = ['menu-expanded', 'menu-entry', 'hidden'] as const;
export type TasksPlacement = (typeof TASKS_PLACEMENTS)[number];

export interface MainNavigationLayout {
  top: MainNavigationRailId[];
  bottom: MainNavigationRailId[];
  menu: MainNavigationItemId[];
  hidden: MainNavigationHideableId[];
  tasksPlacement: TasksPlacement;
}

export const MAIN_NAVIGATION_PRESET_LAYOUTS = {
  balanced: {
    top: ['home', 'messages', 'contacts', 'qzone', 'collections'],
    bottom: ['settings'],
    menu: [
      'channel',
      'mail',
      'dressup',
      'analysis',
      'export',
      'calendar',
      'composition',
      'announcements',
      'assistant',
    ],
    hidden: [],
    tasksPlacement: 'menu-entry',
  },
  qq: {
    top: ['messages', 'contacts', 'qzone', 'channel'],
    bottom: ['mail'],
    menu: [
      'collections',
      'settings',
      'analysis',
      'export',
      'calendar',
      'composition',
      'announcements',
    ],
    hidden: ['home', 'dressup', 'assistant'],
    tasksPlacement: 'menu-entry',
  },
  tg: {
    top: ['messages', 'contacts', 'collections'],
    bottom: ['settings'],
    menu: ['analysis', 'export'],
    hidden: [
      'home',
      'qzone',
      'channel',
      'mail',
      'dressup',
      'calendar',
      'composition',
      'announcements',
      'assistant',
    ],
    tasksPlacement: 'menu-entry',
  },
  dense: {
    top: ['home', 'messages', 'contacts', 'qzone', 'channel', 'mail', 'collections', 'analysis'],
    bottom: ['dressup', 'settings'],
    menu: ['export', 'calendar', 'composition', 'announcements', 'assistant'],
    hidden: [],
    tasksPlacement: 'menu-expanded',
  },
} satisfies Record<'balanced' | 'qq' | 'tg' | 'dense', MainNavigationLayout>;

export const DEFAULT_MAIN_NAVIGATION_LAYOUT: MainNavigationLayout =
  MAIN_NAVIGATION_PRESET_LAYOUTS.balanced;

const PAGE_ID_SET = new Set<string>(PAGE_NAVIGATION_IDS);
const TOOL_ID_SET = new Set<string>(TOOL_NAVIGATION_IDS);
const ALL_ID_SET = new Set<string>(MAIN_NAVIGATION_ITEM_IDS);

const DEFAULT_ZONE_BY_ID = new Map<MainNavigationItemId, MainNavigationZone>([
  ...DEFAULT_MAIN_NAVIGATION_LAYOUT.top.map((id) => [id, 'top'] as const),
  ...DEFAULT_MAIN_NAVIGATION_LAYOUT.bottom.map((id) => [id, 'bottom'] as const),
  ...DEFAULT_MAIN_NAVIGATION_LAYOUT.menu.map((id) => [id, 'menu'] as const),
  ...DEFAULT_MAIN_NAVIGATION_LAYOUT.hidden.map((id) => [id, 'hidden'] as const),
]);

export function isPageNavigationId(value: unknown): value is PageNavigationId {
  return typeof value === 'string' && PAGE_ID_SET.has(value);
}

export function isToolNavigationId(value: unknown): value is ToolNavigationId {
  return typeof value === 'string' && TOOL_ID_SET.has(value);
}

export function isMainNavigationItemId(value: unknown): value is MainNavigationItemId {
  return typeof value === 'string' && ALL_ID_SET.has(value);
}

export const isCustomizableMainNavigationId = isMainNavigationItemId;

export function isTasksPlacement(value: unknown): value is TasksPlacement {
  return typeof value === 'string' && (TASKS_PLACEMENTS as readonly string[]).includes(value);
}

export function allowedZonesForMainNavigationId(
  id: MainNavigationItemId,
): readonly MainNavigationZone[] {
  if (id === SETTINGS_NAVIGATION_ID) return ['top', 'bottom', 'menu'];
  if (isToolNavigationId(id)) return ['menu', 'hidden'];
  return ['top', 'bottom', 'menu', 'hidden'];
}

export function canPlaceInZone(id: MainNavigationItemId, zone: MainNavigationZone): boolean {
  if (zone === 'hidden' && id === SETTINGS_NAVIGATION_ID) return false;
  if ((zone === 'top' || zone === 'bottom') && isToolNavigationId(id)) return false;
  return true;
}

function cloneLayout(layout: MainNavigationLayout): MainNavigationLayout {
  return {
    top: [...layout.top],
    bottom: [...layout.bottom],
    menu: [...layout.menu],
    hidden: [...layout.hidden],
    tasksPlacement: layout.tasksPlacement,
  };
}

/**
 * 校验跨端共享偏好 patch。
 * 严格拒绝越界分区（如工具放进 top/bottom、设置放进 hidden）、未知/锁定 ID 及重复 ID；
 * 同时兼容旧两区格式 `{ rail, workspace }` 与历史已折叠的一级页 ID 以便老用户平滑读库与恢复备份，
 * 实际读取统一走 `normalizeMainNavigationLayout`。
 */
export function isValidMainNavigationLayout(value: unknown): value is MainNavigationLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);

  // 兼容旧两区结构平滑迁入
  if (keys.length === 2 && keys.includes('rail') && keys.includes('workspace')) {
    if (!Array.isArray(record.rail) || !Array.isArray(record.workspace)) return false;
    const seen = new Set<string>();
    for (const list of [record.rail, record.workspace]) {
      if (list.length > MAX_STORED_ZONE_ITEMS) return false;
      for (const item of list) {
        if (
          (!isMainNavigationItemId(item) && !isLegacyConsolidatedNavigationId(item)) ||
          seen.has(item)
        )
          return false;
        seen.add(item);
      }
    }
    return true;
  }

  const allowedKeys = new Set(['top', 'bottom', 'menu', 'hidden', 'tasksPlacement']);
  if (!keys.every((key) => allowedKeys.has(key))) return false;
  if (
    !Array.isArray(record.top) ||
    !Array.isArray(record.bottom) ||
    !Array.isArray(record.menu) ||
    !Array.isArray(record.hidden)
  )
    return false;
  if (record.tasksPlacement !== undefined && !isTasksPlacement(record.tasksPlacement)) return false;

  const seen = new Set<string>();
  const checkZone = (zone: MainNavigationZone, list: unknown[]): boolean => {
    if (list.length > MAX_STORED_ZONE_ITEMS) return false;
    for (const item of list) {
      if (seen.has(String(item))) return false;
      if (isMainNavigationItemId(item)) {
        if (!canPlaceInZone(item, zone)) return false;
        seen.add(item);
        continue;
      }
      if (isLegacyConsolidatedNavigationId(item)) {
        seen.add(item);
        continue;
      }
      return false;
    }
    return true;
  };
  return (
    checkZone('top', record.top) &&
    checkZone('bottom', record.bottom) &&
    checkZone('menu', record.menu) &&
    checkZone('hidden', record.hidden)
  );
}

/**
 * 归一化四档布局：
 * - 支持四档结构、旧两区 `{ rail, workspace }` 迁移与旧 `home.showHome === false` 兼容；
 * - 平滑折叠旧版独立一级项（群交集/年度报告/社交星轨/表情包博物馆 → `analysis`，那年今日 → `calendar`）；
 * - 强制守住边界：工具不进 `top`/`bottom`，`settings` 不进 `hidden`，`tools` 不进任何分区；
 * - 补回升级新增的入口到默认分区末尾，确保全量 15 项唯一完整。
 */
export function normalizeMainNavigationLayout(
  value: unknown,
  options?: { legacyShowHome?: boolean },
): MainNavigationLayout {
  const input =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;

  const applyLegacyShowHome = (layout: MainNavigationLayout): MainNavigationLayout => {
    if (options?.legacyShowHome === false && !layout.hidden.includes('home')) {
      return moveMainNavigationItem(layout, 'home', 'hidden');
    }
    return layout;
  };

  if (!input) {
    return applyLegacyShowHome(cloneLayout(DEFAULT_MAIN_NAVIGATION_LAYOUT));
  }

  const hasFourZones =
    Array.isArray(input.top) ||
    Array.isArray(input.bottom) ||
    Array.isArray(input.menu) ||
    Array.isArray(input.hidden);
  const hasLegacyTwoZones =
    !hasFourZones && (Array.isArray(input.rail) || Array.isArray(input.workspace));

  if (!hasFourZones && !hasLegacyTwoZones) {
    return applyLegacyShowHome(cloneLayout(DEFAULT_MAIN_NAVIGATION_LAYOUT));
  }

  const seen = new Set<MainNavigationItemId>();
  const top: MainNavigationRailId[] = [];
  const bottom: MainNavigationRailId[] = [];
  const menu: MainNavigationItemId[] = [];
  const hidden: MainNavigationHideableId[] = [];

  const pushToZone = (zone: MainNavigationZone, raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const rawItem of raw) {
      // hidden 中的旧折叠项不反向隐藏新聚合页（如旧版无 calendar 一级项但隐藏了 on-this-day）；
      // 仅当原配置显式隐藏了 analysis / calendar 本身时才保留在 hidden。
      if (zone === 'hidden' && isLegacyConsolidatedNavigationId(rawItem)) continue;
      const item = isLegacyConsolidatedNavigationId(rawItem)
        ? LEGACY_CONSOLIDATED_NAVIGATION_MAP[rawItem]
        : rawItem;
      if (!isMainNavigationItemId(item) || seen.has(item)) continue;
      if (!canPlaceInZone(item, zone)) {
        // 越界旧数据安全落回：工具落 menu，设置落 bottom
        seen.add(item);
        if (item === SETTINGS_NAVIGATION_ID) bottom.push(item);
        else menu.push(item);
        continue;
      }
      seen.add(item);
      if (zone === 'top') top.push(item as MainNavigationRailId);
      else if (zone === 'bottom') bottom.push(item as MainNavigationRailId);
      else if (zone === 'menu') menu.push(item);
      else hidden.push(item as MainNavigationHideableId);
    }
  };

  if (hasLegacyTwoZones) {
    // 旧两区数据中消息默认固定在左栏首位，且主页此前由 home.showHome 控制
    if (options?.legacyShowHome === false) {
      seen.add('home');
      hidden.push('home');
    } else {
      seen.add('home');
      top.push('home');
    }
    seen.add('messages');
    top.push('messages');
    pushToZone('top', input.rail);
    pushToZone('menu', input.workspace);
    if (!seen.has('settings')) {
      seen.add('settings');
      bottom.push('settings');
    }
  } else {
    pushToZone('top', input.top);
    pushToZone('bottom', input.bottom);
    pushToZone('menu', input.menu);
    pushToZone('hidden', input.hidden);
  }

  for (const id of MAIN_NAVIGATION_ITEM_IDS) {
    if (seen.has(id)) continue;
    const defaultZone = DEFAULT_ZONE_BY_ID.get(id) ?? 'menu';
    seen.add(id);
    if (defaultZone === 'top') top.push(id as MainNavigationRailId);
    else if (defaultZone === 'bottom') bottom.push(id as MainNavigationRailId);
    else if (defaultZone === 'menu') menu.push(id);
    else hidden.push(id as MainNavigationHideableId);
  }

  const tasksPlacement: TasksPlacement = isTasksPlacement(input.tasksPlacement)
    ? input.tasksPlacement
    : DEFAULT_MAIN_NAVIGATION_LAYOUT.tasksPlacement;

  return { top, bottom, menu, hidden, tasksPlacement };
}

export function mainNavigationZoneOf(
  layout: MainNavigationLayout,
  id: MainNavigationItemId,
): MainNavigationZone {
  const normalized = normalizeMainNavigationLayout(layout);
  if (normalized.top.includes(id as MainNavigationRailId)) return 'top';
  if (normalized.bottom.includes(id as MainNavigationRailId)) return 'bottom';
  if (normalized.menu.includes(id)) return 'menu';
  return 'hidden';
}

export function isMainNavigationVisible(
  layout: MainNavigationLayout,
  id: MainNavigationItemId,
): boolean {
  return mainNavigationZoneOf(layout, id) !== 'hidden';
}

/** 获取首个可见的独立页面（用于隐藏当前页/启动页时自动回退；若 12 页全隐藏则回退至设置页）。 */
export function firstVisiblePageView(
  layout: MainNavigationLayout,
): PageNavigationId | SettingsNavigationId {
  const normalized = normalizeMainNavigationLayout(layout);
  for (const id of [...normalized.top, ...normalized.bottom, ...normalized.menu]) {
    if (isPageNavigationId(id)) return id;
  }
  return SETTINGS_NAVIGATION_ID;
}

/** 将入口移动到允许的目标分区及索引（非法分区自动忽略并返回原归一化结果）。 */
export function moveMainNavigationItem(
  layout: MainNavigationLayout,
  id: MainNavigationItemId,
  targetZone: MainNavigationZone,
  targetIndex?: number,
): MainNavigationLayout {
  const normalized = normalizeMainNavigationLayout(layout);
  if (!canPlaceInZone(id, targetZone)) return normalized;
  const top = normalized.top.filter((item) => item !== id);
  const bottom = normalized.bottom.filter((item) => item !== id);
  const menu = normalized.menu.filter((item) => item !== id);
  const hidden = normalized.hidden.filter((item) => item !== id);
  const destination: MainNavigationItemId[] =
    targetZone === 'top'
      ? top
      : targetZone === 'bottom'
        ? bottom
        : targetZone === 'menu'
          ? menu
          : hidden;
  const clampedIndex =
    targetIndex === undefined
      ? destination.length
      : Math.max(0, Math.min(destination.length, targetIndex));
  destination.splice(clampedIndex, 0, id);
  return {
    top,
    bottom,
    menu,
    hidden,
    tasksPlacement: normalized.tasksPlacement,
  };
}

/** 在所属分区内按偏移量移动入口（上移 -1 / 下移 +1 / 拖拽重排）。 */
export function reorderMainNavigationItem(
  layout: MainNavigationLayout,
  zone: MainNavigationZone,
  id: MainNavigationItemId,
  offset: number,
): MainNavigationLayout {
  const normalized = normalizeMainNavigationLayout(layout);
  const list: readonly MainNavigationItemId[] = normalized[zone];
  const index = list.indexOf(id);
  if (index < 0 || offset === 0) return normalized;
  const nextIndex = Math.max(0, Math.min(list.length - 1, index + offset));
  if (nextIndex === index) return normalized;
  return moveMainNavigationItem(normalized, id, zone, nextIndex);
}

/** 快捷在左栏（top/bottom）与菜单（menu）间切换（工具类入口不变）。 */
export function toggleMainNavigationZone(
  layout: MainNavigationLayout,
  id: MainNavigationItemId,
): MainNavigationLayout {
  const normalized = normalizeMainNavigationLayout(layout);
  if (isToolNavigationId(id)) return normalized;
  const current = mainNavigationZoneOf(normalized, id);
  if (current === 'top' || current === 'bottom') {
    return moveMainNavigationItem(normalized, id, 'menu');
  }
  return moveMainNavigationItem(normalized, id, id === SETTINGS_NAVIGATION_ID ? 'bottom' : 'top');
}

export function setTasksPlacement(
  layout: MainNavigationLayout,
  tasksPlacement: TasksPlacement,
): MainNavigationLayout {
  const normalized = normalizeMainNavigationLayout(layout);
  if (!isTasksPlacement(tasksPlacement)) return normalized;
  return { ...normalized, tasksPlacement };
}

export function isMainNavigationLayoutEqual(
  a: MainNavigationLayout,
  b: MainNavigationLayout,
): boolean {
  const left = normalizeMainNavigationLayout(a);
  const right = normalizeMainNavigationLayout(b);
  return JSON.stringify(left) === JSON.stringify(right);
}
