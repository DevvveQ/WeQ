/**
 * 「那年今日」与「时光日历」统一多源回忆引擎共享数据结构。
 *
 * 零 Node / 宿主依赖，浏览器渲染进程可直接从 `@weq/service/on-this-day` 导入。
 */

export type OnThisDayConvKind = 'c2c' | 'group';

export type OnThisDayAnchorConvKind = 'c2c' | 'group' | 'dataline' | 'guild';

export type OnThisDayChatScope = 'all' | 'c2c' | 'group';

export type OnThisDayScope =
  | { kind: 'all' }
  | { kind: 'person'; uid?: string; uin?: string; groupCodes?: string[] }
  | { kind: 'group'; groupCode: string };

export type OnThisDayMemorySource =
  | 'chat_highlight'
  | 'chat_photo'
  | 'collection'
  | 'group_essence'
  | 'group_bulletin'
  | 'friend_birthday'
  | 'group_anniversary'
  | 'friend_anniversary'
  | 'dataline'
  | 'file_assistant'
  | 'guild_dm'
  | 'qzone_memory'
  | 'signature_history'
  | 'avatar_history'
  | 'sports_steps'
  | 'anti_recall'
  | 'meme_first_seen'
  | 'contact_change'
  | 'mail';

/** 允许进入主页胶囊候选池的来源（严格排除 anti_recall）。 */
export type OnThisDayCapsuleSource = Exclude<OnThisDayMemorySource, 'anti_recall'>;

export interface OnThisDayConversation {
  kind: OnThisDayConvKind;
  /** 群聊为 groupCode，私聊为 targetUid。 */
  conv: string;
  /** 用于头像解析：群聊为 groupCode，私聊为 peer uin（可能为空串）。 */
  uin: string;
  name: string;
  avatarUrl: string | null;
  messageCount: number;
  sentCount: number;
  firstMsgId: string;
  firstMsgSeq: string;
  firstSendTime: number;
  sampleMsgId: string;
  sampleMsgSeq: string;
  sampleSendTime: number;
}

export interface OnThisDayPhoto {
  /** 去重后的稳定标识（优先 32 位小写 md5，缺失时退回 msgId:index 或在线图 ID）。 */
  id: string;
  md5?: string;
  fileName: string;
  fileToken: string;
  originalUrl?: string;
  thumbnailUrl?: string;
  localPath?: string;
  imgWidth: number;
  imgHeight: number;
  fileSize: number;
  kind: OnThisDayConvKind;
  conv: string;
  convName: string;
  senderName: string;
  senderUid: string;
  senderUin: string;
  msgId: string;
  msgSeq: string;
  /** unix 秒。 */
  sendTime: number;
  /** 北京时间 HH:mm。 */
  timeText: string;
  /** 照片来源：聊天本地缓存 / QQ 空间在线 / 收藏。 */
  source?: 'chat' | 'qzone' | 'collection';
  /** 是否命中本地可展示原图或缓存。 */
  isLocalCached?: boolean;
}

/** 未缓存且仅存于远端的历史图片元信息（不填入照片墙灰卡，仅供按需提示）。 */
export interface OnThisDayExpiredPhoto {
  id: string;
  md5?: string;
  fileName: string;
  kind: OnThisDayConvKind;
  conv: string;
  convName: string;
  senderName: string;
  msgId: string;
  msgSeq: string;
  sendTime: number;
  timeText: string;
}

/** 高光语录的同会话相邻微上下文消息。 */
export interface OnThisDayContextMessage {
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  isSelf: boolean;
  text: string;
  sendTime: number;
  timeText: string;
}

