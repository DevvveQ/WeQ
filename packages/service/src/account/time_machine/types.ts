/**
 * 「时光机」(Time Machine) 全局只读历史模拟服务共享类型。
 *
 * 约定：
 * - 所有时间均为 unix 秒，所有日期切片严格按北京时间（UTC+8）。
 * - 所有对外 wire 字段不含 `bigint`，可直接经 tRPC / electron-trpc 传输。
 * - 任何查询严格满足 `<= asOfSec`，绝不泄露目标时刻之后的未来数据。
 */

import type { MsgDecoration, SetEmojiItem } from '@weq/codec';
import type { EmptyMessageKind } from '../../common/empty_message';
import type { RenderElement } from '../msg_view';

export type TimeMachineConvKind = 'c2c' | 'group' | 'dataline';

export interface TimeMachineConvFilter {
  /** 需要排除的隐藏会话（支持传 `conv` 或 `${kind}:${conv}`）。 */
  hiddenConvs?: readonly string[];
  /** 需要排除的已删除会话（支持传 `conv` 或 `${kind}:${conv}`）。 */
  deletedConvs?: readonly string[];
}

export interface TimeMachineListConversationsInput extends TimeMachineConvFilter {
  /** 目标时间点（unix 秒，闭区间截断：严格仅统计 "40050" <= asOfSec）。 */
  asOfSec: number;
  /** 返回会话数上限（默认 200，最大 500）。 */
  limit?: number;
  /** 是否包含数据线（我的手机/电脑/平板）会话（默认 true）。 */
  includeDataline?: boolean;
}

export interface TimeMachineConversationItem {
  kind: TimeMachineConvKind;
  /** 私聊/数据线为 peer uid；群聊为 groupCode。 */
  conv: string;
  name: string;
  /** 私聊为 peer uin，群聊为 groupCode，数据线或缺失时为空串。 */
  uin: string;
  avatarUrl: string | null;
  /** 截至 asOfSec 的最后一条消息发送时间（unix 秒）。 */
  lastSendTime: number;
  lastMsgId: string;
  lastMsgSeq: string;
  lastSenderUid: string;
  lastSenderName: string;
  /** 从 40800 解码出的单行摘要文案。 */
  lastPreviewText: string;
  /** 当日（北京自然日 [dayStartSec, asOfSec]）消息数。 */
  dayMessageCount: number;
}

export interface TimeMachineListConversationsResponse {
  asOfSec: number;
  dateKey: string;
  dayStartSec: number;
  dayEndSec: number;
  conversations: TimeMachineConversationItem[];
  totalConversations: number;
  totalDayMessages: number;
}

export interface TimeMachineDayTimelineInput extends TimeMachineConvFilter {
  /** 北京自然日 YYYY-MM-DD。 */
  dateKey: string;
  /** 基准会话快照上限（默认 200，最大 500）。 */
  baseLimit?: number;
  /** 当日时间轴事件条数上限（默认 4000，最大 10000；超限时按时间均匀抽样并标记 truncated）。 */
  maxEvents?: number;
  /** 是否包含数据线会话（默认 true）。 */
  includeDataline?: boolean;
}

export interface TimeMachineDayEvent {
  /** unix 秒，严格落在 [dayStartSec, dayEndSec)。 */
  sendTime: number;
  /** 北京时间 HH:mm:ss。 */
  timeText: string;
  kind: TimeMachineConvKind;
  conv: string;
  convName: string;
  convUin: string;
  convAvatarUrl: string | null;
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  isSelf: boolean;
  previewText: string;
}

export interface TimeMachineDayTimelineSummary {
  totalMessages: number;
  c2cMessages: number;
  groupMessages: number;
  datalineMessages: number;
  activeConversations: number;
  /** 24 桶（北京 00..23 时）精确消息数，驱动 24 小时时间轴刻度。 */
  hourlyCounts: number[];
  /** 96 桶（每 15 分钟）精确消息数，驱动高精度密度刻度。 */
  quarterHourCounts: number[];
}

export interface TimeMachineDayTimelineResponse {
  dateKey: string;
  dayStartSec: number;
  dayEndSec: number;
  /** 严格截至 dayStartSec - 1（当日 00:00:00 之前）的基准会话快照。 */
  baseConversations: TimeMachineConversationItem[];
  /** 按 sendTime ASC, msgId ASC 排列的当日事件流。 */
  events: TimeMachineDayEvent[];
  /** 当日消息总量超过 maxEvents 被安全封顶抽样时为 true。 */
  truncated: boolean;
  summary: TimeMachineDayTimelineSummary;
}

export interface TimeMachineMessagesInput {
  kind: TimeMachineConvKind;
  conv: string;
  /** 闭区间截断时刻（unix 秒），严格过滤 "40050" <= asOfSec。 */
  asOfSec: number;
  /** 向上翻页游标：拉取严格早于 (beforeSendTime, beforeMsgId) 的更早消息。 */
  beforeSendTime?: number;
  beforeMsgId?: string;
  /** 单页条数（默认 50，最大 200）。 */
  limit?: number;
}

export interface TimeMachineMessageItem {
  kind: TimeMachineConvKind;
  conv: string;
  msgId: string;
  msgSeq: string;
  msgRandom: string;
  clientSeq?: string;
  /** unix 秒（数值形式）。 */
  sendTime: number;
  /** 字符串化的 unix 秒，便于与 ChatMsgWire 渲染组件直接桥接。 */
  sendTimeText: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  isSelf: boolean;
  /** 与 WeQ 主聊天流一致的 RenderElement[]（含 text/at/pic/file/video/ptt/face/reply 等）。 */
  elements: RenderElement[];
  previewText: string;
  decoration?: MsgDecoration;
  setEmojiList?: SetEmojiItem[];
  emptyKind?: EmptyMessageKind;
  sendType?: string;
}

