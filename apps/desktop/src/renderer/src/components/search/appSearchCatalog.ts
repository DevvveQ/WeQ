import { searchNameRank, type ConversationScope } from '@weq/service/search-policy';
import { createPinyinMatcher } from '@weq/codec/pinyin-search';
import type { MainView } from '../../im-template/template/types';
import type { AnalysisSubSection } from '../../views/analysis/AnalysisWorkspacePage.shared';
import type { CalendarWorkspaceMode } from '../../views/calendar/CalendarWorkspacePage.shared';
import type { ExportMode } from '../../views/export/types';
import type { DressKind } from '../DressUpDialog';
import type { ContactWorkspaceTab } from '../../lib/profileNavigation';
import {
  findFeature,
  CONVERSATION_VIEW_FEATURES,
  QZONE_SECTION_FEATURES,
  OWN_ALBUM_FEATURE,
  TASK_PANEL_FEATURES,
  type TaskPanelTab,
  type QzoneFeatureSection,
  DRESS_FEATURES,
  EXPORT_FEATURES,
  SETTING_FEATURES,
  SETTINGS_PAGE_FEATURES,
  WORKSPACE_FEATURES,
} from '@weq/service/feature-catalog';
import { clientSurface } from '../../lib/clientSurface';
import { IS_WEB } from '../../lib/target.shared';
import { settingFeatureAllowed, type SettingsClient } from '../../../../shared/feature_access';
import { canLinkToFeature } from '../../../../shared/feature_links';
import { APP_NAVIGATION, navigationEntries, type NavigationTool } from '../../lib/appNavigation';
import { ContactRound, FileText, FolderOpen, Gift } from 'lucide-react';
import { DRESS_KIND_ICONS, EXPORT_MODE_ICONS, FEATURE_ICONS } from '../../lib/featureIcons.shared';
import type { FeatureIcon } from '../../lib/featureIcons';
import { SETTINGS_PAGE_ICONS } from '../settings/pageIcons.shared';
import { resolveSettingsTarget, type SectionId } from '../settings/navigation';
export { SETTINGS_PAGE_LABELS } from '../settings/navigation';

export type SearchableTool = NavigationTool;
export type AnalysisWorkspaceTab = 'create' | 'reports';
export type ExportWorkspaceTab = 'export' | 'viewer';
export interface ToolSearchRequest {
  scope: string;
  tool: SearchableTool;
  exportMode?: ExportMode;
  exportTab?: ExportWorkspaceTab;
  analysisTab?: AnalysisWorkspaceTab;
  taskTab?: TaskPanelTab;
  revision: number;
}
export type AppSearchTarget =
  | { kind: 'view'; view: MainView }
  | { kind: 'conversation-directory'; scope: ConversationScope }
  | { kind: 'conversation-view'; view: keyof typeof CONVERSATION_VIEW_FEATURES }
  | { kind: 'conversation-calendar'; mode?: CalendarWorkspaceMode }
  | { kind: 'contact-notice'; notice: 'friend' | 'group' }
  | { kind: 'contact-overview' }
  | { kind: 'group-files' }
  | { kind: 'group-albums' }
  | { kind: 'qzone-section'; section: QzoneFeatureSection }
  | { kind: 'self-qzone-albums' }
  | { kind: 'task-tab'; tab: TaskPanelTab }
  | {
      kind: 'tool';
      tool: SearchableTool;
      exportMode?: ExportMode;
      exportTab?: ExportWorkspaceTab;
      analysisSection?: AnalysisSubSection;
      analysisTab?: AnalysisWorkspaceTab;
    }
  | { kind: 'setting'; section: SectionId; item?: string; settingId?: string }
  | { kind: 'composition'; tab?: 'material' }
  | { kind: 'announcements' }
  | { kind: 'dressup'; dressKind?: DressKind }
  | { kind: 'self-profile'; tab?: ContactWorkspaceTab }
  | { kind: 'clone-create'; group?: boolean };

export interface AppSearchEntry {
  id: string;
  title: string;
  path: string;
  keywords: readonly string[];
  target: AppSearchTarget;
}

// 这里只保存公开的界面名称与入口，不读取设置值、账号资料或凭据。

