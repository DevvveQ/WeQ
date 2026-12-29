import { useContext, useEffect, useEffectEvent, useRef, type RefObject } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { TimelineDisplayRow } from '../im-template/template/grayTipFold';
import type { Message } from '../im-template/template/types';
import { WebAvatarScope } from './useAvatarImage';
import {
  isChatImageLoaded,
  isLargeTimelineJump,
  planChatImagePredownload,
} from '../lib/chatImagePredownload';
import { useDataSaver } from '../lib/dataSaver';
import { sharedAccountScope } from '../lib/remoteCacheBridge';
import { client } from '../trpc/client';

export interface UseChatImagePredownloadOptions {
  active: boolean;
  loading: boolean;
  scope: string;
  scene?: 'group' | 'c2c';
  jumpRevision?: number;
  messages: readonly Message[];
  displayRows?: readonly TimelineDisplayRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  timeline: {
    enabled: boolean;
    virtualizer: Pick<
      Virtualizer<HTMLDivElement, HTMLDivElement>,
      'range' | 'measurementsCache' | 'scrollRect' | 'scrollDirection'
    >;
  };
}

const SCROLL_SCHEDULE_DEBOUNCE_MS = 80;
const SCROLL_SCHEDULE_MAX_WAIT_MS = 160;

function estimateDomVisibleRange(
  scrollEl: HTMLDivElement | null,
  total: number,
): { start: number; end: number; height: number } {
  if (!scrollEl || total <= 0) return { start: 0, end: Math.max(0, total - 1), height: 720 };
  const height = scrollEl.clientHeight || 720;
  const maxScroll = Math.max(0, scrollEl.scrollHeight - height);
  if (maxScroll <= 0) return { start: 0, end: total - 1, height };
  const topRatio = Math.max(0, Math.min(1, scrollEl.scrollTop / scrollEl.scrollHeight));
  const bottomRatio = Math.max(
    topRatio,
    Math.min(1, (scrollEl.scrollTop + height) / scrollEl.scrollHeight),
  );
  const start = Math.max(0, Math.min(total - 1, Math.floor(topRatio * total)));
  const end = Math.max(start, Math.min(total - 1, Math.ceil(bottomRatio * total) - 1));
  return { start, end, height };
}

type MediaPredownloadClient = {
  schedule?: {
    mutate: (input: {
      ownerId: string;
      scope: string;
      generation: number;
      clientRestricted?: boolean;
      items: ReturnType<typeof planChatImagePredownload>;
    }) => Promise<unknown>;
  };
  cancel?: {
    mutate: (input: { ownerId: string; generation?: number }) => Promise<unknown>;
  };
};

function predownloadClient(): MediaPredownloadClient | undefined {
  return (client as unknown as { account?: { mediaPredownload?: MediaPredownloadClient } })?.account
    ?.mediaPredownload;
}

/**
 * 监听聊天时间线滚动方向与虚拟视口，把前方 1–2 屏未缓存缩略图送入主进程低优先级预下载队列。
 * 全程基于 ref 与节流定时器，不触发 React 状态更新或 ChatPane 重渲染。
 */
