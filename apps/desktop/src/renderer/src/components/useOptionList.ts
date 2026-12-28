import { useLayoutEffect, type RefObject } from 'react';

function positionList(trigger: HTMLElement, list: HTMLElement) {
  const view = trigger.ownerDocument.defaultView;
  if (!view) return;
  const rect = trigger.getBoundingClientRect();
  const viewport = view.visualViewport;
  const inset = 8;
  const gap = 4;
  const leftEdge = (viewport?.offsetLeft ?? 0) + inset;
  const topEdge = (viewport?.offsetTop ?? 0) + inset;
  const rightEdge = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? view.innerWidth) - inset;
  const bottomEdge = (viewport?.offsetTop ?? 0) + (viewport?.height ?? view.innerHeight) - inset;
  const width = Math.min(Math.max(rect.width, 156), rightEdge - leftEdge);
  const left = view.getComputedStyle(trigger).direction === 'rtl' ? rect.right - width : rect.left;
  const below = bottomEdge - rect.bottom - gap;
  const above = rect.top - topEdge - gap;
  const height = Math.min(list.scrollHeight + 4, 288);
  const flip = below < height && above > below;
  Object.assign(list.style, {
    width: `${width}px`,
    left: `${Math.min(Math.max(left, leftEdge), rightEdge - width)}px`,
    top: flip ? 'auto' : `${Math.max(topEdge, rect.bottom + gap)}px`,
    bottom: flip ? `${view.innerHeight - Math.min(bottomEdge, rect.top - gap)}px` : 'auto',
    maxHeight: `${Math.max(0, Math.min(288, flip ? above : below))}px`,
  });
}

export function useOptionList(
  trigger: RefObject<HTMLElement | null>,
  list: RefObject<HTMLElement | null>,
  open: boolean,
  close: () => void,
  id: string,
  active: number,
) {
  useLayoutEffect(() => {
    const anchor = trigger.current;
    const menu = list.current;
    const document = anchor?.ownerDocument;
    const view = document?.defaultView;
    if (!open || !anchor || !menu || !document || !view) return;
    menu.showPopover?.();
    positionList(anchor, menu);
    const update = (event: Event) => {
      if (event.target !== menu) positionList(anchor, menu);
    };
    const outside = (event: PointerEvent) => {
      if (!event.composedPath().some((target) => target === anchor || target === menu)) close();
    };
    const focus = (event: FocusEvent) => {
      if (!anchor.contains(event.target as Node) && !menu.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', focus);
    view.addEventListener('scroll', update, true);
    view.addEventListener('resize', update);
    view.visualViewport?.addEventListener('resize', update);
    view.visualViewport?.addEventListener('scroll', update);
    return () => {
      // 定位和关闭监听立即结束，顶层浮层随节点卸载一并移除。
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', focus);
      view.removeEventListener('scroll', update, true);
      view.removeEventListener('resize', update);
      view.visualViewport?.removeEventListener('resize', update);
      view.visualViewport?.removeEventListener('scroll', update);
    };
  }, [open, close, trigger, list]);
  useLayoutEffect(() => {
    if (!open || active < 0) return;
    const menu = list.current;
    const option = menu?.ownerDocument.getElementById(`${id}-${active}`);
    if (!menu || !option) return;
    const bounds = menu.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < bounds.top) menu.scrollTop += row.top - bounds.top;
    if (row.bottom > bounds.bottom) menu.scrollTop += row.bottom - bounds.bottom;
  }, [active, id, open, list]);
}
