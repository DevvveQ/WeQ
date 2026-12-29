/**
 * 聊天时间线动图视口播放治理（按文档共享监听与观察器）。
 *
 * 职责：
 * - 统一监听 `prefers-reduced-motion`、`visibilitychange`、窗口焦点、快速滚动与严格视口相交；
 * - 仅在视口可见、窗口聚焦、非快滚、未开启减少动态且在并发高耗预算内时播放动图，
 *   其余状态切回静态首帧封面（零布局跳动、不反复重拉）；
 * - 维护有界静态首帧缓存与动画来源分级记忆，虚拟列表卸装复挂载后不丢失治理状态。
 */

export type AnimatedMediaTier = 'direct' | 'transcoded' | 'stream';

export const ANIMATED_GOVERNANCE = {
  /** 快速滚动判定阈值（px/ms，约 1200px/s）；普通阅读慢滚不中断动图播放。 */
  fastScrollVelocityPxPerMs: 1.2,
  /** 单次滚动跳变超过该像素即视为快滚。 */
  fastScrollJumpPx: 400,
  /** 快滚停止后的恢复延迟（ms）。 */
  fastScrollSettleMs: 180,
  /** 视口内高耗动图同时播放软上限，悬停或聚焦项优先放行。 */
  maxConcurrentHighCost: 8,
  /** 直通动图升级为高耗治理的字节阈值。 */
  highCostBlobBytes: 256 * 1024,
  /** 直通动图升级为高耗治理的单帧像素阈值。 */
  highCostFramePixels: 160_000,
  /** 本地捕获的静态首帧 LRU 上限。 */
  maxPosterEntries: 128,
  /** 本地静态首帧最大边长。 */
  posterMaxSide: 512,
  /** 已识别动图来源分级记忆上限。 */
  maxAnimatedSourceEntries: 512,
} as const;

export interface AnimatedSourceMeta {
  tier: AnimatedMediaTier;
  blobBytes?: number;
}

const animatedSourceRegistry = new Map<string, AnimatedSourceMeta>();
const posterCache = new Map<string, string>();

export function rememberAnimatedSource(source: string, meta: AnimatedSourceMeta): void {
  if (!source) return;
  animatedSourceRegistry.delete(source);
  animatedSourceRegistry.set(source, meta);
  while (animatedSourceRegistry.size > ANIMATED_GOVERNANCE.maxAnimatedSourceEntries) {
    const oldest = animatedSourceRegistry.keys().next().value;
    if (oldest === undefined) break;
    animatedSourceRegistry.delete(oldest);
  }
}

export function lookupAnimatedSource(source: string | undefined): AnimatedSourceMeta | undefined {
  if (!source) return undefined;
  const hit = animatedSourceRegistry.get(source);
  if (!hit) return undefined;
  animatedSourceRegistry.delete(source);
  animatedSourceRegistry.set(source, hit);
  return hit;
}

export function getCachedPoster(key: string): string | undefined {
  const hit = posterCache.get(key);
  if (!hit) return undefined;
  posterCache.delete(key);
  posterCache.set(key, hit);
  return hit;
}

export function rememberStaticPoster(key: string, posterUrl: string): void {
  if (!key || !posterUrl) return;
  posterCache.delete(key);
  posterCache.set(key, posterUrl);
  while (posterCache.size > ANIMATED_GOVERNANCE.maxPosterEntries) {
    const oldest = posterCache.keys().next().value;
    if (oldest === undefined) break;
    posterCache.delete(oldest);
  }
}

export function clearAnimatedGovernanceCaches(): void {
  animatedSourceRegistry.clear();
  posterCache.clear();
}

export function isHighCostAnimation(input: {
  tier?: AnimatedMediaTier;
  blobBytes?: number;
  width?: number;
  height?: number;
}): boolean {
  if (input.tier === 'transcoded' || input.tier === 'stream') return true;
  if ((input.blobBytes ?? 0) >= ANIMATED_GOVERNANCE.highCostBlobBytes) return true;
  const pixels = (input.width ?? 0) * (input.height ?? 0);
  return pixels >= ANIMATED_GOVERNANCE.highCostFramePixels;
}

