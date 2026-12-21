import type { InputStatusDisplayMode } from '@weq/service/client-preferences';
import {
  INPUT_STATUS_ACTIVE_GAP_MS,
  INPUT_STATUS_ORDER_TOLERANCE_MS,
  type InputStatusEventWire,
} from '../../../../shared/input_status';
import { grayTipOf } from '../../im-template/template/messageRow.shared';
import type { Message } from '../../im-template/template/types';
import type { MessageWire } from './types';

export type InputStatusEventStatus = 'sent' | 'unsent' | 'pending';

export interface InputStatusTimeWindow {
  minTime: number;
  maxTime: number;
}

/** 计算当前可见私聊窗口的时间跨度（Unix 毫秒）；锚定最新页时延展上界以涵盖最新消息后的输入段。 */
export function inputStatusTimeWindow(
  wires: readonly Pick<MessageWire, 'sendTime'>[],
  anchoredToLatest: boolean,
  nowMs = Date.now(),
  hasOlder = true,
): InputStatusTimeWindow | null {
  let minSec = Number.POSITIVE_INFINITY;
  let maxSec = 0;
  for (const wire of wires) {
    const time = Number(wire.sendTime);
    if (!Number.isFinite(time) || time <= 0) continue;
    if (time < minSec) minSec = time;
    if (time > maxSec) maxSec = time;
  }
  if (!Number.isFinite(minSec) || maxSec <= 0) return null;
  // 为首条消息保留此前的短输入段，普通分页仍按消息时间划界。
  const minTime = Math.max(0, minSec * 1_000 - (hasOlder ? 0 : INPUT_STATUS_ACTIVE_GAP_MS));
  const maxTime = anchoredToLatest ? Math.max(maxSec * 1_000, nowMs + 86_400_000) : maxSec * 1_000;
  return { minTime, maxTime };
}

/** 合并历史查询与实时推送的输入段，同 id 取更完整版本（更新的 endedAt / sampleCount / stopped）。 */
export function combineInputStatusEvents(
  queried: readonly InputStatusEventWire[] | undefined,
  live: readonly InputStatusEventWire[],
  peerUid: string,
  mode: InputStatusDisplayMode,
  range: InputStatusTimeWindow | null,
  anchoredToLatest = false,
): InputStatusEventWire[] {
  if (mode === 'off' || !peerUid || !range) return [];
  const byId = new Map<number, InputStatusEventWire>();
  for (const list of [queried ?? [], live]) {
    for (const item of list) {
      if (item.uid !== peerUid) continue;
      if (item.at < range.minTime) continue;
      if (!anchoredToLatest && item.at > range.maxTime) continue;
      const prev = byId.get(item.id);
      if (!prev) {
        byId.set(item.id, item);
        continue;
      }
      byId.set(item.id, {
        ...item,
        endedAt: Math.max(prev.endedAt, item.endedAt),
        sampleCount: Math.max(prev.sampleCount, item.sampleCount),
        stopped: prev.stopped || item.stopped,
      });
    }
  }
  if (!byId.size) return [];
  return [...byId.values()].sort((a, b) => a.at - b.at || a.id - b.id);
}

function collectPeerMessageTimesMs(
  messages: readonly Message[],
  conversationId: string,
): { peerTimes: number[]; maxMsgMs: number } {
  const peerTimes: number[] = [];
  let maxMsgMs = 0;
  for (const message of messages) {
    const msgMs = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
    if (!Number.isFinite(msgMs)) continue;
    if (msgMs > maxMsgMs) maxMsgMs = msgMs;
    const sender = message.senderUid || message.senderId;
    if (sender !== conversationId) continue;
    if (grayTipOf(message)) continue;
    peerTimes.push(msgMs);
  }
  peerTimes.sort((a, b) => a - b);
  return { peerTimes, maxMsgMs };
}

function findMatchingPeerReplyMs(
  event: InputStatusEventWire,
  peerTimes: readonly number[],
  cursorStart: number,
): { matchedMs?: number; nextCursor: number } {
  const minReplyMs = event.at - INPUT_STATUS_ORDER_TOLERANCE_MS;
  const maxReplyMs = Math.max(event.at, event.endedAt) + INPUT_STATUS_ACTIVE_GAP_MS;
  let cursor = cursorStart;
  while (cursor < peerTimes.length && peerTimes[cursor]! < minReplyMs) cursor++;
  const candidate = peerTimes[cursor];
  if (candidate !== undefined && candidate <= maxReplyMs) {
    return { matchedMs: candidate, nextCursor: cursor };
  }
  return { nextCursor: cursor };
}

