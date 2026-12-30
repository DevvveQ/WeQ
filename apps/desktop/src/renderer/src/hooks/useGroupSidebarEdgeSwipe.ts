import { useEffect, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { MOBILE_EDGE_SWIPE_INSET, shouldCompleteMobileSwipe } from '../lib/mobileNavigation';
import { setMobileNavigationBusy } from '../lib/mobilePageLoading';
import { WORKSPACE_FALLBACK_SURFACE } from '../lib/mobileBackSurface';
import { topSurface } from '../lib/surfaceEscape';

const IGNORE_ORIGIN_SELECTOR =
  '.chat-header, .composer, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], video[controls], audio[controls], [data-no-swipe-back]';

/**
 * 竖屏群聊从屏幕右边缘向左拉出群聊侧栏（跟手滑入，松手按速度/距离提交或回弹）。
 * 仅处理右缘热区内的单指横滑，与消息正文区域内的左滑引用互不干扰。
 */
export function useGroupSidebarEdgeSwipe({
  paneRef,
  enabled,
  onDragStateChange,
  onCommitOpen,
}: {
  paneRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  onDragStateChange: (dragging: boolean) => void;
  onCommitOpen: () => void;
}) {
  const callbacksRef = useRef({ onDragStateChange, onCommitOpen });
  callbacksRef.current = { onDragStateChange, onCommitOpen };

  useEffect(() => {
    const pane = paneRef.current;
    if (!enabled || !pane) return;
    const hostPane: HTMLElement = pane;

    const doc = hostPane.ownerDocument;
    const win = doc.defaultView ?? window;
    const reduced = () => win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    let swipe:
      | {
          x: number;
          y: number;
          width: number;
          distance: number;
          started: number;
          identifier: number;
          origin: Element;
          engaged: boolean;
          reduced: boolean;
          panel?: HTMLElement;
        }
      | undefined;
    let moveFrame = 0;
    let pendingMove = false;
    let completing = false;
    let animation: Animation | undefined;
    let token = 0;

    const cancelFrame = () => {
      if (moveFrame) {
        win.cancelAnimationFrame(moveFrame);
        moveFrame = 0;
      }
      pendingMove = false;
    };

    const resetPanelStyle = (panel?: HTMLElement) => {
      if (!panel) return;
      panel.style.transition = '';
      panel.style.willChange = '';
      panel.style.translate = '';
      panel.style.opacity = '';
    };

    const stopTracking = () => {
      doc.removeEventListener('touchmove', handleMove, true);
      doc.removeEventListener('touchend', handleEnd, true);
      doc.removeEventListener('touchcancel', handleCancel, true);
    };

    const clearAll = (releaseDragState = true) => {
      token += 1;
      stopTracking();
      cancelFrame();
      const activeAnimation = animation;
      animation = undefined;
      activeAnimation?.cancel();
      const hadEngaged = Boolean(swipe?.engaged || completing);
      resetPanelStyle(swipe?.panel);
      swipe = undefined;
      completing = false;
      if (hadEngaged) {
        setMobileNavigationBusy(false);
        if (releaseDragState) callbacksRef.current.onDragStateChange(false);
      }
    };

    const applyPosition = () => {
      if (!swipe?.engaged || !swipe.panel) return;
      const pulled = swipe.distance;
      if (swipe.reduced) {
        swipe.panel.style.translate = '0 0';
        swipe.panel.style.opacity = String(0.35 + (pulled / Math.max(swipe.width, 1)) * 0.65);
      } else {
        swipe.panel.style.translate = `${Math.max(0, swipe.width - pulled)}px 0`;
      }
    };

    const hasHorizontalScroller = (origin: Element) => {
      for (
        let node: Element | null = origin;
        node && node !== hostPane;
        node = node.parentElement
      ) {
        const style = win.getComputedStyle(node);
        if (
          style.touchAction === 'none' ||
          /\bpan-x\b/.test(style.touchAction) ||
          (/auto|scroll/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1)
        ) {
          return true;
        }
      }
      return false;
    };

    const finish = (cancelled: boolean) => {
      if (!swipe || completing) return;
      const current = swipe;
      stopTracking();
      cancelFrame();
      if (!current.engaged || !current.panel) {
        swipe = undefined;
        return;
      }

      const panel = current.panel;
      const commit =
        !cancelled &&
        shouldCompleteMobileSwipe(
          current.distance,
          performance.now() - current.started,
          current.width,
        );
      const remain = Math.max(0, current.width - current.distance);
      const startFrame: Keyframe = current.reduced
        ? { opacity: panel.style.opacity || '0.35' }
        : { translate: `${remain}px 0` };
      const endFrame: Keyframe = current.reduced
        ? { opacity: commit ? '1' : '0' }
        : { translate: commit ? '0px 0' : `${current.width}px 0` };

      const completeState = () => {
        swipe = undefined;
        completing = false;
        setMobileNavigationBusy(false);
        flushSync(() => {
          if (commit) callbacksRef.current.onCommitOpen();
          callbacksRef.current.onDragStateChange(false);
        });
        resetPanelStyle(panel);
      };

      if (!panel.animate) {
        completeState();
        return;
      }

      completing = true;
      if (current.reduced) panel.style.opacity = commit ? '1' : '0';
      else panel.style.translate = commit ? '0px 0' : `${current.width}px 0`;
      const activeToken = token;
      const anim = panel.animate([startFrame, endFrame], {
        duration: current.reduced ? 100 : 180,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
      animation = anim;
      anim.finished.then(
        () => {
          if (activeToken !== token || animation !== anim) return;
          animation = undefined;
          completeState();
        },
        () => {
          if (activeToken !== token || animation !== anim) return;
          animation = undefined;
          clearAll(true);
        },
      );
    };

    function handleMove(event: TouchEvent) {
      if (!swipe || completing) return;
      if (event.touches.length !== 1 || event.touches[0]?.identifier !== swipe.identifier) {
        finish(true);
        return;
      }
      const touch = event.touches[0]!;
      const dx = touch.clientX - swipe.x;
      const dy = Math.abs(touch.clientY - swipe.y);

      if (!swipe.engaged) {
        if ((dy > 8 && dy >= Math.abs(dx)) || dx > 8) {
          stopTracking();
          swipe = undefined;
          return;
        }
        if (dx > -8 || Math.abs(dx) <= dy) return;
        if (hasHorizontalScroller(swipe.origin)) {
          stopTracking();
          swipe = undefined;
          return;
        }
        swipe.engaged = true;
        flushSync(() => callbacksRef.current.onDragStateChange(true));
        const panel = hostPane.querySelector<HTMLElement>('.group-info-panel');
        if (!panel) {
          callbacksRef.current.onDragStateChange(false);
          stopTracking();
          swipe = undefined;
          return;
        }
        swipe.panel = panel;
        panel.style.transition = 'none';
        panel.style.willChange = swipe.reduced ? 'opacity' : 'translate';
        setMobileNavigationBusy(true);
      }

      if (event.cancelable) event.preventDefault();
      swipe.distance = Math.max(0, Math.min(swipe.width, -dx));
      if (!moveFrame) {
        applyPosition();
        moveFrame = win.requestAnimationFrame(() => {
          moveFrame = 0;
          if (!pendingMove) return;
          pendingMove = false;
          applyPosition();
        });
      } else {
        pendingMove = true;
      }
    }

    function handleEnd(event: TouchEvent) {
      if (!swipe || completing) return;
      const ended = Array.from(event.changedTouches).some(
        (touch) => touch.identifier === swipe?.identifier,
      );
      if (ended && swipe.engaged && event.cancelable) event.preventDefault();
      finish(event.touches.length > 0 || !ended);
    }

    function handleCancel() {
      finish(true);
    }

    function handleStart(event: TouchEvent) {
      if (swipe) {
        if (event.touches.length !== 1) finish(true);
        return;
      }
      if (completing || event.touches.length !== 1) return;
      if (hostPane.closest('.weq-web-shell[data-mobile-navigation-zoomed]')) return;
      if (doc.getSelection()?.isCollapsed === false) return;
      if (topSurface(doc, true, WORKSPACE_FALLBACK_SURFACE)) return;

      const touch = event.touches[0]!;
      const origin = event.target instanceof Element ? event.target : null;
      if (!origin || !hostPane.contains(origin)) return;
      if (origin.closest(IGNORE_ORIGIN_SELECTOR)) return;

      const rect = hostPane.getBoundingClientRect();
      if (rect.width <= 0 || rect.right - touch.clientX > MOBILE_EDGE_SWIPE_INSET) return;

      swipe = {
        x: touch.clientX,
        y: touch.clientY,
        width: rect.width,
        distance: 0,
        started: performance.now(),
        identifier: touch.identifier,
        origin,
        engaged: false,
        reduced: reduced(),
      };
      doc.addEventListener('touchmove', handleMove, { passive: false, capture: true });
      doc.addEventListener('touchend', handleEnd, { passive: false, capture: true });
      doc.addEventListener('touchcancel', handleCancel, { passive: true, capture: true });
    }

    const handleAbort = () => clearAll(true);
    const handleVisibility = () => {
      if (doc.hidden) clearAll(true);
    };
    hostPane.addEventListener('touchstart', handleStart, { passive: true });
    win.addEventListener('resize', handleAbort);
    win.addEventListener('blur', handleAbort);
    doc.addEventListener('visibilitychange', handleVisibility);

    return () => {
      hostPane.removeEventListener('touchstart', handleStart);
      win.removeEventListener('resize', handleAbort);
      win.removeEventListener('blur', handleAbort);
      doc.removeEventListener('visibilitychange', handleVisibility);
      clearAll(true);
    };
  }, [paneRef, enabled]);
}
