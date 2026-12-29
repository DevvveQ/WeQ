/**
 * ChatQqShowService — 聊天头像用的 QQ 秀形象 URL 本地缓存。
 *
 * QQ 秀 URL 走 OIDB 0xFE1_3（见 protocol 的 GetQqShowUrl），必须在线实例发包；
 * 同一个人短时间内被反复看到（滚动消息、切换会话、开个性主页）不该每次都发一次包。
 * 所以这里维护一份 `uin → { hasShow, url, displayStatus, fetchedAt }` 的本地映射：
 *
 *  - 有效期由设置里的「QQ 秀缓存有效期」决定（默认 5 分钟），过期后才重新查询；
 *  - 没有 QQ 秀（hasShow=false）也落一条空记录，避免对同一个人反复空查；
 *  - 最多同时发 {@link QQ_SHOW_FETCH_CONCURRENCY} 个请求，其余排队；
 *  - 同一个 uin 的并发请求合并成一次；失败不清掉旧记录，过期记录仍可在离线时兜底展示
 *    （图片代理另按同一有效期刷新字节，离线保留旧图）；
 *  - 批量查询在离线时直接返回本地记录；在线发包连续失败时按指数退避冷却并熔断同批剩余项，
 *    避免超时失败把单次请求拉长或持续循环刷慢请求。
 *
 * 这份映射同时供「个性主页」使用：路由里的 peerQqShow 先读缓存，再决定要不要联网。
 * 存储文件按账号放在 `config/accounts/<accountId>/qqshow.json`。
 */
import { existsSync, readFileSync } from 'node:fs';
import { OperationError } from '../common/operation_error';
import { OptionalReadCooldown, stopOptionalOnlineRead } from './optional_online_read';
import { writeFileAtomicSync } from '../common/atomic_write';

/** 设置里未配置时的默认有效期（分钟）。 */
export const DEFAULT_QQ_SHOW_CACHE_MINUTES = 5;
export const QQ_SHOW_CACHE_MIN_MINUTES = 1;
export const QQ_SHOW_CACHE_MAX_MINUTES = 365 * 24 * 60;
/** 同时向 QQ 发的 OIDB 包上限。 */
export const QQ_SHOW_FETCH_CONCURRENCY = 1;
/** 首次失败后的重试间隔与指数退避上限。 */
export const QQ_SHOW_FAILURE_BACKOFF_BASE_MS = 30_000;
export const QQ_SHOW_FAILURE_BACKOFF_MAX_MS = 600_000;
/** 明确离线时给过期兜底记录的刷新间隔，避免高频空转。 */
const OFFLINE_STALE_RETRY_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** 过期记录只为离线兜底保留，超过 4 个有效期就清掉，避免文件无限长。 */
const STALE_KEEP_FACTOR = 4;
const MAX_ENTRIES = 5000;

export interface QqShowResolved {
  hasShow: boolean;
  url: string;
  /** 47237（SCENE_TOTAL）的原始数值，服务端未返回时为 null，旧缓存没有这一字段。 */
  displayStatus?: number | null;
  /** 47257（SCENE_CHAT）的原始数值，服务端未返回时为 null，旧缓存没有这一字段；2 表示聊天场景关闭。 */
  chatDisplayStatus?: number | null;
}

export interface QqShowCached extends QqShowResolved {
  expiresAt: number;
  /** 语义化布尔字段：当前条目是否应在聊天头像场景展示 QQ 秀。 */
  visibleInChat: boolean;
  /** 无缓存时只用来通知界面下次可查询的时间，不代表对方没有 QQ 秀。 */
  retryAfterMs?: number;
}

/** 聚合 hasShow、url、总开关(47237) 与聊天场景开关(47257)，供聊天界面直接消费。 */
export function isQqShowVisibleInChat(
  entry: Pick<QqShowResolved, 'hasShow' | 'url' | 'displayStatus' | 'chatDisplayStatus'>,
): boolean {
  return Boolean(
    entry.hasShow && entry.url && entry.displayStatus === 1 && entry.chatDisplayStatus !== 2,
  );
}

interface QqShowEntry extends QqShowResolved {
  /** 最近一次成功查询的时间戳（毫秒）。 */
  fetchedAt: number;
}

