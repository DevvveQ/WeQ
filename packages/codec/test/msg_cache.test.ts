import { describe, expect, it } from 'vitest';
import { ProtoMsg } from '../src/core';
import { decodeMsgCacheColumn } from '../src/domain/msg/msg_cache';
import { MsgCache, MsgCacheBody } from '../src/proto/msg/40900';

const cache = new ProtoMsg(MsgCache);
const body = new ProtoMsg(MsgCacheBody);

function wire(tag: number, value: number): Uint8Array {
  const n = BigInt(tag << 3);
  const bytes: number[] = [];
  const varint = (value: bigint) => {
    while (value > 127n) {
      bytes.push(Number(value & 127n) | 128);
      value >>= 7n;
    }
    bytes.push(Number(value));
  };
  varint(n);
  varint(BigInt(value));
  return Uint8Array.from(bytes);
}

describe('MsgCache 行级字段', () => {
  it('40010 保留私聊 1 与群聊 2，不再把两者当布尔', () => {
    expect(cache.decode(wire(40010, 1)).chatType).toBe(1);
    expect(cache.decode(wire(40010, 2)).chatType).toBe(2);
    expect(cache.decode(wire(40010, 2))).not.toHaveProperty('isSender');
    expect(
      body
        .decode(body.encode({ msgs: [{ chatType: 1 }, { chatType: 2 }] }))
        .msgs.map((m) => m.chatType),
    ).toEqual([1, 2]);
  });

  it('保留引用源的两列以及空扩展与缺省扩展的区别', () => {
    const opaque = Uint8Array.from([0x08, 0x01]);
    const value = cache.decode(
      cache.encode({ sourceClientSeq: 71, sourceSendTime: 1790000000, proto40722: opaque }),
    );
    expect(value).toMatchObject({ sourceClientSeq: 71, sourceSendTime: 1790000000 });
    expect(value.proto40722).toEqual(opaque);
    expect(cache.decode(cache.encode({ proto40722: new Uint8Array() }))).toHaveProperty(
      'proto40722',
      new Uint8Array(),
    );
    expect(cache.decode(cache.encode({}))).not.toHaveProperty('proto40722');
  });

  it('40030 targetUin（含 >2^31 大数）、40090 sendMemberName、40094 peerName 编解码无损', () => {
    const encoded = cache.encode({
      targetUin: 3889000123,
      sendMemberName: '群名片甲',
      peerName: '测试群',
    });
    const decoded = cache.decode(encoded);
    expect(decoded.targetUin).toBe(3889000123);
    expect(decoded.sendMemberName).toBe('群名片甲');
    expect(decoded.peerName).toBe('测试群');
  });

  it('decodeMsgCacheColumn 递归过滤 sendType=5 附带的 0 字节空壳并保留有效节点与嵌套', () => {
    const blob = body.encode({
      msgs: [
        {},
        {
          msgId: 101n,
          msgType: 2,
          sendType: 5,
          sendNick: '本机自发',
          elements: [{ elementType: 1, textContent: '正文' }],
          subMsgs: [
            {},
            {
              msgId: 102n,
              msgType: 2,
              sendNick: '被引用人',
              elements: [{ elementType: 1, textContent: '被引用正文' }],
              subMsgs: [{}],
            },
            {},
          ],
        },
        {},
      ],
    });
    const records = decodeMsgCacheColumn(blob);
    expect(records).toHaveLength(1);
    expect(records[0]?.msgId).toBe(101n);
    expect(records[0]?.subMsgs).toHaveLength(1);
    expect((records[0]?.subMsgs?.[0] as { msgId?: bigint; subMsgs?: unknown[] })?.msgId).toBe(102n);
    expect((records[0]?.subMsgs?.[0] as { subMsgs?: unknown[] })?.subMsgs).toEqual([]);
  });
});