export interface OnThisDayHighlight {
  id: string;
  kind: OnThisDayConvKind;
  conv: string;
  convName: string;
  convUin: string;
  convAvatarUrl: string | null;
  senderName: string;
  senderUid: string;
  senderUin: string;
  isSelf: boolean;
  text: string;
  msgId: string;
  msgSeq: string;
  /** unix 秒。 */
  sendTime: number;
  /** 北京时间 HH:mm。 */
  timeText: string;
  /** 紧邻前文（同会话、紧凑时间窗内 1–2 条）。 */
  contextBefore?: OnThisDayContextMessage[];
  /** 紧邻后文（同会话、紧凑时间窗内 1–2 条）。 */
  contextAfter?: OnThisDayContextMessage[];
  /** 与该高光同一会话（优先同条消息或近邻时间）的本地可见照片。 */
  matchedPhoto?: OnThisDayPhoto;
}

// ── Tier 1：本地高价值来源 ───────────────────────────────────────────────────

export interface OnThisDayCollectionItem {
  id: string;
  cid: string;
  kind: string;
  title: string;
  excerpt: string;
  url?: string;
  thumbnailUrl?: string;
  localPath?: string;
  authorName: string;
  authorUid?: string;
  authorUin?: string;
  groupCode?: string;
  groupName?: string;
  /** unix 秒。 */
  timestamp: number;
  timeText: string;
}

export interface OnThisDayGroupEssenceItem {
  id: string;
  groupCode: string;
  groupName: string;
  groupAvatarUrl: string | null;
  msgSeq: string;
  msgId?: string;
  senderUin: string;
  senderName: string;
  operatorUin: string;
  operatorName: string;
  messagePreview: string;
  timestamp: number;
  timeText: string;
}

export interface OnThisDayGroupBulletinItem {
  id: string;
  groupCode: string;
  groupName: string;
  groupAvatarUrl: string | null;
  fid: string;
  publisherUid: string;
  publisherName: string;
  text: string;
  timestamp: number;
  timeText: string;
}

export interface OnThisDayFriendBirthday {
  id: string;
  uid: string;
  uin: string;
  name: string;
  avatarUrl: string | null;
  birthYear?: number;
  birthMonth: number;
  birthDay: number;
  turningAge?: number;
}

export type OnThisDayAnniversaryKind = 'group_join' | 'group_create' | 'friend_added';

export interface OnThisDayAnniversaryItem {
  id: string;
  kind: OnThisDayAnniversaryKind;
  targetId: string;
  targetUin: string;
  targetName: string;
  avatarUrl: string | null;
  subtitle?: string;
  verifyMsg?: string;
  sourceText?: string;
  timestamp: number;
  timeText: string;
}

// ── Tier 2：本地消息与文件完整性 ──────────────────────────────────────────────

export interface OnThisDayDatalineItem {
  id: string;
  conv: string;
  deviceName: string;
  msgId: string;
  msgSeq: string;
  text: string;
  hasMedia: boolean;
  sendTime: number;
  timeText: string;
}

export interface OnThisDayFileItem {
  id: string;
  fileName: string;
  fileHash: string;
  fileSize: number;
  msgId: string;
  peerUid: string;
  peerName: string;
  senderUid: string;
  senderName: string;
  localPath?: string;
  localExists: boolean;
  timestamp: number;
  timeText: string;
}

export interface OnThisDayGuildDmItem {
  id: string;
  nodeId: string;
  guildName: string;
  peerName: string;
  msgId: string;
  msgSeq: string;
  isSelf: boolean;
  text: string;
  sendTime: number;
  timeText: string;
}

// ── Tier 3：在线懒加载补全（不阻塞首屏，按日落盘缓存） ────────────────────────

export interface OnThisDayQzoneMemoryItem {
  id: string;
  year: number;
  key: string;
  uin: string;
  nickname: string;
  appid: number;
  text: string;
  imageUrls: string[];
  timestamp: number;
  timeText: string;
}

export interface OnThisDaySignatureItem {
  id: string;
  year: number;
  targetUin: string;
  text: string;
  action?: string | null;
  location?: string | null;
  likes?: string | null;
  timestamp: number;
  timeText: string;
}

