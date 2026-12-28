import { act, createElement as h, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { Message } from '../src/renderer/src/im-template/template/types';
import { useChatTimelineNavigation } from '../src/renderer/src/im-template/template/useChatTimelineNavigation';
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
