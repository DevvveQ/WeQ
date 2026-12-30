import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
} from '@weq/codec';
import { preferenceDefaults, validatePreferencePatch } from '@weq/service/client-preferences';
import { CLIENT_SETTING_FIELDS, settingDefinition } from '@weq/service/settings-catalog';
import type { ForwardSupplementMeta } from '@weq/service';
import { acceptPreferences, preferenceValue } from '../src/renderer/src/lib/clientPreferences';
import {
  forwardSupplementRemoveParams,
  forwardSupplementSenderDisplayName,
  forwardSupplementStatusTitle,
  isForwardSupplementSenderProtected,
} from '../src/renderer/src/lib/forwardSupplementUi';
import { messageSender, senderUinsWithoutUid } from '../src/renderer/src/lib/messageSender';
import {
  messageBatchBlockReason,
  reviewMessageBatch,
} from '../src/renderer/src/lib/messageBatchAction';
import { messageDetailsTarget } from '../src/renderer/src/lib/messageDetailsTarget';
import {
  quoteBlockReason,
  quoteFromMessage,
} from '../src/renderer/src/im-template/template/composerQuote.shared';
import {
  messageToTemplate,
  toMessageWire,
} from '../src/renderer/src/views/workspace/messageProjection';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import { MessageStickyAvatar } from '../src/renderer/src/im-template/template/messageBubble';
import { MessageContextMenu } from '../src/renderer/src/im-template/template/messageContextMenu';
import { messageGroups } from '../src/renderer/src/im-template/template/chatTimelineModel';
import type {
  Conversation,
  GroupMember,
  Message,
  User,
} from '../src/renderer/src/im-template/template/types';
import { MessageDisplayOptions } from '../src/renderer/src/components/settings/MessageDisplayOptions';
import {
  findSettingElement,
  revealSetting,
} from '../src/renderer/src/components/settings/searchTarget';
import { searchAppEntries } from '../src/renderer/src/components/search/appSearchCatalog';
import { ChatQqShowEnabledContext } from '../src/renderer/src/lib/chatQqShow';

let prefRevision = 100;
const patchPreferenceSpy = vi.fn(async (patch: Record<string, unknown>) => ({
  revision: ++prefRevision,
  values: { ...patch },
  records: {},
}));
const useChatQqShowSpy = vi.fn(() => undefined);

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    clientState: {
      patch: {
        mutate: (patch: Record<string, unknown>) => patchPreferenceSpy(patch),
      },
    },
    account: {},
  },
  trpc: {
    bootstrap: {
      getSettings: {
        useQuery: () => ({
          data: {
            showMessageBubble: true,
            showMessageFont: true,
            showAvatarPendant: true,
            showMessageDate: 'off',
            showMessageTime: 'always',
            showMessageSeq: 'hover',
            showMessageRoaming: 'hover',
            showMessageDevice: 'always',
            showChatQqShow: true,
            chatQqShowRefreshMinutes: 5,
          },
        }),
      },
    },
  },
}));

vi.mock('../src/renderer/src/lib/chatQqShow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/src/lib/chatQqShow')>();
  return {
    ...actual,
    useChatQqShow: (...args: unknown[]) => useChatQqShowSpy(...(args as [])),
  };
});

vi.mock('../src/renderer/src/components/settings/QqShowSettings', () => ({
  QqShowSettings: () => null,
}));

vi.mock('../src/renderer/src/hooks/useMsgDecoration', () => ({
  useMsgDecoration: () => ({}),
}));

vi.mock('../src/renderer/src/hooks/useBubbleFontFx', () => ({
  useBubbleFontFx: () => undefined,
}));

const selfUser: User = {
  id: 'self:10001',
  uid: 'u_self_10001',
  uin: '10001',
  identityLabel: 'QQ',
  identityValue: '10001',
  username: '10001',
  displayName: '我自己',
  avatarUrl: null,
};

const groupMember: GroupMember = {
  id: 'u_real_20002',
  uid: 'u_real_20002',
  uin: '20002',
  identityLabel: 'QQ',
  identityValue: '20002',
  username: '20002',
  displayName: '群友小张',
  card: '群友小张',
  nick: '小张',
  avatarUrl: null,
  role: 'member',
};

