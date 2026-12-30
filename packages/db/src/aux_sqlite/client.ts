import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, type TransferListItem } from 'node:worker_threads';
import type { StorageOptimizationListener } from '../storage_optimization';
import { deserializeWorkerError, type AuxWorkerMessage, type AuxWorkerRequest } from './protocol';

const IDLE_TERMINATE_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
const BUNDLED_WORKER_NAME = 'auxSqliteWorker.mjs';

/** 源码/Vitest 环境直跑 `.ts` worker 时为 Node 原生 strip-types 补齐无后缀相对 `.ts` 解析。 */
const TS_EXTENSION_HOOK_URL =
  'data:text/javascript,' +
  encodeURIComponent(`
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\\.[cm]?[jt]s$/i.test(specifier) &&
        context.parentURL
      ) {
        const tsUrl = new URL(specifier + '.ts', context.parentURL);
        if (existsSync(fileURLToPath(tsUrl))) return nextResolve(tsUrl.href, context);
        const indexUrl = new URL(specifier + '/index.ts', context.parentURL);
        if (existsSync(fileURLToPath(indexUrl))) return nextResolve(indexUrl.href, context);
      }
      throw error;
    }
  },
});
`);

function moduleDirOf(metaUrl: string): string | null {
  try {
    if (metaUrl.startsWith('file:')) {
      return dirname(fileURLToPath(metaUrl));
    }
    const parsed = new URL(metaUrl);
    if (parsed.pathname.startsWith('/@fs/')) {
      return dirname(decodeURIComponent(parsed.pathname.slice('/@fs'.length)));
    }
  } catch {
    // 非标准 URL 返回 null
  }
  return null;
}

export interface AuxSqliteCallOptions {
  onEvent?: StorageOptimizationListener;
  signal?: AbortSignal;
  transferList?: TransferListItem[];
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  onEvent?: StorageOptimizationListener;
}

let configuredBundledPath: string | URL | undefined;
let registeredSourceEntry: string | URL | undefined;
const registeredSearchDirs: string[] = [];

/** 显式配置打包后的 `auxSqliteWorker.mjs` 路径（Electron 主进程 / Web 服务启动时调用）。 */
export function configureAuxSqliteWorkerPath(workerPath: string | URL | undefined): void {
  configuredBundledPath = workerPath;
}

/**
 * 注册源码期（开发 / Vitest）完整 worker 入口（含桌面端扩展处理器）与打包产物探测目录。
 * 在打包环境下仍优先解析相邻的 `auxSqliteWorker.mjs`。
 */
export function registerAuxSqliteWorkerSource(
  sourceEntry: string | URL,
  bundledSearchDir?: string,
): void {
  registeredSourceEntry = sourceEntry;
  if (bundledSearchDir && !registeredSearchDirs.includes(bundledSearchDir)) {
    registeredSearchDirs.push(bundledSearchDir);
  }
}

const SOURCE_EXEC_ARGV = ['--import', TS_EXTENSION_HOOK_URL];

