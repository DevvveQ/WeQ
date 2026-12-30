import type { AnimationConfigWithData, AnimationItem } from 'lottie-web';

const MAX_RENDERERS = 6;
const MAX_RESOURCES = 64;
const FRAME_SIZE = 512;
const RENDER_SLICE_MS = 2000;
const FRAME_BUDGET_MS = 8;
const MAX_CACHED_JSON_ENTRIES = 48;
const MAX_CACHED_JSON_BYTES = 12 * 1024 * 1024;

type CachedLottieEntry = {
  data: Record<string, unknown>;
  width: number;
  height: number;
  bytes: number;
};
const jsonCache = new Map<string, CachedLottieEntry>();
let jsonCacheBytes = 0;

/** 仅复制纯 JSON 树，避免 2 秒槽位轮转时反复同步 JSON.parse，同时隔离 lottie-web 就地改写。 */
function cloneJsonValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = cloneJsonValue(value[i]);
    return out as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in src) {
    if (Object.hasOwn(src, key)) out[key] = cloneJsonValue(src[key]);
  }
  return out as T;
}

function readCachedJson(src: string): CachedLottieEntry | undefined {
  const entry = jsonCache.get(src);
  if (!entry) return undefined;
  jsonCache.delete(src);
  jsonCache.set(src, entry);
  return entry;
}

function rememberCachedJson(
  src: string,
  data: Record<string, unknown>,
  bytes: number,
  width: number,
  height: number,
): void {
  if (bytes <= 0 || bytes > MAX_CACHED_JSON_BYTES) return;
  const previous = jsonCache.get(src);
  if (previous) {
    jsonCacheBytes -= previous.bytes;
    jsonCache.delete(src);
  }
  while (
    jsonCache.size >= MAX_CACHED_JSON_ENTRIES ||
    jsonCacheBytes + bytes > MAX_CACHED_JSON_BYTES
  ) {
    const oldest = jsonCache.keys().next().value;
    if (oldest === undefined) break;
    jsonCacheBytes -= jsonCache.get(oldest)?.bytes ?? 0;
    jsonCache.delete(oldest);
  }
  jsonCache.set(src, { data, width, height, bytes });
  jsonCacheBytes += bytes;
}

/** 仅用于测试重置内存 Lottie JSON 缓存。 */
export function clearFaceLottieCache(): void {
  jsonCache.clear();
  jsonCacheBytes = 0;
}

type Viewer = {
  canvas: HTMLCanvasElement;
  frame: number;
  loop: boolean;
  onLoad(width: number, height: number): void;
  onFrame(frame: number): void;
  onFirstFrame?(): void;
  onComplete(): void;
  onError(): void;
};

type Subscription = Viewer & {
  context: CanvasRenderingContext2D;
  timestamp?: number;
  drawnFrame?: number;
  notifiedFirstFrame?: boolean;
};

type Clip = {
  src: string;
  viewers: Set<Subscription>;
  controller: AbortController;
  started: boolean;
  ready: boolean;
  drawnOnce: boolean;
  readyAt?: number;
  width?: number;
  height?: number;
  canvas?: HTMLCanvasElement;
  animation?: AnimationItem;
};

const pools = new WeakMap<Document, ReturnType<typeof createPool>>();
let player: Promise<typeof import('lottie-web/build/player/lottie_light_canvas')> | undefined;

/** 同一资源只展开一份 Lottie，按各消息的独立帧号绘制到轻量画布。 */
export function subscribeFaceLottie(src: string, viewer: Viewer): () => void {
  const document = viewer.canvas.ownerDocument;
  let pool = pools.get(document);
  if (!pool) {
    pool = createPool(document);
    pools.set(document, pool);
  }
  return pool.subscribe(src, viewer);
}

