import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installTouchContextMenu } from '../src/renderer/src/lib/touchContextMenu';

let stop: () => void;
let target: HTMLElement;
function pointer(type: string, init: Partial<PointerEventInit> = {}, element = target) {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerType: 'touch',
    pointerId: 1,
    isPrimary: true,
    button: 0,
    clientX: 30,
    clientY: 40,
    ...init,
  });
  element.dispatchEvent(event);
  return event;
}
beforeEach(() => {
  vi.useFakeTimers();
  target = document.createElement('button');
  target.innerHTML = '<span>会话</span>';
  document.body.append(target);
  stop = installTouchContextMenu(document);
});
afterEach(() => {
  stop();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('任意位置的长按沿原始子节点冒泡为一次右键，松手不点击穿透菜单', () => {
  const menu = vi.fn((event: Event) => event.preventDefault());
  const click = vi.fn();
  target.addEventListener('contextmenu', menu);
  document.addEventListener('click', click);
  const child = target.firstElementChild as HTMLElement;
  pointer('pointerdown', {}, child);
  vi.advanceTimersByTime(459);
  expect(menu).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(menu).toHaveBeenCalledOnce();
  const event = menu.mock.calls[0]![0] as MouseEvent;
  expect([event.target, event.button, event.clientX, event.clientY]).toEqual([child, 2, 30, 40]);
  // 菜单焦点引起滚动或手指继续移动，不能提前解除松手防误点。
  target.dispatchEvent(new Event('scroll'));
  pointer('pointermove', { clientX: 60 });
  vi.advanceTimersByTime(1000);
  pointer('pointerup');
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(click).not.toHaveBeenCalled();
  pointer('pointerdown');
  pointer('pointerup');
  target.click();
  expect(click).toHaveBeenCalledOnce();
  document.removeEventListener('click', click);
});

it.each([
  'pointerup',
  'pointercancel',
  'lostpointercapture',
  'scroll',
  'blur',
  'move',
  'multi',
  'removed',
])('%s 取消长按，下一次手势仍能触发', (reason) => {
  const menu = vi.fn();
  target.addEventListener('contextmenu', menu);
  pointer('pointerdown');
  if (reason === 'move') pointer('pointermove', { clientX: 41 });
  else if (reason === 'multi') pointer('pointerdown', { pointerId: 2, isPrimary: false });
  else if (reason === 'blur') window.dispatchEvent(new Event('blur'));
  else if (reason === 'removed') target.remove();
  else if (reason === 'scroll') target.dispatchEvent(new Event('scroll'));
  else pointer(reason);
  vi.advanceTimersByTime(500);
  expect(menu).not.toHaveBeenCalled();
  document.body.append(target);
  pointer('pointerdown');
  vi.advanceTimersByTime(500);
  expect(menu).toHaveBeenCalledOnce();
});

it('短按、鼠标、输入框和可编辑区域保留原交互', () => {
  const menu = vi.fn();
  document.body.addEventListener('contextmenu', menu);
  pointer('pointerdown', { pointerType: 'mouse' });
  vi.advanceTimersByTime(500);
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(500);
  for (const tag of ['input', 'textarea', 'select', 'div']) {
    const editor = document.createElement(tag);
    if (tag === 'div') editor.setAttribute('contenteditable', 'true');
    document.body.append(editor);
    pointer('pointerdown', {}, editor);
    vi.advanceTimersByTime(500);
    expect(
      editor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    ).toBe(true);
  }
  expect(menu).toHaveBeenCalledTimes(4);
  document.body.removeEventListener('contextmenu', menu);
});

it('浏览器原生长按右键不会与统一识别重复触发，卸载会清理计时器和监听', () => {
  const menu = vi.fn();
  target.addEventListener('contextmenu', menu);
  pointer('pointerdown');
  const native = () =>
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  expect(native()).toBe(false);
  vi.advanceTimersByTime(500);
  expect(menu).toHaveBeenCalledOnce();
  pointer('pointerup');
  expect(native()).toBe(false);
  expect(menu).toHaveBeenCalledOnce();
  pointer('pointerdown');
  stop();
  vi.advanceTimersByTime(500);
  expect(menu).toHaveBeenCalledOnce();
  expect(native()).toBe(true);
});

it.each(['pointercancel', 'lostpointercapture', 'scroll', 'move'])(
  '%s 后迟到的原生菜单仍被消费，不影响下一次鼠标右键',
  (reason) => {
    const menu = vi.fn();
    target.addEventListener('contextmenu', menu);
    pointer('pointerdown');
    if (reason === 'move') pointer('pointermove', { clientX: 41 });
    else if (reason === 'scroll') target.dispatchEvent(new Event('scroll'));
    else pointer(reason);
    vi.advanceTimersByTime(100);
    expect(
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(menu).not.toHaveBeenCalled();
    pointer('pointerdown', { pointerType: 'mouse', button: 2 });
    expect(
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
    ).toBe(true);
    expect(menu).toHaveBeenCalledOnce();
  },
);

it('无活动手势的触摸原生菜单被消费，鼠标右键不受影响', () => {
  expect(
    target.dispatchEvent(
      new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'touch' }),
    ),
  ).toBe(false);
  expect(
    target.dispatchEvent(
      new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'mouse' }),
    ),
  ).toBe(true);
});

