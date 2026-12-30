import { describe, expect, it } from 'vitest';
import {
  anonymizeForwardDraft,
  buildForwardNameReplacer,
} from '../src/renderer/src/components/mergeForward/anonymize';
import { draftToSendNodes, type MfDraft } from '../src/renderer/src/components/mergeForward/model';

function sampleDraft(): MfDraft {
  return {
    id: 'draft-anon-1',
    title: '张三和张三丰的聊天记录',
    createdAt: 1798600000,
    updatedAt: 1798600000,
    nodes: [
      {
        id: 'n1',
        sender: { uid: 'u_alice', uin: '100010001', name: '张三' },
        time: 1798600100,
        msgSeq: 45678,
        clientSeq: 123,
        decoration: { bubbleId: 3001, fontId: 4002, widgetId: 5003 },
        segs: [
          { t: 'text', id: 's1', text: '订单 123456789 找张三丰和张三确认，端口 80800' },
          { t: 'at', id: 's2', uid: 'u_bob', uin: '100020002', name: '张三丰' },
          { t: 'at', id: 's3', uid: 'all', uin: '0', name: '全体成员', all: true },
        ],
      },
      {
        id: 'n2',
        sender: { uid: 'u_bob', uin: '100020002', name: '张三丰' },
        time: 1798600160,
        msgSeq: 45679,
        clientSeq: 201,
        segs: [
          {
            t: 'reply',
            id: 'r1',
            origMsgSeq: 45600,
            origMsgIndex: 88,
            origSenderUin: 100010001,
            origMsgTime: 1798599000,
            senderName: '张三',
            summary: '张三 earlier msg',
          },
          { t: 'text', id: 's4', text: '收到' },
          { t: 'card', id: 'c1', resId: 'external-res-id' },
          { t: 'ark', id: 'a1', arkData: '{"app":"com.test"}' },
          { t: 'image', id: 'i1', path: '/tmp/a.png' },
          { t: 'opaque', id: 'o1', element: { type: 'wallet' }, sendText: '张三发的红包' },
        ],
      },
      {
        id: 'n3',
        sender: { uid: 'u_alice', uin: '100010001', name: '张三' },
        time: 1798600220,
        msgSeq: 45680,
        segs: [
          {
            t: 'node',
            id: 'nested-1',
            userUin: '100020002',
            nickname: '张三丰',
            time: 1798600050,
            msgSeq: 9999,
            clientSeq: 77,
            decoration: { bubbleId: 10, fontId: 20, widgetId: 30 },
            segs: [{ t: 'markdown', id: 'md1', content: '联系张三丰', summary: '张三丰摘要' }],
          },
        ],
      },
    ],
  };
}

