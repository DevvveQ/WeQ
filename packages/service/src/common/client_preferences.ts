import { menuPreferenceDefaults, menuPreferenceValidators } from './menu_preferences';
export {
  DEFAULT_FORWARD_OPTIONS,
  validForwardOptions,
  type ForwardOptions,
} from './menu_preferences';
import {
  DEFAULT_SEARCH_CATEGORIES,
  SEARCH_SOURCES,
  normalizeSearchPreferences,
  type SearchPreferences,
} from '../account/search_policy';
import { isDirectoryPreference } from './contact_directory_preferences';
import { dataSaverBehaviorDefaults } from './data_saver';
import { DEFAULT_TOAST_DIRECTION, isToastDirection, type ToastDirection } from './toast_settings';
import {
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  isValidMainNavigationLayout,
  type MainNavigationLayout,
} from './main_navigation';
import type { SettingsChange } from './settings_changes';
export {
  CUSTOMIZABLE_MAIN_NAVIGATION_IDS,
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  LOCKED_MAIN_NAVIGATION_IDS,
  MAIN_NAVIGATION_ITEM_IDS,
  MAIN_NAVIGATION_PRESET_LAYOUTS,
  MAIN_NAVIGATION_ZONES,
  PAGE_NAVIGATION_IDS,
  SETTINGS_NAVIGATION_ID,
  TASKS_PLACEMENTS,
  TOOL_NAVIGATION_IDS,
  allowedZonesForMainNavigationId,
  canPlaceInZone,
  firstVisiblePageView,
  isCustomizableMainNavigationId,
  isMainNavigationItemId,
  isMainNavigationLayoutEqual,
  isMainNavigationVisible,
  isPageNavigationId,
  isTasksPlacement,
  isToolNavigationId,
  isValidMainNavigationLayout,
  mainNavigationZoneOf,
  moveMainNavigationItem,
  normalizeMainNavigationLayout,
  reorderMainNavigationItem,
  setTasksPlacement,
  toggleMainNavigationZone,
  type CustomizableMainNavigationId,
  type LockedMainNavigationId,
  type MainNavigationHideableId,
  type MainNavigationItemId,
  type MainNavigationLayout,
  type MainNavigationRailId,
  type MainNavigationZone,
  type PageNavigationId,
  type SettingsNavigationId,
  type TasksPlacement,
  type ToolNavigationId,
} from './main_navigation';
export {
  accountOrderDefaults,
  FRIEND_SORTS,
  FRIEND_GROUPS,
  GROUP_SORTS,
  GROUP_GROUPS,
  isDirectoryPreference,
  removeBatchCommonFriendCounts,
} from './contact_directory_preferences';
export const MAX_SHARED_DRAFT_IMAGE_BYTES = 32 * 1024 * 1024;
export const CHAT_JUMP_MODES = ['off', 'entry', 'keep'] as const;
export type ChatJumpMode = (typeof CHAT_JUMP_MODES)[number];
export const CHAT_JUMP_MODE_KEYS = [
  'firstUnreadJumpMode',
  'importantJumpMode',
  'readingPositionJumpMode',
  'combinedChatJumpMode',
] as const;
export const STICKER_CLICK_MODES = ['insert', 'smart', 'send'] as const;
export type StickerClickMode = (typeof STICKER_CLICK_MODES)[number];
export const STICKER_CLICK_MODE_KEYS = ['stickerClickModeWide', 'stickerClickModeNarrow'] as const;
export const INPUT_STATUS_DISPLAY_MODES = ['off', 'unsent', 'all'] as const;
export type InputStatusDisplayMode = (typeof INPUT_STATUS_DISPLAY_MODES)[number];
export const MULTI_IMAGE_LAYOUTS = ['grid', 'sequence'] as const;
export type MultiImageLayout = (typeof MULTI_IMAGE_LAYOUTS)[number];
export const COMPONENT_STYLES = [
  'qqnt',
  'yunli',
  'classic',
  'minimal',
  'retro',
  'liuli',
  's4u',
  'starrail',
  'telegram',
] as const;
export type ComponentStyleValue = (typeof COMPONENT_STYLES)[number];
export const BUBBLE_SENDER_NAME_PLACEMENTS = ['outside', 'inside'] as const;
export type BubbleSenderNamePlacement = (typeof BUBBLE_SENDER_NAME_PLACEMENTS)[number];
export const MESSAGE_TIME_PLACEMENTS = ['outside', 'inside'] as const;
export type MessageTimePlacement = (typeof MESSAGE_TIME_PLACEMENTS)[number];
export const BUBBLE_AVATAR_SCOPES = ['all', 'others', 'group-others'] as const;
export type BubbleAvatarScope = (typeof BUBBLE_AVATAR_SCOPES)[number];
export const BUBBLE_AVATAR_ALIGNS = ['top', 'bottom'] as const;
export type BubbleAvatarAlign = (typeof BUBBLE_AVATAR_ALIGNS)[number];
export const QUOTE_BLOCK_STYLES = ['standard', 'accent-bar'] as const;
export type QuoteBlockStyle = (typeof QUOTE_BLOCK_STYLES)[number];
export const REACTION_PLACEMENTS = ['outside', 'inside'] as const;
export type ReactionPlacement = (typeof REACTION_PLACEMENTS)[number];
export const COMPOSER_LAYOUTS = ['classic', 'compact'] as const;
export type ComposerLayout = (typeof COMPOSER_LAYOUTS)[number];
const LEGACY_VOICE_TRANSCRIBE_BUTTON_MODES = ['off', 'hover', 'always'] as const;
export const MESSAGE_META_DISPLAY_MODES = ['off', 'hover', 'always'] as const;
export type MessageMetaDisplayMode = (typeof MESSAGE_META_DISPLAY_MODES)[number];
export const MESSAGE_META_DISPLAY_KEYS = [
  'showMessageDate',
  'showMessageTime',
  'showMessageSeq',
  'showMessageRoaming',
  'showMessageDevice',
] as const;
export type MessageMetaDisplayKey = (typeof MESSAGE_META_DISPLAY_KEYS)[number];
export function normalizeMessageMetaDisplayMode(
  value: unknown,
  fallback: MessageMetaDisplayMode = 'off',
): MessageMetaDisplayMode {
  if (value === true) return 'always';
  if (value === false) return 'off';
  return MESSAGE_META_DISPLAY_MODES.includes(value as MessageMetaDisplayMode)
    ? (value as MessageMetaDisplayMode)
    : fallback;
}
const LEGACY_REACTION_EVENT_MODES = ['off', 'self', 'all'] as const;

