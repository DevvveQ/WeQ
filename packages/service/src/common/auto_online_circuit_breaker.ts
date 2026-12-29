import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import type { NtHelperBinding } from '@weq/native';
import { writeFileAtomicSync } from './atomic_write';
import { getLogger, logErrorContext, type Logger } from './logger';

export type OnlineRequestOrigin = 'auto' | 'user';

export const DEFAULT_AUTO_ONLINE_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_AUTO_ONLINE_MAX_EVENTS = 18;
const TRIP_NOTIFY_COOLDOWN_MS = 60_000;

const originStorage = new AsyncLocalStorage<OnlineRequestOrigin>();
const bypassedNativeBreakers = new AsyncLocalStorage<Set<AutoOnlineCircuitBreaker>>();

/** 在指定请求来源上下文中运行同步或异步逻辑；未包装时默认 `'user'`。 */
export function runWithOnlineRequestOrigin<T>(origin: OnlineRequestOrigin, fn: () => T): T {
  return originStorage.run(origin, fn);
}

/** 读取当前异步调用链的在线请求来源；未显式标记时默认 `'user'`，避免误拦用户操作。 */
export function currentOnlineRequestOrigin(): OnlineRequestOrigin {
  return originStorage.getStore() ?? 'user';
}

/**
 * 内部辅助：当调用方已在业务入口对指定 `breaker` 完成一次 `assertAllowed` 校验时，
 * 跳过同一 `breaker` 在嵌套 `tryAcquire`/`assertAllowed` 以及底层
 * `wrapNativeWithAutoCircuitBreaker` 上的重复计数。
 */
export function runWithBypassedNativeBreaker<T>(breaker: AutoOnlineCircuitBreaker, fn: () => T): T {
  const existing = bypassedNativeBreakers.getStore();
  if (existing?.has(breaker)) return fn();
  const next = new Set(existing);
  next.add(breaker);
  return bypassedNativeBreakers.run(next, fn);
}

export interface AutoOnlineCircuitSnapshot {
  uin: string;
  pid: number;
  open: boolean;
  count: number;
  limit: number;
  windowMs: number;
  retryAfterMs: number;
  label?: string;
}

export type AutoOnlineCircuitAcquireResult =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number; count: number; limit: number };

export interface AutoOnlineCircuitBreakerOptions {
  filePath?: string;
  uin: string;
  windowMs?: number;
  maxEvents?: number;
  now?: () => number;
  onTrip?: (snapshot: AutoOnlineCircuitSnapshot) => void;
}

interface PersistedCircuitState {
  version: 1;
  uin: string;
  pid: number;
  events: number[];
}

export class AutoOnlineCircuitOpenError extends Error {
  readonly retryAfterMs: number;
  readonly count: number;
  readonly limit: number;
  readonly label: string;

  constructor(label: string, count: number, limit: number, retryAfterMs: number) {
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    super(
      `后台自动在线请求触发熔断（${label}，窗口内已达 ${count}/${limit} 次，约 ${seconds}s 后恢复）。`,
    );
    this.name = 'AutoOnlineCircuitOpenError';
    this.label = label;
    this.count = count;
    this.limit = limit;
    this.retryAfterMs = retryAfterMs;
  }
}

function isValidPid(pid: number): boolean {
  return typeof pid === 'number' && Number.isFinite(pid) && pid > 0;
}

function parsePersistedState(
  raw: string,
  expectedUin: string,
): { pid: number; events: number[] } | null {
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
  if (!Array.isArray(record.events)) return null;
  const events = record.events
    .filter(
      (entry): entry is number => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0,
    )
    .sort((a, b) => a - b);
  return { pid: Math.floor(record.pid), events };
}

/**
 * 后台自动在线请求滑动窗口熔断保险丝。
 *
 * - 仅对 `origin === 'auto'` 计数并拦截；`'user'` 恒放行、不消耗配额。
 * - 磁盘仅存 `{ version: 1, uin, pid, events }`（时间戳数组），不含任何凭据。
 * - QQ 换 `pid` 后自动清空窗口；旧事件滑出窗口后自动恢复。
 */
export class AutoOnlineCircuitBreaker {
  private readonly filePath?: string;
  private readonly uin: string;
  private readonly windowMs: number;
  private readonly maxEvents: number;
  private readonly now: () => number;
  private readonly onTrip?: (snapshot: AutoOnlineCircuitSnapshot) => void;
  private readonly logger: Logger;
  private pid = 0;
  private events: number[] = [];
  private wasOpen = false;
  private lastTripNotifiedAt: number | null = null;