export function useChatImagePredownload({
  active,
  loading,
  scope,
  scene,
  jumpRevision,
  messages,
  displayRows,
  scrollRef,
  timeline,
}: UseChatImagePredownloadOptions): void {
  const webScope = useContext(WebAvatarScope);
  const accountCacheScope = webScope && sharedAccountScope(webScope);
  const dataSaverEnabled = useDataSaver((state) => state.enabled);
  const dataSaverPolicyKey = useDataSaver((state) =>
    state.enabled
      ? `${state.behavior.dataSaverPrefetch ? 1 : 0}:${state.behavior.dataSaverImageLoading}:${state.behavior.dataSaverEmoji ? 1 : 0}`
      : 'off',
  );
  const predownloadBlocked = useDataSaver(
    (state) =>
      state.enabled &&
      (!state.behavior.dataSaverPrefetch ||
        (state.behavior.dataSaverImageLoading === 'none' && !state.behavior.dataSaverEmoji)),
  );

  const ownerIdRef = useRef<string | null>(null);
  if (!ownerIdRef.current) {
    ownerIdRef.current =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `pane-${Math.random().toString(36).slice(2)}`;
  }
  const generationRef = useRef(0);
  const lastSignatureRef = useRef('');
  const lastDispatchedAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRangeRef = useRef<{ scope: string; start: number; end: number } | null>(null);
  const motionRef = useRef<{
    scope: string;
    top: number;
    direction: -1 | 0 | 1;
    velocity: number;
    at: number;
  }>({
    scope,
    top: 0,
    direction: 0,
    velocity: 0,
    at: 0,
  });

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const cancelRemote = useEffectEvent((bumpGeneration = true) => {
    clearTimer();
    lastSignatureRef.current = '';
    const cancelGeneration = bumpGeneration ? ++generationRef.current : generationRef.current;
    // 确保紧随 cancel 之后发出的下一次 schedule 始终持有严格更大的 generation，
    // 即使在 Web/Remote 独立 HTTP 请求乱序到达时，迟到的 cancel(N) 也绝不会抹掉 schedule(N+1)。
    if (bumpGeneration) generationRef.current += 1;
    const ownerId = ownerIdRef.current!;
    void predownloadClient()
      ?.cancel?.mutate({ ownerId, generation: cancelGeneration })
      ?.catch(() => undefined);
  });

  const flushPlan = useEffectEvent(() => {
    clearTimer();
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const total = displayRows ? displayRows.length : messages.length;
    if (!active || loading || !scene || predownloadBlocked || hidden || total === 0) {
      if (lastSignatureRef.current !== '') cancelRemote(true);
      return;
    }

    const scrollEl = scrollRef.current;
    let visibleStart: number;
    let visibleEnd: number;
    let viewportHeight: number;
    let geometry: readonly { start: number; end: number }[] | undefined;

    if (timeline.enabled && timeline.virtualizer.range) {
      visibleStart = timeline.virtualizer.range.startIndex;
      visibleEnd = timeline.virtualizer.range.endIndex;
      viewportHeight = timeline.virtualizer.scrollRect?.height || scrollEl?.clientHeight || 720;
      geometry = timeline.virtualizer.measurementsCache;
    } else {
      const estimated = estimateDomVisibleRange(scrollEl, total);
      visibleStart = estimated.start;
      visibleEnd = estimated.end;
      viewportHeight = estimated.height;
    }

    const motion = motionRef.current;
    const direction: -1 | 0 | 1 =
      motion.scope === scope && motion.direction !== 0
        ? motion.direction
        : timeline.virtualizer.scrollDirection === 'backward'
          ? -1
          : timeline.virtualizer.scrollDirection === 'forward'
            ? 1
            : 0;
    const velocity = motion.scope === scope ? motion.velocity : 0;

    const previousRange = lastRangeRef.current?.scope === scope ? lastRangeRef.current : null;
    if (isLargeTimelineJump(previousRange, { start: visibleStart, end: visibleEnd })) {
      generationRef.current += 1;
    }
    lastRangeRef.current = { scope, start: visibleStart, end: visibleEnd };

    const items = planChatImagePredownload({
      messages,
      displayRows,
      geometry,
      visibleStart,
      visibleEnd,
      viewportHeight,
      direction,
      velocity,
      scene,
      isKnownCached: (key) => isChatImageLoaded(key, accountCacheScope),
    });

    const signature = JSON.stringify([
      scope,
      dataSaverPolicyKey,
      generationRef.current,
      items.map((item) => item.key),
    ]);
    if (signature === lastSignatureRef.current) return;
    lastSignatureRef.current = signature;
    lastDispatchedAtRef.current = performance.now();

    const ownerId = ownerIdRef.current!;
    const generation = generationRef.current;
    void predownloadClient()
      ?.schedule?.mutate({
        ownerId,
        scope,
        generation,
        clientRestricted: dataSaverEnabled,
        items,
      })
      ?.catch(() => undefined);
  });

  const scheduleFlush = useEffectEvent((delayMs = SCROLL_SCHEDULE_DEBOUNCE_MS) => {
    const elapsed = performance.now() - lastDispatchedAtRef.current;
    if (elapsed >= SCROLL_SCHEDULE_MAX_WAIT_MS && timerRef.current === null) {
      flushPlan();
      return;
    }
    clearTimer();
    timerRef.current = setTimeout(() => flushPlan(), delayMs);
  });

  const resetScopeMotion = useEffectEvent((nextScope: string) => {
    cancelRemote(true);
    lastRangeRef.current = null;
    motionRef.current = {
      scope: nextScope,
      top: scrollRef.current?.scrollTop ?? 0,
      direction: 0,
      velocity: 0,
      at: performance.now(),
    };
    if (active && !loading && scene && !predownloadBlocked) {
      scheduleFlush(40);
    }
  });

  const onScrollEvent = useEffectEvent((scrollEl: HTMLDivElement) => {
    const now = performance.now();
    const top = scrollEl.scrollTop;
    const prev = motionRef.current;
    if (prev.scope === scope && top !== prev.top) {
      const dt = Math.max(8, Math.min(250, now - prev.at));
      prev.direction = top < prev.top ? -1 : 1;
      prev.velocity = Math.abs(top - prev.top) / dt;
      prev.top = top;
      prev.at = now;
    } else {
      motionRef.current = {
        scope,
        top,
        direction: 0,
        velocity: 0,
        at: now,
      };
    }
    scheduleFlush(SCROLL_SCHEDULE_DEBOUNCE_MS);
  });

  const onVisibilityEvent = useEffectEvent(() => {
    if (document.visibilityState === 'hidden') cancelRemote(true);
    else scheduleFlush(40);
  });

  // 会话切换或显式跳转时立刻取消旧代际预下载，重置滚动方向状态。
  useEffect(() => {
    void jumpRevision;
    resetScopeMotion(scope);
  }, [scope, jumpRevision]);

  const visibleStart = timeline.enabled ? timeline.virtualizer.range?.startIndex : undefined;
  const visibleEnd = timeline.enabled ? timeline.virtualizer.range?.endIndex : undefined;

  // 停用、省流量禁预取、消息更新、虚拟视口范围变化或数据加载完成时同步预下载状态。
  useEffect(() => {
    void dataSaverPolicyKey;
    void messages;
    void displayRows;
    void visibleStart;
    void visibleEnd;
    if (!active || predownloadBlocked || !scene) {
      cancelRemote(true);
      return;
    }
    if (!loading) scheduleFlush(40);
  }, [
    active,
    loading,
    predownloadBlocked,
    dataSaverPolicyKey,
    scene,
    messages,
    displayRows,
    visibleStart,
    visibleEnd,
  ]);

  // 监听滚动方向与速度 + 页面可见性变化。
  useEffect(() => {
    void scope;
    const scrollEl = scrollRef.current;
    const onScroll = () => {
      if (scrollEl) onScrollEvent(scrollEl);
    };
    const onVisibility = () => onVisibilityEvent();
    scrollEl?.addEventListener('scroll', onScroll, { passive: true });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      scrollEl?.removeEventListener('scroll', onScroll);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [scrollRef, scope]);

  // 组件卸载时清理该面板的全部后台预下载。
  useEffect(
    () => () => {
      cancelRemote(true);
    },
    [],
  );
}
