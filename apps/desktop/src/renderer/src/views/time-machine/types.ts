import type { SetEmojiItem } from '@weq/codec';
import type { EmptyMessageKind } from '@weq/service';

/**
 * 时光机（Time Machine）前端数据结构，严格对齐 `@timemachine-engine` (#13) 的
 * `trpc.account.timeMachine.*` 契约。所有时间戳均为 Unix 秒，日历边界为北京时间（UTC+8）。
 */

export type TimeMachineConvKind = 'c2c' | 'group' | 'dataline';

export interface TimeMachineAccountBinding {
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}

export interface TimeMachineConversationItem {
  kind: TimeMachineConvKind;
  conv: string;
  name: string;
  uin: string;
  avatarUrl: string | null;
  lastSendTime: number;
  lastMsgId: string;
  lastMsgSeq: string;
  lastSenderUid: string;
  lastSenderName: string;
  lastPreviewText: string;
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

export interface TimeMachineDayEvent {
  sendTime: number;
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

export interface TimeMachineDaySummary {
  totalMessages: number;
  c2cMessages: number;
  groupMessages: number;
  datalineMessages: number;
  activeConversations: number;
  hourlyCounts: number[];
  quarterHourCounts: number[];
}

export interface TimeMachineDayTimeline {
  dateKey: string;
  dayStartSec: number;
  dayEndSec: number;
  baseConversations: TimeMachineConversationItem[];
  events: TimeMachineDayEvent[];
  truncated: boolean;
  summary: TimeMachineDaySummary;
}

export interface TimeMachineMessageItem {
  kind: TimeMachineConvKind;
  conv: string;
  msgId: string;
  msgSeq: string;
  msgRandom: string;
  clientSeq?: string;
  sendTime: number;
  sendTimeText: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  isSelf: boolean;
  elements: unknown[];
  previewText: string;
  decoration?: {
    bubbleId: number;
    fontId: number;
    widgetId: number;
    fontId1Raw?: number;
    fontId2Raw?: number;
    fontSizeRaw?: number;
  };
  setEmojiList?: SetEmojiItem[];
  emptyKind?: EmptyMessageKind;
  sendType?: string;
}

export interface TimeMachineMessagesPage {
  kind: TimeMachineConvKind;
  conv: string;
  asOfSec: number;
  messages: TimeMachineMessageItem[];
  hasMore: boolean;
  nextBeforeSendTime: number | null;
  nextBeforeMsgId: string | null;
}

export interface TimeMachineCollectionPic {
  uri: string;
  width?: number;
  height?: number;
}

export interface TimeMachineCollectionItem {
  cid: string;
  type: number;
  kind: string;
  createTimeSec: number;
  collectTimeSec: number;
  effectiveTimeSec: number;
  authorName: string;
  authorUin: string;
  groupName: string;
  title: string;
  previewText: string;
  text: string;
  link?: {
    url: string;
    title: string;
    publisher?: string;
    brief?: string;
    pics?: TimeMachineCollectionPic[];
  } | null;
  gallery?: { pics?: TimeMachineCollectionPic[] } | null;
  audio?: { duration?: number; stt?: string } | null;
  video?: {
    title?: string;
    duration?: number;
    cover?: TimeMachineCollectionPic | null;
    fileName?: string;
    fileSize?: string;
  } | null;
  file?: { name?: string; size?: string; ext?: string } | null;
  location?: { name?: string; address?: string; latitude?: number; longitude?: number } | null;
  richMedia?: {
    title?: string;
    subTitle?: string;
    brief?: string;
    originalUri?: string;
    pics?: TimeMachineCollectionPic[];
  } | null;
}

export interface TimeMachineCollectionsResult {
  asOfSec: number;
  items: TimeMachineCollectionItem[];
  total: number;
  hasMore: boolean;
  available: boolean;
}

export type TimeMachineFidelity = 'exact' | 'fallback' | 'unavailable';

export interface TimeMachineProfileFieldValue {
  value: string | null;
  fidelity: TimeMachineFidelity;
  recordedAt: number | null;
  note: string;
}

export interface TimeMachineObservedChange {
  field: string;
  value: string;
  observedAt: number;
}

export interface TimeMachineProfileSnapshot {
  asOfSec: number;
  dateKey: string;
  isSelf: boolean;
  targetUin: string;
  targetUid: string;
  fidelity: TimeMachineFidelity;
  note: string;
  nick: TimeMachineProfileFieldValue;
  remark: TimeMachineProfileFieldValue;
  avatarUrl: TimeMachineProfileFieldValue;
  signature: TimeMachineProfileFieldValue;
  observedChanges: TimeMachineObservedChange[];
  cacheStatus?: {
    avatarTimelineCached: boolean;
    signatureTimelineCached: boolean;
    refreshedOnline: boolean;
  };
}

export type TimeMachineQzoneStatus = 'loaded' | 'empty' | 'offline' | 'out_of_range';

export interface TimeMachineQzoneVideo {
  coverUrl?: string;
  videoUrl?: string;
  duration?: number;
}

export interface TimeMachineQzoneRepost {
  tid?: string;
  uin?: string;
  nickname?: string;
  authorName?: string;
  authorUin?: string;
  content?: string;
  images?: string[];
}

export interface TimeMachineQzonePost {
  tid: string;
  time: number;
  timeText: string;
  content: string;
  images: string[];
  videos: TimeMachineQzoneVideo[];
  commentNum: number | null;
  forwardNum?: number | null;
  isPrivate?: boolean;
  authorUin: string;
  authorName: string;
  source: 'memories' | 'msglist' | 'cache';
  repost?: TimeMachineQzoneRepost | null;
}

export interface TimeMachineQzoneResult {
  dateKey: string;
  status: TimeMachineQzoneStatus;
  note: string;
  posts: TimeMachineQzonePost[];
  fromCache: boolean;
  scannedThroughSec?: number | null;
  pagesScanned?: number;
}
