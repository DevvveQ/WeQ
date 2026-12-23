// @vitest-environment node
import { expect, it } from 'vitest';
import {
  messageRecordField,
  messageRecordSyncHint,
  type MessageRecordFields,
} from '../src/renderer/src/components/MessageDetails.shared';

function record(table: string): MessageRecordFields {
  return { table, columns: {}, elements: [], cache: [] };
}

it('40040 不把账号发送标记误写成当前设备，并补充 40083/40084 表态冗余列标签', () => {
  expect(messageRecordField('40040', 1, record('c2c_msg_table')).display).toContain(
    '不等于当前设备',
  );
  expect(messageRecordField('40040', 0, record('c2c_msg_table')).display).toContain('他端补拉');
  expect(messageRecordField('40083', 2, record('group_msg_table')).name).toBe('表态总数（冗余）');
  expect(messageRecordField('40084', 5, record('group_msg_table')).name).toContain('取消后可偏高');
});

it('发送类型区分本地生成、自己转发与合并转发', () => {
  expect(messageRecordField('40013', 3, record('c2c_msg_table')).display).toBe('本地生成');
  expect(messageRecordField('40013', 4, record('c2c_msg_table')).display).toBe('自己转发');
  expect(messageRecordField('40013', 5, record('c2c_msg_table')).display).toBe('自己合并转发');
  expect(messageRecordField('40013', 6, record('c2c_msg_table')).display).toBe('被丢弃');
});

it('私聊 40009 不沿用群 total_seq 名称，群引用源时间 0 不显示成 1970 年', () => {
  expect(messageRecordField('40009', 1, record('c2c_msg_table')).name).toBe('私聊标记（未闭合）');
  expect(messageRecordField('40009', 1, record('group_msg_table')).name).toBe('总序号有效标志');
  expect(messageRecordField('40851', 0, record('group_msg_table')).display).toBe('0');
});

it('仅对真实库记录的 40013=2 且 40040=0 标注疑似漫游补拉', () => {
  const hint = messageRecordSyncHint({
    table: 'c2c_msg_table',
    columns: { '40013': 2, '40040': 0 },
    elements: [],
    cache: [],
  });
  expect(hint).toEqual({
    name: '同步方式',
    display: '疑似漫游补拉（非实时推送）',
    basis: '40013=2, 40040=0',
  });
  expect(
    messageRecordSyncHint({
      table: 'group_msg_table',
      columns: { '40013': '2', '40040': '0' },
      elements: [],
      cache: [],
    })?.display,
  ).toBe('疑似漫游补拉（非实时推送）');
  expect(
    messageRecordSyncHint({
      table: 'c2c_msg_table',
      columns: { '40013': 2, '40040': 1 },
      elements: [],
      cache: [],
    }),
  ).toBeNull();
  expect(
    messageRecordSyncHint({
      table: 'c2c_msg_table',
      columns: { '40013': 0, '40040': 0 },
      elements: [],
      cache: [],
    }),
  ).toBeNull();
  expect(
    messageRecordSyncHint({
      table: 'c2c_msg_table',
      columns: { '40013': 2, '40040': null },
      elements: [],
      cache: [],
    }),
  ).toBeNull();
  expect(
    messageRecordSyncHint({
      table: 'c2c_msg_table',
      columns: { '40013': 2 },
      elements: [],
      cache: [],
    }),
  ).toBeNull();
  expect(
    messageRecordSyncHint({
      table: '',
      columns: { '40013': 2, '40040': 0 },
      elements: [],
      cache: [],
    }),
  ).toBeNull();
});