export interface TimeMachineMessagesResponse {
  kind: TimeMachineConvKind;
  conv: string;
  asOfSec: number;
  /** 按时间正序（旧 → 新）排列，向上翻页可直接 prepend。 */
  messages: TimeMachineMessageItem[];
  hasMore: boolean;
  nextBeforeSendTime: number | null;
  nextBeforeMsgId: string | null;
}

export interface TimeMachineCollectionsInput {
  asOfSec: number;
  limit?: number;
  offset?: number;
}

export interface TimeMachineCollectionPic {
  uri: string;
  width: number;
  height: number;
}

export interface TimeMachineCollectionItem {
  cid: string;
  type: number;
  kind: string;
  /** 内容创建时间（unix 秒）。 */
  createTimeSec: number;
  /** 收藏入库时间（unix 秒）。 */
  collectTimeSec: number;
  /** 截断与排序口径时间（collectTimeSec || createTimeSec，unix 秒）。 */
  effectiveTimeSec: number;
  authorName: string;
  authorUin: string;
  groupName: string;
  title: string;
  previewText: string;
  text: string;
  link: {
    url: string;
    title: string;
    publisher: string;
    brief: string;
    pics: TimeMachineCollectionPic[];
  } | null;
  gallery: {
    pics: TimeMachineCollectionPic[];
  } | null;
  audio: {
    duration: number;
    stt: string;
  } | null;
  video: {
    title: string;
    duration: number;
    cover: TimeMachineCollectionPic | null;
    fileName: string;
    fileSize: string;
  } | null;
  file: {
    name: string;
    size: string;
    ext: string;
  } | null;
  location: {
    name: string;
    address: string;
    latitude: number;
    longitude: number;
  } | null;
  richMedia: {
    title: string;
    subTitle: string;
    brief: string;
    originalUri: string;
    pics: TimeMachineCollectionPic[];
  } | null;
}

export interface TimeMachineCollectionsResponse {
  asOfSec: number;
  items: TimeMachineCollectionItem[];
  total: number;
  hasMore: boolean;
  available: boolean;
}

export type TimeMachineFidelity = 'exact' | 'fallback' | 'unavailable';

export interface TimeMachineProfileFieldSnapshot<T = string> {
  value: T | null;
  fidelity: TimeMachineFidelity;
  /** 该历史值被记录或生效的时间（unix 秒，未知时为 null）。 */
  recordedAt: number | null;
  /** 如实说明数据来源或降级原因，绝不伪造未记录历史。 */
  note: string;
}

export interface TimeMachineProfileObservedChange {
  field: string;
  value: string;
  observedAt: number;
}

export interface TimeMachineProfileSnapshotInput {
  asOfSec: number;
  /** 目标 QQ 号；省略或与本账号一致时读取本人历史快照。 */
  targetUin?: string;
  /** 可选目标 uid，辅助定位本地 profile 与联系人变更历史。 */
  targetUid?: string;
  /** 是否允许在 QQ 在线且当日未缓存时懒拉取本人历史头像/签名时间线并落盘缓存（默认 false）。 */
  allowOnlineCache?: boolean;
}

export interface TimeMachineProfileSnapshotResponse {
  asOfSec: number;
  dateKey: string;
  isSelf: boolean;
  targetUin: string;
  targetUid: string;
  fidelity: TimeMachineFidelity;
  note: string;
  nick: TimeMachineProfileFieldSnapshot<string>;
  remark: TimeMachineProfileFieldSnapshot<string>;
  avatarUrl: TimeMachineProfileFieldSnapshot<string>;
  signature: TimeMachineProfileFieldSnapshot<string>;
  observedChanges: TimeMachineProfileObservedChange[];
  cacheStatus?: {
    avatarTimelineCached: boolean;
    signatureTimelineCached: boolean;
    refreshedOnline: boolean;
  };
}

export type TimeMachineQzoneStatus = 'loaded' | 'empty' | 'offline' | 'out_of_range';

export interface TimeMachineQzoneInput {
  dateKey: string;
  /** 本地缓存未覆盖该日时，是否允许在线按需拉取（默认 false）。 */
  allowOnline?: boolean;
  /** `getQzoneMsgList` 翻页上限（默认 8，最大 20），防止深翻卡死。 */
  maxPages?: number;
}

export interface TimeMachineQzonePost {
  tid: string;
  /** unix 秒。 */
  time: number;
  /** 北京时间 YYYY-MM-DD HH:mm。 */
  timeText: string;
  content: string;
  images: string[];
  videos: Array<{
    coverUrl: string;
    videoUrl: string;
    duration: number;
  }>;
  commentNum: number | null;
  forwardNum?: number;
  isPrivate: boolean;
  authorUin: string;
  authorName: string;
  source: 'memories' | 'msglist' | 'cache';
  repost?: {
    tid: string;
    uin: string;
    nickname: string;
    content: string;
    images: string[];
  };
}

export interface TimeMachineQzoneResponse {
  dateKey: string;
  status: TimeMachineQzoneStatus;
  note: string;
  posts: TimeMachineQzonePost[];
  fromCache: boolean;
  scannedThroughSec?: number | null;
  pagesScanned?: number;
}