const groupConversation: Conversation = {
  id: '987654321',
  type: 'group',
  unreadCount: 0,
  lastMessageAt: '2026-12-30T10:00:00.000Z',
  lastMessagePreview: '',
  group: {
    id: '987654321',
    identityLabel: '群号',
    identityValue: '987654321',
    name: '测试群',
    avatarUrl: null,
    memberCount: 10,
    announcement: null,
    role: 'owner',
  },
  members: [groupMember],
};

const directConversation: Conversation = {
  id: 'u_peer_30003',
  type: 'direct',
  unreadCount: 0,
  lastMessageAt: '2026-12-30T10:00:00.000Z',
  lastMessagePreview: '',
  otherUser: {
    id: 'u_peer_30003',
    uid: 'u_peer_30003',
    uin: '30003',
    identityLabel: 'QQ',
    identityValue: '30003',
    username: '30003',
    displayName: '好友小李',
    avatarUrl: null,
  },
  group: null,
  members: [],
};

function makeSupplementMeta(overrides: Partial<ForwardSupplementMeta> = {}): ForwardSupplementMeta {
  return {
    sourceForwardMsgId: '777777',
    sourceForwardKind: 'group',
    sourceForwardConvId: '987654321',
    supplementedAt: 1767091200000,
    sanitizationLevel: 'identity',
    supplementKey: 'group:987654321:seq:42',
    senderName: '原转发群友',
    sendNick: '原转发群友',
    ...overrides,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  patchPreferenceSpy.mockClear();
  useChatQqShowSpy.mockClear();
  acceptPreferences({ revision: ++prefRevision, values: {}, records: {} }, false);
  vi.unstubAllGlobals();
});