export const preferenceDefaults = {
  ...dataSaverBehaviorDefaults,
  ...menuPreferenceDefaults,
  dataSaverMode: 'auto' as import('./data_saver').DataSaverMode,
  mainNavigationLayout: DEFAULT_MAIN_NAVIGATION_LAYOUT as MainNavigationLayout,
  showGlobalSearch: true,
  autoDownloadPreviewOriginal: true,
  autoDownloadPreviewOriginalMaxMiB: 5,
  contactOrder: {} as Record<string, unknown>,
  preference: 'system',
  privacyMode: false,
  capturePrivacy: false,
  webNotifications: false,
  messageNotifications: false,
  toastDirection: DEFAULT_TOAST_DIRECTION as ToastDirection,
  applicationBadge: true,
  showMessageUnreadBadge: true,
  showContactNavigationBadge: true,
  showInteractionBadge: true,
  showTypingBadge: true,
  showContactUnreadCount: true,
  showGroupAssistantMessageCount: false,
  showOfficialUnreadBadge: false,
  showServiceUnreadBadge: false,
  showGuildUnreadBadge: true,
  showCloneUnreadBadge: true,
  showAssistantAggregateBadge: true,
  showHiddenUnreadBadge: false,
  showDeletedUnreadBadge: false,
  showConversationPreview: true,
  showImportantMessageMarkers: true,
  showContactRequestBadge: true,
  showTaskRunningBadge: true,
  showTaskResultBadge: true,
  showSoftwareUpdateBadge: true,
  showUpdateBadge: true,
  showOfficialAnnouncementBadge: true,
  accent: '#8b5cf6',
  background: 'dots',
  componentStyle: 'yunli',
  density: 'comfortable',
  mailListWidth: 360,
  showMessageBubble: true,
  showMessageFont: true,
  showAvatarPendant: true,
  showChatQqShow: true,
  showMessageTime: 'always' as MessageMetaDisplayMode,
  showMessageTimeSeconds: false,
  showMessageDate: 'off' as MessageMetaDisplayMode,
  showMessageSeq: 'hover' as MessageMetaDisplayMode,
  showMessageRoaming: 'hover' as MessageMetaDisplayMode,
  showMessageDevice: 'hover' as MessageMetaDisplayMode,
  showMessageHoverActions: true,
  showEmptyMessages: false,
  showReactionEvents: true,
  showInputStatusEvents: 'unsent' as InputStatusDisplayMode,
  animateInlineFaces: true,
  multiImageLayout: 'grid' as MultiImageLayout,
  collapseLongMessages: true,
  showForwardOmittedContext: false,
  groupConsecutiveMessages: true,
  stickyMessageAvatar: true,
  bubbleSenderNamePlacement: 'outside' as BubbleSenderNamePlacement,
  coloredGroupSenderName: false,
  messageTimePlacement: 'outside' as MessageTimePlacement,
  bubbleAvatarScope: 'all' as BubbleAvatarScope,
  bubbleAvatarAlign: 'top' as BubbleAvatarAlign,
  quoteBlockStyle: 'standard' as QuoteBlockStyle,
  reactionPlacement: 'outside' as ReactionPlacement,
  composerLayout: 'classic' as ComposerLayout,
  collapseConsecutiveGrayTips: true,
  collapseGrayTipsThreshold: 3,
  showUnreadDivider: true,
  showReadingPositionButton: true,
  mergeChatJumpButtons: true,
  firstUnreadJumpMode: 'entry' as ChatJumpMode,
  importantJumpMode: 'entry' as ChatJumpMode,
  readingPositionJumpMode: 'entry' as ChatJumpMode,
  combinedChatJumpMode: 'entry' as ChatJumpMode,
  swipeToQuote: true,
  showGroupMemberName: true,
  showGroupMemberLevel: true,
  showGroupMemberTitle: true,
  autoMentionOnQuote: false,
  backspaceRemovesQuote: true,
  sendBareReply: true,
  slashEmojiEnabled: true,
  slashEmojiAutoReplace: false,
  memeSuggestEnabled: true,
  stickerClickModeWide: 'smart' as StickerClickMode,
  stickerClickModeNarrow: 'smart' as StickerClickMode,
  keepConversationPositionOnHover: true,
  closeConversationOutsideView: false,
  showDeletedInRegularView: false,
  autoFetchMissingMessages: false,
  autoFetchMissingContext: true,
  missingMessageContextCount: 30,
  allConversationsIncludeHidden: false,
  allConversationsIncludeDeleted: false,
  search: normalizeSearchPreferences(null) as SearchPreferences,
  calendar: [
    'c2c',
    'group',
    'dataline',
    'official',
    'service',
    'guild',
    'persona',
    'cloneGroup',
    'assistant',
  ],
};
export type PreferenceKey = keyof typeof preferenceDefaults;
export type PreferenceValues = typeof preferenceDefaults;
export type PreferencePatch = Partial<PreferenceValues>;
/** 旧开关显式开启时，切回会话仍显示续读提示。 */
export function readingPositionJumpModeFallback(legacyToggle?: boolean): ChatJumpMode {
  if (legacyToggle === undefined) return preferenceDefaults.readingPositionJumpMode;
  return legacyToggle ? 'keep' : 'off';
}
export const AGGREGATE_BADGE_SETTINGS = [
  ['groupAssistant', 'showGroupAssistantMessageCount', 'group-assistant-count', '群助手'],
  ['official', 'showOfficialUnreadBadge', 'official-unread-badge', '公众号'],
  ['service', 'showServiceUnreadBadge', 'service-unread-badge', '服务号'],
  ['guildDirect', 'showGuildUnreadBadge', 'guild-unread-badge', '频道私聊'],
  ['hidden', 'showHiddenUnreadBadge', 'hidden-unread-badge', '已隐藏会话'],
  ['deleted', 'showDeletedUnreadBadge', 'deleted-unread-badge', '已删除会话'],
  ['clone', 'showCloneUnreadBadge', 'clone-unread-badge', '克隆会话'],
  ['assistant', 'showAssistantAggregateBadge', 'assistant-aggregate-badge', 'WeQ 助手会话'],
] as const satisfies readonly (readonly [string, PreferenceKey, string, string])[];
export const CONTACT_UNREAD_COUNT_LABEL = '好友与群聊未读消息数';
export const CONTACT_NAVIGATION_BADGE_SETTING = [
  'showContactNavigationBadge',
  'contact-navigation-badge',
  '联系人导航未读角标',
] as const satisfies readonly [PreferenceKey, string, string];
export const CONTACT_REQUEST_BADGE_SETTING = [
  'showContactRequestBadge',
  'contact-request-badge',
  '好友与群通知未读角标',
] as const satisfies readonly [PreferenceKey, string, string];
export const MENU_BADGE_SETTINGS = [
  ['showTaskRunningBadge', 'task-running-badge', '进行中任务'],
  ['showTaskResultBadge', 'task-result-badge', '已完成任务'],
  ['showOfficialAnnouncementBadge', 'official-announcement-badge', '官方公告'],
] as const satisfies readonly (readonly [PreferenceKey, string, string])[];
export const SETTINGS_BADGE_SETTINGS = [
  ['showUpdateBadge', 'update-badge', '增强包更新'],
  ['showSoftwareUpdateBadge', 'software-update-badge', '软件更新'],
] as const satisfies readonly (readonly [PreferenceKey, string, string])[];
const retiredBooleanPreferences = new Set([
  'showConversationUnreadBadge',
  'showAssistantUnreadBadge',
  'showMailItemUnreadBadge',
  'specialNumberFont',
]);
export const displayPreferenceKeys: readonly PreferenceKey[] = [
  'showMessageUnreadBadge',
  'showContactUnreadCount',
  'showGroupAssistantMessageCount',
  'accent',
  'background',
  'componentStyle',
  'density',
  'showMessageBubble',
  'showMessageFont',
  'showAvatarPendant',
  'showChatQqShow',
  'showMessageTime',
  'showMessageTimeSeconds',
  'showMessageDate',
  'showMessageSeq',
  'showMessageRoaming',
  'showMessageDevice',
];
export const legacyPreferenceKeys: Partial<Record<PreferenceKey, string>> = {
  preference: 'weq.theme-preference',
  privacyMode: 'weq.privacy-mode',
  capturePrivacy: 'weq.privacy-menu-capture',
  webNotifications: 'weq:web-notifications',
  accent: 'weq.theme-accent',
  background: 'weq.theme-background',
  componentStyle: 'weq.theme-component-style',
  density: 'weq.theme-density',
  search: 'weq.global-search.preferences',
  calendar: 'weq.calendar.kinds',
};
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function validatePreferencePatch(value: unknown): asserts value is PreferencePatch {
  if (!isRecord(value)) throw new Error('偏好必须是对象');
  for (const [key, entry] of Object.entries(value)) {
    let valid = false;
    if (Object.hasOwn(menuPreferenceValidators, key))
      valid = menuPreferenceValidators[key as keyof typeof menuPreferenceValidators](entry);
    else if (key === 'dataSaverMode') valid = ['auto', 'always', 'never'].includes(String(entry));
    else if (key === 'dataSaverImageLoading')
      valid = ['none', 'thumbnail', 'original'].includes(String(entry));
    else if (key === 'dataSaverLargeMiB')
      valid =
        typeof entry === 'number' && Number.isInteger(entry) && entry >= 1 && entry <= 1048576;
    else if (key === 'autoDownloadPreviewOriginalMaxMiB')
      valid =
        typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 && entry <= 1048576;
    else if (key === 'dataSaverPreviewOriginalMaxMiB')
      valid = typeof entry === 'number' && Number.isFinite(entry) && entry >= 0 && entry <= 1048576;
    else if (key === 'preference') valid = ['system', 'light', 'dark'].includes(String(entry));
    else if (key === 'accent')
      valid = typeof entry === 'string' && (entry === '' || /^#[\da-f]{6}$/i.test(entry));
    else if (key === 'background')
      valid = ['plain', 'paper', 'grid', 'dots', 'wash', 'telegram'].includes(String(entry));
    else if (key === 'componentStyle') valid = COMPONENT_STYLES.some((style) => style === entry);
    else if (key === 'density') valid = entry === 'comfortable' || entry === 'compact';
    else if (key === 'toastDirection') valid = isToastDirection(entry);
    else if (key === 'mainNavigationLayout') valid = isValidMainNavigationLayout(entry);
    else if (key === 'mailListWidth')
      valid = typeof entry === 'number' && Number.isFinite(entry) && entry >= 280 && entry <= 560;
    else if (key === 'missingMessageContextCount')
      valid = typeof entry === 'number' && Number.isInteger(entry) && entry >= 1 && entry <= 500;
    else if (key === 'collapseGrayTipsThreshold')
      valid = typeof entry === 'number' && Number.isInteger(entry) && entry >= 2 && entry <= 50;
    else if (key === 'contactOrder')
      valid =
        isRecord(entry) &&
        Object.keys(entry).every((part) => ['friends', 'groups', 'refreshRange'].includes(part)) &&
        Object.entries(entry).every(([part, value]) =>
          part === 'refreshRange'
            ? ['older24h', 'all', 'none'].includes(String(value))
            : (part === 'friends' || part === 'groups') &&
              isDirectoryPreference(part, value) &&
              Object.keys(value).every((field) =>
                ['grouping', 'sort', 'descending'].includes(field),
              ),
        );
    else if (key === 'calendar')
      valid =
        Array.isArray(entry) && entry.every((part) => preferenceDefaults.calendar.includes(part));
    else if (key === 'search')
      valid =
        isRecord(entry) &&
        Object.keys(entry).every((part) =>
          ['version', 'sources', 'categories', 'appEnabled', 'numberLookupEnabled'].includes(part),
        ) &&
        Array.isArray(entry.categories) &&
        entry.categories.every(
          (part) =>
            DEFAULT_SEARCH_CATEGORIES.includes(part) ||
            (entry.version === undefined && ['groupAlbum', 'assistantMessage'].includes(part)),
        ) &&
        (entry.version === undefined || entry.version === 2) &&
        (entry.version === undefined ||
          (Array.isArray(entry.sources) &&
            entry.sources.every((part) => SEARCH_SOURCES.includes(part)))) &&
        typeof entry.appEnabled === 'boolean' &&
        typeof entry.numberLookupEnabled === 'boolean';
    else if (CHAT_JUMP_MODE_KEYS.some((mode) => mode === key))
      valid = CHAT_JUMP_MODES.some((mode) => mode === entry);
    else if (STICKER_CLICK_MODE_KEYS.some((mode) => mode === key))
      valid = STICKER_CLICK_MODES.some((mode) => mode === entry);
    else if (key === 'showInputStatusEvents')
      valid = INPUT_STATUS_DISPLAY_MODES.some((mode) => mode === entry);
    else if (key === 'voiceTranscribeButtonMode')
      // 兼容旧客户端及历史备份中已保存的语音转文字按钮偏好。
      valid = LEGACY_VOICE_TRANSCRIBE_BUTTON_MODES.some((mode) => mode === entry);
    else if (key === 'multiImageLayout') valid = MULTI_IMAGE_LAYOUTS.some((mode) => mode === entry);
    else if (key === 'bubbleSenderNamePlacement')
      valid = BUBBLE_SENDER_NAME_PLACEMENTS.some((mode) => mode === entry);
    else if (key === 'messageTimePlacement')
      valid = MESSAGE_TIME_PLACEMENTS.some((mode) => mode === entry);
    else if (key === 'bubbleAvatarScope')
      valid = BUBBLE_AVATAR_SCOPES.some((mode) => mode === entry);
    else if (key === 'bubbleAvatarAlign')
      valid = BUBBLE_AVATAR_ALIGNS.some((mode) => mode === entry);
    else if (key === 'quoteBlockStyle') valid = QUOTE_BLOCK_STYLES.some((mode) => mode === entry);
    else if (key === 'reactionPlacement')
      valid = REACTION_PLACEMENTS.some((mode) => mode === entry);
    else if (key === 'composerLayout') valid = COMPOSER_LAYOUTS.some((mode) => mode === entry);
    else if (MESSAGE_META_DISPLAY_KEYS.some((modeKey) => modeKey === key)) {
      if (typeof entry === 'boolean') {
        if (!Object.isFrozen(value)) value[key] = entry ? 'always' : 'off';
        valid = true;
      } else {
        valid = MESSAGE_META_DISPLAY_MODES.some((mode) => mode === entry);
      }
    } else if (key === 'showReactionEvents') {
      if (typeof entry === 'boolean') valid = true;
      else if (LEGACY_REACTION_EVENT_MODES.some((mode) => mode === entry)) {
        if (!Object.isFrozen(value)) value[key] = entry === 'all';
        valid = true;
      }
    } else if (Object.hasOwn(preferenceDefaults, key) || retiredBooleanPreferences.has(key))
      valid = typeof entry === 'boolean';
    if (!valid) throw new Error(`无效的共享偏好：${key}`);
  }
}
export function validReadPosition(value: unknown): value is string {
  return typeof value === 'string' && /^(\d{1,20}|-?\d{1,20}:-?\d{1,20}:-?\d{1,20})$/.test(value);
}
export function newerReadPosition(next: string, previous = '0'): boolean {
  const left = next.split(':').map(BigInt);
  const right = previous.split(':').map(BigInt);
  if (left.length !== right.length) return previous === '0';
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index]! > right[index]!;
  }
  return false;
}
export const isDirectoryReadKey = (key: string) =>
  /^(persona|clone-group|assistant|official|service|guild):.{1,960}$/.test(key);
