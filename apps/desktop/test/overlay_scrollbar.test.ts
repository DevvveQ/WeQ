import { act, createElement as h, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayScrollbar } from '../src/renderer/src/components/OverlayScrollbar';
import { registerWindowedListSync } from '../src/renderer/src/components/WindowedList.shared';
import { RenderDocumentContext } from '../src/renderer/src/lib/renderDocument';

let nextFrameId = 1;
let frames = new Map<number, FrameRequestCallback>();

function flushFrames(): void {
  let guard = 0;
  while (frames.size > 0 && guard < 10) {
    const batch = [...frames.values()];
    frames = new Map();
    act(() => {
      for (const callback of batch) callback(16 * (guard + 1));
    });
    guard += 1;
  }
}

function mockScrollMetrics(
  element: HTMLElement,
  {
    top = 0,
    left = 0,
    width = 300,
    height = 400,
    scrollHeight = 2000,
    scrollTop = 0,
  }: {
    top?: number;
    left?: number;
    width?: number;
    height?: number;
    scrollHeight?: number;
    scrollTop?: number;
  } = {},
): { setScrollHeight: (next: number) => void } {
  let currentScrollTop = scrollTop;
  let currentScrollHeight = scrollHeight;
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: height });
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => currentScrollHeight,
  });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => currentScrollTop,
    set: (value: number) => {
      currentScrollTop = value;
    },
  });
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, top, width, height));
  return {
    setScrollHeight: (next: number) => {
      currentScrollHeight = next;
    },
  };
}

