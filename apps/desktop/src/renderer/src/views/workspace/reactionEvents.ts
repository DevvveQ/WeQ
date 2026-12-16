import type { ReactionEventWire } from '../../../../shared/reaction_events';
import type { Message } from '../../im-template/template/types';
import type { MessageWire } from './types';

export interface ReactionTimeWindow {
  minTime: number;
  maxTime: number;
}

/** 计算当前可见聊天窗口的时间跨度；锚定最新页时把上界延展到当前时刻，避免最新消息之后的贴表情被截掉。 */
export function reactionTimeWindow(
  wires: readonly Pick<MessageWire, 'sendTime'>[],
  anchoredToLatest: boolean,
  nowSec = Math.floor(Date.now() / 1000),
): ReactionTimeWindow | null {
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (const wire of wires) {
    const time = Number(wire.sendTime);
    if (!Number.isFinite(time) || time <= 0) continue;
    if (time < min) min = time;
    if (time > max) max = time;
  }
  if (!Number.isFinite(min) || max <= 0) return null;
  const maxTime = anchoredToLatest ? Math.max(max, nowSec + 86400) : max;
  return { minTime: min, maxTime };
}

/** 合并历史查询与实时推送的表情回应事件，按 id 去重并按窗口范围与分段模式过滤。 */
export function combineReactionEvents(
  queried: readonly ReactionEventWire[] | undefined,
  live: readonly ReactionEventWire[],
  groupCode: string,
  mode: 'off' | 'self' | 'all',
  range: ReactionTimeWindow | null,
  anchoredToLatest = false,
): ReactionEventWire[] {
  if (mode === 'off' || !groupCode || !range) return [];
  const byId = new Map<number, ReactionEventWire>();
  for (const list of [queried ?? [], live]) {
    for (const item of list) {
      if (item.groupCode !== groupCode) continue;
      if (mode === 'self' && !item.targetIsSelf) continue;
      if (item.eventTime < range.minTime) continue;
      if (!anchoredToLatest && item.eventTime > range.maxTime) continue;
      byId.set(item.id, item);
    }
  }
  if (!byId.size) return [];
  return [...byId.values()].sort((a, b) => a.eventTime - b.eventTime || a.id - b.id);
}

/** 把表情回应灰条按时间戳 O(N + M) 稳定归并进当前页消息列表；无事件时直接返回原数组引用。 */
export function mergeReactionEventsIntoTimeline(
  messages: Message[],
  events: readonly ReactionEventWire[],
  conversationId: string,
): Message[] {
  if (!events.length) return messages;
  const reactionMessages: Array<{ timeMs: number; message: Message }> = events.map((event) => ({
    timeMs: event.eventTime * 1000,
    message: {
      id: `reaction-event:${event.id}`,
      msgId: String(event.id),
      conversationId,
      senderId: event.operatorUid || 'reaction-event',
      senderUid: event.operatorUid || undefined,
      body: '',
      createdAt: new Date(event.eventTime * 1000).toISOString(),
      qqElements: [
        {
          type: 'reactionEvent',
          data: event as unknown as Record<string, unknown>,
        },
      ],
    },
  }));
  const merged: Message[] = [];
  let cursor = 0;
  for (const message of messages) {
    const msgMs = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
    if (Number.isFinite(msgMs)) {
      while (cursor < reactionMessages.length && reactionMessages[cursor]!.timeMs < msgMs) {
        merged.push(reactionMessages[cursor]!.message);
        cursor++;
      }
    }
    merged.push(message);
  }
  while (cursor < reactionMessages.length) {
    merged.push(reactionMessages[cursor]!.message);
    cursor++;
  }
  return merged;
}
