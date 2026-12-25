import { describe, expect, it } from 'vitest';
import { buildForwardNodeBody, decodeMessage, encode, PUSH_MSG_BODY } from '@weqbot/protocol';
import {
  assignNodeSequences,
  createSeededRng,
  resolveAutoReply,
  sampleBaseSeq,
  sampleMsgSeqStep,
} from '../src/renderer/src/components/mergeForward/seqGenerator';
import {
  blankSeg,
  createEmptyDraft,
  createNode,
  draftToSendNodes,
  segHasContent,
  segsToRenderElements,
  summarizeNode,
  validateDraft,
} from '../src/renderer/src/components/mergeForward/model';

const alice = { uid: 'u_alice', uin: '10001', name: '甲' };
const bob = { uid: 'u_bob', uin: '10002', name: '乙' };

describe('合并转发空格与纯引用放宽', () => {
  it('空格/换行视为有效文本，空串仍视为空', () => {
    for (const text of [' ', '   ', '\n', '\t']) {
      const seg = { t: 'text' as const, id: `t-${text.length}`, text };
      expect(segHasContent(seg)).toBe(true);
      expect(segsToRenderElements([seg])).toEqual([{ type: 'text', data: { textContent: text } }]);
      expect(summarizeNode(createNode(alice, [seg], 1700000000))).toBe(text);
    }
    expect(segHasContent(blankSeg('text'))).toBe(false);
  });

  it('纯引用块在未填序号时也能通过校验、预览并保留纯空格引用正文', () => {
    const reply = {
      ...blankSeg('reply'),
      t: 'reply' as const,
      senderName: '甲',
      summary: '   ',
    };
    const draft = {
      ...createEmptyDraft(),
      id: 'pure-reply-draft',
      nodes: [
        createNode(alice, [{ t: 'text', id: 'm1', text: '   ' }], 1700000100),
        createNode(bob, [reply], 1700000110),
      ],
    };
    expect(segHasContent(reply)).toBe(true);
    expect(validateDraft(draft)).toBeNull();
    expect(segsToRenderElements([reply])).toMatchObject([
      {
        type: 'reply',
        data: {
          origMsgSeq: 0,
          origSenderDisplayName: '甲',
          origElements: [{ type: 'text', data: { textContent: '   ' } }],
        },
      },
    ]);

    const groupNodes = draftToSendNodes(draft, 'group');
    expect(groupNodes).toHaveLength(2);
    expect(groupNodes[1]!.elements).toEqual([
      {
        kind: 'reply',
        origMsgSeq: groupNodes[0]!.msgSeq,
        origMsgTime: 1700000100,
        origElements: [{ kind: 'text', textContent: '   ' }],
      },
    ]);

    const c2cNodes = draftToSendNodes(draft, 'c2c');
    expect(c2cNodes[1]!.elements).toEqual([
      {
        kind: 'reply',
        origMsgSeq: c2cNodes[0]!.clientSeq,
        origMsgTime: 1700000100,
        origElements: [{ kind: 'text', textContent: '   ' }],
      },
    ]);
  });
});

