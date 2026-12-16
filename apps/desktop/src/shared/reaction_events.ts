export interface ReactionEventWire {
  id: number;
  groupCode: string;
  targetSeq: number;
  emojiCode: string;
  operatorUid: string;
  added: boolean;
  /** 表情回应发生时间（Unix 秒，来自服务端推送 ContentHead.timestamp）。 */
  eventTime: number;
  targetSenderUid: string;
  targetSenderUin: string;
  targetIsSelf: boolean;
}

/** 聊天流「显示表情回应」分段设置。 */
export const REACTION_EVENT_DISPLAY_MODES = ['off', 'self', 'all'] as const;
export type ReactionEventDisplayMode = (typeof REACTION_EVENT_DISPLAY_MODES)[number];
