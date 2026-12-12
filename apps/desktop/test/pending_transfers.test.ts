import { expect, it } from 'vitest';
import { mergePendingTransfers } from '../src/renderer/src/views/workspace/pendingTransfers';
import type { MessageWire } from '../src/renderer/src/views/workspace/types';

function row(msgId: string, sendTime: string, pending = false) {
  return {
    msgId,
    sendTime,
    msgSeq: pending ? '0' : msgId,
    elements: pending ? [{ type: 'onlineFile', data: { pendingReceipt: true } }] : [],
  } as MessageWire;
}

it('主窗口也有未接收行时仅按时间展示一次，接收后去掉旧行', () => {
  const a = row('1', '10'),
    b = row('2', '30'),
    file = row('3', '20', true),
    folder = row('4', '40', true);
  const rows = [file, a, b];
  expect(mergePendingTransfers(rows, [file, folder])).toEqual([a, file, b, folder]);
  expect(mergePendingTransfers(rows, [])).toEqual([a, b]);
  expect(rows).toEqual([file, a, b]);
});

it('没有补充记录时保留普通消息窗口引用', () => {
  const rows = [row('1', '20'), row('2', '10')];
  expect(mergePendingTransfers(rows, [])).toBe(rows);
});
