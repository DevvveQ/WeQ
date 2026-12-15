import { createHash } from 'node:crypto';
import { imageThumbnail } from './image_processor';

export { PREVIEW_MAX_SIDE } from './image_processor';
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;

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
        task = imageThumbnail(
          input,
          options.maxPixels ?? 32 * 1024 * 1024,
          options.preserveAnimation ?? false,
        )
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

export const imagePreview = createImagePreviewer();