export interface ChatQqShowOptions {
  accountUin?: string;
  generation?: () => number;
  chatEnabled?: () => boolean;
  /** 映射文件路径；空 / 缺省时只做内存缓存。 */
  storePath?: string | null;
  /** 有效期（分钟），每次查询时读取，改设置后立即生效。 */
  ttlMinutes: () => number;
  /** 实际发包；由账号上下文注入，测试里可用假实现。 */
  fetchShow: (uin: string) => Promise<QqShowResolved>;
  /** 批量查询前的快速在线检查；返回 false 时直接走本地缓存与过期兜底。 */
  isOnline?: () => boolean;
  now?: () => number;
}

function validUin(uin: string): boolean {
  return /^\d{5,20}$/.test(uin);
}

interface PendingShow {
  task: Promise<QqShowResolved>;
  profile: boolean;
  current: () => boolean;
  /** 每个合批订阅独立撤回。无 signal 的旧查询视为始终需要。 */
  consumers: Set<AbortSignal | undefined>;
}

// 同账号重新打开时只共用队列顺序，不共享结果、缓存或文件状态。
const accountTails = new Map<string, Promise<void>>();

export class ChatQqShowService {
  private readonly entries = new Map<string, QqShowEntry>();
  private readonly pending = new Map<string, PendingShow>();
  private readonly cooldown: OptionalReadCooldown;
  private chatRevision = 0;
  private dirty = false;
  private tail: Promise<void> = Promise.resolve();
  private consecutiveFailures = 0;
  private retryAfter = 0;

  constructor(private readonly opts: ChatQqShowOptions) {
    this.cooldown = new OptionalReadCooldown(opts.accountUin, 'qq-show');
    this.load();
  }

  cancelChatReads(): void {
    this.chatRevision++;
  }

  private chatAllowed(revision = this.chatRevision): boolean {
    return revision === this.chatRevision && this.opts.chatEnabled?.() !== false;
  }

  private retryAt(now = this.now()): number {
    return Math.max(this.retryAfter, this.cooldown.until(now));
  }

  private resetTransientBackoff(): void {
    this.consecutiveFailures = 0;
    this.retryAfter = 0;
  }

  /** 只读缓存：未过期才返回，未命中返回 null（不联网）。 */
  cached(uin: string): QqShowCached | null {
    if (!validUin(uin)) return null;
    const entry = this.entries.get(uin);
    if (!entry) return null;
    if (this.now() - entry.fetchedAt >= this.ttlMs()) return null;
    return this.withExpiry(entry);
  }

  /**
   * 批量解析（聊天消息里的可见成员）。命中的直接返回，未命中的串行补查；
   * 离线或处于失败冷却期时直接返回过期兜底，单批出现失败后立即熔断剩余发包。
   */
  async resolve(
    uins: string[],
    options?: { includeWait?: boolean; signal?: AbortSignal },
  ): Promise<Record<string, QqShowCached>> {
    const revision = this.chatRevision;
    const generation = this.opts.generation?.();
    const allowed = () =>
      !options?.signal?.aborted &&
      this.chatAllowed(revision) &&
      generation === this.opts.generation?.();
    if (!allowed()) return {};
    const unique = [...new Set(uins.filter(validUin))];
    const out: Record<string, QqShowCached> = {};
    const misses: string[] = [];
    for (const uin of unique) {
      const cached = this.cached(uin);
      // 旧缓存的 URL 仍可用于主页，聊天查询时补取总开关与聊天场景展示状态。
      if (cached?.displayStatus !== undefined && cached?.chatDisplayStatus !== undefined) {
        out[uin] = cached;
        continue;
      }
      misses.push(uin);
    }
    if (misses.length === 0) return out;

    const fillStale = (targets: string[], expiresAt: number) => {
      for (const uin of targets) {
        const stale = this.entries.get(uin);
        if (stale) out[uin] = this.withExpiry(stale, expiresAt);
      }
    };

    if (this.opts.isOnline && !this.opts.isOnline()) {
      fillStale(misses, this.now() + OFFLINE_STALE_RETRY_MS);
      return out;
    }

    const finish = () => {
      if (!allowed()) return {};
      const now = this.now();
      const until = this.cooldown.until(now);
      if (options?.includeWait && until > now) {
        for (const uin of misses) {
          if (!out[uin])
            out[uin] = {
              hasShow: false,
              url: '',
              visibleInChat: false,
              expiresAt: until,
              retryAfterMs: until - now,
            };
        }
      }
      return out;
    };
    const now = this.now();
    const blockedUntil = this.retryAt(now);
    if (now < blockedUntil) {
      fillStale(misses, blockedUntil);
      return finish();
    }

    // fetchOne 已按账号串行，首个失败后直接使用余下头像的缓存。
    for (const [index, uin] of misses.entries()) {
      if (!allowed()) break;
      try {
        await this.fetchOne(uin, false, revision, options?.signal);
        out[uin] = this.withExpiry(this.entries.get(uin)!);
      } catch {
        const currentNow = this.now();
        fillStale(
          misses.slice(index),
          this.retryAt(currentNow) || currentNow + OFFLINE_STALE_RETRY_MS,
        );
        break;
      }
    }
    this.flush();
    return finish();
  }

