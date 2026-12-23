import { normalizePositiveSeq } from '../../components/grayTipImg.shared';
import type { ReactionEventWire } from '../../../../shared/reaction_events';
import type { Message } from '../../im-template/template/types';
import type { MessageWire } from './types';

export interface ReactionTimeWindow {
  minTime: number;
  maxTime: number;
}

/** 计算当前可见聊天窗口的时间跨度；锚定最新页时使用固定大上界，避免实时刷新击穿查询缓存。 */
export function reactionTimeWindow(
  wires: readonly Pick<MessageWire, 'sendTime'>[],
  anchoredToLatest: boolean,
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
  const maxTime = anchoredToLatest ? Number.MAX_SAFE_INTEGER : max;
  return { minTime: min, maxTime };
}

/** 合并历史查询与实时推送的表情回应事件，按 id 去重并按窗口范围过滤。 */
export function combineReactionEvents(
  queried: readonly ReactionEventWire[] | undefined,
  live: readonly ReactionEventWire[],
  groupCode: string,
  enabled: boolean,
  range: ReactionTimeWindow | null,
  anchoredToLatest = false,
): ReactionEventWire[] {
  if (!enabled || !groupCode || !range) return [];
  const byId = new Map<number, ReactionEventWire>();
  for (const list of [queried ?? [], live]) {
    for (const item of list) {
      if (item.groupCode !== groupCode) continue;
      if (item.eventTime < range.minTime) continue;
      if (!anchoredToLatest && item.eventTime > range.maxTime) continue;
      byId.set(item.id, item);
    }
  }
  if (!byId.size) return [];
  return [...byId.values()].sort((a, b) => a.eventTime - b.eventTime || a.id - b.id);
}

const NATIVE_REACTION_EXACT_WINDOW_MS = 30_000;
const NATIVE_REACTION_FALLBACK_WINDOW_MS = 15_000;
const SYNC_PLACEHOLDER_NANO_DRIFT_SEC = 2;
const SYNC_PLACEHOLDER_MATCH_WINDOW_SEC = 1;
const NANOSECONDS_PER_SECOND = 1_000_000_000n;

interface SyncPlaceholderCandidate {
  messageIndex: number;
  sendTimeSec: number;
  randomSec: number;
  msgSeq: bigint | null;
  consumed: boolean;
}

function parsePositiveBigInt(value: string | number | undefined): bigint | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

