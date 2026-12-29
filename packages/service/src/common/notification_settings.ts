export const NOTIFICATION_GROUPS = [
  {
    id: 'ordinary',
    label: '普通消息',
    events: ['directMessage', 'groupMessage', 'assistantReply'],
  },
  {
    id: 'important',
    label: '重点消息',
    events: [
      'specialCare',
      'groupMemberFocus',
      'mentionMe',
      'mentionAll',
      'replyMe',
      'redPacket',
      'keyword',
    ],
  },
  {
    id: 'activity',
    label: '其他通知',
    events: ['recall', 'poke', 'reaction', 'inputStatus', 'contact', 'mail'],
  },
  {
    id: 'appStatus',
    label: '应用与状态',
    events: [
      'officialAnnouncement',
      'request',
      'databaseDamage',
      'connection',
      'update',
      'runtime',
      'dataSaver',
    ],
  },
  {
    id: 'taskFeedback',
    label: '任务与反馈',
    events: ['taskFailure', 'progress', 'taskComplete', 'success', 'failure'],
  },
] as const;
export type NotificationGroupId = (typeof NOTIFICATION_GROUPS)[number]['id'];
export type NotificationEvent = (typeof NOTIFICATION_GROUPS)[number]['events'][number];
export type NotificationChannel = 'banner' | 'system';
export type NotificationEvents = Record<NotificationEvent, Record<NotificationChannel, boolean>>;
export type NotificationEventOverrides = Partial<
  Record<NotificationEvent, Partial<Record<NotificationChannel, boolean>>>
>;
export const PRESET_NOTIFICATION_EVENTS: readonly NotificationEvent[] = NOTIFICATION_GROUPS.filter(
  (group) => group.id === 'ordinary' || group.id === 'important' || group.id === 'activity',
).flatMap((group) => [...group.events]);
export function supportsNotificationChannel(
  _event: NotificationEvent,
  _channel: NotificationChannel,
) {
  return true;
}
export function mergeNotificationEventOverrides(
  before: unknown,
  patch: unknown,
): NotificationEventOverrides {
  const result: NotificationEventOverrides = {};
  for (const raw of [before, patch]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    for (const event of NOTIFICATION_EVENTS) {
      const channels: unknown = Reflect.get(raw, event);
      if (!channels || typeof channels !== 'object' || Array.isArray(channels)) continue;
      for (const channel of ['banner', 'system'] as const) {
        if (!supportsNotificationChannel(event, channel)) continue;
        const value: unknown = Reflect.get(channels, channel);
        if (typeof value === 'boolean') result[event] = { ...result[event], [channel]: value };
      }
    }
  }
  return result;
}
export const NOTIFICATION_LABELS: Record<NotificationEvent, string> = {
  directMessage: '普通私聊消息',
  groupMessage: '普通群聊消息',
  assistantReply: '收到助手或克隆体的新回复',
  specialCare: '特别关心',
  groupMemberFocus: '群成员特别关注',
  mentionMe: '@自己',
  mentionAll: '@全体成员',
  replyMe: '群友回复',
  redPacket: '红包消息',
  keyword: '群关键词',
  recall: '撤回提醒',
  poke: '戳一戳',
  reaction: '表情回应',
  inputStatus: '输入状态通知',
  contact: '联系人与群通知',
  mail: '新邮件',
  progress: '任务或操作进行中',
  taskComplete: '后台任务完成',
  taskFailure: '后台任务失败或部分失败',
  update: '发现新版本或增强包更新',
  officialAnnouncement: '重要官方公告',
  connection: '连接中断或恢复',
  runtime: '功能受限或运行异常',
  databaseDamage: '数据库异常提醒',
  request: '有请求等待处理',
  dataSaver: '省流量模式自动开启或关闭',
  success: '操作成功与普通提示',
  failure: '操作失败或结果未确认',
};
export const NOTIFICATION_EVENTS = NOTIFICATION_GROUPS.flatMap((group) => [...group.events]);
const FRIENDLY_BANNER_DISABLED = new Set<NotificationEvent>(PRESET_NOTIFICATION_EVENTS);
const FRIENDLY_SYSTEM_DEFAULTS = new Set<NotificationEvent>([
  'directMessage',
  'groupMessage',
  'assistantReply',
  'specialCare',
  'groupMemberFocus',
  'mentionMe',
  'mentionAll',
  'replyMe',
  'keyword',
  'contact',
  'mail',
  'officialAnnouncement',
  'request',
  'databaseDamage',
  'connection',
  'taskFailure',
]);
/** 「亲切」预设通知策略：贴合 QQ NT，前 3 组关闭横幅，红包/撤回/戳一戳/表情回应/输入状态双关。 */
export const FRIENDLY_NOTIFICATION_EVENTS = Object.fromEntries(
  NOTIFICATION_EVENTS.map((event) => [
    event,
    { banner: !FRIENDLY_BANNER_DISABLED.has(event), system: FRIENDLY_SYSTEM_DEFAULTS.has(event) },
  ]),
) as NotificationEvents;