  /** 单个 uin（个性主页用）：缓存优先，失败时回退到过期记录，完全没有才抛错；force=true 时跳过本地缓存直接回源。 */
  async resolveOne(uin: string, options?: { force?: boolean }): Promise<QqShowCached> {
    if (!validUin(uin)) throw new Error('无效的 QQ 号');
    const force = options?.force === true;
    const cached = force ? null : this.cached(uin);
    if (cached) return cached;
    try {
      await this.fetchOne(uin, force);
      return this.withExpiry(this.entries.get(uin)!);
    } catch (error) {
      const stale = this.entries.get(uin);
      if (stale) {
        const now = this.now();
        return this.withExpiry(
          stale,
          Math.max(this.retryAt(now), now + QQ_SHOW_FAILURE_BACKOFF_BASE_MS),
        );
      }
      throw error;
    } finally {
      this.flush();
    }
  }

  private recordFailure(): number {
    this.consecutiveFailures += 1;
    const backoffMs = Math.min(
      QQ_SHOW_FAILURE_BACKOFF_MAX_MS,
      QQ_SHOW_FAILURE_BACKOFF_BASE_MS * 2 ** (this.consecutiveFailures - 1),
    );
    this.retryAfter = this.now() + backoffMs;
    return this.retryAfter;
  }

