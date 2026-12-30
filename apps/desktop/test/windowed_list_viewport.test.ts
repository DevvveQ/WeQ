import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WindowedList } from '../src/renderer/src/components/WindowedList';
import { visibleListRange } from '../src/renderer/src/components/WindowedList.shared';

it('主列表回滑时把额外缓冲移到上方，窗口交集不重绘', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const items = Array.from({ length: 1000 }, (_, index) => String(index));
  const renderItem = vi.fn((id: string) => createElement('button', null, id));
  try {
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items,
          rowHeight: 50,
          height: 400,
          bufferScreens: 1,
          itemKey: (id) => id,
          renderItem,
        }),
      ),
    );
    const list = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(list, 'clientHeight', { value: 400 });
    function scrollToRow(index: number) {
      act(() => {
        list.scrollTop = index * 50;
        list.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    }
    scrollToRow(100);
    renderItem.mockClear();
    scrollToRow(94);
    const previous = visibleListRange(items.length, 50, 400, 5000, 1);
    const current = visibleListRange(items.length, 50, 400, 4700, 1, true);
    expect(current.start).toBe(78);
    expect(host.querySelector('button')?.textContent).toBe('78');
    expect(renderItem).toHaveBeenCalledTimes(previous.start - current.start);
    expect(host.querySelectorAll('button')).toHaveLength(32);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('预取回调只报告真实可视行，不含虚拟列表预留行', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'),
    root = createRoot(host);
  const visible = vi.fn();
  try {
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items: Array.from({ length: 100 }, (_, index) => String(index)),
          rowHeight: 50,
          height: 400,
          itemKey: (item) => item,
          renderItem: (item) => createElement('button', null, item),
          onVisibleItems: visible,
        }),
      ),
    );
    const viewport = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 });
    act(() => {
      viewport.scrollTop = 500;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(visible).toHaveBeenLastCalledWith(['10', '11']);
    expect(host.querySelectorAll('button').length).toBeGreaterThan(2);
    visible.mockClear();
    for (const offset of [501, 513, 527]) {
      act(() => {
        viewport.scrollTop = offset;
        viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    }
    expect(visible).toHaveBeenCalledOnce();
    expect(visible).toHaveBeenCalledWith(['10', '11', '12']);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('列表被布局压缩后，按真实可视高度定位目标，而不是使用原始请求高度', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const items = Array.from({ length: 1000 }, (_, index) => String(index));
  const render = (target?: string, scrollAlign?: 'start', scrollRevision = 1) =>
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items,
          rowHeight: 64,
          height: 480,
          itemKey: (item) => item,
          renderItem: (item) => createElement('button', null, item),
          scrollToKey: target,
          scrollAlign,
          scrollRevision,
        }),
      ),
    );
  try {
    render();
    const viewport = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 144 });
    render('30');
    expect(viewport.scrollTop).toBe(30 * 64 - 144 / 2 + 64 / 2);
    expect(30 * 64 - viewport.scrollTop).toBeLessThan(viewport.clientHeight);
    expect(host.querySelectorAll('button').length).toBeLessThan(40);
    render('30', 'start', 2);
    expect(viewport.scrollTop).toBe(30 * 64);
    render('999', 'start', 3);
    expect(viewport.scrollTop).toBe(items.length * 64 - viewport.clientHeight);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('首屏预读覆盖恢复位置的可见行，之后滚动不重复触发', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const release = vi.fn();
  const preload = vi.fn(() => release);
  const render = (items: string[]) =>
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items,
          rowHeight: 50,
          height: 400,
          itemKey: (item) => item,
          renderItem: (item) => createElement('button', null, item),
          resetKey: items.length ? 'ready' : undefined,
          restoreScrollTop: 525,
          onInitialVisibleItems: preload,
        }),
      ),
    );
  try {
    render([]);
    expect(preload).not.toHaveBeenCalled();
    const viewport = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 100 });
    render(Array.from({ length: 100 }, (_, index) => String(index)));
    expect(preload).toHaveBeenCalledWith(['10', '11', '12']);
    act(() => {
      viewport.scrollTop = 1000;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(preload).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(release).toHaveBeenCalledOnce();
});

it('滑动只渲染新进入缓冲区的行，父层更新仍替换点击回调', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const items = Array.from({ length: 200 }, (_, index) => String(index));
  const clicked = vi.fn();
  const draw = vi.fn();
  const render = (version: number) =>
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items,
          rowHeight: 50,
          height: 400,
          itemKey: (item) => item,
          renderItem: (item) => {
            draw(item);
            return createElement('button', { onClick: () => clicked(version) }, item);
          },
        }),
      ),
    );
  try {
    render(1);
    const viewport = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(viewport, 'clientHeight', { value: 400 });
    const initial = new Set([...host.querySelectorAll('button')].map((row) => row.textContent));
    draw.mockClear();
    act(() => {
      viewport.scrollTop = 500;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    const added = [...host.querySelectorAll('button')]
      .map((row) => row.textContent)
      .filter((id) => !initial.has(id));
    expect(added.length).toBeGreaterThan(0);
    expect(draw.mock.calls.flat()).toEqual(added);
    render(2);
    host.querySelector('button')!.click();
    expect(clicked).toHaveBeenCalledWith(2);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('在缓冲区内先下滚再反向回滚时仍准确识别向上方向并把额外缓冲移至上方', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const items = Array.from({ length: 1000 }, (_, index) => String(index));
  try {
    act(() =>
      root.render(
        createElement(WindowedList<string>, {
          items,
          rowHeight: 50,
          height: 400,
          bufferScreens: 1,
          itemKey: (id) => id,
          renderItem: (id) => createElement('button', null, id),
        }),
      ),
    );
    const list = host.querySelector<HTMLDivElement>('[data-weq-windowed-list]')!;
    Object.defineProperty(list, 'clientHeight', { value: 400 });
    const scrollTo = (top: number) => {
      act(() => {
        list.scrollTop = top;
        list.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    };
    // 先跳到第 100 行（start=92, end=124, top state=5000）
    scrollTo(5000);
    // 向下微滚到 104 行（仍在缓冲内，未触发 commit，top state 仍为 5000）
    scrollTo(5200);
    // 此时反向回滚到第 97 行（first=97 < 92+6=98），真实方向为向上而非向下
    scrollTo(4850);
    const expected = visibleListRange(items.length, 50, 400, 4850, 1, true);
    expect(host.querySelector('button')?.textContent).toBe(String(expected.start));
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
