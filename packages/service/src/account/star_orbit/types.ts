/**
 * 社交星轨延时摄影（Star Orbit Timelapse）核心领域类型。
 *
 * 严格只读 `nt_msg.db`（统一走列 40050，绝不使用 40058），
 * 聚合结果落本地派生 SQLite 缓存并按需计算，零启动开销。
 */

export type StarOrbitConversationKind = 'c2c' | 'group';

export type StarOrbitCacheStatus = 'hit' | 'incremental' | 'rebuilt';

/** 单个会话在单个北京自然月（YYYY-MM）内的聚合指标。 */
export interface StarOrbitMonthlyCell {
  total: number;
  sent: number;
  received: number;
  /**
   * 双向互动度（0..1）：
   * - 私聊：`2 * min(sent, received) / total`（越接近 1 表示越均衡的双向奔赴）；
   * - 群聊：体现「我」在群里的参与活跃比例（平滑归一化到 0..1）。
   */
  reciprocity: number;
  activeDays: number;
  /** 综合互动强度分（对数消息量 × 双向权重 + 活跃天数加权）。 */
  intensity: number;
  /** 当月归一化轨道热度（0..1，1 表示当月最亮/最近轨星体）。 */
  orbitStrength: number;
  /** 当月热度排名（从 1 开始）。 */
  orbitRank: number;
  firstTime: number;
  lastTime: number;
}

/** 星盘中的一颗星体（一个好友或一个群聊）。 */
export interface StarOrbitNode {
  /** 全局唯一键：`c2c:<peerUid>` 或 `group:<groupCode>`。 */
  id: string;
  kind: StarOrbitConversationKind;
  /** 原始会话键：私聊为 `peerUid`，群聊为 `groupCode`。 */
  targetId: string;
  /** 私聊对端 QQ 号（用于拉取真实头像；缺失时为空串），群聊等于 `groupCode`。 */
  uin: string;
  name: string;
  firstMonth: string;
  lastMonth: string;
  peakMonth: string;
  peakTotal: number;
  lifetimeTotal: number;
  lifetimeSent: number;
  lifetimeReceived: number;
  lifetimeReciprocity: number;
  activeMonths: number;
  /** 基于 `id` 派生的稳定 0..1 散列值，用于轨道初始相角与星体色彩微调。 */
  seed: number;
  /** `YYYY-MM` -> 当月聚合指标（仅包含有互动的月份）。 */
  months: Record<string, StarOrbitMonthlyCell>;
}

/** 单月全局快照摘要（驱动底部时间轴直方图与月度快照卡片）。 */
export interface StarOrbitMonthSummary {
  month: string;
  totalMessages: number;
  c2cMessages: number;
  groupMessages: number;
  activeNodes: number;
  activeFriends: number;
  activeGroups: number;
  newcomers: number;
  topNodeId: string | null;
  topNodeName: string | null;
  topNodeKind: StarOrbitConversationKind | null;
  topNodeTotal: number;
}

export interface StarOrbitSelfIdentity {
  uin: string;
  uid: string;
  name: string;
}

/** 星盘总览完整数据集。 */
export interface StarOrbitDataset {
  self: StarOrbitSelfIdentity;
  months: string[];
  monthSummaries: StarOrbitMonthSummary[];
  nodes: StarOrbitNode[];
  totalConversations: number;
  totalMessages: number;
  cacheStatus: StarOrbitCacheStatus;
  generatedAt: number;
}

/** 当月高频词条目（0 外部依赖本地轻量分词产出）。 */
export interface StarOrbitKeyword {
  word: string;
  count: number;
  /** 相对最高频词的归一化权重（0..1）。 */
  weight: number;
}

/** 供直跳原消息 / 详情卡展示的代表性消息摘要。 */
export interface StarOrbitSampleMessage {
  msgId: string;
  msgSeq: string;
  sendTime: number;
  senderUid: string;
  senderName: string;
  isMine: boolean;
  previewText: string;
}

/** 单个星体在指定月份的深潜详情。 */
export interface StarOrbitNodeMonthDetail {
  kind: StarOrbitConversationKind;
  targetId: string;
  month: string;
  name: string;
  uin: string;
  stats: {
    total: number;
    sent: number;
    received: number;
    reciprocity: number;
    activeDays: number;
    prevMonth: string | null;
    prevMonthTotal: number;
    nextMonth: string | null;
    nextMonthTotal: number;
  };
  keywords: StarOrbitKeyword[];
  samples: StarOrbitSampleMessage[];
  sampledMessages: number;
}

export interface StarOrbitOverviewOptions {
  forceRefresh?: boolean;
  maxNodes?: number;
}

export interface StarOrbitNodeDetailRequest {
  kind: StarOrbitConversationKind;
  targetId: string;
  month: string;
  keywordLimit?: number;
  sampleLimit?: number;
}