describe('OverlayScrollbar', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    nextFrameId = 1;
    frames = new Map();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('同级滚动条在指针从容器移入滑块、回移容器及从滑块直接离开时保持稳定不闪退', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    function Harness({ refreshKey = 'k1' }: { refreshKey?: string }) {
      const ref = useRef<HTMLDivElement | null>(null);
      return h(
        'div',
        { className: 'pane', style: { position: 'relative' } },
        h('div', { ref, className: 'scroll-target' }, h('div', { style: { height: 2000 } })),
        h(OverlayScrollbar, {
          scrollRef: ref,
          className: 'weq-sidebar-scrollbar',
          refreshKey,
        }),
      );
    }

    const outside = document.createElement('div');
    document.body.append(outside);
    try {
      act(() => root.render(h(Harness)));
      const target = host.querySelector<HTMLElement>('.scroll-target')!;
      mockScrollMetrics(target);
      flushFrames();

      const scrollbar = host.querySelector<HTMLElement>('.weq-custom-scrollbar')!;
      const thumb = host.querySelector<HTMLElement>('.weq-custom-scrollbar-thumb')!;
      expect(scrollbar).not.toBeNull();
      expect(scrollbar.hasAttribute('data-windowed-scrollbar')).toBe(true);
      expect(scrollbar.classList.contains('is-visible')).toBe(false);

      // 1. 进入滚动容器 → 显示滚动条
      act(() => {
        target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      });
      flushFrames();
      expect(scrollbar.classList.contains('is-visible')).toBe(true);

      // 2. 指针从滚动容器移到同级滑块 → 即使目标触发 mouseleave，也不隐藏
      act(() => {
        target.dispatchEvent(
          new MouseEvent('mouseleave', { bubbles: false, relatedTarget: thumb }),
        );
        thumb.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: target }));
      });
      flushFrames();
      expect(scrollbar.classList.contains('is-visible')).toBe(true);

      // 3. 指针从滑块直接离开到外部 → 隐藏
      act(() => {
        thumb.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: outside }));
      });
      flushFrames();
      expect(scrollbar.classList.contains('is-visible')).toBe(false);

      // 4. 指针从滑块回移到滚动容器 → 保持可见，离开容器后再隐藏
      act(() => {
        target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
        target.dispatchEvent(
          new MouseEvent('mouseleave', { bubbles: false, relatedTarget: thumb }),
        );
        thumb.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: target }));
        thumb.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: target }));
      });
      flushFrames();
      expect(scrollbar.classList.contains('is-visible')).toBe(true);

      act(() => {
        target.dispatchEvent(
          new MouseEvent('mouseleave', { bubbles: false, relatedTarget: outside }),
        );
      });
      flushFrames();
      expect(scrollbar.classList.contains('is-visible')).toBe(false);
    } finally {
      outside.remove();
      act(() => root.unmount());
      host.remove();
    }
  });

  it('仅响应左键拖拽、过滤异指针、释放捕获，且在滑块上松手不闪隐', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    function Harness() {
      const ref = useRef<HTMLDivElement | null>(null);
      return h(
        'div',
        { className: 'pane', style: { position: 'relative' } },
        h('div', { ref, className: 'scroll-target' }, h('div', { style: { height: 2000 } })),
        h(OverlayScrollbar, {
          scrollRef: ref,
          className: 'weq-message-scrollbar',
          refreshKey: 'drag',
        }),
      );
    }

    try {
      act(() => root.render(h(Harness)));
      const target = host.querySelector<HTMLElement>('.scroll-target')!;
      mockScrollMetrics(target, { height: 400, scrollHeight: 2000, scrollTop: 0 });
      flushFrames();

      const scrollbar = host.querySelector<HTMLElement>('.weq-custom-scrollbar')!;
      const thumb = host.querySelector<HTMLElement>('.weq-custom-scrollbar-thumb')!;
      const setCapture = vi.fn();
      const hasCapture = vi.fn(() => true);
      const releaseCapture = vi.fn();
      thumb.setPointerCapture = setCapture;
      thumb.hasPointerCapture = hasCapture;
      thumb.releasePointerCapture = releaseCapture;

      // 右键按下不应触发拖拽
      act(() => {
        thumb.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 2,
            pointerId: 1,
            clientY: 20,
          }),
        );
      });
      flushFrames();
      expect(scrollbar.classList.contains('is-dragging')).toBe(false);
      expect(target.scrollTop).toBe(0);

      // 左键按下拖拽
      act(() => {
        thumb.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 1,
            clientY: 20,
          }),
        );
      });
      flushFrames();
      expect(setCapture).toHaveBeenCalledWith(1);
      expect(scrollbar.classList.contains('is-dragging')).toBe(true);
      expect(scrollbar.classList.contains('is-visible')).toBe(true);

      // 其他 pointerId 不应干扰当前拖拽
      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientY: 200 }),
        );
        window.dispatchEvent(
          new PointerEvent('pointerup', { bubbles: true, pointerId: 2, clientY: 200 }),
        );
      });
      flushFrames();
      expect(target.scrollTop).toBe(0);
      expect(scrollbar.classList.contains('is-dragging')).toBe(true);

      // 同 pointerId 拖动更新 scrollTop
      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientY: 120 }),
        );
      });
      flushFrames();
      expect(target.scrollTop).toBeGreaterThan(0);

      // 松手时指针仍停在滑块上（不在 target 上）→ 释放 capture 并保持可见
      const origMatches = Element.prototype.matches;
      vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
        this: Element,
        selector: string,
      ) {
        if (selector === ':hover') return this === scrollbar;
        return origMatches.call(this, selector);
      });

      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientY: 120 }),
        );
      });
      flushFrames();
      expect(releaseCapture).toHaveBeenCalledWith(1);
      expect(scrollbar.classList.contains('is-dragging')).toBe(false);
      expect(scrollbar.classList.contains('is-visible')).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('拖拽期间容器变为不可滚动时自动中止拖拽并移除全局监听', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    function Harness() {
      const ref = useRef<HTMLDivElement | null>(null);
      return h(
        'div',
        { className: 'pane', style: { position: 'relative' } },
        h('div', { ref, className: 'scroll-target' }, h('div', { style: { height: 2000 } })),
        h(OverlayScrollbar, {
          scrollRef: ref,
          className: 'weq-message-scrollbar',
          refreshKey: 'shrink',
        }),
      );
    }

    try {
      act(() => root.render(h(Harness)));
      const target = host.querySelector<HTMLElement>('.scroll-target')!;
      const metrics = mockScrollMetrics(target, { height: 400, scrollHeight: 2000, scrollTop: 0 });
      flushFrames();

      const thumb = host.querySelector<HTMLElement>('.weq-custom-scrollbar-thumb')!;
      act(() => {
        thumb.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 3,
            clientY: 20,
          }),
        );
      });
      flushFrames();
      expect(host.querySelector('.weq-custom-scrollbar.is-dragging')).not.toBeNull();

      // 内容缩短至不可滚动并触发滚动刷新
      metrics.setScrollHeight(300);
      act(() => {
        target.dispatchEvent(new Event('scroll'));
      });
      flushFrames();
      expect(host.querySelector('.weq-custom-scrollbar')).toBeNull();

      // 恢复可滚后，先前未收到 pointerup 的监听必须已清理，不再写入 scrollTop 或卡在 is-dragging
      metrics.setScrollHeight(2000);
      act(() => {
        window.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, pointerId: 3, clientY: 200 }),
        );
        target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      });
      flushFrames();
      expect(target.scrollTop).toBe(0);
      const restored = host.querySelector<HTMLElement>('.weq-custom-scrollbar')!;
      expect(restored.classList.contains('is-dragging')).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('独立弹出窗口内将拖拽事件绑定到目标所属 defaultView', () => {
    const popupView = new EventTarget() as unknown as Window;
    const popupFrames = new Map<number, FrameRequestCallback>();
    let popupFrameId = 1;
    popupView.requestAnimationFrame = (callback: FrameRequestCallback) => {
      const id = popupFrameId++;
      popupFrames.set(id, callback);
      return id;
    };
    popupView.cancelAnimationFrame = (id: number) => {
      popupFrames.delete(id);
    };
    (popupView as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      ResizeObserver;
    (popupView as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
      MutationObserver;
    const flushPopupFrames = () => {
      let guard = 0;
      while (popupFrames.size > 0 && guard < 10) {
        const batch = [...popupFrames.values()];
        popupFrames.clear();
        act(() => {
          for (const callback of batch) callback(16 * (guard + 1));
        });
        guard += 1;
      }
    };

    const fakeDoc = Object.create(document) as Document;
    Object.defineProperty(fakeDoc, 'defaultView', { configurable: true, value: popupView });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    function Harness() {
      const ref = useRef<HTMLDivElement | null>(null);
      return h(
        RenderDocumentContext.Provider,
        { value: fakeDoc },
        h(
          'div',
          { className: 'pane', style: { position: 'relative' } },
          h(
            'div',
            {
              ref: (element: HTMLDivElement | null) => {
                ref.current = element;
                if (element && element.ownerDocument !== fakeDoc) {
                  Object.defineProperty(element, 'ownerDocument', {
                    configurable: true,
                    value: fakeDoc,
                  });
                  mockScrollMetrics(element, { height: 400, scrollHeight: 2000, scrollTop: 0 });
                }
              },
              className: 'scroll-target',
            },
            h('div', { style: { height: 2000 } }),
          ),
          h(OverlayScrollbar, {
            scrollRef: ref,
            className: 'weq-message-scrollbar',
            refreshKey: 'popup',
          }),
        ),
      );
    }

    try {
      act(() => root.render(h(Harness)));
      const target = host.querySelector<HTMLElement>('.scroll-target')!;
      flushPopupFrames();

      const thumb = host.querySelector<HTMLElement>('.weq-custom-scrollbar-thumb')!;
      act(() => {
        thumb.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 9,
            clientY: 20,
          }),
        );
      });
      flushPopupFrames();
      expect(host.querySelector('.weq-custom-scrollbar.is-dragging')).not.toBeNull();

      // 在子窗口 view 上移动并松开指针应正常滚动并结束拖拽
      act(() => {
        popupView.dispatchEvent(
          new PointerEvent('pointermove', { bubbles: true, pointerId: 9, clientY: 140 }),
        );
      });
      flushPopupFrames();
      expect(target.scrollTop).toBeGreaterThan(0);

      act(() => {
        popupView.dispatchEvent(
          new PointerEvent('pointerup', { bubbles: true, pointerId: 9, clientY: 140 }),
        );
      });
      flushPopupFrames();
      expect(host.querySelector('.weq-custom-scrollbar.is-dragging')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('高回报率拖拽单帧多次 pointermove 合并为一次写入并同帧同步虚拟列表，同帧松手不丢终值', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const syncCalls: number[] = [];

    function Harness() {
      const ref = useRef<HTMLDivElement | null>(null);
      return h(
        'div',
        { className: 'pane', style: { position: 'relative' } },
        h('div', { ref, className: 'scroll-target' }, h('div', { style: { height: 20000 } })),
        h(OverlayScrollbar, {
          scrollRef: ref,
          className: 'weq-message-scrollbar',
          refreshKey: 'coalesce',
        }),
      );
    }

    try {
      act(() => root.render(h(Harness)));
      const target = host.querySelector<HTMLElement>('.scroll-target')!;
      let scrollTop = 0;
      const writes: number[] = [];
      Object.defineProperties(target, {
        clientWidth: { configurable: true, value: 300 },
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, value: 20000 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value;
            writes.push(value);
          },
        },
      });
      vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
      const releaseSync = registerWindowedListSync(target, () => syncCalls.push(scrollTop));
      try {
        flushFrames();
        const thumb = host.querySelector<HTMLElement>('.weq-custom-scrollbar-thumb')!;
        act(() => {
          thumb.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId: 5,
              clientY: 20,
            }),
          );
        });
        flushFrames();
        writes.length = 0;
        syncCalls.length = 0;

        // 单帧内连续 3 次 pointermove，尚未到 rAF 前不应反复写 scrollTop。
        act(() => {
          window.dispatchEvent(
            new PointerEvent('pointermove', { bubbles: true, pointerId: 5, clientY: 60 }),
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', { bubbles: true, pointerId: 5, clientY: 100 }),
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', { bubbles: true, pointerId: 5, clientY: 160 }),
          );
        });
        expect(writes).toHaveLength(0);
        expect(syncCalls).toHaveLength(0);

        flushFrames();
        expect(writes).toHaveLength(1);
        expect(syncCalls).toEqual(writes);
        const midTop = writes[0]!;
        expect(midTop).toBeGreaterThan(0);

        // 在下一帧 rAF 到达前先移动再松手，pointerup 必须立即提交最终位置。
        act(() => {
          window.dispatchEvent(
            new PointerEvent('pointermove', { bubbles: true, pointerId: 5, clientY: 240 }),
          );
          window.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerId: 5, clientY: 240 }),
          );
        });
        expect(scrollTop).toBeGreaterThan(midTop);
        expect(syncCalls.at(-1)).toBe(scrollTop);
      } finally {
        releaseSync();
      }
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('1x DPR 亚像素取整导致 scrollTop 写入后未变化时，不误触 syncScrollOffset 锁死滚动状态', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const syncCalls: number[] = [];

    function Harness() {
      const ref = useRef<HTMLDivElement | null>(null);
      return h(
        'div',
        { className: 'pane', style: { position: 'relative' } },
        h('div', { ref, className: 'scroll-target' }, h('div', { style: { height: 500 } })),
        h(OverlayScrollbar, {
          scrollRef: ref,
          className: 'weq-message-scrollbar',
          refreshKey: 'subpixel-round',
        }),
      );
    }

    try {
      act(() => root.render(h(Harness)));
      const target = host.querySelector<HTMLElement>('.scroll-target')!;
      let scrollTop = 0;
      Object.defineProperties(target, {
        clientWidth: { configurable: true, value: 300 },
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, value: 500 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            // 模拟 1x 屏幕浏览器把亚像素滚动取整回原值（且不派发原生 scroll 事件）。
            scrollTop = Math.floor(value);
          },
        },
      });
      vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
      const releaseSync = registerWindowedListSync(target, () => syncCalls.push(scrollTop));
      try {
        flushFrames();
        const thumb = host.querySelector<HTMLElement>('.weq-custom-scrollbar-thumb')!;
        act(() => {
          thumb.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId: 9,
              clientY: 20,
            }),
          );
        });
        flushFrames();
        syncCalls.length = 0;

        // 极小拖拽产生亚像素目标值，被浏览器 floor 回 0，不应触发同帧 syncScrollOffset。
        act(() => {
          window.dispatchEvent(
            new PointerEvent('pointermove', { bubbles: true, pointerId: 9, clientY: 20.1 }),
          );
        });
        flushFrames();
        expect(scrollTop).toBe(0);
        expect(syncCalls).toHaveLength(0);

        act(() => {
          window.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerId: 9, clientY: 20.1 }),
          );
        });
      } finally {
        releaseSync();
      }
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
