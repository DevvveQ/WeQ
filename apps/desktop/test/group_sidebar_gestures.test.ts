import { act, createElement, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileNavigationRuntime } from '../src/renderer/src/components/MobileNavigationRuntime';
import { useGroupSidebarEdgeSwipe } from '../src/renderer/src/hooks/useGroupSidebarEdgeSwipe';
import { useMobileBack } from '../src/renderer/src/hooks/useMobileNavigation';
import { MessageRow } from '../src/renderer/src/im-template/template/messageRow';
import { createTemplateDemoData } from './support/templateDemoData';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) =>
        key === 'useQuery'
          ? () => ({ data: undefined, isLoading: false })
          : key === 'useMutation'
            ? () => ({ mutate: vi.fn(), isLoading: false })
            : proxy(),
    });
  return { trpc: proxy(), client: proxy() };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let animations: Array<{
  target: HTMLElement;
  finish: () => void;
  cancel: ReturnType<typeof vi.fn>;
}>;

function dispatchTouch(target: Element, type: string, x: number, y = 260, count = 1) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const point = { identifier: 1, target, clientX: x, clientY: y };
  Object.defineProperties(event, {
    touches: {
      value: type === 'touchend' || type === 'touchcancel' ? [] : Array(count).fill(point),
    },
    changedTouches: { value: [point] },
  });
  target.dispatchEvent(event);
  return event;
}

function SidebarSwipeFixture() {
  const shellRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [dragging, setDragging] = useState(false);

  useGroupSidebarEdgeSwipe({
    paneRef,
    enabled: !open,
    onDragStateChange: setDragging,
    onCommitOpen: () => setOpen(true),
  });

  useMobileBack(
    open,
    () => setOpen(false),
    20,
    () => paneRef.current?.querySelector<HTMLElement>('.group-info-panel') ?? null,
    'overlay',
  );

  return createElement(
    'div',
    { ref: shellRef, className: 'weq-web-shell' },
    createElement(MobileNavigationRuntime, { root: shellRef }),
    createElement(
      'section',
      {
        ref: paneRef,
        className: 'chat-pane with-group-info has-compact-header',
      },
      createElement('header', { className: 'chat-header' }, '顶栏'),
      createElement(
        'div',
        { className: 'message-scroll' },
        createElement('div', { 'data-testid': 'timeline-body' }, '消息列表'),
      ),
      createElement('footer', { className: 'composer' }, '输入区'),
      open || dragging
        ? createElement(
            'aside',
            {
              className: 'group-info-panel weq-group-sections',
              'data-open': open ? 'true' : 'false',
            },
            '群聊侧栏内容',
          )
        : null,
    ),
  );
}

