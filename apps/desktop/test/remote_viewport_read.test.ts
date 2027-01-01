import { act, createElement as h, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { Message } from '../src/renderer/src/im-template/template/types';
import { useChatTimelineNavigation } from '../src/renderer/src/im-template/template/useChatTimelineNavigation';
import {
  conversationInteractionId,
  type ConversationInteraction,
} from '../src/shared/conversation_interaction';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/lib/remoteClient', () => ({
  isRemoteClient: () => true,
  useRemoteClient: () => true,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('Remote 续读模式在 visibilityState 可见但 hasFocus 为 false 时仍提交已读，skipped 后按节流重试', async () => {
  let nowMs = 1000;
  vi.useFakeTimers();
  vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  const data = createTemplateDemoData();
  const conversation = {
    ...data.conversations[0]!,
    id: '10001',
    type: 'group' as const,
    unreadCount: 2,
  };
  const messages: Message[] = [101, 102].map((seq) => ({
    ...data.messages[0]!,
    id: String(seq),
    msgId: String(seq),
    msgSeq: String(seq),
    conversationId: '10001',
    optimistic: undefined,
    source: undefined,
    ntSeqVerified: true,
  }));
  const realBounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('message-scroll')) {
      Object.defineProperties(this, {
        clientHeight: { value: 100, configurable: true },
        scrollHeight: { value: 100, configurable: true },
      });
      return new DOMRect(0, 0, 400, 100);
    }
    if (this.classList.contains('message-line'))
      return new DOMRect(0, (Number(this.dataset.messageId) - 101) * 50, 400, 50);
    return realBounds.call(this);
  });
  const calls: string[][] = [];
  let attempt = 0;
  const onReadCurrentConversation = vi.fn(async (_conv, visibleSeqs?: string[]) => {
    calls.push(visibleSeqs ?? []);
    attempt++;
    return attempt === 1 ? 'skipped' : 'applied';
  });
  function Harness() {
    const nav = useChatTimelineNavigation({
      atLatest: true,
      conversation,
      initialReadingPosition: undefined,
      jumpRequest: undefined,
      latestMessageSeq: '102',
      loadError: null,
      loading: false,
      loadingNewer: false,
      timelineSettings: undefined,
      messages,
      onJumpToLatest: undefined,
      readThroughViewport: true,
      confirmedReadSeq: '100',
      onReadCurrentConversation,
      parentJumpToSeq: vi.fn(),
      tabActive: true,
      unreadDock: null,
      unreadDockEntryPending: false,
      user: data.user,
      visibleMessages: messages,
    });
    const observerRef = useRef<ReturnType<typeof nav.observeMessageVisibility>>(undefined);
    useLayoutEffect(() => {
      observerRef.current = nav.observeMessageVisibility();
      observerRef.current?.syncRows();
      return () => observerRef.current?.dispose();
    }, [nav.observeMessageVisibility]);
    return h(
      'div',
      { className: 'message-scroll', ref: nav.messageScrollRef },
      messages.map((message, index) =>
        h(
          'div',
          { key: message.id, className: 'weq-virtual-timeline-row', 'data-index': String(index) },
          h('div', { className: 'message-line', 'data-message-id': message.id }, message.id),
        ),
      ),
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(Harness)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(calls).toEqual([['101', '102']]);

    // window.blur 在 Remote 可见态下不清空视口已读追踪；1 秒退避期内滚动不刷接口。
    const scroll = host.querySelector<HTMLElement>('.message-scroll')!;
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      scroll.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(calls).toHaveLength(1);

    // 退避期结束后即使不再滚动也会自动重试同一批序号。
    await act(async () => {
      nowMs += 1100;
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(calls).toEqual([
      ['101', '102'],
      ['101', '102'],
    ]);

    // applied 成功后不再定时重试。
    await act(async () => {
      nowMs += 2000;
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(calls).toHaveLength(2);

    // 真正切后台（visibilityState === 'hidden'）后不再触发。
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      scroll.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(calls).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('Remote 在 visibilityState 可见但 hasFocus 为 false 时仍清除视口内 @我 与互动提醒', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  const data = createTemplateDemoData();
  const conversation = {
    ...data.conversations[0]!,
    id: '10002',
    type: 'group' as const,
    unreadCount: 1,
  };
  const messages: Message[] = [
    {
      ...data.messages[0]!,
      id: '201',
      msgId: '201',
      msgSeq: '201',
      conversationId: '10002',
      optimistic: undefined,
      source: undefined,
      ntSeqVerified: true,
      recall: { revokeUid: 'peer', sameSender: true, recallTs: 1 },
    },
  ];
  const realBounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('message-scroll')) {
      Object.defineProperties(this, {
        clientHeight: { value: 100, configurable: true },
        scrollHeight: { value: 100, configurable: true },
      });
      return new DOMRect(0, 0, 400, 100);
    }
    if (this.classList.contains('message-line')) return new DOMRect(0, 0, 400, 50);
    return realBounds.call(this);
  });
  const onSeeInteractions = vi.fn();
  const interaction: ConversationInteraction = {
    kind: 'group',
    conv: '10002',
    msgId: '201',
    action: 'recall',
  };
  const pendingInteractions = [interaction];
  function Harness() {
    const nav = useChatTimelineNavigation({
      atLatest: true,
      conversation,
      initialReadingPosition: undefined,
      pendingInteractions,
      jumpRequest: undefined,
      latestMessageSeq: '201',
      loadError: null,
      loading: false,
      loadingNewer: false,
      timelineSettings: undefined,
      messages,
      onJumpToLatest: undefined,
      onReadCurrentConversation: undefined,
      onSeeInteractions,
      parentJumpToSeq: vi.fn(),
      tabActive: true,
      unreadDock: null,
      unreadDockEntryPending: false,
      user: data.user,
      visibleMessages: messages,
    });
    const observerRef = useRef<ReturnType<typeof nav.observeMessageVisibility>>(undefined);
    useLayoutEffect(() => {
      observerRef.current = nav.observeMessageVisibility();
      observerRef.current?.syncRows();
      return () => observerRef.current?.dispose();
    }, [nav.observeMessageVisibility]);
    return h(
      'div',
      { className: 'message-scroll', ref: nav.messageScrollRef },
      messages.map((message, index) =>
        h(
          'div',
          { key: message.id, className: 'weq-virtual-timeline-row', 'data-index': String(index) },
          h('div', { className: 'message-line', 'data-message-id': message.id }, message.id),
        ),
      ),
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(Harness)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(onSeeInteractions).toHaveBeenCalledWith([conversationInteractionId(interaction)]);
    onSeeInteractions.mockClear();

    // 真正切后台（visibilityState === 'hidden'）后不再清除互动提醒。
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    const scroll = host.querySelector<HTMLElement>('.message-scroll')!;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      scroll.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(onSeeInteractions).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('折叠灰条组包裹的互动在滚入视口及 WebKit isIntersecting=true/ratio=0 时均可清除红点', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  let foldTop = 240;
  let ioCallback: IntersectionObserverCallback | undefined;
  class StubIntersectionObserver {
    constructor(cb: IntersectionObserverCallback) {
      ioCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);

  const data = createTemplateDemoData();
  const conversation = {
    ...data.conversations[0]!,
    id: '10003',
    type: 'group' as const,
    unreadCount: 0,
  };
  const pokeMessage: Message = {
    ...data.messages[0]!,
    id: '301',
    msgId: '301',
    msgSeq: '301',
    conversationId: '10003',
    optimistic: undefined,
    source: undefined,
    ntSeqVerified: true,
    qqElements: [{ type: 'grayTipPoke', data: {} }],
  };
  const recallMessage: Message = {
    ...pokeMessage,
    id: '302',
    msgId: '302',
    msgSeq: '302',
    qqElements: [{ type: 'grayTipRevoke', data: {} }],
    recall: { revokeUid: 'peer', sameSender: true, recallTs: 1 },
  };
  const messages = [pokeMessage, recallMessage];
  const foldRowId = 'fold:301';
  const collapsedMessageToRowId = new Map([
    [pokeMessage.id, foldRowId],
    [recallMessage.id, foldRowId],
  ]);
  const pendingInteractions: ConversationInteraction[] = [
    { kind: 'group', conv: '10003', msgId: '301', action: 'poke' },
    { kind: 'group', conv: '10003', msgId: '302', action: 'recall' },
  ];
  const realBounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('message-scroll')) return new DOMRect(0, 0, 400, 120);
    if (this.dataset.messageId === foldRowId) return new DOMRect(0, foldTop, 400, 32);
    return realBounds.call(this);
  });
  const onSeeInteractions = vi.fn();
  function Harness() {
    const nav = useChatTimelineNavigation({
      atLatest: true,
      conversation,
      initialReadingPosition: undefined,
      pendingInteractions,
      collapsedMessageToRowId,
      jumpRequest: undefined,
      latestMessageSeq: '302',
      loadError: null,
      loading: false,
      loadingNewer: false,
      timelineSettings: undefined,
      messages,
      onJumpToLatest: undefined,
      onReadCurrentConversation: undefined,
      onSeeInteractions,
      parentJumpToSeq: vi.fn(),
      tabActive: true,
      unreadDock: null,
      unreadDockEntryPending: false,
      user: data.user,
      visibleMessages: messages,
    });
    const observerRef = useRef<ReturnType<typeof nav.observeMessageVisibility>>(undefined);
    useLayoutEffect(() => {
      observerRef.current = nav.observeMessageVisibility();
      observerRef.current?.syncRows();
      return () => observerRef.current?.dispose();
    }, [nav.observeMessageVisibility]);
    return h(
      'div',
      { className: 'message-scroll', ref: nav.messageScrollRef },
      h(
        'div',
        { className: 'weq-virtual-timeline-row', 'data-index': '0' },
        h(
          'div',
          { className: 'weq-graytip-fold-row', 'data-message-id': foldRowId },
          '已折叠 2 条',
        ),
      ),
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const expectedIds = pendingInteractions.map(conversationInteractionId);
  try {
    await act(async () => root.render(h(Harness)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });
    // 初始在视口外，不误确认
    expect(onSeeInteractions).not.toHaveBeenCalled();

    // 滚动使折叠行进入视口（即使未开启按阅读进度更新未读，scroll 也触发探测）
    foldTop = 40;
    const scroll = host.querySelector<HTMLElement>('.message-scroll')!;
    await act(async () => {
      scroll.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(onSeeInteractions).toHaveBeenCalledWith(expectedIds);
    onSeeInteractions.mockClear();

    // WebKit/WKWebView 中 IntersectionObserver 仅返回 isIntersecting: true 且 intersectionRatio: 0 时同样能确认
    const foldEl = host.querySelector<HTMLElement>(`[data-message-id="${foldRowId}"]`)!;
    await act(async () => {
      ioCallback?.(
        [
          {
            target: foldEl,
            isIntersecting: true,
            intersectionRatio: 0,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
    });
    expect(onSeeInteractions).toHaveBeenCalledWith(expectedIds);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
