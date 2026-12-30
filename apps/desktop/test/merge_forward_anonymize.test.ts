import { describe, expect, it, vi } from 'vitest';
import {
  anonymizeForwardDraft,
  anonymizeModeLabel,
  buildForwardNameReplacer,
} from '../src/renderer/src/components/mergeForward/anonymize';
import { compositionText } from '../src/renderer/src/components/mergeForward/workspaceModel';
import {
  countExternalCards,
  expandExternalCardsInDraft,
} from '../src/renderer/src/components/mergeForward/expandExternalCards';
import {
  draftToSendNodes,
  validateDraft,
  type MfDraft,
} from '../src/renderer/src/components/mergeForward/model';
import type { ForwardRecordWire } from '../src/renderer/src/state/forwardWindow';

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
    expect(res.draft.title).toBe('聊天记录');
    expect(res.textNameMatchCount).toBe(6);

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

    // 7. 残留风险告警齐全且仅嵌套外链卡片为高风险等级
    expect(res.warnings.map((w) => [w.kind, w.severity])).toEqual([
      ['external-card', 'high'],
      ['ark-xml', 'info'],
      ['media-file', 'info'],
      ['opaque', 'info'],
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
    expect(res.textNameMatchCount).toBe(6);
    expect(anonymizeModeLabel('alias')).toBe('代号脱敏');
    expect(anonymizeModeLabel('anonymous')).toBe('彻底匿名');
    // 彻底匿名模式导出文本兜底「QQ用户」，不再输出开头空行
    const plain = compositionText(res.draft);
    expect(plain.startsWith('QQ用户\n')).toBe(true);
    expect(plain).not.toContain('\n\n\n');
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

describe('expandExternalCardsInDraft (Q3 P2)', () => {
  it('递归展开多层嵌套外链卡片（含内嵌 subMsgs 空 resId）并与外层统一代号脱敏重传', async () => {
    const original: MfDraft = {
      id: 'draft-p2-1',
      title: '张三的聊天记录',
      createdAt: 1798600000,
      updatedAt: 1798600000,
      nodes: [
        {
          id: 'n-top-1',
          sender: { uid: 'u_alice', uin: '100010001', name: '张三' },
          time: 1798600100,
          segs: [{ t: 'text', id: 's-top-1', text: '看下面两段记录' }],
        },
        {
          id: 'n-card-1',
          sourceMsgId: '777777',
          sender: { uid: 'u_bob', uin: '100020002', name: '李四' },
          time: 1798600120,
          segs: [{ t: 'card', id: 'c-top', resId: 'res-level-1', source: '群聊的聊天记录' }],
        },
      ],
    };
    const snapshot = structuredClone(original);

    const loadRecords = vi.fn(async ({ resId, sourceMsgId }) => {
      if (resId === 'res-level-1') {
        expect(sourceMsgId).toBe('777777');
        return [
          {
            msgId: '101',
            senderUin: '100010001',
            sendNick: '张三',
            sendTime: '1798600010',
            elements: [
              { type: 'text', data: { textContent: '我是外层同一个张三，联系王五' } },
              {
                type: 'at',
                data: { atTargetUid: 'u_wang', atTargetUin: 100030003, textContent: '@王五' },
              },
            ],
          },
          // 带引用快照的普通图文消息（msgType=2）：subMsgs 绝不能被当成嵌套转发展开
          {
            msgId: '102',
            msgType: 2,
            senderUin: '100030003',
            sendNick: '王五',
            sendTime: '1798600020',
            elements: [
              {
                type: 'reply',
                data: {
                  origMsgSeq: 50,
                  origSenderUin: 100010001,
                  origMsgTime: 1798599900,
                  origText: '张三原话',
                },
              },
              { type: 'text', data: { textContent: '引用回复一条' } },
            ],
            subMsgs: [
              {
                msgId: '101',
                senderUin: '100010001',
                sendNick: '张三',
                sendTime: '1798600010',
                elements: [{ type: 'text', data: { textContent: '引用快照正文' } }],
              },
            ],
          },
          // 内嵌空 resId 嵌套卡片（依赖 subMsgs 直接展开，不再发网络请求）
          {
            msgId: '103',
            msgType: 8,
            senderUin: '1094950020',
            senderUid: 'u_B-xbHgFtPzMTjvfvZNVuqw',
            senderSanitization: 'identity',
            sendNick: '神秘群友',
            sendTime: '1798600030',
            elements: [{ type: 'multiMsg', data: { resId: '', xmlContent: '' } }],
            subMsgs: [
              {
                msgId: '201',
                senderUin: '100020002',
                sendNick: '李四',
                sendTime: '1798600001',
                elements: [
                  { type: 'text', data: { textContent: '深层内嵌消息' } },
                  { type: 'ark', data: { arkData: '{"app":"com.example.card"}' } },
                ],
              },
            ],
          },
          // 再套一层按 resId 拉取的远端卡片
          {
            msgId: '104',
            senderUin: '100030003',
            sendNick: '王五',
            sendTime: '1798600040',
            elements: [{ type: 'multiMsg', data: { resId: 'res-level-2', xmlContent: '' } }],
          },
        ] as ForwardRecordWire[];
      }
      if (resId === 'res-level-2') {
        expect(sourceMsgId).toBeUndefined();
        return [
          {
            msgId: '301',
            senderUin: '100010001',
            sendNick: '张三',
            sendTime: '1798599990',
            elements: [{ type: 'text', data: { textContent: '第二层远端卡正文' } }],
          },
        ] as ForwardRecordWire[];
      }
      return [];
    });

    const expanded = await expandExternalCardsInDraft(original, { loadRecords });
    expect(original).toEqual(snapshot);
    expect(expanded.expandedCount).toBe(3);
    expect(expanded.remainingCount).toBe(0);
    expect(expanded.failures).toEqual([]);
    expect(countExternalCards(expanded.draft)).toBe(0);
    expect(validateDraft(expanded.draft)).toBeNull();

    const anonymized = anonymizeForwardDraft(expanded.draft, {
      mode: 'alias',
      replaceTextNames: true,
      shiftTimestamps: true,
      anchorTime: 1798700000,
    });

    // 外链卡片警告已消除，而深层内嵌卡片里的 Ark 自动浮现到警告中
    expect(anonymized.warnings.map((w) => w.kind)).not.toContain('external-card');
    expect(anonymized.warnings.map((w) => w.kind)).toContain('ark-xml');

    // 发送时全部编译为 innerForward（不再透传旧 resId），且所有层级用户身份清零并共享代号
    const sendNodes = draftToSendNodes(anonymized.draft, 'group');
    expect(sendNodes).toHaveLength(2);
    expect(sendNodes[0]!.nickname).toBe('参与者 A');
    expect(sendNodes[1]!.nickname).toBe('参与者 B');
    const level1 = sendNodes[1]!.innerForward!;
    expect(level1).toHaveLength(4);
    expect(level1[0]!.userUin).toBeUndefined();
    expect(level1[0]!.nickname).toBe('参与者 A'); // 与顶层张三共享同一代号
    expect(level1[1]!.nickname).toBe('参与者 C'); // 王五
    expect(level1[1]!.innerForward).toBeUndefined(); // 引用快照未被误展成嵌套转发
    expect(level1[2]!.nickname).toBe('参与者 D'); // 脱敏发言人按真名归并
    expect(level1[2]!.innerForward![0]!.nickname).toBe('参与者 B'); // 深层李四与外层李四共享代号
    expect(level1[3]!.innerForward![0]!.nickname).toBe('参与者 A'); // 第二层远端张三共享代号
    // 确认产物里完全不含旧 resId
    expect(JSON.stringify(sendNodes)).not.toContain('res-level-1');
    expect(JSON.stringify(sendNodes)).not.toContain('res-level-2');
  });

  it('混排节点（文本 + 外链卡片）展开时自动拆分为合法相邻节点', async () => {
    const draft: MfDraft = {
      id: 'draft-mixed',
      title: '测试',
      createdAt: 1,
      updatedAt: 1,
      nodes: [
        {
          id: 'n1',
          sender: { uid: 'u1', uin: '10001', name: '甲' },
          time: 1000,
          segs: [
            { t: 'text', id: 't1', text: '附上一份聊天记录' },
            { t: 'card', id: 'c1', resId: 'res-mixed' },
          ],
        },
      ],
    };
    const expanded = await expandExternalCardsInDraft(draft, {
      loadRecords: async () => [
        {
          msgId: '1',
          senderUin: '10002',
          sendNick: '乙',
          sendTime: '999',
          elements: [{ type: 'text', data: { textContent: '卡片内正文' } }],
        },
      ],
    });
    expect(expanded.expandedCount).toBe(1);
    expect(expanded.remainingCount).toBe(0);
    expect(expanded.draft.nodes).toHaveLength(2);
    expect(expanded.draft.nodes[0]!.segs[0]).toMatchObject({ t: 'text', text: '附上一份聊天记录' });
    expect(expanded.draft.nodes[1]!.segs[0]).toMatchObject({ t: 'node', nickname: '乙' });
    expect(validateDraft(expanded.draft)).toBeNull();
  });

  it('遇到循环引用、超最大嵌套层数与拉取失败时保留原卡片并继续触发脱敏告警', async () => {
    const draft: MfDraft = {
      id: 'draft-guard',
      title: '测试',
      createdAt: 1,
      updatedAt: 1,
      nodes: [
        {
          id: 'n-cycle',
          sender: { uid: 'u1', uin: '10001', name: '甲' },
          time: 1000,
          segs: [{ t: 'card', id: 'c-cycle', resId: 'res-cycle' }],
        },
        {
          id: 'n-fail',
          sender: { uid: 'u1', uin: '10001', name: '甲' },
          time: 1001,
          segs: [{ t: 'card', id: 'c-fail', resId: 'res-fail' }],
        },
      ],
    };
    const expanded = await expandExternalCardsInDraft(draft, {
      maxDepth: 2,
      loadRecords: async ({ resId }) => {
        if (resId === 'res-cycle') {
          return [
            {
              msgId: '1',
              senderUin: '10002',
              sendNick: '乙',
              sendTime: '900',
              elements: [{ type: 'multiMsg', data: { resId: 'res-cycle', xmlContent: '' } }],
            },
          ];
        }
        throw new Error('QQ 未在线');
      },
    });
    expect(expanded.expandedCount).toBe(1);
    expect(expanded.remainingCount).toBe(2);
    expect(expanded.failures.map((f) => f.resId)).toEqual(['res-cycle', 'res-fail']);
    expect(expanded.failures[0]!.reason).toContain('嵌套层数');
    expect(expanded.failures[1]!.reason).toContain('QQ 未在线');

    const anonymized = anonymizeForwardDraft(expanded.draft, { mode: 'alias' });
    const cardWarning = anonymized.warnings.find((w) => w.kind === 'external-card');
    expect(cardWarning?.count).toBe(2);

    // maxDepth 充足时命中显式循环引用检测
    const cycleExpanded = await expandExternalCardsInDraft(
      {
        id: 'draft-cycle-only',
        title: '测试',
        createdAt: 1,
        updatedAt: 1,
        nodes: [
          {
            id: 'n-c',
            sender: { uid: 'u1', uin: '10001', name: '甲' },
            time: 1000,
            segs: [{ t: 'card', id: 'c-c', resId: 'res-loop' }],
          },
        ],
      },
      {
        maxDepth: 8,
        loadRecords: async () => [
          {
            msgId: '1',
            senderUin: '10002',
            sendNick: '乙',
            sendTime: '900',
            elements: [{ type: 'multiMsg', data: { resId: 'res-loop', xmlContent: '' } }],
          },
        ],
      },
    );
    expect(cycleExpanded.expandedCount).toBe(1);
    expect(cycleExpanded.remainingCount).toBe(1);
    expect(cycleExpanded.failures[0]?.reason).toContain('循环引用');

    // 空 resId 的内嵌 subMsgs 超深时即便 remainingCount === 0 也必须记录 failures
    const emptyResIdDeep = await expandExternalCardsInDraft(
      {
        id: 'draft-empty-resid-deep',
        title: '测试',
        createdAt: 1,
        updatedAt: 1,
        nodes: [
          {
            id: 'n-deep',
            sender: { uid: 'u1', uin: '10001', name: '甲' },
            time: 1000,
            segs: [{ t: 'card', id: 'c-deep', resId: 'res-outer' }],
          },
        ],
      },
      {
        maxDepth: 2,
        loadRecords: async () => [
          {
            msgId: '1',
            msgType: 8,
            senderUin: '10002',
            sendNick: '乙',
            sendTime: '900',
            elements: [{ type: 'multiMsg', data: { resId: '', xmlContent: '' } }],
            subMsgs: [
              {
                msgId: '2',
                senderUin: '10003',
                sendNick: '丙',
                sendTime: '899',
                elements: [{ type: 'text', data: { textContent: '超深内层' } }],
              },
            ],
          },
        ],
      },
    );
    expect(emptyResIdDeep.expandedCount).toBe(1);
    expect(emptyResIdDeep.remainingCount).toBe(0);
    expect(emptyResIdDeep.failures).toHaveLength(1);
    expect(emptyResIdDeep.failures[0]?.reason).toContain('嵌套层数');
  });
});
