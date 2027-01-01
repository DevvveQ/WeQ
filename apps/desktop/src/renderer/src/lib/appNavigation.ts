import { NAVIGATION_FEATURES } from '@weq/service/feature-catalog/navigation';
import {
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  isToolNavigationId,
  normalizeMainNavigationLayout,
  type MainNavigationItemId,
  type MainNavigationLayout,
} from '@weq/service/main-navigation';
import { Grid2X2, Hash, House, LayoutGrid, ListTodo, Settings } from 'lucide-react';
import { FEATURE_ICONS } from './featureIcons.shared';
import type { FeatureIcon } from './featureIcons';
import type { MainView } from '../im-template/template/types';
import type {
  AnalysisSubSection,
  AnalysisWorkspaceTab,
} from '../views/analysis/AnalysisWorkspacePage.shared';
import type { CalendarWorkspaceMode } from '../views/calendar/CalendarWorkspacePage.shared';

export type NavigationTool = 'export' | 'analysis' | 'tasks' | 'assistant' | 'backfill';
export type AppNavigationTarget =
  | { kind: 'view'; view: MainView }
  | {
      kind: 'tool';
      tool: NavigationTool;
      analysisSection?: AnalysisSubSection;
      analysisTab?: AnalysisWorkspaceTab;
    }
  | { kind: 'conversation-calendar'; mode?: CalendarWorkspaceMode }
  | { kind: 'setting'; section: 'startup' }
  | { kind: 'dressup' }
  | { kind: 'composition' }
  | { kind: 'announcements' }
  | { kind: 'contact-overview' }
  | { kind: 'contact-notice'; notice: 'friend' | 'group' };
export type NavigationSurface = 'rail' | 'mobile-tabs' | 'mobile-more' | 'workspace' | 'search';
export interface AppNavigationEntry {
  id: string;
  featureId: string;
  label: string;
  icon: FeatureIcon;
  target: AppNavigationTarget;
  workspace?: string;
  keywords: readonly string[];
  placements: Partial<Record<NavigationSurface, number>>;
}

function navigationMetadata(key: keyof typeof NAVIGATION_FEATURES) {
  const { id, label, aliases } = NAVIGATION_FEATURES[key];
  return { featureId: id, label, keywords: aliases };
}

