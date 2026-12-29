import type { NotificationEvent } from '@weq/service/notification-settings';
import { incomingNoticePriority } from './message_notifications';

export type MessageDigestChannel = 'banner' | 'system';

export function messageDigestKey(
  channel: MessageDigestChannel,
  configId: string,
  kind: 'c2c' | 'group',
  conv: string,
): string {
  return JSON.stringify(['message-digest', channel, configId, kind, conv]);
}

export interface MessageDigestEntry {
  /** 同一条消息的稳定身份（noticeIdentity ?? msgId），同一轮不会重复计数。 */
  identity: string;
  /** 正整数字符串，群聊和私聊的未读水位都按它推进。 */
  seq: string;
  /** 已经按渠道开关筛过的提醒原因，一条消息可以命中多个原因。 */
  reasons: readonly NotificationEvent[];
}

export interface MessageDigestView<T extends MessageDigestEntry> {
  topEvent: NotificationEvent;
  topEntry: T;
  latestEntry: T;
  count: number;
}

export interface MessageDigestReadRow {
  readSeq?: string;
  readError?: boolean;
  viewedReplySeqs?: readonly string[];
}

function compareSeq(a: string, b: string): number {
  const difference = BigInt(a) - BigInt(b);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/**
 * 把一个会话的通知摘要在本轮内累积。同一身份只保留一次；排序始终按消息序号，
 * 不依赖广播批次的先后。返回新数组，原来的摘要状态不在原地修改。
 */
export function mergeMessageDigest<T extends MessageDigestEntry>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  const entries = new Map(current.map((entry) => [entry.identity, entry]));
  for (const entry of incoming) {
    const previous = entries.get(entry.identity);
    if (previous) {
      const reasons = [...new Set([...previous.reasons, ...entry.reasons])];
      entries.set(entry.identity, {
        ...previous,
        ...entry,
        seq: previous.seq,
        reasons,
      });
    } else entries.set(entry.identity, entry);
  }
  return [...entries.values()].sort((a, b) => compareSeq(a.seq, b.seq));
}

/** 优先级最高的事件决定标题，之后不再随普通消息降级；同级取最新一条作预览和定位。 */
export function pickMessageDigest<T extends MessageDigestEntry>(
  entries: readonly T[],
): MessageDigestView<T> | undefined {
  if (!entries.length) return undefined;
  const sorted = [...entries].sort((a, b) => compareSeq(a.seq, b.seq));
  const topEvent = incomingNoticePriority.find((event) =>
    sorted.some((entry) => entry.reasons.includes(event)),
  );
  if (!topEvent) return undefined;
  let topEntry = sorted[0]!;
  for (const entry of sorted) if (entry.reasons.includes(topEvent)) topEntry = entry;
  return { topEvent, topEntry, latestEntry: sorted.at(-1)!, count: sorted.length };
}

/** 已读从任一端推进时扣掉已读消息；群友回复被逐条查看时也只扣掉对应回复。 */
export function trimMessageDigestForRead<T extends MessageDigestEntry>(
  entries: readonly T[],
  row: MessageDigestReadRow,
): T[] {
  // 会话水位可能读取失败，逐条查看回复的确认由本机独立记录，仍然有效。
  const readThrough =
    !row.readError && row.readSeq && /^\d+$/.test(row.readSeq) ? BigInt(row.readSeq) : undefined;
  const viewed = row.viewedReplySeqs?.length ? new Set(row.viewedReplySeqs) : undefined;
  return entries.filter(
    (entry) =>
      !(readThrough !== undefined && BigInt(entry.seq) <= readThrough) &&
      !(viewed?.has(entry.seq) && entry.reasons.includes('replyMe')),
  );
}
