import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { DEFAULT_SIDEBAR_WIDTH } from './layoutStorage';

const MIN_WIDTH = 220;
const MAX_WIDTH = 520;
const clamp = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));

export function SidebarResizeHandle({
  width,
  defaultWidth = DEFAULT_SIDEBAR_WIDTH,
  onWidthChange,
}: {
  width: number;
  defaultWidth?: number;
  onWidthChange: (width: number) => void;
}) {
  const cancelDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelDrag.current?.(), []);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || cancelDrag.current) return;
    const handle = event.currentTarget;
    const shell = handle.parentElement;
    const doc = handle.ownerDocument;
    const view = doc.defaultView;
    if (!shell || !view) return;
    event.preventDefault();
    const { clientX, pointerId } = event;
    let pending = width;
    let painted = width;
    let frame: number | undefined;
    const widthAt = (x: number) => clamp(width + x - clientX);

    // 拖动时只预览网格列宽，不更新整个主视图，也不逐个事件写偏好。
    const paint = () => {
      frame = undefined;
      if (painted === pending) return;
      painted = pending;
      shell.style.setProperty('--weq-drag-width', `${painted}px`);
    };
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      pending = widthAt(next.clientX);
      if (frame === undefined && pending !== painted) frame = view.requestAnimationFrame(paint);
    };
    const cancel = () => {
      if (frame !== undefined) view.cancelAnimationFrame(frame);
      shell.style.removeProperty('--weq-drag-width');
      doc.body.classList.remove('is-resizing-column');
      doc.removeEventListener('pointermove', move);
      doc.removeEventListener('pointerup', finish);
      doc.removeEventListener('pointercancel', finish);
      view.removeEventListener('blur', cancel);
      cancelDrag.current = null;
    };
    const finish = (end: PointerEvent) => {
      if (end.pointerId !== pointerId) return;
      cancel();
      if (end.type === 'pointercancel') return;
      const finalWidth = widthAt(end.clientX);
      if (finalWidth !== width) onWidthChange(finalWidth);
    };
    cancelDrag.current = cancel;
    doc.body.classList.add('is-resizing-column');
    doc.addEventListener('pointermove', move);
    doc.addEventListener('pointerup', finish);
    doc.addEventListener('pointercancel', finish);
    view.addEventListener('blur', cancel);
  }

  function handleDoubleClick() {
    cancelDrag.current?.();
    const resetWidth = clamp(defaultWidth);
    if (resetWidth !== width) onWidthChange(resetWidth);
  }

  return (
    <div
      className="sidebar-resize"
      role="separator"
      aria-label="调整会话列表宽度"
      aria-orientation="vertical"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={Math.round(width)}
      onPointerDown={handlePointerDown}
      onDoubleClick={handleDoubleClick}
    />
  );
}