export interface OnThisDayAvatarHistoryItem {
  id: string;
  year: number;
  url: string;
  thumbnailUrl: string;
  firstUsedAt: number | null;
  lastUsedAt: number | null;
  matchKind: 'changed_on_day' | 'used_on_day';
  timestamp: number;
  timeText: string;
}

export interface OnThisDaySportsStepsItem {
  id: string;
  year: number;
  dateKey: string;
  targetUin: string;
  daySteps: number;
  praiseCount: number;
  timestamp: number;
}

// ── Tier 4：WeQ 本地彩蛋（只读已有库，不触发扫描，防撤回永不进主页胶囊） ──────

export interface OnThisDayRecalledItem {
  id: string;
  kind: 'c2c' | 'group' | 'dataline';
  conv: string;
  convName: string;
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderName: string;
  revokeUid: string;
  revokeName: string;
  text: string;
  recallTs: number;
  timeText: string;
  source: 'recall_log' | 'recall_archive';
}

export interface OnThisDayMemeItem {
  id: string;
  memeKey: string;
  archiveCode: string;
  label: string;
  md5: string;
  fileName: string;
  fileToken: string;
  originalUrl: string;
  msgCount: number;
  spreadConvCount: number;
  firstConvType: OnThisDayConvKind;
  firstConvId: string;
  firstConvName: string;
  firstSenderUid: string;
  firstSenderName: string;
  firstMsgId: string;
  firstMsgSeq: string;
  firstTime: number;
  timeText: string;
}

export interface OnThisDayContactChangeItem {
  id: string;
  entity: string;
  entityKind: 'person' | 'group';
  targetId: string;
  targetName: string;
  field: string;
  fieldLabel: string;
  valueText: string;
  previousValueText?: string;
  observedAt: number;
  timeText: string;
}

// ── Tier 5：显式勾选可选（默认关闭） ──────────────────────────────────────────

export interface OnThisDayMailItem {
  id: string;
  mailId: string;
  folderId: number;
  subject: string;
  snippet: string;
  senderName: string;
  senderEmail: string;
  hasAttachments: boolean;
  timestamp: number;
  timeText: string;
}

// ── 核心年度切片与响应结构 ────────────────────────────────────────────────────

export interface OnThisDayYearSlice {
  year: number;
  /** 北京日期 YYYY-MM-DD。 */
  dateKey: string;
  /** 距离当前北京年份的差值（0 表示今年，正整数表示 N 年前）。 */
  yearsAgo: number;
  /** 如「今年」「1 年前」「3 年前」。 */
  eraLabel: string;
  totalMessages: number;
  c2cMessages: number;
  groupMessages: number;
  activeConversations: number;
  conversations: OnThisDayConversation[];
  /** 仅返回本地可展示/已缓存实拍照片（以及已有缓存中的在线空间图），不填灰卡。 */
  photos: OnThisDayPhoto[];
  /** 未缓存/仅远端的历史图片数量（用于按需提示而非灰卡占位）。 */
  expiredPhotoCount: number;
  /** 最多保留前 24 条未缓存图片元信息，供按需提示或跳转原消息。 */
  expiredPhotos?: OnThisDayExpiredPhoto[];
  highlights: OnThisDayHighlight[];

  // Tier 1
  collections: OnThisDayCollectionItem[];
  groupEssences: OnThisDayGroupEssenceItem[];
  groupBulletins: OnThisDayGroupBulletinItem[];
  anniversaries: OnThisDayAnniversaryItem[];

  // Tier 2
  datalineItems: OnThisDayDatalineItem[];
  files: OnThisDayFileItem[];
  guildDms: OnThisDayGuildDmItem[];

  // Tier 3（仅当当日磁盘缓存已就绪时同口径水合，绝不触发同步网络请求）
  qzoneMemories?: OnThisDayQzoneMemoryItem[];
  signatures?: OnThisDaySignatureItem[];
  avatars?: OnThisDayAvatarHistoryItem[];
  sportsSteps?: OnThisDaySportsStepsItem[];

