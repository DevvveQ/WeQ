import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTabActive } from './RetainedTabs.shared';
import { useRenderDocument } from '../lib/renderDocument';
import { timelineViewport } from '../lib/timelineViewport';
import { syncWindowedListScroll } from './WindowedList.shared';

type OverlayScrollbarState = {
  top: number;
  left: number;
  height: number;
  thumbTop: number;
  thumbHeight: number;
  visible: boolean;
  dragging: boolean;
  canScroll: boolean;
};

const overlayScrollbarInitialState: OverlayScrollbarState = {
  top: 0,
  left: 0,
  height: 0,
  thumbTop: 0,
  thumbHeight: 0,
  visible: false,
  dragging: false,
  canScroll: false,
};

const OVERLAY_SCROLLBAR_WIDTH = 10;

const OVERLAY_SCROLLBAR_INSET = 8;

const OVERLAY_SCROLLBAR_MIN_THUMB = 34;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function matchesHover(element: HTMLElement | null): boolean {
  if (!element) return false;
  try {
    return element.matches(':hover');
  } catch {
    return false;
  }
}

function containsEventTarget(container: HTMLElement | null, node: EventTarget | null): boolean {
  return Boolean(
    container &&
      node &&
      typeof (node as Node).nodeType === 'number' &&
      container.contains(node as Node),
  );
}

function parentScaleY(scrollbar: HTMLElement | null): number {
  const parent = scrollbar?.offsetParent as HTMLElement | null;
  if (!parent?.offsetHeight) return 1;
  const parentRect = parent.getBoundingClientRect();
  return parentRect.height / parent.offsetHeight || 1;
}

