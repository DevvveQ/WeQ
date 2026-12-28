import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useChatTimelineNavigation } from '../src/renderer/src/im-template/template/useChatTimelineNavigation';
import type { Conversation, Message, User } from '../src/renderer/src/im-template/template/types';

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const selfUser: User = {
  id: 'self',
  uid: 'u_self',
  identityValue: '10001',
  name: 'Self',
  initials: 'S',
  avatarColor: '#000',
  status: 'online',
};

const conversation: Conversation = {
  id: 'peer',
  type: 'direct',
  chatType: 1,
  otherUser: {
    id: 'peer',
    uid: 'u_peer',
    identityValue: '10002',
    name: 'Peer',
    initials: 'P',
    avatarColor: '#111',
    status: 'online',
  },
  unreadCount: 0,
  lastActivityAt: 0,
  previewText: '',
};

function makeMessage(id: string): Message {
  return {
    id,
    msgId: id,
    msgSeq: id.slice(1),
    conversationId: conversation.id,
    senderId: 'peer',
    senderName: 'Peer',
    timestamp: Number(id.slice(1)) * 1000,
    text: id,
    direction: 'incoming',
  } as Message;
}

function mountHarness(initialHeight = 1000) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let height = initialHeight;
  let scrollTop = 0;
  let scrollNode: HTMLDivElement | null = null;
  let pill = 0;
  let leaveBottomFn: (() => void) | null = null;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);

  function Harness({
    messages,
    entryCalibrationRevision,
    initialReadingPosition,
  }: {
    messages: Message[];
    entryCalibrationRevision: number;
    initialReadingPosition?: { scrollTop: number; anchorId?: string; offset?: number };
  }) {
    const nav = useChatTimelineNavigation({
      atLatest: true,
      conversation,
      entryCalibrationRevision,
      initialReadingPosition,
      jumpRequest: undefined,
      latestMessageSeq: messages.at(-1)?.msgSeq,
      loadError: undefined,
      loading: false,
      loadingNewer: false,
      timelineSettings: { autoFollowLatestMessages: false },
      messages,
      onJumpToLatest: undefined,
      readThroughViewport: false,
      confirmedReadSeq: undefined,
      onReadCurrentConversation: undefined,
      parentJumpToSeq: async () => false,
      tabActive: true,
      unreadDock: undefined,
      user: selfUser,
      visibleMessages: messages,
    });
    pill = nav.newMessagePill;
    leaveBottomFn = nav.leaveBottom;
    return h(
      'div',
      {
        className: 'message-scroll',
        ref: (node: HTMLDivElement | null) => {
          nav.messageScrollRef.current = node;
          if (!node || scrollNode === node) return;
          scrollNode = node;
          Object.defineProperty(node, 'clientHeight', { configurable: true, value: 400 });
          Object.defineProperty(node, 'scrollHeight', { configurable: true, get: () => height });
          Object.defineProperty(node, 'scrollTop', {
            configurable: true,
            get: () => scrollTop,
            set: (value: number) => {
              scrollTop = value;
            },
          });
        },
      },
      h('div', { ref: nav.timelineContentRef }),
      h('div', { ref: nav.endRef }),
    );
  }

  return {
    render(
      messages: Message[],
      entryCalibrationRevision: number,
      nextHeight: number,
      initialReadingPosition?: { scrollTop: number; anchorId?: string; offset?: number },
    ) {
      height = nextHeight;
      act(() => {
        root.render(h(Harness, { messages, entryCalibrationRevision, initialReadingPosition }));
      });
    },
    get scrollTop() {
      return scrollTop;
    },
    get pill() {
      return pill;
    },
    leaveBottom() {
      act(() => {
        leaveBottomFn?.();
        scrollTop = 120;
      });
    },
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it('延迟 loading 的进入校准提交在关闭自动跟随时仍贴底且不弹新消息胶囊', () => {
  const harness = mountHarness(1000);
  try {
    harness.render([makeMessage('m1'), makeMessage('m2')], 0, 1000);
    expect(harness.scrollTop).toBe(1000);

    harness.render([makeMessage('m1'), makeMessage('m2'), makeMessage('m3')], 1, 1400);
    expect(harness.scrollTop).toBe(1400);
    expect(harness.pill).toBe(0);
  } finally {
    harness.unmount();
  }
});

it('普通新消息到来且关闭自动跟随时保持原位置并累计胶囊', () => {
  const harness = mountHarness(1000);
  try {
    harness.render([makeMessage('m1'), makeMessage('m2')], 0, 1000);
    expect(harness.scrollTop).toBe(1000);

    harness.render([makeMessage('m1'), makeMessage('m2'), makeMessage('m3')], 0, 1400);
    expect(harness.scrollTop).toBe(1000);
    expect(harness.pill).toBe(1);
  } finally {
    harness.unmount();
  }
});

it('进入校准完成前用户已主动上翻时不再拉回底部', () => {
  const harness = mountHarness(1000);
  try {
    harness.render([makeMessage('m1'), makeMessage('m2')], 0, 1000);
    harness.leaveBottom();

    harness.render([makeMessage('m1'), makeMessage('m2'), makeMessage('m3')], 1, 1400);
    expect(harness.scrollTop).toBe(120);
    expect(harness.pill).toBe(1);
  } finally {
    harness.unmount();
  }
});

it('存在初始阅读锚点时进入校准不覆盖锚点位置', () => {
  const harness = mountHarness(1000);
  try {
    harness.render([makeMessage('m1'), makeMessage('m2')], 0, 1000, { scrollTop: 220 });
    expect(harness.scrollTop).toBe(220);

    harness.render([makeMessage('m1'), makeMessage('m2'), makeMessage('m3')], 1, 1400, {
      scrollTop: 220,
    });
    expect(harness.scrollTop).toBe(220);
  } finally {
    harness.unmount();
  }
});
