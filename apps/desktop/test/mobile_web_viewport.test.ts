import { afterEach, expect, it, vi } from 'vitest';
import {
  handoffMobileKeyboardToPanel,
  observeMobileWebViewport,
} from '../src/renderer/src/hooks/useMobileWebViewport';
import {
  isVisualViewportPinchZoomed,
  visibleViewport,
} from '../src/renderer/src/lib/visibleViewport';

afterEach(() => vi.unstubAllGlobals());

it('返回列表时不沿用键盘退出前的小视口和偏移，重新编辑后仍正确适配键盘', () => {
  const viewport = Object.assign(new EventTarget(), { height: 320, offsetTop: 96, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  const editor = document.createElement('textarea');
  element.append(editor);
  document.body.append(element);
  editor.focus();
  const stop = observeMobileWebViewport(element);
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('320px');
  editor.blur();
  window.dispatchEvent(new CustomEvent('weq-mobile-navigate', { detail: { direction: 'back' } }));
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
  expect(element.style.getPropertyValue('--weq-mobile-viewport-top')).toBe('0px');
  editor.focus();
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('320px');
  stop();
  element.remove();
});

it('键盘只改变可视视口时同步高度和偏移，放大和无效尺寸不会重排', () => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('matchMedia', () => media);
  const element = document.createElement('div');
  const stop = observeMobileWebViewport(element);
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
  viewport.height = 420;
  viewport.offsetTop = 30;
  viewport.dispatchEvent(new Event('resize'));
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('420px');
  expect(element.style.getPropertyValue('--weq-mobile-viewport-top')).toBe('30px');
  viewport.scale = 2;
  viewport.height = 210;
  viewport.dispatchEvent(new Event('resize'));
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('420px');
  viewport.scale = 1;
  viewport.height = 0;
  viewport.dispatchEvent(new Event('resize'));
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('420px');
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('420px');
  stop();
  media.matches = true;
  viewport.height = 844;
  viewport.dispatchEvent(new Event('resize'));
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('');
});

it('横屏多栏仍跟随键盘可视视口，不依赖单栏宽度查询', () => {
  const viewport = Object.assign(new EventTarget(), { height: 390, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerWidth', 844);
  vi.stubGlobal('innerHeight', 390);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  const element = document.createElement('div');
  const stop = observeMobileWebViewport(element);
  try {
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('390px');
    viewport.height = 210;
    viewport.offsetTop = 18;
    viewport.dispatchEvent(new Event('resize'));
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('210px');
    expect(element.style.getPropertyValue('--weq-mobile-viewport-top')).toBe('18px');
  } finally {
    stop();
  }
});

it('没有 VisualViewport 的浏览器回退窗口尺寸', () => {
  vi.stubGlobal('visualViewport', undefined);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const element = document.createElement('div');
  const stop = observeMobileWebViewport(element);
  expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe(`${innerHeight}px`);
  stop();
});

it.each([false, true])('键盘只占用一次底部空间（布局视口同步缩小：%s）', (resizeLayout) => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const element = document.createElement('div');
  const editor = document.createElement('textarea');
  element.append(editor);
  document.body.append(element);
  const stop = observeMobileWebViewport(element);
  try {
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('');
    editor.focus();
    // 外接键盘聚焦、浏览器地址栏的小幅伸缩都不应抹掉 Home Indicator 安全区。
    viewport.height = 800;
    viewport.dispatchEvent(new Event('resize'));
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('');
    viewport.height = 430;
    if (resizeLayout) vi.stubGlobal('innerHeight', 430);
    viewport.dispatchEvent(new Event('resize'));
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('0px');
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('430px');
    // 切换到表情按钮时，键盘尚未退出，不能先恢复安全区导致跳动。
    editor.blur();
    viewport.dispatchEvent(new Event('scroll'));
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('0px');
    viewport.height = 844;
    vi.stubGlobal('innerHeight', 844);
    viewport.dispatchEvent(new Event('resize'));
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('');
  } finally {
    stop();
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('');
    element.remove();
  }
});

it('原生键盘接管时按动画阶段提交高度、安全区与滚动补偿，不在切页时抢先瞬切', () => {
  vi.stubGlobal(
    'visualViewport',
    Object.assign(new EventTarget(), { height: 844, offsetTop: 96, scale: 1 }),
  );
  vi.stubGlobal('innerHeight', 844);
  const posted: string[] = [];
  vi.stubGlobal('webkit', {
    messageHandlers: { weqKeyboard: { postMessage: (value: string) => posted.push(value) } },
  });
  window.weqRemoteKeyboard = {
    phase: 'settle',
    height: 0,
    target: 0,
    durationMs: 0,
    easing: '',
    safeBottom: 34,
  };
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  const pane = document.createElement('div');
  pane.className = 'chat-pane';
  const scroll = document.createElement('div');
  scroll.className = 'message-scroll';
  let scrollTopValue = 1352;
  Object.defineProperty(scroll, 'scrollTop', {
    get: () => scrollTopValue,
    set: (value: number) => {
      scrollTopValue = value;
    },
  });
  Object.defineProperty(scroll, 'clientHeight', { get: () => 648 });
  Object.defineProperty(scroll, 'scrollHeight', { get: () => 2000 });
  const composer = document.createElement('div');
  composer.className = 'composer';
  pane.append(scroll, composer);
  element.append(pane);
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    expect(posted).toEqual(['managed']);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
    expect(element.style.getPropertyValue('--weq-mobile-viewport-top')).toBe('0px');

    // 动画展开首帧保持原高度，避免整页与虚拟列表提前重排；导航不提前归零。
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 0,
      target: 336,
      durationMs: 250,
      easing: 'cubic-bezier(0.25, 1, 0.5, 1)',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(true);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
    window.dispatchEvent(new CustomEvent('weq-mobile-navigate', { detail: { direction: 'back' } }));
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(true);

    // 落定时一次性提交高度、安全区与滚动位置，保持消息贴底零跳动。
    window.weqRemoteKeyboard = {
      phase: 'end',
      height: 336,
      target: 336,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(false);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('508px');
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('0px');
    expect(scrollTopValue).toBe(1654);

    // 收起动画开始时立即扩回整屏并用 transform 承接位移，结束后清空 transform。
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 336,
      target: 0,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
    expect(composer.style.transform).toContain('translate3d(0, -302px, 0)');
    window.weqRemoteKeyboard = {
      phase: 'end',
      height: 0,
      target: 0,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(composer.style.transform).toBe('');
    expect(element.style.getPropertyValue('--weq-mobile-safe-bottom')).toBe('');

    // 原有内联 transform 需要在键盘动画结束后完整恢复。
    composer.style.transform = 'translateX(12px)';
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 0,
      target: 336,
      durationMs: 250,
      easing: 'cubic-bezier(0.25, 1, 0.5, 1)',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    window.weqRemoteKeyboard = {
      phase: 'end',
      height: 336,
      target: 336,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(composer.style.transform).toBe('translateX(12px)');
  } finally {
    stop();
    delete window.weqRemoteKeyboard;
    delete (window as unknown as { webkit?: unknown }).webkit;
    element.remove();
  }
});

it('软键盘已弹出时交接给底部面板会立刻恢复整屏高度，并忽略随后键盘收起的平移上托', () => {
  vi.stubGlobal(
    'visualViewport',
    Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 }),
  );
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('webkit', {
    messageHandlers: { weqKeyboard: { postMessage: () => {} } },
  });
  window.weqRemoteKeyboard = {
    phase: 'settle',
    height: 310,
    target: 310,
    durationMs: 0,
    easing: '',
    safeBottom: 34,
  };
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  const pane = document.createElement('div');
  pane.className = 'chat-pane';
  const composer = document.createElement('div');
  composer.className = 'composer';
  pane.append(composer);
  element.append(pane);
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('534px');
    handoffMobileKeyboardToPanel();
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(false);

    // 原生键盘随后发来收起动画时，不再反向平移把已展开的面板托起。
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 310,
      target: 0,
      durationMs: 250,
      easing: 'cubic-bezier(0.25, 1, 0.5, 1)',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(composer.style.transform).toBe('');
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(false);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');

    window.weqRemoteKeyboard = {
      phase: 'end',
      height: 0,
      target: 0,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(composer.style.transform).toBe('');
  } finally {
    stop();
    delete window.weqRemoteKeyboard;
    delete (window as unknown as { webkit?: unknown }).webkit;
    element.remove();
  }
});

it('按最近一次软键盘高度同步 --weq-mobile-panel-height（夹在 280–380px，默认 348px），并在键盘已进入收起动画时也能安全交接', () => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('webkit', {
    messageHandlers: { weqKeyboard: { postMessage: () => {} } },
  });
  window.weqRemoteKeyboard = {
    phase: 'settle',
    height: 0,
    target: 0,
    durationMs: 0,
    easing: '',
    safeBottom: 34,
  };
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  const pane = document.createElement('div');
  pane.className = 'chat-pane';
  const composer = document.createElement('div');
  composer.className = 'composer';
  pane.append(composer);
  element.append(pane);
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('348px');

    // 下界钳制：220px → 280px
    window.weqRemoteKeyboard = {
      phase: 'settle',
      height: 220,
      target: 220,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('280px');

    // 上界钳制：440px → 380px
    window.weqRemoteKeyboard = {
      phase: 'settle',
      height: 440,
      target: 440,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('380px');

    // 区间内高度原样保留：312px
    window.weqRemoteKeyboard = {
      phase: 'settle',
      height: 312,
      target: 312,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('312px');

    // 竞态：若原生键盘在 blur 后先发来收起 start（附带 translate3d），紧随其后的面板交接仍应清掉位移。
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 312,
      target: 0,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(composer.style.transform).toContain('translate3d(0, -278px, 0)');
    handoffMobileKeyboardToPanel();
    expect(composer.style.transform).toBe('');
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(false);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('312px');
  } finally {
    stop();
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('');
    delete window.weqRemoteKeyboard;
    delete (window as unknown as { webkit?: unknown }).webkit;
    element.remove();
  }
});

it('visualViewport 键盘态同样记录并钳制 --weq-mobile-panel-height', () => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  const editor = document.createElement('textarea');
  element.append(editor);
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('348px');
    editor.focus();
    viewport.height = 514;
    viewport.dispatchEvent(new Event('resize'));
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('330px');
    handoffMobileKeyboardToPanel();
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('330px');
  } finally {
    stop();
    element.remove();
  }
});

it('原生键盘退场 progress 帧与交接窗口期不污染 lastKeyboardHeight，且钳制值不变时不重复写 CSS 变量', () => {
  vi.stubGlobal(
    'visualViewport',
    Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 }),
  );
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('webkit', {
    messageHandlers: { weqKeyboard: { postMessage: () => {} } },
  });
  window.weqRemoteKeyboard = {
    phase: 'settle',
    height: 336,
    target: 336,
    durationMs: 0,
    easing: '',
    safeBottom: 34,
  };
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('336px');
    const setPropertySpy = vi.spyOn(element.style, 'setProperty');

    // 退场动画逐帧进度（target=0, height 从 290 → 160）绝不能把记录值压回 280px。
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 336,
      target: 0,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    for (const h of [290, 220, 160]) {
      window.weqRemoteKeyboard = {
        phase: 'progress',
        height: h,
        target: 0,
        durationMs: 0,
        easing: '',
        safeBottom: 34,
      };
      window.dispatchEvent(new Event('weq-remote-keyboard'));
    }
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('336px');

    // 交接窗口期内即使收到低矮高度帧也不改写 lastKeyboardHeight。
    window.weqRemoteKeyboard = {
      phase: 'end',
      height: 336,
      target: 336,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    handoffMobileKeyboardToPanel();
    window.weqRemoteKeyboard = {
      phase: 'progress',
      height: 200,
      target: 0,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('336px');
    expect(
      setPropertySpy.mock.calls.filter(([prop]) => prop === '--weq-mobile-panel-height'),
    ).toHaveLength(0);
  } finally {
    stop();
    delete window.weqRemoteKeyboard;
    delete (window as unknown as { webkit?: unknown }).webkit;
    element.remove();
  }
});

