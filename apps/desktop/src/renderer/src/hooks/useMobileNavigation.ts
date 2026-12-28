import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import {
  MobileBackStack,
  type MobileBackEntry,
  type MobileNavigationChange,
} from '../lib/mobileNavigation';
import { compareMobileBackEntries } from '../lib/mobileBackSurface';
import {
  getMobileNavigationSnapshot,
  isMobileClient,
  isSingleColumnLayout,
  subscribeResponsiveLayout,
} from '../lib/responsiveLayout';
import { useRenderDocument } from '../lib/renderDocument';
import { useTabActive } from '../components/RetainedTabs.shared';

const IGNORING_POP_FALLBACK_MS = 400;
const RETAINED_BACK_COOLDOWN_MS = 120;
const stack = new MobileBackStack(compareMobileBackEntries);
let sequence = 0;
let syncQueued = false;
let guardInstalled = false;
let ignoringPopCount = 0;
let ignoringPopTimer: number | null = null;
let attached = false;
const marker = `weq-mobile-${Date.now()}`;
const pendingConsumedRetained = new Map<string, number>();

function clearIgnoringPopTimer() {
  if (ignoringPopTimer !== null) {
    window.clearTimeout(ignoringPopTimer);
    ignoringPopTimer = null;
  }
}

function scheduleIgnoringPopReset() {
  clearIgnoringPopTimer();
  ignoringPopTimer = window.setTimeout(() => {
    ignoringPopTimer = null;
    if (ignoringPopCount <= 0) return;
    ignoringPopCount = 0;
    syncHistory();
  }, IGNORING_POP_FALLBACK_MS);
}

function clearIgnoringPop() {
  ignoringPopCount = 0;
  clearIgnoringPopTimer();
}

function releasePendingConsumedRetained(id: string) {
  const timer = pendingConsumedRetained.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    pendingConsumedRetained.delete(id);
  }
}

function clearPendingConsumedRetained() {
  for (const timer of pendingConsumedRetained.values()) {
    window.clearTimeout(timer);
  }
  pendingConsumedRetained.clear();
}

function markRetainedConsumed(id: string) {
  releasePendingConsumedRetained(id);
  const timer = window.setTimeout(() => {
    pendingConsumedRetained.delete(id);
  }, RETAINED_BACK_COOLDOWN_MS);
  pendingConsumedRetained.set(id, timer);
}

export function isMobileNavigation() {
  return typeof window !== 'undefined' && (isSingleColumnLayout() || isMobileClient());
}

function signal(
  direction: MobileNavigationChange['direction'],
  source?: HTMLElement | null,
  kind?: MobileNavigationChange['kind'],
) {
  window.dispatchEvent(
    new CustomEvent<MobileNavigationChange>('weq-mobile-navigate', {
      detail: { direction, source, kind },
    }),
  );
}

// 浏览器只保留一个返回哨兵；主标签切换不会不断增加浏览历史。
function syncHistory() {
  if (syncQueued || !attached) return;
  syncQueued = true;
  queueMicrotask(() => {
    syncQueued = false;
    if (!attached || ignoringPopCount > 0) return;
    if (stack.size && !guardInstalled) {
      window.history.pushState({ ...window.history.state, weqMobileGuard: marker }, '');
      guardInstalled = true;
    } else if (!stack.size && guardInstalled) {
      ignoringPopCount += 1;
      scheduleIgnoringPopReset();
      guardInstalled = false;
      window.history.back();
    }
  });
}

function consumeBack(expectedId?: string) {
  const top = stack.top;
  if (!top) return false;
  if (expectedId !== undefined && top.id !== expectedId) return false;
  if (top.retained && pendingConsumedRetained.has(top.id)) return false;
  blurMobileEditor();
  const source = top.target?.();
  if (top.retained) markRetainedConsumed(top.id);
  let consumed = false;
  try {
    consumed = stack.back();
  } catch (error) {
    if (top.retained) releasePendingConsumedRetained(top.id);
    throw error;
  }
  if (consumed) signal('back', source, top.kind);
  syncHistory();
  return consumed;
}

