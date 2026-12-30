import { useLayoutEffect, useSyncExternalStore, type RefObject } from 'react';
import { getSingleColumnLayoutSnapshot, subscribeResponsiveLayout } from '../lib/responsiveLayout';
import { isVisualViewportPinchZoomed } from '../lib/visibleViewport';
import '../styles/responsive-layout.css';

const MOBILE_PANEL_HANDOFF_EVENT = 'weq-mobile-panel-handoff';
const MOBILE_PANEL_HANDOFF_WINDOW_MS = 600;
const DEFAULT_MOBILE_PANEL_HEIGHT = 348;
const MIN_MOBILE_PANEL_HEIGHT = 280;
const MAX_MOBILE_PANEL_HEIGHT = 380;

function clampPanelHeight(value: number): number {
  return Math.round(Math.max(MIN_MOBILE_PANEL_HEIGHT, Math.min(MAX_MOBILE_PANEL_HEIGHT, value)));
}

/** 软键盘已弹出时切入底部功能面板（表情/语音/+），提前交还整屏高度避免键盘与面板叠加跳变。 */
export function handoffMobileKeyboardToPanel() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(MOBILE_PANEL_HANDOFF_EVENT));
}

export type RemoteKeyboardPhase = 'start' | 'progress' | 'end' | 'settle';

export type RemoteKeyboardState = {
  phase: RemoteKeyboardPhase;
  /** 当前动画进度对应的键盘遮挡高度（CSS px，不含浮空键盘）。 */
  height: number;
  /** 本次动画目标遮挡高度（CSS px）；静止态等于 height。 */
  target: number;
  /** 动画时长（ms）；progress/end/settle 为 0。 */
  durationMs: number;
  /** CSS easing 曲线字符串；空串表示无过渡或逐帧驱动。 */
  easing: string;
  /** 当前 WebView 内仍需由网页自行避让的底部安全区（CSS px）。 */
  safeBottom?: number;
};

declare global {
  interface Window {
    weqRemoteKeyboard?: RemoteKeyboardState;
  }
}

type KeyboardBridgeWindow = Window & {
  webkit?: {
    messageHandlers?: {
      weqKeyboard?: { postMessage: (message: string) => void };
    };
  };
  weqRemoteLinks?: {
    supportsNativeKeyboard?: () => boolean;
    keyboardManaged?: (managed: boolean) => void;
  };
};

/** Remote、Web 和桌面窄窗共用同一套单栏布局。 */
export function useMobileWebLayout() {
  return useSyncExternalStore(
    subscribeResponsiveLayout,
    getSingleColumnLayoutSnapshot,
    () => false,
  );
}

let managedShellCount = 0;

function hasNativeKeyboardBridge(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.weqRemoteKeyboard) return true;
  try {
    return (window as KeyboardBridgeWindow).weqRemoteLinks?.supportsNativeKeyboard?.() === true;
  } catch {
    return false;
  }
}

function setNativeKeyboardManaged(managed: boolean) {
  if (typeof window === 'undefined') return;
  document.documentElement.toggleAttribute('data-weq-keyboard-managed', managed);
  try {
    const bridge = window as KeyboardBridgeWindow;
    if (bridge.webkit?.messageHandlers?.weqKeyboard) {
      bridge.webkit.messageHandlers.weqKeyboard.postMessage(managed ? 'managed' : 'unmanaged');
    } else if (typeof bridge.weqRemoteLinks?.keyboardManaged === 'function') {
      bridge.weqRemoteLinks.keyboardManaged(managed);
    }
  } catch {
    // 原生桥不可用时自动退回 visualViewport 兜底。
  }
}

function readTranslateY(node: HTMLElement): number {
  const value = window.getComputedStyle(node).transform;
  if (!value || value === 'none') return 0;
  const matrix = /^matrix\(([^)]+)\)$/.exec(value);
  if (matrix) {
    const parts = matrix[1]!.split(',');
    const y = Number.parseFloat(parts[5] ?? '');
    return Number.isFinite(y) ? y : 0;
  }
  const matrix3d = /^matrix3d\(([^)]+)\)$/.exec(value);
  if (matrix3d) {
    const parts = matrix3d[1]!.split(',');
    const y = Number.parseFloat(parts[13] ?? '');
    return Number.isFinite(y) ? y : 0;
  }
  return 0;
}

