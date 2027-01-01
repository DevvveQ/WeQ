import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MessageBubble,
  MessageStickyAvatar,
} from '../src/renderer/src/im-template/template/messageBubble';
import { ChatTimeline } from '../src/renderer/src/im-template/template/chatTimeline';
import { COLLAPSE_LONG_MESSAGE_THRESHOLD_PX } from '../src/renderer/src/im-template/template/messageBubble.shared';
import { qqMessageRenderer } from '../src/renderer/src/components/QqMessageContent.shared';
import {
  ShowMessageSeqContext,
  ShowMessageTimeContext,
  ShowMessageTimeSecondsContext,
} from '../src/renderer/src/components/MessageProvenance.shared';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import { resolveSenderColorIndex } from '../src/renderer/src/lib/senderColor';
import { buildScrollPreviewPlan } from '../src/renderer/src/im-template/template/chatTimelineModel';
import type {
  Conversation,
  GroupMember,
  Message,
  User,
} from '../src/renderer/src/im-template/template/types';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isLoading: false });
        return proxy();
      },
    });
  return { trpc: proxy(), client: proxy() };
});

let prefRevision = 300;
const mounted: Array<{ host: HTMLDivElement; root: Root }> = [];

function setPreferences(values: Record<string, unknown>) {
  prefRevision += 1;
  acceptPreferences(
    {
      revision: prefRevision,
      values: values as never,
      records: {},
    },
    false,
  );
}

function makeGroupConversation(self: User): {
  conversation: Conversation;
  other: User & Partial<GroupMember>;
} {
  const other: User & Partial<GroupMember> = {
    id: 'u_member_other',
    uid: 'u_member_other',
    uin: '200001',
    identityLabel: 'QQ',
    identityValue: '200001',
    username: 'other',
    displayName: '林深',
    avatarUrl: null,
    role: 'admin',
    memberLevel: 42,
    customTitle: '架构师',
  };
  const conversation: Conversation = {
    id: '90001',
    type: 'group',
    updatedAt: '2026-04-01T12:00:00.000Z',
    group: {
      id: '90001',
      identityLabel: '群号',
      identityValue: '90001',
      name: '测试群',
      avatarUrl: null,
      members: [
        { ...self, role: 'member', joinedAt: '2025-01-01T00:00:00.000Z' },
        { ...other, role: 'admin', joinedAt: '2025-01-01T00:00:00.000Z' },
      ],
    },
  };
  return { conversation, other };
}

function mountBubble(
  message: Message,
  options: {
    conversation?: Conversation;
    sender?: User & Partial<GroupMember>;
    mine?: boolean;
    groupPosition?: 'first' | 'middle' | 'last';
    showSenderName?: boolean;
    timeMode?: 'off' | 'hover' | 'always';
    seqMode?: 'off' | 'hover' | 'always';
    showSeconds?: boolean;
    scrollHeight?: () => number;
    repeatAction?: import('react').ReactNode;
    onQuickReply?: (msg: Message) => void;
    onReactionChange?: (code: string, isSet: boolean) => void;
  } = {},
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { conversations, user } = createTemplateDemoData();
  const groupFixture = makeGroupConversation(user);
  const conversation = options.conversation ?? groupFixture.conversation;
  const mine = options.mine ?? false;
  const sender =
    options.sender ??
    (mine
      ? user
      : conversation.type === 'group'
        ? groupFixture.other
        : conversations[0]!.type === 'direct'
          ? conversations[0]!.otherUser
          : groupFixture.other);

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  mounted.push({ host, root });

  let scrollHeightDescriptor: PropertyDescriptor | undefined;
  if (options.scrollHeight) {
    scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('weq-collapsible-body') ? options.scrollHeight!() : 0;
      },
    });
  }

  const bubbleElement = h(MessageBubble, {
    message,
    conversation,
    sender,
    mine,
    senderName: sender.displayName,
    senderAvatarUrl: sender.avatarUrl,
    senderSeed: sender.identityValue,
    showSenderName: options.showSenderName ?? conversation.type === 'group',
    groupPosition: options.groupPosition,
    active: false,
    renderers: [qqMessageRenderer],
    onContextMenu: () => {},
    onLongPress: () => {},
    repeatAction: options.repeatAction,
    onQuickReply: options.onQuickReply,
    reactionInteraction: options.onReactionChange
      ? { onChange: options.onReactionChange }
      : undefined,
  });

  const wrapped = h(
    ShowMessageSeqContext.Provider,
    { value: options.seqMode ?? 'always' },
    h(
      ShowMessageTimeContext.Provider,
      { value: options.timeMode ?? 'always' },
      h(
        ShowMessageTimeSecondsContext.Provider,
        { value: options.showSeconds ?? false },
        bubbleElement,
      ),
    ),
  );

  act(() => {
    root.render(wrapped);
  });

  return {
    host,
    cleanupScrollHeight: () => {
      if (scrollHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeightDescriptor);
      } else if (options.scrollHeight) {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
    },
  };
}