describe('anonymizeForwardDraft (Q3)', () => {
  it('代号脱敏模式清掉全部真实身份、原序号、装扮、引用时间与个人 @，并输出残留项告警', () => {
    const original = sampleDraft();
    const snapshot = structuredClone(original);

    const res = anonymizeForwardDraft(original, {
      mode: 'alias',
      replaceTextNames: true,
      shiftTimestamps: true,
      anchorTime: 1798700000,
    });

    // 原草稿不可变，便于一键还原
    expect(original).toEqual(snapshot);

    expect(res.participantCount).toBe(2);
    expect(res.draft.title).toBe('群聊的聊天记录');

    const [n1, n2, n3] = res.draft.nodes;
    // 1. 发送者清零 + 代号分配
    expect(n1!.sender).toEqual({ uid: '', uin: '', name: '参与者 A' });
    expect(n2!.sender).toEqual({ uid: '', uin: '', name: '参与者 B' });
    expect(n3!.sender).toEqual({ uid: '', uin: '', name: '参与者 A' });

    // 2. 原序号与装扮全部清空
    expect(n1!.msgSeq).toBeUndefined();
    expect(n1!.clientSeq).toBeUndefined();
    expect(n1!.decoration).toBeUndefined();

    // 3. 时间平移保持相对间隔且锚定到 anchorTime
    expect(n3!.time).toBe(1798700000);
    expect(n2!.time).toBe(1798700000 - 60);
    expect(n1!.time).toBe(1798700000 - 120);

    // 4. 最长前缀优先称呼替换：先替换「张三丰」再「张三」，不误伤 5-12 位数字与 @参与者 B
    expect(n1!.segs[0]).toMatchObject({
      t: 'text',
      text: '订单 123456789 找参与者 B和参与者 A确认，端口 80800',
    });
    // 个人 @ 降级为纯文本（剥离 uid/uin），@全体成员 保留
    expect(n1!.segs[1]).toEqual({ t: 'text', id: 's2', text: '@参与者 B ' });
    expect(n1!.segs[2]).toMatchObject({ t: 'at', all: true });

    // 5. 引用剥离 origSenderUin / origMsgSeq / origMsgIndex / origMsgTime
    expect(n2!.segs[0]).toEqual({
      t: 'reply',
      id: 'r1',
      origMsgSeq: 0,
      senderName: '参与者 A',
      summary: '参与者 A earlier msg',
    });
    expect(n2!.segs[5]).toMatchObject({ t: 'opaque', sendText: '参与者 A发的红包' });

    // 6. 嵌套 MfNodeSeg 同步脱敏（清 userUin、seq、decoration、平移时间、替换 markdown）
    const nested = n3!.segs[0];
    expect(nested?.t).toBe('node');
    if (nested?.t === 'node') {
      expect(nested.userUin).toBe('');
      expect(nested.nickname).toBe('参与者 B');
      expect(nested.msgSeq).toBeUndefined();
      expect(nested.clientSeq).toBeUndefined();
      expect(nested.decoration).toBeUndefined();
      expect(nested.time).toBe(1798700000 - 170);
      expect(nested.segs[0]).toMatchObject({
        t: 'markdown',
        content: '联系参与者 B',
        summary: '参与者 B摘要',
      });
    }

    // 7. 残留风险告警齐全
    expect(res.warnings.map((w) => w.kind)).toEqual([
      'external-card',
      'ark-xml',
      'media-file',
      'opaque',
    ]);

    // 8. 接入 draftToSendNodes 后省略 userUin，并由 seqGenerator 合成全新单调序号
    const sendNodes = draftToSendNodes(res.draft, 'group');
    expect(sendNodes[0]!.userUin).toBeUndefined();
    expect(sendNodes[0]!.nickname).toBe('参与者 A');
    expect(sendNodes[0]!.msgSeq).not.toBe(45678);
    expect(sendNodes[0]!.dress).toBeUndefined();
  });

  it('彻底匿名模式清空全部昵称，并把个人 @ 降级为 @QQ用户', () => {
    const res = anonymizeForwardDraft(sampleDraft(), { mode: 'anonymous' });
    expect(res.draft.nodes[0]!.sender).toEqual({ uid: '', uin: '', name: '' });
    expect(res.draft.nodes[0]!.segs[1]).toEqual({ t: 'text', id: 's2', text: '@QQ用户 ' });
    expect(res.draft.nodes[1]!.segs[0]).toEqual({
      t: 'reply',
      id: 'r1',
      origMsgSeq: 0,
      summary: '张三 earlier msg',
    });
    const sendNodes = draftToSendNodes(res.draft, 'group');
    expect(sendNodes[0]!.userUin).toBeUndefined();
    expect(sendNodes[0]!.nickname).toBeUndefined();
  });

  it('已彻底脱敏的占位「QQ用户」节点不伪造连续参与者代号', () => {
    const draft: MfDraft = {
      id: 'd2',
      title: '聊天记录',
      createdAt: 1,
      updatedAt: 1,
      nodes: [
        {
          id: 'a',
          sender: { uid: 'u_B-xbHgFtPzMTjvfvZNVuqw', uin: '1094950020', name: 'QQ用户' },
          time: 100,
          segs: [{ t: 'text', id: 't1', text: '甲' }],
        },
        {
          id: 'b',
          sender: { uid: '', uin: '', name: '' },
          time: 101,
          segs: [{ t: 'text', id: 't2', text: '乙' }],
        },
      ],
    };
    const res = anonymizeForwardDraft(draft, { mode: 'alias' });
    expect(res.participantCount).toBe(0);
    expect(res.draft.nodes.map((n) => n.sender.name)).toEqual(['QQ用户', 'QQ用户']);
  });

  it('专用称呼替换器按最长前缀单次匹配且跳过单字称呼、单 Emoji 与英文子串误伤', () => {
    const replace = buildForwardNameReplacer([
      { source: '甲', alias: '参与者 X' },
      { source: '😀', alias: '参与者 Y' },
      { source: 'ai', alias: '参与者 Z' },
      { source: '小明', alias: '参与者 A' },
      { source: '小明同学', alias: '参与者 B' },
    ]);
    expect(replace('小明同学和小明说甲😀 mail ai https://mail.example/ai_1 123456')).toBe(
      '参与者 B和参与者 A说甲😀 mail 参与者 Z https://mail.example/ai_1 123456',
    );
  });

  it('同名不同 UIN 不会合并成同一参与者代号，且 markdown 闪传卡片触发残留告警', () => {
    const draft: MfDraft = {
      id: 'd-same-name',
      title: '测试',
      createdAt: 1,
      updatedAt: 1,
      nodes: [
        {
          id: 'n1',
          sender: { uid: 'u_first', uin: '100010001', name: '小明' },
          time: 100,
          segs: [
            {
              t: 'markdown',
              id: 'md-ft',
              content: '收到一份闪传',
              flashTransferInfo: {
                fileSetId: 'fs-1',
                name: 'secret.zip',
                fileCount: 1,
                totalSize: 1024,
              },
            },
          ],
        },
        {
          id: 'n2',
          sender: { uid: 'u_second', uin: '100020002', name: '小明' },
          time: 101,
          segs: [{ t: 'text', id: 't2', text: '我也是小明' }],
        },
      ],
    };
    const res = anonymizeForwardDraft(draft, { mode: 'alias', replaceTextNames: true });
    expect(res.participantCount).toBe(2);
    expect(res.draft.nodes[0]!.sender.name).toBe('参与者 A');
    expect(res.draft.nodes[1]!.sender.name).toBe('参与者 B');
    expect(res.warnings.map((w) => w.kind)).toContain('flash-transfer');
  });
});