function createPool(document: Document) {
  const window = document.defaultView!;
  const clips = new Map<string, Clip>();
  let active = 0;
  let nextClip = 0;
  let frameRequest: number | undefined;

  const requestFrame = () => {
    if (frameRequest === undefined && [...clips.values()].some((clip) => clip.ready))
      frameRequest = window.requestAnimationFrame(render);
  };

  const dispose = (clip: Clip) => {
    if (clips.get(clip.src) !== clip) return;
    clips.delete(clip.src);
    clip.controller.abort();
    clip.animation?.destroy();
    clip.animation = undefined;
    if (clip.canvas) clip.canvas.width = clip.canvas.height = 0;
    clip.canvas = undefined;
    if (clip.started) active--;
    if (!clips.size && frameRequest !== undefined) {
      window.cancelAnimationFrame(frameRequest);
      frameRequest = undefined;
    }
    pump();
  };

  const fail = (clip: Clip) => {
    const viewers = [...clip.viewers];
    clip.viewers.clear();
    dispose(clip);
    for (const viewer of viewers) viewer.onError();
  };

  function render(timestamp: number) {
    frameRequest = undefined;
    let rotations = 0;
    let uninitializedWaiting = 0;
    for (const clip of clips.values()) {
      if (clip.started) continue;
      rotations++;
      if ([...clip.viewers].some((viewer) => viewer.drawnFrame === undefined))
        uninitializedWaiting++;
    }
    const readyClips = [...clips.values()].filter((clip) => clip.ready);
    const started = performance.now();
    let visited = 0;
    while (visited < readyClips.length) {
      const clip = readyClips[nextClip % readyClips.length]!;
      nextClip++;
      visited++;
      const animation = clip.animation;
      if (!clip.ready || !animation || !clip.canvas) continue;
      clip.readyAt ??= timestamp;
      const frames = Math.max(1, animation.totalFrames);
      const groups = new Map<number, Subscription[]>();
      for (const viewer of clip.viewers) {
        const elapsed = viewer.timestamp === undefined ? 0 : timestamp - viewer.timestamp;
        viewer.timestamp = timestamp;
        viewer.frame += (elapsed * animation.frameRate) / 1000;
        if (viewer.loop) viewer.frame %= frames;
        const frame = Math.min(frames - 1, Math.floor(viewer.frame));
        const group = groups.get(frame) ?? [];
        group.push(viewer);
        groups.set(frame, group);
      }
      try {
        for (const [frame, viewers] of groups) {
          if (viewers.some((viewer) => viewer.drawnFrame !== frame)) {
            animation.goToAndStop(frame, true);
            for (const viewer of viewers) {
              if (viewer.drawnFrame === frame) continue;
              const { canvas, context } = viewer;
              context.clearRect(0, 0, canvas.width, canvas.height);
              const scale = Math.min(
                canvas.width / clip.canvas.width,
                canvas.height / clip.canvas.height,
              );
              const width = clip.canvas.width * scale;
              const height = clip.canvas.height * scale;
              context.drawImage(
                clip.canvas,
                (canvas.width - width) / 2,
                (canvas.height - height) / 2,
                width,
                height,
              );
              viewer.drawnFrame = frame;
              clip.drawnOnce = true;
              if (!viewer.notifiedFirstFrame) {
                viewer.notifiedFirstFrame = true;
                viewer.onFirstFrame?.();
              }
            }
          }
          for (const viewer of viewers) {
            viewer.onFrame(viewer.frame);
            if (!viewer.loop && viewer.frame >= frames) {
              clip.viewers.delete(viewer);
              viewer.onComplete();
            }
          }
        }
      } catch {
        fail(clip);
      }
      const shouldYieldForFirstFrame = clip.drawnOnce && uninitializedWaiting > 0;
      const shouldYieldForRotation = timestamp - clip.readyAt >= RENDER_SLICE_MS && rotations > 0;
      if (!clip.viewers.size) dispose(clip);
      else if (shouldYieldForFirstFrame || shouldYieldForRotation) {
        // 资源种类超过槽位时轮转：有未出首帧的排队表情时立即让出，避免硬等 2 秒白屏；
        // 其余情况按 2 秒时间片轮播，切回时复用内存 JSON 缓存不再重复 fetch。
        clip.animation?.destroy();
        clip.animation = undefined;
        if (clip.canvas) clip.canvas.width = clip.canvas.height = 0;
        clip.canvas = undefined;
        clip.ready = clip.started = false;
        clip.readyAt = undefined;
        for (const viewer of clip.viewers) viewer.timestamp = undefined;
        clips.delete(clip.src);
        clips.set(clip.src, clip);
        active--;
        rotations--;
        if (shouldYieldForFirstFrame) uninitializedWaiting--;
        pump();
      }
      // 多种重动画轮流绘制，给输入和滚动留出任务间隙，进度仍按真实时间推进。
      if (performance.now() - started >= FRAME_BUDGET_MS) break;
    }
    requestFrame();
  }

  async function load(clip: Clip) {
    const { signal } = clip.controller;
    try {
      player ??= import('lottie-web/build/player/lottie_light_canvas');
      const cached = readCachedJson(clip.src);
      let lottie: typeof import('lottie-web/build/player/lottie_light_canvas')['default'];
      let data: Record<string, unknown>;
      let width: number;
      let height: number;
      if (cached) {
        ({ default: lottie } = await player);
        if (signal.aborted) return;
        data = cloneJsonValue(cached.data);
        width = cached.width;
        height = cached.height;
      } else {
        const [{ default: loadedPlayer }, response] = await Promise.all([
          player,
          fetch(clip.src, { signal }),
        ]);
        if (!response.ok) throw new Error(`lottie fetch ${response.status}`);
        lottie = loadedPlayer;
        const text = await response.text();
        if (signal.aborted) return;
        const parsed = JSON.parse(text) as Record<string, unknown>;
        width = Number(parsed.w);
        height = Number(parsed.h);
        if (!(width > 0 && height > 0 && Number.isFinite(width + height)))
          throw new Error('Invalid Lottie dimensions');
        rememberCachedJson(clip.src, parsed, text.length * 2, width, height);
        data = cloneJsonValue(parsed);
      }
      clip.width = width;
      clip.height = height;
      for (const viewer of clip.viewers) viewer.onLoad(width, height);
      const canvas = document.createElement('canvas');
      const size = Math.min(
        FRAME_SIZE,
        Math.max(
          ...[...clip.viewers].map((viewer) => Math.max(viewer.canvas.width, viewer.canvas.height)),
        ),
      );
      canvas.width = Math.max(1, Math.round((size * width) / Math.max(width, height)));
      canvas.height = Math.max(1, Math.round((size * height) / Math.max(width, height)));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas 2D unavailable');
      clip.canvas = canvas;
      // Lottie 支持直接传入外部 context，此模式无需 container，声明仍将它列为必填。
      const animation = lottie.loadAnimation({
        renderer: 'canvas',
        autoplay: false,
        loop: false,
        animationData: data as unknown,
        // QQ 的结果片段使用轨道遮罩，需要先建立被引用的图层。
        rendererSettings: { context, dpr: 1 },
      } as AnimationConfigWithData<'canvas'>);
      clip.animation = animation;
      animation.setSubframe(false);
      const ready = () => {
        if (signal.aborted) return;
        clip.ready = true;
        requestFrame();
      };
      animation.addEventListener('DOMLoaded', ready);
      animation.addEventListener('data_failed', () => fail(clip));
      animation.addEventListener('error', () => fail(clip));
      if (animation.isLoaded) ready();
    } catch {
      if (!signal.aborted) fail(clip);
    }
  }

  function pump() {
    // 尚未画出首帧的排队资源优先拿槽，让同屏所有大表情尽快首帧上屏。
    const candidates = [...clips.values()].filter((clip) => !clip.started);
    candidates.sort((a, b) => {
      const aNeedsFirst = [...a.viewers].some((v) => v.drawnFrame === undefined) ? 0 : 1;
      const bNeedsFirst = [...b.viewers].some((v) => v.drawnFrame === undefined) ? 0 : 1;
      return aNeedsFirst - bNeedsFirst;
    });
    for (const clip of candidates) {
      if (active >= MAX_RENDERERS) break;
      clip.started = true;
      active++;
      void load(clip);
    }
  }

  return {
    subscribe(src: string, viewer: Viewer) {
      const context = viewer.canvas.getContext('2d');
      if (!context || (!clips.has(src) && clips.size >= MAX_RESOURCES)) {
        viewer.onError();
        return () => {};
      }
      let clip = clips.get(src);
      if (!clip) {
        const cached = readCachedJson(src);
        clip = {
          src,
          viewers: new Set(),
          controller: new AbortController(),
          started: false,
          ready: false,
          drawnOnce: false,
          width: cached?.width,
          height: cached?.height,
        };
        clips.set(src, clip);
      }
      const subscription: Subscription = { ...viewer, context };
      clip.viewers.add(subscription);
      if (clip.width && clip.height) subscription.onLoad(clip.width, clip.height);
      const size = Math.min(FRAME_SIZE, Math.max(viewer.canvas.width, viewer.canvas.height));
      if (clip.canvas && clip.animation && size > Math.max(clip.canvas.width, clip.canvas.height)) {
        const scale = size / Math.max(clip.canvas.width, clip.canvas.height);
        clip.animation.resize(
          Math.max(1, Math.round(clip.canvas.width * scale)),
          Math.max(1, Math.round(clip.canvas.height * scale)),
        );
        for (const current of clip.viewers) current.drawnFrame = undefined;
      }
      pump();
      requestFrame();
      return () => {
        clip.viewers.delete(subscription);
        if (!clip.viewers.size) dispose(clip);
      };
    },
  };
}