it('Android adjustResize 同步缩小时 handoffMobileKeyboardToPanel 立即恢复整屏高度，600ms 后允许分屏真变矮', () => {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  const editor = document.createElement('textarea');
  element.append(editor);
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    editor.focus();
    // Android adjustResize：innerHeight 与 visualViewport.height 同步缩小到 500。
    viewport.height = 500;
    vi.stubGlobal('innerHeight', 500);
    viewport.dispatchEvent(new Event('resize'));
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('500px');
    expect(element.style.getPropertyValue('--weq-mobile-panel-height')).toBe('344px');

    editor.blur();
    handoffMobileKeyboardToPanel();
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');

    // 键盘收起完成前若再收到 500px 的 resize，仍保持 844px 不回跳。
    viewport.dispatchEvent(new Event('resize'));
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');

    // 若 600ms 后视口仍停在 500px（如分屏真变矮），到期后应回落到 500px 而不永久卡住。
    vi.advanceTimersByTime(600);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('500px');
  } finally {
    stop();
    element.remove();
    vi.useRealTimers();
  }
});

it('单栏会话列表态弹键盘时不误平移离屏聊天区的 composer 与 message-scroll', () => {
  vi.stubGlobal(
    'visualViewport',
    Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 }),
  );
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  vi.stubGlobal('webkit', {
    messageHandlers: { weqKeyboard: { postMessage: () => {} } },
  });
  window.weqRemoteKeyboard = {
    phase: 'settle',
    height: 0,
    target: 0,
    durationMs: 0,
    easing: '',
    safeBottom: 34,
  };
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  element.setAttribute('data-mobile-root-view', 'messages');
  const main = document.createElement('main');
  main.className = 'chat-main';
  main.setAttribute('data-mobile-offscreen', '');
  const pane = document.createElement('div');
  pane.className = 'chat-pane';
  const scroll = document.createElement('div');
  scroll.className = 'message-scroll';
  const composer = document.createElement('div');
  composer.className = 'composer';
  pane.append(scroll, composer);
  main.append(pane);
  element.append(main);
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 300,
      target: 300,
      durationMs: 0,
      easing: '',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(composer.style.transform).toBe('');
    expect(scroll.style.transform).toBe('');
  } finally {
    stop();
    delete window.weqRemoteKeyboard;
    delete (window as unknown as { webkit?: unknown }).webkit;
    element.remove();
  }
});

