import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  isStorageDeferrableError,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  type StorageOptimizationListener,
} from '@weq/db';
import { getLogger } from '@weq/service';
import { lockOwnerFile } from './account_instances';

const requireFromHere = createRequire(import.meta.url);
const logger = getLogger().child({ scope: 'overview-statistics' });
const CHECKPOINT_MS = 60_000;
const FLUSH_MS = 1_000;
const DAY_MS = 86_400_000;
const RECENT_GRACE_MS = 3_600_000;
const MIGRATION_BATCH_SIZE = 5_000;
const MAX_SQLITE_INT64 = (1n << 63n) - 1n;

type MessageDirection = 'received' | 'sent';
type MessageObservation = {
  source: string;
  direction: MessageDirection;
  identity: string;
  at: number;
  /** 群消息接收可直接按 `(source_id, conv_id, seq)` 连续区间无损去重。 */
  groupSeq?: { conv: string; seq: bigint };
};

interface IncomingMessage {
  kind: 'c2c' | 'group';
  conv: string;
  msgSeq: string | bigint;
  msgRandom?: string | bigint;
  senderUid: string;
  senderUin: string | bigint;
  sendTime: string | bigint;
}

interface Clock {
  wall(): number;
  steady(): number;
}

type RuntimeRow = { started_at: number; elapsed_ms: number };
type TotalsRow = {
  started_at: number;
  received: number;
  sent: number;
  last_received: number | null;
};

function hash16(identity: string): Buffer {
  return createHash('sha256').update(identity).digest().subarray(0, 16);
}

function hash32(identity: string): Buffer {
  return createHash('sha256').update(identity).digest();
}

function parsePositiveInt64(raw: string): bigint | null {
  if (!/^[1-9]\d{0,19}$/.test(raw)) return null;
  try {
    const value = BigInt(raw);
    return value > 0n && value <= MAX_SQLITE_INT64 ? value : null;
  } catch {
    return null;
  }
}

export class OverviewStatistics {
  private db?: DatabaseSync;
  private clockOwner?: DatabaseSync;
  private activeSince: number | undefined;
  private sleeping = false;
  private pendingTime = 0;
  private readonly launchedAt: number;
  private pending = new Map<string, MessageObservation>();
  private readonly messageListeners = new Map<string, Set<() => void>>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private readonly checkpoints: ReturnType<typeof setInterval>;
  private readonly sourceIds = new Map<string, number>();
  private readonly convIds = new Map<string, number>();
  private hasLegacyObservations = false;
  private deferredReported = false;
  private lastPruneAt = 0;
  private readonly onStorageOptimization?: StorageOptimizationListener;

  constructor(
    private readonly directory: string,
    private readonly clock: Clock = { wall: Date.now, steady: () => performance.now() },
    options?: { onStorageOptimization?: StorageOptimizationListener },
  ) {
    this.onStorageOptimization = options?.onStorageOptimization;
    this.launchedAt = clock.wall();
    this.runBackground(() => {
      this.claimClock();
      this.open();
    });
    this.checkpoints = setInterval(() => {
      this.runBackground(() => this.checkpoint());
      this.runBackground(() => this.flush());
      this.runBackground(() => this.resumeMaintenance());
    }, CHECKPOINT_MS).unref();
  }

