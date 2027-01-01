/**
 * 「那年今日」时光胶囊与盲盒穿越共享数据结构。
 */

export type OnThisDayConvKind = 'c2c' | 'group';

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
  /** 去重后的稳定标识（优先 32 位小写 md5，缺失时退回 msgId:index）。 */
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
}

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
  photos: OnThisDayPhoto[];
  highlights: OnThisDayHighlight[];
}

export interface OnThisDayResponse {
  month: number;
  day: number;
  todayYear: number;
  todayMonth: number;
  todayDay: number;
  isToday: boolean;
  isBlindBox: boolean;
  /** 盲盒抽中的具体历史年份（便于前端自动聚焦/高亮该年份版块）。 */
  blindBoxYear?: number;
  /** 本月-日在历史上命中的年份数量。 */
  totalYears: number;
  earliestYear: number | null;
  totalMessagesAcrossYears: number;
  /** 该账号全历史是否存在任意真实消息（用于区分空库与今日无记录）。 */
  hasAnyHistory: boolean;
  years: OnThisDayYearSlice[];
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
  thumbnailPhoto?: OnThisDayPhoto;
  computedAt: number;
}

export interface OnThisDayQueryOptions {
  month?: number;
  day?: number;
  /** 是否包含当年（默认 true，并在结果中清晰标注「今年」与「N 年前」）。 */
  includeCurrentYear?: boolean;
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
}