it('原生键盘 start 动画中途切底部面板，保护窗内 focusin/resize 不回放旧 start 快照', () => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  vi.stubGlobal('webkit', {
    messageHandlers: { weqKeyboard: { postMessage: () => {} } },
  });
  window.weqRemoteKeyboard = {
    phase: 'settle',
    height: 0,
    target: 0,
    durationMs: 0,
    easing: '',
    safeBottom: 34,
  };
  const element = document.createElement('div');
  element.className = 'app-shell-root';
  const pane = document.createElement('div');
  pane.className = 'chat-pane';
  const scroll = document.createElement('div');
  scroll.className = 'message-scroll';
  const composer = document.createElement('div');
  composer.className = 'composer';
  const button = document.createElement('button');
  composer.append(button);
  pane.append(scroll, composer);
  element.append(pane);
  document.body.append(element);

  const stop = observeMobileWebViewport(element);
  try {
    // 键盘刚进入 start 阶段，用户立即点底部面板触发交接。
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 0,
      target: 336,
      durationMs: 250,
      easing: 'ease-out',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(true);

    handoffMobileKeyboardToPanel();
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(false);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');

    // 保护窗内按钮 focusin 与视口 resize 不应把旧的 phase='start' 快照重新回放上来。
    button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    viewport.dispatchEvent(new Event('resize'));
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(false);
    expect(element.style.getPropertyValue('--weq-mobile-viewport-height')).toBe('844px');

    // 保护窗内若原生确实发来新的键盘展开事件，仍正常接管。
    window.weqRemoteKeyboard = {
      phase: 'start',
      height: 0,
      target: 336,
      durationMs: 250,
      easing: 'ease-out',
      safeBottom: 34,
    };
    window.dispatchEvent(new Event('weq-remote-keyboard'));
    expect(element.hasAttribute('data-weq-keyboard-animating')).toBe(true);
  } finally {
    stop();
    delete window.weqRemoteKeyboard;
    delete (window as unknown as { webkit?: unknown }).webkit;
    element.remove();
  }
});

it('原生 Remote 固定界面缩放不误判为双指放大，仍按键盘与可视视口计算', () => {
  const viewport = Object.assign(new EventTarget(), {
    width: 574,
    height: 1249,
    offsetLeft: 0,
    offsetTop: 0,
    scale: 0.7,
  });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerWidth', 574);
  vi.stubGlobal('innerHeight', 1249);
  window.weqRemotePageZoom = 0.7;
  window.weqRemoteKeyboard = {
    phase: 'settle',
    height: 400,
    target: 400,
    durationMs: 0,
    easing: '',
    safeBottom: 48.57,
  };
  try {
    expect(isVisualViewportPinchZoomed(window)).toBe(false);
    const rect = visibleViewport(window);
    expect(rect.width).toBe(574);
    expect(rect.height).toBe(849);

    viewport.scale = 1.4;
    expect(isVisualViewportPinchZoomed(window)).toBe(true);
  } finally {
    delete window.weqRemotePageZoom;
    delete window.weqRemoteKeyboard;
  }
});