function settingEntry(
  definition: (typeof SETTING_FEATURES)[number] | (typeof SETTINGS_PAGE_FEATURES)[number],
): AppSearchEntry {
  const { id, label, aliases, page, path } = definition;
  const target =
    'settingId' in definition
      ? resolveSettingsTarget({ section: page, item: label, settingId: definition.settingId })
      : resolveSettingsTarget({ section: page });
  return {
    id,
    title: label,
    path: path.join(' / '),
    keywords: aliases,
    target: { kind: 'setting', ...target },
  };
}

const feature = (
  { id, label, aliases }: { id: string; label: string; aliases: readonly string[] },
  target: AppSearchTarget,
  path = '功能',
): AppSearchEntry => ({
  id,
  title: label,
  path,
  target,
  keywords: aliases,
});

export function appSearchIcon(target: AppSearchTarget): FeatureIcon {
  switch (target.kind) {
    case 'setting':
      return SETTINGS_PAGE_ICONS[resolveSettingsTarget(target).section];
    case 'tool':
      if (target.tool === 'export' && target.exportTab === 'viewer') return FolderOpen;
      if (target.tool === 'analysis') {
        if (target.analysisSection === 'annual') return FEATURE_ICONS.annual;
        if (target.analysisSection === 'group-intersection') return FEATURE_ICONS.groupIntersection;
        if (target.analysisSection === 'star-orbit') return FEATURE_ICONS.starOrbit;
        if (target.analysisSection === 'meme-museum') return FEATURE_ICONS.memeMuseum;
        if (target.analysisTab === 'reports') return FileText;
      }
      return target.tool === 'export' && target.exportMode
        ? EXPORT_MODE_ICONS[target.exportMode]
        : APP_NAVIGATION[target.tool].icon;
    case 'dressup':
      return target.dressKind ? DRESS_KIND_ICONS[target.dressKind] : APP_NAVIGATION.dressup.icon;
    case 'composition':
      return APP_NAVIGATION.composition.icon;
    case 'announcements':
      return APP_NAVIGATION.announcements.icon;
    case 'self-profile':
      return target.tab === 'giftwall' ? Gift : ContactRound;
    case 'clone-create':
      return target.group ? FEATURE_ICONS.cloneGroup : FEATURE_ICONS.clone;
    case 'conversation-directory':
      return target.scope === 'virtual' ? FEATURE_ICONS.clone : FEATURE_ICONS.messages;
    case 'conversation-view':
      return FEATURE_ICONS.messages;
    case 'conversation-calendar':
      return target.mode === 'on-this-day' ? FEATURE_ICONS.onThisDay : FEATURE_ICONS.calendar;
    case 'contact-notice':
      return target.notice === 'friend' ? FEATURE_ICONS.friendNotice : FEATURE_ICONS.groupNotice;
    case 'contact-overview':
      return APP_NAVIGATION['group-intersection'].icon;
    case 'group-files':
      return FEATURE_ICONS.groupFile;
    case 'group-albums':
      return FEATURE_ICONS.groupAlbum;
    case 'qzone-section':
    case 'self-qzone-albums':
      return APP_NAVIGATION.qzone.icon;
    case 'task-tab':
      return APP_NAVIGATION.tasks.icon;
    case 'view':
      return (
        Object.values(APP_NAVIGATION).find(
          (entry) => entry.target.kind === 'view' && entry.target.view === target.view,
        )?.icon ?? FEATURE_ICONS.messages
      );
  }
}

