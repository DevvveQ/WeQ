import { AutoOnlineCircuitOpenError } from '../common/auto_online_circuit_breaker';
import { OperationError } from '../common/operation_error';

type Refusal = 'rate-limit' | 'authentication' | 'refused';
type Stop = { kind: Refusal | 'cancelled' | 'busy'; delay: number };

const AUTH_REFUSED_MARK = Symbol('optional-online-read-auth-refused');

/**
 * 标记“换票重取后仍然被拒”的真实鉴权拒绝，以区别于普通的单次票据过期 `WebAuthError`。
 * 只有带有该标记（或 HTTP 401/403/429、明确风控/限流）的错误才会触发冷却暂停。
 */
export function markOptionalReadAuthRefused<T extends object>(error: T): T {
  Object.defineProperty(error, AUTH_REFUSED_MARK, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return error;
}

export function isOptionalReadAuthRefused(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error as Record<PropertyKey, unknown>)[AUTH_REFUSED_MARK] === true,
  );
}

/** 同一次判定用于阻止回退、记录等待和提示用户。明确的限流优先于本地切号提示。 */
function readStop(error: unknown, current = true): Stop | undefined {
  if (!error || typeof error !== 'object') return;
  if (error instanceof OptionalReadPaused) return { kind: error.kind, delay: error.retryAfterMs };
  if (error instanceof AutoOnlineCircuitOpenError)
    return { kind: 'busy', delay: error.retryAfterMs };
  const { kind, diagnostic, name, message, status, retryAfterMs } = error as Record<
    string,
    unknown
  >;
  const wait =
    typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? retryAfterMs
      : 0;
  const delay = Math.max(60_000, wait);
  if (kind === 'rate-limit' || status === 429) return { kind: 'rate-limit', delay };
  if (kind === 'authentication' || status === 401 || status === 403)
    return { kind: 'authentication', delay };
  if (wait) return { kind: 'refused', delay };
  const text = typeof message === 'string' ? message : '';
  if (
    diagnostic === 'cancelled' ||
    kind === 'cancelled' ||
    name === 'AbortError' ||
    /账号已切换|进程已切换/.test(text)
  )
    return { kind: 'cancelled', delay: 0 };
  if (/操作过于频繁|请求过于频繁|访问过于频繁/.test(text)) return { kind: 'rate-limit', delay };
  if (/涉嫌异常操作|触发风控|账号受限/.test(text)) return { kind: 'refused', delay };
  // 单次常规 WebAuthError（票据过期）不触发 60 秒全局冷却，只由调用方驱逐旧票重取；
  // 仅当换票重取后仍被拒（标记 AUTH_REFUSED_MARK）时才进入鉴权拒绝冷却。
  if (isOptionalReadAuthRefused(error))
    return { kind: 'authentication', delay: current ? delay : 0 };
}

export function stopOptionalOnlineRead(error: unknown): boolean {
  return readStop(error) !== undefined;
}

export function requireCurrentRead(current: boolean) {
  if (!current) throw new OperationError('QQ 账号或进程已切换，请重新读取资料。', 'cancelled');
}

export function optionalReadTarget(uin: string): string {
  const target = uin.trim();
  if (!/^\d+$/.test(target) || !Number.isSafeInteger(Number(target)) || Number(target) <= 0)
    throw new OperationError('目标 QQ 号无效。', 'cancelled');
  return String(Number(target));
}

export type OptionalReadKind =
  | 'online-status'
  | 'steps'
  | 'qq-show'
  | 'mutual-mark'
  | 'peer-dress'
  | 'own-dress'
  | 'vip';

interface Pause {
  until: number;
  kind: Refusal;
  /** 绑定触发冷却时的在线 QQ PID；重连或换 PID 时自动失效。 */
  pid?: number;
}

