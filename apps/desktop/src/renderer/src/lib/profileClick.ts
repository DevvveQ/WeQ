import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import {
  dismissProfileCard,
  ownsProfileCard,
  previewProfileCardDismissal,
} from './profileCardMotion';
import { POKE_PRESS_MS, pressProfileAvatar, profileAvatarAtClick } from './profilePokeMotion';
import { topSurface } from './surfaceEscape';
import { runForceClick } from './forceClick';
import { deviceLandscape } from './responsiveLayout';
import { isRemoteClient } from './remoteClient';

const MOUSE_DOUBLE_CLICK_MS = 300;
const TOUCH_DOUBLE_CLICK_MS = 380;
const DOUBLE_CLICK_TIMER_GRACE_MS = 120;
const TOUCH_CLICK_MAX_LAG_MS = 1000;
const TOUCH_CLICK_SKEW_MS = 16;
const MOUSE_RADIUS = 4;
const TOUCH_RADIUS = 24;
const TOUCH_BOUNDS_SLOP = 6;

export type ProfileShortcut = {
  landscape?: () => void;
  portrait?: () => void;
};

const pendingClicks = new WeakMap<Document, () => void>();
const touchReleases = new WeakMap<
  Document,
  Pick<PointerEvent, 'clientX' | 'clientY' | 'timeStamp'>
>();

export function trackProfileTouch(document: Document) {
  const rememberDown = (event: PointerEvent) => {
    if (event.isTrusted && event.pointerType !== 'touch') touchReleases.delete(document);
  };
  const rememberUp = (event: PointerEvent) => {
    if (event.isTrusted && event.isPrimary && event.pointerType === 'touch')
      touchReleases.set(document, {
        clientX: event.clientX,
        clientY: event.clientY,
        timeStamp: event.timeStamp,
      });
    else if (event.isTrusted && event.pointerType !== 'touch') touchReleases.delete(document);
  };
  document.addEventListener('pointerdown', rememberDown, { capture: true, passive: true });
  document.addEventListener('pointerup', rememberUp, { capture: true, passive: true });
  return () => {
    document.removeEventListener('pointerdown', rememberDown, true);
    document.removeEventListener('pointerup', rememberUp, true);
    touchReleases.delete(document);
    pendingClicks.get(document)?.();
  };
}

