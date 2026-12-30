import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Virtualizer, _resetIOSDetectionForTests } from '@tanstack/react-virtual';
import { expect, it, vi } from 'vitest';
import { useVirtualTimeline } from '../src/renderer/src/hooks/useVirtualTimeline';
import { timelineViewport } from '../src/renderer/src/lib/timelineViewport';

it('桌面长聊天保留 Chromium 的原生纵向滚轮', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const messages = Array.from({ length: 60 }, (_, index) => String(index));
  function Fixture() {
    const scrollRef = useRef<HTMLDivElement>(null);
    useVirtualTimeline({
      ids: messages,
      orderedIds: messages,
      scope: 'wheel',
      scrollRef,
      estimateSize: () => 96,
    });
    return createElement('div', { ref: scrollRef });
  }
  try {
    act(() => root.render(createElement(Fixture)));
    const scroll = host.firstElementChild as HTMLDivElement;
    const scrollBy = vi.spyOn(scroll, 'scrollBy');
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -1600 });
    act(() => scroll.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('一批主动测量只通知一次，通知时所有行高及容器高度均已更新', () => {
  const heights: number[] = [];
  const virtualizer = new Virtualizer<HTMLElement, HTMLElement>({
    count: 3,
    estimateSize: () => 96,
    getScrollElement: () => null,
    scrollToFn: vi.fn(),
    observeElementRect: () => undefined,
    observeElementOffset: () => undefined,
    onChange: (instance) => heights.push(instance.getTotalSize()),
  });
  expect(virtualizer.getTotalSize()).toBe(288);
  virtualizer.resizeItems([
    [0, 60],
    [1, 72],
    [2, 88],
  ]);
  expect(heights).toEqual([220]);
  virtualizer.resizeItems([[2, 88]]);
  expect(heights).toEqual([220]);
});

it('时间线使用现成行高，不重复读取布局，隐藏时仍保留已测高度', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let timeline: ReturnType<typeof useVirtualTimeline> | undefined;
  const ids = ['fixture'];
  let active = true;
  function Fixture() {
    timeline = useVirtualTimeline({
      ids,
      orderedIds: ids,
      scope: 'fixture',
      scrollRef: useRef<HTMLDivElement>(null),
      active,
      estimateSize: () => 96,
    });
    return null;
  }
  const row = document.createElement('div');
  row.dataset.index = '0';
  const rects = vi.spyOn(row, 'getClientRects');
  const bounds = vi.spyOn(row, 'getBoundingClientRect');
  const entries = (height: number): ResizeObserverEntry => ({
    target: row,
    borderBoxSize: [{ blockSize: height, inlineSize: 100 }],
    contentBoxSize: [],
    devicePixelContentBoxSize: [],
    contentRect: new DOMRect(0, 0, 100, height),
  });
  try {
    act(() => root.render(createElement(Fixture)));
    const instance = timeline!.virtualizer;
    const measure = (entry?: ResizeObserverEntry) =>
      instance.options.measureElement(row, entry, instance);
    expect(measure(entries(42.25))).toBe(42.25);
    expect(rects).not.toHaveBeenCalled();
    expect(bounds).not.toHaveBeenCalled();

    const one = [new DOMRect(0, 0, 100, 51.75)];
    rects.mockReturnValue(Object.assign(one, { item: (index: number) => one[index]! }));
    expect(measure()).toBe(51.75);
    expect(bounds).not.toHaveBeenCalled();

    const viewport = document.createElement('div');
    let width = 600;
    let height = 400;
    Object.defineProperties(viewport, {
      clientWidth: { get: () => width },
      clientHeight: { get: () => height },
    });
    let notify: ResizeObserverCallback | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notify = callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    instance.scrollElement = viewport;
    instance.targetWindow = window;
    const resized = vi.fn();
    const cleanup = instance.options.observeElementRect(instance, resized);
    expect(resized).toHaveBeenLastCalledWith({ width, height });
    width = height = 0;
    notify!([], {} as ResizeObserver);
    expect(resized).toHaveBeenCalledTimes(1);
    width = 500;
    height = 300;
    notify!([], {} as ResizeObserver);
    expect(resized).toHaveBeenLastCalledWith({ width, height });
    cleanup?.();

    viewport.scrollTop = 120;
    const offsets = vi.fn();
    const stopOffsets = instance.options.observeElementOffset(instance, offsets);
    viewport.dispatchEvent(new Event('scroll'));
    expect(offsets).toHaveBeenLastCalledWith(120, true);
    act(() => {
      active = false;
      root.render(createElement(Fixture));
    });
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event('scroll'));
    expect(offsets).toHaveBeenCalledTimes(1);
    act(() => {
      active = true;
      root.render(createElement(Fixture));
    });
    viewport.scrollTop = 180;
    viewport.dispatchEvent(new Event('scroll'));
    expect(offsets).toHaveBeenLastCalledWith(180, true);
    stopOffsets?.();

    const fragments = [new DOMRect(0, 0, 100, 20), new DOMRect(0, 20, 100, 30)];
    rects.mockReturnValue(Object.assign(fragments, { item: (index: number) => fragments[index]! }));
    bounds.mockReturnValue(new DOMRect(0, 0, 100, 50.5));
    expect(measure()).toBe(50.5);
    expect(bounds).toHaveBeenCalledOnce();

    bounds.mockClear();
    rects.mockReturnValue(Object.assign([], { item: () => new DOMRect() }));
    expect(measure(entries(0))).toBe(96);
    instance.itemSizeCache.set('fixture', 51.75);
    expect(measure(entries(0))).toBe(51.75);
    expect(measure()).toBe(51.75);
    expect(bounds).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('iOS 惯性中卡帧超过 150ms 不提前冲刷 _holdOffset，惯性停稳后才落写', () => {
  vi.useFakeTimers();
  const originalUA = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 WeQRemote',
  });
  _resetIOSDetectionForTests();
  try {
    const scrollEl = document.createElement('div');
    let scrollTop = 200;
    let scrollHeight = 2000;
    Object.defineProperties(scrollEl, {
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
    const writes: number[] = [];
    let keys = Array.from({ length: 40 }, (_, i) => `m-${i + 20}`);
    const makeOptions = () => ({
      count: keys.length,
      getItemKey: (i: number) => keys[i]!,
      estimateSize: () => 50,
      anchorTo: 'end' as const,
      getScrollElement: () => scrollEl,
      scrollToFn: (offset: number, opts: { adjustments?: number }) => {
        const next = offset + (opts.adjustments ?? 0);
        writes.push(next);
        scrollTop = next;
      },
      observeElementRect: (
        _instance: unknown,
        cb: (rect: { width: number; height: number }) => void,
      ) => {
        cb({ width: 390, height: 400 });
        return () => {};
      },
      observeElementOffset: (
        _instance: unknown,
        cb: (offset: number, scrolling: boolean) => void,
      ) => {
        const onScroll = () => cb(scrollTop, true);
        scrollEl.addEventListener('scroll', onScroll);
        return () => scrollEl.removeEventListener('scroll', onScroll);
      },
      onChange: (instance: Virtualizer<HTMLElement, HTMLElement>) => {
        scrollHeight = instance.getTotalSize();
      },
    });
    const virtualizer = new Virtualizer<HTMLElement, HTMLElement>(makeOptions());
    const unmount = virtualizer._didMount();
    virtualizer._willUpdate();
    writes.length = 0;

    // 模拟一次拖拽松手进入惯性
    scrollEl.dispatchEvent(new Event('touchstart'));
    scrollTop = 150;
    scrollEl.dispatchEvent(new Event('scroll'));
    scrollEl.dispatchEvent(new Event('touchend'));

    // 惯性中前置插入 20 条旧消息（估算总高 +1000px），应暂存入 _holdOffset 而非直接写 scrollTop
    keys = [...Array.from({ length: 20 }, (_, i) => `m-${i}`), ...keys];
    virtualizer.setOptions(makeOptions());
    virtualizer._willUpdate();
    expect(virtualizer.getHoldOffset()).toBe(1000);
    expect(writes).toEqual([]);

    // 模拟主线程卡顿超过 150ms 未收到 scroll 事件，但原生惯性仍在把 scrollTop 往上带
    scrollTop = 90;
    vi.advanceTimersByTime(150);
    expect(virtualizer.getHoldOffset()).toBe(1000);
    expect(writes).toEqual([]);

    // 惯性彻底停稳后（再过 150ms 位置不再变化），才冲刷 _holdOffset，且写入漂移后的精确位置 90 + 1000 = 1090
    vi.advanceTimersByTime(150);
    expect(virtualizer.getHoldOffset()).toBe(0);
    expect(writes.at(-1)).toBe(1090);
    unmount();
  } finally {
    if (originalUA) Object.defineProperty(navigator, 'userAgent', originalUA);
    _resetIOSDetectionForTests();
    vi.useRealTimers();
  }
});

it('iOS 惯性或越界回弹期间调用 scrollToEnd 会先刹停惯性、清回弹、冲刷 _holdOffset 再落到底部', () => {
  vi.useFakeTimers({
    toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'],
  });
  const originalUA = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 WeQRemote',
  });
  _resetIOSDetectionForTests();
  try {
    const scrollEl = document.createElement('div');
    let scrollTop = 100;
    let scrollHeight = 2000;
    Object.defineProperties(scrollEl, {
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
    const writes: number[] = [];
    let keys = Array.from({ length: 40 }, (_, i) => `m-${i + 20}`);
    const makeOptions = () => ({
      count: keys.length,
      getItemKey: (i: number) => keys[i]!,
      estimateSize: () => 50,
      anchorTo: 'end' as const,
      getScrollElement: () => scrollEl,
      scrollToFn: (offset: number, opts: { adjustments?: number }) => {
        const next = offset + (opts.adjustments ?? 0);
        writes.push(next);
        scrollTop = next;
      },
      observeElementRect: (
        _instance: unknown,
        cb: (rect: { width: number; height: number }) => void,
      ) => {
        cb({ width: 390, height: 400 });
        return () => {};
      },
      observeElementOffset: (
        _instance: unknown,
        cb: (offset: number, scrolling: boolean) => void,
      ) => {
        const onScroll = () => cb(scrollTop, true);
        scrollEl.addEventListener('scroll', onScroll);
        return () => scrollEl.removeEventListener('scroll', onScroll);
      },
      onChange: (instance: Virtualizer<HTMLElement, HTMLElement>) => {
        scrollHeight = instance.getTotalSize();
      },
    });
    const virtualizer = new Virtualizer<HTMLElement, HTMLElement>(makeOptions());
    const unmount = virtualizer._didMount();
    virtualizer._willUpdate();
    writes.length = 0;

    // 拖到顶部进入越界回弹后松手，同时补入 20 条旧消息产生 _holdOffset=1000
    scrollEl.dispatchEvent(new Event('touchstart'));
    scrollTop = -24;
    scrollEl.dispatchEvent(new Event('scroll'));
    scrollEl.dispatchEvent(new Event('touchend'));
    keys = [...Array.from({ length: 20 }, (_, i) => `m-${i}`), ...keys];
    virtualizer.setOptions(makeOptions());
    virtualizer._willUpdate();
    expect(virtualizer.getHoldOffset()).toBe(1000);

    // 接近 150ms 尾部边界时点回到底部：150ms 计时器触发时 _momentumStop 尚未完成，不能抢跑关闭惯性尾
    vi.advanceTimersByTime(140);
    virtualizer.scrollToEnd({ behavior: 'auto' });
    expect(virtualizer.getScrollPhase()).toBe('queued');
    expect(scrollEl.style.getPropertyValue('overflow-y')).toBe('hidden');
    // 10ms 后 150ms 尾部计时器到期，此时仍应保持 queued 与 overflow-y: hidden 等待两帧杀停
    vi.advanceTimersByTime(12);
    expect(virtualizer.getScrollPhase()).toBe('queued');
    expect(scrollEl.style.getPropertyValue('overflow-y')).toBe('hidden');
    // WebKit 在 overflow-y:hidden 时把越界 scrollTop 夹回 0，两帧后正式落到底部
    scrollTop = 0;
    vi.advanceTimersByTime(32);
    expect(scrollEl.style.getPropertyValue('overflow-y')).toBe('');
    expect(virtualizer.getHoldOffset()).toBe(0);
    expect(virtualizer.getScrollPhase()).toBe('instant');
    // 最终写入的是冲刷 _holdOffset 后完整高度的底部（3000 - 400 = 2600）
    expect(writes.at(-1)).toBe(2600);
    unmount();
  } finally {
    if (originalUA) Object.defineProperty(navigator, 'userAgent', originalUA);
    _resetIOSDetectionForTests();
    vi.useRealTimers();
  }
});

it('syncScrollOffset 立即推进虚拟偏移，临近已挂载缓冲边缘前提前补挂新行', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const messages = Array.from({ length: 300 }, (_, index) => `m-${index}`);
  let latestItems: ReadonlyArray<{ index: number }> = [];
  let scrollNode: HTMLDivElement | null = null;
  let currentScrollTop = 0;

  function Fixture() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const timeline = useVirtualTimeline({
      ids: messages,
      orderedIds: messages,
      scope: 'early-commit',
      scrollRef,
      estimateSize: () => 50,
    });
    latestItems = timeline.items;
    return createElement('div', {
      ref: (node: HTMLDivElement | null) => {
        scrollRef.current = node;
        if (node && node !== scrollNode) {
          scrollNode = node;
          Object.defineProperties(node, {
            clientWidth: { configurable: true, value: 600 },
            clientHeight: { configurable: true, value: 400 },
            scrollHeight: { configurable: true, value: 15000 },
            scrollTop: {
              configurable: true,
              get: () => currentScrollTop,
              set: (value: number) => {
                currentScrollTop = value;
              },
            },
          });
        }
      },
    });
  }

  try {
    act(() => root.render(createElement(Fixture)));
    const viewport = timelineViewport(scrollNode!);
    expect(viewport?.syncScrollOffset).toBeTypeOf('function');

    // 通过 syncScrollOffset 直接跳到中段（模拟拖拽滚动条在 rAF 内写入 scrollTop），无需等待原生 scroll 事件
    act(() => {
      currentScrollTop = 7500; // 第 150 行
      viewport!.syncScrollOffset!();
    });
    const mountedAfterJump = new Set(latestItems.map((item) => item.index));
    expect(mountedAfterJump.has(150)).toBe(true);
    expect(mountedAfterJump.has(157)).toBe(true);

    // 逼近已挂载缓冲底沿（可视行仍全部在缓冲内，但前瞻 lead 已超出缓冲）时应提前扩展挂载范围
    const maxMounted = Math.max(...mountedAfterJump);
    act(() => {
      // 将视口底部推进到 maxMounted - 1，此时可视行均已挂载，但前瞻 lead 触及未挂载行
      currentScrollTop = (maxMounted - 8) * 50;
      viewport!.syncScrollOffset!();
    });
    const maxMountedAfterAdvance = Math.max(...latestItems.map((item) => item.index));
    expect(maxMountedAfterAdvance).toBeGreaterThan(maxMounted);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
