/**
 * 数据库目录事件驱动快速检查，共享轮询兜底；大小或各文件修改时间变化时运行 hook。
 *
 * Why a single shared loop with mount/unmount instead of one watcher per
 * db: the machine has lots of databases, but only a handful are ever
 * interesting at a time (e.g. the currently-open account's `nt_msg.db`).
 * Callers `mount({ dbPath, onDbFileChangeHook })` the ones they care about
 * and `unmount()` when they stop; the loop only ticks while a watch is live.
 *
 * Separation of concerns: this service detects *that* files changed; it does
 * NOT know what a "message" is. The mounted task's hook owns the "what
 * changed" query (new rows, recalls, upload-complete state, ...) and routes
 * the result onward. See `createNtMsgDbHook` for the nt_msg.db task.
 *
 * "Size" deliberately means the SUM of every sibling file whose name starts
 * with the db's filename — so `nt_msg.db`, `nt_msg.db-wal`, `nt_msg.db-shm`,
 * `nt_msg.db-journal`, ... all roll up into one logical "this database
 * changed" signal. (SQLite in WAL mode writes to `-wal`/`-shm` first and
 * only periodically checkpoints back into the main file, so watching the
 * `.db` alone would miss most activity.)
 *
 * Unlike the other `account/` services this one is NOT bound to an
 * `AccountSession` — it works purely off filesystem paths and is meant to
 * live as a process-wide singleton (mount the active account's db on
 * `setAccount`, unmount on `clearAccount`). It performs no decryption,
 * opens no db handles, and never reads file *contents* — only `stat` metadata.
 */

import { readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { sharedIndexIdentity } from '@weq/db';

const DEFAULT_INTERVAL_MS = 1_000;
/**
 * 事件通道被证明可用时的兜底轮询周期：fs.watch 事件是主通道，轮询只兜底丢事件。
 * 最近收到过事件（通道活跃）且没有「无事件却检出变化」的漏事件实证时，用慢档。
 */
const HEALTHY_INTERVAL_MS = 8_000;
/** 距最近一次 fs.watch 事件多久以内视为「通道近期活跃」。 */
const EVENT_HEALTH_WINDOW_MS = 60_000;
/** 事件 → 合并轮询的正常延迟上限；超出它仍无事件却检出变化 → 记一次漏事件实证。 */
const SILENT_CHANGE_GRACE_MS = 2_000;
/** 检出漏事件后多久以内回到密集轮询（过后若通道持续活跃再回慢档）。 */
const UNRELIABLE_WINDOW_MS = 60_000;

export interface DbWatchOptions {
  /** Poll interval in ms. Default 1000. */
  intervalMs?: number;
  /** 挂载时同步记录首次身份。旧连接与本轮基线不符时，立即安排一次完整的变化处理。 */
  baselineChanged?: (dbPath: string, sharedIndex?: string) => boolean;
  /** 同一轮同库只准备一次。尚有写入或正在维护时返回 false，下轮再试。 */
  beforeChange?: (dbPath: string, sharedIndex?: string) => boolean | Promise<boolean>;
}

export interface DbFileSize {
  /** File name relative to the database's directory. */
  name: string;
  /** Size in bytes. */
  size: number;
  /** Last-modified time (epoch ms). */
  mtimeMs: number;
}

export interface DbChange {
  /** Absolute, resolved path of the watched database (the `.db` file). */
  dbPath: string;
  /** Summed size of all sibling files at the previous tick. */
  prevTotal: number;
  /** Summed size of all sibling files now. */
  total: number;
  /** `total - prevTotal`. Negative on shrink (e.g. a WAL checkpoint). */
  delta: number;
  /** Per-file breakdown contributing to `total`. */
  files: DbFileSize[];
  /** Epoch ms when the change was observed. */
  at: number;
  /** 同一路径在一次轮询中的共同观测标识。 */
  readonly observation?: object;
}

/**
 * The hook a watch task runs when its database's files change size. It is
 * the task's job to figure out *what* changed (query new/edited rows) and
 * route that out — the watcher itself stays oblivious to message semantics.
 * May be async; the watcher serializes invocations of the same task (never
 * runs a task's hook concurrently with itself).
 */
export type DbChangeHook = (change: DbChange) => void | Promise<void>;

/**
 * One thing to watch: a database path plus the hook to run on change.
 * Callers build these (e.g. `createNtMsgDbHook`) and `mount` them.
 */
export interface DbWatchTask {
  /** Path to the database's main file (e.g. `nt_msg.db`). */
  dbPath: string;
  /** Runs whenever the rolled-up size of `dbPath`'s sibling files changes. */
  onDbFileChangeHook: DbChangeHook;
  /** 取消任务自己安排的补齐／重试，不影响其他账号或监听器。 */
  dispose?(): void;
}

/** Returned by `mount`. Call `unmount()` to stop watching. */
export interface DbWatchHandle {
  /** 幂等卸载并调用任务的 dispose；最后一个任务离开时停止共享轮询。 */
  unmount(): void;
}

interface WatchEntry {
  readonly dbPath: string;
  readonly dir: string;
  readonly base: string;
  readonly task: DbWatchTask;
  /** Last size we acted on. Only advances when we actually fire the hook. */
  lastTotal: number;
  /** 各文件分别比较，不能让较新的主文件时间遮住 WAL 的原地写入。 */
  lastSignature: string | undefined;
  lastWatcherEventAt?: number;
  lastSilentChangeAt?: number;
  /** A change was seen but the hook hasn't consumed it yet (trailing edge). */
  dirty: boolean;
  /** The hook is mid-flight — don't start a second copy. */
  running: boolean;
}

export class DbWatchService {
  private readonly intervalMs: number;
  private readonly baselineChanged?: DbWatchOptions['baselineChanged'];
  private readonly beforeChange?: DbWatchOptions['beforeChange'];
  private readonly entries = new Set<WatchEntry>();
  private readonly watchers = new Map<string, FSWatcher>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private eventTimer: ReturnType<typeof setTimeout> | null = null;
  private nextPollAt = 0;

  constructor(opts: DbWatchOptions = {}) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.baselineChanged = opts.baselineChanged;
    this.beforeChange = opts.beforeChange;
  }

  /**
   * Start watching `task.dbPath`. A fresh mount establishes the baseline
   * without firing. An existing reader can report a change that happened
   * while the task was detached, so its first read also goes through beforeChange.
   *
   * Each `mount` is an independent task (mount the same path twice and both
   * hooks run). The returned handle's `unmount()` removes just this task.
   */
  mount(task: DbWatchTask): DbWatchHandle {
    const dbPath = resolve(task.dbPath);
    const baseline = aggregate(dbPath);
    const changed = this.baselineChanged?.(dbPath, baseline.sharedIndex);
    const entry: WatchEntry = {
      dbPath,
      dir: dirname(dbPath),
      base: basename(dbPath),
      task,
      lastTotal: baseline.total,
      // 保留未送达的基线。尚有写入时需等下一轮重试，即便文件自挂载后没再变化。
      lastSignature: changed ? undefined : baseline.signature,
      dirty: false,
      running: false,
    };
    this.entries.add(entry);
    this.watchDirectory(entry.dir);
    this.ensureLoop();
    if (changed) this.requestPoll();

    return {
      unmount: () => this.unmountEntry(entry),
    };
  }

  /** Run one poll pass immediately, on top of the loop. Mainly for tests. */
  pollNow(): void {
    this.tick();
  }

  /** Stop the loop and forget every watch. Idempotent. */
  dispose(): void {
    this.stopLoop();
    for (const entry of this.entries) this.unmountEntry(entry);
  }

  // ---- internals ----

  /** 同目录共用一个监听器，事件健康度仍按库判断，不能让活跃库掩盖其他库的漏报。 */
  private watchDirectory(dir: string): void {
    if (this.watchers.has(dir)) return;
    try {
      const watcher = watch(dir, { persistent: false }, (_event, filename) => {
        if (this.watchers.get(dir) !== watcher) return;
        const name = filename?.toString();
        for (const entry of this.entries) {
          if (entry.dir !== dir || (name !== undefined && !name.startsWith(entry.base))) continue;
          if (name !== undefined) entry.lastWatcherEventAt = Date.now();
          this.requestPoll();
        }
      });
      this.watchers.set(dir, watcher);
      watcher.on('error', () => {
        if (this.watchers.get(dir) !== watcher) return;
        this.watchers.delete(dir);
        watcher.close();
        for (const entry of this.entries) {
          if (entry.dir === dir) entry.lastWatcherEventAt = undefined;
        }
        this.ensureLoop();
      });
    } catch {
      // 不支持文件事件时仍由原有轮询检测变化。
    }
  }

  private unmountEntry(entry: WatchEntry): void {
    if (!this.entries.delete(entry)) return;
    if (![...this.entries].some((other) => other.dir === entry.dir)) {
      const watcher = this.watchers.get(entry.dir);
      this.watchers.delete(entry.dir);
      watcher?.close();
    }
    try {
      // hook 的补齐／重试独立于文件轮询，卸载时必须一并停止。
      entry.task.dispose?.();
    } finally {
      if (this.entries.size === 0) this.stopLoop();
    }
  }

  private requestPoll(): void {
    if (this.eventTimer !== null) return;
    this.eventTimer = setTimeout(() => {
      this.eventTimer = null;
      this.tick();
    }, 100);
    this.eventTimer.unref();
  }

  private ensureLoop(): void {
    // 新任务、监听报错或漏事件时缩短已排定的慢轮询，避免推迟更早到期的轮询。
    if (this.timer && this.nextPollAt <= Date.now() + this.intervalMs) return;
    if (this.timer) clearTimeout(this.timer);
    this.scheduleTick(this.intervalMs);
  }

  /**
   * 自排程轮询：每轮结束后按当前通道健康度决定下一轮间隔——所有任务都有健康的
   * 事件通道时拉长到 {@link HEALTHY_INTERVAL_MS}，否则回落 {@link DbWatchOptions.intervalMs}。
   * （不用 setInterval：固定周期无法随通道状态伸缩。）
   */
  private scheduleTick(delay: number): void {
    this.nextPollAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = null;
      // tick 自身已兜住各类失败；这里再保一层，与旧 setInterval「一轮出错不致命」对齐。
      try {
        this.tick();
      } catch {
        /* 一轮轮询失败不能停掉共享兜底循环 */
      }
      if (this.entries.size > 0 && !this.timer) this.scheduleTick(this.pollIntervalMs());
    }, delay);
    // Don't keep the process alive just for the watcher.
    this.timer.unref();
  }

  /**
   * 当前兜底轮询周期。判定（保守优先，误判的代价只是暂时回到密集档）：
   * - 任一任务没有可用 watcher（不支持／报错被摘除）→ 轮询是唯一手段，密集档；
   * - 近期收到过事件且没有漏事件实证 → 事件通道可信，慢档；
   * - 其余（从未收到事件、或刚检出漏事件）→ 密集档。
   */
  private pollIntervalMs(): number {
    const now = Date.now();
    for (const entry of this.entries) {
      if (
        !this.watchers.has(entry.dir) ||
        entry.lastWatcherEventAt === undefined ||
        now - entry.lastWatcherEventAt >= EVENT_HEALTH_WINDOW_MS ||
        (entry.lastSilentChangeAt !== undefined &&
          now - entry.lastSilentChangeAt < UNRELIABLE_WINDOW_MS)
      )
        return this.intervalMs;
    }
    return HEALTHY_INTERVAL_MS;
  }

  private stopLoop(): void {
    if (this.eventTimer !== null) clearTimeout(this.eventTimer);
    this.eventTimer = null;
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private tick(): void {
    const at = Date.now();
    // 仅复用本轮目录项，下一轮重新发现新增和移除的 WAL 等文件。
    const listings = new Map<string, string[]>();
    const snapshots = new Map<string, ReturnType<typeof aggregate>>();
    for (const entry of this.entries) {
      let snapshot = snapshots.get(entry.dbPath);
      if (!snapshot) {
        snapshot = aggregate(entry.dbPath, listings);
        snapshots.set(entry.dbPath, snapshot);
      }
      const { total, files, signature } = snapshot;
      // A change is EITHER a size change OR an in-place content write (mtime
      // bump with constant size — the common case for steady-state WAL).
      if (signature !== entry.lastSignature) {
        entry.dirty = true;
        // 有 watcher 却超出正常事件延迟仍未见事件 → 通道漏事件的实证，短期回落密集档。
        // 偶发误判（事件恰好在轮询前一刻到达、回调尚未执行）代价只是回到旧的 1Hz。
        if (
          entry.lastSignature !== undefined &&
          this.watchers.has(entry.dir) &&
          (entry.lastWatcherEventAt === undefined ||
            at - entry.lastWatcherEventAt > SILENT_CHANGE_GRACE_MS)
        ) {
          entry.lastSilentChangeAt = at;
          if (this.timer) this.ensureLoop();
        }
      }
      // Skip if nothing new, or the previous hook run hasn't finished — its
      // trailing-edge re-check (driven by `dirty`) will catch what it missed.
      if (!entry.dirty || entry.running) continue;

      const prevTotal = entry.lastTotal;
      entry.lastTotal = total;
      entry.lastSignature = signature;
      entry.dirty = false;
      entry.running = true;

      snapshot.observation ??= {};
      const change: DbChange = {
        dbPath: entry.dbPath,
        prevTotal,
        total,
        delta: total - prevTotal,
        // 仅本轮共享文件读取；各 hook 的可变 payload 仍互相独立。
        files: files.map((file) => ({ ...file })),
        at,
        // 不把内部文件身份、准备回调或 Promise 带进通知和 IPC。
        observation: snapshot.observation,
      };
      // Fire-and-forget, but serialized per task via `running`. Hooks must
      // recompute their own delta (msgId diff, etc.) rather than trusting
      // `change.delta` to be exact — coalesced ticks fold multiple changes.
      Promise.resolve()
        .then(async () => {
          if (!this.entries.has(entry)) return;
          if (this.beforeChange) {
            snapshot.ready ??= Promise.resolve()
              .then(() => this.beforeChange!(entry.dbPath, snapshot.sharedIndex))
              .catch(() => false);
            if (!(await snapshot.ready)) {
              // 即使文件又恢复成旧签名，也要补读。复用共享轮询，不等慢档或下一次文件事件。
              entry.lastSignature = undefined;
              entry.lastTotal = prevTotal;
              if (this.entries.has(entry)) this.ensureLoop();
              return;
            }
          }
          if (this.entries.has(entry)) return entry.task.onDbFileChangeHook(change);
        })
        .catch(() => {
          /* a misbehaving hook must not break the loop or its peers */
        })
        .finally(() => {
          entry.running = false;
          if (entry.dirty && this.entries.has(entry)) this.requestPoll();
        });
    }
  }
}

