import type { RenderElement } from '../msg_view';

export type ChatTheaterConvKind = 'group' | 'c2c';

export type ChatTheaterRangePreset = '7d' | '30d' | '90d' | '365d' | 'all' | 'custom';

export interface DetectHighlightsInput {
  kind: ChatTheaterConvKind;
  conv: string;
  /** 起始时间（Unix 秒，闭区间）；省略时按 windowDays 从该会话最新消息向前推。 */
  startTime?: number;
  /** 结束时间（Unix 秒，闭区间）；省略时取该会话最新消息时间。 */
  endTime?: number;
  /** 预设扫描天数（默认 90 天；0 表示全历史合理窗口）。 */
  windowDays?: number;
  /** 最多返回高能名场面条数（默认 12，上限 30）。 */
  maxClips?: number;
  /** 单段名场面最少消息条数（默认 4）。 */
  minBurstMessages?: number;
}

export interface MinuteBucket {
  minuteTs: number;
  messageCount: number;
  senderCount: number;
  reactionCount: number;
  recallCount: number;
  stickerCount: number;
  energyScore: number;
}

export interface ChatTheaterHighlightClip {
  id: string;
  startTime: number;
  endTime: number;
  durationSec: number;
  messageCount: number;
  peakPerMinute: number;
  peakMinuteTs: number;
  participantCount: number;
  reactionCount: number;
  recallCount: number;
  stickerCount: number;
  energyScore: number;
  /** 高能摘要词（3~5 个）。 */
  keywords: string[];
  /** 代表句。 */
  sampleQuote: string;
  /** 代表句发言人昵称。 */
  sampleSenderName: string;
  /** 分钟热度火花图序列（每格表示对应分钟或折叠桶的消息密度）。 */
  sparkline: number[];
  /** 火花图首格对应的 Unix 秒（整分钟）。 */
  sparklineStartMinute: number;
}

export interface DetectHighlightsResult {
  kind: ChatTheaterConvKind;
  conv: string;
  title: string;
  scannedStartTime: number;
  scannedEndTime: number;
  totalMessages: number;
  activeMinutes: number;
  baselinePerMinute: number;
  clips: ChatTheaterHighlightClip[];
}

export interface TheaterReaction {
  emojiId: string;
  emojiType?: number;
  count: number;
  isSelfSet?: boolean;
}

export interface TheaterReplyPreview {
  origMsgSeq?: string;
  origSenderUid?: string;
  origSenderUin?: string;
  origSenderName?: string;
  summary: string;
}

export interface TheaterRecallMeta {
  revokeUid: string;
  revokeName: string;
  sameSender: boolean;
  recallTs: number;
  /** 是否保留有撤回前原文（防撤回触发器 / recall_archive / 灰条内嵌原稿）。 */
  hasOriginal: boolean;
  /** 正文来自 WeQ 防撤回独立留存副本。 */
  retained?: boolean;
}

export interface TheaterDecorationMeta {
  bubbleId?: number;
  fontId?: number;
  widgetId?: number;
  fontId1Raw?: number;
  fontId2Raw?: number;
  fontSizeRaw?: number;
}

export interface TheaterMessageItem {
  id: string;
  msgSeq: string;
  sendTime: number;
  senderUid: string;
  senderUin: string;
  senderName: string;
  senderRole?: 'owner' | 'admin' | 'member';
  senderTitle?: string;
  avatarUrl?: string | null;
  isSelf: boolean;
  isGrayTip: boolean;
  grayTipText?: string;
  plainText: string;
  elements: RenderElement[];
  reply?: TheaterReplyPreview;
  reactions: TheaterReaction[];
  decoration?: TheaterDecorationMeta;
  recall?: TheaterRecallMeta;
  deletedKind?: 'weq' | 'qq';
}

export interface TheaterParticipant {
  uid: string;
  uin: string;
  name: string;
  avatarUrl?: string | null;
  isSelf: boolean;
  messageCount: number;
}

export interface TheaterPacket {
  kind: ChatTheaterConvKind;
  conv: string;
  title: string;
  sourceMode: 'highlight' | 'selection';
  startTime: number;
  endTime: number;
  selfUid: string;
  selfUin: string;
  participants: TheaterParticipant[];
  messages: TheaterMessageItem[];
  stats: {
    totalMessages: number;
    participantCount: number;
    reactionCount: number;
    recallCount: number;
    durationSec: number;
  };
  truncated?: boolean;
}

export type BuildPlaybackInput =
  | {
      mode: 'highlight';
      kind: ChatTheaterConvKind;
      conv: string;
      startTime: number;
      endTime: number;
      maxMessages?: number;
    }
  | {
      mode: 'selection';
      kind: ChatTheaterConvKind;
      conv: string;
      msgIds: string[];
    };
