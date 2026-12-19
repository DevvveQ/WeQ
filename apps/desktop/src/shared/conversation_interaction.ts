export interface ConversationInteraction {
  kind: 'c2c' | 'group';
  conv: string;
  msgId: string;
  action: 'poke' | 'recall' | 'seqless' | 'reaction';
  bannerPending?: true;
  storedWithoutSeq?: true;
  /** 表情回应所指向的原消息序号（用于直达目标消息时同步消掉互动红点）。 */
  targetSeq?: string;
}

export interface ConversationInteractionSnapshot {
  pending: ConversationInteraction[];
  badges: ConversationInteraction[];
  seen: readonly string[];
}

export function conversationInteractionId(event: ConversationInteraction): string {
  return JSON.stringify([event.kind, event.conv, event.msgId, event.action]);
}

export const interactionBannerPrefix = (uin: string, configId: string) =>
  `${JSON.stringify(['interaction', uin, configId])}:`;
