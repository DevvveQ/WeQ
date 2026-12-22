import { useEffect, useEffectEvent, useRef, type RefObject } from 'react';

function findScrollRoot(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView;
  let node = element.parentElement;
  while (
    node &&
    node !== element.ownerDocument.body &&
    node !== element.ownerDocument.documentElement
  ) {
    const overflowY = view?.getComputedStyle(node).overflowY ?? '';
    if (/(auto|scroll|overlay)/.test(overflowY)) return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * 列表自动翻页哨兵 hook。
 *
 * 同一 `resetKey` 最多自动触发一次，避免接口返回重复游标或未推进时死循环；
 * 若出错由调用方把 `enabled` 置为 false（或传 `error`），停止自动触发并留出手动重试。
 */
export function useAutoPageTrigger(
  sentinelRef: RefObject<HTMLElement | null>,
  {
    enabled,
    onLoad,
    resetKey,
    direction = 'down',
    rootMargin,
    root,
    rootSelector,
  }: {
    enabled: boolean;
    onLoad: () => void;
    resetKey: string | number;
    direction?: 'down' | 'up';
    rootMargin?: string;
    root?: RefObject<HTMLElement | null>;
    rootSelector?: string;
  },
): void {
  const trigger = useEffectEvent(onLoad);
  const firedKey = useRef<string | number | null>(null);

  useEffect(() => {
    const element = sentinelRef.current;
    if (!enabled || !element) return;
    if (firedKey.current === resetKey) return;
    const Observer = element.ownerDocument.defaultView?.IntersectionObserver;
    if (!Observer) return;
    const scrollRoot =
      root?.current ??
      (rootSelector
        ? (element.closest<HTMLElement>(rootSelector) ?? null)
        : findScrollRoot(element));
    const margin = rootMargin ?? (direction === 'up' ? '240px 0px 0px 0px' : '0px 0px 240px 0px');
    let stopped = false;
    const observer = new Observer(
      (entries) => {
        if (stopped || !entries.some((entry) => entry.isIntersecting)) return;
        stopped = true;
        firedKey.current = resetKey;
        observer.disconnect();
        trigger();
      },
      { root: scrollRoot, rootMargin: margin },
    );
    observer.observe(element);
    return () => {
      stopped = true;
      observer.disconnect();
    };
  }, [sentinelRef, enabled, resetKey, direction, rootMargin, root, rootSelector]);
}