export function resolveAuxSqliteWorkerSpec(): {
  workerPath: string | URL;
  execArgv: string[];
  kind: 'bundled' | 'source';
} {
  if (configuredBundledPath) {
    const raw =
      typeof configuredBundledPath === 'string'
        ? configuredBundledPath
        : configuredBundledPath.pathname;
    const isTs = raw.endsWith('.ts');
    return {
      workerPath: configuredBundledPath,
      execArgv: isTs ? SOURCE_EXEC_ARGV : [],
      kind: isTs ? 'source' : 'bundled',
    };
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const selfDir = moduleDirOf(import.meta.url);
  const candidates: string[] = [];
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'out', 'main', BUNDLED_WORKER_NAME));
  }
  for (const dir of registeredSearchDirs) {
    candidates.push(join(dir, BUNDLED_WORKER_NAME), join(dir, '..', BUNDLED_WORKER_NAME));
  }
  if (selfDir) {
    candidates.push(join(selfDir, BUNDLED_WORKER_NAME), join(selfDir, '..', BUNDLED_WORKER_NAME));
  }
  const bundled = candidates.find(
    (candidate) => !/[\\/]app\.asar[\\/]/.test(candidate) && existsSync(candidate),
  );
  if (bundled) {
    return { workerPath: pathToFileURL(bundled), execArgv: [], kind: 'bundled' };
  }
  if (registeredSourceEntry) {
    const workerPath =
      typeof registeredSourceEntry === 'string' && !registeredSourceEntry.startsWith('file:')
        ? pathToFileURL(registeredSourceEntry)
        : registeredSourceEntry;
    return {
      workerPath,
      execArgv: SOURCE_EXEC_ARGV,
      kind: 'source',
    };
  }
  if (selfDir) {
    return {
      workerPath: pathToFileURL(join(selfDir, 'worker_entry.ts')),
      execArgv: SOURCE_EXEC_ARGV,
      kind: 'source',
    };
  }
  return {
    workerPath: new URL('./worker_entry.ts', import.meta.url),
    execArgv: SOURCE_EXEC_ARGV,
    kind: 'source',
  };
}

/**
 * 单个共享的 WeQ 重型辅助 SQLite + zstd Worker 客户端。
 *
 * - 同一进程内复用单一 `worker_threads` 线程，所有辅助库按文件路径单写者持有；
 * - 无在途请求时立即 `unref()`，不阻塞 Node/Electron/Vitest 退出；
 * - 无在途请求且无已打开句柄时在空闲 30 秒后自动回收线程释放 RSS；
 * - 异常退出时自动拒绝在途请求并在下次调用时重建健康线程。
 */
export class AuxSqliteWorkerClient {
  private readonly idleTerminateMs: number;
  private worker: Worker | null = null;
  private activeSpecKey: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly openHandles = new Set<string>();
  private workerOpenHandles = 0;
  private shuttingDown: Promise<void> | null = null;

  constructor(idleTerminateMs = IDLE_TERMINATE_MS) {
    this.idleTerminateMs = idleTerminateMs;
  }

  isRunning(): boolean {
    return this.worker !== null;
  }

  openHandleCount(): number {
    return Math.max(this.openHandles.size, this.workerOpenHandles);
  }

  trackHandle(key: string): void {
    this.openHandles.add(key);
    this.clearIdleTimer();
  }

  untrackHandle(key: string): void {
    this.openHandles.delete(key);
    this.scheduleIdle();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdle(): void {
    if (!this.worker || this.pending.size > 0) return;
    this.worker.unref();
    if (this.openHandles.size > 0 || this.workerOpenHandles > 0) {
      this.clearIdleTimer();
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (
        this.pending.size === 0 &&
        this.openHandles.size === 0 &&
        this.workerOpenHandles === 0 &&
        this.worker
      ) {
        const target = this.worker;
        this.worker = null;
        this.activeSpecKey = null;
        this.workerOpenHandles = 0;
        void target.terminate();
      }
    }, this.idleTerminateMs);
    this.idleTimer.unref();
  }