function readSafeBottomFallback(): number {
  const value = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue('--weq-safe-bottom');
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function readSafeTopFallback(): number {
  const value = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue('--weq-safe-top');
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function clampKeyboardHeight(value: number, layoutHeight: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(layoutHeight, value);
}

/**
 * 软键盘可能只缩小 visual viewport；双指缩放时不重排，以保留浏览器放大阅读。
 * 当原生壳提供 `window.weqRemoteKeyboard` 时，改为以原生键盘状态作为唯一数据源，
 * 动画期间只做合成层平移，落定后再原子提交高度与滚动位置。
 */
export function observeMobileWebViewport(element: HTMLElement): () => void {
  const viewport = window.visualViewport;
  const isRootShell = element.classList.contains('app-shell-root');
  const isDialogLayer = element.classList.contains('weq-web-dialog-layer');
  let leavingKeyboard = false;
  let leavingKeyboardUntil = 0;
  let leavingKeyboardTimer: number | null = null;
  let keyboardOpen = false;
  let layoutWidth = window.innerWidth;
  let layoutHeight = window.innerHeight;
  let claimedNative = false;
  let committedHeight = 0;
  let committedShift = 0;
  let committedSafeBottom = 0;
  let activeTargetHeight = 0;
  let activeFromShift = 0;
  let activeToShift = 0;
  let activeProgressScrollDelta = 0;
  let activeProgressScrollBase = 0;
  let activeProgressScroll: HTMLElement | null = null;
  let activeDialogMaxUp = Infinity;
  let pendingCommit: {
    targetHeight: number;
    safeBottom: number;
    scroll: HTMLElement | null;
    targetScrollTop: number;
  } | null = null;
  let activeAnimations: Animation[] = [];
  const transformedNodes = new Map<HTMLElement, string>();
  let fallbackTimer: number | null = null;
  let panelHandoffUntil = 0;
  let lastKeyboardHeight: number | null = null;
  let appliedPanelHeight: number | null = null;
  let lastNativeScrollState = {
    hasStart: false,
    nearBottom: false,
    startTop: 0,
    startClientHeight: 0,
  };

  const css = (property: string, value: string) => {
    if (element.style.getPropertyValue(property) === value) return;
    if (value) element.style.setProperty(property, value);
    else element.style.removeProperty(property);
  };

  const syncPanelHeight = () => {
    if (isDialogLayer) return;
    const next = lastKeyboardHeight ?? DEFAULT_MOBILE_PANEL_HEIGHT;
    if (appliedPanelHeight === next) return;
    appliedPanelHeight = next;
    css('--weq-mobile-panel-height', `${next}px`);
  };

  const rememberKeyboardHeight = (rawHeight: number) => {
    if (!Number.isFinite(rawHeight) || rawHeight <= 120) return;
    const clamped = clampPanelHeight(rawHeight);
    if (lastKeyboardHeight === clamped) return;
    lastKeyboardHeight = clamped;
    syncPanelHeight();
  };

  const clearLeavingKeyboard = () => {
    leavingKeyboard = false;
    leavingKeyboardUntil = 0;
    if (leavingKeyboardTimer !== null) {
      window.clearTimeout(leavingKeyboardTimer);
      leavingKeyboardTimer = null;
    }
  };

  const startLeavingKeyboard = () => {
    leavingKeyboard = true;
    leavingKeyboardUntil = performance.now() + MOBILE_PANEL_HANDOFF_WINDOW_MS;
    if (leavingKeyboardTimer !== null) window.clearTimeout(leavingKeyboardTimer);
    leavingKeyboardTimer = window.setTimeout(() => {
      leavingKeyboardTimer = null;
      if (!leavingKeyboard) return;
      leavingKeyboard = false;
      leavingKeyboardUntil = 0;
      updateVisualViewport();
    }, MOBILE_PANEL_HANDOFF_WINDOW_MS);
  };

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const restoreInlineTransform = (node: HTMLElement, original: string) => {
    if (original) node.style.transform = original;
    else node.style.removeProperty('transform');
  };

  const rememberTransform = (node: HTMLElement): string => {
    let original = transformedNodes.get(node);
    if (original === undefined) {
      original = node.style.transform;
      transformedNodes.set(node, original);
    }
    return original;
  };

  const composeTransform = (original: string, y: number): string => {
    if (Math.abs(y) < 0.05) return original;
    return original ? `translate3d(0, ${y}px, 0) ${original}` : `translate3d(0, ${y}px, 0)`;
  };

  const cancelTransforms = (preserveVisual: boolean): Map<HTMLElement, number> => {
    const snapshots = new Map<HTMLElement, number>();
    if (preserveVisual) {
      for (const node of transformedNodes.keys()) {
        if (node.isConnected) snapshots.set(node, readTranslateY(node));
      }
    }
    for (const animation of activeAnimations) animation.cancel();
    activeAnimations = [];
    if (!preserveVisual) {
      for (const [node, original] of transformedNodes) restoreInlineTransform(node, original);
      transformedNodes.clear();
    }
    return snapshots;
  };

  const applyTransform = (node: HTMLElement, y: number) => {
    const original = rememberTransform(node);
    const composed = composeTransform(original, y);
    if (composed) node.style.transform = composed;
    else node.style.removeProperty('transform');
  };

  const animateTransform = (
    node: HTMLElement,
    fromY: number,
    toY: number,
    durationMs: number,
    easing: string,
  ) => {
    const original = rememberTransform(node);
    if (typeof node.animate !== 'function' || durationMs <= 0) {
      applyTransform(node, toY);
      return;
    }
    restoreInlineTransform(node, original);
    const animation = node.animate(
      [
        { transform: composeTransform(original, fromY) || 'none' },
        { transform: composeTransform(original, toY) || 'none' },
      ],
      {
        duration: durationMs,
        easing: easing || 'cubic-bezier(0.25, 1, 0.5, 1)',
        fill: 'forwards',
      },
    );
    animation.finished?.catch(() => {});
    activeAnimations.push(animation);
  };

  const collectShiftTargets = () => {
    const bottomControls: HTMLElement[] = [];
    let scroll: HTMLElement | null = null;
    let isCenteredDialog = false;
    if (isRootShell) {
      const chatMain = element.querySelector<HTMLElement>('.chat-main');
      const chatOffscreen =
        chatMain?.getAttribute('aria-hidden') === 'true' ||
        chatMain?.hasAttribute('data-mobile-offscreen') ||
        (element.hasAttribute('data-mobile-root-view') &&
          getSingleColumnLayoutSnapshot() &&
          !element.hasAttribute('data-mobile-detail') &&
          !element.hasAttribute('data-mobile-workspace'));
      if (!chatOffscreen) {
        const composer = element.querySelector<HTMLElement>('.chat-pane > .composer');
        if (composer) bottomControls.push(composer);
        const mention = element.querySelector<HTMLElement>('.mention-menu');
        if (mention) bottomControls.push(mention);
        const slashMenu = element.ownerDocument.querySelector<HTMLElement>(
          '.weq-slash-emoji-menu[data-weq-slash-anchor="composer"]',
        );
        if (slashMenu) bottomControls.push(slashMenu);
        const expanded = element.querySelector<HTMLElement>(
          '.mobile-composer-expanded:not([inert]) > .mobile-composer-expanded-sheet',
        );
        if (expanded) bottomControls.push(expanded);
        scroll = element.querySelector<HTMLElement>('.chat-pane > .message-scroll');
        if (scroll && window.getComputedStyle(scroll).visibility === 'hidden') scroll = null;
      }
      const tabs = element.querySelector<HTMLElement>('.weq-mobile-tabs');
      if (tabs && window.getComputedStyle(tabs).visibility !== 'hidden') bottomControls.push(tabs);
    } else if (isDialogLayer && !element.classList.contains('is-anchored-popover')) {
      const card = element.firstElementChild;
      if (card instanceof HTMLElement) {
        bottomControls.push(card);
        isCenteredDialog = true;
      }
    }
    return { bottomControls, scroll, isCenteredDialog };
  };

  const commitHeight = (kbHeight: number, safeBottom: number) => {
    const fullHeight = Math.max(1, window.innerHeight || layoutHeight);
    const clamped = clampKeyboardHeight(kbHeight, fullHeight);
    const visibleHeight = Math.max(1, fullHeight - clamped);
    const remainingSafe = Math.max(0, safeBottom - clamped);
    keyboardOpen = clamped > 120;
    committedHeight = clamped;
    committedShift = Math.max(0, clamped - safeBottom);
    committedSafeBottom = safeBottom;
    element.toggleAttribute('data-weq-compact-viewport', keyboardOpen || visibleHeight <= 600);
    css('--weq-mobile-safe-bottom', remainingSafe < safeBottom ? `${remainingSafe}px` : '');
    css('--weq-mobile-viewport-height', `${visibleHeight}px`);
    css('--weq-mobile-viewport-top', '0px');
  };

  const settlePending = (kbHeight: number, safeBottom: number) => {
    clearFallbackTimer();
    const pending = pendingCommit;
    pendingCommit = null;
    const prevScroll = pending?.scroll ?? activeProgressScroll;
    const targetScrollTop = pending?.targetScrollTop;
    const hadOpenScrollShift =
      prevScroll !== null && targetScrollTop !== undefined && committedHeight < kbHeight;
    cancelTransforms(false);
    element.removeAttribute('data-weq-keyboard-animating');
    commitHeight(kbHeight, safeBottom);
    if (hadOpenScrollShift && prevScroll?.isConnected) {
      // 同一任务内读一次布局再落滚动位置，避免先绘制收缩态造成跳帧。
      void prevScroll.scrollHeight;
      prevScroll.scrollTop = Math.max(0, targetScrollTop);
    }
    activeTargetHeight = clampedHeight(kbHeight);
    activeFromShift = committedShift;
    activeToShift = committedShift;
    activeProgressScroll = null;
    activeProgressScrollDelta = 0;
    activeProgressScrollBase = 0;
    activeDialogMaxUp = Infinity;
    lastNativeScrollState.hasStart = false;
  };

  const clampedHeight = (height: number) =>
    clampKeyboardHeight(height, Math.max(1, window.innerHeight || layoutHeight));

  const prepareScrollForOpen = (scroll: HTMLElement | null, deltaShift: number) => {
    if (!scroll || deltaShift <= 0) return { delta: 0, targetScrollTop: 0 };
    const oldScrollTop = scroll.scrollTop;
    const oldClientHeight = scroll.clientHeight;
    const scrollHeight = scroll.scrollHeight;
    const nearBottom = scrollHeight - oldScrollTop - oldClientHeight <= 48;
    if (!nearBottom) return { delta: 0, targetScrollTop: oldScrollTop };
    const expectedNewClientHeight = Math.max(0, oldClientHeight - deltaShift);
    const newMaxScroll = Math.max(0, scrollHeight - expectedNewClientHeight);
    const delta = Math.min(deltaShift, Math.max(0, newMaxScroll - oldScrollTop));
    return { delta, targetScrollTop: oldScrollTop + delta };
  };

  const applyNativeState = (state: RemoteKeyboardState) => {
    if (isVisualViewportPinchZoomed(window)) return;
    if (isRootShell && !claimedNative) {
      claimedNative = true;
      managedShellCount += 1;
      if (managedShellCount === 1) setNativeKeyboardManaged(true);
    }
    const fullHeight = Math.max(1, window.innerHeight || layoutHeight);
    const safeBottom =
      typeof state.safeBottom === 'number' && Number.isFinite(state.safeBottom)
        ? Math.max(0, state.safeBottom)
        : readSafeBottomFallback();
    const current = clampKeyboardHeight(state.height, fullHeight);
    const target = clampKeyboardHeight(state.target, fullHeight);
    const toShift = Math.max(0, target - safeBottom);
    const currentShift = Math.max(0, current - safeBottom);
    const inPanelHandoff = panelHandoffUntil > performance.now();
    if (!inPanelHandoff) {
      if (target > 120) {
        rememberKeyboardHeight(target);
      } else if (state.phase === 'start' && current > 120 && lastKeyboardHeight === null) {
        rememberKeyboardHeight(current);
      }
    }

    if (state.phase === 'settle' || state.phase === 'end') {
      panelHandoffUntil = 0;
      settlePending(target, safeBottom);
      return;
    }

    if (target > 0) {
      panelHandoffUntil = 0;
    } else if (
      panelHandoffUntil > performance.now() ||
      (committedHeight === 0 && activeTargetHeight === 0 && activeAnimations.length === 0)
    ) {
      // 底部面板已接管整屏高度，忽略原生键盘退场期间的 start/progress 位移，避免把已展开面板托飞。
      return;
    }

    if (state.phase === 'start') {
      const targetUnchanged =
        Math.abs(target - activeTargetHeight) < 0.5 &&
        (activeAnimations.length > 0 || fallbackTimer !== null);
      if (targetUnchanged && state.durationMs > 0) return;

      clearFallbackTimer();
      const snapshots = cancelTransforms(true);
      const { bottomControls, scroll, isCenteredDialog } = collectShiftTargets();
      const scale = isCenteredDialog ? 0.5 : 1;
      const fromCommittedShift = committedShift;
      let deltaShift = toShift - fromCommittedShift;
      let baseComposerOffset = 0;
      let scrollStartDelta = 0;
      let targetScrollTop = scroll?.scrollTop ?? 0;
      let startScrollY = scroll ? (snapshots.get(scroll) ?? 0) : 0;

      if (toShift < fromCommittedShift) {
        // 收起或变矮：同一帧先扩开容器，再把内容拉回上一帧位置，随后动画归零。
        const savedScrollTop = scroll?.scrollTop ?? 0;
        commitHeight(target, safeBottom);
        if (scroll) {
          void scroll.scrollHeight;
          const clampedTop = scroll.scrollTop;
          scrollStartDelta = Math.max(0, savedScrollTop - clampedTop);
          targetScrollTop = clampedTop;
        }
        baseComposerOffset = -(fromCommittedShift - toShift);
        deltaShift = 0;
        startScrollY -= scrollStartDelta;
      } else {
        // 展开或增高：容器先保持原高度，避免整页和虚拟列表在动画首帧重排。
        const prep = prepareScrollForOpen(scroll, deltaShift);
        scrollStartDelta = prep.delta;
        targetScrollTop = prep.targetScrollTop;
        lastNativeScrollState = {
          hasStart: true,
          nearBottom: prep.delta > 0,
          startTop: scroll?.scrollTop ?? 0,
          startClientHeight: scroll?.clientHeight ?? 0,
        };
      }

      activeTargetHeight = target;
      activeFromShift = currentShift;
      activeToShift = toShift;
      activeProgressScroll = scroll;
      activeProgressScrollDelta = scrollStartDelta;
      activeProgressScrollBase = baseComposerOffset;
      activeDialogMaxUp = Infinity;
      if (isCenteredDialog && bottomControls[0] && toShift > fromCommittedShift) {
        const top = bottomControls[0].getBoundingClientRect().top;
        const safeTop = readSafeTopFallback();
        activeDialogMaxUp = Math.max(0, top - (safeTop + 12));
      }
      pendingCommit = {
        targetHeight: target,
        safeBottom,
        scroll,
        targetScrollTop,
      };
      element.setAttribute('data-weq-keyboard-animating', '');

      if (state.durationMs > 0) {
        const endComposerY = isCenteredDialog
          ? Math.max(-activeDialogMaxUp, -deltaShift * scale)
          : -deltaShift * scale;
        const endScrollY = toShift < fromCommittedShift ? 0 : -scrollStartDelta;
        for (const node of bottomControls) {
          const liveY = snapshots.get(node) ?? 0;
          const startY = liveY + baseComposerOffset * scale;
          animateTransform(node, startY, endComposerY, state.durationMs, state.easing);
        }
        if (scroll && (Math.abs(startScrollY) > 0.05 || Math.abs(endScrollY) > 0.05)) {
          animateTransform(scroll, startScrollY, endScrollY, state.durationMs, state.easing);
        }
        fallbackTimer = window.setTimeout(() => {
          settlePending(target, safeBottom);
        }, state.durationMs + 120);
      } else {
        // 逐帧模式（Android WindowInsetsAnimation / iOS 跟手收起键盘）：首帧先对齐。
        const span = toShift - activeFromShift;
        const ratio =
          Math.abs(span) > 0.5
            ? Math.max(0, Math.min(1, (currentShift - activeFromShift) / span))
            : 1;
        const rawY =
          toShift < fromCommittedShift
            ? baseComposerOffset * (1 - ratio)
            : -(currentShift - fromCommittedShift);
        const y = isCenteredDialog ? Math.max(-activeDialogMaxUp, rawY * scale) : rawY * scale;
        for (const node of bottomControls) applyTransform(node, y);
        if (scroll && Math.abs(scrollStartDelta) > 0.05) {
          const scrollY =
            toShift < fromCommittedShift
              ? -scrollStartDelta * (1 - ratio)
              : -scrollStartDelta * ratio;
          applyTransform(scroll, scrollY);
        }
      }
      return;
    }

    // phase === 'progress'
    let progressSnapshots: Map<HTMLElement, number> | null = null;
    if (activeAnimations.length > 0) {
      progressSnapshots = cancelTransforms(true);
      clearFallbackTimer();
    }
    const { bottomControls, scroll, isCenteredDialog } = collectShiftTargets();
    const scale = isCenteredDialog ? 0.5 : 1;
    const activeScroll = activeProgressScroll ?? scroll;
    const closing =
      target < committedHeight || (target === committedHeight && activeProgressScrollBase < 0);
    if (closing && target < committedHeight && !lastNativeScrollState.hasStart) {
      // 未先收到 start（如 iOS 交互拖拽收起）时，先扩开容器避免平移时被裁切。
      const savedScrollTop = activeScroll?.scrollTop ?? 0;
      const fromShift = committedShift;
      commitHeight(target, safeBottom);
      let scrollDelta = 0;
      if (activeScroll) {
        void activeScroll.scrollHeight;
        scrollDelta = Math.max(0, savedScrollTop - activeScroll.scrollTop);
      }
      activeFromShift = fromShift;
      activeToShift = toShift;
      activeProgressScroll = activeScroll;
      activeProgressScrollDelta = scrollDelta;
      activeProgressScrollBase = -(fromShift - toShift);
      lastNativeScrollState = {
        hasStart: true,
        nearBottom: scrollDelta > 0,
        startTop: activeScroll?.scrollTop ?? 0,
        startClientHeight: activeScroll?.clientHeight ?? 0,
      };
    } else if (!closing && committedHeight === 0 && !lastNativeScrollState.hasStart) {
      const prep = prepareScrollForOpen(activeScroll, toShift);
      activeFromShift = 0;
      activeToShift = toShift;
      activeProgressScroll = activeScroll;
      activeProgressScrollDelta = prep.delta;
      activeDialogMaxUp = Infinity;
      if (isCenteredDialog && bottomControls[0]) {
        activeDialogMaxUp = Math.max(
          0,
          bottomControls[0].getBoundingClientRect().top - (readSafeTopFallback() + 12),
        );
      }
      pendingCommit = {
        targetHeight: target,
        safeBottom,
        scroll: activeScroll,
        targetScrollTop: prep.targetScrollTop,
      };
      lastNativeScrollState = {
        hasStart: true,
        nearBottom: prep.delta > 0,
        startTop: activeScroll?.scrollTop ?? 0,
        startClientHeight: activeScroll?.clientHeight ?? 0,
      };
    }
    element.setAttribute('data-weq-keyboard-animating', '');
    const relativeShift = currentShift - committedShift;
    const span = activeToShift - activeFromShift;
    const ratio =
      Math.abs(span) > 0.5 ? Math.max(0, Math.min(1, (currentShift - activeFromShift) / span)) : 1;
    const rawY = -relativeShift * scale;
    const y = isCenteredDialog ? Math.max(-activeDialogMaxUp, rawY) : rawY;
    for (const node of bottomControls) {
      const preserved = progressSnapshots?.get(node);
      applyTransform(node, preserved !== undefined ? preserved : y);
    }
    if (activeScroll && Math.abs(activeProgressScrollDelta) > 0.05) {
      const scrollY = closing
        ? -activeProgressScrollDelta * (1 - ratio)
        : -activeProgressScrollDelta * ratio;
      applyTransform(activeScroll, scrollY);
    }
    if (pendingCommit) {
      pendingCommit.targetHeight = target;
      pendingCommit.safeBottom = safeBottom;
    }
  };

  const clear = () => {
    clearFallbackTimer();
    clearLeavingKeyboard();
    cancelTransforms(false);
    element.removeAttribute('data-weq-keyboard-animating');
    element.removeAttribute('data-weq-compact-viewport');
    element.style.removeProperty('--weq-mobile-viewport-height');
    element.style.removeProperty('--weq-mobile-viewport-top');
    element.style.removeProperty('--weq-mobile-safe-bottom');
    element.style.removeProperty('--weq-mobile-panel-height');
    appliedPanelHeight = null;
    keyboardOpen = false;
  };

  const updateVisualViewport = (ignoreEditing = false) => {
    if (hasNativeKeyboardBridge()) {
      if (performance.now() < panelHandoffUntil) {
        return;
      }
      if (window.weqRemoteKeyboard) applyNativeState(window.weqRemoteKeyboard);
      else {
        applyNativeState({
          phase: 'settle',
          height: 0,
          target: 0,
          durationMs: 0,
          easing: '',
        });
      }
      return;
    }
    if (isVisualViewportPinchZoomed(window)) return;
    const editing =
      !ignoreEditing &&
      document.activeElement?.matches('input, textarea, [contenteditable="true"]');
    const currentHeight = viewport?.height ?? window.innerHeight;
    if (leavingKeyboard && performance.now() >= leavingKeyboardUntil) {
      clearLeavingKeyboard();
    }
    if (layoutWidth !== window.innerWidth) {
      clearLeavingKeyboard();
      layoutWidth = window.innerWidth;
      layoutHeight = window.innerHeight;
    } else if (editing || currentHeight >= layoutHeight - 1) {
      clearLeavingKeyboard();
    }
    const height = leavingKeyboard
      ? Math.max(viewport?.height ?? 0, window.innerHeight, layoutHeight)
      : currentHeight;
    if (height <= 0) return;
    if (!leavingKeyboard && !editing && !keyboardOpen) {
      layoutWidth = window.innerWidth;
      layoutHeight = window.innerHeight;
    } else {
      // Android 可能连布局视口一起缩小，保留聚焦前的高度用于判断软键盘。
      layoutHeight = Math.max(layoutHeight, window.innerHeight);
    }
    keyboardOpen = !leavingKeyboard && !!(editing || keyboardOpen) && layoutHeight - height > 120;
    if (keyboardOpen) rememberKeyboardHeight(layoutHeight - height);
    element.toggleAttribute('data-weq-compact-viewport', keyboardOpen || height <= 600);
    css('--weq-mobile-safe-bottom', keyboardOpen ? '0px' : '');
    css('--weq-mobile-viewport-height', `${height}px`);
    css('--weq-mobile-viewport-top', `${leavingKeyboard ? 0 : (viewport?.offsetTop ?? 0)}px`);
  };

  const handleNativeKeyboard = () => {
    if (window.weqRemoteKeyboard) applyNativeState(window.weqRemoteKeyboard);
  };

  const handleResize = () => {
    if (hasNativeKeyboardBridge()) {
      if (activeAnimations.length === 0 && !pendingCommit) {
        layoutWidth = window.innerWidth;
        layoutHeight = window.innerHeight;
        const current = window.weqRemoteKeyboard;
        const targetHeight =
          performance.now() < panelHandoffUntil ? 0 : (current?.target ?? committedHeight);
        commitHeight(targetHeight, current?.safeBottom ?? committedSafeBottom);
      }
      return;
    }
    updateVisualViewport();
  };

  const navigate = () => {
    if (!isRootShell) return;
    // 原生壳接管时由系统收起键盘动画统一驱动，不提前瞬切高度。
    if (hasNativeKeyboardBridge()) return;
    // 离开编辑页时键盘的 viewport 事件可能晚于页面切换，不把短暂的小视口带回列表。
    if (document.activeElement?.matches('input, textarea, [contenteditable="true"]')) {
      clearLeavingKeyboard();
    } else {
      startLeavingKeyboard();
    }
    updateVisualViewport();
  };

  const handlePanelHandoff = () => {
    if (!isRootShell) return;
    if (hasNativeKeyboardBridge()) {
      const stableKbHeight = Math.max(
        committedHeight,
        activeTargetHeight,
        window.weqRemoteKeyboard?.target ?? 0,
      );
      if (stableKbHeight > 120) rememberKeyboardHeight(stableKbHeight);
      else if (lastKeyboardHeight === null && (window.weqRemoteKeyboard?.height ?? 0) > 120) {
        rememberKeyboardHeight(window.weqRemoteKeyboard!.height);
      }
      if (
        committedHeight <= 0 &&
        activeTargetHeight <= 0 &&
        activeAnimations.length === 0 &&
        !pendingCommit &&
        transformedNodes.size === 0
      ) {
        return;
      }
      clearFallbackTimer();
      pendingCommit = null;
      cancelTransforms(false);
      element.removeAttribute('data-weq-keyboard-animating');
      commitHeight(0, committedSafeBottom || readSafeBottomFallback());
      activeTargetHeight = 0;
      activeFromShift = 0;
      activeToShift = 0;
      activeProgressScroll = null;
      activeProgressScrollDelta = 0;
      activeProgressScrollBase = 0;
      activeDialogMaxUp = Infinity;
      lastNativeScrollState.hasStart = false;
      panelHandoffUntil = performance.now() + MOBILE_PANEL_HANDOFF_WINDOW_MS;
      return;
    }
    startLeavingKeyboard();
    updateVisualViewport(true);
  };

  const handleViewportChange = () => updateVisualViewport();

  syncPanelHeight();
  updateVisualViewport();
  window.addEventListener('weq-remote-keyboard', handleNativeKeyboard);
  window.addEventListener(MOBILE_PANEL_HANDOFF_EVENT, handlePanelHandoff);
  viewport?.addEventListener('resize', handleViewportChange);
  viewport?.addEventListener('scroll', handleViewportChange);
  window.addEventListener('resize', handleResize);
  window.addEventListener('weq-mobile-navigate', navigate);
  element.addEventListener('focusin', handleViewportChange);
  return () => {
    window.removeEventListener('weq-remote-keyboard', handleNativeKeyboard);
    window.removeEventListener(MOBILE_PANEL_HANDOFF_EVENT, handlePanelHandoff);
    viewport?.removeEventListener('resize', handleViewportChange);
    viewport?.removeEventListener('scroll', handleViewportChange);
    window.removeEventListener('resize', handleResize);
    window.removeEventListener('weq-mobile-navigate', navigate);
    element.removeEventListener('focusin', handleViewportChange);
    if (claimedNative) {
      claimedNative = false;
      managedShellCount = Math.max(0, managedShellCount - 1);
      if (managedShellCount === 0) setNativeKeyboardManaged(false);
    }
    clear();
  };
}

export function useMobileWebViewport(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    if (enabled && ref.current) return observeMobileWebViewport(ref.current);
    return undefined;
  }, [enabled, ref]);
}