export function OverlayScrollbar({
  targetSelector,
  scrollRef,
  className,
  refreshKey,
}: {
  targetSelector?: string;
  scrollRef?: RefObject<HTMLElement | null>;
  className: string;
  refreshKey: string;
}): ReactElement | null {
  const [state, setState] = useState<OverlayScrollbarState>(overlayScrollbarInitialState);
  const tabActive = useTabActive();
  const ownerDocument = useRenderDocument();
  const targetRef = useRef<HTMLElement | null>(null);
  const scrollbarRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<Window>(ownerDocument.defaultView ?? window);
  const targetHoverRef = useRef(false);
  const scrollbarHoverRef = useRef(false);
  const draggingRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const dragCleanup = useRef<((schedule?: boolean) => void) | null>(null);
  const trackRef = useRef<Pick<OverlayScrollbarState, 'top' | 'left' | 'height'> | undefined>(
    undefined,
  );

  const updateScrollbar = useCallback(() => {
    frameRef.current = null;

    const target = targetRef.current;
    if (!target) {
      dragCleanup.current?.(false);
      draggingRef.current = false;
      scrollbarHoverRef.current = false;
      setState(overlayScrollbarInitialState);
      return;
    }

    const scrollHeight = target.scrollHeight;
    const viewportHeight = target.clientHeight;
    const maxScrollTop = scrollHeight - viewportHeight;
    if (maxScrollTop <= 1 || !viewportHeight) {
      dragCleanup.current?.(false);
      draggingRef.current = false;
      scrollbarHoverRef.current = false;
      setState((current) =>
        !current.visible && !current.dragging && !current.canScroll
          ? current
          : { ...current, visible: false, dragging: false, canScroll: false },
      );
      return;
    }

    let track = trackRef.current;
    if (!track) {
      const rect = target.getBoundingClientRect();
      if (!rect.height || !rect.width) {
        dragCleanup.current?.(false);
        draggingRef.current = false;
        scrollbarHoverRef.current = false;
        setState((current) =>
          !current.visible && !current.dragging && !current.canScroll
            ? current
            : { ...current, visible: false, dragging: false, canScroll: false },
        );
        return;
      }
      const parent = scrollbarRef.current?.offsetParent as HTMLElement | null;
      const parentRect = parent?.getBoundingClientRect();
      const scaleX =
        parent?.offsetWidth && parentRect ? parentRect.width / parent.offsetWidth || 1 : 1;
      const scaleY =
        parent?.offsetHeight && parentRect ? parentRect.height / parent.offsetHeight || 1 : 1;
      track = {
        top: (rect.top - (parentRect?.top ?? 0)) / scaleY - (parent?.clientTop ?? 0),
        left:
          (rect.right - (parentRect?.left ?? 0)) / scaleX -
          (parent?.clientLeft ?? 0) -
          OVERLAY_SCROLLBAR_WIDTH -
          2,
        height: rect.height / scaleY,
      };
      if (parent && target.classList.contains('message-scroll')) trackRef.current = track;
    }
    const trackHeight = Math.max(0, track.height - OVERLAY_SCROLLBAR_INSET * 2);
    const proportionalHeight = (viewportHeight / scrollHeight) * trackHeight;
    const thumbHeight = clamp(proportionalHeight, OVERLAY_SCROLLBAR_MIN_THUMB, trackHeight);
    const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
    const thumbTop = OVERLAY_SCROLLBAR_INSET + (target.scrollTop / maxScrollTop) * maxThumbTop;

    const dragging = draggingRef.current;
    const visible = targetHoverRef.current || scrollbarHoverRef.current || dragging;
    setState((current) =>
      current.top === track.top &&
      current.left === track.left &&
      current.height === track.height &&
      current.thumbTop === thumbTop &&
      current.thumbHeight === thumbHeight &&
      current.visible === visible &&
      current.dragging === dragging &&
      current.canScroll
        ? current
        : {
            ...track,
            thumbTop,
            thumbHeight,
            visible,
            dragging,
            canScroll: true,
          },
    );
  }, []);
  useLayoutEffect(() => {
    if (state.canScroll && tabActive) updateScrollbar();
  }, [state.canScroll, tabActive, updateScrollbar]);

  const scheduleUpdate = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = viewRef.current.requestAnimationFrame(updateScrollbar);
  }, [updateScrollbar]);

  const scheduleTrackUpdate = useCallback(() => {
    trackRef.current = undefined;
    scheduleUpdate();
  }, [scheduleUpdate]);

  const invalidateTrack = useCallback(() => {
    trackRef.current = undefined;
    if (targetHoverRef.current || scrollbarHoverRef.current || draggingRef.current)
      scheduleUpdate();
  }, [scheduleUpdate]);

  useEffect(() => {
    if (!tabActive) {
      targetHoverRef.current = false;
      scrollbarHoverRef.current = false;
      draggingRef.current = false;
      return undefined;
    }
    const target =
      scrollRef?.current ??
      (targetSelector
        ? [...ownerDocument.querySelectorAll<HTMLElement>(targetSelector)].find(
            (element) => element.getClientRects().length > 0,
          )
        : undefined);
    targetRef.current = target ?? null;
    draggingRef.current = false;

    const view = target?.ownerDocument?.defaultView ?? ownerDocument.defaultView ?? window;
    viewRef.current = view;

    if (!target) {
      targetHoverRef.current = false;
      scrollbarHoverRef.current = false;
      setState(overlayScrollbarInitialState);
      return undefined;
    }

    targetHoverRef.current = matchesHover(target);
    scrollbarHoverRef.current = matchesHover(scrollbarRef.current);

    function handleTargetEnter(): void {
      targetHoverRef.current = true;
      scheduleTrackUpdate();
    }

    function handleTargetLeave(event: MouseEvent): void {
      targetHoverRef.current = false;
      if (containsEventTarget(scrollbarRef.current, event.relatedTarget)) {
        scrollbarHoverRef.current = true;
      }
      scheduleUpdate();
    }

    // 触摸、键盘和程序定位时，隐藏的滑块无需逐帧读取布局。
    function updateVisibleScrollbar(): void {
      if (targetHoverRef.current || scrollbarHoverRef.current || draggingRef.current)
        scheduleUpdate();
    }
    target.addEventListener('scroll', updateVisibleScrollbar, { passive: true });
    target.addEventListener('mouseenter', handleTargetEnter);
    target.addEventListener('mouseleave', handleTargetLeave);
    view.addEventListener('resize', invalidateTrack);

    const ResizeObserverCtor = view.ResizeObserver ?? ResizeObserver;
    const resizeObserver = new ResizeObserverCtor(invalidateTrack);
    resizeObserver.observe(target);
    if (target.parentElement && target.classList.contains('message-scroll'))
      resizeObserver.observe(target.parentElement);
    const content = target.firstElementChild;
    const windowed =
      content?.matches('.weq-virtual-timeline.is-windowed') ||
      target.matches('[data-weq-windowed-list]');
    if (content && !windowed) resizeObserver.observe(content);

    const MutationObserverCtor = view.MutationObserver ?? MutationObserver;
    const mutationObserver = new MutationObserverCtor(updateVisibleScrollbar);
    if (content && windowed) {
      // 虚拟列表总高由引擎直接写入 content.style.height，不挂 subtree 监听避免每帧虚拟行增删触发回调。
      mutationObserver.observe(content, { attributes: true, attributeFilter: ['style'] });
    } else {
      mutationObserver.observe(target, { childList: true, subtree: true });
    }

    scheduleTrackUpdate();

    return () => {
      dragCleanup.current?.(false);
      targetHoverRef.current = false;
      scrollbarHoverRef.current = false;
      target.removeEventListener('scroll', updateVisibleScrollbar);
      target.removeEventListener('mouseenter', handleTargetEnter);
      target.removeEventListener('mouseleave', handleTargetLeave);
      view.removeEventListener('resize', invalidateTrack);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      if (frameRef.current !== null) {
        view.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [
    tabActive,
    ownerDocument,
    refreshKey,
    invalidateTrack,
    scheduleTrackUpdate,
    scheduleUpdate,
    targetSelector,
    scrollRef,
  ]);

  function handleScrollbarEnter(): void {
    scrollbarHoverRef.current = true;
    scheduleUpdate();
  }

  function handleScrollbarLeave(event: ReactMouseEvent<HTMLDivElement>): void {
    scrollbarHoverRef.current = false;
    if (containsEventTarget(targetRef.current, event.relatedTarget)) {
      targetHoverRef.current = true;
    }
    scheduleUpdate();
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    dragCleanup.current?.(false);
    const target = targetRef.current;
    if (!target) return;
    const scrollTarget = target;
    const maxScrollTop = scrollTarget.scrollHeight - scrollTarget.clientHeight;
    if (maxScrollTop <= 1) return;
    timelineViewport(scrollTarget)?.cancelScroll?.();

    event.preventDefault();
    event.stopPropagation();
    const thumbElement = event.currentTarget;
    const pointerId = event.pointerId;
    const view = scrollTarget.ownerDocument?.defaultView ?? viewRef.current;
    try {
      thumbElement.setPointerCapture(pointerId);
    } catch {
      // 合成事件或无指针捕获实现时退回 window 级监听。
    }
    draggingRef.current = true;
    scrollbarHoverRef.current = true;

    const startY = event.clientY;
    const startScrollTop = scrollTarget.scrollTop;
    const startRatio = clamp(startScrollTop / maxScrollTop, 0, 1);
    const scaleY = parentScaleY(scrollbarRef.current);
    const trackHeight = Math.max(
      0,
      scrollTarget.getBoundingClientRect().height / scaleY - OVERLAY_SCROLLBAR_INSET * 2,
    );
    const maxThumbTravel = Math.max(1, trackHeight - state.thumbHeight);
    let pendingClientY: number | null = null;
    let dragFrame: number | null = null;

    function applyDragScroll(allowFinish = true): void {
      dragFrame = null;
      if (pendingClientY === null) return;
      const clientY = pendingClientY;
      pendingClientY = null;
      const currentMax = scrollTarget.scrollHeight - scrollTarget.clientHeight;
      if (currentMax <= 1) {
        if (allowFinish) finishDrag(false);
        return;
      }
      const delta = (clientY - startY) / scaleY;
      const nextRatio = clamp(startRatio + delta / maxThumbTravel, 0, 1);
      const nextScrollTop = clamp(nextRatio * currentMax, 0, currentMax);
      const previousScrollTop = scrollTarget.scrollTop;
      if (previousScrollTop !== nextScrollTop) {
        scrollTarget.scrollTop = nextScrollTop;
        // 仅在写入后实际 scrollTop 发生变化时同帧同步虚拟列表：
        // 避免 1x DPR 亚像素取整吞掉变化且不派发原生 scroll 事件时把 virtualizer.isScrolling 锁死为 true。
        if (scrollTarget.scrollTop !== previousScrollTop) {
          timelineViewport(scrollTarget)?.syncScrollOffset?.();
          syncWindowedListScroll(scrollTarget);
        }
      }
      updateScrollbar();
    }

    function handlePointerMove(moveEvent: PointerEvent): void {
      if (moveEvent.pointerId !== pointerId) return;
      pendingClientY = moveEvent.clientY;
      // 合并高回报率鼠标在单帧内的多次 pointermove，每帧最多写一次 scrollTop 并同步渲染一次虚拟行。
      if (dragFrame === null) {
        dragFrame = view.requestAnimationFrame(() => applyDragScroll(true));
      }
    }

    function finishDrag(schedule = true): void {
      if (dragFrame !== null) {
        view.cancelAnimationFrame(dragFrame);
        dragFrame = null;
      }
      if (schedule && pendingClientY !== null) {
        applyDragScroll(false);
      } else {
        pendingClientY = null;
      }
      draggingRef.current = false;
      targetHoverRef.current = matchesHover(scrollTarget);
      scrollbarHoverRef.current = matchesHover(scrollbarRef.current);
      try {
        if (thumbElement.hasPointerCapture?.(pointerId)) {
          thumbElement.releasePointerCapture(pointerId);
        }
      } catch {
        // 节点卸载或无指针捕获时忽略释放异常。
      }
      view.removeEventListener('pointermove', handlePointerMove);
      view.removeEventListener('pointerup', handlePointerEnd);
      view.removeEventListener('pointercancel', handlePointerEnd);
      view.removeEventListener('blur', handleWindowBlur);
      dragCleanup.current = null;
      if (schedule) scheduleUpdate();
    }

    function handlePointerEnd(endEvent: PointerEvent): void {
      if (endEvent.pointerId !== pointerId) return;
      finishDrag();
    }

    function handleWindowBlur(): void {
      finishDrag();
    }

    view.addEventListener('pointermove', handlePointerMove);
    dragCleanup.current = finishDrag;
    view.addEventListener('pointerup', handlePointerEnd);
    view.addEventListener('pointercancel', handlePointerEnd);
    view.addEventListener('blur', handleWindowBlur);
    scheduleUpdate();
  }

  if (!tabActive || !state.canScroll) return null;

  return (
    <div
      ref={scrollbarRef}
      data-windowed-scrollbar=""
      className={`weq-custom-scrollbar ${className}${state.visible ? ' is-visible' : ''}${state.dragging ? ' is-dragging' : ''}`}
      style={{ position: 'absolute', top: state.top, left: state.left, height: state.height }}
      onMouseEnter={handleScrollbarEnter}
      onMouseLeave={handleScrollbarLeave}
    >
      <div
        className="weq-custom-scrollbar-thumb"
        onPointerDown={handlePointerDown}
        style={{ height: state.thumbHeight, transform: `translateY(${state.thumbTop}px)` }}
      />
    </div>
  );
}