function plainPrimaryClick(event: MouseEvent) {
  return (
    event.isTrusted &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

function isLandscape(view: Window) {
  // Remote 竖屏弹起软键盘时视口会变矮，用设备方向判断避免误切到横屏会话跳转。
  return isRemoteClient() ? deviceLandscape() : view.matchMedia('(orientation: landscape)').matches;
}

function clickPointer(event: MouseEvent, document: Document, view: Window) {
  // WebKit/旧版 WebView 会把触屏合成的 click 标为 mouse 或空串；用触控半径容忍轻触位移与渲染卡顿。
  const touch = touchReleases.get(document);
  if (
    touch &&
    event.timeStamp >= touch.timeStamp - TOUCH_CLICK_SKEW_MS &&
    event.timeStamp - touch.timeStamp <= TOUCH_CLICK_MAX_LAG_MS &&
    Math.hypot(event.clientX - touch.clientX, event.clientY - touch.clientY) <= TOUCH_RADIUS
  )
    return 'touch';
  if ('pointerType' in event && event.pointerType) return event.pointerType;
  return view.matchMedia('(any-hover: hover)').matches ? 'mouse' : undefined;
}

export function activateProfile(
  event: ReactMouseEvent<Element> | ReactKeyboardEvent<Element>,
  openProfile: () => void,
  shortcut?: ProfileShortcut,
) {
  const document = event.currentTarget.ownerDocument;
  const click = 'key' in event ? undefined : event;
  if (
    runForceClick(event.nativeEvent, 'profile', () => {
      const view = document.defaultView;
      if (!shortcut?.landscape || !view || !isLandscape(view)) return false;
      pendingClicks.get(document)?.();
      const current = topSurface(document, false);
      if (current && ownsProfileCard(current, event.currentTarget, click?.nativeEvent))
        dismissProfileCard(current);
      shortcut.landscape();
      return true;
    })
  ) {
    event.stopPropagation();
    return;
  }
  pendingClicks.get(document)?.();
  const view = document.defaultView;
  const previous = topSurface(document, false);
  const closesCard = previous && ownsProfileCard(previous, event.currentTarget, click?.nativeEvent);
  let deferOpen = false;
  if (view && click && click.detail > 0 && plainPrimaryClick(click.nativeEvent)) {
    const pointer = clickPointer(click.nativeEvent, document, view);
    const landscape = isLandscape(view);
    const action = landscape ? shortcut?.landscape : shortcut?.portrait;
    // 次数由 WeQ 自己的时间窗决定，鼠标 click.detail 仍可能包含更早的点击。
    if ((action || closesCard) && (pointer === 'touch' || pointer === 'mouse')) {
      const windowMs = pointer === 'touch' ? TOUCH_DOUBLE_CLICK_MS : MOUSE_DOUBLE_CLICK_MS;
      deferOpen = pointer === 'touch' && !landscape && Boolean(action) && !closesCard;
      const newCard = () => {
        const current = topSurface(document, false);
        return current !== previous ? current : undefined;
      };
      const avatar =
        !landscape && action ? profileAvatarAtClick(event.currentTarget, event.target) : undefined;
      captureSecondClick(
        view,
        document,
        click,
        pointer,
        windowMs,
        () => {
          const current = action && !closesCard && !deferOpen ? newCard() : undefined;
          if (current) dismissProfileCard(current);
          action?.();
        },
        deferOpen ? openProfile : undefined,
        avatar
          ? () => {
              if (!avatar.isConnected) return;
              const reducedMotion = view.matchMedia('(prefers-reduced-motion: reduce)').matches;
              const finishAvatar = pressProfileAvatar(avatar, reducedMotion);
              const current = !reducedMotion && !closesCard && !deferOpen ? newCard() : undefined;
              const fade = current
                ? previewProfileCardDismissal(current, POKE_PRESS_MS, windowMs)
                : undefined;
              return (confirmed) => {
                if (!confirmed) fade?.cancel();
                finishAvatar(confirmed);
              };
            }
          : undefined,
      );
    }
  }
  if (closesCard) dismissProfileCard(previous);
  else if (!deferOpen) openProfile();
}

/** 首击可能换页、卸载菜单或用名片盖住入口。第二击仍以首击的坐标和动作识别。 */
function captureSecondClick(
  view: Window,
  document: Document,
  first: ReactMouseEvent,
  pointer: 'mouse' | 'touch',
  windowMs: number,
  action: () => void,
  onSingleClick?: () => void,
  onPress?: () => ((confirmed: boolean) => void) | undefined,
) {
  const x = first.clientX;
  const y = first.clientY;
  const radius = pointer === 'touch' ? TOUCH_RADIUS : MOUSE_RADIUS;
  const bounds = pointer === 'touch' ? first.currentTarget.getBoundingClientRect() : undefined;
  const nearFirst = ({ clientX, clientY }: MouseEvent) =>
    Math.hypot(clientX - x, clientY - y) <= radius &&
    (!bounds ||
      (clientX >= bounds.left - TOUCH_BOUNDS_SLOP &&
        clientX <= bounds.right + TOUCH_BOUNDS_SLOP &&
        clientY >= bounds.top - TOUCH_BOUNDS_SLOP &&
        clientY <= bounds.bottom + TOUCH_BOUNDS_SLOP));
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  // 延迟打开名片时到双击窗结束即触发单击；即时打开模式多留余量，避免首击挂载名片卡顿误取消。
  let timer = view.setTimeout(
    onSingleClick ? expire : cancel,
    onSingleClick ? windowMs : windowMs + DOUBLE_CLICK_TIMER_GRACE_MS,
  );
  let pressed: PointerEvent | undefined;
  let finishPress: ((confirmed: boolean) => void) | undefined;
  // 两击之间的偏移与第二击自身的拖动分别判断，避免轻微抖动叠加后被误取消。
  const nearPress = ({ clientX, clientY }: MouseEvent) =>
    pressed && Math.hypot(clientX - pressed.clientX, clientY - pressed.clientY) <= radius;

  function stopListening() {
    view.clearTimeout(timer);
    listeners.abort();
    pendingClicks.delete(document);
  }

  function expire() {
    if (pressed) {
      timer = view.setTimeout(cancel, DOUBLE_CLICK_TIMER_GRACE_MS);
      return;
    }
    stopListening();
    onSingleClick?.();
  }

  function cancel() {
    stopListening();
    finishPress?.(false);
  }

  pendingClicks.set(document, cancel);
  view.addEventListener(
    'pointerdown',
    (event) => {
      if (
        pressed ||
        event.timeStamp - first.timeStamp > windowMs ||
        !event.isPrimary ||
        event.pointerType !== pointer ||
        !plainPrimaryClick(event) ||
        !nearFirst(event)
      ) {
        cancel();
        return;
      }
      pressed = event;
      view.clearTimeout(timer);
      timer = view.setTimeout(cancel, windowMs + DOUBLE_CLICK_TIMER_GRACE_MS);
      finishPress = onPress?.();
      // 早于浮层的外部按下处理，保留这次手势的原生 click。
      event.stopImmediatePropagation();
    },
    capture,
  );
  view.addEventListener(
    'click',
    (event) => {
      if (
        !pressed ||
        event.timeStamp - pressed.timeStamp > windowMs ||
        event.detail === 0 ||
        !plainPrimaryClick(event) ||
        clickPointer(event, document, view) !== pointer ||
        !nearPress(event)
      ) {
        cancel();
        return;
      }
      stopListening();
      event.preventDefault();
      event.stopImmediatePropagation();
      finishPress?.(true);
      action();
    },
    capture,
  );
  view.addEventListener(
    'pointermove',
    (event) => {
      if (pressed && event.pointerId === pressed.pointerId && !nearPress(event)) cancel();
    },
    capture,
  );
  view.addEventListener(
    'pointercancel',
    (event) => {
      if (pressed ? event.pointerId === pressed.pointerId : event.isPrimary) cancel();
    },
    capture,
  );
  view.addEventListener('contextmenu', cancel, capture);
  view.addEventListener('keydown', cancel, capture);
  view.addEventListener('wheel', cancel, capture);
  view.addEventListener('blur', cancel, { signal: listeners.signal });
  view.addEventListener('resize', cancel, { signal: listeners.signal });
}
