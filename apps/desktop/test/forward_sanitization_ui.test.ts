import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';
import {
  PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
  PLACEHOLDER_FORWARD_GROUP_PEER,
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
} from '@weq/codec';
import {
  forwardAuthorIsSelf,
  forwardEntries,
  forwardIntentInput,
  forwardMessage,
  forwardSanitizationNotice,
  forwardSenderAvatar,
  forwardSenderKey,
  forwardSenderName,
  usableForwardAvatarKey,
} from '../src/renderer/src/lib/forwardRecordActions';
import { chooseReplySource, origSenderDisplay } from '../src/renderer/src/lib/replyPreview';
import { ForwardSelectionAnalysis } from '../src/renderer/src/components/ForwardSelectionAnalysis';
import { summarizeForwardSelection } from '../src/renderer/src/components/ForwardSelectionAnalysis.shared';
import {
  messageRecordField,
  messageSnapshotField,
  messageSnapshotSanitizationHint,
  snapshotRecordFields,
  type MessageRecordFields,
} from '../src/renderer/src/components/MessageDetails.shared';
import { MergeForwardComposer } from '../src/renderer/src/components/mergeForward/MergeForwardComposer';
import { ForwardWindowHost } from '../src/renderer/src/components/ForwardWindow';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import { ProfileNavigationContext } from '../src/renderer/src/lib/profileNavigation';
import {
  openForwardWindow,
  useForwardStore,
  type ForwardRecordWire,
} from '../src/renderer/src/state/forwardWindow';

const useChatQqShowSpy = vi.fn(() => null);

vi.mock('../src/renderer/src/lib/chatQqShow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/src/lib/chatQqShow')>();
  return {
    ...actual,
    useChatQqShow: (...args: unknown[]) => useChatQqShowSpy(...(args as [])),
  };
});
vi.mock('../src/renderer/src/trpc/client', () => ({ client: { account: {} }, trpc: {} }));
vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: null,
    settings: { isLoading: false },
    isCurrent: () => true,
  }),
}));
vi.mock('../src/renderer/src/hooks/useMsgDecoration', () => ({
  useMsgDecoration: () => ({}),
}));
vi.mock('../src/renderer/src/hooks/useBubbleFontFx', () => ({
  useBubbleFontFx: () => undefined,
}));
vi.mock('../src/renderer/src/hooks/useDevelopmentDressTools', () => ({
  useDevelopmentDressTools: () => false,
}));

afterEach(() => {
  useChatQqShowSpy.mockClear();
});