const appSearchEntries: readonly AppSearchEntry[] = [
  ...navigationEntries('search', true).map(({ id, featureId, label, target, keywords }) => {
    const path =
      id === 'annual' || id === 'group-intersection' || id === 'star-orbit' || id === 'meme-museum'
        ? APP_NAVIGATION.analysis.label
        : id === 'on-this-day'
          ? APP_NAVIGATION.calendar.label
          : '功能';
    return feature({ id: featureId, label, aliases: keywords }, target, path);
  }),
  feature(findFeature('groups.files')!, { kind: 'group-files' }),
  feature(findFeature('groups.albums')!, { kind: 'group-albums' }),
  ...(
    Object.keys(CONVERSATION_VIEW_FEATURES) as Array<keyof typeof CONVERSATION_VIEW_FEATURES>
  ).map((view) => feature(CONVERSATION_VIEW_FEATURES[view], { kind: 'conversation-view', view })),
  feature(WORKSPACE_FEATURES.clones, { kind: 'conversation-directory', scope: 'virtual' }),
  feature(WORKSPACE_FEATURES.createClone, { kind: 'clone-create' }),
  feature(WORKSPACE_FEATURES.createCloneGroup, { kind: 'clone-create', group: true }),
  ...(Object.keys(QZONE_SECTION_FEATURES) as QzoneFeatureSection[]).map((section) =>
    feature(QZONE_SECTION_FEATURES[section], { kind: 'qzone-section', section }),
  ),
  feature(OWN_ALBUM_FEATURE, { kind: 'self-qzone-albums' }),
  ...(Object.keys(TASK_PANEL_FEATURES) as TaskPanelTab[]).map((tab) =>
    feature(TASK_PANEL_FEATURES[tab], { kind: 'task-tab', tab }),
  ),
  ...EXPORT_FEATURES.map((entry) =>
    feature(entry, { kind: 'tool', tool: 'export', exportMode: entry.mode }),
  ),
  feature(
    WORKSPACE_FEATURES.savedAnalysisReports,
    { kind: 'tool', tool: 'analysis', analysisSection: 'targeted', analysisTab: 'reports' },
    [APP_NAVIGATION.analysis.label, WORKSPACE_FEATURES.savedAnalysisReports.label].join(' / '),
  ),
  feature(
    WORKSPACE_FEATURES.exportViewer,
    { kind: 'tool', tool: 'export', exportTab: 'viewer' },
    [APP_NAVIGATION.export.label, WORKSPACE_FEATURES.exportViewer.label].join(' / '),
  ),
  feature(WORKSPACE_FEATURES.selfProfile, { kind: 'self-profile' }),
  feature(WORKSPACE_FEATURES.selfProfileEdit, { kind: 'self-profile', tab: 'edit' }),
  feature(
    WORKSPACE_FEATURES.giftWall,
    { kind: 'self-profile', tab: 'giftwall' },
    [WORKSPACE_FEATURES.selfProfile.label, WORKSPACE_FEATURES.giftWall.label].join(' / '),
  ),
  ...DRESS_FEATURES.map((entry) => feature(entry, { kind: 'dressup', dressKind: entry.dressKind })),
  ...SETTINGS_PAGE_FEATURES.map(settingEntry),
  ...SETTING_FEATURES.map(settingEntry),
].filter(
  (entry) =>
    !IS_WEB || entry.target.kind !== 'setting' || settingFeatureAllowed(entry.target, 'web'),
);

function searchEntryAllowed(entry: AppSearchEntry, surface: SettingsClient): boolean {
  return (
    (surface !== 'standalone-web' && surface !== 'remote') ||
    entry.target.kind !== 'setting' ||
    settingFeatureAllowed(entry.target, surface)
  );
}

function searchableEntryPath(entry: AppSearchEntry): string {
  if (entry.target.kind !== 'setting') return entry.path;
  if (entry.path.startsWith('设置 / ')) return entry.path.slice('设置 / '.length);
  if (entry.path.endsWith(' / 设置')) return entry.path.slice(0, -' / 设置'.length);
  return entry.path === '设置' ? '' : entry.path;
}

type TokenMatcher = {
  lower: string;
  pinyin: ReturnType<typeof createPinyinMatcher>;
};

function buildTokenMatchers(tokens: readonly string[]): readonly TokenMatcher[] {
  return tokens.map((token) => ({
    lower: token.toLocaleLowerCase(),
    pinyin: createPinyinMatcher(token),
  }));
}

function matchesMultiTokenQuery(
  tokens: readonly TokenMatcher[],
  title: string,
  keywords: readonly string[],
  path: string,
): number {
  const fields = [title, ...keywords, ...(path ? [path] : [])];
  const lowerTitle = title.toLocaleLowerCase();
  const lowerFields = fields.map((field) => field.toLocaleLowerCase());
  let allInTitle = true;
  for (const { lower: lowerToken, pinyin: tokenPinyin } of tokens) {
    const inTitle = lowerTitle.includes(lowerToken) || Boolean(tokenPinyin?.test(title));
    if (inTitle) continue;
    allInTitle = false;
    const inAnyField =
      lowerFields.some((field) => field.includes(lowerToken)) ||
      Boolean(tokenPinyin?.test(...fields));
    if (!inAnyField) return 0;
  }
  return allInTitle ? 1.8 : 0.4;
}

