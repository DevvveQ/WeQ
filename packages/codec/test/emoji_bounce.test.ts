import { describe, expect, it } from 'vitest';
import { ProtoMsg } from '../src/core';
import { decodeElement, ElementType } from '../src/element';
import { MsgBody } from '../src/proto/msg/40800';

const SAMPLE = Buffer.from(
  '82f61355c8fc15cac8d8e6f7f5cb936bd0fc151bd8fc1501a0ba190da8ba190ab2ba190ce68891e4b88de79086e8a7a3caba1925f0ba198804faba190ce68891e4b88de79086e8a7a382bb190ce68891e4b88de79086e8a7a3',
  'hex',
);

describe('elementType 27 emojiBounce', () => {
  it('flag52142 非零时作为表情 id，52133 解析为弹射次数并补齐摘要', () => {
    const body = new ProtoMsg(MsgBody).decode(new Uint8Array(SAMPLE));
    expect(body.elements).toHaveLength(1);

    const el = decodeElement(body.elements![0]!);
    expect(el.kind).toBe('emojiBounce');
    if (el.kind !== 'emojiBounce') return;

    expect(el.elementId).toBe(7721192516910195786n);
    expect(el.emojiBounceId).toBe(520);
    expect(el.emojiBounceCount).toBe(10);
    expect(el.emojiBounceName).toBe('我不理解');
    expect(el.emojiBounceDetail).toEqual({
      flag52142: 520,
      name: '我不理解',
      textSummary: '我不理解',
    });
    expect(el.emojiBounceTextSummary).toBe('弹射了10个[我不理解]');
    expect(el.emojiBouncePcText).toBe('弹射了10个[我不理解]');
  });

  it('flag52142 为 0 时回退外层 emojiBounceId，并保留已有摘要', () => {
    const bytes = new ProtoMsg(MsgBody).encode({
      elements: [
        {
          elementId: 42n,
          elementType: ElementType.EMOJI_BOUNCE,
          subType: 1,
          emojiBounceId: 182,
          emojiBounceCount: 3,
          emojiBounceName: '笑哭',
          emojiBounceDetail: { flag52142: 0, name: '笑哭', textSummary: '笑哭' },
          emojiBounceTextSummary: '你弹射了3个[笑哭]',
          emojiBouncePcText: '你弹射了3个[笑哭]',
        },
      ],
    });
    const body = new ProtoMsg(MsgBody).decode(bytes);
    const el = decodeElement(body.elements![0]!);
    expect(el.kind).toBe('emojiBounce');
    if (el.kind !== 'emojiBounce') return;

    expect(el.emojiBounceId).toBe(182);
    expect(el.emojiBounceCount).toBe(3);
    expect(el.emojiBounceTextSummary).toBe('你弹射了3个[笑哭]');
  });
});
