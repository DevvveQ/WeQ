import {
  conversationActivityTime,
  conversationPinned,
  pinOrderDelta,
} from '@weq/service/conversation-order';
import { replaceEqualDeep } from '@tanstack/react-query';

/** 排序与单个角标变化不改变其他会话引用，避免刷新当前聊天的整棵消息树。 */
export function reconcileConversationRows<T extends { id: string }>(previous: T[], next: T[]): T[] {
  if (previous.length === next.length && next.every((row, index) => row === previous[index]))
    return previous;
  let byId: Map<string, T> | undefined;
  const shared = next.map((row, index) => {
    const before = previous[index];
    if (before?.id === row.id) return replaceEqualDeep(before, row);
    byId ??= new Map(previous.map((item) => [item.id, item]));
    return replaceEqualDeep(byId.get(row.id), row);
  });
  return shared.length === previous.length && shared.every((row, index) => row === previous[index])
    ? previous
    : shared;
}

type OrderableConversation = Parameters<typeof conversationActivityTime>[0] &
  Parameters<typeof conversationPinned>[0];
type PinPreferences = Parameters<typeof conversationPinned>[1];
type OrderEntry<T> = {
  row: T;
  slot: number;
  pinned: boolean;
  updatedAt: string;
  lastMessageAt: string | undefined;
  activityTime: number | undefined;
  time: number;
};
export type ConversationOrder<T> = {
  rows: T[];
  entries: OrderEntry<T>[];
  slots: ReadonlyMap<string, number>;
};

function compareOrder<T extends { id: string }>(first: OrderEntry<T>, second: OrderEntry<T>) {
  return (
    pinOrderDelta(first.pinned, second.pinned) ||
    second.time - first.time ||
    first.row.id.localeCompare(second.row.id)
  );
}

/** 延用未移动行的次序。只重排本轮改变置顶或活动时间的行。 */
export function updateConversationOrder<T extends OrderableConversation>(
  rows: readonly T[],
  previous?: ConversationOrder<T>,
  preferences?: PinPreferences,
): ConversationOrder<T> {
  const entry = (row: T, slot: number, before?: OrderEntry<T>): OrderEntry<T> => {
    const pinned = conversationPinned(row, preferences);
    const { updatedAt, activityTime } = row;
    const lastMessageAt = row.lastMessage?.createdAt;
    if (
      before &&
      before.updatedAt === updatedAt &&
      before.lastMessageAt === lastMessageAt &&
      before.activityTime === activityTime
    )
      return before.row === row && before.pinned === pinned && before.slot === slot
        ? before
        : { ...before, row, pinned, slot };
    return {
      row,
      slot,
      pinned,
      updatedAt,
      lastMessageAt,
      activityTime,
      time: conversationActivityTime({ updatedAt, lastMessage: row.lastMessage, activityTime }),
    };
  };
  const bySlot = previous && alignConversationRows(rows, previous);
  const kept: OrderEntry<T>[] = [];
  const moved: OrderEntry<T>[] = [];
  const slots =
    previous && bySlot ? previous.slots : new Map(rows.map((row, index) => [row.id, index]));
  if (!previous || slots.size !== rows.length) {
    const entries = rows.map((row, index) => entry(row, index)).sort(compareOrder);
    return { entries, rows: entries.map(({ row }) => row), slots };
  }
  const matched = bySlot ? undefined : new Uint8Array(rows.length);
  for (const before of previous.entries) {
    const slot = bySlot ? before.slot : slots.get(before.row.id);
    if (slot === undefined || matched?.[slot]) continue;
    if (matched) matched[slot] = 1;
    const next = entry((bySlot ?? rows)[slot]!, slot, before);
    if (next.pinned === before.pinned && next.time === before.time) kept.push(next);
    else moved.push(next);
  }
  if (matched) {
    rows.forEach((row, slot) => {
      if (!matched[slot]) moved.push(entry(row, slot));
    });
  }
  const entries = mergeConversationOrder(kept, moved);
  if (
    entries.length === previous.entries.length &&
    entries.every((item, index) => item === previous.entries[index])
  )
    return previous;
  return { entries, rows: entries.map(({ row }) => row), slots };
}

/** 同一批会话沿用固定槽位，输入顺序和展示顺序都可以独立变化。 */
function alignConversationRows<T extends { id: string }>(
  rows: readonly T[],
  { entries, slots }: ConversationOrder<T>,
): readonly T[] | undefined {
  if (slots.size !== rows.length || entries.length !== rows.length) return;
  if (entries.every(({ row, slot }) => rows[slot]?.id === row.id)) return rows;
  const reordered = new Array<T>(rows.length);
  for (const row of rows) {
    const slot = slots.get(row.id);
    if (slot === undefined || reordered[slot]) return;
    reordered[slot] = row;
  }
  return reordered;
}

function mergeConversationOrder<T extends OrderableConversation>(
  kept: OrderEntry<T>[],
  moved: OrderEntry<T>[],
): OrderEntry<T>[] {
  if (!moved.length) return kept;
  moved.sort(compareOrder);
  if (!kept.length) return moved;
  const entries: OrderEntry<T>[] = [];
  let index = 0;
  for (const next of moved) {
    while (index < kept.length && compareOrder(kept[index]!, next) <= 0)
      entries.push(kept[index++]!);
    entries.push(next);
  }
  for (; index < kept.length; index++) entries.push(kept[index]!);
  return entries;
}

/** 只在本轮排序内缓存键，既减少时间解析，也保留源对象后续修改的可见性。 */
export function sortConversationRows<T extends OrderableConversation>(
  rows: readonly T[],
  preferences: Parameters<typeof conversationPinned>[1] = {},
  activityTime: (row: T) => number = conversationActivityTime,
): T[] {
  return rows
    .map((row) => ({
      row,
      pinned: conversationPinned(row, preferences),
      time: activityTime(row),
    }))
    .sort(
      (first, second) =>
        pinOrderDelta(first.pinned, second.pinned) ||
        second.time - first.time ||
        first.row.id.localeCompare(second.row.id),
    )
    .map(({ row }) => row);
}
