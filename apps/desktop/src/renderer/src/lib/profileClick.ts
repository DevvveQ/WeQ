import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { dismissProfileCard, ownsProfileCard } from './profileCardMotion';
import { pressProfileAvatar, profileAvatarAtClick } from './profilePokeMotion';
import { topSurface } from './surfaceEscape';
import { runForceClick } from './forceClick';

const MOUSE_DOUBLE_CLICK_MS = 300;
const TOUCH_DOUBLE_CLICK_MS = 380;
const DOUBLE_CLICK_TIMER_GRACE_MS = 120;
const TOUCH_CLICK_MAX_LAG_MS = 1000;
const TOUCH_CLICK_SKEW_MS = 16;
const MOUSE_RADIUS = 4;
const TOUCH_RADIUS = 24;
const TOUCH_BOUNDS_SLOP = 6;

type ClickPointer = 'mouse' | 'pen' | 'touch';

export type ProfileShortcut = {
  openChat?: () => void;
  poke?: () => void;
};

const pendingClicks = new WeakMap<Document, () => void>();
const pointerReleases = new WeakMap<
  Document,
  Pick<PointerEvent, 'clientX' | 'clientY' | 'timeStamp'> & { pointerType: 'touch' | 'pen' }
>();

export function trackProfileTouch(document: Document) {
  const rememberDown = (event: PointerEvent) => {
    if (!event.isTrusted || !event.isPrimary) return;
    const previous = pointerReleases.get(document);
    if (previous && event.pointerType !== previous.pointerType) pointerReleases.delete(document);
  };
  const rememberUp = (event: PointerEvent) => {
    if (!event.isTrusted || !event.isPrimary) return;
    if (event.pointerType === 'touch' || event.pointerType === 'pen') {
      pointerReleases.set(document, {
        pointerType: event.pointerType,
        clientX: event.clientX,
        clientY: event.clientY,
        timeStamp: event.timeStamp,
      });
    } else {
      pointerReleases.delete(document);
    }
  };
  document.addEventListener('pointerdown', rememberDown, { capture: true, passive: true });
  document.addEventListener('pointerup', rememberUp, { capture: true, passive: true });
  return () => {
    document.removeEventListener('pointerdown', rememberDown, true);
    document.removeEventListener('pointerup', rememberUp, true);
    pointerReleases.delete(document);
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

function clickPointer(
  event: MouseEvent,
  document: Document,
  view: Window,
): ClickPointer | undefined {
  // WebKit/旧版 WebView 会把触屏或触控笔合成的 click 标为 mouse 或空串；用对应容差匹配最近一次松手。
  const release = pointerReleases.get(document);
  if (release) {
    const radius = release.pointerType === 'touch' ? TOUCH_RADIUS : MOUSE_RADIUS;
    if (
      event.timeStamp >= release.timeStamp - TOUCH_CLICK_SKEW_MS &&
      event.timeStamp - release.timeStamp <= TOUCH_CLICK_MAX_LAG_MS &&
      Math.hypot(event.clientX - release.clientX, event.clientY - release.clientY) <= radius
    )
      return release.pointerType;
  }
  if ('pointerType' in event && event.pointerType) {
    if (
      event.pointerType === 'touch' ||
      event.pointerType === 'mouse' ||
      event.pointerType === 'pen'
    )
      return event.pointerType;
  }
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
      if (!shortcut?.openChat) return false;
      pendingClicks.get(document)?.();
      const current = topSurface(document, false);
      if (current && ownsProfileCard(current, event.currentTarget, click?.nativeEvent))
        dismissProfileCard(current);
      shortcut.openChat();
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
    if (pointer) {
      const isTouch = pointer === 'touch';
      const action = isTouch ? shortcut?.poke : shortcut?.openChat;
      // 次数由 WeQ 自己的时间窗决定，鼠标 click.detail 仍可能包含更早的点击。
      if (action || closesCard) {
        const windowMs = isTouch ? TOUCH_DOUBLE_CLICK_MS : MOUSE_DOUBLE_CLICK_MS;
        deferOpen = isTouch && Boolean(action) && !closesCard;
        const newCard = () => {
          const current = topSurface(document, false);
          return current !== previous ? current : undefined;
        };
        const avatar =
          isTouch && action ? profileAvatarAtClick(event.currentTarget, event.target) : undefined;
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
                return (confirmed) => {
                  finishAvatar(confirmed);
                };
              }
            : undefined,
        );
      }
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
  pointer: ClickPointer,
  windowMs: number,
  action: () => void,
  onSingleClick?: () => void,
  onPress?: () => ((confirmed: boolean) => void) | undefined,
) {
  const x = first.clientX;
  const y = first.clientY;
  const isTouch = pointer === 'touch';
  const radius = isTouch ? TOUCH_RADIUS : MOUSE_RADIUS;
  const bounds = isTouch ? first.currentTarget.getBoundingClientRect() : undefined;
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