  private claimClock() {
    if (this.clockOwner) return;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.clockOwner = lockOwnerFile(join(this.directory, 'runtime-owner.sqlite')) ?? undefined;
    if (this.clockOwner && !this.sleeping) this.activeSince = this.clock.steady();
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // Vite 的内置模块列表不识别 node:sqlite，交给宿主运行时加载。
    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(this.directory, 'overview.sqlite'));
    try {
      db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA journal_size_limit = 4194304;
        CREATE TABLE IF NOT EXISTS runtime (
          id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL,
          elapsed_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS message_totals (
          source TEXT PRIMARY KEY, started_at INTEGER NOT NULL,
          received INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0,
          last_received INTEGER
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS schema_meta (
          key TEXT PRIMARY KEY, value TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS dict_source (
          id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dict_conv (
          id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_dedup (
          source_id INTEGER NOT NULL,
          direction INTEGER NOT NULL,
          hash BLOB NOT NULL,
          PRIMARY KEY (source_id, direction, hash)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS message_seq_ranges (
          source_id INTEGER NOT NULL,
          conv_id INTEGER NOT NULL,
          start_seq INTEGER NOT NULL,
          end_seq INTEGER NOT NULL,
          PRIMARY KEY (source_id, conv_id, start_seq)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS message_recent_24h (
          source_id INTEGER NOT NULL,
          observed_at INTEGER NOT NULL,
          direction INTEGER NOT NULL,
          count INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (source_id, observed_at, direction)
        ) WITHOUT ROWID;
      `);
      db.prepare('INSERT OR IGNORE INTO runtime (id, started_at) VALUES (1, ?)').run(
        this.launchedAt,
      );
      this.hasLegacyObservations = this.tableExists(db, 'message_observations');
      if (this.hasLegacyObservations) {
        try {
          this.migrateLegacy(db);
        } catch (error) {
          // 锁竞争或磁盘满时保留双读状态，留待后续维护或下次启动续迁。
          logger.warn('迁移总览统计旧表暂缓', { error: String(error) });
        }
      } else {
        db.prepare("INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('version', '2')").run();
        this.ensureIncrementalVacuum(db, false, true);
      }
      this.db = db;
      return db;
    } catch (error) {
      try {
        if (
          isStorageDeferrableError(error) &&
          !this.deferredReported &&
          this.tableExists(db, 'message_observations')
        ) {
          this.deferredReported = true;
          this.onStorageOptimization?.({
            type: 'deferred',
            reason: storageErrorMessage(error),
            beforeBytes: sqliteSetBytes(join(this.directory, 'overview.sqlite')),
          });
        }
      } catch {
        /* 探测失败不掩盖原始错误 */
      }
      this.sourceIds.clear();
      this.convIds.clear();
      db.close();
      throw error;
    }
  }

  private tableExists(db: DatabaseSync, name: string): boolean {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  }

  private intern(
    db: DatabaseSync,
    cache: Map<string, number>,
    table: 'dict_source' | 'dict_conv',
    val: string,
  ): number {
    const cached = cache.get(val);
    if (cached !== undefined) return cached;
    const found = db.prepare(`SELECT id FROM ${table} WHERE val = ?`).get(val) as
      | { id: number }
      | undefined;
    if (found) {
      const id = Number(found.id);
      cache.set(val, id);
      return id;
    }
    const id = Number(db.prepare(`INSERT INTO ${table} (val) VALUES (?)`).run(val).lastInsertRowid);
    cache.set(val, id);
    return id;
  }

  private lookupSourceId(db: DatabaseSync, source: string): number | undefined {
    const cached = this.sourceIds.get(source);
    if (cached !== undefined) return cached;
    const found = db.prepare('SELECT id FROM dict_source WHERE val = ?').get(source) as
      | { id: number }
      | undefined;
    if (!found) return undefined;
    const id = Number(found.id);
    this.sourceIds.set(source, id);
    return id;
  }

  /**
   * 原子分批迁移旧 `message_observations`：
   * 1. 先移除触发器与占一半体积的 `message_observations_by_time` 冗余索引，降低低磁盘压力；
   * 2. 每批 5,000 行在同一事务内写入 `message_dedup`（16B SHA-256 前缀）+ 24h 热表并删除原行，
   *    任意时刻崩溃或磁盘满均可幂等续迁，双读不丢不错；
   * 3. 全部迁完后删旧表并切换 `auto_vacuum=INCREMENTAL` 回收死页。
   */
  private migrateLegacy(db: DatabaseSync, maxBatches = Number.POSITIVE_INFINITY): boolean {
    if (!this.tableExists(db, 'message_observations')) {
      this.hasLegacyObservations = false;
      return true;
    }
    const dbPath = join(this.directory, 'overview.sqlite');
    const beforeBytes = sqliteSetBytes(dbPath);
    const totalRows = Number(
      (
        db.prepare('SELECT COUNT(*) AS n FROM message_observations').get() as
          | { n: number }
          | undefined
      )?.n ?? 0,
    );
    const totalBatches = Math.max(1, Math.ceil(totalRows / MIGRATION_BATCH_SIZE));
    let started = false;
    const ensureStarted = () => {
      if (started) return;
      started = true;
      this.onStorageOptimization?.({
        type: 'start',
        beforeBytes,
        totalUnits: totalBatches,
        stage: 'migrating',
        stageLabel: '正在压缩总览统计旧表…',
      });
    };
    if (!this.deferredReported) ensureStarted();

    try {
      return withSyncFull(db, () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec(`
        DROP TRIGGER IF EXISTS update_message_totals;
        DROP INDEX IF EXISTS message_observations_by_time;
      `);
          db.exec('COMMIT');
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* ignore */
          }
          throw error;
        }
        ensureStarted();

        const selectBatch = db.prepare(`
      SELECT source, direction, identity, observed_at
      FROM message_observations
      ORDER BY source, direction, identity
      LIMIT ?
    `);
        const insertDedup = db.prepare(
          'INSERT OR IGNORE INTO message_dedup (source_id, direction, hash) VALUES (?, ?, ?)',
        );
        const insertRecent = db.prepare(`
      INSERT INTO message_recent_24h (source_id, observed_at, direction, count)
      VALUES (?, ?, ?, 1)
      ON CONFLICT (source_id, observed_at, direction) DO UPDATE SET count = count + 1
    `);
        const deleteLegacy = db.prepare(
          'DELETE FROM message_observations WHERE source = ? AND direction = ? AND identity = ?',
        );
        const recentFloor = this.clock.wall() - DAY_MS - RECENT_GRACE_MS;

        let batches = 0;
        while (batches < maxBatches) {
          db.exec('BEGIN IMMEDIATE');
          try {
            const rows = selectBatch.all(MIGRATION_BATCH_SIZE) as Array<{
              source: string;
              direction: string;
              identity: Uint8Array;
              observed_at: number;
            }>;
            if (!rows.length) {
              db.exec('DROP TABLE message_observations;');
              db.prepare(
                "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('version', '2')",
              ).run();
              db.exec('COMMIT');
              this.hasLegacyObservations = false;
              this.deferredReported = false;
              this.onStorageOptimization?.({
                type: 'progress',
                stage: 'reclaiming',
                stageLabel: '正在回收死页…',
              });
              this.ensureIncrementalVacuum(db, true);
              const afterBytes = sqliteSetBytes(dbPath);
              this.onStorageOptimization?.({
                type: 'complete',
                beforeBytes,
                afterBytes,
                reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
              });
              return true;
            }
            for (const row of rows) {
              const sourceId = this.intern(db, this.sourceIds, 'dict_source', String(row.source));
              const dir = row.direction === 'sent' ? 1 : 0;
              const rawBytes = Buffer.from(row.identity);
              const digest16 = rawBytes.length > 16 ? rawBytes.subarray(0, 16) : rawBytes;
              insertDedup.run(sourceId, dir, digest16);
              const observedAt = Number(row.observed_at);
              if (observedAt > recentFloor) insertRecent.run(sourceId, observedAt, dir);
              deleteLegacy.run(row.source, row.direction, row.identity);
            }
            db.exec('COMMIT');
            batches++;
            this.onStorageOptimization?.({
              type: 'progress',
              doneUnits: Math.min(batches, totalBatches),
              totalUnits: totalBatches,
              stage: 'migrating',
            });
          } catch (error) {
            try {
              db.exec('ROLLBACK');
            } catch {
              /* ignore */
            }
            this.sourceIds.clear();
            throw error;
          }
        }
        this.hasLegacyObservations = this.tableExists(db, 'message_observations');
        if (!this.hasLegacyObservations) {
          this.deferredReported = false;
          const afterBytes = sqliteSetBytes(dbPath);
          this.onStorageOptimization?.({
            type: 'complete',
            beforeBytes,
            afterBytes,
            reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
          });
        } else {
          this.deferredReported = true;
          this.onStorageOptimization?.({
            type: 'deferred',
            reason: '本轮已达到分批上限，剩余记录稍后继续迁移',
            beforeBytes,
          });
        }
        return !this.hasLegacyObservations;
      });
    } catch (error) {
      const reason = storageErrorMessage(error);
      if (isStorageDeferrableError(error)) {
        if (started || !this.deferredReported) {
          this.deferredReported = true;
          this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
        }
      } else {
        this.onStorageOptimization?.({ type: 'failed', reason });
      }
      throw error;
    }
  }

  private ensureIncrementalVacuum(db: DatabaseSync, forceReclaim: boolean, emitStandalone = false) {
    const dbPath = join(this.directory, 'overview.sqlite');
    let startedStandalone = false;
    const beforeBytes = emitStandalone ? sqliteSetBytes(dbPath) : undefined;
    try {
      const mode = Number(
        (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
      );
      if (mode !== 2) {
        if (emitStandalone && !this.deferredReported) {
          startedStandalone = true;
          this.onStorageOptimization?.({
            type: 'start',
            beforeBytes,
            stage: 'reclaiming',
            stageLabel: '正在回收死页…',
          });
        }
        withSyncFull(db, () => {
          db.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;');
        });
        if (emitStandalone) {
          if (!startedStandalone) {
            this.onStorageOptimization?.({
              type: 'start',
              beforeBytes,
              stage: 'reclaiming',
              stageLabel: '正在回收死页…',
            });
          }
          this.deferredReported = false;
          const afterBytes = sqliteSetBytes(dbPath);
          this.onStorageOptimization?.({
            type: 'complete',
            beforeBytes,
            afterBytes,
            reclaimedBytes:
              beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
          });
        }
      } else if (forceReclaim) {
        withSyncFull(db, () => {
          db.exec(
            'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);',
          );
        });
      }
    } catch (error) {
      if (startedStandalone) {
        const reason = storageErrorMessage(error);
        if (isStorageDeferrableError(error)) {
          this.deferredReported = true;
          this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
        } else {
          this.onStorageOptimization?.({ type: 'failed', reason });
        }
      }
      /* 并发读锁或磁盘空间不足时留待后续维护重试，不破坏已提交迁移 */
    }
  }

  /** 供后台周期维护或测试触发断点续迁与热表清理。 */
  resumeMaintenance(maxMigrationBatches = Number.POSITIVE_INFINITY) {
    const db = this.open();
    if (this.hasLegacyObservations) this.migrateLegacy(db, maxMigrationBatches);
    this.pruneRecent(db, true);
  }

  private pruneRecent(db: DatabaseSync, force = false) {
    const now = this.clock.wall();
    if (!force && now - this.lastPruneAt < CHECKPOINT_MS) return;
    this.lastPruneAt = now;
    const cutoff = now - DAY_MS - RECENT_GRACE_MS;
    const res = db.prepare('DELETE FROM message_recent_24h WHERE observed_at <= ?').run(cutoff);
    if (Number(res.changes) > 0) {
      try {
        withSyncFull(db, () => {
          db.exec('PRAGMA incremental_vacuum(256);');
        });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 群消息连续序号区间无损去重：若 `seq` 已落在 `[start_seq, end_seq]` 内返回 false；
   * 否则插入并与相邻左右区间自动合并，返回 true。
   */
  private recordGroupSeq(db: DatabaseSync, sourceId: number, convId: number, seq: bigint): boolean {
    const findLeft = db.prepare(`
      SELECT start_seq, end_seq FROM message_seq_ranges
      WHERE source_id = ? AND conv_id = ? AND start_seq <= ?
      ORDER BY start_seq DESC LIMIT 1
    `);
    findLeft.setReadBigInts(true);
    const left = findLeft.get(sourceId, convId, seq) as
      | { start_seq: bigint; end_seq: bigint }
      | undefined;
    if (left && left.end_seq >= seq) return false;

    const findRight = db.prepare(`
      SELECT start_seq, end_seq FROM message_seq_ranges
      WHERE source_id = ? AND conv_id = ? AND start_seq = ?
    `);
    findRight.setReadBigInts(true);
    const right =
      seq < MAX_SQLITE_INT64
        ? (findRight.get(sourceId, convId, seq + 1n) as
            | { start_seq: bigint; end_seq: bigint }
            | undefined)
        : undefined;

    const mergeLeft = left !== undefined && left.end_seq + 1n === seq;
    if (mergeLeft && right) {
      db.prepare(
        'DELETE FROM message_seq_ranges WHERE source_id = ? AND conv_id = ? AND start_seq = ?',
      ).run(sourceId, convId, right.start_seq);
      db.prepare(
        'UPDATE message_seq_ranges SET end_seq = ? WHERE source_id = ? AND conv_id = ? AND start_seq = ?',
      ).run(right.end_seq, sourceId, convId, left.start_seq);
    } else if (mergeLeft) {
      db.prepare(
        'UPDATE message_seq_ranges SET end_seq = ? WHERE source_id = ? AND conv_id = ? AND start_seq = ?',
      ).run(seq, sourceId, convId, left.start_seq);
    } else if (right) {
      db.prepare(
        'UPDATE message_seq_ranges SET start_seq = ? WHERE source_id = ? AND conv_id = ? AND start_seq = ?',
      ).run(seq, sourceId, convId, right.start_seq);
    } else {
      db.prepare(
        'INSERT INTO message_seq_ranges (source_id, conv_id, start_seq, end_seq) VALUES (?, ?, ?, ?)',
      ).run(sourceId, convId, seq, seq);
    }
    return true;
  }

  private runBackground(action: () => void) {
    try {
      action();
    } catch (error) {
      logger.warn('保存总览统计失败', { error: String(error) });
    }
  }

  private consumeClock() {
    if (this.activeSince === undefined) return;
    const now = this.clock.steady();
    this.pendingTime += Math.max(0, now - this.activeSince);
    this.activeSince = now;
  }

  private persistClock() {
    const wholeMs = Math.floor(this.pendingTime);
    const db = this.open();
    if (!wholeMs) return;
    db.prepare('UPDATE runtime SET elapsed_ms = elapsed_ms + ? WHERE id = 1').run(wholeMs);
    this.pendingTime -= wholeMs;
  }

  checkpoint() {
    this.claimClock();
    if (!this.clockOwner) return;
    this.consumeClock();
    this.persistClock();
  }

  suspend = () => {
    this.consumeClock();
    this.activeSince = undefined;
    this.sleeping = true;
    if (this.clockOwner) this.runBackground(() => this.persistClock());
  };

  resume = () => {
    if (!this.sleeping) return;
    this.sleeping = false;
    if (this.clockOwner) this.activeSince = this.clock.steady();
    else this.runBackground(() => this.claimClock());
  };

  startSource(source: string) {
    this.runBackground(() => this.ensureSource(source));
  }

  private ensureSource(source: string) {
    this.open()
      .prepare('INSERT OR IGNORE INTO message_totals (source, started_at) VALUES (?, ?)')
      .run(source, this.clock.wall());
  }

  receive(
    source: string,
    self: { uid?: string; uin: string },
    row: IncomingMessage,
    at = this.clock.wall(),
    watchedSince = 0,
  ) {
    const senderUin = String(row.senderUin);
    if (
      !row.conv ||
      !/^u_[A-Za-z0-9_-]+$/.test(row.senderUid) ||
      row.senderUid === self.uid ||
      senderUin === self.uin
    )
      return;
    const sentAt = Number(row.sendTime) * 1000;
    const sequence = String(row.msgSeq);
    if (!Number.isSafeInteger(sentAt) || sentAt <= 0 || !/^[1-9]\d*$/.test(sequence)) return;
    // 本地库可能在网络恢复后晚到。排除监听前的历史，监听后的新插入不限投递延迟。
    if (sentAt < watchedSince) return;
    const randomValue = String(row.msgRandom ?? '');
    const random = /^-?\d{1,20}$/.test(randomValue) ? BigInt.asUintN(32, BigInt(randomValue)) : 0n;
    const identity = JSON.stringify([
      row.kind,
      row.conv,
      sequence,
      row.senderUid,
      random ? String(random) : sentAt,
    ]);
    const parsedSeq = row.kind === 'group' ? parsePositiveInt64(sequence) : null;
    this.queue({
      source,
      direction: 'received',
      identity,
      at,
      ...(parsedSeq !== null ? { groupSeq: { conv: row.conv, seq: parsedSeq } } : {}),
    });
  }

  send(source: string, identity: string = randomUUID(), at = this.clock.wall()) {
    this.queue({ source, direction: 'sent', identity, at });
  }

  onMessagesChanged(source: string, listener: () => void): () => void {
    const listeners = this.messageListeners.get(source) ?? new Set<() => void>();
    listeners.add(listener);
    this.messageListeners.set(source, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.messageListeners.get(source) === listeners)
        this.messageListeners.delete(source);
    };
  }

  private queue(observation: MessageObservation) {
    const key = JSON.stringify([observation.source, observation.direction, observation.identity]);
    if (!this.pending.has(key)) this.pending.set(key, observation);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.runBackground(() => this.flush());
    }, FLUSH_MS).unref();
  }

  private flush() {
    if (!this.pending.size) return;
    const db = this.open();
    const checkLegacy = this.hasLegacyObservations
      ? db.prepare(
          'SELECT 1 FROM message_observations WHERE source = ? AND direction = ? AND identity = ?',
        )
      : undefined;
    const checkHash = db.prepare(
      'SELECT 1 FROM message_dedup WHERE source_id = ? AND direction = ? AND hash = ?',
    );
    const insertDedup = db.prepare(
      'INSERT OR IGNORE INTO message_dedup (source_id, direction, hash) VALUES (?, ?, ?)',
    );
    const upsertTotals = db.prepare(`
      INSERT INTO message_totals (source, started_at, received, sent, last_received)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (source) DO UPDATE SET
        started_at = MIN(started_at, excluded.started_at),
        received = received + excluded.received,
        sent = sent + excluded.sent,
        last_received = COALESCE(MAX(last_received, excluded.last_received),
                                 last_received, excluded.last_received)
    `);
    const upsertRecent = db.prepare(`
      INSERT INTO message_recent_24h (source_id, observed_at, direction, count)
      VALUES (?, ?, ?, 1)
      ON CONFLICT (source_id, observed_at, direction) DO UPDATE SET count = count + 1
    `);

    const changed = new Set<string>();
    const recentFloor = this.clock.wall() - DAY_MS - RECENT_GRACE_MS;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { source, direction, identity, at, groupSeq } of this.pending.values()) {
        if (checkLegacy?.get(source, direction, hash32(identity))) continue;
        const sourceId = this.intern(db, this.sourceIds, 'dict_source', source);
        const dirCode = direction === 'sent' ? 1 : 0;
        let inserted = false;
        if (groupSeq) {
          // 兼顾旧库迁入的 16B hash：若曾以旧格式记录过，直接命中去重而不重复计数。
          if (!checkHash.get(sourceId, 0, hash16(identity))) {
            const convId = this.intern(db, this.convIds, 'dict_conv', groupSeq.conv);
            inserted = this.recordGroupSeq(db, sourceId, convId, groupSeq.seq);
          }
        } else {
          const { changes } = insertDedup.run(sourceId, dirCode, hash16(identity));
          inserted = Number(changes) > 0;
        }
        if (!inserted) continue;
        upsertTotals.run(
          source,
          at,
          dirCode === 0 ? 1 : 0,
          dirCode === 1 ? 1 : 0,
          dirCode === 0 ? at : null,
        );
        if (at > recentFloor) upsertRecent.run(sourceId, at, dirCode);
        if (this.messageListeners.has(source)) changed.add(source);
      }
      this.pruneRecent(db);
      db.exec('COMMIT');
      this.pending.clear();
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      this.sourceIds.clear();
      this.convIds.clear();
      throw error;
    }
    for (const source of changed) {
      for (const listener of this.messageListeners.get(source) ?? []) listener();
    }
  }

  snapshot(source?: string) {
    this.flush();
    const db = this.open();
    const saved = db
      .prepare('SELECT started_at, elapsed_ms FROM runtime WHERE id = 1')
      .get() as RuntimeRow;
    const active =
      this.activeSince === undefined ? 0 : Math.max(0, this.clock.steady() - this.activeSince);
    const runtime = {
      startedAt: saved.started_at,
      counting: this.activeSince !== undefined,
      totalSeconds: Math.floor((saved.elapsed_ms + this.pendingTime + active) / 1000),
    };
    if (!source) return { runtime, messages: null };
    const now = this.clock.wall();
    const readTotals = db.prepare(
      'SELECT started_at, received, sent, last_received FROM message_totals WHERE source = ?',
    );
    let totals = readTotals.get(source) as TotalsRow | undefined;
    if (!totals) {
      this.ensureSource(source);
      totals = readTotals.get(source) as TotalsRow;
    }
    let received24h = 0;
    let sent24h = 0;
    const sourceId = this.lookupSourceId(db, source);
    if (sourceId !== undefined) {
      const recent = db
        .prepare(`
          SELECT COALESCE(SUM(count) FILTER (WHERE direction = 0), 0) AS received_24h,
                 COALESCE(SUM(count) FILTER (WHERE direction = 1), 0) AS sent_24h
          FROM message_recent_24h
          WHERE source_id = ? AND observed_at > ? AND observed_at <= ?
        `)
        .get(sourceId, now - DAY_MS, now) as { received_24h: number; sent_24h: number };
      received24h += Number(recent.received_24h);
      sent24h += Number(recent.sent_24h);
    }
    if (this.hasLegacyObservations) {
      const legacy = db
        .prepare(`
          SELECT COUNT(*) FILTER (WHERE direction = 'received') AS received_24h,
                 COUNT(*) FILTER (WHERE direction = 'sent') AS sent_24h
          FROM message_observations
          WHERE source = ? AND observed_at > ? AND observed_at <= ?
        `)
        .get(source, now - DAY_MS, now) as { received_24h: number; sent_24h: number };
      received24h += Number(legacy.received_24h);
      sent24h += Number(legacy.sent_24h);
    }
    return {
      runtime,
      messages: {
        startedAt: totals.started_at,
        received: totals.received,
        sent: totals.sent,
        received24h,
        sent24h,
        lastReceivedAt: totals.last_received,
      },
    };
  }

  close() {
    clearInterval(this.checkpoints);
    clearTimeout(this.flushTimer);
    this.messageListeners.clear();
    if (this.clockOwner) this.runBackground(() => this.checkpoint());
    this.runBackground(() => this.flush());
    this.clockOwner?.close();
    this.db?.close();
  }
}

let hostStatistics: OverviewStatistics | undefined;

export function startOverviewStatistics(
  dataRoot: string,
  options?: { onStorageOptimization?: StorageOptimizationListener },
) {
  hostStatistics ??= new OverviewStatistics(join(dataRoot, 'statistics'), undefined, options);
  return hostStatistics;
}

export function overviewStatistics(): OverviewStatistics | undefined {
  return hostStatistics;
}