describe('Q1 合并转发引用快照与脱敏分组', () => {
  it('msgType=2 携带单条引用快照时恢复原文元素与 sendMemberName，不误伤 msgType=8/11', () => {
    const mixReply: ForwardRecordWire = {
      msgId: '10',
      msgType: 2,
      sendTime: 1700000010,
      sendNick: '回复者',
      elements: [
        { type: 'reply', data: { origMsgIndex: 999 } },
        { type: 'text', data: { textContent: '同意' } },
      ],
      subMsgs: [
        {
          msgId: '9',
          msgType: 2,
          sendNick: '',
          sendMemberName: '原发言人群名片',
          elements: [{ type: 'text', data: { textContent: '被引用原文' } }],
        },
      ],
    };
    const nestedForward: ForwardRecordWire = {
      msgId: '11',
      msgType: 8,
      sendTime: 1700000020,
      sendNick: '转发者',
      elements: [
        { type: 'reply', data: { origMsgIndex: 888 } },
        { type: 'multiMsg', data: {} },
      ],
      subMsgs: [
        {
          msgId: '12',
          msgType: 2,
          sendNick: '嵌套子消息作者',
          elements: [{ type: 'text', data: { textContent: '不该被当作引用快照' } }],
        },
      ],
    };
    const nestedArk: ForwardRecordWire = {
      ...nestedForward,
      msgId: '13',
      msgType: 11,
    };

    const entries = forwardEntries({ id: 1, records: [mixReply, nestedForward, nestedArk] }, false);
    expect(entries[0]?.reply?.senderName).toBe('原发言人群名片');
    expect(entries[0]?.record.elements[0]?.data?.origElements).toEqual([
      { type: 'text', data: { textContent: '被引用原文' } },
    ]);
    expect(entries[1]?.reply?.senderName).toBeUndefined();
    expect(entries[1]?.record.elements[0]?.data?.origElements).toBeUndefined();
    expect(entries[2]?.reply?.senderName).toBeUndefined();
    expect(entries[2]?.record.elements[0]?.data?.origElements).toBeUndefined();
  });

  it('连续消息分组排除占位头像，一级按有效头像与昵称、中间态按真名、二级全脱敏禁用分组', () => {
    const positions = (...records: ForwardRecordWire[]) =>
      forwardEntries({ id: 1, records }, true).map((entry) => entry.groupPosition);

    // 占位头像密钥应被排除
    expect(
      usableForwardAvatarKey({
        msgId: '1',
        senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
        elements: [],
      }),
    ).toBeUndefined();

    // L1: 有非占位加密头像时按 avatar: + 历史昵称分组
    const l1a1: ForwardRecordWire = {
      msgId: '1',
      sendTime: 1700000000,
      sendNick: '小明',
      senderSanitization: 'identity',
      senderAvatarKey: 'enc-a',
      elements: [{ type: 'text', data: { textContent: '1' } }],
    };
    const l1a2: ForwardRecordWire = { ...l1a1, msgId: '2', sendTime: 1700000001 };
    const l1aRenamed: ForwardRecordWire = {
      ...l1a1,
      msgId: '3',
      sendTime: 1700000002,
      sendNick: '大明',
    };
    const l1bSameName: ForwardRecordWire = {
      ...l1a1,
      msgId: '4',
      sendTime: 1700000003,
      senderAvatarKey: 'enc-b',
    };
    expect(positions(l1a1, l1a2, l1aRenamed, l1bSameName)).toEqual([
      'first',
      'last',
      undefined,
      undefined,
    ]);

    // 中间态：占位头像 + 真名（含仅 40090 sendMemberName）按 name: 分组，甲乙断开
    const midA1: ForwardRecordWire = {
      msgId: '10',
      sendTime: 1700000000,
      sendNick: '',
      sendMemberName: '甲',
      senderSanitization: 'identity',
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      elements: [{ type: 'text', data: { textContent: 'hi' } }],
    };
    const midA2: ForwardRecordWire = { ...midA1, msgId: '11', sendTime: 1700000001 };
    const midB: ForwardRecordWire = {
      ...midA1,
      msgId: '12',
      sendTime: 1700000002,
      sendMemberName: '乙',
    };
    expect(positions(midA1, midA2, midB)).toEqual(['first', 'last', undefined]);

    // 二级全脱敏：强制禁用连续分组，每条保留独立消息头
    const full1: ForwardRecordWire = {
      msgId: '20',
      sendTime: 1700000000,
      sendNick: PLACEHOLDER_FORWARD_NICK,
      senderSanitization: 'full',
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      elements: [{ type: 'text', data: { textContent: 'a' } }],
    };
    const full2: ForwardRecordWire = { ...full1, msgId: '21', sendTime: 1700000001 };
    expect(positions(full1, full2)).toEqual([undefined, undefined]);
  });

  it('展示名支持 sendMemberName 回退且绝不泄露官方占位发送者号', () => {
    expect(
      forwardSenderName({
        msgId: '1',
        sendNick: '',
        sendMemberName: '群名片甲',
        senderSanitization: 'identity',
        elements: [],
      }),
    ).toBe('群名片甲');

    expect(
      forwardSenderName({
        msgId: '2',
        senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        sendNick: '',
        elements: [],
      }),
    ).toBe(PLACEHOLDER_FORWARD_NICK);

    expect(
      forwardSenderAvatar({
        msgId: '3',
        senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
        elements: [],
      }),
    ).toBeNull();

    expect(
      forwardAuthorIsSelf(
        {
          msgId: '4',
          senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
          senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
          elements: [],
        },
        {
          id: 'self',
          uid: PLACEHOLDER_FORWARD_SENDER_UID,
          identityLabel: 'QQ',
          identityValue: PLACEHOLDER_FORWARD_SENDER_UIN,
          username: 'self',
          displayName: '我',
          avatarUrl: null,
        },
      ),
    ).toBe(false);
  });
});

