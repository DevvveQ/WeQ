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
  SHIELD_FOLD_ROW_ID_PREFIX,
} from '../src/renderer/src/im-template/template/grayTipFold';
import { stickyAvatarSpans } from '../src/renderer/src/im-template/template/chatTimelineModel';
import {
  isSameMessageCalendarDay,
  shouldShowMessageTime,
} from '../src/renderer/src/im-template/template/messageTime.shared';
import {
  GROUP_CLASSROOM_ENDED,
  GROUP_VIDEO_ENDED,
  GROUP_VOICE_ENDED,
} from '../src/renderer/src/components/GroupCallEndedMessage.shared';
import type {
  DirectConversation,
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
    {
      id: 'u_carol',
      uid: 'u_carol',
      uin: '40004',
      identityLabel: 'QQ',
      identityValue: '40004',
      username: '40004',
      displayName: '小刚',
    },
  ],
  unreadCount: 0,
};

const directConv: DirectConversation = {
  id: 'u_alice',
  type: 'direct',
  otherUser: groupConv.members[0]!,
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
    added: boolean | undefined;
    targetIsSelf: boolean;
    operatorUid: string;
    targetSenderUid: string;
    targetSenderUin: string;
    targetSeq: string;
    emojiCode: string;
    emojiType: number;
    eventTime: number;
  }> = {},
) =>
  baseMsg(id, {
    qqElements: [
      {
        type: 'reactionEvent',
        data: {
          id: Number(id.replace(/\D/g, '') || 1),
          groupCode: '88888',
          targetSeq: overrides.targetSeq ?? '100',
          emojiCode: overrides.emojiCode ?? '128077',
          ...(overrides.emojiType !== undefined ? { emojiType: overrides.emojiType } : {}),
          operatorUid: overrides.operatorUid ?? 'u_alice',
          added: 'added' in overrides ? overrides.added : true,
          eventTime: overrides.eventTime ?? 1797921100,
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
  it('默认开启且默认阈值为 3，校验范围 2–50', () => {
    expect(preferenceDefaults.collapseConsecutiveGrayTips).toBe(true);
    expect(preferenceDefaults.collapseGrayTipsThreshold).toBe(3);
    expect(() => validatePreferencePatch({ collapseConsecutiveGrayTips: true })).not.toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 2 })).not.toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 50 })).not.toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 1 })).toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 51 })).toThrow();
    expect(() => validatePreferencePatch({ collapseGrayTipsThreshold: 4.5 })).toThrow();
    expect(clampCollapseGrayTipsThreshold(1)).toBe(2);
    expect(clampCollapseGrayTipsThreshold(99)).toBe(50);
    expect(clampCollapseGrayTipsThreshold('bad')).toBe(3);
  });

  it('实时设备来源富化跳过 syncPlaceholder，防止共享 seq 串号贴标', async () => {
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
      { msgSeq: '10' },
    ];
    const enriched = await withMessageDeviceSources('group', '88888', rows, store as never);
    expect((enriched[0] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[1] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[2] as { deviceSource?: unknown }).deviceSource).toBeUndefined();
    expect((enriched[3] as { deviceSource?: unknown }).deviceSource).toBeDefined();
  });
});