// 仅在当前账号会话与同一在线 PID 生命周期内共享同类查询的等待截止时间与原因。
// QQ 重连、PID 变更或切换账号时通过 clearOptionalReadCooldown 显式清空。
const accountPauses = new Map<string, Pause>();

/**
 * 显式清理可选在线读取的冷却暂停状态（QQ 重连、换 PID 或账号切换时调用）。
 *
 * - 传入 `accountUin` 与 `category`：仅清该账号该类别；
 * - 仅传入 `accountUin`：清该账号全部类别；
 * - 均省略：清空全局映射（用于全量重置或测试清理）。
 */
export function clearOptionalReadCooldown(accountUin?: string, category?: OptionalReadKind): void {
  if (!accountUin) {
    accountPauses.clear();
    return;
  }
  if (category) {
    accountPauses.delete(`${category}:${accountUin}`);
    return;
  }
  const suffix = `:${accountUin}`;
  for (const key of accountPauses.keys()) {
    if (key.endsWith(suffix)) accountPauses.delete(key);
  }
}

function normalizePid(resolvePid?: () => number | null | undefined): number | undefined {
  if (!resolvePid) return undefined;
  try {
    const pid = resolvePid();
    return typeof pid === 'number' && Number.isFinite(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function waitHint(ms: number): string {
  return ms > 0 ? `请等待 ${Math.ceil(ms / 1000)} 秒后再试。` : '请稍后再试。';
}

class OptionalReadPaused extends OperationError {
  constructor(
    readonly retryAfterMs = 0,
    readonly kind: Refusal | 'busy' = 'busy',
  ) {
    super(`已暂停此项在线查询，${waitHint(retryAfterMs)}`, 'unavailable');
  }
}

export class OptionalReadCooldown {
  private readonly key?: string;
  private local?: Pause;

  constructor(
    accountUin?: string,
    category?: OptionalReadKind,
    private readonly resolvePid?: () => number | null | undefined,
  ) {
    if (accountUin && category) this.key = `${category}:${accountUin}`;
  }

  private active(now: number): Pause | undefined {
    const pause = this.key ? accountPauses.get(this.key) : this.local;
    if (!pause) return undefined;
    const currentPid = normalizePid(this.resolvePid);
    const pidChanged =
      pause.pid !== undefined && currentPid !== undefined && pause.pid !== currentPid;
    if (!pidChanged && now < pause.until) return pause;
    if (this.key) accountPauses.delete(this.key);
    else this.local = undefined;
    return undefined;
  }

  clear(): void {
    if (this.key) accountPauses.delete(this.key);
    this.local = undefined;
  }

  until(now = Date.now()): number {
    return this.active(now)?.until ?? 0;
  }

  requireReady(now = Date.now()): void {
    const pause = this.active(now);
    if (pause) throw new OptionalReadPaused(pause.until - now, pause.kind);
  }

  record(error: unknown, current = true, now = Date.now()): number {
    // 本地排队或已登记的拒绝不延长等待时间。
    if (error instanceof OptionalReadPaused) return 0;
    const stop = readStop(error, current);
    if (!stop?.delay || stop.kind === 'busy' || stop.kind === 'cancelled') return 0;
    const { delay, kind } = stop;
    const pid = normalizePid(this.resolvePid);
    const pause: Pause =
      pid !== undefined ? { until: now + delay, kind, pid } : { until: now + delay, kind };
    if (this.until(now) >= pause.until) return delay;
    if (this.key) {
      for (const [id, entry] of accountPauses) if (entry.until <= now) accountPauses.delete(id);
      accountPauses.set(this.key, pause);
    } else this.local = pause;
    return delay;
  }
}

/** 仅向界面说明可采取的操作，不展示可能包含账号或请求详情的原始错误。 */
export function optionalReadFailure(label: string, error: unknown): OperationError {
  const stop = readStop(error);
  if (stop?.kind === 'cancelled') return new OperationError(`读取${label}已取消。`, 'cancelled');
  if (stop?.kind === 'busy')
    return new OperationError(
      `正在读取其他资料，已暂停读取${label}，${waitHint(stop.delay)}`,
      'unavailable',
    );
  if (stop) {
    const reason =
      stop.kind === 'rate-limit' ? `${label}查询过于频繁` : `服务拒绝了读取${label}的请求`;
    return new OperationError(`${reason}，已暂停查询。${waitHint(stop.delay)}`, 'unavailable');
  }
  return new OperationError(`读取${label}失败，请稍后重试。`, 'read-failure');
}

export interface OptionalOnlineReadOptions {
  /** 内存缓存最大条目数（默认 128）。 */
  maxEntries?: number;
}

/** 只在单账号的单类非必要读取中复用。没有定时任务，不保留错误、凭据或已取消的结果。 */
export class OptionalOnlineRead<T> {
  private readonly pending = new Map<string, Promise<T>>();
  private readonly recent = new Map<string, { until: number; value: T }>();
  private readonly maxEntries: number;
  private cacheEpoch = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly cooldown = new OptionalReadCooldown(),
    options?: OptionalOnlineReadOptions,
  ) {
    this.maxEntries =
      options?.maxEntries && Number.isSafeInteger(options.maxEntries) && options.maxEntries > 0
        ? options.maxEntries
        : 128;
  }

  /** 准备工作含异步步骤时，在实际读取前再检查其他请求是否已收到拒绝。 */
  requireReady(): void {
    this.cooldown.requireReady();
  }

  /** 清空短期内存缓存并递增纪元，防止清理前发出的在途请求回填旧缓存。 */
  clearCache(): void {
    this.cacheEpoch += 1;
    this.recent.clear();
  }

  /** 显式清除关联冷却。 */
  clearCooldown(): void {
    this.cooldown.clear();
  }

  async read(
    key: string,
    load: () => Promise<T>,
    isCurrent?: () => boolean,
    options?: { force?: boolean },
  ): Promise<T> {
    // 包括缓存命中和加入同一在途请求的调用方。过期失败也不能触发另一条查询。
    if (isCurrent) requireCurrentRead(isCurrent());
    let value: T;
    try {
      value = await this.collect(key, load, isCurrent, options?.force === true);
    } catch (error) {
      if (isCurrent) requireCurrentRead(isCurrent());
      throw error;
    }
    if (isCurrent) requireCurrentRead(isCurrent());
    return value;
  }

  private async collect(
    key: string,
    load: () => Promise<T>,
    isCurrent?: () => boolean,
    force = false,
  ): Promise<T> {
    const now = Date.now();
    if (!force) {
      const recent = this.recent.get(key);
      if (recent && now < recent.until) return recent.value;
      this.recent.delete(key);
    } else {
      this.recent.delete(key);
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    // 限制同时可见的名片引起的并发，超出时不排队补发。
    this.cooldown.requireReady(now);
    if (this.pending.size >= 8) throw new OptionalReadPaused();
    const epoch = this.cacheEpoch;
    const work = (async () => load())();
    this.pending.set(key, work);
    try {
      const value = await work;
      if (
        this.ttlMs > 0 &&
        value != null &&
        epoch === this.cacheEpoch &&
        (!isCurrent || isCurrent())
      ) {
        const writeNow = Date.now();
        if (this.recent.size >= this.maxEntries && !this.recent.has(key)) {
          for (const [existingKey, entry] of this.recent) {
            if (entry.until <= writeNow) this.recent.delete(existingKey);
          }
          if (this.recent.size >= this.maxEntries) {
            const oldest = this.recent.keys().next().value;
            if (oldest !== undefined) this.recent.delete(oldest);
          }
        }
        this.recent.set(key, { value, until: writeNow + this.ttlMs });
      }
      return value;
    } catch (error) {
      this.cooldown.record(error, !isCurrent || isCurrent());
      throw error;
    } finally {
      this.pending.delete(key);
    }
  }
}
