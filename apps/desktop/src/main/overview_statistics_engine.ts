import { createHash } from 'node:crypto';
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
} from '@weq/db/aux-sqlite';

const requireFromHere = createRequire(import.meta.url);
const CHECKPOINT_MS = 60_000;
const DAY_MS = 86_400_000;
const RECENT_GRACE_MS = 3_600_000;
const MIGRATION_BATCH_SIZE = 5_000;
const MAX_SQLITE_INT64 = (1n << 63n) - 1n;

export type OverviewMessageDirection = 'received' | 'sent';
export interface OverviewMessageObservation {
  source: string;
  direction: OverviewMessageDirection;
  identity: string;
  at: number;
  groupSeq?: { conv: string; seq: string };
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

export class OverviewStatisticsEngine {
  private readonly directory: string;
  private db?: DatabaseSync;
  private readonly sourceIds = new Map<string, number>();
  private readonly convIds = new Map<string, number>();
  private hasLegacyObservations = false;
  private deferredReported = false;
  private lastPruneAt = 0;

  constructor(directory: string) {
    this.directory = directory;
  }

  syncMode(): number | null {
    if (!this.db) return null;
    return Number(
      (this.db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous,
    );
  }

  open(launchedAt: number, now: number, emit?: StorageOptimizationListener): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
    const dbPath = join(this.directory, 'overview.sqlite');
    const db = new DatabaseSync(dbPath);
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
      db.prepare('INSERT OR IGNORE INTO runtime (id, started_at) VALUES (1, ?)').run(launchedAt);
      this.hasLegacyObservations = this.tableExists(db, 'message_observations');
      if (this.hasLegacyObservations) {
        try {
          this.migrateLegacy(db, now, Number.POSITIVE_INFINITY, emit);
        } catch {
          // 锁竞争或磁盘满时保留双读状态，留待后续维护或下次启动续迁。
        }
      } else {
        db.prepare("INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('version', '2')").run();
        this.ensureIncrementalVacuum(db, false, true, emit);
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
          emit?.({
            type: 'deferred',
            reason: storageErrorMessage(error),
            beforeBytes: sqliteSetBytes(dbPath),
          });
        }
      } catch {
        /* ignore */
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

  private migrateLegacy(
    db: DatabaseSync,
    now: number,
    maxBatches = Number.POSITIVE_INFINITY,
    emit?: StorageOptimizationListener,
  ): boolean {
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
      emit?.({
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
        const recentFloor = now - DAY_MS - RECENT_GRACE_MS;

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
              emit?.({
                type: 'progress',
                stage: 'reclaiming',
                stageLabel: '正在回收死页…',
              });
              this.ensureIncrementalVacuum(db, true, false, emit);
              const afterBytes = sqliteSetBytes(dbPath);
              emit?.({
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
            emit?.({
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
          emit?.({
            type: 'complete',
            beforeBytes,
            afterBytes,
            reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
          });
        } else {
          this.deferredReported = true;
          emit?.({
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
          emit?.({ type: 'deferred', reason, beforeBytes });
        }
      } else {
        emit?.({ type: 'failed', reason });
      }
      throw error;
    }
  }

  ensureIncrementalVacuum(
    db: DatabaseSync,
    forceReclaim: boolean,
    emitStandalone = false,
    emit?: StorageOptimizationListener,
  ): void {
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
          emit?.({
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
            emit?.({
              type: 'start',
              beforeBytes,
              stage: 'reclaiming',
              stageLabel: '正在回收死页…',
            });
          }
          this.deferredReported = false;
          const afterBytes = sqliteSetBytes(dbPath);
          emit?.({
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
          emit?.({ type: 'deferred', reason, beforeBytes });
        } else {
          emit?.({ type: 'failed', reason });
        }
      }
    }
  }

  resumeMaintenance(
    launchedAt: number,
    now: number,
    maxMigrationBatches = Number.POSITIVE_INFINITY,
    emit?: StorageOptimizationListener,
  ): void {
    const db = this.open(launchedAt, now, emit);
    if (this.hasLegacyObservations) this.migrateLegacy(db, now, maxMigrationBatches, emit);
    this.pruneRecent(db, now, true);
  }

  private pruneRecent(db: DatabaseSync, now: number, force = false): void {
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

  persistClock(
    launchedAt: number,
    now: number,
    wholeMs: number,
    emit?: StorageOptimizationListener,
  ): void {
    const db = this.open(launchedAt, now, emit);
    if (!wholeMs) return;
    db.prepare('UPDATE runtime SET elapsed_ms = elapsed_ms + ? WHERE id = 1').run(wholeMs);
  }

  ensureSource(
    launchedAt: number,
    source: string,
    now: number,
    emit?: StorageOptimizationListener,
  ): void {
    const db = this.open(launchedAt, now, emit);
    db.prepare('INSERT OR IGNORE INTO message_totals (source, started_at) VALUES (?, ?)').run(
      source,
      now,
    );
  }

  flush(
    launchedAt: number,
    now: number,
    observations: readonly OverviewMessageObservation[],
    emit?: StorageOptimizationListener,
  ): string[] {
    if (!observations.length) return [];
    const db = this.open(launchedAt, now, emit);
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
    const recentFloor = now - DAY_MS - RECENT_GRACE_MS;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { source, direction, identity, at, groupSeq } of observations) {
        if (checkLegacy?.get(source, direction, hash32(identity))) continue;
        const sourceId = this.intern(db, this.sourceIds, 'dict_source', source);
        const dirCode = direction === 'sent' ? 1 : 0;
        let inserted = false;
        if (groupSeq) {
          if (!checkHash.get(sourceId, 0, hash16(identity))) {
            const convId = this.intern(db, this.convIds, 'dict_conv', groupSeq.conv);
            inserted = this.recordGroupSeq(db, sourceId, convId, BigInt(groupSeq.seq));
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
        changed.add(source);
      }
      this.pruneRecent(db, now);
      db.exec('COMMIT');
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
    return [...changed];
  }

  snapshot(
    launchedAt: number,
    now: number,
    source?: string,
    emit?: StorageOptimizationListener,
  ): {
    saved: RuntimeRow;
    messages: {
      startedAt: number;
      received: number;
      sent: number;
      received24h: number;
      sent24h: number;
      lastReceivedAt: number | null;
    } | null;
  } {
    const db = this.open(launchedAt, now, emit);
    const saved = db
      .prepare('SELECT started_at, elapsed_ms FROM runtime WHERE id = 1')
      .get() as RuntimeRow;
    if (!source) return { saved, messages: null };
    const readTotals = db.prepare(
      'SELECT started_at, received, sent, last_received FROM message_totals WHERE source = ?',
    );
    let totals = readTotals.get(source) as TotalsRow | undefined;
    if (!totals) {
      this.ensureSource(launchedAt, source, now, emit);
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
      saved,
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

  close(): void {
    this.sourceIds.clear();
    this.convIds.clear();
    this.db?.close();
    this.db = undefined;
  }
}