describe('合并转发拟真 seq 生成器', () => {
  it('确定性、单调递增、量级贴合群聊/私聊分布且群聊不填 clientSeq', () => {
    const draft = {
      ...createEmptyDraft(),
      id: 'seq-demo',
      nodes: Array.from({ length: 12 }, (_, i) =>
        createNode(
          i % 2 === 0 ? alice : bob,
          [{ t: 'text', id: `s-${i}`, text: `第${i}条` }],
          1700000000 + i * 10,
        ),
      ),
    };

    const g1 = draftToSendNodes(draft, 'group');
    const g2 = draftToSendNodes(draft, 'group');
    expect(g1).toEqual(g2);
    expect(g1[0]!.msgSeq).toBeGreaterThanOrEqual(3_000);
    expect(g1[0]!.msgSeq).toBeLessThanOrEqual(600_000);
    for (let i = 0; i < g1.length; i += 1) {
      expect(g1[i]).not.toHaveProperty('clientSeq');
      if (i > 0) expect(g1[i]!.msgSeq!).toBeGreaterThan(g1[i - 1]!.msgSeq!);
    }
    // 短间隔（10s）绝大部分为 +1，不会每条都是断点
    const groupSteps = g1.slice(1).map((n, i) => n.msgSeq! - g1[i]!.msgSeq!);
    expect(groupSteps.filter((step) => step === 1).length).toBeGreaterThanOrEqual(9);

    const c1 = draftToSendNodes(draft, 'c2c');
    expect(c1[0]!.msgSeq).toBeGreaterThanOrEqual(100);
    expect(c1[0]!.msgSeq).toBeLessThanOrEqual(5_000);
    for (let i = 0; i < c1.length; i += 1) {
      expect(c1[i]!.clientSeq).toBeGreaterThanOrEqual(1);
      expect(c1[i]!.clientSeq).toBeLessThanOrEqual(65_535);
      if (i > 0) expect(c1[i]!.msgSeq!).toBeGreaterThan(c1[i - 1]!.msgSeq!);
    }
  });

  it('保留真实锚点 seq 并在锚点前后及区间内保序插值', () => {
    const items = [
      { time: 1000, senderKey: 'a' },
      { time: 1005, msgSeq: 500, senderKey: 'b' },
      { time: 1010, senderKey: 'a' },
      { time: 1015, senderKey: 'b' },
      { time: 1020, msgSeq: 503, senderKey: 'a' },
      { time: 1025, senderKey: 'b' },
    ];
    const out = assignNodeSequences(items, 'group', 'anchor-seed');
    expect(out[1]!.msgSeq).toBe(500);
    expect(out[4]!.msgSeq).toBe(503);
    expect(out[0]!.msgSeq).toBeLessThan(500);
    expect(out[2]!.msgSeq).toBe(501);
    expect(out[3]!.msgSeq).toBe(502);
    expect(out[5]!.msgSeq).toBeGreaterThan(503);
  });

  it('私聊引用未填序号且包外未命中时落在合法 16 位范围内，群聊严格早于当前节点', () => {
    const rng = createSeededRng('reply-fallback');
    const groupRes = resolveAutoReply(
      0,
      { summary: '包外消息' },
      [{ time: 1700001000, senderUin: '10001', plainText: '其他' }],
      [{ msgSeq: 12000 }],
      'group',
      rng,
    );
    expect(groupRes.origMsgSeq).toBeGreaterThanOrEqual(1);
    expect(groupRes.origMsgSeq).toBeLessThan(12000);
    expect(groupRes.origMsgTime).toBeLessThan(1700001000);

    const c2cRes = resolveAutoReply(
      0,
      { summary: '包外消息' },
      [{ time: 1700001000, senderUin: '10001', plainText: '其他' }],
      [{ msgSeq: 500, clientSeq: 3 }],
      'c2c',
      rng,
    );
    expect(c2cRes.origMsgSeq).toBeGreaterThanOrEqual(1);
    expect(c2cRes.origMsgSeq).toBeLessThanOrEqual(65_535);
    expect(c2cRes.origMsgSeq).not.toBe(3);

    // 显式大于 65_535 的 clientSeq（如 WeQ 自身游标）不应被模 65535 错误回绕。
    const largeRes = resolveAutoReply(
      0,
      { summary: '包外消息' },
      [{ time: 1700001000, senderUin: '10001', plainText: '其他' }],
      [{ msgSeq: 500, clientSeq: 123_456 }],
      'c2c',
      rng,
    );
    expect(largeRes.origMsgSeq).toBeGreaterThanOrEqual(123_446);
    expect(largeRes.origMsgSeq).toBeLessThan(123_456);
  });

  it('混排节点按完整摘要匹配引用，且 uin 为 0 的不同发送者不共享 clientSeq 序列', () => {
    const draft = {
      ...createEmptyDraft(),
      id: 'mixed-and-anon',
      nodes: [
        createNode(
          { uid: 'u_a', uin: '0', name: '匿名甲' },
          [
            { t: 'image', id: 'img-1', path: '/tmp/example.png' },
            { t: 'text', id: 'txt-1', text: '好的' },
          ],
          1700003000,
        ),
        createNode(
          { uid: 'u_b', uin: '0', name: '匿名乙' },
          [{ ...blankSeg('reply'), t: 'reply', summary: '好的' }],
          1700003010,
        ),
        createNode(
          { uid: 'u_b', uin: '0', name: '匿名乙' },
          [{ ...blankSeg('reply'), t: 'reply', summary: '[图片]好的' }],
          1700003020,
        ),
      ],
    };
    const [n1, n2, n3] = draftToSendNodes(draft, 'c2c');
    // 「好的」不得误命中「[图片]好的」；「[图片]好的」应准确命中 n1。
    expect(n2!.elements[0]).toMatchObject({ kind: 'reply' });
    expect((n2!.elements[0] as { origMsgSeq: number }).origMsgSeq).not.toBe(n1!.clientSeq);
    expect(n3!.elements[0]).toMatchObject({
      kind: 'reply',
      origMsgSeq: n1!.clientSeq,
      origMsgTime: 1700003000,
    });
    // u_a 与 u_b 的 clientSeq 不应被误并成同一条 +1 游标。
    expect(Math.abs(n2!.clientSeq! - n1!.clientSeq!)).toBeGreaterThan(10);
  });

  it('端到端编码为 PushMsgBody 后携带合法 sequence、ntMsgSeq 与 reply origMsgSeq', async () => {
    const draft = {
      ...createEmptyDraft(),
      id: 'wire-check',
      nodes: [
        createNode(alice, [{ t: 'text', id: 'm1', text: ' ' }], 1700002000),
        createNode(bob, [{ ...blankSeg('reply'), t: 'reply', summary: ' ' }], 1700002010),
      ],
    };
    const [n1, n2] = draftToSendNodes(draft, 'c2c');
    const ctx = {
      nt: {
        sendPacket: async () => new Uint8Array(),
        sendOidbPacket: async () => new Uint8Array(),
      },
      pid: 1,
      selfUin: 10001,
      selfUid: 'u_alice',
      scene: 'c2c' as const,
    };
    const d1 = decodeMessage(encode(PUSH_MSG_BODY, await buildForwardNodeBody(n1!, ctx)));
    const d2 = decodeMessage(encode(PUSH_MSG_BODY, await buildForwardNodeBody(n2!, ctx)));
    expect(d1.elements).toEqual([{ kind: 'text', textContent: ' ' }]);
    expect(d2.elements[0]).toMatchObject({
      kind: 'reply',
      origMsgSeq: d1.head.clientSequence,
      origMsgTime: 1700002000,
      origElements: [{ kind: 'text', textContent: ' ' }],
    });
    expect(d2.head.sequence).toBeGreaterThan(d1.head.sequence);
  });

  it('样本量级与步长函数边界安全', () => {
    const rng = createSeededRng('bounds');
    for (let i = 0; i < 200; i += 1) {
      const gs = sampleBaseSeq('group', rng);
      const cs = sampleBaseSeq('c2c', rng);
      expect(gs).toBeGreaterThanOrEqual(3_000);
      expect(gs).toBeLessThanOrEqual(600_000);
      expect(cs).toBeGreaterThanOrEqual(100);
      expect(cs).toBeLessThanOrEqual(5_000);
      expect(sampleMsgSeqStep(2, 'group', rng)).toBe(1);
      expect(sampleMsgSeqStep(2, 'c2c', rng)).toBe(1);
      expect(sampleMsgSeqStep(100_000, 'group', rng)).toBeGreaterThanOrEqual(1);
    }
  });
});
