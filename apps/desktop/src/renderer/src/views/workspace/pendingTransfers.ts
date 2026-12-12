import { compareMessageOrder } from '@weq/codec';
import type { MessageWire } from './types';

export function isPendingTransfer(row: MessageWire) {
  return row.elements.some(
    (element) =>
      (element as { data?: { pendingReceipt?: boolean } } | null)?.data?.pendingReceipt === true,
  );
}

// 仅在展示层插入，保留原窗口的序号顺序、分页游标和对象引用。
export function mergePendingTransfers(rows: MessageWire[], pending: MessageWire[]) {
  if (!pending.length && !rows.some(isPendingTransfer)) return rows;
  const normal = rows.filter((row) => !isPendingTransfer(row));
  return mergeUnsequencedInteractionRows(normal, pending);
}

export function mergeUnsequencedInteractionRows(
  rows: MessageWire[],
  unsequenced: MessageWire[],
): MessageWire[] {
  if (!unsequenced.length) return rows;
  const compare = (a: MessageWire, b: MessageWire) =>
    compareMessageOrder(
      { msgSeq: '0', sendTime: a.sendTime, msgId: a.msgId },
      { msgSeq: '0', sendTime: b.sendTime, msgId: b.msgId },
    );
  const existing = new Set(rows.map(({ msgId }) => msgId));
  const extras = unsequenced.filter((row) => !existing.has(row.msgId)).sort(compare);
  let i = 0;
  const result: MessageWire[] = [];
  for (const row of rows) {
    while (i < extras.length && compare(extras[i]!, row) < 0) result.push(extras[i++]!);
    result.push(row);
  }
  return [...result, ...extras.slice(i)];
}
