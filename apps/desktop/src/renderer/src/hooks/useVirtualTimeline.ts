import {
  startTransition,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import {
  observeElementOffset,
  observeElementRect,
  useVirtualizer,
  type Range,
  type Virtualizer,
} from '@tanstack/react-virtual';
import {
  messageElement,
  registerTimelineViewport,
  timelineViewport,
  type TimelineGeometry,
  type TimelineLocationResult,
  type TimelineLocationSettled,
} from '../lib/timelineViewport';
import {
  captureReadingPosition,
  restoreReadingPosition,
  type ConversationReadingPosition,
} from '../lib/conversationReadingPosition';
import { IS_ELECTRON } from '../lib/target.shared';
import { scheduleBackgroundLoad } from '../lib/backgroundLoad';
import { retainTimelineBuffer, timelineViewportRange } from '../lib/timelinePreload';
import { advanceTimelinePrewarm, TIMELINE_PREWARM_BUDGET } from '../lib/timelinePrewarm';
import '../styles/virtual-timeline.css';
import { useMobileWebLayout } from './useMobileWebViewport';

export const TIMELINE_VIRTUAL_THRESHOLD = 40;
export const TIMELINE_OVERSCAN = 6;
const EMPTY_WARM_ROWS: readonly string[] = [];
const MAX_PREWARM_FRAME_WAIT_MS = 32;
const observeTimelineRect: typeof observeElementRect = (instance, callback) =>
  observeElementRect(instance, (rect) => {
    // 隐藏视口的零尺寸不回灌范围；重新显示时继续交付真实宽高。
    if (rect.width > 0 && rect.height > 0) callback(rect);
  });

function createScrollRangeStore() {
  let version = 0;
  let listener: (() => void) | undefined;
  return {
    subscribe(callback: () => void) {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    getSnapshot: () => version,
    requestCommit() {
      version++;
      listener?.();
    },
  };
}

export function useVirtualTimeline({
  ids,
  keys = ids,
  scrollRef,
  scope,
  active = true,
  orderedIds,
  estimateSize,
  warmBytesAt,
  warmBudgetBytes = TIMELINE_PREWARM_BUDGET,
  onMissingScrollTarget,
  onMeasurementsChange,
}: {
  ids: string[];
  keys?: string[];
  scrollRef: RefObject<HTMLDivElement | null>;
  scope: string;
  active?: boolean;
  orderedIds: readonly string[];
  estimateSize: (index: number) => number;
  warmBytesAt?: (index: number) => number;
  warmBudgetBytes?: number;
  onMissingScrollTarget?: (
    id: string,
    options?: {
      align?: 'start' | 'center' | 'end';
      flash?: boolean;
      focus?: boolean;
      onSettled?: TimelineLocationSettled;
    },
  ) => boolean;
  onMeasurementsChange?: () => void;
}) {
  const mobileWeb = useMobileWebLayout();
  const enabled = ids.length > TIMELINE_VIRTUAL_THRESHOLD;
  const activeRef = useRef(active);
  activeRef.current = active;
  const onMissingScrollTargetRef = useRef(onMissingScrollTarget);
  onMissingScrollTargetRef.current = onMissingScrollTarget;
  const onMeasurementsChangeRef = useRef(onMeasurementsChange);
  onMeasurementsChangeRef.current = onMeasurementsChange;
  const lastMeasurementsRef = useRef<unknown>(null);
  const lastHoldOffsetRef = useRef(0);
  const deliveringOffset = useRef(false);
  const reportTimelineOffset = useRef<((offset: number, scrolling: boolean) => void) | null>(null);
  const touching = useRef(false);
  const touchMomentum = useRef(false);
  const mountedIndexes = useRef<ReadonlySet<number>>(new Set());
  const motion = useRef<{ scope: string; direction: -1 | 0 | 1; velocity: number; at: number }>({
    scope,
    direction: 0,
    velocity: 0,
    at: 0,
  });
  if (motion.current.scope !== scope) {
    motion.current = { scope, direction: 0, velocity: 0, at: 0 };
    mountedIndexes.current = new Set();
  }
  const [scrollRange] = useState(createScrollRangeStore);
  useSyncExternalStore(scrollRange.subscribe, scrollRange.getSnapshot);
  const observeTimelineOffset: typeof observeElementOffset = useCallback((instance, callback) => {
    const report = (offset: number, scrolling: boolean) => {
      if (!activeRef.current) return;
      const previous = instance.scrollOffset;
      const layoutOffset = offset + instance.getHoldOffset();
      if (scrolling && previous !== null && layoutOffset !== previous) {
        const now = performance.now();
        motion.current.direction = layoutOffset < previous ? -1 : 1;
        motion.current.velocity =
          Math.abs(layoutOffset - previous) / Math.max(8, Math.min(64, now - motion.current.at));
        motion.current.at = now;
      }
      if (!scrolling && !touching.current) touchMomentum.current = false;
      deliveringOffset.current = true;
      try {
        callback(offset, scrolling);
      } finally {
        deliveringOffset.current = false;
      }
    };
    reportTimelineOffset.current = report;
    const release = observeElementOffset(instance, report);
    return () => {
      reportTimelineOffset.current = null;
      release?.();
    };
  }, []);
  const previousMode = useRef({ scope, active, windowed: enabled });
  const suspendedAnchor = useRef<ConversationReadingPosition | undefined>(undefined);
  const thresholdAnchor = useRef<ConversationReadingPosition | undefined>(undefined);
  // 页面隐藏或切换普通／虚拟布局前，采集真实可见行的位置。
  if (previousMode.current.scope !== scope) {
    suspendedAnchor.current = undefined;
    thresholdAnchor.current = undefined;
  } else if (previousMode.current.active && scrollRef.current) {
    if (!active) suspendedAnchor.current = captureReadingPosition(scrollRef.current);
    else if (previousMode.current.windowed !== enabled) {
      const remaining = new Set(ids);
      thresholdAnchor.current = captureReadingPosition(scrollRef.current, {
        transient: true,
        acceptAnchor: (id) => remaining.has(id),
      });
    }
  }
  previousMode.current = { scope, active, windowed: enabled };
  const [margin, setMargin] = useState(26);
  const index = useMemo(() => {
    const result = new Map<string, number>();
    ids.forEach((id, position) => {
      result.set(id, position);
    });
    let following: number | undefined;
    for (let position = orderedIds.length - 1; position >= 0; position--) {
      const id = orderedIds[position]!;
      const own = result.get(id);
      if (own !== undefined) following = own;
      else if (following !== undefined) result.set(id, following);
    }
    return result;
  }, [ids, orderedIds]);
  const key = useCallback((position: number) => keys[position]!, [keys]);
  const instanceRef = useRef<Virtualizer<HTMLDivElement, HTMLDivElement> | null>(null);
  const canPrewarm = IS_ELECTRON && enabled && active && !!warmBytesAt && warmBudgetBytes > 0;
  const [warm, setWarm] = useState<{ scope: string; rows: readonly string[] }>({
    scope,
    rows: EMPTY_WARM_ROWS,
  });
  const warmRows = canPrewarm && warm.scope === scope ? warm.rows : EMPTY_WARM_ROWS;
  const warmIndex = useMemo(() => {
    if (!canPrewarm) return null;
    const positions = new Map<string, number>();
    keys.forEach((id, position) => {
      positions.set(id, position);
    });
    return positions;
  }, [canPrewarm, keys]);
  const warmPositions = useMemo(() => {
    const positions = new Set<number>();
    for (const id of warmRows) {
      const position = warmIndex?.get(id);
      if (position !== undefined) positions.add(position);
    }
    return positions;
  }, [warmIndex, warmRows]);
  const nearRows = useCallback(
    (range: Range, instance: Virtualizer<HTMLDivElement, HTMLDivElement> | null) => {
      const height = instance?.scrollRect?.height ?? 0;
      // 快滚时按速度把前进方向的完整消息缓冲拉宽（桌面最多额外 2 屏、移动端 1 屏），仍受预挂载行上限约束。
      const maxExtraAhead = mobileWeb ? 1 : 2;
      const ahead =
        instance?.isScrolling && height > 0
          ? 2 + Math.min(maxExtraAhead, Math.floor((motion.current.velocity * 80) / height))
          : 2;
      // 移动端底部面板通过 padding-bottom 抬升最新消息时，视口下沿越过内容末尾，
      // 把尾部留白折算回向上缓冲，保持已挂载的顶部消息行稳定、不因开合面板反复卸装。
      const scrollOffset = instance?.scrollOffset ?? 0;
      const contentEnd =
        instance && height > 0 ? instance.getTotalSize() + (instance.options.scrollMargin ?? 0) : 0;
      const extraBackwardPixels =
        height > 0 && contentEnd > 0
          ? Math.min(height, Math.max(0, scrollOffset + height - contentEnd))
          : 0;
      // 底部面板收起使 scrollTop 被浏览器夹回新的末尾时，用户仍在底部而非向上翻阅历史，
      // 不把这次夹回当成向后滚动触发双屏预挂载。
      const direction = instance?.scrollDirection ?? null;
      const scrollEl = direction === 'backward' ? scrollRef.current : null;
      const effectiveDirection =
        direction === 'backward' &&
        scrollEl !== null &&
        scrollEl.scrollHeight - scrollEl.clientHeight - scrollOffset <= 4
          ? null
          : direction;
      return timelineViewportRange(
        range,
        height,
        (position) => instance?.itemSizeCache.get(key(position)),
        effectiveDirection,
        (position) => instance?.measurementsCache[position]?.size ?? estimateSize(position),
        ahead,
        extraBackwardPixels,
      );
    },
    [estimateSize, key, mobileWeb, scrollRef],
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      const near = nearRows(range, instanceRef.current);
      const rendered = new Set(near);
      // 只复用紧邻当前缓冲的完整行。大幅跳转后旧区块不参与新视口渲染。
      if (warmPositions.size && near.length) {
        const extend = (start: number, step: -1 | 1) => {
          let gap = 0;
          for (
            let position = start;
            position >= 0 && position < keys.length && gap < TIMELINE_OVERSCAN;
            position += step
          ) {
            if (warmPositions.has(position)) {
              rendered.add(position);
              gap = 0;
            } else gap++;
          }
        };
        extend(near[0]! - 1, -1);
        extend(near[near.length - 1]! + 1, 1);
      }
      const instance = instanceRef.current;
      if (canPrewarm && instance && warmBytesAt && near.length) {
        let remaining = warmBudgetBytes;
        for (const position of warmPositions) remaining -= warmBytesAt(position);
        retainTimelineBuffer(
          rendered,
          near,
          remaining,
          (position) =>
            mountedIndexes.current.has(position) && instance.elementsCache.has(keys[position]!),
          warmBytesAt,
        );
      }
      const anchorId = thresholdAnchor.current?.anchorId;
      const anchorIndex = anchorId ? index.get(anchorId) : undefined;
      if (anchorIndex !== undefined) rendered.add(anchorIndex);
      // 正在播放的语音／视频不因滚出视口而中断；其他离屏媒体随虚拟行释放。
      // 无活跃媒体时用 live HTMLCollection O(1) 跳过全树选择器扫描。
      const scrollEl = scrollRef.current;
      if (
        scrollEl &&
        (scrollEl.getElementsByClassName('is-playing').length > 0 ||
          scrollEl.getElementsByTagName('video').length > 0)
      ) {
        for (const media of scrollEl.querySelectorAll<HTMLElement>(
          '.qq-media-voice.is-playing, video',
        )) {
          if (media instanceof HTMLVideoElement && media.paused) continue;
          const id = media.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
          const position = id ? index.get(id) : undefined;
          if (position !== undefined) rendered.add(position);
        }
      }
      return [...rendered].sort((a, b) => a - b);
    },
    [index, keys, nearRows, scrollRef, warmPositions, canPrewarm, warmBytesAt, warmBudgetBytes],
  );
  // ref 挂载回调期间延后同步测高，避免单次 React 提交内逐行 getClientRects + 写样式引发 N 次强制重排；
  // 统一在同帧绘制前的 useLayoutEffect 里一次读完、一次 resizeItems 批写。
  const deferringRefMeasure = useRef(false);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: ids.length,
    enabled: ids.length > 0,
    getScrollElement: () => scrollRef.current,
    observeElementRect: observeTimelineRect,
    observeElementOffset: observeTimelineOffset,
    // 桌面行高与位置在绘制前直接交付，不在尺寸回调里同步挂载新行。
    directDomUpdates: true,
    directDomUpdatesMode: 'position',
    useFlushSync: false,
    useAnimationFrameWithResizeObserver: mobileWeb,
    onChange: (instance, sync) => {
      if (enabled) {
        const holdOffset = instance.getHoldOffset();
        if (
          instance.measurementsCache !== lastMeasurementsRef.current ||
          holdOffset !== lastHoldOffsetRef.current
        ) {
          lastMeasurementsRef.current = instance.measurementsCache;
          lastHoldOffsetRef.current = holdOffset;
          onMeasurementsChangeRef.current?.();
        }
      }
      if (!enabled || !sync || !deliveringOffset.current || !instance.range) return;
      const { startIndex, endIndex } = instance.range;
      const count = instance.options.count;
      const lead = Math.max(
        2,
        Math.min(TIMELINE_OVERSCAN, Math.ceil((endIndex - startIndex + 1) * 0.5)),
      );
      const direction = instance.scrollDirection;
      const checkStart =
        direction === 'backward'
          ? Math.max(0, startIndex - lead)
          : direction === 'forward'
            ? startIndex
            : Math.max(0, startIndex - 2);
      const checkEnd =
        direction === 'forward'
          ? Math.min(count - 1, endIndex + lead)
          : direction === 'backward'
            ? endIndex
            : Math.min(count - 1, endIndex + 2);
      for (let index = checkStart; index <= checkEnd; index++) {
        if (mountedIndexes.current.has(index)) continue;
        // 临近已挂载缓冲边缘时提前以同步优先级补齐范围，避免等可视行已漏空才补挂，同时仍让原生滚动回调先返回。
        scrollRange.requestCommit();
        break;
      }
    },
    estimateSize,
    // 保留子像素高度；逐行取整会在短列表切入虚拟布局时积累数像素误差。
    measureElement: (element, entry, instance) => {
      const observed = entry?.borderBoxSize?.[0]?.blockSize;
      // RO 已交付正高度时不重新触发布局。
      if (observed !== undefined && observed > 0) return observed;
      const index = instance.indexFromElement(element);
      const key = instance.options.getItemKey(index);
      const cached = instance.itemSizeCache.get(key);
      if (!entry && deferringRefMeasure.current) {
        return (
          cached ?? instance.measurementsCache[index]?.size ?? instance.options.estimateSize(index)
        );
      }
      const range = instance.range;
      // 额外预挂载的离屏行先登记观察，避免 React 提交时逐行强制布局。
      if (
        !entry &&
        range &&
        warmPositions.has(index) &&
        (index < range.startIndex || index > range.endIndex)
      )
        return cached ?? instance.options.estimateSize(index);
      const rects = element.getClientRects();
      if (!rects.length) {
        // display:none 的零尺寸不是消息真实高度，不回灌阅读位置模型。
        return cached ?? instance.options.estimateSize(index);
      }
      return (
        observed ?? (rects.length === 1 ? rects[0]!.height : element.getBoundingClientRect().height)
      );
    },
    getItemKey: key,
    overscan: TIMELINE_OVERSCAN,
    scrollMargin: margin,
    anchorTo: enabled ? 'end' : 'start',
    followOnAppend: false,
    // 贴底由聊天导航按真实滚动容器判断；虚拟高度不包含外部留白和页脚。
    scrollEndThreshold: -1,
    rangeExtractor,
  });
  instanceRef.current = virtualizer;
  const virtualItems = enabled ? virtualizer.getVirtualItems() : null;
  const visibleStart = virtualizer.range?.startIndex;
  const visibleEnd = virtualizer.range?.endIndex;
  const isScrolling = virtualizer.isScrolling;
  const warmFrame = useRef<number | null>(null);
  const prewarm = useEffectEvent((nearby: boolean) => {
    const range = virtualizer.range;
    const height = virtualizer.scrollRect?.height;
    if (!warmIndex || !warmBytesAt || !range || !height || document.hidden) return;
    if (!nearby && virtualizer.isScrolling) return;
    const near = nearRows(
      { ...range, count: keys.length, overscan: TIMELINE_OVERSCAN },
      virtualizer,
    );
    if (!near.length) return;
    const nearStart = near[0]!;
    const nearEnd = near[near.length - 1]!;
    const { at, direction, velocity } = motion.current;
    const rows = advanceTimelinePrewarm({
      keys,
      index: warmIndex,
      bytesAt: warmBytesAt,
      geometry: virtualizer.measurementsCache,
      visibleStart: range.startIndex,
      visibleEnd: range.endIndex,
      nearStart,
      nearEnd,
      direction: nearby && direction === 0 ? (nearStart > 0 ? -1 : 1) : direction,
      velocity,
      current: warmRows,
      budget: warmBudgetBytes,
      aheadPixels: nearby ? height + Math.min(height, velocity * 48) : undefined,
    });
    if (!rows) return;
    startTransition(() => {
      setWarm((previous) => {
        const latest = motion.current;
        // 两条预热路径共用预算，过期的计划不能覆盖已提交的批次。
        if (previous !== warm || !activeRef.current || latest.scope !== scope) return previous;
        if (nearby ? latest.direction !== direction : latest.at !== at) return previous;
        return { scope, rows };
      });
    });
  });
  useEffect(() => {
    if (!canPrewarm) {
      if (warm.rows.length) setWarm({ scope, rows: EMPTY_WARM_ROWS });
      return;
    }
    if (visibleStart === undefined || visibleEnd === undefined) return;
    if (warmFrame.current === null) {
      const scheduledAt = performance.now();
      warmFrame.current = requestAnimationFrame(() => {
        warmFrame.current = null;
        // 前台范围先提交。主线程忙到错过帧时，等下一次滚动或空闲批次。
        if (performance.now() - scheduledAt <= MAX_PREWARM_FRAME_WAIT_MS) prewarm(true);
      });
    }
    if (!isScrolling) return scheduleBackgroundLoad(() => prewarm(false), 32);
  }, [
    canPrewarm,
    isScrolling,
    scope,
    visibleEnd,
    visibleStart,
    warm,
    warmBudgetBytes,
    warmBytesAt,
  ]);
  useEffect(
    () => () => {
      if (warmFrame.current === null) return;
      cancelAnimationFrame(warmFrame.current);
      warmFrame.current = null;
    },
    [canPrewarm, scope],
  );
  useLayoutEffect(() => {
    mountedIndexes.current = new Set(virtualItems?.map(({ index }) => index));
  }, [scope, virtualItems]);
  const headKey = keys[0];
  const previousHead = useRef({ scope, key: headKey });
  const resizedAnchorIndex = useRef(-1);
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (!enabled) return false;
    // 缺口条和时间分隔线在锚点正文之前，即使两者位于同一虚拟行也需要补偿。
    if (item.index === resizedAnchorIndex.current) return true;
    if (
      item.index > 0 &&
      previousHead.current.scope === scope &&
      item.key === previousHead.current.key
    )
      return true;
    const offset = instance.scrollOffset ?? 0;
    // 已经完全滚过的行增高时，连同位置一起补偿，向上滚动时也保住正在读的消息。
    return instance.itemSizeCache.has(item.key) ? item.end <= offset : item.start < offset;
  };
  const context = useRef({ ids, index, orderedIds, virtualizer, scope, active, windowed: enabled });
  context.current = { ids, index, orderedIds, virtualizer, scope, active, windowed: enabled };
  const command = useRef(0);
  const scrollRevision = useRef(0);
  const frame = useRef<number | undefined>(undefined);
  const pendingLocation = useRef<TimelineLocationSettled | undefined>(undefined);
  const pendingBottomCancel = useRef<(() => void) | undefined>(undefined);
  const scrollingToBottom = useRef(false);
  const settleLocation = useCallback((result: TimelineLocationResult) => {
    const settled = pendingLocation.current;
    pendingLocation.current = undefined;
    settled?.(result);
  }, []);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    let paddingFrame: number | null = null;
    let lastScrollWidth = scroll.clientWidth;
    const measurePadding = () => {
      paddingFrame = null;
      setMargin(Number.parseFloat(getComputedStyle(scroll).paddingTop) || 0);
    };
    const schedulePaddingMeasure = () => {
      const nextWidth = scroll.clientWidth;
      if (nextWidth === lastScrollWidth) return;
      lastScrollWidth = nextWidth;
      if (paddingFrame === null) paddingFrame = requestAnimationFrame(measurePadding);
    };
    measurePadding();
    const resize = new ResizeObserver(schedulePaddingMeasure);
    resize.observe(scroll);
    let lastInputAt = -Infinity;
    const cancel = () => {
      command.current++;
      scrollingToBottom.current = false;
      context.current.virtualizer.cancelScroll();
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      frame.current = undefined;
      const onBottomCancel = pendingBottomCancel.current;
      pendingBottomCancel.current = undefined;
      onBottomCancel?.();
      settleLocation('cancelled');
    };
    const stopScroll = () => {
      scrollRevision.current++;
      cancel();
    };
    const interrupt = () => {
      lastInputAt = performance.now();
      stopScroll();
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.target === scroll) interrupt();
      else stopScroll();
    };
    const keys = (event: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key))
        interrupt();
    };
    const touchStart = () => {
      touching.current = true;
    };
    const touchMove = () => {
      touchMomentum.current = true;
      interrupt();
    };
    const touchEnd = (event: TouchEvent) => {
      if (!event.touches.length) touching.current = false;
    };
    const touchOptions = { capture: true, passive: true };
    scroll.addEventListener('wheel', interrupt, { passive: true });
    scroll.addEventListener('touchstart', touchStart, touchOptions);
    scroll.addEventListener('touchmove', touchMove, touchOptions);
    scroll.addEventListener('touchend', touchEnd, touchOptions);
    scroll.addEventListener('touchcancel', touchEnd, touchOptions);
    scroll.addEventListener('pointerdown', pointerDown, { passive: true });
    scroll.addEventListener('keydown', keys);
    const measureMountedRows = (
      virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>,
      onlyUnmeasured = false,
    ) => {
      const sizes: [number, number][] = [];
      for (const [id, element] of virtualizer.elementsCache) {
        if (!element.isConnected) continue;
        if (onlyUnmeasured && virtualizer.itemSizeCache.has(id)) continue;
        const index = virtualizer.indexFromElement(element);
        if (index < 0 || index >= virtualizer.options.count) continue;
        const height = virtualizer.options.measureElement(element, undefined, virtualizer);
        if (height > 0) sizes.push([index, height]);
      }
      if (sizes.length) virtualizer.resizeItems(sizes);
    };
    const position = (
      id: string,
      align: 'start' | 'center' | 'end',
      {
        saved,
        flash,
        focus,
        ease,
        onSettled,
      }: {
        saved?: ConversationReadingPosition;
        flash?: boolean;
        focus?: boolean;
        ease?: boolean;
        onSettled?: TimelineLocationSettled;
      },
    ) => {
      const current = context.current;
      if (!current.active) return false;
      const target = current.index.get(id);
      if (target === undefined) return false;
      const mounted = saved ? messageElement(scroll, id) : undefined;
      if (saved && mounted) {
        const rect = mounted.getBoundingClientRect();
        const bounds = scroll.getBoundingClientRect();
        const start = scroll.scrollTop;
        const holdOffset = current.windowed ? current.virtualizer.getHoldOffset() : 0;
        const delta = saved.alignToEnd
          ? rect.bottom - bounds.top - scroll.clientHeight + (saved.bottomInset ?? 0)
          : rect.top - bounds.top - (saved.offset ?? 0);
        const destination = Math.max(
          0,
          Math.min(start + delta, scroll.scrollHeight - scroll.clientHeight),
        );
        const distance = Math.abs(destination - start);
        if (distance < 1) return true;
        cancel();
        if (
          ease &&
          holdOffset === 0 &&
          distance >= 12 &&
          distance <= 72 &&
          rect.bottom > bounds.top &&
          rect.top < bounds.bottom &&
          !current.virtualizer.isScrolling &&
          performance.now() - lastInputAt >= 180 &&
          scroll.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: no-preference)')
            .matches
        ) {
          // 可见的小幅剩余偏移才用缓动，手势、离屏定位和较大位移由原路径直接处理。
          const startedAt = performance.now();
          let previous = start;
          const step = (now: number) => {
            frame.current = undefined;
            if (Math.abs(scroll.scrollTop - previous) > 1) return;
            const progress = Math.min(1, (now - startedAt) / 120);
            scroll.scrollTop = start + (destination - start) * (1 - (1 - progress) ** 3);
            previous = scroll.scrollTop;
            if (progress < 1) frame.current = requestAnimationFrame(step);
          };
          frame.current = requestAnimationFrame(step);
        } else if (current.windowed) {
          // scrollToOffset 接受 layout 坐标，需补回 _holdOffset 避免二次扣除导致大幅跳飞。
          current.virtualizer.scrollToOffset(Math.max(0, start + delta + holdOffset), {
            behavior: 'auto',
          });
        } else {
          scroll.scrollTop = destination;
        }
        return true;
      }
      cancel();
      const hadMomentum = touchMomentum.current;
      touchMomentum.current = false;
      if (!current.windowed) {
        const line = messageElement(scroll, id);
        if (!line) return false;
        const finishNonWindowed = () => {
          if (focus) line.focus({ preventScroll: true });
          if (flash) {
            line.classList.add('weq-reply-target-flash');
            setTimeout(() => line.classList.remove('weq-reply-target-flash'), 1600);
          }
          settleLocation('positioned');
        };
        pendingLocation.current = onSettled;
        if (hadMomentum) {
          const rect = line.getBoundingClientRect(),
            bounds = scroll.getBoundingClientRect();
          const delta =
            align === 'center'
              ? (rect.top + rect.bottom - bounds.top - bounds.bottom) / 2
              : align === 'end'
                ? rect.bottom - bounds.bottom
                : rect.top - bounds.top;
          current.virtualizer.scrollToOffset(Math.max(0, scroll.scrollTop + delta), {
            behavior: 'auto',
          });
          if (current.virtualizer.getScrollPhase() === 'queued') {
            const token = command.current;
            const owner = current.scope;
            let queuedFrames = 0;
            const waitQueued = () => {
              if (command.current !== token) return;
              frame.current = undefined;
              if (context.current.scope !== owner || !scroll.isConnected) {
                settleLocation('cancelled');
                return;
              }
              const phase = context.current.virtualizer.getScrollPhase();
              if (phase === 'queued') {
                if (++queuedFrames < 60) frame.current = requestAnimationFrame(waitQueued);
                else {
                  context.current.virtualizer.cancelScroll();
                  settleLocation('unavailable');
                }
                return;
              }
              if (phase === null) {
                settleLocation('cancelled');
                return;
              }
              finishNonWindowed();
            };
            frame.current = requestAnimationFrame(waitQueued);
            return true;
          }
          current.virtualizer.cancelScroll();
        } else {
          line.scrollIntoView({ block: align });
        }
        finishNonWindowed();
        return true;
      }
      const token = command.current,
        owner = current.scope;
      pendingLocation.current = onSettled;
      current.virtualizer.scrollToIndex(target, { align, behavior: 'auto' });
      let waitedForQueued = current.virtualizer.getScrollPhase() === 'queued';
      let queuedFrames = 0;
      let attempts = 0;
      const settle = () => {
        if (command.current !== token) return;
        frame.current = undefined;
        if (context.current.scope !== owner || !scroll.isConnected) {
          settleLocation('cancelled');
          return;
        }
        const { virtualizer } = context.current;
        const phase = virtualizer.getScrollPhase();
        if (phase === 'queued') {
          // iOS 惯性杀停期间不抢跑读旧坐标或 cancelScroll，等惯性彻底停住后再落位。
          waitedForQueued = true;
          if (++queuedFrames < 60) frame.current = requestAnimationFrame(settle);
          else {
            virtualizer.cancelScroll();
            settleLocation('unavailable');
          }
          return;
        }
        if (waitedForQueued && phase === null) {
          // 排队期间被用户手势接管/捕获（flingCaught 等）取消，直接放弃跳转。
          settleLocation('cancelled');
          return;
        }
        waitedForQueued = false;
        const line = messageElement(scroll, id);
        if (line) {
          // 同帧批量测量所有已挂载但未入缓存的行，避免移动端 rAF ResizeObserver 晚一帧触发二次跳变。
          measureMountedRows(virtualizer, true);
          const rect = line.getBoundingClientRect(),
            bounds = scroll.getBoundingClientRect();
          const delta = saved
            ? saved.alignToEnd
              ? rect.bottom - bounds.top - scroll.clientHeight + (saved.bottomInset ?? 0)
              : rect.top - bounds.top - (saved.offset ?? 0)
            : align === 'center'
              ? (rect.top + rect.bottom - bounds.top - bounds.bottom) / 2
              : align === 'end'
                ? rect.bottom - bounds.bottom
                : rect.top - bounds.top;
          if (Math.abs(delta) >= 1) {
            // scrollToOffset 会以单帧偏移命令替换索引追踪，并保留 phase 直到该次 scroll 事件落地。
            virtualizer.scrollToOffset(
              Math.max(0, scroll.scrollTop + delta + virtualizer.getHoldOffset()),
              { behavior: 'auto' },
            );
          } else {
            // 精确锚点已落地；结束索引追踪，后续高度变化交给引擎的阅读锚点补偿。
            virtualizer.cancelScroll();
          }
          if (focus) line.focus({ preventScroll: true });
          if (flash) {
            line.classList.add('weq-reply-target-flash');
            setTimeout(() => line.classList.remove('weq-reply-target-flash'), 1600);
          }
          settleLocation('positioned');
          return;
        }
        if (++attempts < 12) frame.current = requestAnimationFrame(settle);
        else {
          virtualizer.cancelScroll();
          settleLocation('unavailable');
        }
      };
      frame.current = requestAnimationFrame(settle);
      return true;
    };
    const release = registerTimelineViewport(scroll, {
      scrollRevision: () => scrollRevision.current,
      distanceFromStart: () =>
        context.current.windowed
          ? (context.current.virtualizer.scrollOffset ?? scroll.scrollTop)
          : scroll.scrollTop,
      olderLookaheadPx: () => {
        const current = motion.current;
        const now = performance.now();
        // 仅在真实用户输入驱动的向上滚动中启用提前预读，避免程序化设 scrollTop 误触发分页。
        if (
          !context.current.active ||
          current.direction !== -1 ||
          current.velocity <= 0.15 ||
          now - current.at > 260 ||
          now - lastInputAt > 260
        )
          return 0;
        const height = scroll.clientHeight;
        if (height <= 0) return 0;
        return Math.min(Math.max(480, height * 1.4), Math.max(320, current.velocity * 420));
      },
      isUserScrolling: () =>
        touching.current ||
        (context.current.virtualizer.isScrolling &&
          (touchMomentum.current || performance.now() - lastInputAt < 180)),
      isProgrammaticScroll: () => context.current.virtualizer.getScrollPhase() !== null,
      isScrollingToBottom: () =>
        scrollingToBottom.current && context.current.virtualizer.getScrollPhase() !== null,
      measureRows: (rows, anchor) => {
        const { virtualizer } = context.current;
        const sizes: [number, number][] = [];
        for (const row of rows) {
          const index = virtualizer.indexFromElement(row);
          sizes.push([index, row.getBoundingClientRect().height]);
        }
        resizedAnchorIndex.current = anchor ? virtualizer.indexFromElement(anchor) : -1;
        try {
          virtualizer.resizeItems(sizes.filter(([, height]) => height > 0));
        } finally {
          resizedAnchorIndex.current = -1;
        }
      },
      syncScrollOffset: () => {
        if (!context.current.active || !context.current.windowed) return;
        const offset = scroll.scrollTop;
        const instance = instanceRef.current;
        if (
          instance &&
          instance.scrollOffset !== null &&
          offset + instance.getHoldOffset() === instance.scrollOffset
        ) {
          return;
        }
        reportTimelineOffset.current?.(offset, true);
      },
      cancelScroll: interrupt,
      capture: () => (context.current.active ? undefined : suspendedAnchor.current),
      hasMessage: (id) => context.current.index.has(id),
      scrollTo: (id, options) => {
        if (!context.current.index.has(id) && onMissingScrollTargetRef.current?.(id, options)) {
          return true;
        }
        scrollRevision.current++;
        return position(id, options?.align ?? 'center', {
          flash: options?.flash,
          focus: options?.focus,
          onSettled: options?.onSettled,
        });
      },
      restore: (saved, options) => {
        if (!context.current.active) {
          suspendedAnchor.current = saved;
          return true;
        }
        return saved.anchorId
          ? position(saved.anchorId, saved.alignToEnd ? 'end' : 'start', {
              saved,
              ease: options?.ease,
            })
          : false;
      },
      offset: (id) => {
        if (!context.current.windowed) return undefined;
        const current = context.current,
          target = current.index.get(id);
        if (target === undefined) return undefined;
        current.virtualizer.getTotalSize();
        return current.virtualizer.measurementsCache[target]?.start;
      },
      bottom: (onCancelled) => {
        if (!context.current.active) return;
        scrollRevision.current++;
        cancel();
        const hadMomentum = touchMomentum.current;
        touchMomentum.current = false;
        const { virtualizer, windowed, scope: owner } = context.current;
        if (!windowed) {
          if (hadMomentum && scroll.scrollHeight > scroll.clientHeight) {
            virtualizer.scrollToEnd({ behavior: 'auto' });
            if (virtualizer.getScrollPhase() === 'queued') {
              scrollingToBottom.current = true;
              pendingBottomCancel.current = onCancelled;
              const token = command.current;
              let queuedFrames = 0;
              const waitNonWindowedBottom = () => {
                if (command.current !== token) return;
                frame.current = undefined;
                if (context.current.scope !== owner || !scroll.isConnected) return;
                const phase = context.current.virtualizer.getScrollPhase();
                if (phase === 'queued') {
                  if (++queuedFrames < 60) {
                    frame.current = requestAnimationFrame(waitNonWindowedBottom);
                  } else {
                    scrollingToBottom.current = false;
                    context.current.virtualizer.cancelScroll();
                    const onAbort = pendingBottomCancel.current;
                    pendingBottomCancel.current = undefined;
                    onAbort?.();
                  }
                  return;
                }
                const onAbort = pendingBottomCancel.current;
                pendingBottomCancel.current = undefined;
                if (phase === null) {
                  scrollingToBottom.current = false;
                  onAbort?.();
                }
              };
              frame.current = requestAnimationFrame(waitNonWindowedBottom);
              return;
            }
            virtualizer.cancelScroll();
          }
          scroll.scrollTop = scroll.scrollHeight;
          return;
        }
        const previousOffset = scroll.scrollTop;
        const token = command.current;
        virtualizer.scrollToEnd({ behavior: 'auto' });
        scrollingToBottom.current = virtualizer.getScrollPhase() !== null;
        const queuedInitially = virtualizer.getScrollPhase() === 'queued';
        if (queuedInitially) {
          pendingBottomCancel.current = onCancelled;
        } else {
          const offset = scroll.scrollTop;
          // 贴底可能发生在 rAF 或提交阶段，原生 scroll 回调要到下一帧才会补齐新视口；
          // 惯性刚被打断时不提前清空 pendingWrite，避免迟到的合成器惯性帧把命令误判为外部滚动。
          if (!hadMomentum && offset !== previousOffset) {
            reportTimelineOffset.current?.(offset, true);
          }
        }
        let queuedFrames = 0;
        let waitedPostQueueFrame = !queuedInitially;
        const settleBottom = () => {
          if (command.current !== token) return;
          frame.current = undefined;
          if (context.current.scope !== owner || !scroll.isConnected) return;
          const activeVirtualizer = context.current.virtualizer;
          const phase = activeVirtualizer.getScrollPhase();
          if (phase === 'queued') {
            if (++queuedFrames < 60) frame.current = requestAnimationFrame(settleBottom);
            else {
              scrollingToBottom.current = false;
              activeVirtualizer.cancelScroll();
              const onAbort = pendingBottomCancel.current;
              pendingBottomCancel.current = undefined;
              onAbort?.();
            }
            return;
          }
          const onAbort = pendingBottomCancel.current;
          pendingBottomCancel.current = undefined;
          if (phase === null) {
            scrollingToBottom.current = false;
            onAbort?.();
            return;
          }
          if (!waitedPostQueueFrame) {
            // 刚从 queued 写入底端偏移，先等一帧让 React 挂载底部行后再批量补测。
            waitedPostQueueFrame = true;
            frame.current = requestAnimationFrame(settleBottom);
            return;
          }
          // 底端新挂载行可能尚未进缓存（尤其移动端 rAF ResizeObserver 晚一帧），
          // 这里只同步补测行高，具体是否继续追底交给 virtual-core 的 reconcileScroll 按 maxOffset 变化决定，
          // 绝不按 scrollTop 差值反推重拉，避免覆盖外部/用户的滚动离开。
          measureMountedRows(activeVirtualizer, true);
        };
        frame.current = requestAnimationFrame(settleBottom);
      },
      geometry: () => {
        if (!context.current.windowed) return [];
        const current = context.current;
        current.virtualizer.getTotalSize();
        const result: TimelineGeometry[] = [];
        let order = 0;
        for (const row of current.virtualizer.measurementsCache) {
          const id = current.ids[row.index]!;
          // 缺口是独立的逻辑选择项；未挂载时使用该行顶部的估计位置，挂载后以 DOM 覆盖。
          while (order < current.orderedIds.length && current.orderedIds[order] !== id) {
            result.push({
              id: current.orderedIds[order++]!,
              top: row.start,
              bottom: row.start + 24,
            });
          }
          if (current.orderedIds[order] === id) order++;
          result.push({ id, top: row.start, bottom: row.end });
        }
        return result;
      },
    });
    return () => {
      cancel();
      release();
      resize.disconnect();
      if (paddingFrame !== null) cancelAnimationFrame(paddingFrame);
      touching.current = false;
      touchMomentum.current = false;
      scroll.removeEventListener('wheel', interrupt);
      scroll.removeEventListener('touchstart', touchStart, touchOptions);
      scroll.removeEventListener('touchmove', touchMove, touchOptions);
      scroll.removeEventListener('touchend', touchEnd, touchOptions);
      scroll.removeEventListener('touchcancel', touchEnd, touchOptions);
      scroll.removeEventListener('pointerdown', pointerDown);
      scroll.removeEventListener('keydown', keys);
    };
  }, [scope, scrollRef, settleLocation]);

  useLayoutEffect(() => {
    if (!active) {
      touching.current = false;
      touchMomentum.current = false;
      scrollRevision.current++;
      command.current++;
      virtualizer.cancelScroll();
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      settleLocation('cancelled');
    } else if (suspendedAnchor.current && scrollRef.current) {
      restoreReadingPosition(scrollRef.current, suspendedAnchor.current);
      suspendedAnchor.current = undefined;
    }
  }, [active, scope, scrollRef, settleLocation, virtualizer]);

  useLayoutEffect(() => {
    const previous = previousHead.current;
    // 翻页时原首行可能失去时间分隔线。空闲时 ref 已经测量，滚动中则在
    // 本次提交内补测，保留原首行身份直到两条路径都完成，再恢复阅读位置。
    if (active && enabled && previous.scope === scope && previous.key && previous.key !== headKey) {
      const row = virtualizer.elementsCache.get(previous.key);
      const scroll = scrollRef.current;
      if (scroll && row?.isConnected) timelineViewport(scroll)?.measureRows?.([row]);
    }
    previousHead.current = { scope, key: headKey };
  }, [active, enabled, headKey, scope, scrollRef, virtualizer]);

  useLayoutEffect(() => {
    const saved = thresholdAnchor.current;
    thresholdAnchor.current = undefined;
    const scroll = scrollRef.current;
    if (!active || !saved?.anchorId || !scroll) return;
    const revision = scrollRevision.current;
    // 等本次布局的同步提交落地，仍在第一次绘制前按实际正文坐标恢复。
    queueMicrotask(() => {
      if (
        scrollRef.current !== scroll ||
        context.current.scope !== scope ||
        !activeRef.current ||
        scrollRevision.current !== revision
      )
        return;
      const viewport = timelineViewport(scroll);
      if (enabled) viewport?.measureRows?.(virtualizer.elementsCache.values());
      // 切入虚拟列表且处于触摸/惯性暂存态时，virtual-core 已通过 anchorTo:'end' 与 _holdOffset
      // 保持当前阅读行静止；不再写 scrollTop 覆盖暂存偏移或打断触摸惯性。
      if (
        enabled &&
        (virtualizer.getHoldOffset() !== 0 || touching.current || touchMomentum.current)
      ) {
        return;
      }
      restoreReadingPosition(scroll, saved);
    });
  }, [enabled, active, scope, scrollRef, virtualizer]);

  const containerRef = useCallback(
    (node: HTMLDivElement | null) => {
      virtualizer.containerRef(enabled ? node : null);
      if (node && !enabled) {
        node.style.height = '';
        for (const row of node.children) {
          if (row instanceof HTMLElement) row.style.top = '';
        }
      }
    },
    [enabled, virtualizer],
  );

  const pendingScrollMeasurements = useRef(
    new Map<ReturnType<typeof virtualizer.options.getItemKey>, HTMLDivElement>(),
  );
  const detachedRows = useRef(false);
  const previousScopeRef = useRef(scope);
  if (previousScopeRef.current !== scope) {
    // 复用聊天容器切会话时，清空上一个会话遗留的行高缓存与待测队列，防止内存累积和窗口缩放后使用过期行高。
    previousScopeRef.current = scope;
    virtualizer.itemSizeCache.clear();
    pendingScrollMeasurements.current.clear();
    virtualizer.cancelScroll();
  }
  const measureEnvRef = useRef({ enabled, mobileWeb, warmPositions });
  measureEnvRef.current = { enabled, mobileWeb, warmPositions };
  useLayoutEffect(() => {
    if (detachedRows.current) {
      detachedRows.current = false;
      // refs 在 DOM 移除前逐个清空，提交完成后一次性取消离屏行的观察。
      virtualizer.measureElement(null);
    }
    const pending = pendingScrollMeasurements.current;
    if (!pending.size) return;
    // 先读完本次提交的全部高度，再一次 resizeItems 批写，彻底消除逐行强制重排。
    const measurements: [index: number, height: number][] = [];
    for (const [id, element] of pending) {
      if (element.isConnected && virtualizer.elementsCache.get(id) === element) {
        measurements.push([
          virtualizer.indexFromElement(element),
          virtualizer.options.measureElement(element, undefined, virtualizer),
        ]);
      }
    }
    pending.clear();
    if (measurements.length) virtualizer.resizeItems(measurements);
  });

  const measure = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) {
        detachedRows.current = true;
        return;
      }
      deferringRefMeasure.current = true;
      try {
        virtualizer.measureElement(element);
      } finally {
        deferringRefMeasure.current = false;
      }
      if (!element.isConnected) return;
      const index = virtualizer.indexFromElement(element);
      if (index < 0 || index >= virtualizer.options.count) return;
      const id = virtualizer.options.getItemKey(index);
      if (virtualizer.itemSizeCache.has(id)) return;
      const {
        enabled: isWindowed,
        mobileWeb: isMobile,
        warmPositions: warmSet,
      } = measureEnvRef.current;
      const range = virtualizer.range;
      const isProgrammaticScroll = virtualizer.getScrollPhase() !== null;
      if (!virtualizer.isScrolling || isProgrammaticScroll) {
        // 空闲/首屏/程序定位/补页后批量测高：只跳过离屏预热行，所有正式挂载行在同一 useLayoutEffect 一次读高、一次批写，
        // 既避免逐行强制重排，也保证首帧绘制前末行高度已准确落地不跳动。
        if (
          isWindowed &&
          range &&
          warmSet.has(index) &&
          (index < range.startIndex || index > range.endIndex)
        )
          return;
        pendingScrollMeasurements.current.set(id, element);
        return;
      }
      if (!isWindowed || !range) return;
      // 桌面宽窗滚动中 RO 会在绘制前同步交付其余行，仅首行同步入批保锚点；
      // 移动端启用了 useAnimationFrameWithResizeObserver，跳过视口上方行会导致上滑翻页晚一帧集中跳变，
      // 因此将视口内及上方新挂载行一并纳入同帧批测。
      if (
        index > range.endIndex ||
        (!isMobile && index < range.startIndex) ||
        (IS_ELECTRON && !isMobile && index !== range.startIndex)
      )
        return;
      pendingScrollMeasurements.current.set(id, element);
    },
    [virtualizer],
  );

  return {
    enabled,
    prewarmEnabled: canPrewarm,
    virtualizer,
    margin,
    items: virtualItems ?? keys.map((key, index) => ({ key, index, start: 0 })),
    totalSize: enabled ? virtualizer.getTotalSize() : 0,
    measure,
    containerRef,
  };
}
