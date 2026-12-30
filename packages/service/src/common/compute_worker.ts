import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, type TransferListItem } from 'node:worker_threads';
import { OperationError, type OperationDiagnostic } from './operation_error';

export const DEFAULT_COMPUTE_WORKER_IDLE_MS = 20_000;
export const COMPUTE_WORKER_FILENAME = 'computeWorker.mjs';

export interface ComputeWorkerErrorPayload {
  message: string;
  name?: string;
  diagnostic?: OperationDiagnostic;
}

export type ComputeWorkerReply =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: ComputeWorkerErrorPayload };

export type ComputeWorkerPathResolver = () => string | URL | undefined;

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(reason === undefined ? '操作已取消' : String(reason));
  err.name = 'AbortError';
  return err;
}

function reviveWorkerError(payload: ComputeWorkerErrorPayload): Error {
  if (payload.name === 'OperationError') {
    return new OperationError(payload.message, payload.diagnostic);
  }
  const err = new Error(payload.message);
  if (payload.name) err.name = payload.name;
  return err;
}

function currentModuleDir(): string | null {
  try {
    if (import.meta.url.startsWith('file:')) {
      return dirname(fileURLToPath(import.meta.url));
    }
    const parsed = new URL(import.meta.url);
    if (parsed.pathname.startsWith('/@fs/')) {
      return dirname(decodeURIComponent(parsed.pathname.slice('/@fs'.length)));
    }
  } catch {
    // 非标准 URL 时返回 null
  }
  return null;
}

function probeBundledComputeWorkerPath(): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const moduleDir = currentModuleDir();
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, 'out', 'main', COMPUTE_WORKER_FILENAME)] : []),
    ...(moduleDir
      ? [join(moduleDir, COMPUTE_WORKER_FILENAME), join(moduleDir, '..', COMPUTE_WORKER_FILENAME)]
      : []),
  ];
  return candidates.find(
    (candidate) => !/[\\/]app\.asar[\\/]/.test(candidate) && existsSync(candidate),
  );
}

/**
 * 单例按需空闲自毁计算工作线程客户端（`worker_threads`）。
 *
 * 承载主线程 CPU/WASM 密集型任务（QR 解码、ZIP 压缩/解压、聊天与归档导出序列化），
 * 绝不加载 `nt_helper.node` 或 `sharp`。
 * 空闲 15-30 秒（默认 20 秒）后自动终止并 `unref()`，空闲 RSS 为 0。
 */
export class ComputeWorkerClient {
  private worker: Worker | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  private nextSessionId = 1;
  private disposed = false;
  private pathResolver: ComputeWorkerPathResolver | null = null;
  private idleMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly activeSessions = new Set<number>();

  constructor(
    options: { workerPath?: string | URL | ComputeWorkerPathResolver; idleMs?: number } = {},
  ) {
    this.idleMs = options.idleMs ?? DEFAULT_COMPUTE_WORKER_IDLE_MS;
    if (options.workerPath !== undefined) {
      this.configurePath(options.workerPath);
    }
  }

  configurePath(resolver: string | URL | ComputeWorkerPathResolver | null): void {
    if (resolver === null) {
      this.pathResolver = null;
    } else if (typeof resolver === 'function') {
      this.pathResolver = resolver;
    } else {
      const fixed = resolver;
      this.pathResolver = () => fixed;
    }
  }

  setIdleTimeoutMs(ms: number): void {
    this.idleMs = Math.max(10, ms);
    if (this.idleTimer && this.pending.size === 0 && this.activeSessions.size === 0) {
      this.scheduleIdle();
    }
  }

  resolveWorkerPath(): string | URL | undefined {
    if (this.pathResolver) {
      try {
        const resolved = this.pathResolver();
        if (resolved) return resolved;
      } catch {
        // 打包产物尚未就绪（如直接跑 Vitest 源码）时回退探查或进程内执行
      }
    }
    const probed = probeBundledComputeWorkerPath();
    return probed ? pathToFileURL(probed) : undefined;
  }

  isAvailable(): boolean {
    if (this.disposed) return false;
    return this.resolveWorkerPath() !== undefined;
  }