function hasWebpAnimationFlag(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 21) return false;
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50 &&
    bytes[12] === 0x56 &&
    bytes[13] === 0x50 &&
    bytes[14] === 0x38 &&
    bytes[15] === 0x58 &&
    ((bytes[20] ?? 0) & 0x02) !== 0
  );
}

function hasApngActl(bytes: Uint8Array): boolean {
  if (
    bytes.byteLength < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  )
    return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    if (type === 'acTL') {
      if (length < 8 || offset + 16 > bytes.byteLength) return false;
      return view.getUint32(offset + 8, false) > 1;
    }
    if (type === 'IDAT' || type === 'IEND') return false;
    const next = offset + 12 + length;
    if (next <= offset || next > bytes.byteLength) return false;
    offset = next;
  }
  return false;
}

function hasGifHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  );
}

/** 从已获取的 Blob 轻量嗅探动图（GIF / 动图 WebP / APNG），静态 WebP/PNG/JPEG 返回 false。 */
export async function sniffAnimatedBlob(blob: Blob): Promise<boolean> {
  const type = blob.type.toLowerCase();
  if (type === 'image/gif' || type === 'image/apng') return true;
  if (type === 'image/jpeg' || type === 'image/bmp' || type === 'image/svg+xml') return false;
  try {
    const headSize = type === 'image/webp' ? 24 : 1024;
    const slice = blob.slice(0, headSize);
    const buffer =
      typeof slice.arrayBuffer === 'function' ? await slice.arrayBuffer() : new ArrayBuffer(0);
    const bytes = new Uint8Array(buffer);
    if (type === 'image/webp') return hasWebpAnimationFlag(bytes);
    if (type === 'image/png') return hasApngActl(bytes);
    return hasGifHeader(bytes) || hasWebpAnimationFlag(bytes) || hasApngActl(bytes);
  } catch {
    return false;
  }
}

/** 为聊天图片缩略图 URL 追加 `poster=1`，让主进程直接返回磁盘缓存的静态首帧。 */
export function posterUrlForChatThumb(src: string | undefined): string | null {
  if (!src) return null;
  try {
    const base = typeof location === 'undefined' ? 'https://weq.invalid' : location.href;
    const url = new URL(src, base);
    const isMediaPic =
      (url.protocol === 'weq-media:' && url.hostname === 'pic') ||
      (url.origin === new URL(base).origin && url.pathname === '/_media/pic');
    if (!isMediaPic) return null;
    if (url.searchParams.get('v') !== 'thumb' || url.searchParams.get('recv') === '1') return null;
    if (url.searchParams.get('poster') === '1') return src;
    url.searchParams.set('poster', '1');
    return src.startsWith('/') ? `${url.pathname}${url.search}` : url.href;
  } catch {
    return null;
  }
}

