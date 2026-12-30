import { describe, expect, it } from 'vitest';
import {
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
  ProtoMsg,
  raw,
} from '@weq/codec';
import { ElementWire } from '@weq/codec/proto/msg/element';
import { MsgCacheBody } from '@weq/codec/proto/msg/40900';
import { makeEntry } from '../src/account/export/archive';
import {
  attachNativeMessageBatchAsync,
  attachNativeMessageSource,
  extractNativeProto,
  protoCodecFor,
} from '../src/account/export/archive_native';

const key = (tag: number, wire: number) => raw.writeVarint((BigInt(tag) << 3n) | BigInt(wire));
const text = (value: string) =>
  Buffer.concat([
    key(45101, 2),
    raw.writeVarint(BigInt(Buffer.byteLength(value))),
    Buffer.from(value),
  ]);
describe('原生字段提取', () => {
  it('已知文本不与未知字节重复保存，重复未知字段、错误 wire 和损坏尾部逐段保真', () => {
    const unknownA = Buffer.concat([key(999991, 0), raw.writeVarint(17n)]);
    const unknownB = Buffer.concat([key(999991, 2), raw.writeVarint(2n), Buffer.from([255, 0])]);
    const wrongWire = Buffer.concat([key(45101, 0), raw.writeVarint(18n)]);
    const tail = Buffer.from([128]);
    const bytes = Buffer.concat([text('正文'), unknownA, unknownB, wrongWire, tail]);
    const extracted = extractNativeProto(bytes, ElementWire, 'synthetic-source', '/body');
    expect(
      extracted.cells
        .filter((cell) => cell.semantic[0] === 'textContent')
        .map((cell) => cell.value),
    ).toEqual(['正文']);
    expect(
      extracted.residuals.map((value) =>
        Buffer.from(String((value.value as { value: string }).value), 'base64'),
      ),
    ).toEqual([unknownA, unknownB, wrongWire, tail]);
    expect(extracted.residuals.map((value) => value.reason)).toEqual([
      'unknown-field',
      'unknown-field',
      'wire-type-mismatch',
      'unconsumed-tail',
    ]);
    expect(extracted.residuals[0]?.path).not.toBe(extracted.residuals[1]?.path);
  });
  it('重复的已知标量均保留读取值，不只保存最后一次覆盖结果', () => {
    const extracted = extractNativeProto(
      Buffer.concat([text('首次'), text('再次')]),
      ElementWire,
      'synthetic-source',
      '/body',
    );
    expect(extracted.cells.map((cell) => cell.value)).toEqual(['首次', '再次']);
    expect(extracted.residuals).toEqual([]);
  });

  it('40900 语义发送者接入 40090 sendMemberName 并纳入映射白名单，同时保留原始 40033/40020 无损', () => {
    const cacheBlob = new ProtoMsg(MsgCacheBody).encode({
      msgs: [
        {
          msgId: 901n,
          msgSeq: 12,
          senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          sendNick: '',
          sendMemberName: '原始群名片',
          sendTime: 1700000000,
          elements: [{ elementType: 1, textContent: '转发正文' }],
        },
      ],
    });
    const entry = makeEntry(
      'message',
      ['test-account', 'group', '777', '1'],
      {
        conversation: { kind: 'group', id: '777' },
        messageId: '1',
        seq: '1',
        sentAt: { unixSeconds: '1700000000', precision: 'second' },
        sender: { identities: [] },
        content: [
          {
            type: 'forward',
            status: 'complete',
            records: [
              {
                id: 'forward:node-0',
                sender: { identities: [] },
                sentAt: null,
                seq: null,
                content: [{ type: 'text', text: '转发正文' }],
              },
            ],
          },
        ],
      },
      { profile: 'full' },
    );

    attachNativeMessageSource(
      entry,
      { table: 'group_msg_table', rowId: '1', columns: { '40900': cacheBlob } },
      true,
      'source:test',
    );

    const forwardNode = (
      entry.record.data.content as Array<{ records: Array<Record<string, unknown>> }>
    )[0]!.records[0]!;
    expect(forwardNode.sender).toEqual({
      identities: [
        { namespace: 'qq-uin', value: PLACEHOLDER_FORWARD_SENDER_UIN },
        { namespace: 'qq-uid', value: PLACEHOLDER_FORWARD_SENDER_UID },
      ],
      name: '原始群名片',
    });
    const attributes = (entry.record.native as { attributes: Array<{ name: string }> }).attributes;
    expect(attributes.some((attr) => attr.name.includes('sendMemberName'))).toBe(false);
    const mappings = (entry.observation.mappings ?? []) as Array<{ from: string; to: string }>;
    expect(
      mappings.some(
        (m) =>
          m.from.startsWith('/40900/40900/0/40090/') && m.to === '/data/content/0/records/0/sender',
      ),
    ).toBe(true);
  });

  it('protoCodecFor 按 schema 缓存 ProtoMsg 实例，不在标量字段循环中重复构造', () => {
    const first = protoCodecFor(ElementWire);
    const second = protoCodecFor(ElementWire);
    const other = protoCodecFor(MsgCacheBody);
    expect(first).toBe(second);
    expect(first).not.toBe(other);

    // 批量多标量提取结果稳定且保留所有字段
    const manyTexts = Buffer.concat(Array.from({ length: 50 }, (_, i) => text(`段落-${i}`)));
    const extracted = extractNativeProto(manyTexts, ElementWire, 'synthetic-source', '/body');
    expect(extracted.cells).toHaveLength(50);
    expect(extracted.cells[0]?.value).toBe('段落-0');
    expect(extracted.cells[49]?.value).toBe('段落-49');
    expect(extracted.residuals).toEqual([]);
  });

  it('attachNativeMessageBatchAsync 与同步 attachNativeMessageSource 产出一致', async () => {
    const cacheBlob = new ProtoMsg(MsgCacheBody).encode({
      msgs: [
        {
          msgId: 1001n,
          msgSeq: 3,
          senderUin: 123456,
          senderUid: 'u_abc',
          sendNick: '测试昵称',
          sendTime: 1700000001,
          elements: [{ elementType: 1, textContent: '批量测试' }],
        },
      ],
    });
    const makeSampleEntry = () =>
      makeEntry(
        'message',
        ['test-account', 'group', '888', '2'],
        {
          conversation: { kind: 'group', id: '888' },
          messageId: '2',
          seq: '2',
          sentAt: { unixSeconds: '1700000001', precision: 'second' },
          sender: { identities: [] },
          content: [{ type: 'text', text: '批量测试' }],
        },
        { profile: 'full' },
      );
    const syncEntry = makeSampleEntry();
    attachNativeMessageSource(
      syncEntry,
      { table: 'group_msg_table', rowId: '2', columns: { '40900': cacheBlob } },
      true,
      'source:batch',
    );
    const [asyncEntry] = await attachNativeMessageBatchAsync([
      {
        entry: makeSampleEntry(),
        source: { table: 'group_msg_table', rowId: '2', columns: { '40900': cacheBlob } },
        full: true,
        sourceId: 'source:batch',
        targets: [],
        fieldTargets: [],
        extraAttributes: [],
        extraResiduals: [],
        scanId: 'scan-1',
      },
    ]);
    expect(asyncEntry?.record.native).toEqual(syncEntry.record.native);
    expect(asyncEntry?.observation.mappings).toEqual(syncEntry.observation.mappings);
  });
});