  constructor(options: AutoOnlineCircuitBreakerOptions) {
    this.filePath = options.filePath;
    this.uin = options.uin;
    this.windowMs =
      options.windowMs !== undefined && Number.isFinite(options.windowMs) && options.windowMs > 0
        ? Math.floor(options.windowMs)
        : DEFAULT_AUTO_ONLINE_WINDOW_MS;
    this.maxEvents =
      options.maxEvents !== undefined &&
      Number.isFinite(options.maxEvents) &&
      options.maxEvents >= 0
        ? Math.floor(options.maxEvents)
        : DEFAULT_AUTO_ONLINE_MAX_EVENTS;
    this.now = options.now ?? (() => Date.now());
    this.onTrip = options.onTrip;
    this.logger = getLogger().child({ scope: 'auto-online-circuit-breaker', accountUin: this.uin });
    this.load();
  }

  tryAcquire(
    pid: number,
    label: string,
    origin: OnlineRequestOrigin = currentOnlineRequestOrigin(),
  ): AutoOnlineCircuitAcquireResult {
    if (origin !== 'auto') return { allowed: true };
    if (!isValidPid(pid)) return { allowed: true };
    if (bypassedNativeBreakers.getStore()?.has(this)) return { allowed: true };

    const normalizedPid = Math.floor(pid);
    const now = this.now();
    let dirty = false;

    if (this.pid !== normalizedPid) {
      if (this.pid !== 0 || this.events.length > 0) dirty = true;
      this.pid = normalizedPid;
      this.events = [];
      this.wasOpen = false;
      this.lastTripNotifiedAt = null;
    }

    if (this.prune(now)) dirty = true;

    if (this.events.length >= this.maxEvents) {
      const retryAfterMs = this.computeRetryAfterMs(now);
      const count = this.events.length;
      const shouldNotify =
        !this.wasOpen ||
        this.lastTripNotifiedAt === null ||
        now - this.lastTripNotifiedAt >= TRIP_NOTIFY_COOLDOWN_MS;
      this.wasOpen = true;
      if (dirty) this.persist();
      if (shouldNotify) {
        this.lastTripNotifiedAt = now;
        const snap: AutoOnlineCircuitSnapshot = {
          uin: this.uin,
          pid: normalizedPid,
          open: true,
          count,
          limit: this.maxEvents,
          windowMs: this.windowMs,
          retryAfterMs,
          label,
        };
        this.logger.warn('后台自动在线请求触发熔断', {
          event: 'auto-online-circuit-open',
          pid: normalizedPid,
          label,
          count,
          limit: this.maxEvents,
          windowMs: this.windowMs,
          retryAfterMs,
        });
        if (this.onTrip) {
          try {
            this.onTrip(snap);
          } catch (error) {
            this.logger.debug('自动在线熔断回调执行失败', {
              event: 'auto-online-circuit-trip-callback-failed',
              ...logErrorContext(error),
            });
          }
        }
      }
      return { allowed: false, retryAfterMs, count, limit: this.maxEvents };
    }

    this.wasOpen = false;
    this.events.push(now);
    this.persist();
    return { allowed: true };
  }

  assertAllowed(pid: number, label: string, origin?: OnlineRequestOrigin): void {
    const result = this.tryAcquire(pid, label, origin);
    if (!result.allowed) {
      throw new AutoOnlineCircuitOpenError(label, result.count, result.limit, result.retryAfterMs);
    }
  }

  isOpen(pid: number): boolean {
    if (!isValidPid(pid)) return false;
    const normalizedPid = Math.floor(pid);
    if (this.pid !== normalizedPid) return false;
    this.prune(this.now());
    const open = this.events.length >= this.maxEvents;
    if (!open) this.wasOpen = false;
    return open;
  }

  snapshot(pid: number): AutoOnlineCircuitSnapshot {
    if (!isValidPid(pid)) {
      return {
        uin: this.uin,
        pid: 0,
        open: false,
        count: 0,
        limit: this.maxEvents,
        windowMs: this.windowMs,
        retryAfterMs: 0,
      };
    }
    const normalizedPid = Math.floor(pid);
    if (this.pid !== normalizedPid) {
      return {
        uin: this.uin,
        pid: normalizedPid,
        open: false,
        count: 0,
        limit: this.maxEvents,
        windowMs: this.windowMs,
        retryAfterMs: 0,
      };
    }
    const now = this.now();
    this.prune(now);
    const open = this.events.length >= this.maxEvents;
    if (!open) this.wasOpen = false;
    return {
      uin: this.uin,
      pid: normalizedPid,
      open,
      count: this.events.length,
      limit: this.maxEvents,
      windowMs: this.windowMs,
      retryAfterMs: open ? this.computeRetryAfterMs(now) : 0,
    };
  }

