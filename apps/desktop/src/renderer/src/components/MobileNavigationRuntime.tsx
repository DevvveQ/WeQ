import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import {
  attachMobileHistory,
  isMobileNavigation,
  mobileBackEntry,
  mobileBackTarget,
  mobileBackWithPending,
} from '../hooks/useMobileNavigation';
import { getSingleColumnLayoutSnapshot, subscribeResponsiveLayout } from '../lib/responsiveLayout';
import {
  MOBILE_EDGE_SWIPE_INSET,
  shouldCompleteMobileSwipe,
  type MobileNavigationChange,
} from '../lib/mobileNavigation';
import { containingSurface, topSurface } from '../lib/surfaceEscape';
import { setMobileNavigationBusy } from '../lib/mobilePageLoading';
import { createMobileRootTransition, mobileRootTab } from '../lib/mobileRootTransition';
import { WORKSPACE_FALLBACK_SURFACE } from '../lib/mobileBackSurface';
import '../styles/mobile-navigation.css';
import { observeRemoteWindowLayout } from '../lib/remoteWindowLayout';
import { isVisualViewportPinchZoomed } from '../lib/visibleViewport';
import '../styles/remote-window-layout.css';

export function MobileNavigationRuntime({ root }: { root: RefObject<HTMLElement | null> }) {
  const runtimeAttached = useRef(false);
  const earlyNavigateEvent = useRef<Event | null>(null);
  useLayoutEffect(() => {
    const releaseLayout = observeRemoteWindowLayout(root.current?.ownerDocument ?? document);
    const captureEarlyNavigate = (event: Event) => {
      if (runtimeAttached.current || !root.current) return;
      earlyNavigateEvent.current = event;
    };
    window.addEventListener('weq-mobile-navigate', captureEarlyNavigate);
    return () => {
      window.removeEventListener('weq-mobile-navigate', captureEarlyNavigate);
      earlyNavigateEvent.current = null;
      releaseLayout();
    };
  }, [root]);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    runtimeAttached.current = true;
    const topMobileSurface = () => topSurface(document, true, WORKSPACE_FALLBACK_SURFACE);
    const nativePager = () => element.querySelector(':scope > [data-mobile-pager]');
    const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let detach: (() => void) | undefined;
    let frame = 0;
    let swipeFrame = 0;
    let pendingSwipeMove = false;
    let pendingNavigate = false;
    let navigationToken = 0;
    let swipeToken = 0;
    let animation: Animation | undefined;
    let animationCleanup: (() => void) | undefined;
    let completing = false;
    let awaitingGuard = false;
    let backCommitted = false;
    const cancelSwipeMove = () => {
      if (swipeFrame) {
        cancelAnimationFrame(swipeFrame);
        swipeFrame = 0;
      }
      pendingSwipeMove = false;
    };
    const cancelAnimation = () => {
      const current = animation;
      const cleanup = animationCleanup;
      animation = undefined;
      animationCleanup = undefined;
      current?.cancel();
      cleanup?.();
    };
    let rootTransition: ReturnType<typeof createMobileRootTransition>;
    let skipRootClick = false;
    const removeRootTransition = () => {
      rootTransition?.destroy();
      rootTransition = undefined;
    };
    const contentTarget = () =>
      element.querySelector<HTMLElement>('.weq-mobile-more:not([inert])') ??
      (element.hasAttribute('data-mobile-workspace')
        ? element.querySelector<HTMLElement>('.app-shell > .chat-main')
        : element.querySelector<HTMLElement>(
            '.app-shell > .sidebar:not([inert]) .sidebar-body, .app-shell > .sidebar:not([inert])',
          ));
    const adjacentTab = (direction: number) => {
      const tabs = [...element.querySelectorAll<HTMLButtonElement>('.weq-mobile-tabs > button')];
      const current = tabs.findIndex((tab) => tab.getAttribute('aria-current') === 'page');
      return current < 0 ? undefined : tabs[current + direction];
    };
    let swipe:
      | {
          x: number;
          y: number;
          distance: number;
          started: number;
          origin: Element;
          target: HTMLElement;
          kind: 'back' | 'tab';
          direction?: number;
          entryId?: string;
          identifier: number;
          layout?: {
            width: number;
            reduced: boolean;
            style: { transform: string; opacity: string; willChange: string };
          };
        }
      | undefined;
    const stopTracking = () => {
      document.removeEventListener('touchmove', move, true);
      document.removeEventListener('touchend', end, true);
    };
    const abandonCandidate = () => {
      stopTracking();
      cancelSwipeMove();
      swipe = undefined;
    };
    const clearSwipe = () => {
      swipeToken += 1;
      stopTracking();
      cancelSwipeMove();
      if (swipe?.kind === 'back' && swipe.layout) {
        Object.assign(swipe.target.style, swipe.layout.style);
      }
      swipe = undefined;
      awaitingGuard = false;
      backCommitted = false;
      delete element.dataset.mobileSwiping;
      delete element.dataset.mobileAnimating;
      if (!rootTransition) setMobileNavigationBusy(false);
    };
    const completeRootTransition = async (
      distance: number,
      accepted: boolean,
      next?: HTMLButtonElement,
    ) => {
      const current = rootTransition;
      if (!current) return;
      completing = true;
      element.dataset.mobileAnimating = 'true';
      await current.finish(distance, accepted);
      if (rootTransition !== current) return;
      if (accepted && next) {
        skipRootClick = true;
        next.click();
        skipRootClick = false;
      }
      // 保留到 React 提交后的绘制帧，不能先露出尚未切换的旧页。
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (rootTransition !== current) return;
          removeRootTransition();
          completing = false;
          clearSwipe();
        });
      });
    };
    const animate = (
      target: HTMLElement,
      frames: Keyframe[],
      duration: number,
      done?: () => void,
      easing = 'cubic-bezier(0.22, 1, 0.36, 1)',
      onAbort?: () => void,
    ) => {
      cancelAnimation();
      setMobileNavigationBusy(true);
      if (!target.animate) {
        setMobileNavigationBusy(false);
        done?.();
        return;
      }
      const managesWillChange =
        !swipe?.layout && frames.some((item) => item.transform !== undefined);
      const previousWillChange = managesWillChange ? target.style.willChange : '';
      if (managesWillChange) target.style.willChange = 'transform';
      const cleanup = () => {
        if (managesWillChange && target.style.willChange === 'transform') {
          target.style.willChange = previousWillChange;
        }
      };
      const current = target.animate(frames, {
        duration: reduced() ? 100 : duration,
        easing,
      });
      animation = current;
      animationCleanup = cleanup;
      current.finished.then(
        () => {
          if (animation !== current) return;
          animation = undefined;
          animationCleanup = undefined;
          cleanup();
          if (!done) setMobileNavigationBusy(false);
          done?.();
        },
        () => {
          if (animation !== current) return;
          animation = undefined;
          animationCleanup = undefined;
          cleanup();
          if (onAbort) onAbort();
          else if (!rootTransition && !swipe?.layout && !completing) setMobileNavigationBusy(false);
        },
      );
    };
    const navigate = (event: Event) => {
      if (rootTransition) return;
      if (completing && backCommitted) return;
      const { direction, source, kind } = (event as CustomEvent<MobileNavigationChange>).detail;
      // 浮层通知不参与页面转场，不打断正在排队或播放中的会话进场动画，但仍须清理活跃手势。
      if (kind === 'overlay') {
        if (swipe && !completing) clearSwipe();
        return;
      }
      cancelAnimation();
      cancelAnimationFrame(frame);
      frame = 0;
      pendingNavigate = false;
      navigationToken += 1;
      completing = false;
      clearSwipe();
      if (direction === 'root' && nativePager()) return;
      // 浮层或已卸载页面的退栈不应让背后的会话重播进入动画；
      // 前进导航可能同时关闭来源浮层（如搜索面板点进会话），等 React 提交后再做 canAnimate 判断。
      const canAnimate = () =>
        !topMobileSurface() && !(source && (!source.isConnected || containingSurface(source)));
      if (direction !== 'forward' && !canAnimate()) return;
      setMobileNavigationBusy(true);
      pendingNavigate = true;
      const token = navigationToken;
      // 两级微任务确保异步 setState（如 pushMobileBack 先于 setState 排队）完成 React 提交，
      // 仍在浏览器首帧绘制前启动合成层动画，既不抢跑也不迟到一帧闪暗。
      queueMicrotask(() => {
        if (token !== navigationToken) return;
        queueMicrotask(() => {
          if (token !== navigationToken) return;
          pendingNavigate = false;
          if (rootTransition || swipe || completing || !canAnimate()) {
            if (!rootTransition && !swipe?.layout && !completing && !animation) {
              setMobileNavigationBusy(false);
            }
            return;
          }
          const target =
            direction === 'root' ? contentTarget() : (mobileBackTarget() ?? contentTarget());
          if (!target) {
            if (!animation) {
              setMobileNavigationBusy(false);
            }
            return;
          }
          if (reduced()) {
            animate(target, [{ opacity: 0.92 }, { opacity: 1 }], 100);
            return;
          }
          if (direction === 'forward') {
            animate(
              target,
              [{ transform: 'translate3d(100%, 0, 0)' }, { transform: 'translate3d(0, 0, 0)' }],
              220,
            );
            return;
          }
          if (direction === 'back') {
            animate(target, [{ opacity: 0.94 }, { opacity: 1 }], 120);
            return;
          }
          animate(target, [{ opacity: 0.96 }, { opacity: 1 }], 100);
        });
      });
    };
    const clickTab = (event: MouseEvent) => {
      if (
        !getSingleColumnLayoutSnapshot() ||
        skipRootClick ||
        nativePager() ||
        element.hasAttribute('data-mobile-detail')
      )
        return;
      const button =
        event.target instanceof Element
          ? event.target.closest<HTMLButtonElement>('.weq-mobile-tabs > button')
          : null;
      const from = mobileRootTab(element.dataset.mobileRootView);
      const to = mobileRootTab(button?.dataset.mobileTab);
      if (!from || !to || from === to || topMobileSurface()) return;
      removeRootTransition();
      completing = false;
      clearSwipe();
      cancelAnimation();
      rootTransition = createMobileRootTransition(element, from, to, reduced());
      if (!rootTransition) return;
      setMobileNavigationBusy(true);
      void completeRootTransition(0, true);
    };
    const start = (event: TouchEvent) => {
      if (swipe) {
        if (event.touches.length !== 1) finish(true);
        return;
      }
      if (
        !getSingleColumnLayoutSnapshot() ||
        element.hasAttribute('data-mobile-navigation-zoomed') ||
        event.touches.length !== 1 ||
        completing
      )
        return;
      const touch = event.touches[0]!;
      const origin = event.target instanceof Element ? event.target : null;
      if (!origin) return;
      const edge = touch.clientX <= MOBILE_EDGE_SWIPE_INSET;
      if (!edge && element.hasAttribute('data-mobile-detail')) return;
      if (
        document.getSelection()?.isCollapsed === false ||
        origin.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], video[controls], audio[controls], [data-no-swipe-back], .weq-mobile-header, .weq-mobile-tabs',
        )
      )
        return;
      const navigation = element.querySelector('.weq-mobile-navigation');
      const rootPage =
        !element.hasAttribute('data-mobile-detail') &&
        mobileRootTab(element.dataset.mobileRootView) &&
        navigation &&
        navigation.getAttribute('aria-hidden') !== 'true';
      if (!edge && (!rootPage || !element.contains(origin))) return;
      const entry = mobileBackEntry();
      const backTarget = entry?.target?.();
      const surface = edge ? topMobileSurface() : undefined;
      // Portal 和主页面共用手势入口，但只能操作当前最上层，不能穿过不可关闭的弹窗。
      if (surface) {
        if (!backTarget || !surface.contains(backTarget) || !surface.contains(origin)) return;
      } else if (!element.contains(origin)) return;
      const kind =
        backTarget && edge
          ? 'back'
          : !surface &&
              rootPage &&
              !nativePager() &&
              !backTarget?.hasAttribute('data-mobile-workspace-detail')
            ? 'tab'
            : null;
      const target = kind === 'back' ? backTarget : contentTarget();
      if (!kind || !target) return;
      swipe = {
        x: touch.clientX,
        y: touch.clientY,
        distance: 0,
        started: performance.now(),
        origin,
        target,
        kind,
        entryId: entry?.id,
        identifier: touch.identifier,
      };
      // 只观察能触发导航的触摸，纵向滚动无需等待脚本判定方向。
      document.addEventListener('touchmove', move, { passive: true, capture: true });
      document.addEventListener('touchend', end, { passive: false, capture: true });
    };
    const move = (event: TouchEvent) => {
      if (!swipe || completing) return;
      if (event.touches.length !== 1 || event.touches[0]?.identifier !== swipe.identifier) {
        finish(true);
        return;
      }
      const touch = event.touches[0]!;
      const dx = touch.clientX - swipe.x,
        dy = Math.abs(touch.clientY - swipe.y);
      if (!swipe.layout) {
        if ((dy > 8 && dy >= Math.abs(dx)) || (swipe.kind === 'back' && dx < -8)) {
          abandonCandidate();
          return;
        }
        if (Math.abs(dx) < 8 || Math.abs(dx) <= dy) return;
        // 只有确认为横向拖动时才读取祖先布局。普通上下滚动直接走原生滚动。
        // 返回手势只检查被拖动层内部是否有横向滚动，不能被背后保活的 [data-mobile-pager] 误拦。
        const stopAt = swipe.kind === 'back' ? swipe.target.parentElement : element;
        for (
          let node: Element | null = swipe.origin;
          node && node !== element && node !== stopAt;
          node = node.parentElement
        ) {
          if (swipe.kind === 'back' && node.hasAttribute('data-mobile-pager')) continue;
          const style = getComputedStyle(node);
          if (
            style.touchAction === 'none' ||
            /\bpan-x\b/.test(style.touchAction) ||
            (/auto|scroll/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1)
          ) {
            abandonCandidate();
            return;
          }
        }
        const prefersReducedMotion = reduced();
        if (swipe.kind === 'tab') {
          // 非边缘触摸先判定方向，纵向滚动和轻点无需扫描整页浮层。
          if (topMobileSurface()) {
            abandonCandidate();
            return;
          }
          const direction = dx < 0 ? 1 : -1;
          const from = mobileRootTab(element.dataset.mobileRootView);
          const to = mobileRootTab(adjacentTab(direction)?.dataset.mobileTab);
          if (!from || !to) {
            abandonCandidate();
            return;
          }
          rootTransition = createMobileRootTransition(element, from, to, prefersReducedMotion);
          if (!rootTransition) {
            abandonCandidate();
            return;
          }
          swipe.direction = direction;
        }
        cancelAnimationFrame(frame);
        pendingNavigate = false;
        navigationToken += 1;
        cancelAnimation();
        const { target } = swipe;
        swipe.layout = {
          width: rootTransition?.width ?? element.clientWidth,
          reduced: prefersReducedMotion,
          style: {
            transform: target.style.transform,
            opacity: target.style.opacity,
            willChange: target.style.willChange,
          },
        };
        if (swipe.kind === 'back') {
          target.style.willChange = prefersReducedMotion ? 'opacity' : 'transform';
        }
        setMobileNavigationBusy(true);
        element.dataset.mobileSwiping = 'true';
      }
      const applySwipeMove = () => {
        if (!swipe?.layout) return;
        const { width: layoutWidth, reduced: reduceMotion } = swipe.layout;
        if (swipe.kind === 'tab') {
          rootTransition?.move(swipe.distance);
          return;
        }
        if (reduceMotion)
          swipe.target.style.opacity = String(
            1 - (Math.abs(swipe.distance) / Math.max(layoutWidth, 1)) * 0.4,
          );
        else swipe.target.style.transform = `translateX(${swipe.distance}px)`;
      };
      const { width } = swipe.layout;
      swipe.distance = Math.max(swipe.kind === 'back' ? 0 : -width, Math.min(dx, width));
      if (swipe.kind === 'tab') {
        swipe.distance =
          swipe.direction === 1 ? Math.min(0, swipe.distance) : Math.max(0, swipe.distance);
      }
      // 帧首/无在途 rAF 时即时写入首样本以保证零首帧延迟，同帧后续高频采样合并到下一帧统一写一次。
      if (!swipeFrame) {
        applySwipeMove();
        swipeFrame = requestAnimationFrame(() => {
          swipeFrame = 0;
          if (!pendingSwipeMove) return;
          pendingSwipeMove = false;
          applySwipeMove();
        });
      } else {
        pendingSwipeMove = true;
      }
    };
    const finish = (cancelled: boolean) => {
      if (!swipe || completing) return;
      const current = swipe;
      if (!current.layout) {
        abandonCandidate();
        return;
      }
      stopTracking();
      cancelSwipeMove();
      const { width, reduced: reduceMotion } = current.layout;
      const commit =
        !cancelled &&
        shouldCompleteMobileSwipe(
          Math.abs(current.distance),
          performance.now() - current.started,
          width,
        );
      const sign = current.distance < 0 ? -1 : 1;
      const next = current.kind === 'tab' ? adjacentTab(-sign) : undefined;
      const accepted = commit && (current.kind === 'back' || Boolean(next));
      if (current.kind === 'tab') {
        void completeRootTransition(current.distance, accepted, next);
        return;
      }
      const runBackSlide = (shouldCommit: boolean, guardApproved = false) => {
        const endDistance = shouldCommit ? sign * width : 0;
        const frames = reduceMotion
          ? [{ opacity: current.target.style.opacity || 1 }, { opacity: shouldCommit ? 0.6 : 1 }]
          : [
              { transform: `translateX(${current.distance}px)` },
              { transform: `translateX(${endDistance}px)` },
            ];
        awaitingGuard = false;
        completing = true;
        element.dataset.mobileAnimating = 'true';
        if (reduceMotion) current.target.style.opacity = shouldCommit ? '0.6' : '1';
        else current.target.style.transform = `translateX(${endDistance}px)`;
        const token = swipeToken;
        animate(
          current.target,
          frames,
          200,
          () => {
            if (token !== swipeToken) return;
            backCommitted = shouldCommit;
            let pending: Promise<void> | undefined;
            try {
              if (shouldCommit) {
                // 同步刷出退出后的 DOM 状态，再还原拖动节点，无需等待多余的 2-rAF 且不闪回。
                flushSync(() => {
                  pending = mobileBackWithPending(
                    current.entryId,
                    guardApproved ? { swipeApproved: true } : undefined,
                  ).pending;
                });
              }
            } catch (error) {
              completing = false;
              clearSwipe();
              throw error;
            }
            if (pending) {
              // 异步保存收尾期间保持滑出完成态，避免提前重置 transform 造成瞬移弹回。
              const finishPending = () => {
                if (token !== swipeToken) return;
                completing = false;
                clearSwipe();
              };
              void pending.then(finishPending, finishPending);
            } else {
              completing = false;
              clearSwipe();
            }
          },
          undefined,
          () => {
            if (token !== swipeToken) return;
            completing = false;
            clearSwipe();
          },
        );
      };

      const entry = accepted ? mobileBackEntry() : undefined;
      if (accepted && entry && entry.id === current.entryId && entry.beforeSwipeBack) {
        completing = true;
        awaitingGuard = true;
        const token = swipeToken;
        let decision: boolean | Promise<boolean>;
        try {
          decision = entry.beforeSwipeBack();
        } catch {
          decision = false;
        }
        if (typeof decision === 'boolean') {
          runBackSlide(decision, decision);
        } else {
          void decision.then(
            (allow) => {
              if (token !== swipeToken) return;
              const approved = Boolean(allow);
              runBackSlide(approved, approved);
            },
            () => {
              if (token !== swipeToken) return;
              runBackSlide(false, false);
            },
          );
        }
        return;
      }
      runBackSlide(accepted);
    };
    function end(event: TouchEvent) {
      if (!swipe || completing) return;
      const { identifier, layout } = swipe;
      const ended = Array.from(event.changedTouches).some(
        (touch) => touch.identifier === identifier,
      );
      // 已跟手的导航手势不应同时触发起手位置的按钮点击。
      if (ended && layout && event.cancelable) event.preventDefault();
      finish(event.touches.length > 0 || !ended);
    }
    let lastWindowWidth = window.innerWidth;
    const cancel = () => finish(true);
    const resetRuntime = (forceAbortTransition = true) => {
      const mobileNow = isMobileNavigation();
      const widthChanged = window.innerWidth !== lastWindowWidth;
      lastWindowWidth = window.innerWidth;
      // 仅软键盘收起/地址栏伸缩引起的高度变化不中断正在播放的非手势页面滑入转场或等待确认的返回守卫。
      const keepPageTransition =
        !forceAbortTransition &&
        mobileNow &&
        !widthChanged &&
        (awaitingGuard || (!completing && !rootTransition && !swipe && !swipeFrame));
      if (
        !keepPageTransition &&
        (completing ||
          pendingNavigate ||
          frame ||
          swipeFrame ||
          rootTransition ||
          swipe ||
          animation)
      ) {
        completing = false;
        awaitingGuard = false;
        pendingNavigate = false;
        navigationToken += 1;
        cancelAnimationFrame(frame);
        frame = 0;
        cancelSwipeMove();
        removeRootTransition();
        cancelAnimation();
        clearSwipe();
      }
      if (mobileNow && !detach) detach = attachMobileHistory();
      else if (!mobileNow && detach) {
        detach();
        detach = undefined;
      }
    };
    const viewport = window.visualViewport;
    const syncZoom = () => {
      const zoomed = isVisualViewportPinchZoomed(window);
      if (element.hasAttribute('data-mobile-navigation-zoomed') === zoomed) return;
      element.toggleAttribute('data-mobile-navigation-zoomed', zoomed);
      document.documentElement.toggleAttribute('data-mobile-navigation-zoomed', zoomed);
      if (zoomed) finish(true);
    };
    const resize = () => {
      syncZoom();
      resetRuntime(false);
    };
    const interruptAll = () => resetRuntime(true);
    const visibility = () => {
      if (document.hidden) interruptAll();
    };
    interruptAll();
    syncZoom();
    viewport?.addEventListener('resize', syncZoom);
    document.addEventListener('visibilitychange', visibility);
    const unsubscribeLayout = subscribeResponsiveLayout(interruptAll);
    window.addEventListener('resize', resize);
    window.addEventListener('blur', interruptAll);
    window.addEventListener('weq-mobile-navigate', navigate);
    if (earlyNavigateEvent.current) {
      const queued = earlyNavigateEvent.current;
      earlyNavigateEvent.current = null;
      navigate(queued);
    }
    element.addEventListener('click', clickTab, true);
    document.addEventListener('touchstart', start, { passive: true, capture: true });
    document.addEventListener('touchcancel', cancel, { passive: true, capture: true });
    return () => {
      runtimeAttached.current = false;
      detach?.();
      pendingNavigate = false;
      navigationToken += 1;
      removeRootTransition();
      cancelAnimation();
      cancelAnimationFrame(frame);
      cancelSwipeMove();
      clearSwipe();
      viewport?.removeEventListener('resize', syncZoom);
      element.removeAttribute('data-mobile-navigation-zoomed');
      document.documentElement.removeAttribute('data-mobile-navigation-zoomed');
      unsubscribeLayout();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('resize', resize);
      window.removeEventListener('blur', interruptAll);
      window.removeEventListener('weq-mobile-navigate', navigate);
      element.removeEventListener('click', clickTab, true);
      document.removeEventListener('touchstart', start, true);
      document.removeEventListener('touchcancel', cancel, true);
    };
  }, [root]);
  return null;
}