describe('Q1 回复预览与占位发送者防护', () => {
  it('origSenderDisplay 忽略官方占位发送者号与 UID', () => {
    expect(
      origSenderDisplay({
        origSenderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
        origSenderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      }),
    ).toBeNull();
    expect(
      origSenderDisplay({
        origSenderDisplayName: PLACEHOLDER_FORWARD_SENDER_UIN,
        origSenderNick: '真实昵称',
      }),
    ).toBe('真实昵称');
    expect(origSenderDisplay({ origSenderUin: 123456 })).toBe('123456');
  });

  it('chooseReplySource 忽略查询侧与候选侧的官方占位身份', () => {
    const candidates = [
      {
        id: 'real-row',
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
        sendTime: 1700000000,
      },
      {
        id: 'other-row',
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
        sendTime: 1700000099,
      },
    ];
    // 真实引用的 origSenderUid 与脱敏候选行不产生误冲突，回退按时间精准匹配
    expect(
      chooseReplySource(
        candidates,
        { origSenderUid: 'u_real_author', origSenderUin: 123456, origMsgTime: 1700000000 },
        (row) => row,
      )?.id,
    ).toBe('real-row');
    // 查询侧本身为占位号时，也不会把两个不同时间的候选误判为同发送者
    expect(
      chooseReplySource(
        candidates,
        { origSenderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN), origMsgTime: 1700000099 },
        (row) => row,
      )?.id,
    ).toBe('other-row');
  });
});

