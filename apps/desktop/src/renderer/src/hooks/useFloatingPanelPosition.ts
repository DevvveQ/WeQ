import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import { observeVisibleViewport, visibleViewport } from '../lib/visibleViewport';

interface FloatingPanelPositionOptions {
  panelRef: RefObject<HTMLElement | null>;
  view: Window;
  width: number;
  edge?: number;
  rightOffset?: number;
  topOffset?: number;
}

/** 可拖动悬浮面板定位与钳位：初始、拖拽、缩放和内容变高均按实际宽高留在可视视口内。 */
export function useFloatingPanelPosition({
  panelRef,
  view,
  width,
  edge = 12,
  rightOffset = 28,
  topOffset = 96,
}: FloatingPanelPositionOptions) {
  const stopDrag = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => stopDrag.current?.(), []);

  const [pos, setPos] = useState(() => {
    const viewport = visibleViewport(view);
    const maxWidth = Math.max(1, viewport.width - edge * 2);
    const effectiveWidth = Math.min(width, maxWidth);
    return {
      x: Math.max(
        viewport.left + edge,
        viewport.left + viewport.width - effectiveWidth - rightOffset,
      ),
      y: Math.max(viewport.top + edge, viewport.top + topOffset),
      maxHeight: Math.max(1, viewport.height - edge * 2),
    };
  });
  const posRef = useRef(pos);
  posRef.current = pos;

  const clampToViewport = useCallback(
    (desiredX?: number, desiredY?: number) => {
      const panel = panelRef.current;
      const hostView = panel?.ownerDocument.defaultView ?? view;
      const viewport = visibleViewport(hostView);
      const maxWidth = Math.max(1, viewport.width - edge * 2);
      const maxHeight = Math.max(1, viewport.height - edge * 2);
      if (panel) {
        // 先同步写入当前可用最大宽高，再读实际尺寸，避免被旧 maxHeight/maxWidth 钳住。
        panel.style.maxWidth = `${maxWidth}px`;
        panel.style.maxHeight = `${maxHeight}px`;
      }
      const panelWidth = Math.min(panel?.offsetWidth || width, maxWidth);
      const panelHeight = Math.min(panel?.offsetHeight || 0, maxHeight);
      const maxX = Math.max(
        viewport.left + edge,
        viewport.left + viewport.width - panelWidth - edge,
      );
      const maxY = Math.max(
        viewport.top + edge,
        viewport.top + viewport.height - panelHeight - edge,
      );
      const prev = posRef.current;
      const nextX = Math.min(Math.max(viewport.left + edge, desiredX ?? prev.x), maxX);
      const nextY = Math.min(Math.max(viewport.top + edge, desiredY ?? prev.y), maxY);
      if (prev.x === nextX && prev.y === nextY && prev.maxHeight === maxHeight) return;
      const next = { x: nextX, y: nextY, maxHeight };
      posRef.current = next;
      if (panel) {
        panel.style.left = `${nextX}px`;
        panel.style.top = `${nextY}px`;
      }
      setPos(next);
    },
    [panelRef, view, width, edge],
  );

  const onHeadDown = useCallback(
    (event: ReactMouseEvent) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();
      stopDrag.current?.();
      const panel = panelRef.current;
      const hostView = panel?.ownerDocument.defaultView ?? view;
      const startRect = panel?.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const origin = { x: startRect?.left ?? 0, y: startRect?.top ?? 0 };

      const onMove = (ev: MouseEvent): void => {
        clampToViewport(origin.x + ev.clientX - startX, origin.y + ev.clientY - startY);
      };
      const onUp = (): void => {
        hostView.removeEventListener('mousemove', onMove);
        hostView.removeEventListener('mouseup', onUp);
        stopDrag.current = null;
      };
      stopDrag.current = onUp;
      hostView.addEventListener('mousemove', onMove);
      hostView.addEventListener('mouseup', onUp);
    },
    [panelRef, view, clampToViewport],
  );

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const hostView = panel?.ownerDocument.defaultView ?? view;
    const sync = () => clampToViewport();
    sync();
    const observer =
      typeof ResizeObserver === 'undefined' || !panel ? null : new ResizeObserver(sync);
    if (panel) observer?.observe(panel);
    const stopViewport = observeVisibleViewport(hostView, sync);
    return () => {
      observer?.disconnect();
      stopViewport();
    };
  }, [panelRef, view, clampToViewport]);

  return { pos, onHeadDown };
}
