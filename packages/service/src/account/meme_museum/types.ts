/**
 * 表情包博物馆 & 梗起源考古 — 共享领域类型定义。
 */

export type MemeKind = 'pic' | 'mface' | 'superface';

export type MemeSubtype =
  | 'custom_emoji'
  | 'hot_pic'
  | 'dipper_emoji'
  | 'smart_emoji'
  | 'related_emoji'
  | 'market_face'
  | 'super_emoji'
  | 'normal_pic';

export type MemeFilterCategory = 'all' | 'explicit' | 'reused' | 'market';
export type MemeSortBy = 'hot' | 'earliest' | 'spread';
export type MemeScanMode = 'resume' | 'incremental' | 'rebuild';

export type MemeScanPhase =
  | 'idle'
  | 'scanning_group'
  | 'scanning_c2c'
  | 'paused'
  | 'completed'
  | 'error';

/** 从单条消息 `40800` protobuf 中提取出的单次表情/梗图命中。 */
export interface ExtractedMemeOccurrence {
  memeKey: string;
  kind: MemeKind;
  subtype: MemeSubtype;
  isExplicit: boolean;
  md5: string;
  fileName: string;
  fileToken: string;
  originalUrl: string;
  packId: number;
  marketHash: string;
  faceId: number;
  label: string;
  width: number;
  height: number;
  isAnimated: boolean;
  picSubType: number;
  convType: 'group' | 'c2c';
  convId: string;
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  /** Unix 秒（来自 `"40050"`）。 */
  sendTime: number;
}

/** 持久化扫描游标与状态。 */
export interface MemeScanCursorState {
  groupCursorRowId?: string;
  groupComplete: boolean;
  c2cCursorRowId?: string;
  c2cComplete: boolean;
  scannedBatches: number;
  scannedMessages: number;
  matchedEvents: number;
  lastSendTime: number;
  updatedAt: number;
}

export interface MemeMuseumStats {
  /** 入馆藏品总数（显式表情 + 跨消息复用≥2的梗图）。 */
  qualifiedCount: number;
  /** 显式表情数（含自定义、热图、商城、超级表情）。 */
  explicitCount: number;
  /** 普通图片中复用≥2次晋升的梗图数。 */
  reusedMemeCount: number;
  /** 商城表情数。 */
  marketFaceCount: number;
  /** 超级表情数。 */
  superEmojiCount: number;
  /** 跨≥2个会话/群聊传播的梗图数。 */
  crossGroupMemeCount: number;
  /** 馆藏总出场次数。 */
  totalMemeUses: number;
  /** 过滤掉的单次普通图数量（用于向用户透明展示滤噪成果）。 */
  filteredSinglePhotoCount: number;
}

/** 实时扫描进度快照（如实展示批次与条目，不硬算假百分比）。 */
export interface MemeScanProgress {
  phase: MemeScanPhase;
  running: boolean;
  paused: boolean;
  complete: boolean;
  hasData: boolean;
  currentTable?: 'group' | 'c2c';
  scannedBatches: number;
  scannedMessages: number;
  matchedEvents: number;
  lastSendTime: number;
  updatedAt: number;
  error?: string;
  stats: MemeMuseumStats;
}

/** 博物馆列表中的单张藏品摘要。 */
export interface MemeItemSummary {
  memeKey: string;
  /** 档案编号，如 `MM-2024-A3F9B2`。 */
  archiveCode: string;
  kind: MemeKind;
  subtype: MemeSubtype;
  isExplicit: boolean;
  md5: string;
  fileName: string;
  fileToken: string;
  originalUrl: string;
  packId: number;
  marketHash: string;
  faceId: number;
  label: string;
  width: number;
  height: number;
  isAnimated: boolean;
  picSubType: number;
  /** 跨消息出场次数。 */
  msgCount: number;
  /** 使用过该表情的人数。 */
  uniqueSenders: number;
  /** 传播过的会话数（含群与私聊）。 */
  spreadConvCount: number;
  /** 传播过的群聊数。 */
  spreadGroupCount: number;
  /** 首次出现时间（unix 秒，来自 `"40050"`）。 */
  firstTime: number;
  firstConvType: 'group' | 'c2c';
  firstConvId: string;
  firstConvName: string;
  firstSenderUid: string;
  firstSenderUin: string;
  firstSenderName: string;
  firstMsgId: string;
  firstMsgSeq: string;
  /** 最近出现时间（unix 秒）。 */
  lastTime: number;
  lastFileName: string;
  lastFileToken: string;
  lastOriginalUrl: string;
  lastSendTimeMs: number;
}

/** 跨群扩散链的单个节点（首次传入某个群/会话的记录）。 */
export interface MemeSpreadNode {
  convType: 'group' | 'c2c';
  convId: string;
  convName: string;
  firstTime: number;
  senderUid: string;
  senderUin: string;
  senderName: string;
  msgId: string;
  msgSeq: string;
  useCount: number;
  /** 是否为首发起源节点。 */
  isOrigin: boolean;
}

/** 单张藏品的高频使用者。 */
export interface MemeTopSender {
  senderUid: string;
  senderUin: string;
  senderName: string;
  useCount: number;
  firstTime: number;
  lastTime: number;
}

/** 梗起源考古卡详情。 */
export interface MemeItemDetail {
  item: MemeItemSummary;
  spreadChain: MemeSpreadNode[];
  topSenders: MemeTopSender[];
}

export interface MemeMuseumListRequest {
  filter?: MemeFilterCategory;
  sort?: MemeSortBy;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface MemeMuseumListResponse {
  items: MemeItemSummary[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number;
}

/** 供货商榜 / 偷图二传榜条目。 */
export interface MemeRankEntry {
  rank: number;
  senderKey: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  /** 供货商榜：首发入馆藏品数。 */
  originCount: number;
  /** 供货商榜：首发且跨会话/复用≥3次的爆款数。 */
  viralOriginCount: number;
  /** 供货商榜：所首发藏品累计被传播总次数。 */
  totalDownstreamUses: number;
  /** 偷图/二传榜：跨群首发搬运次数（将梗图首次带入新群/会话）。 */
  carryCount: number;
  /** 偷图/二传榜：复用他人首发梗图的总次数。 */
  reuseCount: number;
  /** 偷图/二传榜：复用的不同梗图种数。 */
  distinctMemesUsed: number;
  /** 综合排名得分。 */
  score: number;
  /** 代表作缩略图（最多 4 张）。 */
  representativeMemes: MemeItemSummary[];
}

export interface MemeLeaderboardsResult {
  suppliers: MemeRankEntry[];
  porters: MemeRankEntry[];
}

export interface MemeFavoriteResult {
  ok: boolean;
  status: 'added' | 'already_exists' | 'missing_local_file' | 'offline' | 'unsupported' | 'error';
  message: string;
  emojiId?: string;
}

export interface MemeExportItemFailure {
  memeKey: string;
  label: string;
  reason: string;
}

export interface MemeExportPackResult {
  saved: boolean;
  canceled?: boolean;
  path?: string;
  fileName?: string;
  exportedCount: number;
  missingCount: number;
  skippedUnsupportedCount: number;
  failures: MemeExportItemFailure[];
  error?: string;
}
