import { readFileSync } from 'node:fs';
import { writeFileAtomicSync } from './atomic_write';
import { getLogger, logErrorContext, type Logger } from './logger';

/** 启动低优先级自动在线任务的默认稳定窗延迟（毫秒）。 */
export const DEFAULT_STARTUP_STABILITY_WINDOW_MS = 25_000;

export interface AutoOnlineCooldownStoreOptions {
  filePath?: string;
  uin: string;
  now?: () => number;
}

interface PersistedCooldownState {
  version: 1;
  uin: string;
  pid: number;
  tasks: Record<string, number>;
}

function isValidPid(pid: number): boolean {
  return typeof pid === 'number' && Number.isFinite(pid) && pid > 0;
}

function parsePersistedState(
  raw: string,
  expectedUin: string,
): { pid: number; tasks: Record<string, number> } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || record.uin !== expectedUin) return null;
  if (typeof record.pid !== 'number' || !Number.isFinite(record.pid) || record.pid < 0) {
    return null;
  }
  if (!record.tasks || typeof record.tasks !== 'object' || Array.isArray(record.tasks)) {
    return null;
  }
  const tasks: Record<string, number> = {};
  for (const [key, value] of Object.entries(record.tasks as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      tasks[key] = value;
    }
  }
  return { pid: Math.floor(record.pid), tasks };
}

/**
 * 账号级自动在线任务冷却记录表。
 *
 * 磁盘仅存 `{ version: 1, uin, pid, tasks }`（任务名 → 最近执行时间戳），
 * 严禁存放任何凭据、token 或 cookie。同 QQ 进程重启 WeQ 时跨进程复用冷却；
 * QQ 重启换 `pid` 后自动清空旧记录并重置。
 */
export class AutoOnlineCooldownStore {
  private readonly filePath?: string;
  private readonly uin: string;
  private readonly now: () => number;
  private readonly logger: Logger;
  private pid = 0;
  private tasks: Record<string, number> = {};

  constructor(options: AutoOnlineCooldownStoreOptions) {
    this.filePath = options.filePath;
    this.uin = options.uin;
    this.now = options.now ?? (() => Date.now());
    this.logger = getLogger().child({ scope: 'auto-online-cooldown', accountUin: this.uin });
    this.load();
  }

  isCoolingDown(pid: number, task: string, cooldownMs: number): boolean {
    return this.remainingCooldownMs(pid, task, cooldownMs) > 0;
  }

  remainingCooldownMs(pid: number, task: string, cooldownMs: number): number {
    if (!isValidPid(pid) || !task) return 0;
    this.syncPid(pid);
    if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return 0;
    const lastAt = this.tasks[task];
    if (lastAt === undefined) return 0;
    const elapsed = this.now() - lastAt;
    if (elapsed < 0 || elapsed >= cooldownMs) return 0;
    return cooldownMs - elapsed;
  }

  record(pid: number, task: string): void {
    if (!isValidPid(pid) || !task) return;
    this.syncPid(pid);
    this.tasks[task] = this.now();
    this.persist();
  }

  clear(task?: string): void {
    if (task !== undefined) {
      if (!Object.hasOwn(this.tasks, task)) return;
      delete this.tasks[task];
      this.persist();
      return;
    }
    this.tasks = {};
    this.persist();
  }

  resetForPid(pid: number): void {
    this.pid = isValidPid(pid) ? Math.floor(pid) : 0;
    this.tasks = {};
    this.persist();
  }

  private syncPid(pid: number): void {
    const normalized = Math.floor(pid);
    if (this.pid === normalized) return;
    const hadPrevious = this.pid !== 0 || Object.keys(this.tasks).length > 0;
    this.pid = normalized;
    this.tasks = {};
    if (hadPrevious) this.persist();
  }

  private load(): void {
    if (!this.filePath) return;
    try {
      const raw = readFileSync(this.filePath, 'utf-8');
      const state = parsePersistedState(raw, this.uin);
      if (state) {
        this.pid = state.pid;
        this.tasks = state.tasks;
      }
    } catch {
      // 文件不存在、损坏或无权限时静默退回干净内存态。
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const payload: PersistedCooldownState = {
      version: 1,
      uin: this.uin,
      pid: this.pid,
      tasks: { ...this.tasks },
    };
    try {
      writeFileAtomicSync(this.filePath, JSON.stringify(payload));
    } catch (error) {
      this.logger.debug('自动在线冷却状态落盘失败，已忽略', {
        event: 'auto-online-cooldown-persist-failed',
        ...logErrorContext(error),
      });
    }
  }
}

/**
 * 启动稳定窗调度器：把低优先级启动自动任务延后到稳定窗后再执行。
 *
 * 定时器均调用 `.unref()`，不会阻止进程退出；同 key 重调度自动覆盖旧定时器。
 */
export class StabilityWindowScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly logger: Logger;

  constructor() {
    this.logger = getLogger().child({ scope: 'stability-window-scheduler' });
  }

  schedule(key: string, delayMs: number, run: () => void | Promise<void>): void {
    this.cancel(key);
    const delay = Number.isFinite(delayMs)
      ? Math.max(0, Math.floor(delayMs))
      : DEFAULT_STARTUP_STABILITY_WINDOW_MS;
    const timer = setTimeout(() => {
      if (this.timers.get(key) === timer) this.timers.delete(key);
      try {
        const result = run();
        if (result && typeof (result as Promise<void>).then === 'function') {
          void (result as Promise<void>).catch((error) => {
            this.logger.warn('稳定窗延迟任务执行失败', {
              event: 'stability-window-task-failed',
              key,
              ...logErrorContext(error),
            });
          });
        }
      } catch (error) {
        this.logger.warn('稳定窗延迟任务抛出异常', {
          event: 'stability-window-task-failed',
          key,
          ...logErrorContext(error),
        });
      }
    }, delay);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  cancel(key: string): void {
    const timer = this.timers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(key);
  }

  cancelAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  has(key: string): boolean {
    return this.timers.has(key);
  }
}