export const isQqDirectoryReadKey = (key: string) =>
  /^(?:unread:|initialized:)?(?:official|service|guild)(?::|$)/.test(key);
export const directoryUnreadKey = (key: string) => `unread:${key}`;
export const generatedMuteKey = (id: string) => `mute:${id}`;

export type DirectoryReadChange = {
  key: string;
  before: { position?: string; marker?: string };
  after: { position?: string; marker?: string };
};
/** 与只读分页共用三字段顺序，保留零／重复序号及负消息 ID。 */
export function messageReadPosition(row: {
  msgSeq: string | bigint;
  sendTime: string | bigint;
  msgId: string | bigint;
}): string {
  return `${row.msgSeq}:${row.sendTime}:${row.msgId}`;
}
export function messageReadCursor(position: string) {
  const [msgSeq, sendTime, msgId] = position.includes(':')
    ? position.split(':').map(BigInt)
    : [0n, 0n, -(1n << 63n)];
  return { msgSeq: msgSeq!, sendTime: sendTime!, msgId: msgId! };
}

export function conversationDisplayKey(kind: 'c2c' | 'group', conv: string) {
  return kind === 'group' ? conv : `c2c:${conv}`;
}

export type StateNamespace =
  | 'pins'
  | 'tasks'
  | 'assistant' // 兼容旧客户端及已有快照中的菜单助手已读记录。
  | 'todos'
  | 'order'
  | 'notifications'
  | 'reads'
  | 'conversationDisplay';
export type StateRecords = Partial<Record<StateNamespace, Record<string, unknown>>>;
export interface SharedDraft {
  version: string | null;
  value: unknown;
}
export interface ClientStateSnapshot {
  settingsRevision?: number;
  epoch?: string;
  revision: number;
  values: PreferencePatch;
  records: StateRecords;
}
export interface ClientStateChange {
  revision: number;
  section: 'preferences' | StateNamespace | 'drafts' | 'assistantSessions';
  draftKey?: string;
  /** 账号记录分区的定向变更键（例如 reads 下的目录键），供订阅端按作用域精确刷新。 */
  changedKeys?: string[];
  settings?: SettingsChange;
}