describe('两档连续灰条分类、结构化摘要与交互投影', () => {
  it('未达阈值不折叠，达到阈值 5 时折叠为稳定 id 组', () => {
    const four = [syncSlot('s1'), syncSlot('s2'), syncSlot('s3'), syncSlot('s4')];
    const p4 = buildGrayTipFoldProjection(four, { enabled: true, threshold: 5 });
    expect(p4.groups.size).toBe(0);
    expect(p4.rows).toHaveLength(4);

    const five = [...four, syncSlot('s5')];
    const p5 = buildGrayTipFoldProjection(five, { enabled: true, threshold: 5 });
    expect(p5.groups.size).toBe(1);
    const row = p5.rows[0]!;
    expect(row.kind).toBe('fold-collapsed');
    if (row.kind === 'fold-collapsed') {
      expect(row.id).toBe('fold:s1');
      expect(row.group.summary.text).toBe('5 条同步水位占位');
    }
  });

  it('不折并断开覆盖所有禁言／解禁、所有群通话／活动结束、未知节点／图片及 added 缺失事件', () => {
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
        '他人禁言',
        groupTip('g_mute_other', {
          groupTipType: TipGroupElementType.KSHUTUP,
          user1Uid: 'u_alice',
          muteInfo: { operator: { uid: 'u_alice' }, mutedUser: { uid: 'u_bob' }, duration: 60 },
        }),
      ],
      [
        '他人解禁',
        groupTip('g_unmute_other', {
          groupTipType: TipGroupElementType.KSHUTUP,
          user1Uid: 'u_alice',
          muteInfo: { operator: { uid: 'u_alice' }, mutedUser: { uid: 'u_bob' }, duration: 0 },
        }),
      ],
      ['群语音结束', callEnded('c_voice', GROUP_VOICE_ENDED)],
      ['群视频结束', callEnded('c_video', GROUP_VIDEO_ENDED)],
      ['群课堂结束', callEnded('c_class', GROUP_CLASSROOM_ENDED)],
      ['未知群活动结束', callEnded('c_unknown', 99)],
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
        baseMsg('dyn', { qqElements: [{ type: 'qqDynamic', data: { title: '动态' } }] }),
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
        'XML 含未知节点',
        baseMsg('unk_node', {
          qqElements: [
            {
              type: 'grayTipXml',
              data: {
                grayTipXmlContent:
                  '<gtip><qq uin="20002" nm="小明"/><nor txt="回应了你的"/><url msgseq="100" txt="消息"/><extra foo="bar"/></gtip>',
              },
            },
          ],
        }),
      ],
      [
        'XML 含未知图片',
        baseMsg('unk_img', {
          qqElements: [
            {
              type: 'grayTipXml',
              data: {
                grayTipXmlContent:
                  '<gtip><qq uin="20002" nm="小明"/><nor txt="拍了拍"/><qq uin="30003" nm="小红"/><img src="mystery.png"/></gtip>',
              },
            },
          ],
        }),
      ],
      ['reactionEvent 缺 added', reactionEv('re_missing_added', { added: undefined })],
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

  it('贴表情折叠保留表情、大整数共同消息链接，混合贴/取消不静默抵消，分散目标不挂误导单链接', () => {
    const sameSeq = [
      reactionEv('re1', {
        targetIsSelf: true,
        targetSeq: '9007199254740993',
        operatorUid: 'u_alice',
        emojiCode: '128077',
        added: true,
      }),
      reactionEv('re2', {
        targetIsSelf: true,
        targetSeq: '9007199254740993',
        operatorUid: 'u_bob',
        emojiCode: '128077',
        added: true,
      }),
      reactionEv('re3', {
        targetIsSelf: true,
        targetSeq: '9007199254740993',
        operatorUid: 'u_carol',
        emojiCode: '128514',
        added: true,
      }),
      reactionEv('re4', {
        targetIsSelf: true,
        targetSeq: '9007199254740993',
        operatorUid: 'u_bob',
        emojiCode: '128077',
        added: false,
      }),
    ];
    const pSame = buildGrayTipFoldProjection(sameSeq, {
      enabled: true,
      threshold: 2,
      conversation: groupConv,
      user: selfUser,
    });
    const gSame = [...pSame.groups.values()][0]!;
    expect(gSame.summary.parts.filter((p) => p.kind === 'messageLink')).toEqual([
      { kind: 'messageLink', label: '消息', targetSeq: '9007199254740993' },
    ]);
    expect(gSame.summary.parts.some((p) => p.kind === 'face' && p.unicode === '👍')).toBe(true);
    expect(gSame.summary.text).toContain('贴了');
    expect(gSame.summary.text).toContain('取消了');
    expect(gSame.summary.text).toContain('👍×2');
    expect(gSame.summary.text).toContain('😂');

    // 多条分散消息：不挂误导单链接
    const dispersed = [
      reactionEv('d1', {
        targetIsSelf: true,
        targetSeq: '101',
        operatorUid: 'u_alice',
        emojiCode: '128077',
      }),
      reactionEv('d2', {
        targetIsSelf: true,
        targetSeq: '102',
        operatorUid: 'u_bob',
        emojiCode: '128514',
      }),
      reactionEv('d3', {
        targetIsSelf: true,
        targetSeq: '103',
        operatorUid: 'u_carol',
        emojiCode: '128077',
      }),
    ];
    const pDispersed = buildGrayTipFoldProjection(dispersed, {
      enabled: true,
      threshold: 2,
      conversation: groupConv,
      user: selfUser,
    });
    const gDisp = [...pDispersed.groups.values()][0]!;
    expect(gDisp.summary.parts.some((p) => p.kind === 'messageLink')).toBe(false);
    expect(gDisp.summary.text).toContain('共 3 人对你的 3 条消息进行了 3 次回应');

    // 视觉表情上限 5 种时，纯文本 text 仍保留全部 6 种
    const sixEmojis = ['128077', '128514', '128525', '128557', '128545', '128591'].map((code, i) =>
      reactionEv(`e${i}`, {
        targetIsSelf: true,
        targetSeq: '200',
        operatorUid: 'u_alice',
        emojiCode: code,
      }),
    );
    const gSix = [
      ...buildGrayTipFoldProjection(sixEmojis, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gSix.summary.parts.filter((p) => p.kind === 'face')).toHaveLength(5);
    expect(
      gSix.summary.parts.some((p) => p.kind === 'text' && p.text.includes('等 6 种表情')),
    ).toBe(true);
    expect(gSix.summary.text).toContain('🙏');
  });

  it('XML 多 <face> 与命名空间隔离、parsePokeParties 动词方向、自戳自己、多人互戳与自定义文案后缀', () => {
    // 同一 XML 含系统表情 169 与另一个 Unicode 表情；另两条贴表情
    const xmlTips = [
      baseMsg('x1', {
        qqElements: [
          {
            type: 'grayTipXml',
            data: {
              grayTipXmlContent:
                '<gtip><qq uin="20002" nm="小明"/><nor txt="回应了你的"/><url msgseq="555" txt="消息:"/><face type="1" id="169"/><face type="1" id="297"/></gtip>',
            },
          },
        ],
      }),
      baseMsg('x2', {
        qqElements: [
          {
            type: 'grayTipXml',
            data: {
              grayTipXmlContent:
                '<gtip><qq uin="u_alice" nm="小明"/><nor txt="回应了你的"/><url msgseq="555" txt="消息:"/><face type="2" id="169"/></gtip>',
            },
          },
        ],
      }),
    ];
    const gXml = [
      ...buildGrayTipFoldProjection(xmlTips, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    const faces = gXml.summary.parts.filter((p) => p.kind === 'face');
    // u_alice 与 20002 归一为同一人；sys:169 与 unicode:169 不合并
    expect(gXml.summary.text).toContain('小明');
    expect(gXml.summary.text).not.toContain('等 2 人');
    expect(faces.filter((f) => f.kind === 'face' && f.key.endsWith(':169'))).toHaveLength(2);

    // 自戳自己不写成“你戳了对方”
    const selfPokes = [
      pokeTip('sp1', '<gtip><qq uin="10001"/><nor txt="拍了拍"/><qq uin="u_self"/></gtip>'),
      pokeTip('sp2', '<gtip><qq uin="u_self"/><nor txt="拍了拍"/><qq uin="10001"/></gtip>'),
    ];
    const gSelfPoke = [
      ...buildGrayTipFoldProjection(selfPokes, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gSelfPoke.summary.text).toBe('你拍了拍自己 2 次');

    // 多人互戳（含自定义后缀，按已拍板不特殊对待）+ 动词配对优先
    const mutualPokes = [
      pokeTip(
        'mp1',
        '<gtip><qq uin="20002" nm="小明"/><nor txt="拍了拍"/><qq uin="30003" nm="小红"/><nor txt="并请喝奶茶"/></gtip>',
        { actionInitiator: { uid: 'u_bob' }, actionTarget: { uid: 'u_alice' } },
      ),
      pokeTip(
        'mp2',
        '<gtip><qq uin="u_bob" nm="小红"/><nor txt="戳了戳"/><qq uin="u_alice" nm="小明"/></gtip>',
      ),
    ];
    const gMutual = [
      ...buildGrayTipFoldProjection(mutualPokes, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gMutual.summary.text).toBe('小明和小红互戳了 2 次');

    // 混合“别人戳你”和“你戳第三人”不误说互戳；多段含底部独占按钮行（2 段 + 1 行按钮 = 3 行）无压缩收益时不折叠
    const splitSelf = [
      pokeTip('ss1', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_self"/></gtip>'),
      pokeTip('ss2', '<gtip><qq uin="u_self"/><nor txt="戳了戳"/><qq uin="u_bob"/></gtip>'),
    ];
    expect(
      buildGrayTipFoldProjection(splitSelf, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.size,
    ).toBe(0);
    const splitSelfThree = [
      ...splitSelf,
      pokeTip('ss3', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_self"/></gtip>'),
    ];
    expect(
      buildGrayTipFoldProjection(splitSelfThree, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.size,
    ).toBe(0);
    const splitSelfFour = [
      ...splitSelfThree,
      pokeTip('ss4', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_self"/></gtip>'),
    ];
    const gSplit = [
      ...buildGrayTipFoldProjection(splitSelfFour, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gSplit.summary.text).not.toContain('互戳');
    expect(gSplit.summary.text).toContain('小明戳了你 3 次');
    expect(gSplit.summary.text).toContain('你戳了小红');
    expect(gSplit.summary.text).not.toContain('你戳了小红 1 次');

    // 2 条贴表情 + 1 条戳你 = 3 条但折叠占 2 段 + 1 行按钮 = 3 行，不折叠；凑到 4 条（3 行 < 4 行）才折且不显示「1 次」
    const singleToSelfWithTwoReactions = [
      reactionEv('sr1', { targetSeq: '201', targetSenderUid: 'u_self', operatorUid: 'u_alice' }),
      reactionEv('sr2', { targetSeq: '201', targetSenderUid: 'u_self', operatorUid: 'u_bob' }),
      pokeTip('sr3', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_self"/></gtip>'),
    ];
    expect(
      buildGrayTipFoldProjection(singleToSelfWithTwoReactions, {
        enabled: true,
        threshold: 3,
        conversation: groupConv,
        user: selfUser,
      }).groups.size,
    ).toBe(0);
    const singleToSelfWithThreeReactions = [
      reactionEv('sr0', { targetSeq: '201', targetSenderUid: 'u_self', operatorUid: 'u_carol' }),
      ...singleToSelfWithTwoReactions,
    ];
    const gSingleToSelf = [
      ...buildGrayTipFoldProjection(singleToSelfWithThreeReactions, {
        enabled: true,
        threshold: 3,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gSingleToSelf.summary.text).toContain('小明戳了你');
    expect(gSingleToSelf.summary.text).not.toContain('小明戳了你 1 次');

    // 单人连续戳你 2 次仍保留次数
    const twiceToSelf = [
      pokeTip('ts1', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_self"/></gtip>'),
      pokeTip('ts2', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_self"/></gtip>'),
    ];
    const gTwiceToSelf = [
      ...buildGrayTipFoldProjection(twiceToSelf, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gTwiceToSelf.summary.text).toBe('小明戳了你 2 次');
  });

  it('混合撤回保留「你」，管理员撤回区分操作者与被撤回者并保留共同后缀', () => {
    const revokes = [
      revokeTip('r1', { recallSenderUid: 'u_self', recallRevokeUid: 'u_self' }),
      revokeTip('r2', { recallSenderUid: 'u_alice', recallRevokeUid: 'u_alice' }),
    ];
    const gRev = [
      ...buildGrayTipFoldProjection(revokes, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gRev.summary.text).toBe('你和小明撤回了 2 条消息');

    const adminRevokes = [
      revokeTip('ar1', {
        recallSenderUid: 'u_bob',
        recallRevokeUid: 'u_alice',
        recallDisplayText: '（违规）',
      }),
      revokeTip('ar2', {
        recallSenderUid: 'u_bob',
        recallRevokeUid: 'u_alice',
        recallDisplayText: '（违规）',
      }),
    ];
    const gAdmin = [
      ...buildGrayTipFoldProjection(adminRevokes, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gAdmin.summary.text).toBe('小明撤回了小红的 2 条消息（违规）');
  });

  it('私聊无身份占位不归给对方，长跨度时间进 summary.text，前置跳过防撤回拦截与空渲染灰条', () => {
    const directEmpties = [
      baseMsg('de1', {
        conversationId: 'u_alice',
        senderId: 'system',
        senderUid: '',
        emptyKind: 'placeholder',
      }),
      baseMsg('de2', {
        conversationId: 'u_alice',
        senderId: '0',
        senderUid: '',
        emptyKind: 'placeholder',
      }),
    ];
    const gDirect = [
      ...buildGrayTipFoldProjection(directEmpties, {
        enabled: true,
        threshold: 2,
        conversation: directConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gDirect.summary.text).toBe('2 条无正文占位');

    const t0 = Date.parse('2026-12-22T06:00:00.000Z');
    const longSpan = [
      baseMsg('ls1', { emptyKind: 'syncPlaceholder', createdAt: new Date(t0).toISOString() }),
      antiRecallIntercept('ar1'),
      groupTip('g_unknown', { groupTipType: TipGroupElementType.KUNKNOWN }),
      baseMsg('ls2', {
        emptyKind: 'syncPlaceholder',
        createdAt: new Date(t0 + 12 * 60_000).toISOString(),
      }),
    ];
    const gSpan = [
      ...buildGrayTipFoldProjection(longSpan, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gSpan.members.map((m) => m.id)).toEqual(['ls1', 'ls2']);
    expect(gSpan.summary.timeSpan?.label).toBe('14:00–14:12');
    expect(gSpan.summary.text).toContain('14:00–14:12');
  });

  it('选项 A：折叠态吸纳新增项，已展开组冻结成员并将新增项留在「收起」外面，过滤变化不串组', () => {
    const base = [syncSlot('s1'), syncSlot('s2'), syncSlot('s3'), syncSlot('s4'), syncSlot('s5')];
    const withSixth = [...base, syncSlot('s6')];

    // 折叠态自动吸纳第 6 条
    const collapsedProj = buildGrayTipFoldProjection(withSixth, { enabled: true, threshold: 5 });
    expect(collapsedProj.groups.get('fold:s1')?.members.map((m) => m.id)).toEqual([
      's1',
      's2',
      's3',
      's4',
      's5',
      's6',
    ]);

    // 已展开组冻结 s1..s5，s6 独立显示在外面
    const frozen = new Map<string, readonly string[]>([
      ['fold:s1', ['s1', 's2', 's3', 's4', 's5']],
    ]);
    const expandedProj = buildGrayTipFoldProjection(withSixth, {
      enabled: true,
      threshold: 5,
      expandedGroups: frozen,
    });
    expect(expandedProj.rows.map((r) => `${r.kind}:${r.id}`)).toEqual([
      'fold-header:fold:s1:header',
      'message:s1',
      'message:s2',
      'message:s3',
      'message:s4',
      'message:s5',
      'message:s6',
    ]);

    // 过滤开关变化导致成员切片不再匹配时，不误继承旧展开状态
    const filtered = [
      syncSlot('s1'),
      syncSlot('x2'),
      syncSlot('x3'),
      syncSlot('x4'),
      syncSlot('x5'),
    ];
    const filteredProj = buildGrayTipFoldProjection(filtered, {
      enabled: true,
      threshold: 5,
      expandedGroups: frozen,
    });
    expect(filteredProj.rows).toHaveLength(1);
    expect(filteredProj.rows[0]?.kind).toBe('fold-collapsed');

    // 选中状态三态与长图静态摘要
    const items = [textMsg('t1', 'before'), ...base, textMsg('t2', 'after')];
    const proj = buildGrayTipFoldProjection(items, { enabled: true, threshold: 5 });
    const group = proj.groups.get('fold:s1')!;
    expect(resolveFoldSelectionState(group, new Set(['s1', 's3']))).toEqual({
      state: 'partial',
      selectedCount: 2,
    });
    expect([...expandFoldSelectionIds(new Set(['t1', 'fold:s1']), proj.groups)]).toEqual([
      't1',
      's1',
      's2',
      's3',
      's4',
      's5',
    ]);
    expect(buildLongImageItems(items, proj).map((x) => x.kind)).toEqual([
      'message',
      'fold-summary',
      'message',
    ]);
  });

  it('缺身份的同名成员不按显示名去重合并', () => {
    const items = [
      pokeTip('np1', '<gtip><qq nm="小王"/><nor txt="拍了拍"/><qq uin="u_self"/></gtip>'),
      pokeTip('np2', '<gtip><qq nm="小王"/><nor txt="拍了拍"/><qq uin="u_self"/></gtip>'),
    ];
    const g = [
      ...buildGrayTipFoldProjection(items, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(g.summary.text).toContain('2 位成员');
  });

  it('输入状态动态与入群/互动标识摘要', () => {
    const inputs = [
      baseMsg('i1', {
        qqElements: [
          { type: 'inputStatusEvent', data: { at: 1000, endedAt: 11000, status: 'unsent' } },
        ],
      }),
      baseMsg('i2', {
        qqElements: [
          { type: 'inputStatusEvent', data: { at: 20000, endedAt: 32000, status: 'sent' } },
        ],
      }),
    ];
    const gInput = [
      ...buildGrayTipFoldProjection(inputs, { enabled: true, threshold: 2 }).groups.values(),
    ][0]!;
    expect(gInput.summary.text).toBe('对方曾输入 2 次（共约 22 秒）');

    const joins = [
      groupTip('j1', {
        groupTipType: TipGroupElementType.KMEMBERADD,
        user1Uid: 'u_alice',
        user2Uid: 'u_carol',
      }),
      groupTip('j2', {
        groupTipType: TipGroupElementType.KMEMBERADD,
        user1Uid: 'u_bob',
        user2Uid: 'u_carol',
      }),
    ];
    const gJoin = [
      ...buildGrayTipFoldProjection(joins, {
        enabled: true,
        threshold: 2,
        conversation: groupConv,
        user: selfUser,
      }).groups.values(),
    ][0]!;
    expect(gJoin.summary.text).toBe('小明、小红加入群聊（小刚审核）');

    const badges = [
      baseMsg('b1', {
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              tipJson: JSON.stringify({ items: [{ type: 'nor', txt: '获得畅聊之火标识' }] }),
            },
          },
        ],
      }),
      baseMsg('b2', {
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              tipJson: JSON.stringify({ items: [{ type: 'nor', txt: '续燃畅聊之火标识' }] }),
            },
          },
        ],
      }),
    ];
    const gBadge = [
      ...buildGrayTipFoldProjection(badges, { enabled: true, threshold: 2 }).groups.values(),
    ][0]!;
    expect(gBadge.summary.text).toBe('2 条「畅聊之火」互动标识');
  });

  it('策略 1：混合组中同步水位占位不冲高真实计数与阈值，摘要独立附注且标记组首与无底栏组尾', () => {
    // 4 条真实回应 + 4 条同步水位占位（阈值 5）：有效条数为 4，不应误触发折叠
    const fourMixed = [
      textMsg('before', '前文'),
      syncSlot('sp1'),
      reactionEv('r1', { operatorUid: 'u_alice', targetSeq: '100', emojiCode: '128077' }),
      syncSlot('sp2'),
      reactionEv('r2', { operatorUid: 'u_alice', targetSeq: '100', emojiCode: '128514' }),
      syncSlot('sp3'),
      reactionEv('r3', { operatorUid: 'u_bob', targetSeq: '100', emojiCode: '128077' }),
      syncSlot('sp4'),
      reactionEv('r4', { operatorUid: 'u_bob', targetSeq: '100', emojiCode: '128514' }),
    ];
    const p4 = buildGrayTipFoldProjection(fourMixed, {
      enabled: true,
      threshold: 5,
      conversation: groupConv,
      user: selfUser,
    });
    expect(p4.groups.size).toBe(0);
    expect(p4.rows).toHaveLength(fourMixed.length);

    // 补至 5 条真实回应 + 5 条占位：触发折叠，effectiveCount=5，syncPlaceholderCount=5
    const fiveMixed = [
      ...fourMixed,
      syncSlot('sp5'),
      reactionEv('r5', { operatorUid: 'u_carol', targetSeq: '100', emojiCode: '128077' }),
    ];
    const p5 = buildGrayTipFoldProjection(fiveMixed, {
      enabled: true,
      threshold: 5,
      conversation: groupConv,
      user: selfUser,
    });
    expect(p5.groups.size).toBe(1);
    const group = p5.groups.get('fold:sp1')!;
    expect(group.firstMemberIndex).toBe(1);
    expect(group.effectiveCount).toBe(5);
    expect(group.syncPlaceholderCount).toBe(5);
    expect(group.members).toHaveLength(10);
    // 视觉摘要只呈现真实互动，不混入「5 条同步水位占位」主段；纯文本附注保留完整事实
    expect(
      group.summary.parts.some((p) => p.kind === 'text' && p.text.includes('同步水位占位')),
    ).toBe(false);
    expect(group.summary.text).toContain('含 5 条同步水位占位');

    // 展开该混合组：effectiveCount=5 < 8 不应出现 fold-footer，且首尾成员带精准边界标记
    const expanded = buildGrayTipFoldProjection(fiveMixed, {
      enabled: true,
      threshold: 5,
      expandedGroups: new Map([['fold:sp1', group.memberIds]]),
      conversation: groupConv,
      user: selfUser,
    });
    expect(expanded.rows.some((r) => r.kind === 'fold-footer')).toBe(false);
    const memberRows = expanded.rows.filter(
      (r) => r.kind === 'message' && r.foldGroupId === 'fold:sp1',
    );
    expect(memberRows).toHaveLength(10);
    expect(memberRows[0]?.kind === 'message' && memberRows[0].isFirstInFold).toBe(true);
    expect(memberRows[1]?.kind === 'message' && memberRows[1].isFirstInFold).toBeUndefined();
    expect(
      memberRows.at(-1)?.kind === 'message' && memberRows.at(-1)?.isTailInFoldWithoutFooter,
    ).toBe(true);

    // 8 条真实回应展开时出现 fold-footer，且末条不带 isTailInFoldWithoutFooter
    const eightReal = Array.from({ length: 8 }, (_, idx) =>
      reactionEv(`er${idx + 1}`, { operatorUid: 'u_alice', targetSeq: '100', emojiCode: '128077' }),
    );
    const p8 = buildGrayTipFoldProjection(eightReal, {
      enabled: true,
      threshold: 5,
      expandedGroups: new Map([['fold:er1', eightReal.map((m) => m.id)]]),
      conversation: groupConv,
      user: selfUser,
    });
    expect(p8.rows.at(-1)?.kind).toBe('fold-footer');
    const lastMemberRow = p8.rows.at(-2);
    expect(
      lastMemberRow?.kind === 'message' && lastMemberRow.isTailInFoldWithoutFooter,
    ).toBeUndefined();
  });

  it('跨时间分割线继续折叠，但在北京时间跨自然日或时间缺失时断开', () => {
    const dayBreak = (previous: Message, message: Message) =>
      !isSameMessageCalendarDay(previous.createdAt, message.createdAt);

    // 2026-12-22 18:59（4 条）→ 19:17（4 条）→ 20:33（1 条），相邻段间隔 ≥ 5 分钟但仍属同日
    const sameDayTimes = [
      '2026-12-22T10:59:12.000Z',
      '2026-12-22T10:59:13.000Z',
      '2026-12-22T11:00:58.000Z',
      '2026-12-22T11:00:59.000Z',
      '2026-12-22T11:17:54.000Z',
      '2026-12-22T11:17:54.000Z',
      '2026-12-22T11:17:58.000Z',
      '2026-12-22T11:18:41.000Z',
      '2026-12-22T12:33:38.000Z',
    ];
    expect(shouldShowMessageTime(sameDayTimes[3]!, sameDayTimes[4]!)).toBe(true);
    expect(shouldShowMessageTime(sameDayTimes[7]!, sameDayTimes[8]!)).toBe(true);
    const sameDay = sameDayTimes.map((createdAt, idx) =>
      reactionEv(`sd${idx + 1}`, {
        targetSeq: '100',
        operatorUid: 'u_alice',
        emojiCode: '128077',
        eventTime: Math.floor(Date.parse(createdAt) / 1000),
      }),
    );
    sameDay.forEach((msg, idx) => {
      msg.createdAt = sameDayTimes[idx]!;
    });
    const pSameDay = buildGrayTipFoldProjection(sameDay, {
      enabled: true,
      threshold: 5,
      conversation: groupConv,
      user: selfUser,
      breakBefore: dayBreak,
    });
    expect(pSameDay.groups.size).toBe(1);
    const merged = pSameDay.groups.get('fold:sd1')!;
    expect(merged.members).toHaveLength(9);
    expect(merged.summary.timeSpan?.label).toBe('18:59–20:33');

    // 北京时间跨零点（23:59 → 次日 00:01）：虽不足 5 分钟，仍必须断开
    const beforeMidnight = '2026-12-22T15:59:00.000Z';
    const afterMidnight = '2026-12-22T16:01:00.000Z';
    expect(shouldShowMessageTime(beforeMidnight, afterMidnight)).toBe(false);
    expect(isSameMessageCalendarDay(beforeMidnight, afterMidnight)).toBe(false);
    const crossDay = [
      baseMsg('cd1', { emptyKind: 'syncPlaceholder', createdAt: '2026-12-22T15:58:00.000Z' }),
      baseMsg('cd2', { emptyKind: 'syncPlaceholder', createdAt: beforeMidnight }),
      baseMsg('cd3', { emptyKind: 'syncPlaceholder', createdAt: afterMidnight }),
      baseMsg('cd4', { emptyKind: 'syncPlaceholder', createdAt: '2026-12-22T16:02:00.000Z' }),
    ];
    const pCrossDay = buildGrayTipFoldProjection(crossDay, {
      enabled: true,
      threshold: 2,
      breakBefore: dayBreak,
    });
    expect(pCrossDay.groups.size).toBe(2);
    expect(pCrossDay.groups.get('fold:cd1')?.memberIds).toEqual(['cd1', 'cd2']);
    expect(pCrossDay.groups.get('fold:cd3')?.memberIds).toEqual(['cd3', 'cd4']);

    expect(isSameMessageCalendarDay(undefined, afterMidnight)).toBe(false);
    expect(isSameMessageCalendarDay('invalid', afterMidnight)).toBe(false);
  });

  it('多段摘要拆分为独立 segments（不用 · 拼接），并修正中英及表情边界空格', () => {
    const conv: GroupConversation = {
      id: '88888',
      type: 'group',
      group: { id: '88888', identityLabel: '群号', identityValue: '88888', name: '测试群' },
      members: [
        {
          id: 'u_a',
          uid: 'u_a',
          uin: '1',
          identityLabel: 'QQ',
          identityValue: '1',
          username: '1',
          displayName: '江南大学-幸峻毅',
        },
        {
          id: 'u_b',
          uid: 'u_b',
          uin: '2',
          identityLabel: 'QQ',
          identityValue: '2',
          username: '2',
          displayName: '下山大学 CSL',
        },
        {
          id: 'u_c',
          uid: 'u_c',
          uin: '3',
          identityLabel: 'QQ',
          identityValue: '3',
          username: '3',
          displayName: 'joshuaChoi',
        },
      ],
    };
    const items = [
      reactionEv('ms1', {
        targetSeq: '100',
        targetSenderUid: 'u_c',
        operatorUid: 'u_a',
        emojiCode: '128514',
      }),
      reactionEv('ms2', {
        targetSeq: '100',
        targetSenderUid: 'u_c',
        operatorUid: 'u_b',
        emojiCode: '128514',
      }),
      reactionEv('ms3', {
        targetSeq: '100',
        targetSenderUid: 'u_c',
        operatorUid: 'u_c',
        emojiCode: '128514',
      }),
      reactionEv('ms4', {
        targetSeq: '100',
        targetSenderUid: 'u_c',
        operatorUid: 'u_a',
        emojiCode: '10068',
      }),
      reactionEv('ms5', {
        targetSeq: '101',
        targetSenderUid: 'u_b',
        operatorUid: 'u_a',
        emojiCode: '128077',
      }),
    ];
    const proj = buildGrayTipFoldProjection(items, {
      enabled: true,
      threshold: 5,
      conversation: conv,
      user: selfUser,
    });
    const group = [...proj.groups.values()][0]!;
    expect(group.summary.segments).toHaveLength(2);
    expect(group.summary.text).not.toContain(' · ');
    expect(group.summary.text).toBe(
      '江南大学-幸峻毅、下山大学 CSL 等 3 人用 😂×3、❔回应了 joshuaChoi 的消息；江南大学-幸峻毅用 👍回应了下山大学 CSL 的消息',
    );
  });

  it('摘要行数不低于实际条数（无压缩收益）时不折叠，混合同步占位按总行数判收益', () => {
    const threeDistinct = [
      reactionEv('nc1', { targetSeq: '301', targetSenderUid: 'u_self', operatorUid: 'u_alice' }),
      pokeTip('nc2', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_bob"/></gtip>'),
      groupTip('nc3', {
        groupTipType: TipGroupElementType.KMEMBERADD,
        user1Uid: 'u_bob',
        user2Uid: 'u_carol',
      }),
    ];
    const distinctProj = buildGrayTipFoldProjection(threeDistinct, {
      enabled: true,
      threshold: 3,
      conversation: groupConv,
      user: selfUser,
    });
    expect(distinctProj.groups.size).toBe(0);
    expect(distinctProj.rows).toHaveLength(3);

    const mixedWithPlaceholders = [
      ...threeDistinct,
      syncSlot('ncp1'),
      syncSlot('ncp2'),
      syncSlot('ncp3'),
      syncSlot('ncp4'),
      syncSlot('ncp5'),
    ];
    const mixedProj = buildGrayTipFoldProjection(mixedWithPlaceholders, {
      enabled: true,
      threshold: 3,
      conversation: groupConv,
      user: selfUser,
    });
    expect(mixedProj.groups.size).toBe(1);
    const mixedGroup = [...mixedProj.groups.values()][0]!;
    expect(mixedGroup.summary.segments).toHaveLength(3);
    expect(mixedGroup.summary.count).toBe(8);
  });

  it('本群屏蔽仅折叠成员自己撤回的提示，不关联他群同 UID 或管理员撤回', () => {
    const selfRecall = { recallSenderUid: 'u_alice', recallRevokeUid: 'u_alice' };
    const { messageToGroupId } = buildGrayTipFoldProjection(
      [
        revokeTip('own', selfRecall),
        { ...textMsg('other'), conversationId: '99999' },
        { ...revokeTip('otherRecall', selfRecall), conversationId: '99999' },
        revokeTip('admin', { ...selfRecall, recallRevokeUid: 'u_bob' }),
      ],
      {
        enabled: false,
        conversation: groupConv,
        user: selfUser,
        shieldedMemberUids: new Set(['u_alice']),
      },
    );
    expect([...messageToGroupId.keys()]).toEqual(['own']);
  });

  it('已屏蔽群成员单条折叠、连续多条（含其发起的戳一戳）合并为一条，且关闭灰条折叠时照常生效', () => {
    const msgs = [
      textMsg('s0', '正常发言'),
      baseMsg('s1', {
        senderId: 'u_bob',
        senderUid: 'u_bob',
        body: '屏蔽消息1',
        qqElements: [{ type: 'text', data: { textContent: '屏蔽消息1' } }],
      }),
      pokeTip('s2', '<gtip><qq uin="u_bob"/><nor txt="戳了戳"/><qq uin="u_alice"/></gtip>'),
      baseMsg('s3', {
        senderId: 'u_bob',
        senderUid: 'u_bob',
        body: '屏蔽消息2',
        qqElements: [{ type: 'text', data: { textContent: '屏蔽消息2' } }],
      }),
      // 他人戳被屏蔽成员：发起者不是被屏蔽成员，应断开保留可见
      pokeTip('s4', '<gtip><qq uin="u_alice"/><nor txt="戳了戳"/><qq uin="u_bob"/></gtip>'),
      baseMsg('s5', {
        senderId: 'u_bob',
        senderUid: 'u_bob',
        body: '单条屏蔽消息',
        qqElements: [{ type: 'text', data: { textContent: '单条屏蔽消息' } }],
      }),
      // 本人即便出现在集合中也不屏蔽
      baseMsg('s6', {
        senderId: selfUser.id,
        senderUid: selfUser.uid,
        body: '我自己',
        qqElements: [{ type: 'text', data: { textContent: '我自己' } }],
      }),
    ];
    const proj = buildGrayTipFoldProjection(msgs, {
      enabled: false,
      conversation: groupConv,
      user: selfUser,
      shieldedMemberUids: new Set(['u_bob', 'u_self']),
    });
    expect(proj.rows.map((row) => row.kind)).toEqual([
      'message',
      'fold-collapsed',
      'message',
      'fold-collapsed',
      'message',
    ]);
    const multiGroup = proj.groups.get(`${SHIELD_FOLD_ROW_ID_PREFIX}s1`)!;
    expect(multiGroup.kind).toBe('shielded-member');
    expect(multiGroup.memberIds).toEqual(['s1', 's2', 's3']);
    expect(multiGroup.summary.text).toBe('已屏蔽成员的 3 条消息');

    const singleGroup = proj.groups.get(`${SHIELD_FOLD_ROW_ID_PREFIX}s5`)!;
    expect(singleGroup.kind).toBe('shielded-member');
    expect(singleGroup.memberIds).toEqual(['s5']);
    expect(singleGroup.summary.text).toBe('已屏蔽成员的消息');

    // 折叠态屏蔽行不产生吸顶头像轨道
    const spans = stickyAvatarSpans({
      messages: msgs,
      rowMessageIndex: (rowIndex) => {
        const row = proj.rows[rowIndex];
        return row?.kind === 'message' ? row.messageIndex : undefined;
      },
      rowCount: proj.rows.length,
    });
    expect(spans.map((span) => msgs[span.firstMessageIndex]!.id)).toEqual(['s0', 's6']);

    // 展开单条与多条屏蔽组时冻结切片，新来屏蔽消息独立在收起线外折叠
    const withNewer = [
      ...msgs,
      baseMsg('s7', {
        senderId: 'u_bob',
        senderUid: 'u_bob',
        body: '新来的屏蔽消息',
        qqElements: [{ type: 'text', data: { textContent: '新来的屏蔽消息' } }],
      }),
    ];
    const expanded = buildGrayTipFoldProjection(withNewer, {
      enabled: false,
      conversation: groupConv,
      user: selfUser,
      shieldedMemberUids: new Set(['u_bob']),
      expandedGroups: new Map([
        [`${SHIELD_FOLD_ROW_ID_PREFIX}s1`, ['s1', 's2', 's3']],
        [`${SHIELD_FOLD_ROW_ID_PREFIX}s5`, ['s5']],
      ]),
    });
    expect(expanded.groups.get(`${SHIELD_FOLD_ROW_ID_PREFIX}s1`)?.expanded).toBe(true);
    expect(expanded.groups.get(`${SHIELD_FOLD_ROW_ID_PREFIX}s5`)?.expanded).toBe(true);
    expect(expanded.groups.get(`${SHIELD_FOLD_ROW_ID_PREFIX}s7`)?.expanded).toBe(false);
    const expandedRow = expanded.rows.find((row) => row.kind === 'message' && row.id === 's1');
    expect(expandedRow?.kind === 'message' ? expandedRow.foldKind : undefined).toBe(
      'shielded-member',
    );
  });

  it('已撤回的戳一戳归入可折叠的 recalledPoke 类别，不计入有效戳一戳统计也不打断折叠组', () => {
    const msgs = [
      pokeTip(
        'p1',
        '<gtip><qq uin="u_alice" nm="小明"/><nor txt="拍了拍"/><qq uin="u_bob" nm="小红"/></gtip>',
        { detailedId: 1061 },
      ),
      pokeTip(
        'p2',
        '<gtip><qq uin="u_alice" nm="小明"/><nor txt="拍了拍"/><qq uin="u_bob" nm="小红"/></gtip>',
        { detailedId: 1061 },
      ),
      baseMsg('p3', {
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              recalledPoke: true,
              recalledPokeHasOriginal: true,
              detailedId: 1061,
              grayTipXmlContent:
                '<gtip><qq uin="u_self" nm="我"/><nor txt="拍了拍"/><qq uin="u_bob" nm="小红"/></gtip>',
            },
          },
        ],
      }),
      baseMsg('p4', {
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              tipType: 1061,
              grayTipFlag48272: false,
              tipJson: JSON.stringify({
                align: 'center',
                items: [{ type: 'nor', txt: '若对方QQ版本过低，可能无法撤回。' }],
              }),
            },
          },
        ],
      }),
    ];

    const proj = buildGrayTipFoldProjection(msgs, {
      enabled: true,
      threshold: 3,
      conversation: groupConv,
      user: selfUser,
    });
    expect(proj.groups.size).toBe(1);
    const group = [...proj.groups.values()][0]!;
    expect(group.memberIds).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(group.summary.text).toContain('撤回了 2 条戳一戳');
    expect(group.summary.text).not.toContain('4 次');
    expect(group.summary.text).not.toContain('若对方QQ版本过低');
  });

  it('带双人 actionInitiator/actionTarget 的非戳一戳 subType=17 灰条（如红包领取）不误折为戳一戳', () => {
    const redbagTips = [
      baseMsg('rb1', {
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              detailedId: 19357,
              actionId: 16,
              actionInitiator: { uid: 'u_alice', nickname: '小明' },
              actionTarget: { uid: 'u_bob', nickname: '小红' },
              tipJson: JSON.stringify({
                items: [
                  { type: 'qq', uid: 'u_alice', nm: '小明' },
                  { type: 'nor', txt: '领取了' },
                  { type: 'qq', uid: 'u_bob', nm: '小红' },
                  { type: 'nor', txt: '的红包' },
                ],
              }),
            },
          },
        ],
      }),
      baseMsg('rb2', {
        qqElements: [
          {
            type: 'grayTipPoke',
            data: {
              detailedId: 19357,
              actionId: 16,
              actionInitiator: { uid: 'u_alice', nickname: '小明' },
              actionTarget: { uid: 'u_bob', nickname: '小红' },
              tipJson: JSON.stringify({
                items: [
                  { type: 'qq', uid: 'u_alice', nm: '小明' },
                  { type: 'nor', txt: '领取了' },
                  { type: 'qq', uid: 'u_bob', nm: '小红' },
                  { type: 'nor', txt: '的红包' },
                ],
              }),
            },
          },
        ],
      }),
    ];

    const proj = buildGrayTipFoldProjection(redbagTips, {
      enabled: true,
      threshold: 2,
      conversation: groupConv,
      user: selfUser,
    });
    expect(proj.groups.size).toBe(0);
  });
});