describe('竖屏群聊侧栏边缘拉出与返回手势', () => {
  beforeEach(() => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (media) =>
        Object.assign(new EventTarget(), {
          matches: media.includes('max-width'),
          media,
        }) as MediaQueryList,
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 390,
      bottom: 844,
      width: 390,
      height: 844,
      toJSON: () => ({}),
    });
    animations = [];
    vi.spyOn(HTMLElement.prototype, 'animate').mockImplementation(function (this: HTMLElement) {
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const cancel = vi.fn();
      animations.push({ target: this, finish, cancel });
      return { finished, cancel } as unknown as Animation;
    });
    vi.spyOn(window.history, 'pushState').mockImplementation(() => {});
    vi.spyOn(window.history, 'back').mockImplementation(() => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('从屏幕右边缘向左拉出可跟手打开全屏群聊侧栏，随后可从左边缘右滑返回关闭', async () => {
    await act(async () => root.render(createElement(SidebarSwipeFixture)));
    const body = host.querySelector('[data-testid="timeline-body"]')!;

    act(() => {
      dispatchTouch(body, 'touchstart', 384);
      dispatchTouch(body, 'touchmove', 220);
    });
    const panel = host.querySelector<HTMLElement>('.group-info-panel');
    expect(panel).not.toBeNull();
    expect(panel?.dataset.open).toBe('false');
    expect(panel?.style.translate).toBe('226px 0');

    act(() => {
      dispatchTouch(body, 'touchend', 220);
    });
    const animationsBeforeCommit = animations.length;
    await act(async () => animations.at(-1)!.finish());
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(host.querySelector<HTMLElement>('.group-info-panel')?.dataset.open).toBe('true');
    // 提交打开后不应再被页面级导航运行时重播一次滑入动画。
    expect(animations.length).toBe(animationsBeforeCommit);

    // 拉出后无需曾经点过按钮，直接从屏幕左边缘向右滑即可返回关闭。
    const openedPanel = host.querySelector<HTMLElement>('.group-info-panel')!;
    act(() => {
      dispatchTouch(openedPanel, 'touchstart', 6);
      dispatchTouch(openedPanel, 'touchmove', 180);
    });
    expect(openedPanel.style.transform).toBe('translateX(174px)');
    act(() => {
      dispatchTouch(openedPanel, 'touchend', 180);
    });
    await act(async () => animations.at(-1)!.finish());
    expect(host.querySelector('.group-info-panel')).toBeNull();
  });

  it('非右边缘起手、顶栏或输入区起手、以及未达阈值松手均不打开群聊侧栏', async () => {
    await act(async () => root.render(createElement(SidebarSwipeFixture)));
    const body = host.querySelector('[data-testid="timeline-body"]')!;
    const header = host.querySelector('.chat-header')!;
    const composer = host.querySelector('.composer')!;

    // 中部左滑留给消息左滑引用
    act(() => {
      dispatchTouch(body, 'touchstart', 260);
      dispatchTouch(body, 'touchmove', 100);
      dispatchTouch(body, 'touchend', 100);
    });
    expect(host.querySelector('.group-info-panel')).toBeNull();

    // 顶栏与输入区右缘不误触
    for (const target of [header, composer]) {
      act(() => {
        dispatchTouch(target, 'touchstart', 384);
        dispatchTouch(target, 'touchmove', 180);
        dispatchTouch(target, 'touchend', 180);
      });
      expect(host.querySelector('.group-info-panel')).toBeNull();
    }

    // 右缘短滑松手回弹，不打开
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    act(() => {
      dispatchTouch(body, 'touchstart', 386);
      now = 1500;
      dispatchTouch(body, 'touchmove', 360);
      dispatchTouch(body, 'touchend', 360);
    });
    await act(async () => animations.at(-1)!.finish());
    expect(host.querySelector('.group-info-panel')).toBeNull();
  });

  it('竖屏群聊右边缘 24px 内左滑不触发消息引用，非边缘区域正常触发引用', async () => {
    const demo = createTemplateDemoData();
    const group = demo.conversations.find((item) => item.type === 'group')!;
    const message = demo.messages[0]!;
    const onSwipeReply = vi.fn();

    await act(async () =>
      root.render(
        createElement(
          'section',
          { className: 'chat-pane with-group-info has-compact-header' },
          createElement(
            'div',
            { className: 'message-scroll' },
            createElement(MessageRow, {
              user: demo.user,
              conversation: group,
              message,
              onSwipeReply,
            }),
          ),
        ),
      ),
    );

    const line = host.querySelector<HTMLElement>('.message-line')!;
    line.setPointerCapture = vi.fn();

    const pointerEvent = (type: string, clientX: number, clientY = 200) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: 'touch' },
        pointerId: { value: 1 },
        isPrimary: { value: true },
        button: { value: 0 },
        clientX: { value: clientX },
        clientY: { value: clientY },
      });
      return event;
    };

    // 右缘 24px 内起手：让位给侧栏，不触发引用
    act(() => {
      line.dispatchEvent(pointerEvent('pointerdown', 382));
      line.dispatchEvent(pointerEvent('pointermove', 300));
      line.dispatchEvent(pointerEvent('pointerup', 300));
    });
    expect(onSwipeReply).not.toHaveBeenCalled();

    // 常规区域起手：正常左滑引用
    act(() => {
      line.dispatchEvent(pointerEvent('pointerdown', 280));
      line.dispatchEvent(pointerEvent('pointermove', 200));
      line.dispatchEvent(pointerEvent('pointerup', 200));
    });
    expect(onSwipeReply).toHaveBeenCalledWith(message);
  });
});