export function mobileBack(expectedId?: string) {
  if (!isMobileNavigation()) return false;
  if (!stack.size) return false;
  // 立即同步提交返回状态，不再等待浏览器异步 popstate；历史哨兵在后台对齐。
  return consumeBack(expectedId);
}

export function mobileBackTarget() {
  return stack.top?.target?.() ?? null;
}

export function mobileBackEntry() {
  return stack.top;
}

export function hasMobilePageBackEntry() {
  return stack.hasPageEntry;
}

export function registerMobileBack(entry: MobileBackEntry) {
  if (!isMobileNavigation()) return () => {};
  // React 卸载时 ref 已可能清空，保留原节点以识别本次退出来自哪个页面或浮层。
  const source = entry.target?.();
  releasePendingConsumedRetained(entry.id);
  const remove = stack.register(entry);
  signal('forward', source, entry.kind);
  syncHistory();
  return () => {
    const top = stack.top?.id === entry.id;
    const departing = entry.target?.() ?? source;
    releasePendingConsumedRetained(entry.id);
    remove();
    if (top) signal('back', departing, entry.kind);
    syncHistory();
  };
}

export function pushMobileBack(back: () => void, target?: () => HTMLElement | null, priority = 10) {
  return registerMobileBack({ id: `shell-${++sequence}`, priority, back, target });
}

export function resetMobileRoot() {
  if (!isMobileNavigation()) return;
  blurMobileEditor();
  clearPendingConsumedRetained();
  stack.clear();
  signal('root');
  syncHistory();
}

function blurMobileEditor() {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.matches('input, textarea, [contenteditable="true"]'))
    active.blur();
}

export function useMobileBack(
  active: boolean,
  back: () => void,
  priority = 20,
  target?: () => HTMLElement | null,
  kind: 'page' | 'overlay' = 'page',
) {
  const renderDocument = useRenderDocument();
  const tabActive = useTabActive();
  const mobile = useSyncExternalStore(
    subscribeResponsiveLayout,
    getMobileNavigationSnapshot,
    () => false,
  );
  const id = useRef(`layer-${++sequence}`);
  const latest = useRef({ back, target });
  latest.current = { back, target };
  useLayoutEffect(() => {
    // 系统工具窗有自己的目录导航，不向主窗口的浏览历史注册返回动作。
    if (!active || !tabActive || !mobile || renderDocument !== document) return;
    return registerMobileBack({
      id: id.current,
      priority,
      retained: true,
      kind,
      back: () => latest.current.back(),
      target: () => latest.current.target?.() ?? null,
    });
  }, [active, tabActive, priority, renderDocument, mobile, kind]);
}

export function attachMobileHistory() {
  attached = true;
  const scrollRestoration = window.history.scrollRestoration;
  window.history.scrollRestoration = 'manual';
  const onPop = (event: PopStateEvent) => {
    if (event.state?.weqMobileGuard === marker) {
      if (ignoringPopCount > 0) clearIgnoringPop();
      guardInstalled = true;
      syncHistory();
      return;
    }
    if (ignoringPopCount > 0) {
      ignoringPopCount -= 1;
      if (ignoringPopCount === 0) clearIgnoringPopTimer();
      guardInstalled = false;
      syncHistory();
      return;
    }
    const wasGuarded = guardInstalled;
    guardInstalled = false;
    if (wasGuarded) consumeBack();
    syncHistory();
  };
  window.addEventListener('popstate', onPop);
  window.weqMobileNavigation = { back: mobileBack };
  syncHistory();
  return () => {
    attached = false;
    window.removeEventListener('popstate', onPop);
    delete window.weqMobileNavigation;
    stack.clear();
    clearPendingConsumedRetained();
    if (guardInstalled) {
      const { weqMobileGuard: _, ...state } = window.history.state ?? {};
      window.history.replaceState(state, '');
    }
    guardInstalled = false;
    // 保留在途待收的 ignoringPopCount（配合 400ms 兜底定时器），避免迟到的旧 popstate 误踢新页面。
    window.history.scrollRestoration = scrollRestoration;
  };
}