  private spawnWorker(spec: ReturnType<typeof resolveAuxSqliteWorkerSpec>): Worker {
    const worker = new Worker(spec.workerPath, { execArgv: spec.execArgv });
    worker.unref();
    worker.on('message', (msg: AuxWorkerMessage) => {
      const req = this.pending.get(msg.id);
      if (!req) return;
      if (msg.kind === 'event') {
        try {
          req.onEvent?.(msg.event);
        } catch {
          /* 回调异常不影响工作线程协议状态 */
        }
        return;
      }
      if (this.worker === worker && typeof msg.openHandles === 'number') {
        this.workerOpenHandles = msg.openHandles;
      }
      this.pending.delete(msg.id);
      if (msg.error !== undefined) {
        req.reject(deserializeWorkerError(msg));
      } else {
        req.resolve(msg.value);
      }
      this.scheduleIdle();
    });
    const failAll = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.activeSpecKey = null;
      this.workerOpenHandles = 0;
      this.clearIdleTimer();
      this.openHandles.clear();
      const entries = [...this.pending.values()];
      this.pending.clear();
      for (const req of entries) req.reject(error);
    };
    worker.on('error', (error) => {
      failAll(error instanceof Error ? error : new Error(String(error)));
    });
    worker.on('exit', (code) => {
      failAll(new Error(`WeQ 辅助 SQLite 工作线程异常退出（code=${code}）`));
    });
    this.worker = worker;
    this.activeSpecKey = String(spec.workerPath);
    this.workerOpenHandles = 0;
    return worker;
  }

  private ensureWorker(): Worker {
    this.clearIdleTimer();
    const spec = resolveAuxSqliteWorkerSpec();
    const specKey = String(spec.workerPath);
    if (this.worker) {
      // 测试场景可能先加载 @weq/db 入口、后动态引入桌面端入口；空闲无句柄时平滑切换至完整入口。
      if (
        this.activeSpecKey !== specKey &&
        this.pending.size === 0 &&
        this.openHandles.size === 0 &&
        this.workerOpenHandles === 0
      ) {
        const previous = this.worker;
        this.worker = null;
        this.activeSpecKey = null;
        this.workerOpenHandles = 0;
        void previous.terminate();
      } else {
        return this.worker;
      }
    }
    return this.spawnWorker(spec);
  }

  async call<T>(op: string, payload?: unknown, options?: AuxSqliteCallOptions): Promise<T> {
    options?.signal?.throwIfAborted();
    if (this.shuttingDown) {
      await this.shuttingDown;
      options?.signal?.throwIfAborted();
    }
    const worker = this.ensureWorker();
    const id = this.nextId++;
    worker.ref();
    const request: AuxWorkerRequest = { id, op, payload };
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        onEvent: options?.onEvent,
      });
      try {
        worker.postMessage(request, options?.transferList);
      } catch (error) {
        this.pending.delete(id);
        this.scheduleIdle();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    const signal = options?.signal;
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new Error('操作已取消'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          cleanup();
          reject(error);
        },
      );
    });
  }

  /** 等待已投递给工作线程的在途操作（含异步 close）全部落盘完成。 */
  async flush(): Promise<void> {
    if (!this.worker) return;
    await this.call('aux:ping');
  }

  /** 优雅关闭所有已打开的辅助 SQLite 句柄并终止共享工作线程。 */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) return this.shuttingDown;
    const worker = this.worker;
    if (!worker) {
      this.clearIdleTimer();
      this.openHandles.clear();
      this.workerOpenHandles = 0;
      return;
    }
    this.shuttingDown = (async () => {
      this.clearIdleTimer();
      const id = this.nextId++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          new Promise<void>((resolve) => {
            this.pending.set(id, {
              resolve: () => resolve(),
              reject: () => resolve(),
            });
            try {
              worker.postMessage({ id, op: 'aux:shutdown', payload: undefined });
            } catch {
              this.pending.delete(id);
              resolve();
            }
          }),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (this.worker === worker) {
          this.worker = null;
          this.activeSpecKey = null;
        }
        this.openHandles.clear();
        this.workerOpenHandles = 0;
        const remaining = [...this.pending.values()];
        this.pending.clear();
        for (const req of remaining) req.reject(new Error('WeQ 辅助 SQLite 工作线程已关闭'));
        try {
          await worker.terminate();
        } catch {
          /* ignore */
        }
      }
    })().finally(() => {
      this.shuttingDown = null;
    });
    return this.shuttingDown;
  }
}

let sharedClient: AuxSqliteWorkerClient | undefined;

export function getAuxSqliteWorkerClient(): AuxSqliteWorkerClient {
  sharedClient ??= new AuxSqliteWorkerClient();
  return sharedClient;
}

export function shutdownAuxSqliteWorker(): Promise<void> {
  return sharedClient ? sharedClient.shutdown() : Promise.resolve();
}