function statusOf(
  event: InputStatusEventWire,
  matchedReplyMs: number | undefined,
  nowMs: number,
  anchoredToLatest: boolean,
  maxMsgMs: number,
): InputStatusEventStatus {
  if (matchedReplyMs !== undefined) return 'sent';
  const end = Math.max(event.at, event.endedAt);
  if (!anchoredToLatest && end + INPUT_STATUS_ACTIVE_GAP_MS > maxMsgMs) return 'pending';
  return nowMs - end > INPUT_STATUS_ACTIVE_GAP_MS ? 'unsent' : 'pending';
}

/** 计算当前可见输入段中最早需要从「待定」转为「未发送」的时间点（Unix 毫秒）。 */
export function nextPendingInputStatusExpiryMs(
  events: readonly InputStatusEventWire[],
  messages: readonly Message[],
  conversationId: string,
  mode: InputStatusDisplayMode,
  nowMs: number,
  anchoredToLatest: boolean,
): number | null {
  if (mode === 'off' || !anchoredToLatest || !events.length) return null;
  const { peerTimes, maxMsgMs } = collectPeerMessageTimesMs(messages, conversationId);
  let cursor = 0;
  let earliest = Number.POSITIVE_INFINITY;
  for (const event of events) {
    const match = findMatchingPeerReplyMs(event, peerTimes, cursor);
    cursor = match.nextCursor;
    if (statusOf(event, match.matchedMs, nowMs, anchoredToLatest, maxMsgMs) !== 'pending') continue;
    const expiry = Math.max(event.at, event.endedAt) + INPUT_STATUS_ACTIVE_GAP_MS + 50;
    if (expiry > nowMs && expiry < earliest) earliest = expiry;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/** 把私聊输入状态灰条按时间 O(N + M) 稳定归并进当前页消息列表；无可见事件时返回原数组引用。 */
export function mergeInputStatusEventsIntoTimeline(
  messages: Message[],
  events: readonly InputStatusEventWire[],
  conversationId: string,
  mode: InputStatusDisplayMode,
  nowMs = Date.now(),
  anchoredToLatest = false,
): Message[] {
  if (mode === 'off' || !events.length) return messages;
  const { peerTimes, maxMsgMs } = collectPeerMessageTimesMs(messages, conversationId);
  let cursor = 0;
  const entries: Array<{ sortMs: number; message: Message }> = [];
  for (const event of events) {
    const match = findMatchingPeerReplyMs(event, peerTimes, cursor);
    cursor = match.nextCursor;
    const status = statusOf(event, match.matchedMs, nowMs, anchoredToLatest, maxMsgMs);
    if (mode === 'unsent' && status !== 'unsent') continue;
    const estimatedEndAt =
      !event.stopped &&
      match.matchedMs !== undefined &&
      match.matchedMs > Math.max(event.at, event.endedAt)
        ? match.matchedMs
        : undefined;
    const sortMs =
      status === 'sent' && match.matchedMs !== undefined && match.matchedMs < event.at
        ? match.matchedMs - 1
        : event.at;
    entries.push({
      sortMs,
      message: {
        id: `input-status-event:${event.id}`,
        msgId: String(event.id),
        conversationId,
        senderId: event.uid,
        senderUid: event.uid,
        body: '',
        createdAt: new Date(event.at).toISOString(),
        qqElements: [
          {
            type: 'inputStatusEvent',
            data: { ...event, status, estimatedEndAt },
          },
        ],
      },
    });
  }
  if (!entries.length) return messages;
  entries.sort((a, b) => a.sortMs - b.sortMs);
  const merged: Message[] = [];
  let entryCursor = 0;
  for (const message of messages) {
    const msgMs = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
    if (Number.isFinite(msgMs)) {
      while (entryCursor < entries.length && entries[entryCursor]!.sortMs < msgMs) {
        merged.push(entries[entryCursor]!.message);
        entryCursor++;
      }
    }
    merged.push(message);
  }
  while (entryCursor < entries.length) {
    merged.push(entries[entryCursor]!.message);
    entryCursor++;
  }
  return merged;
}