/** 从已加载的同源/Blob `<img>` 同步截取静态首帧封面，供暂停播放时原地无缝替换。 */
export function captureStaticPoster(key: string, image: HTMLImageElement): string | null {
  const existing = getCachedPoster(key);
  if (existing) return existing;
  const naturalWidth = image.naturalWidth;
  const naturalHeight = image.naturalHeight;
  if (!naturalWidth || !naturalHeight) return null;
  const scale = Math.min(
    1,
    ANIMATED_GOVERNANCE.posterMaxSide / Math.max(naturalWidth, naturalHeight),
  );
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));
  try {
    const canvas = image.ownerDocument.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, width, height);
    let dataUrl = '';
    try {
      dataUrl = canvas.toDataURL('image/webp', 0.82);
    } catch {
      return null;
    }
    if (!dataUrl?.startsWith('data:image/') || dataUrl.length <= 32) {
      try {
        dataUrl = canvas.toDataURL('image/png');
      } catch {
        return null;
      }
    }
    if (!dataUrl?.startsWith('data:image/') || dataUrl.length <= 32) return null;
    rememberStaticPoster(key, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

interface GovernedEntry {
  element: Element;
  highCost: boolean;
  prioritized: boolean;
  inViewport: boolean;
  enteredSeq: number;
  playing: boolean | null;
  onChange: (playing: boolean) => void;
}

interface DocumentGovernor {
  getReducedMotion(): boolean;
  subscribeReducedMotion(listener: () => void): () => void;
  observe(
    element: Element,
    options: { highCost: boolean; prioritized: boolean },
    onChange: (playing: boolean) => void,
  ): {
    update(options: { highCost: boolean; prioritized: boolean }): void;
    dispose(): void;
  };
  /** 供单测/诊断查看当前文档治理状态。 */
  snapshot(): {
    reducedMotion: boolean;
    visible: boolean;
    focused: boolean;
    fastScrolling: boolean;
    registered: number;
    playingHighCost: number;
  };
}

const governors = new WeakMap<Document, DocumentGovernor>();

function createDocumentGovernor(doc: Document): DocumentGovernor {
  const win = doc.defaultView;
  const reducedQuery = win?.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
  let reducedMotion = Boolean(reducedQuery?.matches);
  let visible = doc.visibilityState !== 'hidden';
  let focused = typeof doc.hasFocus === 'function' ? doc.hasFocus() : true;
  let fastScrolling = false;
  let fastScrollTimer: ReturnType<typeof setTimeout> | undefined;
  let enterCounter = 0;

  const entries = new Map<Element, GovernedEntry>();
  const reducedListeners = new Set<() => void>();
  const scrollTrack = new WeakMap<EventTarget, { top: number; at: number }>();

  const recompute = () => {
    const baseAllowed = !reducedMotion && visible && focused;
    const highCostCandidates: GovernedEntry[] = [];

    for (const entry of entries.values()) {
      if (!baseAllowed || !entry.inViewport) {
        if (entry.playing !== false) {
          entry.playing = false;
          entry.onChange(false);
        }
        continue;
      }
      if (!entry.highCost) {
        if (entry.playing !== true) {
          entry.playing = true;
          entry.onChange(true);
        }
        continue;
      }
      if (fastScrolling) {
        if (entry.playing !== false) {
          entry.playing = false;
          entry.onChange(false);
        }
        continue;
      }
      highCostCandidates.push(entry);
    }

    if (highCostCandidates.length > 0) {
      highCostCandidates.sort((a, b) => {
        if (a.prioritized !== b.prioritized) return a.prioritized ? -1 : 1;
        return b.enteredSeq - a.enteredSeq;
      });
      highCostCandidates.forEach((entry, index) => {
        const allow = index < ANIMATED_GOVERNANCE.maxConcurrentHighCost;
        if (entry.playing !== allow) {
          entry.playing = allow;
          entry.onChange(allow);
        }
      });
    }
  };

  const Observer = win?.IntersectionObserver;
  let observer: IntersectionObserver | null = null;
  const ensureObserver = () => {
    if (observer || !Observer) return observer;
    observer = new Observer(
      (ioEntries) => {
        let changed = false;
        for (const ioEntry of ioEntries) {
          const entry = entries.get(ioEntry.target);
          if (!entry) continue;
          if (entry.inViewport !== ioEntry.isIntersecting) {
            entry.inViewport = ioEntry.isIntersecting;
            if (ioEntry.isIntersecting) entry.enteredSeq = ++enterCounter;
            changed = true;
          }
        }
        if (changed) recompute();
      },
      { rootMargin: '0px', threshold: 0 },
    );
    return observer;
  };

  const onReducedChange = () => {
    const next = Boolean(reducedQuery?.matches);
    if (next === reducedMotion) return;
    reducedMotion = next;
    for (const listener of reducedListeners) listener();
    recompute();
  };

  const onVisibilityChange = () => {
    const next = doc.visibilityState !== 'hidden';
    if (next === visible) return;
    visible = next;
    recompute();
  };

  const onFocus = () => {
    if (focused) return;
    focused = true;
    recompute();
  };

  const onBlur = () => {
    if (!focused) return;
    focused = false;
    recompute();
  };

  const onScroll = (event: Event) => {
    const target = event.target;
    if (!target) return;
    const top =
      target === doc
        ? (win?.scrollY ?? doc.documentElement?.scrollTop ?? 0)
        : target instanceof Element
          ? target.scrollTop
          : null;
    if (top === null) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const prev = scrollTrack.get(target);
    scrollTrack.set(target, { top, at: now });
    if (!prev) return;
    const delta = Math.abs(top - prev.top);
    if (delta === 0) return;
    const dt = Math.max(1, now - prev.at);
    const isFast =
      delta >= ANIMATED_GOVERNANCE.fastScrollJumpPx ||
      (dt <= 250 && delta / dt >= ANIMATED_GOVERNANCE.fastScrollVelocityPxPerMs);
    if (!isFast && !fastScrolling) return;
    if (!fastScrolling) {
      fastScrolling = true;
      recompute();
    }
    clearTimeout(fastScrollTimer);
    fastScrollTimer = setTimeout(() => {
      fastScrollTimer = undefined;
      if (!fastScrolling) return;
      fastScrolling = false;
      recompute();
    }, ANIMATED_GOVERNANCE.fastScrollSettleMs);
  };

  reducedQuery?.addEventListener?.('change', onReducedChange);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  win?.addEventListener('focus', onFocus);
  win?.addEventListener('blur', onBlur);
  doc.addEventListener('scroll', onScroll, { capture: true, passive: true });

  const maybeDispose = () => {
    if (entries.size === 0 && observer) {
      observer.disconnect();
      observer = null;
    }
    if (entries.size > 0 || reducedListeners.size > 0) return;
    clearTimeout(fastScrollTimer);
    reducedQuery?.removeEventListener?.('change', onReducedChange);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    win?.removeEventListener('focus', onFocus);
    win?.removeEventListener('blur', onBlur);
    doc.removeEventListener('scroll', onScroll, { capture: true });
    governors.delete(doc);
  };

  return {
    getReducedMotion: () => reducedMotion,
    subscribeReducedMotion(listener) {
      reducedListeners.add(listener);
      return () => {
        reducedListeners.delete(listener);
        maybeDispose();
      };
    },
    observe(element, options, onChange) {
      // 首次 0px 视口回调到达前先按在屏处理，避免已可见动图在首帧误发一次静态 poster 回退请求；
      // 离屏预加载缓冲内的元素会在首个 IntersectionObserver 回调到达时立刻切入暂停态。
      const entry: GovernedEntry = {
        element,
        highCost: options.highCost,
        prioritized: options.prioritized,
        inViewport: true,
        enteredSeq: ++enterCounter,
        playing: null,
        onChange,
      };
      entries.set(element, entry);
      ensureObserver()?.observe(element);
      recompute();
      let disposed = false;
      return {
        update(next) {
          if (disposed) return;
          if (entry.highCost === next.highCost && entry.prioritized === next.prioritized) return;
          entry.highCost = next.highCost;
          entry.prioritized = next.prioritized;
          recompute();
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          entries.delete(element);
          observer?.unobserve?.(element);
          recompute();
          maybeDispose();
        },
      };
    },
    snapshot() {
      let playingHighCost = 0;
      for (const entry of entries.values()) {
        if (entry.highCost && entry.playing) playingHighCost++;
      }
      return {
        reducedMotion,
        visible,
        focused,
        fastScrolling,
        registered: entries.size,
        playingHighCost,
      };
    },
  };
}

export function getAnimatedMediaGovernor(doc: Document): DocumentGovernor {
  let governor = governors.get(doc);
  if (!governor) {
    governor = createDocumentGovernor(doc);
    governors.set(doc, governor);
  }
  return governor;
}