// 共用目录提供名称与检索信息，客户端在这里维护目标、图标和默认版位（对应「实用平衡」预设）。
export const APP_NAVIGATION = {
  announcements: {
    ...navigationMetadata('announcements'),
    icon: FEATURE_ICONS.announcements,
    target: { kind: 'announcements' },
    placements: { 'mobile-more': -1, workspace: 12, search: 18 },
  },
  home: {
    ...navigationMetadata('home'),
    icon: House,
    target: { kind: 'view', view: 'home' },
    placements: { rail: 0, 'mobile-more': 0, search: 0 },
  },
  messages: {
    ...navigationMetadata('messages'),
    icon: FEATURE_ICONS.messages,
    target: { kind: 'view', view: 'messages' },
    placements: { rail: 1, 'mobile-tabs': 0, search: 1 },
  },
  contacts: {
    ...navigationMetadata('contacts'),
    icon: FEATURE_ICONS.contacts,
    target: { kind: 'view', view: 'contacts' },
    placements: { rail: 2, 'mobile-tabs': 1, search: 2 },
  },
  collections: {
    ...navigationMetadata('collections'),
    icon: FEATURE_ICONS.collections,
    target: { kind: 'view', view: 'collections' },
    workspace: 'collections',
    placements: { rail: 4, 'mobile-more': 4, search: 3 },
  },
  qzone: {
    ...navigationMetadata('qzone'),
    icon: FEATURE_ICONS.qzone,
    target: { kind: 'view', view: 'qzone' },
    workspace: 'qzone',
    placements: { rail: 3, 'mobile-more': 1, search: 4 },
  },
  mail: {
    ...navigationMetadata('mail'),
    icon: FEATURE_ICONS.mail,
    target: { kind: 'view', view: 'mail' },
    workspace: 'mail',
    placements: { 'mobile-more': 3, workspace: 1, search: 5 },
  },
  channel: {
    ...navigationMetadata('channel'),
    icon: Hash,
    target: { kind: 'view', view: 'channel' },
    workspace: 'channel',
    placements: { 'mobile-more': 2, workspace: 0, search: 6 },
  },
  'guild-direct': {
    ...navigationMetadata('guild-direct'),
    icon: FEATURE_ICONS.guildDirect,
    target: { kind: 'view', view: 'guild-direct' },
    workspace: 'guild-direct',
    placements: { search: 7 },
  },
  annual: {
    ...navigationMetadata('annual'),
    icon: FEATURE_ICONS.annual,
    target: { kind: 'tool', tool: 'analysis', analysisSection: 'annual' },
    workspace: 'analysis',
    placements: { search: 12 },
  },
  dressup: {
    ...navigationMetadata('dressup'),
    icon: FEATURE_ICONS.dressup,
    target: { kind: 'dressup' },
    workspace: 'dressup',
    placements: { 'mobile-more': 5, workspace: 2, search: 9 },
  },
  tasks: {
    ...navigationMetadata('tasks'),
    icon: ListTodo,
    target: { kind: 'tool', tool: 'tasks' },
    placements: { 'mobile-more': 11, search: 10 },
  },
  assistant: {
    ...navigationMetadata('assistant'),
    icon: FEATURE_ICONS.assistant,
    target: { kind: 'tool', tool: 'assistant' },
    placements: { 'mobile-more': 16, workspace: 13, search: 11 },
  },
  analysis: {
    ...navigationMetadata('analysis'),
    icon: FEATURE_ICONS.analysis,
    target: { kind: 'view', view: 'analysis' },
    workspace: 'analysis',
    placements: { 'mobile-more': 6, workspace: 3, search: 8 },
  },
  export: {
    ...navigationMetadata('export'),
    icon: FEATURE_ICONS.export,
    target: { kind: 'view', view: 'export' },
    workspace: 'export',
    placements: { 'mobile-more': 7, workspace: 4, search: 13 },
  },
  calendar: {
    ...navigationMetadata('calendar'),
    icon: FEATURE_ICONS.calendar,
    target: { kind: 'view', view: 'calendar' },
    workspace: 'calendar',
    placements: { 'mobile-more': 8, workspace: 5, search: 14 },
  },
  composition: {
    ...navigationMetadata('composition'),
    icon: FEATURE_ICONS.composition,
    target: { kind: 'view', view: 'composition' },
    workspace: 'composition',
    placements: { 'mobile-more': 9, workspace: 6, search: 15 },
  },
  backfill: {
    ...navigationMetadata('backfill'),
    icon: FEATURE_ICONS.backfill,
    target: { kind: 'tool', tool: 'backfill' },
    workspace: 'backfill',
    placements: { search: 16 },
  },
  settings: {
    ...navigationMetadata('settings'),
    icon: Settings,
    target: { kind: 'setting', section: 'startup' },
    workspace: 'settings',
    placements: { rail: 5, 'mobile-more': 17 },
  },
  tools: {
    ...navigationMetadata('tools'),
    icon: LayoutGrid,
    target: { kind: 'view', view: 'tools' },
    placements: { rail: 6 },
  },
  more: {
    ...navigationMetadata('more'),
    icon: Grid2X2,
    target: { kind: 'view', view: 'more' },
    placements: { 'mobile-tabs': 2 },
  },
  'friend-notice': {
    ...navigationMetadata('friend-notice'),
    icon: FEATURE_ICONS.friendNotice,
    target: { kind: 'contact-notice', notice: 'friend' },
    placements: { search: 19 },
  },
  'group-notice': {
    ...navigationMetadata('group-notice'),
    icon: FEATURE_ICONS.groupNotice,
    target: { kind: 'contact-notice', notice: 'group' },
    placements: { search: 20 },
  },
  'group-intersection': {
    ...navigationMetadata('group-intersection'),
    icon: FEATURE_ICONS.groupIntersection,
    target: { kind: 'contact-overview' },
    workspace: 'analysis',
    placements: { search: 21 },
  },
  'star-orbit': {
    ...navigationMetadata('star-orbit'),
    icon: FEATURE_ICONS.starOrbit,
    target: { kind: 'tool', tool: 'analysis', analysisSection: 'star-orbit' },
    workspace: 'analysis',
    placements: { search: 22 },
  },
  'meme-museum': {
    ...navigationMetadata('meme-museum'),
    icon: FEATURE_ICONS.memeMuseum,
    target: { kind: 'tool', tool: 'analysis', analysisSection: 'meme-museum' },
    workspace: 'analysis',
    placements: { search: 23 },
  },
  'on-this-day': {
    ...navigationMetadata('on-this-day'),
    icon: FEATURE_ICONS.onThisDay,
    target: { kind: 'conversation-calendar', mode: 'on-this-day' },
    workspace: 'calendar',
    placements: { search: 24 },
  },
} satisfies Record<string, Omit<AppNavigationEntry, 'id'>>;

