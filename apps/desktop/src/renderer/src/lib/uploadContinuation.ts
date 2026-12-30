import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const HASH_SLICE_BYTES = 1024 * 1024;

type UploadReceipt = {
  id: string;
  name: string;
  size: number;
  lastModified: number;
  updatedAt: number;
};

export type HashWorkerFactory = () => Worker;

export function readUploadReceipt(key: string) {
  try {
    const received = JSON.parse(localStorage.getItem(key) ?? 'null') as UploadReceipt | null;
    if (
      received &&
      /^[a-f0-9-]{36}$/i.test(received.id) &&
      Date.now() - received.updatedAt <= 30 * 60_000
    )
      return received;
    if (received) forgetUpload(key);
  } catch {
    /* 未保留本设备的传输记录。 */
  }
}

export function rememberUpload(
  key: string,
  id: string,
  file: Pick<File, 'name' | 'size' | 'lastModified'>,
) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) return false;
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        id,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified,
        updatedAt: Date.now(),
      } satisfies UploadReceipt),
    );
    return true;
  } catch {
    return false;
  }
}

export function forgetUpload(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* 暂存仍随服务器到期回收。 */
  }
}

export function sameUploadFile(receipt: UploadReceipt, file: File) {
  return (
    receipt.name === file.name &&
    receipt.size === file.size &&
    receipt.lastModified === file.lastModified
  );
}

async function hashUploadFallback(
  source: Blob | Uint8Array,
  length: number | undefined,
  current?: () => void,
  signal?: AbortSignal,
): Promise<string> {
  const hash = sha256.create();
  if (source instanceof Uint8Array) {
    const targetLength =
      length === undefined ? source.byteLength : Math.max(0, Math.min(length, source.byteLength));
    for (let offset = 0; offset < targetLength; offset += HASH_SLICE_BYTES) {
      signal?.throwIfAborted();
      current?.();
      hash.update(source.subarray(offset, Math.min(offset + HASH_SLICE_BYTES, targetLength)));
    }
  } else {
    const targetLength =
      length === undefined ? source.size : Math.max(0, Math.min(length, source.size));
    for (let offset = 0; offset < targetLength; offset += HASH_SLICE_BYTES) {
      signal?.throwIfAborted();
      current?.();
      const bytes = await source
        .slice(offset, Math.min(offset + HASH_SLICE_BYTES, targetLength))
        .arrayBuffer();
      hash.update(new Uint8Array(bytes));
    }
  }
  signal?.throwIfAborted();
  current?.();
  return bytesToHex(hash.digest());
}

/**
 * 按需拉起一次性 Web Worker 流式计算 SHA-256（File/Blob 零拷贝结构化传递），
 * 算完或中止后立即 `terminate()`，不常驻后台线程；无 Worker 环境回退分片异步计算。
 */
export async function hashUploadSource(
  source: Blob | Uint8Array,
  length?: number,
  options?: {
    current?: () => void;
    signal?: AbortSignal;
    createWorker?: HashWorkerFactory;
  },
): Promise<string> {
  const { current, signal, createWorker } = options ?? {};
  signal?.throwIfAborted();
  current?.();

  let worker: Worker | undefined;
  if (createWorker || typeof Worker === 'function') {
    try {
      worker = createWorker
        ? createWorker()
        : new Worker(new URL('./uploadHash.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      worker = undefined;
    }
  }

  if (!worker) {
    return hashUploadFallback(source, length, current, signal);
  }

  const activeWorker = worker;
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      activeWorker.removeEventListener('message', onMessage);
      activeWorker.removeEventListener('error', onError);
      activeWorker.removeEventListener('messageerror', onMessageError);
      try {
        activeWorker.terminate();
      } catch {
        /* ignore terminate failure */
      }
      fn();
    };
    const onAbort = () => {
      finish(() => reject(signal?.reason ?? new DOMException('已取消哈希计算', 'AbortError')));
    };
    const onMessage = (
      event: MessageEvent<{ id: number; ok: boolean; hex?: string; error?: string }>,
    ) => {
      const payload = event.data;
      if (payload?.id !== 1) return;
      if (payload.ok && typeof payload.hex === 'string') {
        finish(() => {
          try {
            signal?.throwIfAborted();
            current?.();
            resolve(payload.hex!);
          } catch (error) {
            reject(error);
          }
        });
      } else {
        finish(() => reject(new Error(payload.error || '文件哈希计算失败')));
      }
    };
    const onError = (event: Event) => {
      const message = 'message' in event && typeof event.message === 'string' ? event.message : '';
      finish(() => reject(new Error(message || '文件哈希 Worker 异常')));
    };
    const onMessageError = () => {
      finish(() => reject(new Error('文件哈希消息解码失败')));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    activeWorker.addEventListener('message', onMessage);
    activeWorker.addEventListener('error', onError);
    activeWorker.addEventListener('messageerror', onMessageError);
    try {
      activeWorker.postMessage({ id: 1, source, length });
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

export async function uploadPrefixHash(
  file: Blob,
  length: number,
  current: () => void,
  signal?: AbortSignal,
  createWorker?: HashWorkerFactory,
) {
  return hashUploadSource(file, length, { current, signal, createWorker });
}
