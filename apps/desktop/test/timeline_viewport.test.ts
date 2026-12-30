import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { _resetIOSDetectionForTests } from '@tanstack/react-virtual';
import { expect, it, vi } from 'vitest';
import {
  messageElement,
  registerTimelineViewport,
  revealTimelineMessage,
  timelineViewport,
} from '../src/renderer/src/lib/timelineViewport';
import { restoreReadingPosition } from '../src/renderer/src/lib/conversationReadingPosition';
import { useVirtualTimeline } from '../src/renderer/src/hooks/useVirtualTimeline';

it('已加载但未挂载的消息交给虚拟视口，旧视口清理不删除新绑定，恢复不退化成原始 scrollTop', () => {
  const scroll = document.createElement('div');
  const viewport = {
    scrollTo: vi.fn(() => true),
    restore: vi.fn(() => true),
    offset: vi.fn(),
    geometry: vi.fn(() => []),
    bottom: vi.fn(),
  };
  const first = registerTimelineViewport(scroll, viewport);
  expect(revealTimelineMessage(scroll, 'unmounted', true)).toBe(true);
  expect(viewport.scrollTo).toHaveBeenCalledWith('unmounted', { align: 'center', flash: true });
  restoreReadingPosition(scroll, { scrollTop: 20000, anchorId: 'unmounted', offset: -10 });
  expect(viewport.restore).toHaveBeenCalledOnce();
  expect(scroll.scrollTop).toBe(0);
  const newer = { ...viewport };
  const second = registerTimelineViewport(scroll, newer);
  first();
  expect(timelineViewport(scroll)).toBe(newer);
  second();
  expect(timelineViewport(scroll)).toBeUndefined();
});