function parseMessageSendTimeSec(message: Message): number | null {
  if (typeof message.sendTime === 'string') {
    const trimmed = message.sendTime.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  if (message.createdAt) {
    const parsedMs = Date.parse(message.createdAt);
    if (Number.isFinite(parsedMs) && parsedMs > 0) return Math.floor(parsedMs / 1000);
  }
  return null;
}

/** 仅识别贴表情等路径 A 落库的纳秒时间戳族 `syncPlaceholder`（排除定时禁言等 64 位随机整数族占位）。 */
function parseSyncPlaceholderCandidate(
  message: Message,
  messageIndex: number,
): SyncPlaceholderCandidate | null {
  if (message.emptyKind !== 'syncPlaceholder') return null;
  const sendTimeSec = parseMessageSendTimeSec(message);
  if (sendTimeSec === null) return null;
  const randomBig = parsePositiveBigInt(message.msgRandom);
  if (randomBig === null) return null;
  const randomSecBig = randomBig / NANOSECONDS_PER_SECOND;
  const sendTimeBig = BigInt(sendTimeSec);
  const drift =
    randomSecBig >= sendTimeBig ? randomSecBig - sendTimeBig : sendTimeBig - randomSecBig;
  if (drift > BigInt(SYNC_PLACEHOLDER_NANO_DRIFT_SEC)) return null;
  return {
    messageIndex,
    sendTimeSec,
    randomSec: Number(randomSecBig),
    msgSeq: parsePositiveBigInt(message.msgSeq),
    consumed: false,
  };
}

/** 用表情回应事件 1 对 1 抵消对应的群同步水位占位空壳，优先精确同秒匹配防止邻近事件抢占。 */
function matchSuppressedSyncPlaceholders(
  messages: readonly Message[],
  events: readonly ReactionEventWire[],
): Set<number> {
  const candidates: SyncPlaceholderCandidate[] = [];
  for (let i = 0; i < messages.length; i++) {
    const candidate = parseSyncPlaceholderCandidate(messages[i]!, i);
    if (candidate) candidates.push(candidate);
  }
  const suppressed = new Set<number>();
  if (!candidates.length || !events.length) return suppressed;

  const parsedEvents = events.map((event) => ({
    eventTime:
      Number.isSafeInteger(event.eventTime) && event.eventTime > 0 ? event.eventTime : null,
    targetSeq: parsePositiveBigInt(event.targetSeq),
    matched: false,
  }));

  const runPass = (
    predicate: (candidate: SyncPlaceholderCandidate, eventTime: number) => boolean,
  ) => {
    for (const item of parsedEvents) {
      if (item.matched || item.eventTime === null) continue;
      const eventTime = item.eventTime;
      for (const candidate of candidates) {
        if (candidate.consumed) continue;
        if (
          candidate.msgSeq !== null &&
          item.targetSeq !== null &&
          candidate.msgSeq < item.targetSeq
        ) {
          continue;
        }
        if (!predicate(candidate, eventTime)) continue;
        candidate.consumed = true;
        item.matched = true;
        suppressed.add(candidate.messageIndex);
        break;
      }
    }
  };

  // 1) 纳秒事件秒与 sendTime 均精确同秒
  runPass((c, t) => c.randomSec === t && c.sendTimeSec === t);
  // 2) 纳秒事件秒精确同秒（覆盖 .9xx 跨秒进位导致 sendTime = eventTime + 1）
  runPass((c, t) => c.randomSec === t);
  // 3) sendTime 精确同秒
  runPass((c, t) => c.sendTimeSec === t);
  // 4) ±1s 兜底（要求 randomSec 与 sendTimeSec 均落在 ±1s 内，避免跨秒占位误跨 2s 匹配）
  runPass(
    (c, t) =>
      Math.abs(c.randomSec - t) <= SYNC_PLACEHOLDER_MATCH_WINDOW_SEC &&
      Math.abs(c.sendTimeSec - t) <= SYNC_PLACEHOLDER_MATCH_WINDOW_SEC,
  );

  return suppressed;
}

interface NativeReactionFaceSlot {
  id: string;
  emojiType?: number;
  consumed: boolean;
}

interface NativeReactionGrayTip {
  targetSeq: string;
  faces: NativeReactionFaceSlot[];
  unicodeUsed: boolean;
  operatorIdentities: string[];
  xml: string;
  timeMs: number;
}

function readXmlAttr(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return (match?.[1] ?? match?.[2] ?? '').trim();
}

function isNumericUin(value: string): boolean {
  return /^\d{5,}$/.test(value);
}

function isQqUid(value: string): boolean {
  return value.startsWith('u_');
}

function unicodeFromEmojiCode(emojiCode: string): string | null {
  if (!/^\d+$/.test(emojiCode)) return null;
  const codePoint = Number(emojiCode);
  if (!Number.isSafeInteger(codePoint) || codePoint <= 0x7f || codePoint > 0x10ffff) return null;
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return null;
  }
}

/** 提取 QQ 原生 `grayTipXml` 贴表情灰条的关键指纹，用于与实时 `reactionEvent` 按单个表情槽 1 对 1 去重。 */
function parseNativeReactionGrayTip(message: Message): NativeReactionGrayTip | null {
  if (!message.qqElements?.length) return null;
  for (const element of message.qqElements) {
    if (element.type !== 'grayTipXml') continue;
    const xml =
      typeof element.data?.grayTipXmlContent === 'string' ? element.data.grayTipXmlContent : '';
    if (!xml.includes('回应了') || !/msgseq\s*=/i.test(xml)) continue;
    const seqMatch = /<url\b[^>]*\bmsgseq\s*=\s*(?:"(\d+)"|'([0-9]+)')/i.exec(xml);
    const targetSeq = normalizePositiveSeq(seqMatch?.[1] ?? seqMatch?.[2] ?? '');
    if (!targetSeq) continue;

    const faces: NativeReactionFaceSlot[] = [];
    for (const faceMatch of xml.matchAll(/<face\b[^>]*>/gi)) {
      const id = readXmlAttr(faceMatch[0], 'id');
      if (!id) continue;
      const rawType = readXmlAttr(faceMatch[0], 'type');
      const parsedType = /^[1-9]\d*$/.test(rawType) ? Number(rawType) : undefined;
      faces.push({
        id,
        ...(parsedType !== undefined ? { emojiType: parsedType } : {}),
        consumed: false,
      });
    }

    const operatorIdentities: string[] = [];
    const seenIds = new Set<string>();
    const verbIndex = xml.indexOf('回应了');
    const actorXml = verbIndex >= 0 ? xml.slice(0, verbIndex) : xml;
    for (const qqMatch of actorXml.matchAll(/<qq\b[^>]*>/gi)) {
      for (const attr of ['uid', 'uin', 'jp']) {
        const value = readXmlAttr(qqMatch[0], attr);
        if (value && !seenIds.has(value)) {
          seenIds.add(value);
          operatorIdentities.push(value);
        }
      }
    }

    return {
      targetSeq,
      faces,
      unicodeUsed: false,
      operatorIdentities,
      xml,
      timeMs: message.createdAt ? Date.parse(message.createdAt) : Number.NaN,
    };
  }
  return null;
}