it('取消手势的菜单兜底到期后解除，期间不抑制下一次轻触', () => {
  const click = vi.fn();
  target.addEventListener('click', click);
  pointer('pointerdown');
  pointer('pointercancel');
  target.click();
  expect(click).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(801);
  expect(
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  ).toBe(true);
});

it('菜单弹出后副手指误触、pointerout 或 pointercancel 停顿超过 800ms 仍拦截原手指松手点击', () => {
  const menu = vi.fn((event: Event) => event.preventDefault());
  const click = vi.fn();
  target.addEventListener('contextmenu', menu);
  target.addEventListener('click', click);

  // 副手指/手掌误触
  pointer('pointerdown');
  vi.advanceTimersByTime(460);
  pointer('pointerdown', { pointerId: 2, isPrimary: false }, document.body);
  pointer('pointerup');
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(click).not.toHaveBeenCalled();

  // pointerout(!relatedTarget) 后停顿超过 800ms 再抬手
  pointer('pointerdown');
  vi.advanceTimersByTime(460);
  target.dispatchEvent(
    new PointerEvent('pointerout', {
      bubbles: true,
      pointerType: 'touch',
      pointerId: 1,
      isPrimary: true,
      relatedTarget: null,
    }),
  );
  vi.advanceTimersByTime(950);
  pointer('pointerup');
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(click).not.toHaveBeenCalled();

  // pointercancel 后停顿超过 800ms 仍拦截尾随 click，且下一次主点击正常放行
  pointer('pointerdown');
  vi.advanceTimersByTime(460);
  pointer('pointercancel');
  vi.advanceTimersByTime(950);
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(click).not.toHaveBeenCalled();

  pointer('pointerdown');
  pointer('pointerup');
  target.click();
  expect(click).toHaveBeenCalledOnce();
  expect(menu).toHaveBeenCalledTimes(3);
});

it('长按菜单弹出后在 touchend 取消默认行为，忽略副手指抬手并兼容 pointercancel 后直接 touchend', () => {
  const menu = vi.fn((event: Event) => event.preventDefault());
  target.addEventListener('contextmenu', menu);
  const touchEvent = (type: string, identifier: number, remaining: number) => {
    const touch = { identifier, target } as unknown as Touch;
    const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(event, 'changedTouches', { value: [touch] });
    Object.defineProperty(event, 'touches', {
      value: remaining > 0 ? Array.from({ length: remaining }, () => touch) : [],
    });
    target.dispatchEvent(event);
    return event;
  };

  // 正常 pointerup 后紧跟 touchend：仍在源头阻止 WebKit 合成兼容 click。
  pointer('pointerdown');
  touchEvent('touchstart', 101, 1);
  vi.advanceTimersByTime(460);
  pointer('pointerup');
  expect(touchEvent('touchend', 101, 0).defaultPrevented).toBe(true);

  // pointercancel 后副手指抬起不解除拦截，主手指 touchend 取消默认并降级为 800ms。
  pointer('pointerdown');
  touchEvent('touchstart', 202, 1);
  vi.advanceTimersByTime(460);
  pointer('pointercancel');
  expect(touchEvent('touchend', 999, 1).defaultPrevented).toBe(false);
  expect(touchEvent('touchend', 202, 0).defaultPrevented).toBe(true);
  vi.advanceTimersByTime(801);
  const click = vi.fn();
  target.addEventListener('click', click);
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(click).toHaveBeenCalledOnce();
});