  private async fetchOne(
    uin: string,
    force = false,
    chatRevision?: number,
    signal?: AbortSignal,
  ): Promise<QqShowResolved> {
    if (!force) {
      const cached = this.cached(uin);
      if (cached?.displayStatus !== undefined && cached?.chatDisplayStatus !== undefined)
        return cached;
    }
    const running = this.pending.get(uin);
    // 同一目标可能已有过期会话或已关闭的头像任务排队，不把新订阅挂到已撤回的任务上。
    if (running?.current()) {
      // 资料页主动读取不依赖聊天头像开关，但与头像服从相同的服务端等待。
      if (chatRevision === undefined) running.profile = true;
      else {
        for (const owner of running.consumers) if (owner?.aborted) running.consumers.delete(owner);
        running.consumers.add(signal);
      }
      return running.task;
    }
    const account = this.opts.accountUin;
    const generation = this.opts.generation?.();
    const previous = account ? (accountTails.get(account) ?? Promise.resolve()) : this.tail;
    const current = () =>
      (job.profile || this.chatAllowed(chatRevision)) &&
      generation === this.opts.generation?.() &&
      this.opts.isOnline?.() !== false;
    // 在共同队列出队时重新检查。上一项的拒绝必须在下一项开始前登记。
    const task = previous
      .then(async () => {
        this.cooldown.requireReady(this.now());
        // 只在实际发出前撤回。已发出的读取仍可被其他窗口复用，明确等待也必须登记。
        if (!current() || (!job.profile && ![...job.consumers].some((owner) => !owner?.aborted)))
          throw new OperationError('QQ 秀查询已取消。', 'cancelled');
        if (!job.profile && this.now() < this.retryAfter)
          throw new OperationError('QQ 秀查询已暂停。', 'unavailable');
        let info: QqShowResolved;
        try {
          info = await this.opts.fetchShow(uin);
        } catch (error) {
          const active = current();
          const rejected = this.cooldown.record(error, active, this.now());
          if (active && !rejected && !stopOptionalOnlineRead(error)) this.recordFailure();
          throw error;
        }
        if (!current()) throw new OperationError('QQ 秀查询已取消。', 'cancelled');
        const resolved: QqShowResolved = {
          hasShow: Boolean(info.hasShow && info.url),
          url: info.hasShow ? info.url : '',
          displayStatus: info.displayStatus ?? null,
          chatDisplayStatus: info.chatDisplayStatus ?? null,
        };
        this.entries.set(uin, { ...resolved, fetchedAt: this.now() });
        this.resetTransientBackoff();
        this.dirty = true;
        return resolved;
      })
      .finally(() => {
        if (this.pending.get(uin) === job) this.pending.delete(uin);
      });
    const job: PendingShow = {
      task,
      current,
      profile: chatRevision === undefined,
      consumers: new Set([signal]),
    };
    this.pending.set(uin, job);
    const tail = task.then(
      () => undefined,
      () => undefined,
    );
    if (account) {
      accountTails.set(account, tail);
      void tail.then(() => {
        if (accountTails.get(account) === tail) accountTails.delete(account);
      });
    } else this.tail = tail;
    return task;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private ttlMs(): number {
    const minutes = Math.min(
      QQ_SHOW_CACHE_MAX_MINUTES,
      Math.max(
        QQ_SHOW_CACHE_MIN_MINUTES,
        Math.round(this.opts.ttlMinutes()) || DEFAULT_QQ_SHOW_CACHE_MINUTES,
      ),
    );
    return minutes * 60_000;
  }

  private withExpiry(entry: QqShowEntry, expiresAt = entry.fetchedAt + this.ttlMs()): QqShowCached {
    const { fetchedAt: _, ...show } = entry;
    return { ...show, visibleInChat: isQqShowVisibleInChat(entry), expiresAt };
  }

  private load(): void {
    const path = this.opts.storePath;
    if (!path) return;
    try {
      if (!existsSync(path)) return;
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as {
        entries?: Record<string, unknown> | null;
      };
      const rows = raw?.entries;
      if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return;
      for (const [uin, value] of Object.entries(rows)) {
        if (!validUin(uin) || !value || typeof value !== 'object') continue;
        const row = value as Partial<QqShowEntry>;
        const url = typeof row.url === 'string' ? row.url : '';
        const fetchedAt = Number(row.fetchedAt);
        const hasShow = row.hasShow === true && url !== '' && /^https:\/\//i.test(url);
        const displayStatus = row.displayStatus;
        const chatDisplayStatus = row.chatDisplayStatus;
        if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) continue;
        this.entries.set(uin, {
          hasShow,
          url: hasShow ? url : '',
          ...(displayStatus === null || Number.isInteger(displayStatus) ? { displayStatus } : {}),
          ...(chatDisplayStatus === null || Number.isInteger(chatDisplayStatus)
            ? { chatDisplayStatus }
            : {}),
          fetchedAt,
        });
      }
    } catch {
      // 缓存损坏当作没有：下次查询成功后整份重写，不阻断聊天。
    }
  }

  private flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const path = this.opts.storePath;
    if (!path) return;
    this.prune();
    const entries: Record<string, QqShowEntry> = {};
    for (const [uin, entry] of this.entries) entries[uin] = entry;
    try {
      writeFileAtomicSync(path, JSON.stringify({ version: 1, entries }));
    } catch {
      // 落盘失败不影响本次展示。
    }
  }

  private prune(): void {
    const keepUntil = this.now() - Math.max(this.ttlMs(), DAY_MS) * STALE_KEEP_FACTOR;
    for (const [uin, entry] of this.entries) {
      if (entry.fetchedAt < keepUntil) this.entries.delete(uin);
    }
    while (this.entries.size > MAX_ENTRIES) {
      let oldestUin: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [uin, entry] of this.entries) {
        if (entry.fetchedAt < oldestAt) {
          oldestAt = entry.fetchedAt;
          oldestUin = uin;
        }
      }
      if (!oldestUin) return;
      this.entries.delete(oldestUin);
    }
  }
}
