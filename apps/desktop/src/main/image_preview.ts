import { createHash } from 'node:crypto';
import { imageAnimatedThumbnail, imageThumbnail } from './image_processor';
import {
  ANIMATED_MAX_INTERMEDIATE_PIXELS,
  ANIMATED_PREVIEW_MAX_SIDE,
  ANIMATED_TARGET_MAX_FRAMES,
  ANIMATED_TARGET_OUTPUT_PIXELS,
  type AnimatedPreviewOptions,
} from './image_worker_protocol';

export {
  ANIMATED_MAX_INTERMEDIATE_PIXELS,
  ANIMATED_PREVIEW_MAX_SIDE,
  ANIMATED_TARGET_MAX_FRAMES,
  ANIMATED_TARGET_OUTPUT_PIXELS,
  PREVIEW_MAX_SIDE,
} from './image_worker_protocol';
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_ANIMATED_HARD_MAX_PIXELS = 512 * 1024 * 1024;
const DEFAULT_ANIMATED_HARD_MAX_FRAME_PIXELS = 16 * 1024 * 1024;

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function createBoundedTransformPreviewer(
  options: {
    maxPending?: number;
    maxConcurrent?: number;
    maxCacheEntries?: number;
    maxCacheBytes?: number;
  },
  transform: (input: Uint8Array) => Promise<Buffer>,
) {
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 1));
  const maxCacheEntries = Math.max(1, Math.floor(options.maxCacheEntries ?? 64));
  const maxCacheBytes = Math.max(1, Math.floor(options.maxCacheBytes ?? MAX_CACHE_BYTES));
  const waiting = new Set<() => void>();
  const cache = new Map<string, Buffer>();
  const inFlight = new Map<string, Promise<Buffer>>();
  let cacheBytes = 0;
  let active = 0;
  return async (load: () => Promise<Uint8Array>, signal?: AbortSignal): Promise<Buffer> => {
    signal?.throwIfAborted();
    if (active >= maxConcurrent) {
      if (waiting.size >= (options.maxPending ?? 128)) throw new Error('preview capacity');
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          waiting.delete(start);
          reject(signal?.reason);
        };
        const start = () => {
          waiting.delete(start);
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        waiting.add(start);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    } else active++;
    try {
      signal?.throwIfAborted();
      const input = await load();
      signal?.throwIfAborted();
      if (input.byteLength === 0 || input.byteLength > MAX_INPUT_BYTES)
        throw new Error('preview input size');
      const key = createHash('sha256').update(input).digest('hex');
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      let task = inFlight.get(key);
      if (!task) {
        task = transform(input)
          .then((output) => {
            while (
              cache.size >= maxCacheEntries ||
              cacheBytes + output.byteLength > maxCacheBytes
            ) {
              const oldest = cache.keys().next().value;
              if (oldest === undefined) break;
              cacheBytes -= cache.get(oldest)?.byteLength ?? 0;
              cache.delete(oldest);
            }
            if (output.byteLength <= maxCacheBytes) {
              cache.set(key, output);
              cacheBytes += output.byteLength;
            }
            return output;
          })
          .finally(() => {
            if (inFlight.get(key) === task) inFlight.delete(key);
          });
        void task.catch(() => undefined);
        inFlight.set(key, task);
      }
      return await raceAbort(task, signal);
    } finally {
      const next = waiting.values().next().value;
      if (next) next();
      else active--;
    }
  };
}

/** 在读取原图前排队；缓存与在途解码按内容共享，不能用 CSS 缩放代替像素限制。 */
export function createImagePreviewer(
  options: {
    maxPending?: number;
    maxConcurrent?: number;
    maxPixels?: number;
    preserveAnimation?: boolean;
    maxCacheEntries?: number;
    maxCacheBytes?: number;
  } = {},
) {
  return createBoundedTransformPreviewer(options, (input) =>
    imageThumbnail(
      input,
      options.maxPixels ?? 32 * 1024 * 1024,
      options.preserveAnimation ?? false,
    ),
  );
}

/** 独立的高耗动图轻量转码队列：与静态缩图并发隔离，按内容去重并受限于像素和帧数预算。 */
export function createAnimatedImagePreviewer(
  options: {
    maxPending?: number;
    maxConcurrent?: number;
    maxCacheEntries?: number;
    maxCacheBytes?: number;
  } & Partial<AnimatedPreviewOptions> = {},
) {
  const animatedOptions: AnimatedPreviewOptions = {
    maxPixels: options.maxPixels ?? DEFAULT_ANIMATED_HARD_MAX_PIXELS,
    maxFramePixels: options.maxFramePixels ?? DEFAULT_ANIMATED_HARD_MAX_FRAME_PIXELS,
    maxSide: options.maxSide ?? ANIMATED_PREVIEW_MAX_SIDE,
    maxFrames: options.maxFrames ?? ANIMATED_TARGET_MAX_FRAMES,
    maxOutputPixels: options.maxOutputPixels ?? ANIMATED_TARGET_OUTPUT_PIXELS,
    maxIntermediatePixels: options.maxIntermediatePixels ?? ANIMATED_MAX_INTERMEDIATE_PIXELS,
    quality: options.quality ?? 72,
    effort: options.effort ?? 1,
  };
  return createBoundedTransformPreviewer(
    {
      maxConcurrent: options.maxConcurrent ?? 2,
      maxPending: options.maxPending ?? 32,
      maxCacheEntries: options.maxCacheEntries ?? 32,
      maxCacheBytes: options.maxCacheBytes ?? MAX_CACHE_BYTES,
    },
    (input) => imageAnimatedThumbnail(input, animatedOptions),
  );
}

export const imagePreview = createImagePreviewer();