export type AppNavigationId = keyof typeof APP_NAVIGATION;

function navigationEntryById(id: AppNavigationId): AppNavigationEntry {
  return { id, ...APP_NAVIGATION[id] };
}

/**
 * 解析主导航四档布局：当 `usePreferenceValue('mainNavigationLayout')` 返回未写入时的默认引用时，
 * 才回退应用旧版 `home.showHome === false` 迁移；一旦用户显式保存过四档布局，则以四档布局为唯一真源。
 */
export function resolveMainNavigationLayout(
  raw: MainNavigationLayout | null | undefined,
  legacyShowHome?: boolean,
): MainNavigationLayout {
  return normalizeMainNavigationLayout(raw === DEFAULT_MAIN_NAVIGATION_LAYOUT ? undefined : raw, {
    legacyShowHome,
  });
}

export function railTopEntries(
  layout?: MainNavigationLayout | null,
  showHome = true,
): AppNavigationEntry[] {
  const resolved = layout
    ? normalizeMainNavigationLayout(layout)
    : normalizeMainNavigationLayout(DEFAULT_MAIN_NAVIGATION_LAYOUT, { legacyShowHome: showHome });
  return resolved.top
    .filter((id) => showHome || id !== 'home')
    .map((id) => navigationEntryById(id));
}

export function railBottomEntries(
  layout?: MainNavigationLayout | null,
  showHome = true,
): AppNavigationEntry[] {
  const resolved = layout
    ? normalizeMainNavigationLayout(layout)
    : normalizeMainNavigationLayout(DEFAULT_MAIN_NAVIGATION_LAYOUT, { legacyShowHome: showHome });
  return resolved.bottom
    .filter((id) => showHome || id !== 'home')
    .map((id) => navigationEntryById(id));
}