  // Tier 4
  recalledMessages: OnThisDayRecalledItem[];
  firstSeenMemes: OnThisDayMemeItem[];
  contactChanges: OnThisDayContactChangeItem[];

  // Tier 5（仅显式 includeMail: true 时填充）
  mails?: OnThisDayMailItem[];
}

export interface OnThisDayResponse {
  month: number;
  day: number;
  /** 若按单日 YYYY-MM-DD 查询，返回该年份；跨年 MM-DD 切片时为 undefined。 */
  singleYear?: number;
  todayYear: number;
  todayMonth: number;
  todayDay: number;
  isToday: boolean;
  isBlindBox: boolean;
  /** 盲盒抽中的具体历史年份（便于前端自动聚焦/高亮该年份版块）。 */
  blindBoxYear?: number;
  scope: OnThisDayScope;
  chatScope: OnThisDayChatScope;
  /** 本月-日在历史上命中的年份数量。 */
  totalYears: number;
  earliestYear: number | null;
  totalMessagesAcrossYears: number;
  /** 该账号全历史是否存在任意真实消息（用于区分空库与今日无记录）。 */
  hasAnyHistory: boolean;
  /** 今日（或指定 MM-DD）过生日的好友列表（严格过滤 buddy_list）。 */
  birthdays: OnThisDayFriendBirthday[];
  years: OnThisDayYearSlice[];
}

/** 主页胶囊与未来每日简报共用的高信噪比候选回忆锚点。 */
export interface OnThisDayCapsuleItem {
  id: string;
  source: OnThisDayCapsuleSource;
  year: number;
  month: number;
  day: number;
  dateKey: string;
  yearsAgo: number;
  eraLabel: string;
  /** 对应 `getDay` 返回切片内的条目 ID，保证点击 100% 精准定位。 */
  anchorId: string;
  convKind?: OnThisDayAnchorConvKind;
  conv?: string;
  convUin?: string;
  convName?: string;
  convAvatarUrl?: string | null;
  msgId?: string;
  msgSeq?: string;
  title: string;
  excerpt: string;
  badge: string;
  /** 严格同会话/同条目的可见缩略图（绝不跨会话混拼）。 */
  thumbnailPhoto?: OnThisDayPhoto;
  /** 非聊天图源（空间/收藏/历史头像等）的缩略图 URL。 */
  thumbnailUrl?: string;
  sendTime?: number;
  timeText?: string;
  score: number;
}

export interface OnThisDaySummary {
  hasData: boolean;
  month: number;
  day: number;
  todayDateKey: string;
  /** 历史上今日有记录的往年数量（不含今年）。 */
  yearCount: number;
  featuredYear: number;
  yearsAgo: number;
  /** 如「3 年前的今天」。 */
  eraLabel: string;
  totalMessages: number;
  convKind: OnThisDayConvKind;
  conv: string;
  convName: string;
  convUin: string;
  convAvatarUrl: string | null;
  /** 精选摘录或简洁概况。 */
  excerpt: string;
  /** 严格匹配 featured 条目所属会话的缩略图（绝不跨会话错配）。 */
  thumbnailPhoto?: OnThisDayPhoto;
  computedAt: number;
  /** 6–12 条跨年份、跨来源的高信噪比候选条目（绝不含 anti_recall）。 */
  candidates: OnThisDayCapsuleItem[];
  /** 首推锚点（通常等价于 `candidates[0]`）。 */
  featuredAnchor?: OnThisDayCapsuleItem;
  /** 今日过生日的好友数量（供每日简报与胶囊提示）。 */
  birthdayCount: number;
  birthdays: OnThisDayFriendBirthday[];
  /** 各来源命中计数（不含 anti_recall），供未来主页每日简报直接消费。 */
  sourceCounts: Partial<Record<OnThisDayCapsuleSource, number>>;
}

// ── 月历标记与在线补全接口类型 ────────────────────────────────────────────────

