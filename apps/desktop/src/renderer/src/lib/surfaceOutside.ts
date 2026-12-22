import { useEffect, type RefObject } from 'react';
import { surfaceRoot, topSurface } from './surfaceEscape';

// 同一次按下使用同一份层级快照，避免上层卸载后又关闭下一层。
const eventSurfaces = new WeakMap<Event, HTMLElement | undefined>();

export function consumeTrailingClick(document: Document, durationMs = 800) {
  let timer: number | undefined;
  const cleanup = () => {
    document.removeEventListener('click', consumeClick, true);
    document.removeEventListener('pointerdown', onNextPointerDown, true);
    if (timer !== undefined) document.defaultView?.clearTimeout(timer);
  };
  const consumeClick = (click: MouseEvent) => {
    click.preventDefault();
    click.stopImmediatePropagation();
    cleanup();
  };
  const onNextPointerDown = (next: PointerEvent) => {
    if (!next.isPrimary) return;
    cleanup();
  };
  timer = document.defaultView?.setTimeout(cleanup, durationMs);
  document.addEventListener('click', consumeClick, true);
  // 新的主按下属于下一次手势；仅拦截同一次触控卸载后的尾随兼容 click。
  document.addEventListener('pointerdown', onNextPointerDown, true);
}

function consumeOutsidePress(document: Document, event: PointerEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
  const pointerId = event.pointerId;
  const hadPrimary = event.isPrimary;
  let timer: number | undefined;
  const scheduleCleanup = () => {
    if (timer !== undefined) return;
    timer = document.defaultView?.setTimeout(cleanup, 1000);
  };
  // 关闭时卡片可能立刻卸载，后续 click 不能落到背后的导航或危险按钮上。
  const consumeClick = (click: MouseEvent) => {
    click.preventDefault();
    click.stopImmediatePropagation();
    cleanup();
  };
  const onPointerEnd = (end: PointerEvent) => {
    if (end.pointerId === pointerId) scheduleCleanup();
  };
  const onNextPointerDown = (next: PointerEvent) => {
    // 忽略同一次主按压期间的副手指/手掌误触，避免提前解除原始手指的 click 拦截。
    if (hadPrimary && !next.isPrimary && next.pointerId !== pointerId) return;
    cleanup();
  };
  const cleanup = () => {
    document.removeEventListener('click', consumeClick, true);
    document.removeEventListener('pointerup', onPointerEnd, true);
    document.removeEventListener('pointercancel', onPointerEnd, true);
    document.removeEventListener('pointerdown', onNextPointerDown, true);
    if (timer !== undefined) document.defaultView?.clearTimeout(timer);
  };
  document.addEventListener('click', consumeClick, true);
  document.addEventListener('pointerup', onPointerEnd, true);
  document.addEventListener('pointercancel', onPointerEnd, true);
  // WebKit 可能因 preventDefault 取消尾随 click；新的主按下不属于上次手势。
  document.addEventListener('pointerdown', onNextPointerDown, true);
}

export function useSurfaceOutside(
  ref: RefObject<HTMLElement | null>,
  onClose: (() => void) | undefined,
  active: boolean,
  {
    scrim = false,
    anchor,
    ignorePress,
    consume = true,
    secondaryPress = false,
  }: {
    scrim?: boolean;
    anchor?: HTMLElement | null;
    ignorePress?: (event: PointerEvent, target: Node) => boolean;
    consume?: boolean;
    secondaryPress?: boolean;
  } = {},
) {
  useEffect(() => {
    const element = ref.current;
    if (!active || !element || !onClose) return;
    const document = element.ownerDocument;
    const outside = (event: PointerEvent) => {
      const switchingMenu = secondaryPress && event.button === 2;
      if ((event.button > 0 && !switchingMenu) || event.defaultPrevented) return;
      // 仅声明 Esc 优先级的子菜单不改变原有指针关闭归属。
      if (!eventSurfaces.has(event)) eventSurfaces.set(event, topSurface(document, false));
      if (eventSurfaces.get(event) !== surfaceRoot(element, false)) return;
      const target = event.target as Node | null;
      if (!target || anchor?.contains(target) || ignorePress?.(event, target)) return;
      // 没被浮层盖住的横幅仍可关闭、复制或返回来源，不连带关闭浮层。
      if (target.nodeType === 1 && (target as Element).closest('.weq-toast-host')) return;
      if (element.contains(target) && (!scrim || target !== element)) return;
      if (consume && !switchingMenu) consumeOutsidePress(document, event);
      onClose();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [ref, onClose, active, scrim, anchor, ignorePress, consume, secondaryPress]);
}
