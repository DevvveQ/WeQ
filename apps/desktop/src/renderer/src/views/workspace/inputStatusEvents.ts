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

/** 计算当前可见私聊窗口的时间跨度（Unix 毫秒）；锚定最新页时使用固定大上界，避免实时刷新击穿查询缓存。 */
export function inputStatusTimeWindow(
  wires: readonly Pick<MessageWire, 'sendTime'>[],
  anchoredToLatest: boolean,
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
  // 为首条消息保留此前的短输入段，普通分页仍按消息秒级边界划界。
  const minTime = Math.max(0, minSec * 1_000 - (hasOlder ? 0 : INPUT_STATUS_ACTIVE_GAP_MS));
  const maxTime = anchoredToLatest ? Number.MAX_SAFE_INTEGER : maxSec * 1_000 + 999;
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
      const afterMsgAt =
        prev.afterMsgAt !== undefined
          ? prev.afterMsgAt
          : item.afterMsgAt !== undefined
            ? item.afterMsgAt
            : undefined;
      const afterMsgRandoms = prev.afterMsgRandoms ?? item.afterMsgRandoms;
      byId.set(item.id, {
        ...item,
        endedAt: Math.max(prev.endedAt, item.endedAt),
        sampleCount: Math.max(prev.sampleCount, item.sampleCount),
        stopped: prev.stopped || item.stopped,
        ...(afterMsgAt !== undefined ? { afterMsgAt } : {}),
        ...(afterMsgRandoms?.length ? { afterMsgRandoms } : {}),
      });
    }
  }
  if (!byId.size) return [];
  return [...byId.values()].sort((a, b) => a.at - b.at || a.id - b.id);
}

interface PeerMessageSample {
  ms: number;
  msgRandom?: string;
}

function collectPeerMessages(
  messages: readonly Message[],
  conversationId: string,
): { peerMessages: PeerMessageSample[]; maxMsgMs: number } {
  const peerMessages: PeerMessageSample[] = [];
  let maxMsgMs = 0;
  for (const message of messages) {
    const msgMs = message.createdAt ? Date.parse(message.createdAt) : Number.NaN;
    if (!Number.isFinite(msgMs)) continue;
    if (msgMs > maxMsgMs) maxMsgMs = msgMs;
    const sender = message.senderUid || message.senderId;
    if (sender !== conversationId) continue;
    if (grayTipOf(message)) continue;
    const msgRandom =
      message.msgRandom && message.msgRandom !== '0' ? message.msgRandom : undefined;
    peerMessages.push({ ms: msgMs, msgRandom });
  }
  peerMessages.sort((a, b) => a.ms - b.ms);
  return { peerMessages, maxMsgMs };
}

function findMatchingPeerReplyMs(
  event: InputStatusEventWire,
  peerMessages: readonly PeerMessageSample[],
  cursorStart: number,
  matchedIndices: Set<number>,
): { matchedMs?: number; nextCursor: number } {
  const minReplyMs = event.at - INPUT_STATUS_ORDER_TOLERANCE_MS;
  const maxReplyMs = Math.max(event.at, event.endedAt) + INPUT_STATUS_ACTIVE_GAP_MS;
  const afterMsgAt = event.afterMsgAt;
  const afterRandoms = event.afterMsgRandoms?.length ? new Set(event.afterMsgRandoms) : undefined;
  let cursor = cursorStart;
  while (cursor < peerMessages.length && peerMessages[cursor]!.ms < minReplyMs) cursor++;
  for (let i = cursor; i < peerMessages.length; i++) {
    const candidate = peerMessages[i]!;
    if (candidate.ms > maxReplyMs) break;
    if (afterMsgAt !== undefined) {
      if (candidate.ms < afterMsgAt) continue;
      if (
        candidate.ms === afterMsgAt &&
        candidate.msgRandom &&
        afterRandoms?.has(candidate.msgRandom)
      )
        continue;
    } else if (candidate.ms < event.at && matchedIndices.has(i)) {
      continue;
    }
    matchedIndices.add(i);
    return { matchedMs: candidate.ms, nextCursor: cursor };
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
  const { peerMessages, maxMsgMs } = collectPeerMessages(messages, conversationId);
  let cursor = 0;
  const matchedIndices = new Set<number>();
  let earliest = Number.POSITIVE_INFINITY;
  for (const event of events) {
    const match = findMatchingPeerReplyMs(event, peerMessages, cursor, matchedIndices);
    cursor = match.nextCursor;
    if (statusOf(event, match.matchedMs, nowMs, anchoredToLatest, maxMsgMs) !== 'pending') continue;
    const expiry = Math.max(event.at, event.endedAt) + INPUT_STATUS_ACTIVE_GAP_MS + 50;
    if (expiry > nowMs && expiry < earliest) earliest = expiry;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/** 把已定论的私聊输入状态灰条按时间 O(N + M) 稳定归并进当前页消息列表；待定段不提前渲染为「曾输入」。 */
export function mergeInputStatusEventsIntoTimeline(
  messages: Message[],
  events: readonly InputStatusEventWire[],
  conversationId: string,
  mode: InputStatusDisplayMode,
  nowMs = Date.now(),
  anchoredToLatest = false,
): Message[] {
  if (mode === 'off' || !events.length) return messages;
  const { peerMessages, maxMsgMs } = collectPeerMessages(messages, conversationId);
  let cursor = 0;
  const matchedIndices = new Set<number>();
  const entries: Array<{ sortMs: number; message: Message }> = [];
  for (const event of events) {
    const match = findMatchingPeerReplyMs(event, peerMessages, cursor, matchedIndices);
    cursor = match.nextCursor;
    const status = statusOf(event, match.matchedMs, nowMs, anchoredToLatest, maxMsgMs);
    if (status === 'pending') continue;
    if (mode === 'unsent' && status !== 'unsent') continue;
    const estimatedEndAt =
      !event.stopped &&
      match.matchedMs !== undefined &&
      match.matchedMs > Math.max(event.at, event.endedAt)
        ? match.matchedMs
        : undefined;
    let sortMs =
      status === 'sent' && match.matchedMs !== undefined && match.matchedMs < event.at
        ? match.matchedMs - 1
        : event.at;
    if (event.afterMsgAt !== undefined && sortMs <= event.afterMsgAt) {
      sortMs = event.afterMsgAt + 1;
    }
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