describe('设置页「外观 → 消息显示」showForwardOmittedContext 开关与目录一致性', () => {
  it('目录注册、搜索跳转、分区归属与默认值保持一致', () => {
    expect(preferenceDefaults.showForwardOmittedContext).toBe(false);
    expect(() => validatePreferencePatch({ showForwardOmittedContext: true })).not.toThrow();
    expect(() => validatePreferencePatch({ showForwardOmittedContext: '1' })).toThrow();

    const definition = settingDefinition('show-forward-omitted-context');
    expect(definition.label).toBe('合并转发中显示被省略的本地上下文');
    expect(definition.section).toBe('message-content');

    const field = CLIENT_SETTING_FIELDS.find((entry) => entry.key === 'showForwardOmittedContext');
    expect(field).toMatchObject({
      card: 'message-content',
      settingId: 'show-forward-omitted-context',
      label: '合并转发中显示被省略的本地上下文',
    });

    for (const keyword of ['合并转发中显示被省略的本地上下文', '省略上下文']) {
      expect(
        searchAppEntries(keyword).some(
          (entry) =>
            entry.target.kind === 'setting' &&
            entry.target.section === 'message-content' &&
            entry.target.settingId === 'show-forward-omitted-context',
        ),
      ).toBe(true);
    }
  });

  it('MessageDisplayOptions 渲染开关、支持高亮定位且点击即选即存', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    acceptPreferences({ revision: ++prefRevision, values: {}, records: {} }, false);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(h(MessageDisplayOptions)));

      const row = host.querySelector<HTMLElement>(
        '[data-setting-id="show-forward-omitted-context"]',
      );
      expect(row).not.toBeNull();
      expect(row?.querySelector('.weq-set-row-label')?.textContent).toBe(
        '合并转发中显示被省略的本地上下文',
      );
      expect(row?.querySelector('.weq-set-row-desc')?.textContent).toContain(
        '打开命中本机来源的合并转发时，默认显示相邻消息间被省略的本地记录折叠条，仅本地只读查看',
      );
      expect(findSettingElement(host, { settingId: 'show-forward-omitted-context' })).toBe(row);

      const cleanupHighlight = revealSetting(host, {
        settingId: 'show-forward-omitted-context',
      });
      expect(row?.dataset.searchHighlight).toBe('true');
      cleanupHighlight();
      expect(row?.hasAttribute('data-search-highlight')).toBe(false);

      const toggle = row?.querySelector<HTMLButtonElement>('button[role="switch"]');
      expect(toggle).not.toBeNull();
      expect(toggle?.getAttribute('aria-checked')).toBe('false');
      expect(preferenceValue('showForwardOmittedContext')).toBe(false);

      await act(async () => {
        toggle?.click();
      });

      expect(patchPreferenceSpy).toHaveBeenCalledWith({ showForwardOmittedContext: true });
      expect(preferenceValue('showForwardOmittedContext')).toBe(true);
      expect(toggle?.getAttribute('aria-checked')).toBe('true');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe('主聊天流合并转发补全投影渲染、脱敏名片防护与移除交互', () => {
  it('状态与生命周期行渲染「来自合并转发补全」与脱敏提示，点击「移除」触发回调并生成正确参数', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const meta = makeSupplementMeta({
      sanitizationLevel: 'full',
      supplementKey: 'group:987654321:seq:88',
      senderName: PLACEHOLDER_FORWARD_NICK,
      sendNick: PLACEHOLDER_FORWARD_NICK,
    });
    const wire = toMessageWire({
      msgId: '-900000000000000088',
      msgSeq: '88',
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
      sendTime: '1767091200',
      elements: [{ type: 'text', data: { textContent: '绝版缺失消息正文' } }],
      forwardSupplement: meta,
      senderName: PLACEHOLDER_FORWARD_NICK,
    });
    const message = messageToTemplate(
      wire,
      groupConversation,
      selfUser,
      new Map([[groupMember.id, groupMember]]),
    );

    expect(message.forwardSupplement).toEqual(meta);
    expect(message.senderName).toBe(PLACEHOLDER_FORWARD_NICK);
    expect(forwardSupplementRemoveParams(message, groupConversation)).toEqual({
      mode: 'single',
      kind: 'group',
      convId: '987654321',
      supplementKey: 'group:987654321:seq:88',
    });

    const onRemove = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          h(MessageRow, {
            message,
            conversation: groupConversation,
            user: selfUser,
            onRemoveForwardSupplement: onRemove,
          }),
        ),
      );

      const lifecycleRow = host.querySelector('.weq-msg-lifecycle-row');
      expect(lifecycleRow).not.toBeNull();
      const tag = lifecycleRow?.querySelector('.weq-msg-status-tag.weq-msg-forward-supplement-tag');
      expect(tag?.textContent).toContain('来自合并转发补全');
      expect(tag?.getAttribute('title')).toContain('已按原转发脱敏');
      expect(tag?.getAttribute('data-sanitization-level')).toBe('full');

      const removeButton = lifecycleRow?.querySelector<HTMLButtonElement>(
        '.weq-msg-status-action.weq-msg-remove-supplement',
      );
      expect(removeButton?.textContent).toContain('移除');

      await act(async () => {
        removeButton?.click();
      });
      expect(onRemove).toHaveBeenCalledTimes(1);
      expect(onRemove).toHaveBeenCalledWith(message);

      // 多选模式下隐藏行内移除按钮，避免干扰整行选择
      await act(async () =>
        root.render(
          h(MessageRow, {
            message,
            conversation: groupConversation,
            user: selfUser,
            selectionMode: true,
            onRemoveForwardSupplement: onRemove,
          }),
        ),
      );
      expect(host.querySelector('.weq-msg-remove-supplement')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }

    // 私聊移除参数使用对端 uid 作为 convId
    const c2cMeta = makeSupplementMeta({
      sourceForwardKind: 'c2c',
      supplementKey: 'c2c:u_peer_30003:client:55:time:1767091200',
      sanitizationLevel: 'none',
    });
    expect(
      forwardSupplementRemoveParams({ forwardSupplement: c2cMeta }, directConversation),
    ).toEqual({
      mode: 'single',
      kind: 'c2c',
      convId: 'u_peer_30003',
      supplementKey: 'c2c:u_peer_30003:client:55:time:1767091200',
    });
    expect(forwardSupplementStatusTitle(c2cMeta)).toContain('不修改 QQ 原库');
  });

  it('脱敏或占位发送者优先展示 msg.senderName、禁用头像名片点击与 QQ 秀拉取，且全脱敏禁止连续分组', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const metaIdentity = makeSupplementMeta({
      sanitizationLevel: 'identity',
      supplementKey: 'group:987654321:seq:90',
      senderName: '转发快照昵称',
      avatarEncryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
      avatarUrl: 'http://qh.qlogo.cn/g?b=oidb&ek=placeholder&s=40',
    });
    const sanitizedWire = toMessageWire({
      msgId: '-900000000000000090',
      msgSeq: '90',
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
      sendTime: '1767091200',
      elements: [{ type: 'text', data: { textContent: '一级脱敏补全消息' } }],
      forwardSupplement: metaIdentity,
      senderName: '转发快照昵称',
    });
    // 未脱敏标记但缺失发送者身份也应受保护
    const emptySenderWire = toMessageWire({
      msgId: '-900000000000000091',
      msgSeq: '91',
      senderUid: '',
      senderUin: '0',
      sendTime: '1767091201',
      elements: [{ type: 'text', data: { textContent: '空身份补全消息' } }],
      forwardSupplement: makeSupplementMeta({
        sanitizationLevel: 'none',
        supplementKey: 'group:987654321:seq:91',
        senderName: '无号快照名',
      }),
      senderName: '无号快照名',
    });
    // 即使 sanitizationLevel === 'none'，命中官方占位号同样受保护
    const placeholderLeakWire = toMessageWire({
      msgId: '-900000000000000092',
      msgSeq: '92',
      senderUid: '',
      senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
      sendTime: '1767091202',
      elements: [{ type: 'text', data: { textContent: '占位号兜底保护' } }],
      forwardSupplement: makeSupplementMeta({
        sanitizationLevel: 'none',
        supplementKey: 'group:987654321:seq:92',
        senderName: '兜底展示名',
      }),
      senderName: '兜底展示名',
    });

    expect(isForwardSupplementSenderProtected(sanitizedWire)).toBe(true);
    expect(isForwardSupplementSenderProtected(emptySenderWire)).toBe(true);
    expect(isForwardSupplementSenderProtected(placeholderLeakWire)).toBe(true);
    expect(forwardSupplementSenderDisplayName(sanitizedWire)).toBe('转发快照昵称');
    expect(senderUinsWithoutUid([sanitizedWire, emptySenderWire, placeholderLeakWire])).toEqual([]);

    const resolvedSanitized = messageSender(sanitizedWire, groupConversation, selfUser);
    expect(resolvedSanitized.displayName).toBe('转发快照昵称');
    expect(resolvedSanitized.identityValue).toBe('');
    expect(resolvedSanitized.uin).toBeUndefined();
    expect(resolvedSanitized.avatarUrl).toBeNull();

    // 私聊中脱敏补全消息绝不错误套用对方真实账号与头像
    const directSanitized = messageSender(sanitizedWire, directConversation, selfUser);
    expect(directSanitized.displayName).toBe('转发快照昵称');
    expect(directSanitized.identityValue).toBe('');
    expect(directSanitized.id).not.toBe(directConversation.otherUser.id);

    const sanitizedMessage = messageToTemplate(sanitizedWire, groupConversation, selfUser);
    const onAvatarClick = vi.fn();
    const onAvatarContextMenu = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          h(
            ChatQqShowEnabledContext.Provider,
            { value: true },
            h(
              'div',
              null,
              h(MessageRow, {
                message: sanitizedMessage,
                conversation: groupConversation,
                user: selfUser,
                onAvatarClick,
                onAvatarContextMenu,
                profileTarget: { kind: 'direct', user: groupMember },
              }),
              h(MessageStickyAvatar, {
                message: sanitizedMessage,
                conversation: groupConversation,
                sender: sanitizedMessage.sender!,
                mine: false,
                senderName: '转发快照昵称',
                senderAvatarUrl: null,
                senderSeed: '',
                onAvatarClick,
                onAvatarContextMenu,
              }),
            ),
          ),
        ),
      );

      expect(host.querySelectorAll('.message-avatar-button')).toHaveLength(0);
      expect(host.textContent).toContain('转发快照昵称');
      expect(host.textContent).not.toContain(PLACEHOLDER_FORWARD_SENDER_UIN);
      // 所有调用中：既未传入占位号，也显式关闭了 QQ 秀
      for (const call of useChatQqShowSpy.mock.calls) {
        expect(call[0]).not.toBe(PLACEHOLDER_FORWARD_SENDER_UIN);
        expect(call[1]).toBe(false);
      }

      // 未脱敏且携带真实身份的补全消息保留正常名片点击与成员解析，但仍一律禁用 QQ 秀
      useChatQqShowSpy.mockClear();
      const verifiedWire = toMessageWire({
        msgId: '-900000000000000093',
        msgSeq: '93',
        senderUid: groupMember.id,
        senderUin: groupMember.uin!,
        sendTime: '1767091203',
        elements: [{ type: 'text', data: { textContent: '未脱敏补全消息' } }],
        forwardSupplement: makeSupplementMeta({
          sanitizationLevel: 'none',
          supplementKey: 'group:987654321:seq:93',
          senderName: '旧名',
        }),
        senderName: '旧名',
      });
      const verifiedMessage = messageToTemplate(
        verifiedWire,
        groupConversation,
        selfUser,
        new Map([[groupMember.id, groupMember]]),
      );
      expect(isForwardSupplementSenderProtected(verifiedMessage)).toBe(false);
      expect(verifiedMessage.sender?.displayName).toBe('群友小张');
      await act(async () =>
        root.render(
          h(
            ChatQqShowEnabledContext.Provider,
            { value: true },
            h(
              'div',
              null,
              h(MessageRow, {
                message: verifiedMessage,
                conversation: groupConversation,
                user: selfUser,
                onAvatarClick,
              }),
              h(MessageStickyAvatar, {
                message: verifiedMessage,
                conversation: groupConversation,
                sender: verifiedMessage.sender!,
                mine: false,
                senderName: '群友小张',
                senderAvatarUrl: null,
                senderSeed: verifiedMessage.senderId,
                onAvatarClick,
              }),
            ),
          ),
        ),
      );
      expect(host.querySelectorAll('.message-avatar-button')).toHaveLength(2);
      expect(useChatQqShowSpy.mock.calls.length).toBeGreaterThan(0);
      for (const call of useChatQqShowSpy.mock.calls) {
        expect(call[1]).toBe(false);
      }
    } finally {
      act(() => root.unmount());
      host.remove();
    }

    // 连续两条二级全脱敏补全消息禁止合并为连续发言组
    const fullA = messageToTemplate(
      toMessageWire({
        msgId: '-900000000000000101',
        msgSeq: '101',
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
        sendTime: '1767091200',
        elements: [{ type: 'text', data: { textContent: '甲说' } }],
        forwardSupplement: makeSupplementMeta({
          sanitizationLevel: 'full',
          supplementKey: 'group:987654321:seq:101',
          senderName: PLACEHOLDER_FORWARD_NICK,
        }),
        senderName: PLACEHOLDER_FORWARD_NICK,
      }),
      groupConversation,
      selfUser,
    );
    const fullB = messageToTemplate(
      toMessageWire({
        msgId: '-900000000000000102',
        msgSeq: '102',
        senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
        senderUin: PLACEHOLDER_FORWARD_SENDER_UIN,
        sendTime: '1767091205',
        elements: [{ type: 'text', data: { textContent: '乙说' } }],
        forwardSupplement: makeSupplementMeta({
          sanitizationLevel: 'full',
          supplementKey: 'group:987654321:seq:102',
          senderName: PLACEHOLDER_FORWARD_NICK,
        }),
        senderName: PLACEHOLDER_FORWARD_NICK,
      }),
      groupConversation,
      selfUser,
    );
    expect(
      messageGroups([fullA, fullB], {
        standalone: () => false,
        breakBefore: () => false,
      }),
    ).toEqual([undefined, undefined]);
  });

  it('补全消息禁止原库删除/在线撤回/导出，右键菜单展示「移除合并转发补全」并触发移除回调', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const supplementMsg: Message = messageToTemplate(
      toMessageWire({
        msgId: '-900000000000000201',
        msgSeq: '201',
        senderUid: selfUser.uid!,
        senderUin: selfUser.uin!,
        sendTime: '1767091200',
        elements: [{ type: 'text', data: { textContent: '我自己的补全消息' } }],
        forwardSupplement: makeSupplementMeta({
          sanitizationLevel: 'none',
          supplementKey: 'group:987654321:seq:201',
        }),
      }),
      groupConversation,
      selfUser,
    );

    expect(messageBatchBlockReason(supplementMsg, 'recall')).toContain('无法撤回');
    expect(messageBatchBlockReason(supplementMsg, 'delete')).toContain('移除合并转发补全');
    expect(messageBatchBlockReason(supplementMsg, 'restore')).not.toBeNull();
    expect(messageBatchBlockReason(supplementMsg, 'export')).not.toBeNull();
    expect(messageBatchBlockReason(supplementMsg, 'analysis')).not.toBeNull();

    // P1 #3：查看详情与引用回复必须拦截补全消息（即使带正群聊 msgSeq 与真实账号）
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' };
    expect(messageDetailsTarget(binding, groupConversation, supplementMsg)).toBeUndefined();
    const normalGroupMsg = messageToTemplate(
      toMessageWire({
        msgId: '765432100',
        msgSeq: '202',
        senderUid: selfUser.uid!,
        senderUin: selfUser.uin!,
        sendTime: '1767091201',
        elements: [{ type: 'text', data: { textContent: '普通本地消息' } }],
      }),
      groupConversation,
      selfUser,
    );
    expect(messageDetailsTarget(binding, groupConversation, normalGroupMsg)).toMatchObject({
      kind: 'group',
      conv: '987654321',
      msgId: '765432100',
    });

    expect(quoteBlockReason(supplementMsg)).toBe('合并转发补全消息不支持引用回复');
    expect(quoteFromMessage(supplementMsg, 'group')).toBeNull();
    expect(quoteBlockReason(normalGroupMsg)).toBeNull();

    const deleteReview = reviewMessageBatch([supplementMsg], 'delete');
    expect(deleteReview.groups).toHaveLength(1);
    expect(deleteReview.groups[0]?.label).toBe('合并转发补全消息');
    expect(deleteReview.groups[0]?.include).toBeUndefined();

    const onRemoveSupplement = vi.fn();
    const onReply = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          h(MessageContextMenu, {
            state: { message: supplementMsg, x: 40, y: 40 },
            conversation: groupConversation,
            onCopy: vi.fn(),
            onReply,
            replyBlockedReason: quoteBlockReason(supplementMsg),
            onRemoveForwardSupplement: onRemoveSupplement,
          }),
        ),
      );

      const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      const labels = items.map((item) => item.textContent?.trim() ?? '');
      expect(labels).toContain('移除合并转发补全');
      expect(labels).not.toContain('撤回');
      expect(labels).not.toContain('本地删除');
      expect(labels).not.toContain('查看详情');

      const replyItem = items.find((item) => item.textContent?.trim() === '引用');
      expect(replyItem?.getAttribute('aria-disabled')).toBe('true');
      expect(replyItem?.getAttribute('title')).toBe('合并转发补全消息不支持引用回复');
      await act(async () => {
        replyItem?.click();
      });
      expect(onReply).not.toHaveBeenCalled();

      const removeItem = items.find((item) => item.textContent?.includes('移除合并转发补全'));
      await act(async () => {
        removeItem?.click();
      });
      expect(onRemoveSupplement).toHaveBeenCalledTimes(1);
      expect(onRemoveSupplement).toHaveBeenCalledWith(supplementMsg);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