const SYSTEM_DEFAULTS = new Set<NotificationEvent>([
  ...PRESET_NOTIFICATION_EVENTS,
  'officialAnnouncement',
  'request',
  'databaseDamage',
  'connection',
  'taskFailure',
]);
/** 默认配置与「极客」预设保持同步：普通消息、重点消息与其他通知默认同时开启横幅和系统通知。 */
export const DEFAULT_NOTIFICATION_EVENTS = Object.fromEntries(
  NOTIFICATION_EVENTS.map((event) => [event, { banner: true, system: SYSTEM_DEFAULTS.has(event) }]),
) as NotificationEvents;

export interface LegacyNotificationSettings {
  messageNotifications?: boolean;
  mailNotifications?: boolean;
  recallNotifications?: boolean;
  restrictedModeBannerEnabled?: boolean;
  suppressDbDamageReminder?: boolean;
}
/** 仅继承确实存在的旧值；没有旧配置的新项使用清单默认值。 */
export function normalizeNotificationEvents(
  raw: unknown,
  legacy: LegacyNotificationSettings = {},
): NotificationEvents {
  const result = structuredClone(DEFAULT_NOTIFICATION_EVENTS);
  if (typeof legacy.messageNotifications === 'boolean') {
    result.directMessage.system = legacy.messageNotifications;
    result.groupMessage.system = legacy.messageNotifications;
  }
  if (typeof legacy.mailNotifications === 'boolean')
    result.mail = { banner: legacy.mailNotifications, system: legacy.mailNotifications };
  if (typeof legacy.recallNotifications === 'boolean')
    result.recall.system = legacy.recallNotifications;
  if (typeof legacy.restrictedModeBannerEnabled === 'boolean')
    result.runtime.banner = legacy.restrictedModeBannerEnabled;
  if (typeof legacy.suppressDbDamageReminder === 'boolean') {
    result.databaseDamage.banner = !legacy.suppressDbDamageReminder;
    if (legacy.suppressDbDamageReminder) result.databaseDamage.system = false;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const event of NOTIFICATION_EVENTS) {
    const value: unknown = Reflect.get(raw, event);
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const channel of ['banner', 'system'] as const) {
      if (!supportsNotificationChannel(event, channel)) continue;
      const enabled: unknown = Reflect.get(value, channel);
      if (typeof enabled === 'boolean') result[event][channel] = enabled;
    }
  }
  return result;
}
export function notificationGroupState(
  events: readonly NotificationEvent[],
  channel: NotificationChannel,
  values: NotificationEvents,
) {
  const supported = events.filter((event) => supportsNotificationChannel(event, channel));
  const count = supported.filter((event) => values[event][channel]).length;
  return {
    checked: supported.length > 0 && count === supported.length,
    mixed: count > 0 && count < supported.length,
  };
}
export const SCOPED_NOTIFICATION_EVENTS = [
  'specialCare',
  'groupMemberFocus',
  'mentionMe',
  'mentionAll',
  'replyMe',
  'redPacket',
  'keyword',
  'recall',
  'poke',
  'reaction',
  'inputStatus',
] as const;
export type ScopedNotificationEvent = (typeof SCOPED_NOTIFICATION_EVENTS)[number];
export const GROUP_ONLY_NOTIFICATION_EVENTS: ReadonlySet<ScopedNotificationEvent> = new Set([
  'groupMemberFocus',
  'mentionMe',
  'mentionAll',
  'replyMe',
  'keyword',
  'reaction',
]);
export const C2C_ONLY_NOTIFICATION_EVENTS: ReadonlySet<ScopedNotificationEvent> = new Set([
  'inputStatus',
]);
export function isScopedNotificationEvent(
  event: NotificationEvent,
): event is ScopedNotificationEvent {
  return SCOPED_NOTIFICATION_EVENTS.some((candidate) => candidate === event);
}
export const NOTIFICATION_SCOPE_OPTIONS = [
  { value: 'all', label: '全部适用会话' },
  { value: 'nonGroupAssistant', label: '非群助手会话' },
  { value: 'nonMuted', label: '非免打扰会话' },
  { value: 'selected', label: '指定会话' },
] as const;
export type NotificationScopeMode = (typeof NOTIFICATION_SCOPE_OPTIONS)[number]['value'];
export interface NotificationScope {
  mode: NotificationScopeMode;
  targets: string[];
}
export function isNotificationScopeMode(value: unknown): value is NotificationScopeMode {
  return NOTIFICATION_SCOPE_OPTIONS.some((option) => option.value === value);
}
export function normalizeNotificationScope(raw: unknown): NotificationScope {
  if (raw == null) return { mode: 'all', targets: [] };
  if (!raw || typeof raw !== 'object') return { mode: 'selected', targets: [] };
  const mode: unknown = Reflect.get(raw, 'mode');
  const targets: unknown = Reflect.get(raw, 'targets');
  return {
    mode: isNotificationScopeMode(mode) ? mode : 'selected',
    targets: Array.isArray(targets)
      ? [
          ...new Set(
            targets.filter(
              (value): value is string =>
                typeof value === 'string' && /^(c2c|group|dataline):.+/.test(value),
            ),
          ),
        ]
      : [],
  };
}