  isRunning(): boolean {
    return this.worker !== null;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdle(): void {
    if (this.pending.size > 0 || this.activeSessions.size > 0 || !this.worker) return;
    this.worker.unref();
    this.clearIdleTimer();
    const target = this.worker;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.activeSessions.size === 0 && this.worker === target) {
        this.worker = null;
        void target.terminate().catch(() => undefined);
      }
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private failAll(target: Worker, error: Error): void {
    if (this.worker !== target) return;
    this.worker = null;
    this.clearIdleTimer();
    this.activeSessions.clear();
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const req of entries) req.reject(error);
  }

  private ensureWorker(): Worker {
    if (this.disposed) throw new Error('主计算线程已关闭');
    this.clearIdleTimer();
    if (this.worker) return this.worker;
    const resolved = this.resolveWorkerPath();
    if (!resolved) throw new Error(`未找到可执行的 ${COMPUTE_WORKER_FILENAME}`);
    const workerPath =
      typeof resolved === 'string' && !resolved.startsWith('file:')
        ? pathToFileURL(resolved)
        : resolved;
    const current = new Worker(workerPath, { execArgv: [] });
    current.unref();
    current.on('message', (reply: ComputeWorkerReply) => {
      if (this.worker !== current) return;
      const req = this.pending.get(reply.id);
      if (!req) return;
      this.pending.delete(reply.id);
      if (reply.ok) req.resolve(reply.value);
      else req.reject(reviveWorkerError(reply.error));
      this.scheduleIdle();
    });
    current.on('error', (error) => {
      this.failAll(current, error instanceof Error ? error : new Error(String(error)));
    });
    current.on('exit', (code) => {
      if (this.worker === current) {
        this.failAll(current, new Error(`主计算线程已退出（${code}）`));
      }
    });
    this.worker = current;
    return current;
  }

  /** 为流式会话分配 ID 并在会话期间保持工作线程存活。 */
  acquireSession(): number {
    const sessionId = this.nextSessionId++;
    this.activeSessions.add(sessionId);
    this.clearIdleTimer();
    return sessionId;
  }

  releaseSession(sessionId: number): void {
    this.activeSessions.delete(sessionId);
    this.scheduleIdle();
  }

  async call<T>(
    op: string,
    payload: unknown,
    options: { signal?: AbortSignal; transferList?: readonly TransferListItem[] } = {},
  ): Promise<T> {
    const { signal, transferList } = options;
    if (signal?.aborted) throw makeAbortError(signal.reason);
    const worker = this.ensureWorker();
    const id = this.nextId++;
    worker.ref();

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pending.delete(id);
        if (this.worker === worker) {
          try {
            worker.postMessage({ op: 'cancel', targetId: id });
          } catch {
            // 线程已关闭时忽略取消通知
          }
        }
        this.scheduleIdle();
        reject(makeAbortError(signal?.reason));
      };

      this.pending.set(id, {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value as T);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        if (transferList && transferList.length > 0) {
          worker.postMessage({ id, op, payload }, transferList);
        } else {
          worker.postMessage({ id, op, payload });
        }
      } catch (error) {
        if (!settled) {
          settled = true;
          cleanup();
          this.pending.delete(id);
          this.scheduleIdle();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    this.activeSessions.clear();
    const target = this.worker;
    this.worker = null;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const req of entries) req.reject(new Error('主计算线程已关闭'));
    if (target) {
      await target.terminate().catch(() => undefined);
    }
  }

  /** 仅用于单测在用例间重置关闭状态。 */
  reset(): void {
    this.disposed = false;
    this.clearIdleTimer();
    this.activeSessions.clear();
    const target = this.worker;
    this.worker = null;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const req of entries) req.reject(new Error('主计算线程已重置'));
    if (target) {
      void target.terminate().catch(() => undefined);
    }
  }
}

const defaultClient = new ComputeWorkerClient();

export function getComputeWorkerClient(): ComputeWorkerClient {
  return defaultClient;
}

export function configureComputeWorkerPath(
  resolver: string | URL | ComputeWorkerPathResolver | null,
): void {
  defaultClient.configurePath(resolver);
}

export async function disposeComputeWorker(): Promise<void> {
  await defaultClient.dispose();
}

export function resetComputeWorkerForTest(): void {
  defaultClient.reset();
  defaultClient.configurePath(null);
  defaultClient.setIdleTimeoutMs(DEFAULT_COMPUTE_WORKER_IDLE_MS);
}