export interface OnThisDayMonthMarkDay {
  day: number;
  dateKey: string;
  messageCount: number;
  c2cCount: number;
  groupCount: number;
  /** 该月-日在历史其他年份是否存在同日回忆（用于「那年今日」星标提示）。 */
  hasOnThisDayMemories: boolean;
  sources: OnThisDayMemorySource[];
  specialCount: number;
  hasBirthday?: boolean;
  hasAnniversary?: boolean;
  hasCollection?: boolean;
  hasEssence?: boolean;
}

export interface OnThisDayMonthMarksOptions {
  year: number;
  month: number;
  scope?: OnThisDayScope;
  chatScope?: OnThisDayChatScope;
  excludeHidden?: boolean;
  excludeDeleted?: boolean;
  excludedConversations?: Array<{ kind: OnThisDayConvKind; conv: string }>;
}

export interface OnThisDayMonthMarksResponse {
  year: number;
  month: number;
  daysInMonth: number;
  scope: OnThisDayScope;
  days: Record<string, OnThisDayMonthMarkDay>;
  dayList: OnThisDayMonthMarkDay[];
}

export interface OnThisDayOnlineEnrichmentOptions {
  month?: number;
  day?: number;
  /** 单日模式（指定 YYYY 时仅查该年）。 */
  year?: number;
  /** 跨年模式目标年份清单。 */
  years?: number[];
  scope?: OnThisDayScope;
  forceRefresh?: boolean;
  includeQzone?: boolean;
  includeSignatures?: boolean;
  includeAvatars?: boolean;
  includeSports?: boolean;
  /** Tier 5：QQ 邮箱当日邮件，默认 false，仅显式传 true 时查询。 */
  includeMail?: boolean;
}

export interface OnThisDayOnlineEnrichmentResponse {
  month: number;
  day: number;
  singleYear?: number;
  isToday: boolean;
  fromCache: boolean;
  fetchedAt: number;
  qzoneSkippedReason?: 'only_supported_for_today' | 'provider_unavailable' | 'disabled';
  qzoneMemories: OnThisDayQzoneMemoryItem[];
  qzonePhotos: OnThisDayPhoto[];
  signatures: OnThisDaySignatureItem[];
  avatars: OnThisDayAvatarHistoryItem[];
  sportsSteps: OnThisDaySportsStepsItem[];
  mails: OnThisDayMailItem[];
  errors: Partial<Record<'qzone' | 'signatures' | 'avatars' | 'sports' | 'mail', string>>;
}

export interface OnThisDayQueryOptions {
  month?: number;
  day?: number;
  /** 可选单日模式：传入年份 YYYY 时仅切片该单日 YYYY-MM-DD。 */
  year?: number;
  /** 是否包含当年（默认 true，并在结果中清晰标注「今年」与「N 年前」）。 */
  includeCurrentYear?: boolean;
  chatScope?: OnThisDayChatScope;
  scope?: OnThisDayScope;
  /** 可选来源白名单；未传时默认启用 Tier 1/2/4 全部本地来源（Tier 5 mail 默认关闭）。 */
  enabledSources?: OnThisDayMemorySource[];
  /** Tier 5 显式开关（默认 false）。 */
  includeMail?: boolean;
  excludeHidden?: boolean;
  excludeDeleted?: boolean;
  excludedConversations?: Array<{ kind: OnThisDayConvKind; conv: string }>;
  maxConversations?: number;
  maxPhotos?: number;
  maxHighlights?: number;
}

export interface OnThisDayRandomOptions {
  /** 本轮已抽过的 YYYY-MM-DD，避免连抽重复。 */
  excludeDateKeys?: string[];
  /** 是否尽量避开今日（当存在其他历史日期时，默认 true）。 */
  excludeCurrentDay?: boolean;
  includeCurrentYear?: boolean;
  chatScope?: OnThisDayChatScope;
  scope?: OnThisDayScope;
  excludeHidden?: boolean;
  excludeDeleted?: boolean;
  excludedConversations?: Array<{ kind: OnThisDayConvKind; conv: string }>;
}