export function matchedAppEntryHint(
  entry: AppSearchEntry,
  keyword: string,
  excludeTexts: readonly string[] = [],
): string | null {
  const query = keyword.trim();
  if (!query) return null;
  const pinyin = createPinyinMatcher(query);
  const needle = query.toLocaleLowerCase();
  const excluded = [entry.title, ...excludeTexts];
  const directMatch = (text: string) =>
    text.toLocaleLowerCase().includes(needle) || Boolean(pinyin?.test(text));
  if (excluded.some(directMatch)) return null;
  const matchedAlias = entry.keywords.find(directMatch);
  if (matchedAlias) return matchedAlias;
  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    const tokenMatchers = buildTokenMatchers(tokens);
    const tokenAlias = entry.keywords.find((alias) =>
      tokenMatchers.some(({ lower: lowerToken, pinyin: tokenPinyin }) => {
        const matchesAlias =
          alias.toLocaleLowerCase().includes(lowerToken) || Boolean(tokenPinyin?.test(alias));
        if (!matchesAlias) return false;
        return !excluded.some(
          (text) =>
            text.toLocaleLowerCase().includes(lowerToken) || Boolean(tokenPinyin?.test(text)),
        );
      }),
    );
    if (tokenAlias) return tokenAlias;
  }
  return null;
}

export function rankAppEntries(
  keyword: string,
  _developmentDressTools = true,
  showHome = true,
  surface: SettingsClient = clientSurface(),
) {
  const query = keyword.trim();
  if (!query) return { entries: [], bestRank: 0 };
  const lowerQuery = query.toLowerCase();
  const pinyin = createPinyinMatcher(query);
  const tokens = query.split(/\s+/).filter(Boolean);
  const tokenMatchers = tokens.length >= 2 ? buildTokenMatchers(tokens) : null;
  const ranked = appSearchEntries
    .filter((entry) => showHome || !(entry.target.kind === 'view' && entry.target.view === 'home'))
    .filter((entry) => searchEntryAllowed(entry, surface))
    .map((entry, index) => {
      const path = searchableEntryPath(entry);
      const exactId =
        lowerQuery === entry.id.toLowerCase() ||
        (entry.target.kind === 'setting' && entry.target.settingId?.toLowerCase() === lowerQuery);
      return {
        entry,
        index,
        rank:
          (exactId ? 4 : 0) ||
          searchNameRank(query, entry.title, ...entry.keywords) ||
          pinyin?.rank(entry.title) ||
          (path ? searchNameRank(query, path) : 0) ||
          (pinyin ? pinyin.rank(...entry.keywords) * 0.5 : 0) ||
          (tokenMatchers
            ? matchesMultiTokenQuery(tokenMatchers, entry.title, entry.keywords, path)
            : 0),
      };
    })
    .filter(({ rank }) => rank > 0)
    .sort((a, b) => b.rank - a.rank || a.index - b.index);
  return { entries: ranked.map(({ entry }) => entry), bestRank: ranked[0]?.rank ?? 0 };
}

export function searchAppEntries(
  keyword: string,
  _developmentDressTools = true,
  showHome = true,
  surface: SettingsClient = clientSurface(),
): AppSearchEntry[] {
  return rankAppEntries(keyword, _developmentDressTools, showHome, surface).entries;
}

export function findLinkedAppEntry(featureId: string, showHome = true): AppSearchEntry | undefined {
  const feature = findFeature(featureId);
  if (!feature || !canLinkToFeature(feature)) return undefined;
  const entry = appSearchEntries.find((candidate) => candidate.id === featureId);
  if (!entry) return undefined;
  if (!showHome && entry.target.kind === 'view' && entry.target.view === 'home') return undefined;
  return searchEntryAllowed(entry, clientSurface()) ? entry : undefined;
}

export { appSearchEntries as APP_SEARCH_ENTRIES };