/**
 * Sum the sizes of every file in `dbPath`'s directory whose name starts
 * with the db's basename. Missing dir / files are treated as size 0 — a db
 * that legitimately vanished reports `total = 0`, which is itself a change
 * worth surfacing.
 *
 * The `startsWith` match is intentionally broad ("any suffix counts"): it
 * catches the `-wal`/`-shm`/`-journal` family without hard-coding them. The
 * only practical false-positive would be an unrelated file that happens to
 * share the full `nt_msg.db` prefix in the same folder — QQ doesn't create
 * such files, so this is fine in practice.
 */
function aggregate(
  dbPath: string,
  listings?: Map<string, string[]>,
): {
  total: number;
  files: DbFileSize[];
  signature: string;
  sharedIndex?: string;
  observation?: object;
  ready?: Promise<boolean>;
} {
  const dir = dirname(dbPath);
  const base = basename(dbPath);
  let names: string[];
  try {
    names = listings?.get(dir) ?? readdirSync(dir);
    listings?.set(dir, names);
  } catch {
    return { total: 0, files: [], signature: '' };
  }
  const files: DbFileSize[] = [];
  let total = 0;
  let sharedIndex: string | undefined;
  for (const name of names) {
    if (!name.startsWith(base)) continue;
    try {
      const path = join(dir, name);
      const st = name === `${base}-shm` ? statSync(path, { bigint: true }) : statSync(path);
      if (!st.isFile()) continue;
      if (typeof st.ino === 'bigint' && typeof st.dev === 'bigint')
        sharedIndex = sharedIndexIdentity({ dev: st.dev, ino: st.ino });
      const size = Number(st.size);
      files.push({ name, size, mtimeMs: Number(st.mtimeMs) });
      total += size;
    } catch {
      /* file disappeared between readdir and stat — skip it */
    }
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  // 签名用「名字:大小:mtime」直接拼接：与 JSON.stringify 整个数组等价的变更检测，
  // 省掉每轮一遍的序列化分配（每秒一次、目录里文件越多越明显）。
  let signature = sharedIndex ?? '';
  for (const file of files) signature += `${file.name}:${file.size}:${file.mtimeMs};`;
  return { total, files, signature, sharedIndex };
}