afterEach(() => {
  while (mounted.length) {
    const item = mounted.pop()!;
    act(() => {
      item.root.unmount();
    });
    item.host.remove();
  }
  setPreferences({});
  vi.unstubAllGlobals();
});

describe('7 项气泡排布设置组件行为', () => {
  it('群聊他人昵称移入气泡内首行并带彩色与头衔，己方与续条不显示气泡内昵称', () => {
    setPreferences({
      bubbleSenderNamePlacement: 'inside',
      coloredGroupSenderName: true,
      showGroupMemberName: true,
      showGroupMemberLevel: true,
      showGroupMemberTitle: true,
    });
    const baseMsg: Message = {
      id: 'm1',
      conversationId: '90001',
      senderId: 'u_member_other',
      senderUid: 'u_member_other',
      body: '大家好',
      qqElements: [{ type: 'text', data: { textContent: '大家好' } }],
      createdAt: '2026-04-01T12:05:00.000Z',
    };

    const { host } = mountBubble(baseMsg, { groupPosition: 'first' });
    const insideHeader = host.querySelector('.message-content .weq-bubble-inside-header');
    expect(insideHeader).not.toBeNull();
    expect(insideHeader?.textContent).toContain('林深');
    expect(
      insideHeader?.querySelector('.weq-bubble-inside-badge .member-badge')?.textContent,
    ).toContain('Lv42');
    const expectedColor = String(
      resolveSenderColorIndex({ uid: 'u_member_other', uin: '200001', name: '林深' }),
    );
    expect(
      insideHeader?.querySelector('[data-sender-color]')?.getAttribute('data-sender-color'),
    ).toBe(expectedColor);
    expect(host.querySelector('.weq-message-heading .message-name')).toBeNull();

    const cont = mountBubble(baseMsg, { groupPosition: 'middle' });
    expect(cont.host.querySelector('.weq-bubble-inside-header')).toBeNull();

    const own = mountBubble({ ...baseMsg, id: 'm2', senderId: 'self' }, { mine: true });
    expect(own.host.querySelector('.weq-bubble-inside-header')).toBeNull();
    expect(own.host.querySelector('.weq-message-heading .message-name')).toBeNull();
  });

  it('气泡内时间仅迁入时间与轻状态，外侧保留 seq / +1 / 悬停快捷栏，且遵循 off/hover/always 与秒显示', () => {
    setPreferences({ messageTimePlacement: 'inside' });
    const msg: Message = {
      id: 'm-time',
      msgSeq: '888',
      conversationId: '90001',
      senderId: 'u_member_other',
      senderUid: 'u_member_other',
      body: '你好世界',
      qqElements: [{ type: 'text', data: { textContent: '你好世界' } }],
      createdAt: '2026-04-01T12:05:09.000Z',
    };

    const always = mountBubble(msg, {
      timeMode: 'always',
      seqMode: 'always',
      showSeconds: true,
      repeatAction: h('button', { className: 'weq-message-repeat' }, '+1'),
      onQuickReply: () => {},
    });
    const inlineTime = always.host.querySelector(
      '.message-content .weq-bubble-inside-time.is-inline',
    );
    expect(inlineTime?.textContent).toContain('20:05:09');
    expect(always.host.querySelector('.weq-bubble-time-spacer')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
    const side = always.host.querySelector('.weq-message-side');
    expect(side?.textContent).toContain('seq 888');
    expect(side?.textContent).toContain('+1');
    expect(side?.querySelector('.weq-msg-hover-bar')).not.toBeNull();
    expect(side?.querySelector('time')).toBeNull();

    const hover = mountBubble(msg, { timeMode: 'hover' });
    expect(
      hover.host.querySelector('.message-content .weq-bubble-inside-time.is-inline.is-hover-only'),
    ).not.toBeNull();

    const off = mountBubble(msg, { timeMode: 'off' });
    expect(off.host.querySelector('.weq-bubble-inside-time')).toBeNull();

    const sending = mountBubble(
      { ...msg, id: 'm-send', optimistic: 'sending' },
      {
        mine: true,
        timeMode: 'always',
      },
    );
    expect(sending.host.querySelector('.message-content .weq-message-sending')).not.toBeNull();
    expect(sending.host.querySelector('.weq-message-side .weq-message-sending')).toBeNull();
  });

  it('纯图消息：内嵌时间渲染为右下角深色胶囊，昵称保持在媒体上方不被压进图里', () => {
    setPreferences({
      bubbleSenderNamePlacement: 'inside',
      messageTimePlacement: 'inside',
      reactionPlacement: 'inside',
      showGroupMemberName: true,
    });
    const picMsg: Message = {
      id: 'm-pic',
      msgSeq: '99',
      conversationId: '90001',
      senderId: 'u_member_other',
      senderUid: 'u_member_other',
      body: '[图片]',
      qqElements: [{ type: 'pic', data: { fileName: 'photo.jpg', picWidth: 320, picHeight: 240 } }],
      setEmojiList: [{ emojiId: '66', setNum: 2, isSelfSet: false }],
      createdAt: '2026-04-01T12:05:00.000Z',
    };

    const { host } = mountBubble(picMsg, { timeMode: 'always' });
    expect(host.querySelector('.message-content.sticker-only.weq-has-media-time')).not.toBeNull();
    expect(host.querySelector('.message-content .weq-bubble-time-media')).not.toBeNull();
    expect(host.querySelector('.message-content .weq-bubble-inside-header')).toBeNull();
    expect(host.querySelector('.weq-message-heading .message-name')?.textContent).toContain('林深');
    expect(host.querySelector('.weq-msg-meta-chips .msg-reactions')).not.toBeNull();
  });

  it('折叠长消息：折叠态内嵌时间固定在 .weq-collapsible-wrap 底部不被裁切，展开后回到气泡内', () => {
    setPreferences({
      collapseLongMessages: true,
      messageTimePlacement: 'inside',
    });
    const longMsg: Message = {
      id: 'm-long',
      conversationId: '90001',
      senderId: 'u_member_other',
      body: Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行很长的测试正文内容`).join('\n'),
      qqElements: [
        {
          type: 'text',
          data: {
            textContent: Array.from(
              { length: 30 },
              (_, i) => `第 ${i + 1} 行很长的测试正文内容`,
            ).join('\n'),
          },
        },
      ],
      createdAt: '2026-04-01T12:05:00.000Z',
    };

    const { host, cleanupScrollHeight } = mountBubble(longMsg, {
      timeMode: 'always',
      scrollHeight: () => COLLAPSE_LONG_MESSAGE_THRESHOLD_PX + 200,
    });
    try {
      expect(host.querySelector('.weq-collapsible-wrap.is-collapsed')).not.toBeNull();
      expect(
        host.querySelector('.weq-collapsible-wrap > .weq-collapsible-inside-time'),
      ).not.toBeNull();
      expect(host.querySelector('.weq-collapsible-body .weq-bubble-inside-time')).toBeNull();

      const expandBtn = host.querySelector<HTMLButtonElement>('.weq-message-fold-fade');
      expect(expandBtn).not.toBeNull();
      act(() => {
        expandBtn!.click();
      });

      expect(host.querySelector('.weq-collapsible-inside-time')).toBeNull();
      expect(host.querySelector('.message-content .weq-bubble-inside-time')).not.toBeNull();
    } finally {
      cleanupScrollHeight();
    }
  });

  it('引用块 accent-bar 按被引用者稳定着色，无发送者时回落主题强调色', () => {
    setPreferences({ quoteBlockStyle: 'accent-bar' });
    const withSender: Message = {
      id: 'm-q1',
      conversationId: '90001',
      senderId: 'self',
      body: '回复一下',
      qqElements: [
        {
          type: 'reply',
          data: {
            origMsgSeq: '12',
            origSenderUid: 'u_member_other',
            origSenderUin: '200001',
            origSenderDisplayName: '林深',
            replyTextSummary: '原话内容',
          },
        },
        { type: 'text', data: { textContent: '回复一下' } },
      ],
      createdAt: '2026-04-01T12:05:00.000Z',
    };
    const r1 = mountBubble(withSender, { mine: true });
    const quote1 = r1.host.querySelector('.qq-reply-quote');
    expect(quote1?.getAttribute('data-quote-style')).toBe('accent-bar');
    expect(quote1?.getAttribute('data-sender-color')).toBe(
      String(resolveSenderColorIndex({ uid: 'u_member_other', uin: '200001', name: '林深' })),
    );

    const noSender: Message = {
      ...withSender,
      id: 'm-q2',
      qqElements: [
        {
          type: 'reply',
          data: { origMsgSeq: '13', replyTextSummary: '匿名原话' },
        },
        { type: 'text', data: { textContent: '回复一下' } },
      ],
    };
    const r2 = mountBubble(noSender, { mine: false });
    const quote2 = r2.host.querySelector('.qq-reply-quote');
    expect(quote2?.getAttribute('data-quote-style')).toBe('accent-bar');
    expect(quote2?.hasAttribute('data-sender-color')).toBe(false);
  });

  it('表情回应移入气泡内部底行并与内嵌时间共存，点击切换照常触发', () => {
    setPreferences({
      reactionPlacement: 'inside',
      messageTimePlacement: 'inside',
    });
    const onReactionChange = vi.fn();
    const msg: Message = {
      id: 'm-react',
      msgSeq: '520',
      conversationId: '90001',
      senderId: 'u_member_other',
      body: '太强了',
      qqElements: [{ type: 'text', data: { textContent: '太强了' } }],
      setEmojiList: [{ emojiId: '66', setNum: 3, isSelfSet: false }],
      createdAt: '2026-04-01T12:05:00.000Z',
    };
    const { host } = mountBubble(msg, { timeMode: 'always', onReactionChange });
    const footer = host.querySelector('.message-content .weq-bubble-inside-footer');
    expect(footer).not.toBeNull();
    expect(footer?.querySelector('.msg-reactions.is-inside')).not.toBeNull();
    expect(footer?.querySelector('.weq-bubble-inside-time')).not.toBeNull();
    expect(host.querySelector('.weq-msg-meta-chips')).toBeNull();

    const chip = footer?.querySelector<HTMLButtonElement>('button.msg-reaction');
    expect(chip).not.toBeNull();
    act(() => {
      chip!.click();
    });
    expect(onReactionChange).toHaveBeenCalledWith('66', true);
  });

  it('头像范围与贴底对齐在消息行、粘性头像组件与滚动预览中同步生效', () => {
    setPreferences({
      bubbleAvatarScope: 'group-others',
      bubbleAvatarAlign: 'bottom',
    });
    const { conversations, user } = createTemplateDemoData();
    const directConv = conversations.find((c) => c.type === 'direct')!;
    const groupFixture = makeGroupConversation(user);
    const msg: Message = {
      id: 'm-av',
      conversationId: '90001',
      senderId: 'u_member_other',
      body: '连续消息',
      qqElements: [{ type: 'text', data: { textContent: '连续消息' } }],
      createdAt: '2026-04-01T12:05:00.000Z',
    };

    // 群聊己方：不留头像空槽
    const ownGroup = mountBubble({ ...msg, id: 'm-own', senderId: user.id }, { mine: true });
    expect(ownGroup.host.querySelector('.message-line')?.getAttribute('data-avatar-hidden')).toBe(
      'true',
    );
    expect(ownGroup.host.querySelector('.message-avatar-slot, .message-avatar-wrap')).toBeNull();

    // 私聊他人：group-others 隐藏头像不留空槽
    const directOther = mountBubble(msg, { conversation: directConv, mine: false });
    expect(directOther.host.querySelector('.message-avatar-slot, .message-avatar-wrap')).toBeNull();

    // 群聊他人合组：bottom 对齐时组首留空槽、组末画头像
    const first = mountBubble(msg, {
      conversation: groupFixture.conversation,
      groupPosition: 'first',
      mine: false,
    });
    expect(first.host.querySelector('.message-line')?.getAttribute('data-avatar-align')).toBe(
      'bottom',
    );
    expect(first.host.querySelector('.message-avatar-slot .avatar')).toBeNull();

    const last = mountBubble(msg, {
      conversation: groupFixture.conversation,
      groupPosition: 'last',
      mine: false,
    });
    expect(last.host.querySelector('.message-avatar-slot .avatar')).not.toBeNull();

    // MessageStickyAvatar 在隐藏范围下直接返回 null
    const stickyHost = document.createElement('div');
    document.body.append(stickyHost);
    const stickyRoot = createRoot(stickyHost);
    mounted.push({ host: stickyHost, root: stickyRoot });
    act(() => {
      stickyRoot.render(
        h(MessageStickyAvatar, {
          message: msg,
          conversation: directConv,
          sender: groupFixture.other,
          mine: false,
          senderName: '林深',
          senderAvatarUrl: null,
          senderSeed: '200001',
        }),
      );
    });
    expect(stickyHost.innerHTML).toBe('');

    // 滚动预览同步 hideAvatar 标记
    const plan = buildScrollPreviewPlan({
      range: { startIndex: 1, endIndex: 1 },
      viewportHeight: 400,
      isScrolling: true,
      geometry: [
        { key: 'a', start: 0, end: 60, size: 60 },
        { key: 'b', start: 60, end: 120, size: 60 },
      ],
      mountedIndexes: new Set([1]),
      firstMounted: { index: 1, start: 60 },
      margin: 0,
      indexForOffset: () => 0,
      messages: [
        { ...msg, id: 'a', senderId: user.id },
        { ...msg, id: 'b', senderId: 'u_member_other' },
      ],
      rowSpacing: () => 0,
      deleted: new Set(),
      ownSenderId: user.id,
      avatarScope: 'others',
      conversationType: 'group',
    });
    expect(plan?.rows[0]?.kind === 'bubble' && plan.rows[0].hideAvatar).toBe(true);
  });

  it('群发送者彩色昵称在气泡外置模式下同样生效', () => {
    setPreferences({
      bubbleSenderNamePlacement: 'outside',
      coloredGroupSenderName: true,
      showGroupMemberName: true,
    });
    const msg: Message = {
      id: 'm-out-color',
      conversationId: '90001',
      senderId: 'u_member_other',
      senderUid: 'u_member_other',
      body: '外置彩色测试',
      qqElements: [{ type: 'text', data: { textContent: '外置彩色测试' } }],
      createdAt: '2026-04-01T12:05:00.000Z',
    };
    const { host } = mountBubble(msg);
    const outsideColored = host.querySelector('.weq-message-heading .weq-sender-name-colored');
    expect(outsideColored).not.toBeNull();
    expect(outsideColored?.getAttribute('data-sender-color')).toBe(
      String(resolveSenderColorIndex({ uid: 'u_member_other', uin: '200001', name: '林深' })),
    );
  });

  it('ChatTimeline 粘性头像层同步支持吸底模式与 bubbleAvatarScope 过滤', () => {
    setPreferences({
      bubbleAvatarScope: 'others',
      bubbleAvatarAlign: 'bottom',
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { user } = createTemplateDemoData();
    const msgs: Message[] = [
      {
        id: 't1',
        conversationId: '90001',
        senderId: user.id,
        body: '我发的消息',
        createdAt: '2026-04-01T12:05:00.000Z',
      },
      {
        id: 't2',
        conversationId: '90001',
        senderId: 'u_member_other',
        body: '群友发的消息',
        createdAt: '2026-04-01T12:05:10.000Z',
      },
    ];
    const scrollEl = document.createElement('div');
    scrollEl.style.paddingBottom = '360px';
    scrollEl.style.setProperty('--mobile-composer-panel-extra', '348px');
    const scrollRef = { current: scrollEl };
    const contentRef = { current: null as HTMLDivElement | null };
    const pinnedToLatest = { current: true };
    const host = document.createElement('div');
    host.append(scrollEl);
    document.body.append(host);
    const root = createRoot(scrollEl);
    mounted.push({ host, root });

    act(() => {
      root.render(
        h(
          ChatTimeline,
          {
            messages: msgs,
            gaps: new Map(),
            orderedIds: ['t1', 't2'],
            scrollRef,
            contentRef,
            scope: 'test:90001',
            active: true,
            live: true,
            followLive: true,
            pinnedToLatest,
            keepLatestInView: () => {},
            loading: false,
            predownloadScene: 'group',
            deleted: new Set(),
            isHidden: () => false,
            ownSenderId: user.id,
            observeMessageVisibility: () => undefined,
            renderStickyAvatar: (message) => ({
              mine: message.senderId === user.id,
              node: h('span', { className: 'test-sticky-node' }, message.id),
            }),
          },
          (_timeline, captureContent, _rowSpacing, _preview, _rowCache, stickyAvatar) =>
            h('div', { ref: captureContent, className: 'weq-virtual-timeline' }, stickyAvatar),
        ),
      );
    });

    const layer = host.querySelector<HTMLElement>('.weq-sticky-avatar-layer');
    expect(layer).not.toBeNull();
    expect(layer?.getAttribute('data-avatar-align')).toBe('bottom');
    expect(layer?.style.getPropertyValue('--weq-sticky-scroll-padding-bottom')).toBe('12px');
    const tracks = host.querySelectorAll('.weq-sticky-avatar-track');
    expect(tracks.length).toBe(1);
    expect(tracks[0]?.textContent).toBe('t2');
  });
});
