export interface ReactionEventWire {
  id: number;
  groupCode: string;
  targetSeq: string;
  emojiCode: string;
  emojiType?: number;
  operatorUid: string;
  added: boolean;
  /** 表情回应发生时间（Unix 秒，来自服务端推送 ContentHead.timestamp）。 */
  eventTime: number;
  targetSenderUid: string;
  targetSenderUin: string;
  targetIsSelf: boolean;
}
