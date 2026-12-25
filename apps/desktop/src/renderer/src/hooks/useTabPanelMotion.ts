import { useLayoutEffect, useRef } from 'react';
import { fadeInSurface } from '../lib/surfaceMotion';

/** 同级页签原地换内容，按需恢复滚动位置。 */
export function useTabPanelMotion<T extends HTMLElement = HTMLDivElement>(
  tab: string,
  restoreScroll = false,
  scrollSelector?: string,
) {
  const panel = useRef<T>(null);
  const previous = useRef(tab);
  const scroll = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const prev = previous.current;
    if (prev === tab) return;
    previous.current = tab;
    const scrollNode = scrollContainer(panel.current, scrollSelector);
    if (restoreScroll && scrollNode) scrollNode.scrollTop = scroll.current.get(tab) ?? 0;
    // 异步数据首次拿到默认页签 id（'' -> firstTab）属于首屏就绪，不做切换淡入。
    if (!prev) return;
    const motion = fadeInSurface(panel.current);
    return () => motion?.cancel();
  }, [tab, restoreScroll, scrollSelector]);
  return {
    panel,
    rememberScroll() {
      if (!restoreScroll) return;
      const scrollNode = scrollContainer(panel.current, scrollSelector);
      if (scrollNode) scroll.current.set(tab, scrollNode.scrollTop);
    },
  };
}

function scrollContainer(panel: HTMLElement | null, selector: string | undefined) {
  if (!selector) return panel;
  return panel?.querySelector<HTMLElement>(selector) ?? panel?.closest<HTMLElement>(selector);
}
