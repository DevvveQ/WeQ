import { describe, expect, it } from 'vitest';
import { TipGroupElementType } from '@weq/codec';
import { validatePreferencePatch, preferenceDefaults } from '@weq/service/client-preferences';
import { withMessageDeviceSources } from '../src/main/ipc/message_device_sources';
import {
  buildGrayTipFoldProjection,
  buildLongImageItems,
  clampCollapseGrayTipsThreshold,
  expandFoldSelectionIds,
  resolveFoldSelectionState,
} from '../src/renderer/src/im-template/template/grayTipFold';
import {
  GROUP_CLASSROOM_ENDED,
  GROUP_VIDEO_ENDED,
  GROUP_VOICE_ENDED,
} from '../src/renderer/src/components/GroupCallEndedMessage.shared';
import type {
  GroupConversation,
  Message,
  User,
} from '../src/renderer/src/im-template/template/types';

const selfUser: User = {
  id: 'self:10001',
  uid: 'u_self',
  identityLabel: 'QQ',
  identityValue: '10001',
  username: '10001',
  displayName: '我',
};

const groupConv: GroupConversation = {
  id: '88888',
  type: 'group',
  group: { id: '88888', identityLabel: '群号', identityValue: '88888', name: '测试群' },
  members: [
    {
      id: 'u_alice',
      uid: 'u_alice',
      uin: '20002',
      identityLabel: 'QQ',
      identityValue: '20002',
      username: '20002',
      displayName: '小明',
    },
    {
      id: 'u_bob',
      uid: 'u_bob',
      uin: '30003',
      identityLabel: 'QQ',
      identityValue: '30003',
      username: '30003',
      displayName: '小红',
    },
  ],
  unreadCount: 0,
};

let seqCounter = 1;
function baseMsg(id: string, overrides: Partial<Message> = {}): Message {
  const sec = 1797921000 + seqCounter++;
  return {
    id,
    msgId: id,
    msgSeq: String(seqCounter),
    conversationId: '88888',
    senderId: 'u_alice',
    senderUid: 'u_alice',
    body: '',
    createdAt: new Date(sec * 1000).toISOString(),
    ...overrides,
  };
}

const syncSlot = (id: string) => baseMsg(id, { emptyKind: 'syncPlaceholder' });
const textMsg = (id: string, body = 'hello') =>
  baseMsg(id, { body, qqElements: [{ type: 'text', data: { textContent: body } }] });
const groupTip = (id: string, data: Record<string, unknown>) =>
  baseMsg(id, { qqElements: [{ type: 'grayTipGroup', data }] });
const pokeTip = (id: string, xml: string, extra: Record<string, unknown> = {}) =>
  baseMsg(id, {
    qqElements: [{ type: 'grayTipPoke', data: { grayTipXmlContent: xml, ...extra } }],
  });
const revokeTip = (id: string, data: Record<string, unknown>) =>
  baseMsg(id, { qqElements: [{ type: 'grayTipRevoke', data }] });
const callEnded = (id: string, subType: number) =>
  baseMsg(id, { qqElements: [{ type: 'call', data: { subType } }] });
const reactionEv = (
  id: string,
  overrides: Partial<{
    added: boolean;
    targetIsSelf: boolean;
    operatorUid: string;
    targetSenderUid: string;
    targetSenderUin: string;
    targetSeq: number;
  }> = {},
) =>
  baseMsg(id, {
    qqElements: [
      {
        type: 'reactionEvent',
        data: {
          id: Number(id.replace(/\D/g, '') || 1),
          groupCode: '88888',
          targetSeq: overrides.targetSeq ?? 100,
          emojiCode: '128077',
          operatorUid: overrides.operatorUid ?? 'u_alice',
          added: overrides.added ?? true,
          eventTime: 1797921100,
          targetSenderUid: overrides.targetSenderUid ?? 'u_bob',
          targetSenderUin: overrides.targetSenderUin ?? '30003',
          targetIsSelf: overrides.targetIsSelf ?? false,
        },
      },
    ],
  });

