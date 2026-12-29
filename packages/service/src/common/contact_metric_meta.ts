export type ContactMetric =
  | 'level'
  | 'likeCount'
  | 'addedAt'
  | 'direction'
  | 'commonFriends'
  | 'commonGroups'
  | 'friendCount'
  | 'activityScore'
  | 'energy'
  | 'intimacy'
  | 'intimacyScore'
  | 'source'
  | 'sourceGroup'
  | 'schools'
  | 'joinedAt'
  | 'grade'
  | 'freezeState'
  | 'profileDetails'
  | 'qqShow'
  | 'groupList';

/**
 * 仅记录刷新新鲜度时间戳的辅助标记（不存指标值、不进字段历史、不按值对比）。
 * 统一收纳于 `CONTACT_REFRESH_SCOPES`，供单源元数据与缓存读写共同消费。
 */
export const CONTACT_REFRESH_SCOPES = ['profileDetails', 'qqShow', 'groupList'] as const;
export type ContactRefreshScope = (typeof CONTACT_REFRESH_SCOPES)[number];

const REFRESH_SCOPE_SET = new Set<string>(CONTACT_REFRESH_SCOPES);

export interface ContactMetricMeta {
  readonly key: ContactMetric;
  readonly label: string;
  readonly target: 'friend' | 'group';
  /** `'refreshScope'` 仅记录新鲜度时间戳，不存指标值也不写入字段历史。 */
  readonly kind: 'value' | 'refreshScope';
  /** 仅面向普通个人好友有效，机器人/企点账号跳过。 */
  readonly personalOnly?: boolean;
  /** 随批量接口一起刷新。 */
  readonly batch?: boolean;
}

/** 单源联系人指标元数据定义（供 IPC schema、刷新策略与展示文案共用）。 */
export const CONTACT_METRIC_META: Readonly<Record<ContactMetric, ContactMetricMeta>> = {
  level: { key: 'level', label: 'QQ 等级', target: 'friend', kind: 'value' },
  likeCount: {
    key: 'likeCount',
    label: '获赞数',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  addedAt: { key: 'addedAt', label: '添加时间', target: 'friend', kind: 'value' },
  direction: { key: 'direction', label: '添加方向', target: 'friend', kind: 'value' },
  commonFriends: {
    key: 'commonFriends',
    label: '共同好友数',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  commonGroups: {
    key: 'commonGroups',
    label: '共同群聊',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  friendCount: { key: 'friendCount', label: '群内好友数', target: 'group', kind: 'value' },
  activityScore: { key: 'activityScore', label: '群活跃度', target: 'group', kind: 'value' },
  energy: {
    key: 'energy',
    label: 'QQ 能量值',
    target: 'friend',
    kind: 'value',
    personalOnly: true,
  },
  intimacy: { key: 'intimacy', label: '密友值', target: 'friend', kind: 'value', batch: true },
  intimacyScore: {
    key: 'intimacyScore',
    label: '亲密度',
    target: 'friend',
    kind: 'value',
    batch: true,
  },
  source: { key: 'source', label: '添加来源', target: 'friend', kind: 'value' },
  sourceGroup: { key: 'sourceGroup', label: '来源群', target: 'friend', kind: 'value' },
  schools: { key: 'schools', label: '学校', target: 'friend', kind: 'value' },
  joinedAt: { key: 'joinedAt', label: '我的入群时间', target: 'group', kind: 'value' },
  grade: { key: 'grade', label: '群等级', target: 'group', kind: 'value' },
  freezeState: { key: 'freezeState', label: '冻结状态', target: 'group', kind: 'value' },
  profileDetails: {
    key: 'profileDetails',
    label: '详细资料',
    target: 'friend',
    kind: 'refreshScope',
  },
  qqShow: {
    key: 'qqShow',
    label: 'QQ 秀',
    target: 'friend',
    kind: 'refreshScope',
    personalOnly: true,
  },
  groupList: {
    key: 'groupList',
    label: '群云端资料',
    target: 'group',
    kind: 'refreshScope',
    batch: true,
  },
};

export const CONTACT_METRICS: readonly [ContactMetric, ...ContactMetric[]] = Object.keys(
  CONTACT_METRIC_META,
) as [ContactMetric, ...ContactMetric[]];

export function isContactMetric(value: unknown): value is ContactMetric {
  return typeof value === 'string' && Object.hasOwn(CONTACT_METRIC_META, value);
}

export function isContactRefreshScope(metric: ContactMetric): metric is ContactRefreshScope {
  return REFRESH_SCOPE_SET.has(metric);
}

export function isPersonalContactMetric(metric: string): boolean {
  return isContactMetric(metric) && CONTACT_METRIC_META[metric].personalOnly === true;
}

export function isNonPersonalContact(contact?: {
  kind?: string;
  isBot?: boolean;
  extInfo?: { isEnterprise?: boolean } | null;
}): boolean {
  return Boolean(contact?.isBot || contact?.kind === 'bot' || contact?.extInfo?.isEnterprise);
}