export function navigationEntries(
  surface: NavigationSurface,
  _developmentDressTools = true,
  showHome = true,
  layout?: MainNavigationLayout | null,
): AppNavigationEntry[] {
  const resolved = layout
    ? normalizeMainNavigationLayout(layout)
    : normalizeMainNavigationLayout(DEFAULT_MAIN_NAVIGATION_LAYOUT, { legacyShowHome: showHome });
  if (surface === 'rail') {
    const ids: AppNavigationId[] = [
      ...resolved.top.filter((id) => showHome || id !== 'home'),
      ...resolved.bottom.filter((id) => showHome || id !== 'home'),
      'tools',
    ];
    return ids.map(navigationEntryById);
  }
  if (surface === 'workspace') {
    return resolved.menu
      .filter((id) => showHome || id !== 'home')
      .map((id: MainNavigationItemId) => navigationEntryById(id));
  }
  const hiddenSet = new Set<string>(resolved.hidden);
  const orderedLayoutIds: MainNavigationItemId[] = [
    ...resolved.top,
    ...resolved.menu,
    ...resolved.bottom,
  ];
  if (surface === 'mobile-tabs') {
    const tabIds = orderedLayoutIds.filter(
      (id): id is 'messages' | 'contacts' =>
        (id === 'messages' || id === 'contacts') && !hiddenSet.has(id),
    );
    return [...tabIds, 'more' as const].map(navigationEntryById);
  }
  if (surface === 'mobile-more') {
    const moreOrder: AppNavigationId[] = [];
    const seen = new Set<string>();
    const pushIfAllowed = (id: AppNavigationId) => {
      if (seen.has(id)) return;
      if (id === 'messages' || id === 'contacts') return;
      if (!showHome && id === 'home') return;
      const placements: Partial<Record<NavigationSurface, number>> = APP_NAVIGATION[id].placements;
      if (placements['mobile-more'] === undefined) return;
      seen.add(id);
      moreOrder.push(id);
    };
    const showTasks = resolved.tasksPlacement !== 'hidden';
    let tasksInserted = false;
    for (const id of orderedLayoutIds) {
      if (showTasks && !tasksInserted && isToolNavigationId(id)) {
        pushIfAllowed('tasks');
        tasksInserted = true;
      }
      pushIfAllowed(id);
    }
    if (showTasks && !tasksInserted) {
      pushIfAllowed('tasks');
    }
    return moreOrder.map(navigationEntryById);
  }
  return Object.entries(APP_NAVIGATION)
    .map(([id, entry]): AppNavigationEntry => ({ id, ...entry }))
    .filter((entry) => entry.placements[surface] !== undefined)
    .filter((entry) => showHome || !(entry.target.kind === 'view' && entry.target.view === 'home'))
    .sort((a, b) => a.placements[surface]! - b.placements[surface]!);
}

export interface AppNavigationActions {
  onViewChange: (view: MainView) => void;
  onOpenCollection: () => void;
  onOpenDressUp: () => void;
  onOpenSettings: () => void;
  onOpenTool: (tool: NavigationTool | 'composition') => void;
  onOpenAnalysisSection?: (section: AnalysisSubSection, tab?: AnalysisWorkspaceTab) => void;
  onOpenNotice: (notice: 'friend' | 'group') => void;
  onOpenContactOverview?: () => void;
  onOpenCalendar?: (mode?: CalendarWorkspaceMode) => void;
  onOpenAnnouncements?: () => void;
}

export function activateNavigation(target: AppNavigationTarget, actions: AppNavigationActions) {
  switch (target.kind) {
    case 'view':
      return target.view === 'collections'
        ? actions.onOpenCollection()
        : actions.onViewChange(target.view);
    case 'dressup':
      return actions.onOpenDressUp();
    case 'setting':
      return actions.onOpenSettings();
    case 'tool':
      if (target.tool === 'analysis' && target.analysisSection && actions.onOpenAnalysisSection) {
        return actions.onOpenAnalysisSection(target.analysisSection, target.analysisTab);
      }
      return actions.onOpenTool(target.tool);
    case 'conversation-calendar':
      return actions.onOpenCalendar
        ? actions.onOpenCalendar(target.mode)
        : actions.onViewChange('calendar');
    case 'composition':
      return actions.onOpenTool('composition');
    case 'announcements':
      return actions.onOpenAnnouncements?.();
    case 'contact-notice':
      return actions.onOpenNotice(target.notice);
    case 'contact-overview':
      return actions.onOpenContactOverview
        ? actions.onOpenContactOverview()
        : actions.onViewChange('analysis');
  }
}