function findUnconsumedNativeFace(
  tip: NativeReactionGrayTip,
  emojiCode: string,
  eventEmojiType?: number,
): number | 'unicode' | null {
  if (!emojiCode) return null;
  if (tip.faces.length > 0) {
    for (let index = 0; index < tip.faces.length; index++) {
      const slot = tip.faces[index]!;
      if (slot.consumed) continue;
      if (slot.id !== emojiCode) continue;
      if (
        eventEmojiType !== undefined &&
        slot.emojiType !== undefined &&
        eventEmojiType !== slot.emojiType
      ) {
        continue;
      }
      return index;
    }
  }
  if (!tip.unicodeUsed) {
    const unicode = unicodeFromEmojiCode(emojiCode);
    if (unicode && tip.xml.includes(unicode)) return 'unicode';
  }
  return null;
}

function hasRemainingNativeSlot(tip: NativeReactionGrayTip): boolean {
  return tip.faces.some((slot) => !slot.consumed) || !tip.unicodeUsed;
}

/** 把表情回应灰条按时间戳 O(N + M) 稳定归并进当前页消息列表；无事件时直接返回原数组引用。 */
export function mergeReactionEventsIntoTimeline(
  messages: Message[],
  events: readonly ReactionEventWire[],
  conversationId: string,
  resolveOperatorIdentities?: (operatorUid: string) => readonly string[],
): Message[] {
  if (!events.length) return messages;
  const nativeTips: NativeReactionGrayTip[] = [];
  for (const message of messages) {
    const tip = parseNativeReactionGrayTip(message);
    if (tip) nativeTips.push(tip);
  }

  let filteredEvents = events;
  if (nativeTips.length > 0) {
    filteredEvents = events.filter((event) => {
      // QQ 原生仅对「贴上表情」落库 grayTipXml，取消回应不会产生原生灰条。
      if (!event.added) return true;
      const eventSeq = normalizePositiveSeq(event.targetSeq);
      if (!eventSeq) return true;
      const eventMs = event.eventTime * 1000;
      const operatorIds = new Set<string>();
      if (event.operatorUid) operatorIds.add(event.operatorUid);
      if (resolveOperatorIdentities && event.operatorUid) {
        for (const extra of resolveOperatorIdentities(event.operatorUid)) {
          if (extra) operatorIds.add(extra);
        }
      }
      const eventHasUid = [...operatorIds].some(isQqUid);
      const eventHasUin = [...operatorIds].some(isNumericUin);

      let bestExact: { index: number; slot: number | 'unicode'; delta: number } | null = null;
      let bestFallback: { index: number; slot: number | 'unicode'; delta: number } | null = null;

      for (let i = 0; i < nativeTips.length; i++) {
        const tip = nativeTips[i]!;
        if (!hasRemainingNativeSlot(tip)) continue;
        if (tip.targetSeq !== eventSeq) continue;
        const slot = findUnconsumedNativeFace(tip, event.emojiCode, event.emojiType);
        if (slot === null) continue;
        const delta = Number.isFinite(tip.timeMs) ? Math.abs(tip.timeMs - eventMs) : 0;
        if (delta > NATIVE_REACTION_EXACT_WINDOW_MS) continue;

        const hasDirectMatch =
          tip.operatorIdentities.length > 0 &&
          tip.operatorIdentities.some((id) => operatorIds.has(id));
        if (hasDirectMatch) {
          if (!bestExact || delta < bestExact.delta) {
            bestExact = { index: i, slot, delta };
          }
          continue;
        }

        if (delta > NATIVE_REACTION_FALLBACK_WINDOW_MS) continue;
        const tipHasUid = tip.operatorIdentities.some(isQqUid);
        const tipHasUin = tip.operatorIdentities.some(isNumericUin);
        // 双方拥有同类型身份（同为 uid 或同为 uin）但未命中，说明是不同操作人，禁止误消。
        if ((tipHasUid && eventHasUid) || (tipHasUin && eventHasUin)) continue;
        if (!bestFallback || delta < bestFallback.delta) {
          bestFallback = { index: i, slot, delta };
        }
      }

      const matched = bestExact ?? bestFallback;
      if (matched) {
        const tip = nativeTips[matched.index]!;
        if (matched.slot === 'unicode') tip.unicodeUsed = true;
        else tip.faces[matched.slot]!.consumed = true;
        return false;
      }
      return true;
    });
  }

  const suppressedPlaceholderIndices = matchSuppressedSyncPlaceholders(messages, events);
  if (!filteredEvents.length && suppressedPlaceholderIndices.size === 0) return messages;
  const reactionMessages: Array<{ timeMs: number; message: Message }> = filteredEvents.map(
    (event) => ({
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
    }),
  );
  const merged: Message[] = [];
  let cursor = 0;
  for (let i = 0; i < messages.length; i++) {
    if (suppressedPlaceholderIndices.has(i)) continue;
    const message = messages[i]!;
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