it('虚拟列表直到目标行出现才确认定位，耗尽等待或被打断时分别结束', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'],
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const ids = Array.from({ length: 60 }, (_, index) => String(index));
  function Timeline() {
    const scrollRef = useRef<HTMLDivElement>(null);
    useVirtualTimeline({ ids, orderedIds: ids, scrollRef, scope: 'test', estimateSize: () => 40 });
    return createElement('div', { ref: scrollRef });
  }
  try {
    await act(async () => root.render(createElement(Timeline)));
    const scroll = host.firstElementChild as HTMLElement;
    const completed = vi.fn();
    await act(async () => {
      expect(revealTimelineMessage(scroll, '48', true, completed)).toBe(true);
      expect(completed).not.toHaveBeenCalled();
      const row = document.createElement('div');
      row.dataset.messageId = '48';
      scroll.append(row);
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(completed.mock.calls).toEqual([['positioned']]);
    const absent = vi.fn();
    await act(async () => {
      expect(revealTimelineMessage(scroll, '49', true, absent)).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(absent.mock.calls).toEqual([['unavailable']]);
    const cancelled = vi.fn();
    await act(async () => {
      expect(revealTimelineMessage(scroll, '50', true, cancelled)).toBe(true);
      timelineViewport(scroll)?.cancelScroll?.();
    });
    expect(cancelled.mock.calls).toEqual([['cancelled']]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('定位按原 DOM 次序取第一个同 ID，特殊字符和正文选择器不误匹配', () => {
  const scroll = document.createElement('div');
  for (const id of [
    'plain',
    '123',
    'quote"slash\\',
    'control\n',
    'outer',
    'outer',
    'nul\0id',
    'a$&b',
  ]) {
    const row = document.createElement('div');
    row.className = 'message-line';
    row.dataset.messageId = id;
    scroll.append(row);
  }
  const outer = scroll.querySelectorAll<HTMLElement>('[data-message-id="outer"]');
  outer[0]!.className = 'unrelated';
  for (const id of ['plain', '123', 'quote"slash\\', 'control\n', 'outer', 'nul\0id', 'a$&b'])
    expect(messageElement(scroll, id)?.dataset.messageId).toBe(id);
  expect(messageElement(scroll, 'outer')).toBe(outer[0]);
  expect(messageElement(scroll, 'outer', '.message-line[data-message-id]')).toBe(outer[1]);
  expect(messageElement(scroll, 'missing')).toBeUndefined();
});

it('iOS 惯性中定位到消息会等待 queued 杀停惯性，且带 _holdOffset 恢复位置时不二次扣除', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'],
  });
  const originalUA = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 WeQRemote',
  });
  _resetIOSDetectionForTests();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let ids = Array.from({ length: 60 }, (_, index) => String(index + 20));
  let latestTimeline: ReturnType<typeof useVirtualTimeline> | undefined;
  function Timeline({ list }: { list: string[] }) {
    const scrollRef = useRef<HTMLDivElement>(null);
    latestTimeline = useVirtualTimeline({
      ids: list,
      orderedIds: list,
      scrollRef,
      scope: 'ios-inertia',
      estimateSize: () => 50,
    });
    return createElement('div', { ref: scrollRef });
  }
  try {
    await act(async () => root.render(createElement(Timeline, { list: ids })));
    const scroll = host.firstElementChild as HTMLElement;
    let scrollTop = 200;
    let scrollHeight = 3000;
    Object.defineProperties(scroll, {
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
        configurable: true,
      },
      scrollHeight: { get: () => scrollHeight, configurable: true },
      clientHeight: { get: () => 400, configurable: true },
      clientWidth: { get: () => 390, configurable: true },
    });
    scroll.scrollTo = ((arg: ScrollToOptions | number) => {
      if (typeof arg === 'object' && typeof arg.top === 'number') scrollTop = arg.top;
    }) as HTMLElement['scrollTo'];

    const touchEndEvent = () => Object.assign(new Event('touchend'), { touches: [] });
    // 进入 iOS 惯性并在顶部补入 20 条旧消息，产生 _holdOffset=1000
    await act(async () => {
      scroll.dispatchEvent(new Event('touchstart'));
      scrollTop = 160;
      scroll.dispatchEvent(new Event('scroll'));
      scroll.dispatchEvent(touchEndEvent());
      ids = [...Array.from({ length: 20 }, (_, i) => String(i)), ...ids];
      root.render(createElement(Timeline, { list: ids }));
    });
    expect(latestTimeline!.virtualizer.getHoldOffset()).toBe(1000);

    // 1) 在带 _holdOffset 且惯性中调用 scrollTo，即便目标节点已在 DOM 里也不能第 1 帧抢跑 cancelScroll
    const row = document.createElement('div');
    row.dataset.messageId = '48';
    scroll.append(row);
    const settled = vi.fn();
    await act(async () => {
      expect(revealTimelineMessage(scroll, '48', true, settled)).toBe(true);
      expect(latestTimeline!.virtualizer.getScrollPhase()).toBe('queued');
      expect(timelineViewport(scroll)?.isProgrammaticScroll?.()).toBe(true);
      // 第 1 帧仍在等 _stopMomentum 的 2 帧杀惯性
      await vi.advanceTimersByTimeAsync(16);
      expect(settled).not.toHaveBeenCalled();
      expect(latestTimeline!.virtualizer.getScrollPhase()).toBe('queued');
      // 杀停惯性并冲刷 _holdOffset 后才正式落位
      scrollHeight = 4000;
      await vi.advanceTimersByTimeAsync(48);
    });
    expect(settled.mock.calls).toEqual([['positioned']]);
    expect(latestTimeline!.virtualizer.getHoldOffset()).toBe(0);

    // 2) 验证 restore() 带 _holdOffset 时把 layout 坐标（scrollTop + delta + holdOffset）传给 scrollToOffset
    await act(async () => {
      scroll.dispatchEvent(new Event('touchstart'));
      scrollTop = 120;
      scroll.dispatchEvent(new Event('scroll'));
      scroll.dispatchEvent(touchEndEvent());
      ids = [...Array.from({ length: 10 }, (_, i) => `pre-${i}`), ...ids];
      root.render(createElement(Timeline, { list: ids }));
    });
    const holdBeforeRestore = latestTimeline!.virtualizer.getHoldOffset();
    expect(holdBeforeRestore).toBe(500);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 400));
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 80, 390, 50));
    const scrollToOffsetSpy = vi.spyOn(latestTimeline!.virtualizer, 'scrollToOffset');
    await act(async () => {
      restoreReadingPosition(scroll, { scrollTop: 120, anchorId: '48', offset: 30 });
    });
    // delta = 80 - 30 = 50；layoutOffset = 120 + 50 + 500 = 670（而不是被二次扣除的 170）
    expect(scrollToOffsetSpy).toHaveBeenCalledWith(120 + 50 + holdBeforeRestore, {
      behavior: 'auto',
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    if (originalUA) Object.defineProperty(navigator, 'userAgent', originalUA);
    _resetIOSDetectionForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
