import { SECONDS_PER_DAY } from '../../state/timeMachine';
import type {
  TimeMachineConvKind,
  TimeMachineConversationItem,
  TimeMachineDayEvent,
  TimeMachineDayTimeline,
} from './types';

export function timeMachineConvKey(kind: TimeMachineConvKind, conv: string): string {
  return `${kind}:${conv}`;
}

export function parseTimeMachineConvKey(
  key: string | null | undefined,
): { kind: TimeMachineConvKind; conv: string } | null {
  if (!key) return null;
  const idx = key.indexOf(':');
  if (idx <= 0) return null;
  const kind = key.slice(0, idx);
  const conv = key.slice(idx + 1);
  if ((kind !== 'c2c' && kind !== 'group' && kind !== 'dataline') || !conv) return null;
  return { kind, conv };
}

/**
 * 纯内存派生截至 `asOfSec` 的会话列表：
 * - 以 `dayStart - 1` 时的基础快照为底
 * - 严格按 `event.sendTime <= asOfSec` 回放当日事件（绝不泄漏未来消息）
 * - 按 `lastSendTime DESC` 稳定重排，实现拖动 24h 时间轴或播放时的实时会话重排！
 */
export function deriveConversationsAsOf(
  timeline: TimeMachineDayTimeline | null | undefined,
  asOfSec: number,
): {
  conversations: TimeMachineConversationItem[];
  dayTotalMessages: number;
  dayActiveConversations: number;
} {
  if (!timeline) {
    return { conversations: [], dayTotalMessages: 0, dayActiveConversations: 0 };
  }

  const byKey = new Map<string, TimeMachineConversationItem>();
  for (const base of timeline.baseConversations) {
    // 严格防守：即便基线里误混入大于 asOfSec 的时间戳也绝不透出。
    if (base.lastSendTime > asOfSec) continue;
    byKey.set(timeMachineConvKey(base.kind, base.conv), {
      ...base,
      dayMessageCount: 0,
    });
  }

  let dayTotalMessages = 0;
  const dayActiveSet = new Set<string>();

  for (const ev of timeline.events) {
    if (ev.sendTime > asOfSec) break;
    dayTotalMessages += 1;
    const key = timeMachineConvKey(ev.kind, ev.conv);
    dayActiveSet.add(key);

    const existing = byKey.get(key);
    if (existing) {
      if (ev.sendTime >= existing.lastSendTime) {
        existing.lastSendTime = ev.sendTime;
        existing.lastMsgId = ev.msgId;
        existing.lastMsgSeq = ev.msgSeq;
        existing.lastSenderUid = ev.senderUid;
        if (ev.senderName) existing.lastSenderName = ev.senderName;
        existing.lastPreviewText = ev.previewText;
      }
      if (!existing.name && ev.convName) existing.name = ev.convName;
      if (!existing.uin && ev.convUin) existing.uin = ev.convUin;
      if (!existing.avatarUrl && ev.convAvatarUrl) existing.avatarUrl = ev.convAvatarUrl;
      existing.dayMessageCount += 1;
    } else {
      byKey.set(key, {
        kind: ev.kind,
        conv: ev.conv,
        name: ev.convName || ev.senderName || ev.conv,
        uin: ev.convUin || '',
        avatarUrl: ev.convAvatarUrl ?? null,
        lastSendTime: ev.sendTime,
        lastMsgId: ev.msgId,
        lastMsgSeq: ev.msgSeq,
        lastSenderUid: ev.senderUid,
        lastSenderName: ev.senderName,
        lastPreviewText: ev.previewText,
        dayMessageCount: 1,
      });
    }
  }

  const conversations = [...byKey.values()].sort((a, b) => {
    if (b.lastSendTime !== a.lastSendTime) return b.lastSendTime - a.lastSendTime;
    return a.conv.localeCompare(b.conv);
  });

  return {
    conversations,
    dayTotalMessages,
    dayActiveConversations: dayActiveSet.size,
  };
}

export interface ActivityBucket {
  index: number;
  count: number;
  intensity: number; // 0..1 normalized
  startSec: number;
}

/**
 * 将当日事件（或后端预聚合的 `quarterHourCounts`）映射为 24 小时时间轴上的活跃刻度桶（96 格 = 每 15 分钟一格）。
 */
export function buildActivityBuckets(
  events: readonly TimeMachineDayEvent[],
  dayStartSec: number,
  bucketCount = 96,
  quarterHourCounts?: readonly number[],
): ActivityBucket[] {
  if (quarterHourCounts && quarterHourCounts.length === 96 && bucketCount === 96) {
    let maxCount = 0;
    for (const c of quarterHourCounts) {
      if (c > maxCount) maxCount = c;
    }
    if (maxCount > 0) {
      const bucketWidth = SECONDS_PER_DAY / 96;
      return quarterHourCounts.map((count, index) => ({
        index,
        count,
        intensity: Math.min(1, Math.sqrt(count / maxCount)),
        startSec: dayStartSec + Math.floor(index * bucketWidth),
      }));
    }
  }

  const safeCount = Math.max(12, Math.min(240, Math.floor(bucketCount)));
  const bucketWidth = SECONDS_PER_DAY / safeCount;
  const counts = new Array<number>(safeCount).fill(0);
  let maxCount = 0;

  for (const ev of events) {
    const offset = ev.sendTime - dayStartSec;
    if (offset < 0 || offset >= SECONDS_PER_DAY) continue;
    const idx = Math.min(safeCount - 1, Math.floor(offset / bucketWidth));
    counts[idx] = (counts[idx] ?? 0) + 1;
    if (counts[idx]! > maxCount) maxCount = counts[idx]!;
  }

  return counts.map((count, index) => ({
    index,
    count,
    intensity: maxCount > 0 ? Math.min(1, Math.sqrt(count / maxCount)) : 0,
    startSec: dayStartSec + Math.floor(index * bucketWidth),
  }));
}

/**
 * 在「按事件推进」回放模式下，查找严格晚于 `currentSec` 的下一条事件时间戳。
 * 无更多事件时返回 `null`。
 */
export function findNextTimelineEventSec(
  events: readonly TimeMachineDayEvent[],
  currentSec: number,
): number | null {
  for (const ev of events) {
    if (ev.sendTime > currentSec) return ev.sendTime;
  }
  return null;
}

/**
 * 从当日事件流中提取某会话截至 `asOfSec` 的全部事件（用于回放/拖动时的即时消息增量呈现）。
 */
export function filterDayEventsForConversation(
  events: readonly TimeMachineDayEvent[],
  kind: TimeMachineConvKind,
  conv: string,
  asOfSec: number,
): TimeMachineDayEvent[] {
  const out: TimeMachineDayEvent[] = [];
  for (const ev of events) {
    if (ev.sendTime > asOfSec) break;
    if (ev.kind === kind && ev.conv === conv) {
      out.push(ev);
    }
  }
  return out;
}
