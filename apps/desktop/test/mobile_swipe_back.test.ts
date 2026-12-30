import { act, createElement, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MobileNavigationRuntime } from '../src/renderer/src/components/MobileNavigationRuntime';
import { WorkspacePage } from '../src/renderer/src/components/WorkspacePages';
import { TabActivity } from '../src/renderer/src/components/RetainedTabs';
import { mobileBack, useMobileBack } from '../src/renderer/src/hooks/useMobileNavigation';
import { useSurfaceEscape } from '../src/renderer/src/lib/surfaceEscape';
import { isMobileNavigationBusy } from '../src/renderer/src/lib/mobilePageLoading';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let closed: ReturnType<typeof vi.fn>;
let categoryBack: ReturnType<typeof vi.fn>;
let animations: Array<{
  target: HTMLElement;
  finish: () => void;
  reject: (reason?: unknown) => void;
  cancel: ReturnType<typeof vi.fn>;
}>;

function ChatOverlay({ open, close }: { open: boolean; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useSurfaceEscape(ref, close, open, true);
  return createElement(
    'div',
    { ref, role: 'dialog', hidden: !open },
    createElement('button', { onClick: close }, '关闭'),
  );
}

function ChatFixture({ retained = false }: { retained?: boolean }) {
  const shell = useRef<HTMLDivElement>(null);
  const chat = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  useMobileBack(true, closed, 10, () => chat.current);
  return createElement(
    'div',
    { ref: shell },
    createElement(MobileNavigationRuntime, { root: shell }),
    createElement(
      'div',
      { className: 'app-shell' },
      createElement('aside', { className: 'sidebar' }),
      createElement(
        'main',
        { ref: chat, className: 'chat-main' },
        createElement('button', { onClick: () => setOpen(true) }, '打开'),
      ),
    ),
    (open || retained) &&
      createPortal(
        createElement(ChatOverlay, { open, close: () => setOpen(false) }),
        document.body,
      ),
  );
}

function Fixture({ portal = false }: { portal?: boolean }) {
  const shell = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const [category, setCategory] = useState(true);
  useMobileBack(
    category,
    () => {
      categoryBack();
      setCategory(false);
    },
    30,
    () => page.current,
  );
  const content = createElement(
    'div',
    { ref: page, 'data-testid': 'category' },
    createElement('input'),
    createElement('div', { 'data-testid': 'pan', style: { touchAction: 'none' } }),
    createElement('video', { controls: true }),
    createElement('div', { 'data-no-swipe-back': true }),
    createElement('div', { 'data-testid': 'scroller', style: { overflowX: 'auto' } }),
    category ? '二级设置' : '设置分类',
  );
  return createElement(
    'div',
    { ref: shell },
    createElement(MobileNavigationRuntime, { root: shell }),
    createElement(
      WorkspacePage,
      { title: '设置', onClose: closed },
      portal ? createPortal(content, document.body) : content,
    ),
  );
}

function ModalFixture({ dismissable = true }: { dismissable?: boolean }) {
  const shell = useRef<HTMLDivElement>(null);
  const modal = useRef<HTMLDivElement>(null);
  useSurfaceEscape(modal, dismissable ? closed : undefined, true, true);
  return createElement(
    'div',
    { ref: shell },
    createElement(MobileNavigationRuntime, { root: shell }),
    createPortal(
      createElement(
        'div',
        {
          ref: modal,
          role: 'dialog',
          'aria-modal': true,
          'data-testid': 'modal',
        },
        '弹窗',
      ),
      document.body,
    ),
  );
}

beforeEach(() => {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (media) =>
      Object.assign(new EventTarget(), {
        matches: media.includes('max-width'),
        media,
      }) as MediaQueryList,
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
  animations = [];
  vi.spyOn(HTMLElement.prototype, 'animate').mockImplementation(function (this: HTMLElement) {
    let finish!: () => void;
    let reject!: (reason?: unknown) => void;
    const finished = new Promise<void>((resolve, rej) => {
      finish = resolve;
      reject = rej;
    });
    const cancel = vi.fn();
    animations.push({ target: this, finish, reject, cancel });
    return { finished, cancel } as unknown as Animation;
  });
  // 单测聚焦手势与页面提交，不依赖模拟 DOM 的浏览历史时序。
  vi.spyOn(window.history, 'pushState').mockImplementation(() => {});
  vi.spyOn(window.history, 'back').mockImplementation(() => {
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
  });
  closed = vi.fn();
  categoryBack = vi.fn();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

function touch(target: Element, type: string, x: number, y = 280, count = 1) {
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

async function paintNavigation() {
  await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

it.each(['button', 'escape', 'back', 'retained'] as const)(
  '%s 关闭浮层不让底层会话重播动画，正常进入与返回仍可用',
  async (method) => {
    await act(async () =>
      root.render(createElement(ChatFixture, { retained: method === 'retained' })),
    );
    await paintNavigation();
    expect(animations.map((animation) => animation.target)).toEqual([
      host.querySelector('.chat-main'),
    ]);
    await act(async () => animations[0]!.finish());
    animations = [];
    await act(async () => host.querySelector<HTMLButtonElement>('.chat-main button')!.click());
    await paintNavigation();
    expect(animations).toHaveLength(0);
    await act(async () => {
      if (method === 'back') expect(mobileBack()).toBe(true);
      else if (method === 'escape')
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      else document.querySelector<HTMLButtonElement>('[role="dialog"] button')!.click();
    });
    await paintNavigation();
    expect(animations).toHaveLength(0);
    expect(closed).not.toHaveBeenCalled();
    await act(async () => expect(mobileBack()).toBe(true));
    expect(closed).toHaveBeenCalledOnce();
  },
);

it('工作区只登记一次返回，二级设置先退到分类而不是关闭整页', async () => {
  await act(async () => root.render(createElement(Fixture)));
  await act(async () => {
    expect(mobileBack()).toBe(true);
  });
  expect(categoryBack).toHaveBeenCalledOnce();
  expect(closed).not.toHaveBeenCalled();
});

it('斜向起手仍按主要方向跟手，取消后完整回弹且不退出页面', async () => {
  await act(async () => root.render(createElement(Fixture)));
  const page = host.querySelector('[data-testid="category"]') as HTMLElement;
  touch(page, 'touchstart', 4);
  const move = touch(page, 'touchmove', 64, 294);
  expect(move.defaultPrevented).toBe(false);
  expect(page.style.transform).toBe('translateX(60px)');
  touch(page, 'touchcancel', 64, 294);
  expect(isMobileNavigationBusy()).toBe(true);
  await act(async () => animations.at(-1)!.finish());
  expect(page.style.transform).toBe('');
  expect(isMobileNavigationBusy()).toBe(false);
  expect(categoryBack).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
});

it('Portal 浮层可从左缘返回，页面后的其他层不响应', async () => {
  await act(async () => root.render(createElement(ModalFixture)));
  const modal = document.querySelector('[data-testid="modal"]') as HTMLElement;
  touch(modal, 'touchstart', 4);
  touch(modal, 'touchmove', 164);
  expect(modal.style.transform).toBe('translateX(160px)');
  expect(touch(modal, 'touchend', 164).defaultPrevented).toBe(true);
  await act(async () => animations.at(-1)!.finish());
  expect(closed).toHaveBeenCalledOnce();
});

it.each([
  'input',
  'video',
  '[data-testid="pan"]',
  '[data-no-swipe-back]',
  '[data-testid="scroller"]',
])('%s 保留原生编辑或横向滚动，不抢返回手势', async (selector) => {
  await act(async () => root.render(createElement(Fixture)));
  const target = host.querySelector(selector)!;
  if (selector.includes('scroller')) Object.defineProperty(target, 'scrollWidth', { value: 800 });
  touch(target, 'touchstart', 4);
  expect(touch(target, 'touchmove', 164).defaultPrevented).toBe(false);
  touch(target, 'touchend', 164);
  expect(categoryBack).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
});

it('回弹进行中不接受第二次手势，不会由旧动画清除新手势', async () => {
  await act(async () => root.render(createElement(Fixture)));
  animations = [];
  const page = host.querySelector('[data-testid="category"]') as HTMLElement;
  touch(page, 'touchstart', 4);
  touch(page, 'touchmove', 24);
  touch(page, 'touchend', 24);
  touch(page, 'touchstart', 4);
  touch(page, 'touchmove', 164);
  expect(animations).toHaveLength(1);
  expect(page.style.transform).toBe('translateX(0px)');
  await act(async () => animations[0]!.finish());
  expect(page.style.transform).toBe('');
  expect(categoryBack).not.toHaveBeenCalled();
});

it('不可关闭的顶层弹窗阻止向后操作底层页面', async () => {
  await act(async () => root.render(createElement(Fixture)));
  const blocker = document.createElement('div');
  blocker.setAttribute('role', 'dialog');
  document.body.append(blocker);
  try {
    touch(blocker, 'touchstart', 4);
    expect(touch(blocker, 'touchmove', 164).defaultPrevented).toBe(false);
    touch(blocker, 'touchend', 164);
    expect(categoryBack).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
  } finally {
    blocker.remove();
  }
});

it('离开可见标签后不遗留返回动作，再激活后恢复登记', async () => {
  const render = (active: boolean) =>
    root.render(createElement(TabActivity, { active }, createElement(Fixture)));
  await act(async () => render(true));
  await act(async () => render(false));
  expect(mobileBack()).toBe(false);
  await act(async () => render(true));
  await act(async () => {
    expect(mobileBack()).toBe(true);
  });
  expect(categoryBack).toHaveBeenCalledOnce();
  expect(closed).not.toHaveBeenCalled();
});

it('宽窗转窄窗后给已打开页面补齐返回入口', async () => {
  let narrow = false;
  vi.mocked(window.matchMedia).mockImplementation(
    (media) =>
      Object.assign(new EventTarget(), {
        matches: narrow && media.includes('max-width'),
        media,
      }) as MediaQueryList,
  );
  await act(async () => root.render(createElement(Fixture)));
  expect(mobileBack()).toBe(false);
  await act(async () => {
    narrow = true;
    window.dispatchEvent(new Event('resize'));
  });
  await act(async () => {
    expect(mobileBack()).toBe(true);
  });
  expect(categoryBack).toHaveBeenCalledOnce();
  expect(closed).not.toHaveBeenCalled();
});

it.each(['touchcancel', 'resize', 'blur', 'multitouch', 'second-finger'])(
  '%s 中断后清除动画与繁忙状态，不触发返回',
  async (reason) => {
    await act(async () => root.render(createElement(Fixture)));
    const page = host.querySelector('[data-testid="category"]') as HTMLElement;
    touch(page, 'touchstart', 4);
    touch(page, 'touchmove', 164);
    if (reason === 'resize' || reason === 'blur') window.dispatchEvent(new Event(reason));
    else {
      touch(
        page,
        reason === 'multitouch'
          ? 'touchmove'
          : reason === 'second-finger'
            ? 'touchstart'
            : 'touchcancel',
        164,
        280,
        reason === 'multitouch' || reason === 'second-finger' ? 2 : 1,
      );
      await act(async () => animations.at(-1)!.finish());
    }
    expect(page.style.transform).toBe('');
    expect(isMobileNavigationBusy()).toBe(false);
    expect(categoryBack).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
  },
);

it('纵滑不读取布局，横向跟手只读取一次屏宽', async () => {
  await act(async () => root.render(createElement(Fixture)));
  const page = host.querySelector('[data-testid="category"]') as HTMLElement;
  const read = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get');
  read.mockClear();
  touch(page, 'touchstart', 4);
  expect(touch(page, 'touchmove', 4, 310).defaultPrevented).toBe(false);
  expect(touch(page, 'touchend', 4, 310).defaultPrevented).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(page.style.transform).toBe('');

  touch(page, 'touchstart', 4);
  touch(page, 'touchmove', 14);
  expect(read).toHaveBeenCalled();
  read.mockClear();
  for (let distance = 20; distance <= 160; distance += 10) touch(page, 'touchmove', 4 + distance);
  expect(read).not.toHaveBeenCalled();
  touch(page, 'touchcancel', 164);
  await act(async () => animations.at(-1)!.finish());
});

it('retained 返回项在卸载前被快速连点返回时不会重复调用 entry.back', async () => {
  await act(async () => root.render(createElement(Fixture)));
  expect(mobileBack()).toBe(true);
  // 模拟尚未提交卸载前的第二次快速连点返回
  expect(mobileBack()).toBe(false);
  expect(categoryBack).toHaveBeenCalledOnce();
});

it('收尾动画意外 reject 时自动释放 completing、data-mobile-animating 与繁忙态', async () => {
  await act(async () => root.render(createElement(Fixture)));
  animations = [];
  const shell = host.firstElementChild as HTMLElement;
  const page = host.querySelector('[data-testid="category"]') as HTMLElement;
  touch(page, 'touchstart', 4);
  touch(page, 'touchmove', 164);
  touch(page, 'touchend', 164);
  expect(shell.dataset.mobileAnimating).toBe('true');
  expect(isMobileNavigationBusy()).toBe(true);
  await act(async () => {
    animations.at(-1)!.reject(new DOMException('Aborted', 'AbortError'));
    await Promise.resolve();
  });
  expect(shell.dataset.mobileAnimating).toBeUndefined();
  expect(isMobileNavigationBusy()).toBe(false);
  expect(page.style.transform).toBe('');
});

it('从浮层内进入会话并同时关闭浮层时，overlay 卸载不会吞掉或取消会话进场动画', async () => {
  function SearchToChatFixture() {
    const shell = useRef<HTMLDivElement>(null);
    const chat = useRef<HTMLElement>(null);
    const [searchOpen, setSearchOpen] = useState(true);
    const [chatOpen, setChatOpen] = useState(false);
    useMobileBack(
      chatOpen,
      () => setChatOpen(false),
      10,
      () => chat.current,
    );
    return createElement(
      'div',
      { ref: shell },
      createElement(MobileNavigationRuntime, { root: shell }),
      createElement(
        'div',
        { className: 'app-shell' },
        createElement('aside', { className: 'sidebar' }),
        createElement('main', { ref: chat, className: 'chat-main' }),
      ),
      searchOpen &&
        createPortal(
          createElement(ChatOverlay, {
            open: true,
            close: () => {
              setSearchOpen(false);
              setChatOpen(true);
            },
          }),
          document.body,
        ),
    );
  }
  await act(async () => root.render(createElement(SearchToChatFixture)));
  animations = [];
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[role="dialog"] button')!.click(),
  );
  await paintNavigation();
  expect(animations).toHaveLength(1);
  expect(animations[0]!.target).toBe(host.querySelector('.chat-main'));
  expect(animations[0]!.cancel).not.toHaveBeenCalled();
  expect((host.querySelector('.chat-main') as HTMLElement).style.willChange).toBe('transform');
  await act(async () => animations[0]!.finish());
  expect((host.querySelector('.chat-main') as HTMLElement).style.willChange).toBe('');
});

it('仅视口高度变化（如软键盘收起）触发 resize 时不取消进行中的页面进场动画', async () => {
  await act(async () => root.render(createElement(ChatFixture)));
  await paintNavigation();
  expect(animations).toHaveLength(1);
  const entryAnimation = animations[0]!;
  window.dispatchEvent(new Event('resize'));
  expect(entryAnimation.cancel).not.toHaveBeenCalled();
  expect(isMobileNavigationBusy()).toBe(true);
  await act(async () => entryAnimation.finish());
  expect(isMobileNavigationBusy()).toBe(false);
});

it('异步返回守卫拒绝时先平滑回弹不滑飞，允许时顺势滑出再提交且不重复派发 back 信号', async () => {
  let resolveGuard!: (allow: boolean) => void;
  const onBack = vi.fn();
  const backSignals: string[] = [];
  const onNavigate = (event: Event) => {
    const detail = (event as CustomEvent<{ direction: string }>).detail;
    if (detail.direction === 'back') backSignals.push('back');
  };
  function GuardedFixture() {
    const shell = useRef<HTMLDivElement>(null);
    const page = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(true);
    useMobileBack(
      open,
      () => {
        onBack();
        setOpen(false);
      },
      30,
      () => page.current,
      'page',
      () =>
        new Promise<boolean>((resolve) => {
          resolveGuard = resolve;
        }),
    );
    return createElement(
      'div',
      { ref: shell },
      createElement(MobileNavigationRuntime, { root: shell }),
      open && createElement('div', { ref: page, 'data-testid': 'guarded' }, '草稿页'),
    );
  }
  window.addEventListener('weq-mobile-navigate', onNavigate);
  try {
    await act(async () => root.render(createElement(GuardedFixture)));
    animations = [];
    const shell = host.firstElementChild as HTMLElement;
    const page = host.querySelector('[data-testid="guarded"]') as HTMLElement;

    // 1. 守卫拒绝：等待决议期间不先滑飞整页、不加 animating 遮罩，拒绝后平滑回弹。
    touch(page, 'touchstart', 4);
    touch(page, 'touchmove', 164);
    touch(page, 'touchend', 164);
    expect(animations).toHaveLength(0);
    expect(shell.dataset.mobileAnimating).toBeUndefined();
    expect(page.style.transform).toBe('translateX(160px)');
    await act(async () => {
      resolveGuard(false);
      await Promise.resolve();
    });
    expect(animations).toHaveLength(1);
    expect(page.style.transform).toBe('translateX(0px)');
    await act(async () => animations[0]!.finish());
    expect(page.style.transform).toBe('');
    expect(onBack).not.toHaveBeenCalled();

    // 2. 守卫允许：顺势滑出到 390px 后提交，卸载 cleanup 不再重复派发第二个 back 信号。
    animations = [];
    backSignals.length = 0;
    touch(page, 'touchstart', 4);
    touch(page, 'touchmove', 164);
    touch(page, 'touchend', 164);
    await act(async () => {
      resolveGuard(true);
      await Promise.resolve();
    });
    expect(animations).toHaveLength(1);
    expect(page.style.transform).toBe('translateX(390px)');
    await act(async () => animations[0]!.finish());
    expect(onBack).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-testid="guarded"]')).toBeNull();
    expect(backSignals).toEqual(['back']);
  } finally {
    window.removeEventListener('weq-mobile-navigate', onNavigate);
  }
});

it('异步提交（如设置防抖保存队列）期间保持滑出完成态，落盘后再清场', async () => {
  let finishSave!: () => void;
  const committed = vi.fn();
  function AsyncBackFixture() {
    const shell = useRef<HTMLDivElement>(null);
    const page = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(true);
    useMobileBack(
      open,
      () =>
        new Promise<void>((resolve) => {
          finishSave = () => {
            committed();
            setOpen(false);
            resolve();
          };
        }),
      30,
      () => page.current,
    );
    return createElement(
      'div',
      { ref: shell },
      createElement(MobileNavigationRuntime, { root: shell }),
      open && createElement('div', { ref: page, 'data-testid': 'async-save' }, '保存中页'),
    );
  }
  await act(async () => root.render(createElement(AsyncBackFixture)));
  animations = [];
  const page = host.querySelector('[data-testid="async-save"]') as HTMLElement;
  touch(page, 'touchstart', 4);
  touch(page, 'touchmove', 164);
  touch(page, 'touchend', 164);
  await act(async () => animations.at(-1)!.finish());
  // 异步保存尚未完成前，节点维持 translateX(390px) 不瞬移弹回。
  expect(page.style.transform).toBe('translateX(390px)');
  expect(isMobileNavigationBusy()).toBe(true);
  await act(async () => {
    finishSave();
    await Promise.resolve();
  });
  expect(committed).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-testid="async-save"]')).toBeNull();
  expect(isMobileNavigationBusy()).toBe(false);
});

it('守卫弹窗等待期间仅高度 resize 不中断守卫，确认后传递 swipeApproved，异步 reject 也能清理状态', async () => {
  let resolveGuard!: (allow: boolean) => void;
  let rejectPending!: (error: Error) => void;
  const receivedOptions: Array<{ swipeApproved?: boolean } | undefined> = [];
  const backSignals: string[] = [];
  const onNavigate = (event: Event) => {
    const detail = (event as CustomEvent<{ direction: string }>).detail;
    if (detail.direction === 'back') backSignals.push('back');
  };
  function GuardedRejectFixture() {
    const shell = useRef<HTMLDivElement>(null);
    const page = useRef<HTMLDivElement>(null);
    useMobileBack(
      true,
      (options) => {
        receivedOptions.push(options);
        return new Promise<void>((_resolve, reject) => {
          rejectPending = reject;
        });
      },
      30,
      () => page.current,
      'page',
      () =>
        new Promise<boolean>((resolve) => {
          resolveGuard = resolve;
        }),
    );
    return createElement(
      'div',
      { ref: shell },
      createElement(MobileNavigationRuntime, { root: shell }),
      createElement('div', { ref: page, 'data-testid': 'guarded-reject' }, '守卫失败页'),
    );
  }
  window.addEventListener('weq-mobile-navigate', onNavigate);
  try {
    await act(async () => root.render(createElement(GuardedRejectFixture)));
    animations = [];
    const shell = host.firstElementChild as HTMLElement;
    const page = host.querySelector('[data-testid="guarded-reject"]') as HTMLElement;

    touch(page, 'touchstart', 4);
    touch(page, 'touchmove', 164);
    touch(page, 'touchend', 164);
    // 软键盘收起引起的高度变化（innerWidth 不变）不应中断正在等待确认的守卫。
    window.dispatchEvent(new Event('resize'));
    expect(page.style.transform).toBe('translateX(160px)');

    await act(async () => {
      resolveGuard(true);
      await Promise.resolve();
    });
    expect(animations).toHaveLength(1);
    expect(page.style.transform).toBe('translateX(390px)');
    await act(async () => animations[0]!.finish());
    expect(receivedOptions).toEqual([{ swipeApproved: true }]);
    expect(isMobileNavigationBusy()).toBe(true);
    expect(shell.dataset.mobileAnimating).toBe('true');

    // 异步保存 reject 时也能安静退出 completing / 繁忙态，且不产生未处理拒绝。
    await act(async () => {
      rejectPending(new Error('save failed'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(isMobileNavigationBusy()).toBe(false);
    expect(shell.dataset.mobileAnimating).toBeUndefined();
    expect(page.style.transform).toBe('');
    expect(backSignals).toEqual(['back']);
  } finally {
    window.removeEventListener('weq-mobile-navigate', onNavigate);
  }
});

it('超过 120ms 的慢异步保存完成并卸载页面时，不重复派发第二个 back 信号', async () => {
  vi.useFakeTimers();
  let finishSave!: () => void;
  const backSignals: string[] = [];
  const onNavigate = (event: Event) => {
    const detail = (event as CustomEvent<{ direction: string }>).detail;
    if (detail.direction === 'back') backSignals.push('back');
  };
  function SlowAsyncFixture() {
    const shell = useRef<HTMLDivElement>(null);
    const page = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(true);
    useMobileBack(
      open,
      () =>
        new Promise<void>((resolve) => {
          finishSave = () => {
            setOpen(false);
            resolve();
          };
        }),
      30,
      () => page.current,
    );
    return createElement(
      'div',
      { ref: shell },
      createElement(MobileNavigationRuntime, { root: shell }),
      open && createElement('div', { ref: page, 'data-testid': 'slow-async' }, '慢保存页'),
    );
  }
  window.addEventListener('weq-mobile-navigate', onNavigate);
  try {
    await act(async () => root.render(createElement(SlowAsyncFixture)));
    animations = [];
    const page = host.querySelector('[data-testid="slow-async"]') as HTMLElement;
    touch(page, 'touchstart', 4);
    touch(page, 'touchmove', 164);
    touch(page, 'touchend', 164);
    await act(async () => animations.at(-1)!.finish());
    expect(backSignals).toEqual(['back']);

    // 模拟保存队列耗时 300ms（超过原 120ms 窗口）后再卸载页面。
    vi.advanceTimersByTime(300);
    await act(async () => {
      finishSave();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="slow-async"]')).toBeNull();
    expect(backSignals).toEqual(['back']);
  } finally {
    window.removeEventListener('weq-mobile-navigate', onNavigate);
    vi.useRealTimers();
  }
});
