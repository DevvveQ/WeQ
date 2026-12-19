export type AnchorBlock = 'start' | 'center' | 'nearest';

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export function findScrollContainer(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (/(auto|scroll|overlay)/.test(overflowY)) return node;
  }
  return null;
}

export function alignElementInContainer(
  container: HTMLElement,
  target: HTMLElement,
  block: AnchorBlock = 'start',
): void {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const containerStyle = getComputedStyle(container);
  const targetStyle = getComputedStyle(target);
  const paddingTop = Number.parseFloat(containerStyle.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(containerStyle.paddingBottom) || 0;
  const marginTop = Number.parseFloat(targetStyle.scrollMarginTop) || 0;
  const marginBottom = Number.parseFloat(targetStyle.scrollMarginBottom) || 0;
  const viewportTop = containerRect.top + container.clientTop + paddingTop;
  const viewportBottom =
    containerRect.top + container.clientTop + container.clientHeight - paddingBottom;
  const targetTop = targetRect.top - marginTop;
  const targetBottom = targetRect.bottom + marginBottom;
  const viewportHeight = viewportBottom - viewportTop;
  const hasBox =
    container.clientHeight > 0 &&
    Number.isFinite(targetRect.bottom) &&
    targetRect.bottom >= targetRect.top;
  const targetHeight = hasBox ? targetBottom - targetTop : 0;

  let delta = 0;
  if (block === 'start') {
    delta = targetTop - viewportTop;
  } else if (block === 'center') {
    delta =
      hasBox && targetHeight >= viewportHeight
        ? targetTop - viewportTop
        : (targetTop + targetBottom) / 2 - (viewportTop + viewportBottom) / 2;
  } else if (targetTop < viewportTop) {
    delta = targetTop - viewportTop;
  } else if (hasBox && targetBottom > viewportBottom) {
    delta =
      targetHeight >= viewportHeight ? targetTop - viewportTop : targetBottom - viewportBottom;
  }
  if (Number.isFinite(delta) && Math.abs(delta) > 0.5) {
    container.scrollTop += delta;
  }
}

export interface AnchoredScrollOptions {
  container?: HTMLElement | null;
  observeRoot?: HTMLElement | null;
  getTarget: () => HTMLElement | null;
  block?: AnchorBlock;
}

/**
 * 将目标元素对齐到滚动容器，并在异步内容增高或目标晚挂载时持续保持位置，
 * 直到用户主动滚动、点击交互或调用返回函数停止。
 */
export function keepElementAnchored({
  container,
  observeRoot,
  getTarget,
  block = 'start',
}: AnchoredScrollOptions): () => void {
  let stopped = false;
  let activeContainer: HTMLElement | null = container ?? null;
  let detachContainerListeners: (() => void) | null = null;
  const observedElements = new Set<Element>();
  const observedMutations = new Set<HTMLElement>();
  let resizeObserver: ResizeObserver | null = null;
  let mutationObserver: MutationObserver | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    detachContainerListeners?.();
    detachContainerListeners = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    mutationObserver?.disconnect();
    mutationObserver = null;
    observedElements.clear();
    observedMutations.clear();
  };

  const bindContainer = (next: HTMLElement | null) => {
    if (next === activeContainer && detachContainerListeners) return;
    detachContainerListeners?.();
    detachContainerListeners = null;
    activeContainer = next;
    if (!activeContainer) return;
    const node = activeContainer;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(event.key)) return;
      const eventTarget = event.target as HTMLElement | null;
      if (eventTarget?.isContentEditable || eventTarget?.matches('input, textarea, select')) return;
      stop();
    };
    node.addEventListener('wheel', stop, { passive: true });
    node.addEventListener('touchmove', stop, { passive: true });
    node.addEventListener('pointerdown', stop, { passive: true });
    node.addEventListener('keydown', onKeyDown);
    detachContainerListeners = () => {
      node.removeEventListener('wheel', stop);
      node.removeEventListener('touchmove', stop);
      node.removeEventListener('pointerdown', stop);
      node.removeEventListener('keydown', onKeyDown);
    };
  };

  const observe = (element: Element | null | undefined) => {
    if (!resizeObserver || !element?.isConnected || observedElements.has(element)) return;
    observedElements.add(element);
    resizeObserver.observe(element);
  };

  const observeTree = (root: HTMLElement | null, target: HTMLElement | null) => {
    if (!resizeObserver) return;
    for (const element of observedElements) {
      if (!element.isConnected || (root && element !== root && !root.contains(element))) {
        resizeObserver.unobserve(element);
        observedElements.delete(element);
      }
    }
    if (root) {
      observe(root);
      for (const child of root.children) {
        observe(child);
        if (getComputedStyle(child).display === 'contents') {
          for (const nested of child.children) observe(nested);
        }
      }
    }
    for (let node: HTMLElement | null = target; node && node !== root; node = node.parentElement) {
      observe(node);
    }
  };

  const observeMutationsOn = (node: HTMLElement | null) => {
    for (const observed of observedMutations) {
      if (!observed.isConnected) observedMutations.delete(observed);
    }
    if (!mutationObserver || !node || observedMutations.has(node)) return;
    observedMutations.add(node);
    mutationObserver.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'open'],
    });
  };

  const align = () => {
    if (stopped) return;
    const target = getTarget();
    if (!target?.isConnected || target.closest('[hidden]')) return;
    const resolved = container?.isConnected ? container : findScrollContainer(target);
    if (!resolved) {
      target.scrollIntoView?.({ block, behavior: 'instant' });
      return;
    }
    bindContainer(resolved);
    observeMutationsOn(resolved);
    observeTree(resolved, target);
    alignElementInContainer(resolved, target, block);
  };

  resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(align) : null;
  mutationObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(align) : null;

  observeMutationsOn(observeRoot ?? activeContainer);
  align();
  return stop;
}
