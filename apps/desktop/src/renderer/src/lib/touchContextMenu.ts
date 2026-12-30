/** 在整个 Web 文档（包括 portal）复用桌面右键入口，不依赖视口宽度或浏览器原生长按。 */
export function installTouchContextMenu(document: Document, selector?: string): () => void {
  const view = document.defaultView;
  if (!view) return () => {};
  let hold: { id: number; target: Element; x: number; y: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let synthetic: Event | undefined;
  let suppressedPointerId: number | null = null;
  let activeTouchId: number | null = null;
  let suppressUntil = 0;
  let nativeContextUntil = 0;
  const editable = (target: EventTarget | null) =>
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
  const cancel = () => {
    if (hold) nativeContextUntil = Date.now() + 800;
    clearTimeout(timer);
    timer = undefined;
    hold = undefined;
  };
  const start = (event: PointerEvent) => {
    // 菜单已由长按弹出且主手指尚未抬起时，忽略副手指/手掌误触，避免提前解除点击拦截。
    if (timer === undefined && suppressedPointerId !== null && !event.isPrimary) return;
    cancel();
    suppressUntil = 0;
    suppressedPointerId = null;
    activeTouchId = null;
    nativeContextUntil = 0;
    if (event.pointerType !== 'touch' || !(event.target instanceof Element)) return;
    if (selector && !event.target.closest(selector)) return;
    nativeContextUntil = Date.now() + 800;
    if (
      !event.isPrimary ||
      event.button !== 0 ||
      editable(event.target) ||
      event.target.closest(
        '[data-hover-delay="0"] button, [role="slider"], [data-no-touch-context-menu]',
      )
    )
      return;
    const current = {
      id: event.pointerId,
      target: event.target,
      x: event.clientX,
      y: event.clientY,
    };
    hold = current;
    timer = setTimeout(() => {
      timer = undefined;
      if (!current.target.isConnected) return cancel();
      suppressedPointerId = current.id;
      suppressUntil = Number.POSITIVE_INFINITY;
      synthetic = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        composed: true,
        view,
        button: 2,
        buttons: 2,
        clientX: current.x,
        clientY: current.y,
      });
      current.target.dispatchEvent(synthetic);
      synthetic = undefined;
    }, 460);
  };
  const move = (event: PointerEvent) => {
    if (
      timer !== undefined &&
      hold?.id === event.pointerId &&
      Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 10
    )
      cancel();
  };
  const end = (event: PointerEvent) => {
    const matchesHold = hold?.id === event.pointerId;
    const matchesSuppressed = suppressedPointerId === event.pointerId;
    if (!matchesHold && !matchesSuppressed) return;
    if (event.type === 'pointerup') {
      if (suppressUntil) {
        event.preventDefault();
        suppressUntil = Date.now() + 800;
      }
      suppressedPointerId = null;
      cancel();
      return;
    }
    // 菜单已弹出后，WebView 可能因浮层挂载派发 pointercancel/lostpointercapture；
    // 保留拦截直到真正抬手或下一次主按下，避免停顿超过 800ms 后松手穿透成点击。
    cancel();
  };
  const context = (event: MouseEvent) => {
    if (event === synthetic || editable(event.target)) return;
    if (selector && !(event.target instanceof Element && event.target.closest(selector))) return;
    // 某些 WebView 会在自定义计时器前后另发原生 contextmenu，统一消费以免菜单开两次。
    // 手势取消可能早于系统菜单；旧内核的 MouseEvent 没有 pointerType，保留短暂兜底。
    const pointerType = (event as PointerEvent).pointerType;
    if (
      hold ||
      Date.now() < suppressUntil ||
      pointerType === 'touch' ||
      (!pointerType && Date.now() < nativeContextUntil)
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const click = (event: MouseEvent) => {
    if (Date.now() >= suppressUntil) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (suppressedPointerId !== null && !hold) {
      suppressedPointerId = null;
      suppressUntil = Date.now() + 800;
    }
  };
  const selection = (event: Event) => {
    if (hold && !editable(event.target)) event.preventDefault();
  };
  const touchStart = (event: TouchEvent) => {
    if (
      (timer !== undefined || suppressedPointerId !== null) &&
      activeTouchId === null &&
      event.changedTouches.length === 1
    ) {
      activeTouchId = event.changedTouches[0]!.identifier;
    }
  };
  const touchEnd = (event: TouchEvent) => {
    const matchesTouch =
      activeTouchId !== null &&
      Array.from(event.changedTouches).some((touch) => touch.identifier === activeTouchId);
    const shouldSuppress =
      (suppressedPointerId !== null || Date.now() < suppressUntil) &&
      (matchesTouch || (activeTouchId === null && event.touches.length === 0));
    if (!shouldSuppress) return;
    // WebKit 仅凭 pointerup.preventDefault() 不会取消 touchend 合成的兼容 click，须在 touchend 源头拦截。
    if (event.cancelable) event.preventDefault();
    if (suppressedPointerId !== null) {
      suppressedPointerId = null;
      suppressUntil = Date.now() + 800;
    }
    if (matchesTouch || event.touches.length === 0) activeTouchId = null;
    cancel();
  };
  const interrupt = () => {
    cancel();
    suppressedPointerId = null;
    activeTouchId = null;
    if (suppressUntil) suppressUntil = Date.now() + 800;
  };
  const scroll = () => {
    if (timer !== undefined) cancel();
  };
  const leave = (event: PointerEvent) => {
    // 浮层弹出在手指下方时 WebKit/Chromium 可能派发 pointerout(!relatedTarget)，不能降级已开启菜单的点击拦截。
    if (!event.relatedTarget && timer !== undefined) cancel();
  };
  if (!selector) document.documentElement.classList.add('weq-touch-context-menu');
  document.addEventListener('pointerdown', start, true);
  document.addEventListener('touchstart', touchStart, { capture: true, passive: true });
  document.addEventListener('pointermove', move, { capture: true, passive: true });
  document.addEventListener('pointerup', end, true);
  document.addEventListener('touchend', touchEnd, { capture: true, passive: false });
  document.addEventListener('pointercancel', end, true);
  document.addEventListener('lostpointercapture', end, true);
  document.addEventListener('pointerout', leave, true);
  document.addEventListener('contextmenu', context, true);
  document.addEventListener('click', click, true);
  document.addEventListener('selectstart', selection, true);
  document.addEventListener('scroll', scroll, true);
  document.addEventListener('visibilitychange', interrupt);
  view.addEventListener('blur', interrupt);
  return () => {
    cancel();
    if (!selector) document.documentElement.classList.remove('weq-touch-context-menu');
    document.removeEventListener('pointerdown', start, true);
    document.removeEventListener('touchstart', touchStart, true);
    document.removeEventListener('pointermove', move, true);
    document.removeEventListener('pointerup', end, true);
    document.removeEventListener('touchend', touchEnd, true);
    document.removeEventListener('pointercancel', end, true);
    document.removeEventListener('lostpointercapture', end, true);
    document.removeEventListener('pointerout', leave, true);
    document.removeEventListener('contextmenu', context, true);
    document.removeEventListener('click', click, true);
    document.removeEventListener('selectstart', selection, true);
    document.removeEventListener('scroll', scroll, true);
    document.removeEventListener('visibilitychange', interrupt);
    view.removeEventListener('blur', interrupt);
  };
}
