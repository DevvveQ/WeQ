/**
 * 浏览器渲染进程安全入口（零 Node / 宿主依赖）。
 * 导出纯北京日历工具、时光机类型与内存时间轴投影函数，供前端滑块拖动 / 24h 回放零查询复用。
 */

export * from './time';
export type * from './types';

import type {
  TimeMachineConvFilter,
  TimeMachineConvKind,
  TimeMachineConversationItem,
  TimeMachineDayEvent,
} from './types';

export function timeMachineConvKey(kind: TimeMachineConvKind, conv: string): string {
  return `${kind}:${conv}`;
}

export function createConvExclusionSet(filter?: TimeMachineConvFilter): Set<string> {
  const excluded = new Set<string>();
  for (const item of filter?.hiddenConvs ?? []) {
    const trimmed = item.trim();
    if (trimmed) excluded.add(trimmed);
  }
  for (const item of filter?.deletedConvs ?? []) {
    const trimmed = item.trim();
    if (trimmed) excluded.add(trimmed);
  }
  return excluded;
}

export function isConvExcluded(
  excluded: ReadonlySet<string>,
  kind: TimeMachineConvKind,
  conv: string,
): boolean {
  if (excluded.size === 0) return false;
  return excluded.has(conv) || excluded.has(timeMachineConvKey(kind, conv));
}

export function compareMsgIdAsc(a: string, b: string): number {
  if (a === b) return 0;
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  } catch {
    return a.localeCompare(b);
  }
}

export function sortTimeMachineConversations(
  items: TimeMachineConversationItem[],
): TimeMachineConversationItem[] {
  return items.sort(
    (a, b) =>
      b.lastSendTime - a.lastSendTime ||
      compareMsgIdAsc(b.lastMsgId, a.lastMsgId) ||
      a.conv.localeCompare(b.conv),
  );
}

export interface ProjectConversationsOptions extends TimeMachineConvFilter {
  limit?: number;
  includeDataline?: boolean;
}

/**
 * 纯内存投影：给定某日 00:00:00 前的基准会话快照 + 当日按时间升序的事件流，
 * 瞬间计算出任意 `asOfSec` 时刻的会话排序、最新预览与当日消息计数（零 SQLite 查询）。
 */
export function projectConversationsAtTime(
  baseConversations: readonly TimeMachineConversationItem[],
  dayEvents: readonly TimeMachineDayEvent[],
  asOfSec: number,
  options: ProjectConversationsOptions = {},
): {
  conversations: TimeMachineConversationItem[];
  totalConversations: number;
  totalDayMessages: number;
} {
  const includeDataline = options.includeDataline ?? true;
  const excluded = createConvExclusionSet(options);
  const byKey = new Map<string, TimeMachineConversationItem>();

  for (const item of baseConversations) {
    if (!includeDataline && item.kind === 'dataline') continue;
    if (isConvExcluded(excluded, item.kind, item.conv)) continue;
    if (item.lastSendTime > asOfSec) continue;
    byKey.set(timeMachineConvKey(item.kind, item.conv), {
      ...item,
      dayMessageCount: 0,
    });
  }

  let totalDayMessages = 0;
  for (const ev of dayEvents) {
    if (ev.sendTime > asOfSec) break;
    if (!includeDataline && ev.kind === 'dataline') continue;
    if (isConvExcluded(excluded, ev.kind, ev.conv)) continue;
    totalDayMessages += 1;

    const key = timeMachineConvKey(ev.kind, ev.conv);
    const existing = byKey.get(key);
    if (existing) {
      existing.dayMessageCount += 1;
      if (
        ev.sendTime > existing.lastSendTime ||
        (ev.sendTime === existing.lastSendTime &&
          compareMsgIdAsc(ev.msgId, existing.lastMsgId) >= 0)
      ) {
        existing.lastSendTime = ev.sendTime;
        existing.lastMsgId = ev.msgId;
        existing.lastMsgSeq = ev.msgSeq;
        existing.lastSenderUid = ev.senderUid;
        existing.lastSenderName = ev.senderName;
        existing.lastPreviewText = ev.previewText;
      }
      if (!existing.name && ev.convName) existing.name = ev.convName;
      if (!existing.uin && ev.convUin) existing.uin = ev.convUin;
      if (!existing.avatarUrl && ev.convAvatarUrl) existing.avatarUrl = ev.convAvatarUrl;
    } else {
      byKey.set(key, {
        kind: ev.kind,
        conv: ev.conv,
        name: ev.convName,
        uin: ev.convUin,
        avatarUrl: ev.convAvatarUrl,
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

  const all = sortTimeMachineConversations([...byKey.values()]);
  const totalConversations = all.length;
  const limit =
    options.limit !== undefined ? Math.max(1, Math.min(500, Math.floor(options.limit))) : undefined;
  return {
    conversations: limit !== undefined ? all.slice(0, limit) : all,
    totalConversations,
    totalDayMessages,
  };
}