  reset(pid?: number): void {
    this.events = [];
    this.wasOpen = false;
    this.lastTripNotifiedAt = null;
    this.pid = pid !== undefined && isValidPid(pid) ? Math.floor(pid) : 0;
    this.persist();
  }

  private prune(now: number): boolean {
    if (this.events.length === 0) return false;
    const cutoff = now - this.windowMs;
    const before = this.events.length;
    this.events = this.events.filter((ts) => ts > cutoff && ts <= now);
    return this.events.length !== before;
  }

  private computeRetryAfterMs(now: number): number {
    if (this.maxEvents <= 0) return this.windowMs;
    const blockingIndex = this.events.length - this.maxEvents;
    const blockingTs = this.events[blockingIndex];
    if (blockingTs === undefined) return this.windowMs;
    return Math.max(1, blockingTs + this.windowMs - now);
  }

  private load(): void {
    if (!this.filePath) return;
    try {
      const raw = readFileSync(this.filePath, 'utf-8');
      const state = parsePersistedState(raw, this.uin);
      if (state) {
        this.pid = state.pid;
        this.events = state.events;
      }
    } catch {
      // 文件不存在、损坏或无权限时静默退回干净内存态。
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const payload: PersistedCircuitState = {
      version: 1,
      uin: this.uin,
      pid: this.pid,
      events: [...this.events],
    };
    try {
      writeFileAtomicSync(this.filePath, JSON.stringify(payload));
    } catch (error) {
      this.logger.debug('自动在线熔断状态落盘失败，已忽略', {
        event: 'auto-online-circuit-persist-failed',
        ...logErrorContext(error),
      });
    }
  }
}

const GUARDED_NATIVE_METHODS = new Set<string>([
  'sendOidbPacket',
  'sendPacket',
  'ptFetchOidbPskey',
  'ptFetchWebSkey',
  'ptFetchClientKey',
  'ptFetchMailDelegateCode',
  'ptFetchMailSession',
  'ptFetchPskey',
  'ptFetchSkey',
]);

const wrappedNativeTargets = new WeakMap<object, object>();

/** 解析经 `wrapNativeWithAutoCircuitBreaker` 包装后的底层原生绑定（未包装时原样返回）。 */
export function unwrapAutoCircuitBreakerNative<T extends object>(binding: T): T {
  return (wrappedNativeTargets.get(binding) as T | undefined) ?? binding;
}

/**
 * 为 native 绑定套一层轻量 Proxy：仅拦截在线发包/取票方法。
 * 仅在当前异步上下文为 `'auto'` 且 `pid > 0` 时经 `breaker.assertAllowed` 计数和熔断；
 * `'user'` 零开销直透底层方法。
 */
export function wrapNativeWithAutoCircuitBreaker<T extends Partial<NtHelperBinding>>(
  nt: T,
  breaker: AutoOnlineCircuitBreaker,
  resolvePid: () => number | null | undefined,
): T {
  const rootTarget = unwrapAutoCircuitBreakerNative(nt as object);
  const wrappedMethods = new Map<
    string,
    { raw: (...args: unknown[]) => unknown; wrapped: (...args: unknown[]) => unknown }
  >();

  const proxy = new Proxy(nt, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (
        typeof prop !== 'string' ||
        !GUARDED_NATIVE_METHODS.has(prop) ||
        typeof value !== 'function'
      ) {
        return value;
      }
      const raw = value as (...args: unknown[]) => unknown;
      const cached = wrappedMethods.get(prop);
      if (cached && cached.raw === raw) return cached.wrapped;

      const wrapped = (...args: unknown[]) => {
        if (
          currentOnlineRequestOrigin() === 'auto' &&
          !bypassedNativeBreakers.getStore()?.has(breaker)
        ) {
          const pid = resolvePid();
          if (typeof pid === 'number' && Number.isFinite(pid) && pid > 0) {
            try {
              breaker.assertAllowed(pid, prop, 'auto');
            } catch (error) {
              return Promise.reject(error);
            }
          }
        }
        return Reflect.apply(raw, target, args);
      };
      wrappedMethods.set(prop, { raw, wrapped });
      return wrapped;
    },
  });
  wrappedNativeTargets.set(proxy as object, rootTarget);
  return proxy;
}