describe('Q1 选中分析匿名桶、意图输入与顶部提示', () => {
  it('二级脱敏单列匿名桶，AI 意图分析不把多条二级脱敏混为同一发言人', () => {
    const entries = forwardEntries(
      {
        id: 7,
        records: [
          {
            msgId: '1',
            sendTime: 1700000000,
            sendNick: '甲',
            senderSanitization: 'identity',
            senderAvatarKey: 'enc-a',
            elements: [{ type: 'text', data: { textContent: '你好' } }],
          },
          {
            msgId: '2',
            sendTime: 1700000005,
            sendNick: PLACEHOLDER_FORWARD_NICK,
            senderSanitization: 'full',
            elements: [{ type: 'text', data: { textContent: '匿名消息1' } }],
          },
          {
            msgId: '3',
            sendTime: 1700000010,
            sendNick: PLACEHOLDER_FORWARD_NICK,
            senderSanitization: 'full',
            elements: [{ type: 'text', data: { textContent: '匿名消息2' } }],
          },
        ],
      },
      true,
    );

    const summary = summarizeForwardSelection(entries);
    expect(summary.people).toHaveLength(1);
    expect(summary.people[0]?.[1]).toEqual({ name: '甲', uin: '', count: 1 });
    expect(summary.anonymousCount).toBe(2);

    // AI 意图输入必须给每条 full 脱敏消息分配不同 sender 键
    const intent1 = forwardIntentInput(entries[1]!);
    const intent2 = forwardIntentInput(entries[2]!);
    expect(intent1.sender).not.toBe(intent2.sender);
    expect(forwardSenderKey(entries[1]!)).not.toBe(forwardSenderKey(entries[2]!));
    expect(forwardSanitizationNotice(entries)).toBe('QQ 已隐藏部分消息的发送者信息');
  });

  it('顶部提示区分一级零横幅、二级全员与二级部分', () => {
    const l1Only = forwardEntries(
      {
        id: 1,
        records: [
          {
            msgId: '1',
            sendTime: 1700000000,
            sendNick: '甲',
            senderSanitization: 'identity',
            senderAvatarKey: 'enc-a',
            elements: [{ type: 'text', data: { textContent: 'hi' } }],
          },
        ],
      },
      false,
    );
    expect(forwardSanitizationNotice(l1Only)).toBeNull();

    const fullAllWithGrayTip = forwardEntries(
      {
        id: 2,
        records: [
          {
            msgId: '1',
            sendTime: 1700000000,
            sendNick: PLACEHOLDER_FORWARD_NICK,
            senderSanitization: 'full',
            elements: [{ type: 'text', data: { textContent: 'a' } }],
          },
          {
            msgId: '2',
            sendTime: 1700000001,
            elements: [{ type: 'grayTipXml', data: {} }],
          },
        ],
      },
      false,
    );
    expect(forwardSanitizationNotice(fullAllWithGrayTip)).toBe('QQ 已隐藏此聊天记录中的发送者信息');
  });

  it('ForwardSelectionAnalysis 渲染中性匿名行且不混入发言排行', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const entries = forwardEntries(
      {
        id: 9,
        records: [
          {
            msgId: '1',
            sendTime: 1700000000,
            senderUin: '10002',
            sendNick: '张三',
            elements: [{ type: 'text', data: { textContent: '1' } }],
          },
          {
            msgId: '2',
            sendTime: 1700000005,
            sendNick: PLACEHOLDER_FORWARD_NICK,
            senderSanitization: 'full',
            elements: [{ type: 'text', data: { textContent: '2' } }],
          },
          {
            msgId: '3',
            sendTime: 1700000010,
            sendNick: PLACEHOLDER_FORWARD_NICK,
            senderSanitization: 'full',
            elements: [{ type: 'text', data: { textContent: '3' } }],
          },
        ],
      },
      false,
    );
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(h(ForwardSelectionAnalysis, { entries, onClose: () => {} })),
      );
      const rankItems = document.querySelectorAll('.weq-forward-analysis-rank > li');
      expect(rankItems).toHaveLength(1);
      expect(rankItems[0]?.textContent).toContain('张三');
      const anonRow = document.querySelector('.weq-forward-analysis-anonymous');
      expect(anonRow?.textContent).toBe('另有 2 条发送者已脱敏消息，无法区分发言人');
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe('Q1 名片与 QQ 秀防护、顶部低干扰提示及合成预览文案', () => {
  it('ForwardWindowContent 对脱敏与占位节点禁用名片点击且不调用 useChatQqShow(1094950020)', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    useForwardStore.setState({ windows: [], seq: 0, zTop: 1000 });
    const openProfile = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          h(ProfileNavigationContext.Provider, { value: openProfile }, h(ForwardWindowHost)),
        ),
      );
      await act(async () =>
        openForwardWindow({
          title: '脱敏转发',
          kind: 'group',
          conv: '12345',
          msgId: '100',
          records: [
            {
              msgId: '1',
              sendTime: 1700000000,
              sendNick: PLACEHOLDER_FORWARD_NICK,
              senderSanitization: 'full',
              elements: [{ type: 'text', data: { textContent: '全脱敏' } }],
            },
            {
              msgId: '2',
              sendTime: 1700000001,
              senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
              senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
              sendNick: '',
              sendMemberName: '仅40090名称',
              elements: [{ type: 'text', data: { textContent: '未剥离占位兜底' } }],
            },
          ],
        }),
      );
      await act(async () => vi.dynamicImportSettled());

      const dialog = document.querySelector('[role="dialog"]')!;
      const notice = dialog.querySelector('.weq-forward-sanitization-notice');
      expect(notice?.textContent).toBe('QQ 已隐藏部分消息的发送者信息');
      expect(dialog.querySelectorAll('.message-avatar-button')).toHaveLength(0);
      expect(dialog.textContent).toContain('仅40090名称');
      expect(dialog.textContent).not.toContain(PLACEHOLDER_FORWARD_SENDER_UIN);
      const calledUins = useChatQqShowSpy.mock.calls.map((args) => args[0]);
      expect(calledUins).not.toContain(PLACEHOLDER_FORWARD_SENDER_UIN);

      // forwardMessage 也不应把占位号放入 sender.identityValue
      const [firstEntry, secondEntry] = forwardEntries(
        {
          id: 1,
          records: useForwardStore.getState().windows[0]!.records,
        },
        false,
      );
      expect(
        forwardMessage({ id: 1, rootMsgId: '100', kind: 'group', conv: '12345' }, firstEntry!)
          .sender?.identityValue,
      ).toBe('');
      expect(
        forwardMessage({ id: 1, rootMsgId: '100', kind: 'group', conv: '12345' }, secondEntry!)
          .sender?.identityValue,
      ).toBe('');

      // 另开一个仅一级脱敏（'identity'）的窗口：零横幅、零名片按钮
      await act(async () =>
        openForwardWindow({
          title: '一级脱敏转发',
          kind: 'group',
          conv: '12345',
          msgId: '101',
          records: [
            {
              msgId: '3',
              sendTime: 1700000010,
              sendNick: '某群友',
              senderSanitization: 'identity',
              senderAvatarKey: 'enc-real-1',
              elements: [{ type: 'text', data: { textContent: '仅一级脱敏' } }],
            },
          ],
        }),
      );
      const dialogs = document.querySelectorAll('[role="dialog"]');
      expect(dialogs).toHaveLength(2);
      expect(dialogs[1]?.querySelector('.weq-forward-sanitization-notice')).toBeNull();
      expect(dialogs[1]?.querySelectorAll('.message-avatar-button')).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      acceptPreferences({ revision: 3, values: {}, records: {} }, false);
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('MergeForwardComposer 预览行空发送者统一展示「QQ用户」而非「未知用户」', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          h(MergeForwardComposer, {
            draft: {
              id: 'draft-1',
              title: '聊天记录',
              updatedAt: 1700000000,
              nodes: [
                {
                  id: 'n1',
                  time: 1700000000,
                  sender: { name: '', uin: '' },
                  segs: [{ t: 'text', id: 's1', text: '测试内容' }],
                },
              ],
            },
            onChange: () => {},
            self: { uin: '10001', name: '我' },
            senderMode: 'global',
            readOnly: true,
          }),
        ),
      );
      const nameEl = host.querySelector('.message-name');
      expect(nameEl?.textContent).toBe('QQ用户');
      expect(host.textContent).not.toContain('未知用户');
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe('Q1 消息详情元数据补录与占位值注释', () => {
  it('补录 40090/40094/40030、发送者身份脱敏状态，并标注官方占位值', () => {
    const baseRecord: MessageRecordFields = {
      table: 'group_msg_table',
      columns: {},
      elements: [],
      cache: [],
    };
    expect(messageRecordField('40090', '群名片甲', baseRecord)).toEqual({
      name: '当时称呼',
      display: '群名片甲',
    });
    expect(messageRecordField('40094', '技术交流群', baseRecord)).toEqual({
      name: '对端名称',
      display: '技术交流群',
    });
    expect(
      messageRecordField('40021', PLACEHOLDER_FORWARD_GROUP_PEER, baseRecord).display,
    ).toContain('占位群号');
    expect(
      messageRecordField('40030', PLACEHOLDER_FORWARD_GROUP_PEER, baseRecord).display,
    ).toContain('占位群号');
    expect(
      messageRecordField('40033', PLACEHOLDER_FORWARD_SENDER_UIN, baseRecord).display,
    ).toContain('占位 QQ 号');
    expect(
      messageRecordField('40030', PLACEHOLDER_FORWARD_SENDER_UIN, baseRecord).display,
    ).toContain('占位 QQ 号');
    expect(
      messageRecordField('40020', PLACEHOLDER_FORWARD_SENDER_UID, baseRecord).display,
    ).toContain('占位 UID');

    const snapshotFieldsObj = snapshotRecordFields({
      sendMemberName: '当时群名片',
      peerName: '某群',
      targetUin: PLACEHOLDER_FORWARD_GROUP_PEER,
      senderSanitization: 'full',
    });
    expect(messageSnapshotField('sendMemberName', '当时群名片', snapshotFieldsObj)).toEqual({
      name: '当时称呼',
      display: '当时群名片',
    });
    expect(messageSnapshotField('peerName', '某群', snapshotFieldsObj)).toEqual({
      name: '对端名称',
      display: '某群',
    });
    expect(
      messageSnapshotField('targetUin', PLACEHOLDER_FORWARD_GROUP_PEER, snapshotFieldsObj).display,
    ).toContain('占位群号');
    expect(messageSnapshotField('senderSanitization', 'full', snapshotFieldsObj)).toMatchObject({
      name: '发送者身份',
    });
    expect(
      messageSnapshotField('senderSanitization', 'identity', snapshotFieldsObj).display,
    ).toContain('一级脱敏');
    expect(messageSnapshotSanitizationHint(snapshotFieldsObj)).toBeNull();

    const rawPlaceholderSnapshot = snapshotRecordFields({
      senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
    });
    expect(messageSnapshotSanitizationHint(rawPlaceholderSnapshot)).toMatchObject({
      name: '发送者身份',
    });
  });
});