const antiRecallIntercept = (id: string) =>
  baseMsg(id, {
    qqElements: [
      {
        type: 'grayTipPoke',
        data: {
          tipType: 14,
          tipJson: JSON.stringify({
            align: 'center',
            items: [{ type: 'nor', txt: '对方尝试撤回以上消息，已拦截。' }],
          }),
        },
      },
    ],
  });

describe('连续灰条折叠偏好与设备来源保护', () => {
  it('默认关闭且默认阈值为 5，校验范围 2–50', () => {
    expect(preferenceDefaults.collapseConsecutiveGrayTips).toBe(false);
    expect(preferenceDefaults.collapseGrayTipsThreshold).toBe(5);
    expect(() => validatePreferencePatch({ collapseConsecutiveGrayTips: true })).not.toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 2 })).not.toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 50 })).not.toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 1 })).toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 51 })).toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 4.5 })).toThrow();
    expect(clampCollapseGrayTipsThreshold(1)).toBe(2);
    expect(clampCollapseGrayTipsThreshold(99)).toBe(50);
    expect(clampCollapseGrayTipsThreshold('bad')).toBe(5);
  });

  it('实时设备来源富化跳过 syncPlaceholder，防止共享 seq 串号贴标', () => {
    const store = {
      lookupBatch: () =>
        new Map([
          [
            '10',
            {
              kind: 'android' as const,
              platformLabel: 'Android',
              matchKind: 'verified' as const,
            },
          ],
        ]),
    };
    const rows = [
      { msgSeq: '10', emptyKind: 'syncPlaceholder' },
      { msgSeq: '10', emptyKind: 'deleted' },
      {
        msgSeq: '10',
        emptyKind: 'placeholder',
        senderUid: '',
        senderUin: '0',
        sendTime: '0',
      },
      {
        msgSeq: '10',
        emptyKind: 'placeholder',
        senderUid: '',
        senderUin: '0',
        sendTime: '-1',
      },
      {
        msgSeq: '10',
        emptyKind: 'placeholder',
        senderUid: '88888',
        senderUin: '0',
        sendTime: 'bad',
      },
      {
        msgSeq: '10',
        emptyKind: 'placeholder',
        senderUid: '',
        senderUin: '0',
        sendTime: '1797924411',
      },
      { msgSeq: '10' },
    ];
    const enriched = withMessageDeviceSources('group', '88888', rows, store as never);
    expect((enriched[0] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[1] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[2] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[3] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[4] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[5] as { deviceSource?: unknown }).deviceSource).toBeDefined();
    expect((enriched[6] as { deviceSource?: unknown }).deviceSource).toBeDefined();
  });
});