export function mutedFromNotifyLevel(level: number | undefined): boolean {
  return level !== undefined && level !== 0 && level !== 1;
}

export interface NotificationScopeConversation {
  key: string;
  muted: boolean;
  groupAssistant: boolean;
}

export function notificationScopeUsesConversationState(scope: NotificationScope): boolean {
  return scope.mode === 'nonGroupAssistant' || scope.mode === 'nonMuted';
}

export function notificationScopeIncludes(
  scope: NotificationScope,
  conversation: NotificationScopeConversation,
): boolean {
  switch (scope.mode) {
    case 'all':
      return true;
    case 'nonGroupAssistant':
      return !conversation.groupAssistant;
    case 'nonMuted':
      return !conversation.muted;
    case 'selected':
      return scope.targets.includes(conversation.key);
  }
}

export function notificationOverridePrefix(event: ScopedNotificationEvent) {
  return `override:${event}:`;
}

/** 账号和数据源由 ClientStateStore 绑定。只持久化明确选择的本群 UID，不推断 QQ 的屏蔽枚举。 */
export type GroupMemberNotice = 'focus' | 'shield';
export function isGroupMemberNoticeKey(key: string) {
  return /^member:[1-9]\d{0,14}:u_[A-Za-z0-9_-]{1,96}$/.test(key);
}

export function groupMemberNoticeKey(groupCode: string, uid: string) {
  const key = `member:${groupCode}:${uid}`;
  return isGroupMemberNoticeKey(key) ? key : undefined;
}

export function groupMemberNotice(
  records: Readonly<Record<string, unknown>>,
  groupCode: string,
  uid: string,
): GroupMemberNotice | undefined {
  const key = groupMemberNoticeKey(groupCode, uid);
  const value = key && Object.hasOwn(records, key) ? records[key] : undefined;
  return value === 'focus' || value === 'shield' ? value : undefined;
}

export function notificationOverrideKey(event: ScopedNotificationEvent, conversationKey: string) {
  return `${notificationOverridePrefix(event)}${conversationKey}`;
}

export function resolveRecallNotificationScope(
  records: Readonly<Record<string, unknown>> | undefined,
  legacyNotifyTargets?: readonly string[],
): NotificationScope {
  if (records?.recall != null) return normalizeNotificationScope(records.recall);
  if (legacyNotifyTargets?.length)
    return normalizeNotificationScope({ mode: 'selected', targets: legacyNotifyTargets });
  return { mode: 'selected', targets: [] };
}

export function hasRecallNotificationCandidates(
  records: Readonly<Record<string, unknown>> | undefined,
  legacyNotifyTargets?: readonly string[],
): boolean {
  const scope = resolveRecallNotificationScope(records, legacyNotifyTargets);
  if (scope.mode !== 'selected' || scope.targets.length > 0) return true;
  if (!records) return false;
  const prefix = notificationOverridePrefix('recall');
  return Object.entries(records).some(([key, value]) => key.startsWith(prefix) && value === true);
}

export function isNotificationOverrideKey(key: string): boolean {
  const match = /^override:([^:]+):(c2c|group|dataline):.+$/.exec(key);
  const event = SCOPED_NOTIFICATION_EVENTS.find((candidate) => candidate === match?.[1]);
  if (!event) return false;
  if (match?.[2] === 'dataline') return event === 'recall';
  if (match?.[2] === 'group') return !C2C_ONLY_NOTIFICATION_EVENTS.has(event);
  return !GROUP_ONLY_NOTIFICATION_EVENTS.has(event);
}

export function conversationNotificationOverride(
  records: Readonly<Record<string, unknown>>,
  event: ScopedNotificationEvent,
  conversationKey: string,
): boolean | undefined {
  const value = records[notificationOverrideKey(event, conversationKey)];
  return typeof value === 'boolean' ? value : undefined;
}

export function conversationNotificationIncluded(
  records: Readonly<Record<string, unknown>>,
  event: ScopedNotificationEvent,
  conversation: NotificationScopeConversation,
): boolean {
  const scope =
    event === 'recall'
      ? resolveRecallNotificationScope(records)
      : normalizeNotificationScope(records[event]);
  return (
    conversationNotificationOverride(records, event, conversation.key) ??
    notificationScopeIncludes(scope, conversation)
  );
}