describe('连续灰条分级、过滤与摘要', () => {
  it('未达阈值不折叠，达到阈值 5 时折叠为稳定 id 组', () => {
    const four = [syncSlot('s1'), syncSlot('s2'), syncSlot('s3'), syncSlot('s4')];
    const p4 = buildGrayTipFoldProjection(four, { enabled: true, threshold: 5 });
    expect(p4.groups.size).toBe(0);
    expect(p4.rows).toHaveLength(4);

    const five = [...four, syncSlot('s5')];
    const p5 = buildGrayTipFoldProjection(five, { enabled: true, threshold: 5 });
    expect(p5.groups.size).toBe(1);
    expect(p5.rows).toHaveLength(1);
    const row = p5.rows[0]!;
    expect(row.kind).toBe('fold-collapsed');
    if (row.kind === 'fold-collapsed') {
      expect(row.id).toBe('fold:s1');
      expect(row.group.summary.text).toBe('5 条同步水位占位');
    }
  });

  it('A 档硬例外（改群名、全员禁言、本人被禁言、自己可重编撤回、管理员撤回自己、文件完成、临时会话、qqDynamic、未知 XML/JSON）必断开且不折叠', () => {
    const hardBreaks: Array<[string, Message]> = [
      [
        '改群名',
        groupTip('g_name', {
          groupTipType: TipGroupElementType.KGROUPNAMEMODIFIED,
          user1Uid: 'u_alice',
          user1Nick: '小明',
          groupTipGroupName: '新群名',
        }),
      ],
      [
        '全员禁言',
        groupTip('g_mute_all', {
          groupTipType: TipGroupElementType.KSHUTUP,
          user1Uid: 'u_alice',
          muteInfo: { operator: { uid: 'u_alice' }, duration: 60 },
        }),
      ],
      [
        '本人被禁言',
        groupTip('g_mute_self', {
          groupTipType: TipGroupElementType.KSHUTUP,
          user1Uid: 'u_alice',
          muteInfo: { operator: { uid: 'u_alice' }, mutedUser: { uid: 'u_self' }, duration: 60 },
        }),
      ],
      [
        '自己可重编撤回',
        revokeTip('r_reedit', {
          recallSenderUid: 'u_self',
          recallRevokeUid: 'u_self',
          recallDraftElements: [{ type: 'text', data: { textContent: '草稿' } }],
        }),
      ],
      [
        '管理员撤回自己',
        revokeTip('r_admin_self', {
          recallSenderUid: 'u_self',
          recallRevokeUid: 'u_alice',
        }),
      ],
      [
        '文件传输完成',
        baseMsg('f_recv', {
          qqElements: [{ type: 'grayTipFileRecv', data: { fileName: 'report.pdf' } }],
        }),
      ],
      [
        '临时会话',
        baseMsg('temp', {
          qqElements: [{ type: 'grayTipTempSession', data: { tempSessionGroupCode: '88888' } }],
        }),
      ],
      [
        'qqDynamic 富卡片',
        baseMsg('dyn', {
          qqElements: [{ type: 'qqDynamic', data: { title: '动态' } }],
        }),
      ],
      [
        '未知 XML 灰条',
        baseMsg('unk_xml', {
          qqElements: [
            {
              type: 'grayTipXml',
              data: { grayTipXmlContent: '<gtip><nor txt="系统公告"/></gtip>' },
            },
          ],
        }),
      ],
      [
        '未知 JSON 灰条',
        baseMsg('unk_json', {
          qqElements: [
            {
              type: 'grayTipPoke',
              data: { tipJson: JSON.stringify({ items: [{ type: 'nor', txt: '未知重要提醒' }] }) },
            },
          ],
        }),
      ],
    ];

    for (const [label, breaker] of hardBreaks) {
      const timeline = [syncSlot('a1'), syncSlot('a2'), breaker, syncSlot('b1'), syncSlot('b2')];
      const proj = buildGrayTipFoldProjection(timeline, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      });
      expect(proj.messageToGroupId.has(breaker.id), label).toBe(false);
      expect(proj.groups.size, label).toBe(2);
    }
  });

  it('B 档（群通话结束、戳你、回应你的消息、他人禁言）折进摘要并优先点出；贴上与取消回应分开计数', () => {
    const timeline = [
      callEnded('c1', GROUP_VOICE_ENDED),
      callEnded('c2', GROUP_VOICE_ENDED),
      pokeTip(
        'p1',
        '<gtip><qq uin="20002" uid="u_alice" nm="小明"/><nor txt="戳了戳"/><qq uin="10001" uid="u_self" nm="我"/></gtip>',
      ),
      reactionEv('re1', { targetIsSelf: true, added: true, operatorUid: 'u_alice' }),
      reactionEv('re2', { targetIsSelf: true, added: false, operatorUid: 'u_bob' }),
      callEnded('c3', GROUP_VIDEO_ENDED),
      callEnded('c4', GROUP_CLASSROOM_ENDED),
    ];
    const proj = buildGrayTipFoldProjection(timeline, {
      enabled: true,
      threshold: 5,
      conversation: groupConv,
      user: selfUser,
    });
    expect(proj.groups.size).toBe(1);
    const group = [...proj.groups.values()][0]!;
    expect(group.summary.hasCallout).toBe(true);
    expect(group.summary.text).toContain('群通话结束');
    expect(group.summary.text).toContain('戳了你 1 次');
    expect(group.summary.text).toContain('回应了你的消息');
    expect(group.summary.text).toContain('另 1 条提示');
  });

  it('前置跳过防撤回「已拦截」灰条与渲染为 null 的空灰条，不虚增计数也不打断折叠串', () => {
    const timeline = [
      syncSlot('s1'),
      antiRecallIntercept('ar1'),
      groupTip('g_unknown', { groupTipType: TipGroupElementType.KUNKNOWN }),
      baseMsg('empty_xml', {
        qqElements: [{ type: 'grayTipXml', data: { grayTipXmlContent: '' } }],
      }),
      syncSlot('s2'),
      syncSlot('s3'),
    ];
    const proj = buildGrayTipFoldProjection(timeline, {
      enabled: true,
      threshold: 3,
      conversation: groupConv,
      user: selfUser,
    });
    expect(proj.groups.size).toBe(1);
    const group = [...proj.groups.values()][0]!;
    expect(group.members.map((m) => m.id)).toEqual(['s1', 's2', 's3']);
    expect(group.summary.text).toBe('3 条同步水位占位');
  });

  it('展开态 <8 条只带组首收起，≥8 条带组首和组尾收起', () => {
    const seven = Array.from({ length: 7 }, (_, i) => syncSlot(`s${i + 1}`));
    const p7 = buildGrayTipFoldProjection(seven, {
      enabled: true,
      threshold: 5,
      expandedIds: new Set(['fold:s1']),
    });
    expect(p7.rows.map((r) => r.kind)).toEqual([
      'fold-header',
      'message',
      'message',
      'message',
      'message',
      'message',
      'message',
      'message',
    ]);

    const eight = Array.from({ length: 8 }, (_, i) => syncSlot(`e${i + 1}`));
    const p8 = buildGrayTipFoldProjection(eight, {
      enabled: true,
      threshold: 5,
      expandedIds: new Set(['fold:e1']),
    });
    expect(p8.rows[0]?.kind).toBe('fold-header');
    expect(p8.rows.at(-1)?.kind).toBe('fold-footer');
    expect(p8.focusOrder[0]).toBe('fold:e1:header');
    expect(p8.focusOrder.at(-1)).toBe('fold:e1:footer');
  });

  it('选中状态三态（未选 / 半选 / 全选）、展开选区 ID 与长图静态摘要保持一致', () => {
    const items = [
      textMsg('t1', 'before'),
      syncSlot('s1'),
      syncSlot('s2'),
      syncSlot('s3'),
      syncSlot('s4'),
      syncSlot('s5'),
      textMsg('t2', 'after'),
    ];
    const proj = buildGrayTipFoldProjection(items, { enabled: true, threshold: 5 });
    const group = proj.groups.get('fold:s1')!;

    expect(resolveFoldSelectionState(group, new Set())).toEqual({
      state: 'none',
      selectedCount: 0,
    });
    expect(resolveFoldSelectionState(group, new Set(['s1', 's3']))).toEqual({
      state: 'partial',
      selectedCount: 2,
    });
    expect(resolveFoldSelectionState(group, new Set(group.memberIds))).toEqual({
      state: 'all',
      selectedCount: 5,
    });

    const expandedIds = expandFoldSelectionIds(new Set(['t1', 'fold:s1']), proj.groups);
    expect([...expandedIds]).toEqual(['t1', 's1', 's2', 's3', 's4', 's5']);

    // 折叠态且整组全选 → 长图保留为 1 条摘要
    const longFull = buildLongImageItems(items, proj);
    expect(longFull.map((x) => x.kind)).toEqual(['message', 'fold-summary', 'message']);

    // 半选 → 长图按实际选中项渲染
    const longPartial = buildLongImageItems([items[0]!, items[1]!, items[3]!], proj);
    expect(longPartial.map((x) => x.kind)).toEqual(['message', 'message', 'message']);
  });
});
