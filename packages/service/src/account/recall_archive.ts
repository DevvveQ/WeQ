import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { NtHelperBinding, SqlValue } from '@weq/native';
import type { C2cMsg, GroupMsg } from '@weq/db';
import {
  isStorageDeferrableError,
  scheduleDatabase,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  withSyncFullAsync,
  type StorageOptimizationListener,
} from '@weq/db';
import { decodeMessage } from '@weqbot/protocol';
import { decodePushEnvelope } from '@weqbot/protocol/push';
import { wrapClientMessage } from '@weqbot/protocol/qq-sync';
import type { RecallTarget, ObservedPush } from '@weqbot/protocol/qq-sync';
import { toGapMessage, type GapFetchedMessage } from './gap_history';
import { toRenderElements } from './msg_view';
import type { UnreadSequenceRange } from './unread_info';

const requireFromHere = createRequire(import.meta.url);
const zlib = requireFromHere('node:zlib') as typeof import('node:zlib');

type Native = Pick<NtHelperBinding, 'executeSql' | 'executeSqlWrite' | 'closeDb'>;
type StoredRecall = RecallTarget & { at: number; localId?: string };
const NATIVE_PAGE_ROWS = 128;
const WRITE_ROWS = 64;
const COLD_CHUNK_SIZE = 64;
const CHUNK_LRU_LIMIT = 64;
const PENDING_KIND = "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.kind') END";
const PENDING_CONV = "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.conv') END";
const retentionTables = [
  {
    table: 'recall_snapshot',
    index: 'recall_snapshot_unrecalled_age',
    at: 'observed',
    limit: 10_000,
  },
  { table: 'recall_pending', index: 'recall_pending_age', at: 'at', limit: 1_000 },
] as const;

function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === 'bigint' ? { __bigint: String(item) } : item,
  );
}
function parse<T>(value: unknown): T {
  return JSON.parse(String(value), (_key, item) =>
    item && typeof item === 'object' && typeof item.__bigint === 'string'
      ? BigInt(item.__bigint)
      : item,
  ) as T;
}

function toSafeInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function compareSignedId(a: string, b: string): number {
  const aNeg = a.startsWith('-');
  const bNeg = b.startsWith('-');
  if (aNeg !== bNeg) return aNeg ? -1 : 1;
  if (aNeg) {
    const av = BigInt(a);
    const bv = BigInt(b);
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareRetainedOrder(
  a: { seq: bigint; sendTime: number; msgId: string },
  b: { seq: bigint; sendTime: number; msgId: string },
): number {
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  if (a.sendTime !== b.sendTime) return a.sendTime - b.sendTime;
  return compareSignedId(a.msgId, b.msgId);
}

function compressColdPayloads(payloads: string[]): Buffer {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(payloads), 'utf8'));
}

function decompressColdPayloads(blob: Uint8Array): string[] {
  return JSON.parse(zlib.zstdDecompressSync(blob).toString('utf8')) as string[];
}

/** 来源由存储位置确定，旧留存副本也能在读取时补齐。 */
function markRetained(message: GapFetchedMessage): GapFetchedMessage {
  return message.recall ? { ...message, recall: { ...message.recall, retained: true } } : message;
}

/**
 * 独立于 QQ 库的原文副本。
 * - 热表 `recall_snapshot` 存未撤回快照（保留 7 天、上限 1 万条），`recall_hot_meta` 抽存 `send_time`；
 * - 已撤回正文迁出至冷表：`recall_cold_staging`（<64 条暂存）+ `recall_cold_index`（含提取的 `send_time` 列）
 *   + `recall_cold_chunks`（64 条不可变 zstd 块），去除重复 `identity` 索引并启用 `auto_vacuum=INCREMENTAL`。
 */
export class RecallArchive {
  private ready?: Promise<void>;
  private writes: Promise<unknown> = Promise.resolve();
  private recoveredPending = false;
  private readonly chunkCache = new Map<number, string[]>();

  constructor(
    private readonly nt: Native,
    readonly path: string,
    private readonly protects: (kind: 'c2c' | 'group', conv: string) => boolean,
    private readonly onRecall: (message: GapFetchedMessage) => void,
    private readonly onStorageOptimization?: StorageOptimizationListener,
  ) {}

  private getCachedChunk(chunkId: number): string[] | undefined {
    const cached = this.chunkCache.get(chunkId);
    if (!cached) return undefined;
    this.chunkCache.delete(chunkId);
    this.chunkCache.set(chunkId, cached);
    return cached;
  }

  private putCachedChunk(chunkId: number, payloads: string[]): string[] {
    this.chunkCache.delete(chunkId);
    this.chunkCache.set(chunkId, payloads);
    if (this.chunkCache.size > CHUNK_LRU_LIMIT) {
      const oldest = this.chunkCache.keys().next().value;
      if (oldest !== undefined) this.chunkCache.delete(oldest);
    }
    return payloads;
  }

  private async resolveColdPayloads(
    refs: Array<{ chunkId: number; chunkIdx: number }>,
  ): Promise<string[]> {
    const missing = new Set<number>();
    for (const ref of refs) {
      if (!this.getCachedChunk(ref.chunkId)) missing.add(ref.chunkId);
    }
    if (missing.size > 0) {
      const ids = [...missing];
      for (let i = 0; i < ids.length; i += 64) {
        const batch = ids.slice(i, i + 64);
        const rows = await this.nt.executeSql(
          this.path,
          `SELECT id, zstd_blob FROM recall_cold_chunks WHERE id IN (${batch.map(() => '?').join(',')})`,
          batch,
        );
        for (const [id, blob] of rows) {
          if (blob instanceof Uint8Array) {
            this.putCachedChunk(Number(id), decompressColdPayloads(blob));
          }
        }
      }
    }
    return refs.map((ref) => {
      const chunk = this.getCachedChunk(ref.chunkId);
      return chunk?.[ref.chunkIdx] ?? '{}';
    });
  }

  private async prepare() {
    this.ready ??= (async () => {
      const existedBefore = existsSync(this.path) && sqliteSetBytes(this.path) > 0;
      mkdirSync(dirname(this.path), { recursive: true });
      if (!existsSync(this.path)) writeFileSync(this.path, '', { flag: 'wx', mode: 0o600 });
      if (!existedBefore) {
        try {
          await this.nt.executeSqlWrite(this.path, 'PRAGMA auto_vacuum = INCREMENTAL', null);
        } catch {
          /* 新库设置失败时沿用后续兜底 */
        }
      }
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE TABLE IF NOT EXISTS recall_snapshot (
          identity TEXT PRIMARY KEY, kind TEXT, conv TEXT, msg_id TEXT, seq INTEGER, sender TEXT, client_seq TEXT,
          observed INTEGER, recalled INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL)`,
        null,
      );
      const columns = await this.nt.executeSql(
        this.path,
        'PRAGMA table_info(recall_snapshot)',
        null,
      );
      const identityCol = columns.find((row) => row[1] === 'identity');
      if (!identityCol) {
        await this.nt.executeSqlWrite(
          this.path,
          'ALTER TABLE recall_snapshot ADD COLUMN identity TEXT',
          null,
        );
      }
      await this.nt.executeSqlWrite(
        this.path,
        `UPDATE recall_snapshot SET identity=kind||':'||conv||':'||seq||':'||sender||':'||
         COALESCE(NULLIF(json_extract(payload,'$.msgRandom'),''),msg_id) WHERE identity IS NULL`,
        null,
      );
      // 仅当旧表未将 identity 设为 PRIMARY KEY 时保留唯一索引；否则去重删除冗余索引。
      const identityIsPk = Boolean(identityCol && Number(identityCol[5] ?? 0) > 0);
      let droppedDupIndex = false;
      if (identityIsPk) {
        const dup = await this.nt.executeSql(
          this.path,
          "SELECT 1 FROM sqlite_master WHERE type='index' AND name='recall_snapshot_identity'",
          null,
        );
        if (dup.length > 0) {
          await this.nt.executeSqlWrite(
            this.path,
            'DROP INDEX IF EXISTS recall_snapshot_identity',
            null,
          );
          droppedDupIndex = true;
        }
      } else {
        await this.nt.executeSqlWrite(
          this.path,
          'CREATE UNIQUE INDEX IF NOT EXISTS recall_snapshot_identity ON recall_snapshot(identity)',
          null,
        );
      }
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_snapshot_match ON recall_snapshot(kind,conv,seq,sender)',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_snapshot_id ON recall_snapshot(msg_id)',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_snapshot_unrecalled_scan ON recall_snapshot(recalled) WHERE recalled=0',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_snapshot_unrecalled_age ON recall_snapshot(observed) WHERE recalled=0',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE TABLE IF NOT EXISTS recall_hot_meta (
          identity TEXT PRIMARY KEY,
          send_time INTEGER NOT NULL
        ) WITHOUT ROWID`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE TRIGGER IF NOT EXISTS recall_snapshot_hot_meta_delete AFTER DELETE ON recall_snapshot
         BEGIN DELETE FROM recall_hot_meta WHERE identity = old.identity; END`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE TABLE IF NOT EXISTS recall_pending (identity TEXT PRIMARY KEY, at INTEGER, payload TEXT)',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_pending_age ON recall_pending(at)',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE INDEX IF NOT EXISTS recall_pending_scope ON recall_pending(${PENDING_KIND},${PENDING_CONV},at)`,
        null,
      );
      // 冷表：已撤回记录按 64 条不可变块 zstd 存储，send_time 独立成列。
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE TABLE IF NOT EXISTS recall_cold_chunks (
          id INTEGER PRIMARY KEY,
          row_count INTEGER NOT NULL,
          zstd_blob BLOB NOT NULL
        )`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE TABLE IF NOT EXISTS recall_cold_index (
          identity TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          conv TEXT NOT NULL,
          msg_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          sender TEXT NOT NULL,
          send_time INTEGER NOT NULL,
          chunk_id INTEGER NOT NULL,
          chunk_idx INTEGER NOT NULL
        ) WITHOUT ROWID`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_cold_match ON recall_cold_index(kind,conv,seq,send_time,msg_id)',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_cold_msg_id ON recall_cold_index(msg_id)',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        `CREATE TABLE IF NOT EXISTS recall_cold_staging (
          identity TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          conv TEXT NOT NULL,
          msg_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          sender TEXT NOT NULL,
          send_time INTEGER NOT NULL,
          payload TEXT NOT NULL
        ) WITHOUT ROWID`,
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_cold_staging_match ON recall_cold_staging(kind,conv,seq,send_time,msg_id)',
        null,
      );
      await this.nt.executeSqlWrite(
        this.path,
        'CREATE INDEX IF NOT EXISTS recall_cold_staging_msg_id ON recall_cold_staging(msg_id)',
        null,
      );
      await this.prepareRetention();

      const legacyCountRows = existedBefore
        ? await this.nt.executeSql(
            this.path,
            'SELECT COUNT(*) FROM recall_snapshot WHERE recalled = 1',
            null,
          )
        : [];
      const legacyRecalledCount = Number(legacyCountRows[0]?.[0] ?? 0);
      const hasLegacyWork = existedBefore && (legacyRecalledCount > 0 || droppedDupIndex);
      const beforeBytes = hasLegacyWork ? sqliteSetBytes(this.path) : undefined;
      let migrated = 0;
      let migrationDeferred: string | undefined;
      if (hasLegacyWork) {
        const totalBatches =
          legacyRecalledCount > 0
            ? Math.max(1, Math.ceil(legacyRecalledCount / COLD_CHUNK_SIZE))
            : undefined;
        this.onStorageOptimization?.({
          type: 'start',
          beforeBytes,
          ...(totalBatches !== undefined ? { totalUnits: totalBatches } : {}),
          stage: legacyRecalledCount > 0 ? 'migrating' : 'reclaiming',
          stageLabel: legacyRecalledCount > 0 ? '正在归档旧防撤回记录…' : '正在回收死页…',
        });
      }
      try {
        migrated = await this.migrateLegacyRecalledRows(
          legacyRecalledCount > 0
            ? Math.max(1, Math.ceil(legacyRecalledCount / COLD_CHUNK_SIZE))
            : undefined,
        );
      } catch (error) {
        if (hasLegacyWork) {
          const reason = storageErrorMessage(error);
          if (isStorageDeferrableError(error)) {
            migrationDeferred = reason;
            this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
          } else {
            this.onStorageOptimization?.({ type: 'failed', reason });
          }
        }
        /* 遇锁竞争或低磁盘时保留双读，留待下次打开续迁 */
      }
      if (hasLegacyWork && !migrationDeferred) {
        this.onStorageOptimization?.({
          type: 'progress',
          stage: 'reclaiming',
          stageLabel: '正在回收死页…',
        });
      }
      await this.reclaimDiskSpace(droppedDupIndex || migrated > 0, !hasLegacyWork && existedBefore);
      if (hasLegacyWork && !migrationDeferred) {
        const afterBytes = sqliteSetBytes(this.path);
        this.onStorageOptimization?.({
          type: 'complete',
          beforeBytes,
          afterBytes,
          reclaimedBytes:
            beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
        });
      }
    })().catch((error) => {
      this.ready = undefined;
      throw error;
    });
    await this.ready;
  }

  /**
   * 将旧 `recall_snapshot` 中 `recalled=1` 的行按 64 条不可变块迁至冷表（三步崩溃安全）：
   * 1. 先落 `recall_cold_chunks`；
   * 2. 再写 `recall_cold_index`；
   * 3. 最后删除 `recall_snapshot` 中对应 `recalled=1` 行。
   */
  private async migrateLegacyRecalledRows(totalBatches?: number): Promise<number> {
    let moved = 0;
    let batches = 0;
    const firstProbe = await this.nt.executeSql(
      this.path,
      'SELECT 1 FROM recall_snapshot WHERE recalled = 1 LIMIT 1',
      null,
    );
    if (!firstProbe.length) return 0;
    await withSyncFullAsync(
      (sql) => this.nt.executeSqlWrite(this.path, sql, null),
      async () => {
        for (;;) {
          const rows = await this.nt.executeSql(
            this.path,
            `SELECT identity, kind, conv, msg_id, seq, sender,
                    COALESCE(CAST(json_extract(payload,'$.sendTime') AS INTEGER), 0) AS send_time,
                    payload
             FROM recall_snapshot
             WHERE recalled = 1
             ORDER BY kind, conv, seq, send_time, msg_id
             LIMIT ${COLD_CHUNK_SIZE}`,
            null,
          );
          if (!rows.length) break;
          const allRecords = rows.map((r) => ({
            identity: String(r[0]),
            kind: String(r[1] ?? ''),
            conv: String(r[2] ?? ''),
            msgId: String(r[3] ?? ''),
            seq: BigInt(String(r[4] ?? 0)),
            sender: String(r[5] ?? ''),
            sendTime: toSafeInt(r[6]),
            payload: String(r[7] ?? '{}'),
          }));
          const allIds = allRecords.map((r) => r.identity);
          const alreadyMigrated = new Set<string>();
          const existingCold = await this.nt.executeSql(
            this.path,
            `SELECT identity FROM recall_cold_index WHERE identity IN (${allIds.map(() => '?').join(',')})`,
            allIds,
          );
          for (const [id] of existingCold) alreadyMigrated.add(String(id));
          const pendingRecords = allRecords.filter((r) => !alreadyMigrated.has(r.identity));
          if (pendingRecords.length > 0) {
            await this.writeColdChunk(pendingRecords);
          }
          await this.nt.executeSqlWrite(
            this.path,
            `DELETE FROM recall_snapshot WHERE recalled = 1 AND identity IN (${allIds.map(() => '?').join(',')})`,
            allIds,
          );
          moved += allRecords.length;
          batches++;
          if (totalBatches !== undefined) {
            this.onStorageOptimization?.({
              type: 'progress',
              doneUnits: Math.min(batches, totalBatches),
              totalUnits: totalBatches,
              stage: 'migrating',
            });
          }
        }
      },
    );
    return moved;
  }

  private async writeColdChunk(
    records: Array<{
      identity: string;
      kind: string;
      conv: string;
      msgId: string;
      seq: bigint;
      sender: string;
      sendTime: number;
      payload: string;
    }>,
  ): Promise<number> {
    const nextRow = await this.nt.executeSql(
      this.path,
      'SELECT COALESCE(MAX(id), 0) + 1 FROM recall_cold_chunks',
      null,
    );
    const chunkId = Number(nextRow[0]?.[0] ?? 1);
    const payloads = records.map((r) => r.payload);
    const blob = compressColdPayloads(payloads);
    await this.nt.executeSqlWrite(
      this.path,
      'INSERT INTO recall_cold_chunks(id, row_count, zstd_blob) VALUES (?,?,?)',
      [chunkId, payloads.length, blob],
    );
    await this.nt.executeSqlWrite(
      this.path,
      `INSERT OR REPLACE INTO recall_cold_index
        (identity, kind, conv, msg_id, seq, sender, send_time, chunk_id, chunk_idx)
       VALUES ${records.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')}`,
      records.flatMap((r, idx) => [
        r.identity,
        r.kind,
        r.conv,
        r.msgId,
        r.seq,
        r.sender,
        r.sendTime,
        chunkId,
        idx,
      ]),
    );
    this.putCachedChunk(chunkId, payloads);
    return chunkId;
  }

  private async flushColdStaging(minRows = COLD_CHUNK_SIZE): Promise<number> {
    let packed = 0;
    const threshold = Math.max(1, minRows);
    for (;;) {
      const rows = await this.nt.executeSql(
        this.path,
        `SELECT identity, kind, conv, msg_id, seq, sender, send_time, payload
         FROM recall_cold_staging
         ORDER BY kind, conv, seq, send_time, msg_id
         LIMIT ${COLD_CHUNK_SIZE}`,
        null,
      );
      if (rows.length < threshold) break;
      const records = rows.map((r) => ({
        identity: String(r[0]),
        kind: String(r[1]),
        conv: String(r[2]),
        msgId: String(r[3]),
        seq: BigInt(String(r[4] ?? 0)),
        sender: String(r[5]),
        sendTime: toSafeInt(r[6]),
        payload: String(r[7]),
      }));
      await this.writeColdChunk(records);
      const ids = records.map((r) => r.identity);
      await this.nt.executeSqlWrite(
        this.path,
        `DELETE FROM recall_cold_staging WHERE identity IN (${ids.map(() => '?').join(',')})`,
        ids,
      );
      packed += records.length;
      if (rows.length < COLD_CHUNK_SIZE) break;
    }
    return packed;
  }

  /** 将暂存区与残余 `recalled=1` 行打入冷块，清理孤立块并回收空闲页。 */
  async compact(minChunkRows = COLD_CHUNK_SIZE): Promise<number> {
    return this.enqueue(async () => {
      let moved = await this.migrateLegacyRecalledRows();
      moved += await this.flushColdStaging(minChunkRows);
      await this.nt.executeSqlWrite(
        this.path,
        'DELETE FROM recall_cold_chunks WHERE id NOT IN (SELECT DISTINCT chunk_id FROM recall_cold_index)',
        null,
      );
      await this.reclaimDiskSpace(moved > 0);
      return moved;
    });
  }

  private async reclaimDiskSpace(forceReclaim: boolean, emitStandalone = false): Promise<void> {
    try {
      const modeRow = await this.nt.executeSql(this.path, 'PRAGMA auto_vacuum', null);
      const currentMode = Number(modeRow[0]?.[0] ?? 0);
      if (currentMode === 2 && !forceReclaim) return;
      if (currentMode === 2 && forceReclaim) {
        try {
          await withSyncFullAsync(
            (sql) => this.nt.executeSqlWrite(this.path, sql, null),
            () => this.nt.executeSqlWrite(this.path, 'PRAGMA incremental_vacuum', null),
          );
          return;
        } catch {
          /* 回落至关闭句柄后独立连接回收 */
        }
      }
    } catch {
      /* 忽略探测失败，回落至独立连接检查 */
    }
    try {
      this.nt.closeDb(this.path);
    } catch {
      /* ignore */
    }
    let startedStandalone = false;
    const beforeBytes = emitStandalone ? sqliteSetBytes(this.path) : undefined;
    try {
      const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
      const db = new DatabaseSync(this.path);
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
        const mode = Number(
          (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
        );
        if (mode !== 2) {
          if (emitStandalone) {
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
        } else if (forceReclaim) {
          withSyncFull(db, () => {
            db.exec(
              'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE);',
            );
          });
        }
      } finally {
        db.close();
      }
      if (startedStandalone) {
        const afterBytes = sqliteSetBytes(this.path);
        this.onStorageOptimization?.({
          type: 'complete',
          beforeBytes,
          afterBytes,
          reclaimedBytes:
            beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
        });
      }
    } catch (error) {
      if (startedStandalone) {
        const reason = storageErrorMessage(error);
        if (isStorageDeferrableError(error)) {
          this.onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
        } else {
          this.onStorageOptimization?.({ type: 'failed', reason });
        }
      }
      /* 并发锁或磁盘紧张时延迟回收 */
    }
  }

  private async prepareRetention() {
    await this.nt.executeSqlWrite(
      this.path,
      'CREATE TABLE IF NOT EXISTS recall_retention (source TEXT PRIMARY KEY, rows INTEGER NOT NULL)',
    );
    for (const { table } of retentionTables) {
      const snapshot = table === 'recall_snapshot';
      const triggers: [name: string, event: string, when: string, delta: string][] = [
        ['insert', 'AFTER INSERT', snapshot ? ' WHEN new.recalled=0' : '', '1'],
        ['delete', 'AFTER DELETE', snapshot ? ' WHEN old.recalled=0' : '', '-1'],
      ];
      if (snapshot)
        triggers.push([
          'update',
          'AFTER UPDATE OF recalled',
          ' WHEN (old.recalled=0)<>(new.recalled=0)',
          '(new.recalled=0)-(old.recalled=0)',
        ]);
      for (const [name, event, when, delta] of triggers)
        await this.nt.executeSqlWrite(
          this.path,
          `CREATE TRIGGER IF NOT EXISTS ${table}_retention_${name} ${event} ON ${table}${when}
           BEGIN UPDATE recall_retention SET rows=rows+(${delta}) WHERE source='${table}'; END`,
        );
      // 只在旧库迁入时统计一次。计数和每次插入、删除、归档在同一 SQLite 事务内变化。
      await this.nt.executeSqlWrite(
        this.path,
        `INSERT OR IGNORE INTO recall_retention(source,rows)
         SELECT '${table}', (SELECT COUNT(*) FROM ${table}${snapshot ? ' WHERE recalled=0' : ''})
         WHERE NOT EXISTS (SELECT 1 FROM recall_retention WHERE source='${table}')`,
      );
    }
  }

  private async trimRetention() {
    const now = Date.now();
    for (const { table, index, at, limit } of retentionTables) {
      const snapshot = table === 'recall_snapshot';
      const where = snapshot ? 'WHERE recalled=0' : '';
      const condition = snapshot ? 'recalled=0 AND ' : '';
      const expired = snapshot ? now - 7 * 86400_000 : Math.floor(now / 1000) - 7 * 86400;
      await this.nt.executeSqlWrite(
        this.path,
        `DELETE FROM ${table} WHERE rowid IN (
           SELECT rowid FROM ${table} INDEXED BY ${index} WHERE ${condition}${at}<?
           UNION ALL SELECT rowid FROM (
             SELECT rowid FROM ${table} INDEXED BY ${index} ${where}
             ORDER BY ${at}, rowid
             LIMIT MAX(0, (SELECT rows FROM recall_retention WHERE source='${table}') - ?)
           )
         )`,
        [expired, limit],
      );
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes
      .catch(() => undefined)
      .then(async () => {
        await this.prepare();
        return operation();
      });
    this.writes = result;
    return result;
  }

  async observe(messages: GapFetchedMessage[], recalls: StoredRecall[] = []) {
    return this.enqueue(async () => {
      const saved = messages.filter(
        (m) =>
          this.protects(m.kind, m.conv) &&
          m.elements.length &&
          !m.elements.some((element) => element.type.startsWith('grayTip')),
      );
      for (let i = 0; i < saved.length; i += WRITE_ROWS) {
        const batch = saved.slice(i, i + WRITE_ROWS);
        const identities = batch.map(
          (message) =>
            `${message.kind}:${message.conv}:${message.msgSeq}:${message.senderUid}:${message.msgRandom || message.msgId}`,
        );
        // 避免迟到原文重新写入已在冷表中保留的撤回消息。
        const retainedIds = new Set<string>();
        const existingCold = await this.nt.executeSql(
          this.path,
          `SELECT identity FROM recall_cold_index WHERE identity IN (${identities.map(() => '?').join(',')})
           UNION SELECT identity FROM recall_cold_staging WHERE identity IN (${identities.map(() => '?').join(',')})`,
          [...identities, ...identities],
        );
        for (const [id] of existingCold) retainedIds.add(String(id));
        const liveBatch = batch.filter((_, idx) => !retainedIds.has(identities[idx]!));
        if (!liveBatch.length) continue;

        await this.nt.executeSqlWrite(
          this.path,
          `INSERT INTO recall_snapshot(identity,kind,conv,msg_id,seq,sender,client_seq,observed,payload)
           VALUES ${liveBatch.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')} ON CONFLICT(identity) DO UPDATE SET
           msg_id=excluded.msg_id,seq=excluded.seq,client_seq=excluded.client_seq,payload=excluded.payload
           WHERE recall_snapshot.recalled=0
             AND (json_extract(excluded.payload,'$.sourceFormat') IS NULL OR json_extract(recall_snapshot.payload,'$.sourceFormat') IS NOT NULL)`,
          liveBatch.flatMap((message) => [
            `${message.kind}:${message.conv}:${message.msgSeq}:${message.senderUid}:${message.msgRandom || message.msgId}`,
            message.kind,
            message.conv,
            message.msgId,
            BigInt(message.msgSeq),
            message.senderUid,
            message.clientSeq ?? '',
            Date.now(),
            stringify(message),
          ]),
        );
        await this.nt.executeSqlWrite(
          this.path,
          `INSERT OR REPLACE INTO recall_hot_meta(identity, send_time)
           VALUES ${liveBatch.map(() => '(?,?)').join(',')}`,
          liveBatch.flatMap((message) => [
            `${message.kind}:${message.conv}:${message.msgSeq}:${message.senderUid}:${message.msgRandom || message.msgId}`,
            toSafeInt(message.sendTime),
          ]),
        );
      }
      const protectedRecalls = recalls.filter((recall) => this.protects(recall.kind, recall.conv));
      for (let i = 0; i < protectedRecalls.length; i += WRITE_ROWS) {
        const batch = protectedRecalls.slice(i, i + WRITE_ROWS);
        await this.nt.executeSqlWrite(
          this.path,
          `INSERT OR IGNORE INTO recall_pending(identity,at,payload) VALUES ${batch.map(() => '(?,?,?)').join(',')}`,
          batch.flatMap((recall) => [
            stringify([
              recall.kind,
              recall.conv,
              recall.localId ?? recall.messageUid,
              recall.sequence,
              recall.clientSequence,
              recall.timestamp,
              recall.senderUid,
            ]),
            recall.at,
            stringify(recall),
          ]),
        );
      }
      if (saved.length || protectedRecalls.length) {
        const scopes = new Set(
          [...saved, ...protectedRecalls].map(({ kind, conv }) => JSON.stringify([kind, conv])),
        );
        try {
          await this.applyPending(this.recoveredPending ? [...scopes] : undefined);
          this.recoveredPending = true;
        } catch (error) {
          this.recoveredPending = false;
          throw error;
        }
      }
      await this.trimRetention();
    });
  }

  private async applyPending(scopes?: string[]) {
    const pending = await this.nt.executeSql(
      this.path,
      scopes
        ? `WITH affected AS (SELECT value FROM json_each(?))
           SELECT identity,payload FROM affected
           CROSS JOIN recall_pending INDEXED BY recall_pending_scope
           WHERE (${PENDING_KIND})=json_extract(affected.value,'$[0]')
             AND (${PENDING_CONV})=json_extract(affected.value,'$[1]')
           ORDER BY at`
        : 'SELECT identity,payload FROM recall_pending ORDER BY at',
      scopes ? [JSON.stringify(scopes)] : null,
    );
    let newlyRetained = 0;
    for (const [identity, payload] of pending) {
      const recall = parse<StoredRecall>(payload);
      const values: SqlValue[] = [recall.kind, recall.conv];
      let where = '';
      if (recall.localId) {
        where = 'AND recall_snapshot.msg_id=?';
        values.push(recall.localId);
      } else if (recall.kind === 'group' && recall.sequence) {
        where = 'AND recall_snapshot.seq=? AND recall_snapshot.sender=?';
        values.push(recall.sequence, recall.senderUid);
      } else if (recall.clientSequence && recall.senderUid) {
        where = 'AND recall_snapshot.client_seq=? AND recall_snapshot.sender=?';
        values.push(String(recall.clientSequence), recall.senderUid);
        if (recall.timestamp) {
          where +=
            " AND COALESCE(hm.send_time, CAST(json_extract(recall_snapshot.payload,'$.sendTime') AS INTEGER))=?";
          values.push(recall.timestamp);
        }
      } else continue;
      const matches = await this.nt.executeSql(
        this.path,
        `SELECT payload,recalled,recall_snapshot.identity FROM recall_snapshot
         LEFT JOIN recall_hot_meta hm ON hm.identity=recall_snapshot.identity
         WHERE recall_snapshot.kind=? AND recall_snapshot.conv=? ${where} LIMIT 2`,
        values,
      );
      if (matches.length !== 1) continue;
      const [stored, recalled, snapIdentity] = matches[0]!;
      const message = parse<GapFetchedMessage>(stored);
      if (recall.senderUid && recall.senderUid !== message.senderUid) continue;
      if (!recalled) {
        const snapId = String(
          snapIdentity ??
            `${message.kind}:${message.conv}:${message.msgSeq}:${message.senderUid}:${message.msgRandom || message.msgId}`,
        );
        const alreadyCold = await this.nt.executeSql(
          this.path,
          'SELECT 1 FROM recall_cold_index WHERE identity=? UNION ALL SELECT 1 FROM recall_cold_staging WHERE identity=? LIMIT 1',
          [snapId, snapId],
        );
        if (!alreadyCold.length) {
          message.recall = {
            revokeUid: recall.revokeUid,
            sameSender: Boolean(recall.revokeUid) && recall.revokeUid === message.senderUid,
            recallTs: recall.at,
          };
          // 移入冷暂存区后再从热表删除（热表 DELETE 触发器自动扣减 recall_retention）。
          await this.nt.executeSqlWrite(
            this.path,
            `INSERT OR REPLACE INTO recall_cold_staging
              (identity, kind, conv, msg_id, seq, sender, send_time, payload)
             VALUES (?,?,?,?,?,?,?,?)`,
            [
              snapId,
              message.kind,
              message.conv,
              message.msgId,
              BigInt(message.msgSeq),
              message.senderUid,
              toSafeInt(message.sendTime),
              stringify(message),
            ],
          );
          await this.nt.executeSqlWrite(
            this.path,
            'DELETE FROM recall_snapshot WHERE identity=? AND recalled=0',
            [snapId],
          );
          newlyRetained++;
          this.onRecall(markRetained(message));
        } else {
          await this.nt.executeSqlWrite(
            this.path,
            'DELETE FROM recall_snapshot WHERE identity=? AND recalled=0',
            [snapId],
          );
        }
      }
      await this.nt.executeSqlWrite(this.path, 'DELETE FROM recall_pending WHERE identity=?', [
        identity!,
      ]);
    }
    if (newlyRetained > 0) {
      await this.flushColdStaging(COLD_CHUNK_SIZE);
    }
  }

  async observeNative(rows: (C2cMsg | GroupMsg)[]) {
    const messages: GapFetchedMessage[] = [];
    const recalls: StoredRecall[] = [];
    for (const row of rows) {
      const kind = 'targetGroupCode' in row ? 'group' : 'c2c';
      const conv = 'targetGroupCode' in row ? row.targetGroupCode : row.targetUid;
      if (!this.protects(kind, conv)) continue;
      const elements = toRenderElements(row.elements);
      const tip = elements.find((element) => element.type === 'grayTipRevoke');
      if (tip?.type === 'grayTipRevoke') {
        recalls.push({
          kind,
          conv,
          localId: String(row.msgId),
          senderUid: tip.data.recallSenderUid || row.senderUid,
          revokeUid: tip.data.recallRevokeUid,
          at: Math.floor(Date.now() / 1000),
        });
      } else {
        messages.push({
          kind,
          conv,
          msgId: String(row.msgId),
          msgSeq: String(row.msgSeq),
          msgRandom: row.msgRandom?.toString(),
          clientSeq: 'clientSeq' in row ? row.clientSeq?.toString() : undefined,
          senderUid: row.senderUid,
          senderUin: String(row.senderUin),
          sendTime: String(row.sendTime),
          ntSeqVerified: true,
          elements,
          decoration: row.decoration,
        });
      }
    }
    if (messages.length || recalls.length) await this.observe(messages, recalls);
  }

  async observePush(events: ObservedPush[], selfUid: string, at: number) {
    const messages: GapFetchedMessage[] = [];
    const recalls: StoredRecall[] = [];
    for (const event of events) {
      recalls.push(...event.recalls.map((recall) => ({ ...recall, at })));
      if (event.recalls.length) continue;
      try {
        const bytes = Buffer.from(event.raw, 'base64');
        const decoded = decodeMessage(bytes);
        const raw = decodePushEnvelope(wrapClientMessage(bytes)).messages[0];
        const newId = (raw?.contentHead as { newId?: bigint } | undefined)?.newId;
        if (![82, 166, 167, 141].includes(decoded.head.msgType)) continue;
        const kind = decoded.head.msgType === 82 ? 'group' : 'c2c';
        const conv =
          kind === 'group'
            ? String(decoded.session.uin)
            : decoded.sender.uid === selfUid
              ? decoded.session.uid
              : decoded.sender.uid;
        if (!conv || !this.protects(kind, conv)) continue;
        const message = toGapMessage(kind, conv, decoded);
        if (kind === 'c2c' && !message.ntSeqVerified) continue;
        // 协议 newId 与 QQ 本地消息 ID 不同；random、会话序号和发送方用于对账。
        messages.push({
          ...message,
          msgId: newId && newId > 0n ? String(newId) : message.msgId,
          sourceFormat: 'protocol',
          protocolRaw: event.raw,
          msgRandom: String(decoded.head.msgId),
        });
      } catch {
        /* 保留其他可识别的消息。 */
      }
    }
    if (messages.length || recalls.length) await this.observe(messages, recalls);
  }

  async list(kind?: 'c2c' | 'group', conv?: string, recalled = true): Promise<GapFetchedMessage[]> {
    if (!existsSync(this.path)) return [];
    await this.writes.catch(() => undefined);
    await this.prepare();
    const filterSql = `${kind ? 'AND kind=?' : ''} ${conv ? 'AND conv=?' : ''}`;
    const filterParams: SqlValue[] = [...(kind ? [kind] : []), ...(conv ? [conv] : [])];
    if (!recalled) {
      const rows = await this.nt.executeSql(
        this.path,
        `SELECT payload FROM recall_snapshot WHERE recalled=0 ${filterSql}`,
        filterParams,
      );
      return rows.map((row) => markRetained(parse<GapFetchedMessage>(row[0])));
    }
    const byIdentity = new Map<string, GapFetchedMessage>();
    const coldRows = await this.nt.executeSql(
      this.path,
      `SELECT identity, chunk_id, chunk_idx FROM recall_cold_index WHERE 1=1 ${filterSql}`,
      filterParams,
    );
    if (coldRows.length > 0) {
      const payloads = await this.resolveColdPayloads(
        coldRows.map((r) => ({ chunkId: Number(r[1]), chunkIdx: Number(r[2]) })),
      );
      for (let i = 0; i < coldRows.length; i++) {
        byIdentity.set(
          String(coldRows[i]![0]),
          markRetained(parse<GapFetchedMessage>(payloads[i]!)),
        );
      }
    }
    const stagingRows = await this.nt.executeSql(
      this.path,
      `SELECT identity, payload FROM recall_cold_staging WHERE 1=1 ${filterSql}`,
      filterParams,
    );
    for (const [id, payload] of stagingRows) {
      const key = String(id);
      if (!byIdentity.has(key))
        byIdentity.set(key, markRetained(parse<GapFetchedMessage>(payload)));
    }
    const legacyRows = await this.nt.executeSql(
      this.path,
      `SELECT identity, payload FROM recall_snapshot WHERE recalled=1 ${filterSql}`,
      filterParams,
    );
    for (const [id, payload] of legacyRows) {
      const key = String(id);
      if (!byIdentity.has(key))
        byIdentity.set(key, markRetained(parse<GapFetchedMessage>(payload)));
    }
    return [...byIdentity.values()];
  }

  async byKeys(kind: 'c2c' | 'group', conv: string, keys: readonly (readonly [string, string])[]) {
    if (!existsSync(this.path) || !keys.length) return [];
    await this.writes.catch(() => undefined);
    await this.prepare();
    const keysJson = JSON.stringify(keys.map(([seq, id]) => `${seq}:${id}`));
    const byIdentity = new Map<string, GapFetchedMessage>();

    const coldRows = await this.nt.executeSql(
      this.path,
      `SELECT identity, chunk_id, chunk_idx FROM recall_cold_index
       WHERE kind=? AND conv=? AND (seq || ':' || msg_id) IN (SELECT value FROM json_each(?))`,
      [kind, conv, keysJson],
    );
    if (coldRows.length > 0) {
      const payloads = await this.resolveColdPayloads(
        coldRows.map((r) => ({ chunkId: Number(r[1]), chunkIdx: Number(r[2]) })),
      );
      for (let i = 0; i < coldRows.length; i++) {
        byIdentity.set(
          String(coldRows[i]![0]),
          markRetained(parse<GapFetchedMessage>(payloads[i]!)),
        );
      }
    }
    const stagingRows = await this.nt.executeSql(
      this.path,
      `SELECT identity, payload FROM recall_cold_staging
       WHERE kind=? AND conv=? AND (seq || ':' || msg_id) IN (SELECT value FROM json_each(?))`,
      [kind, conv, keysJson],
    );
    for (const [id, payload] of stagingRows) {
      const key = String(id);
      if (!byIdentity.has(key))
        byIdentity.set(key, markRetained(parse<GapFetchedMessage>(payload)));
    }
    const legacyRows = await this.nt.executeSql(
      this.path,
      `SELECT identity, payload FROM recall_snapshot
       WHERE recalled=1 AND kind=? AND conv=? AND (seq || ':' || msg_id) IN (SELECT value FROM json_each(?))`,
      [kind, conv, keysJson],
    );
    for (const [id, payload] of legacyRows) {
      const key = String(id);
      if (!byIdentity.has(key))
        byIdentity.set(key, markRetained(parse<GapFetchedMessage>(payload)));
    }
    return [...byIdentity.values()];
  }

  /** 只读取未读区间内已确认的撤回序号，无需解析留存正文。 */
  async unreadRecalledSequences(ranges: UnreadSequenceRange[]): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (!ranges.length || !existsSync(this.path)) return result;
    await this.prepare();
    for (let offset = 0; offset < ranges.length; offset += 128) {
      const batch = ranges.slice(offset, offset + 128);
      const rows = await scheduleDatabase(
        this.path,
        () =>
          this.nt.executeSql(
            this.path,
            `WITH targets(peer, kind, conv, lo, hi) AS (VALUES ${batch.map(() => '(?,?,?,?,?)').join(',')})
             SELECT DISTINCT peer, seq FROM (
               SELECT t.peer, c.seq FROM targets t
               CROSS JOIN recall_cold_index c INDEXED BY recall_cold_match
               WHERE c.kind=t.kind AND c.conv=t.conv AND c.seq>t.lo AND c.seq<=t.hi
               UNION ALL
               SELECT t.peer, s.seq FROM targets t
               CROSS JOIN recall_cold_staging s INDEXED BY recall_cold_staging_match
               WHERE s.kind=t.kind AND s.conv=t.conv AND s.seq>t.lo AND s.seq<=t.hi
               UNION ALL
               SELECT t.peer, h.seq FROM targets t
               CROSS JOIN recall_snapshot h INDEXED BY recall_snapshot_match
               WHERE h.kind=t.kind AND h.conv=t.conv AND h.seq>t.lo AND h.seq<=t.hi AND h.recalled=1
             )
             ORDER BY peer, seq`,
            batch.flatMap(({ peer, kind, conv, after, through }) => [
              peer,
              kind,
              conv,
              after,
              through,
            ]),
          ),
        this.nt,
      );
      for (const [peer, seq] of rows) {
        const key = String(peer);
        const sequences = result.get(key) ?? [];
        sequences.push(String(seq));
        result.set(key, sequences);
      }
    }
    return result;
  }

  async find(msgId: string): Promise<GapFetchedMessage | null> {
    if (!existsSync(this.path)) return null;
    await this.writes.catch(() => undefined);
    await this.prepare();
    const candidates = new Map<string, { payload?: string; chunkId?: number; chunkIdx?: number }>();
    const coldRows = await this.nt.executeSql(
      this.path,
      'SELECT identity, chunk_id, chunk_idx FROM recall_cold_index WHERE msg_id=? LIMIT 2',
      [msgId],
    );
    for (const [id, cid, idx] of coldRows) {
      candidates.set(String(id), { chunkId: Number(cid), chunkIdx: Number(idx) });
    }
    const stagingRows = await this.nt.executeSql(
      this.path,
      'SELECT identity, payload FROM recall_cold_staging WHERE msg_id=? LIMIT 2',
      [msgId],
    );
    for (const [id, payload] of stagingRows) {
      const key = String(id);
      if (!candidates.has(key)) candidates.set(key, { payload: String(payload) });
    }
    const legacyRows = await this.nt.executeSql(
      this.path,
      'SELECT identity, payload FROM recall_snapshot WHERE recalled=1 AND msg_id=? LIMIT 2',
      [msgId],
    );
    for (const [id, payload] of legacyRows) {
      const key = String(id);
      if (!candidates.has(key)) candidates.set(key, { payload: String(payload) });
    }
    if (candidates.size !== 1) return null;
    const only = [...candidates.values()][0]!;
    const raw =
      only.payload !== undefined
        ? only.payload
        : (
            await this.resolveColdPayloads([{ chunkId: only.chunkId!, chunkIdx: only.chunkIdx! }])
          )[0]!;
    return markRetained(parse<GapFetchedMessage>(raw));
  }

  async *pendingNativeIdPages(
    signal?: AbortSignal,
  ): AsyncGenerator<Array<{ kind: 'c2c' | 'group'; id: string; conv: string }>> {
    if (!existsSync(this.path)) return;
    await this.writes.catch(() => undefined);
    if (signal?.aborted) return;
    await this.prepare();
    const upper = (
      await this.nt.executeSql(
        this.path,
        'SELECT MAX(rowid) FROM recall_snapshot INDEXED BY recall_snapshot_unrecalled_scan WHERE recalled=0',
        null,
      )
    )[0]?.[0];
    if (upper == null) return;
    let after: SqlValue | undefined;
    while (!signal?.aborted) {
      const rows = await this.nt.executeSql(
        this.path,
        `SELECT rowid,kind,msg_id,conv FROM recall_snapshot INDEXED BY recall_snapshot_unrecalled_scan
          WHERE recalled=0 AND rowid<=?${after === undefined ? '' : ' AND rowid>?'}
          ORDER BY rowid LIMIT ?`,
        after === undefined ? [upper, NATIVE_PAGE_ROWS] : [upper, after, NATIVE_PAGE_ROWS],
      );
      if (!rows.length || signal?.aborted) return;
      yield rows.flatMap(([, kind, id, conv]) =>
        kind === 'c2c' || kind === 'group' ? [{ kind, id: String(id), conv: String(conv) }] : [],
      );
      if (rows.length < NATIVE_PAGE_ROWS) return;
      after = rows.at(-1)?.[0];
    }
  }

  async query(
    kind: 'c2c' | 'group',
    conv: string,
    start: number,
    end: number,
    limit: number,
    descending: boolean,
    cursor?: { msgSeq: number; sendTime: number; msgId: string },
  ) {
    if (!existsSync(this.path)) return [];
    await this.writes.catch(() => undefined);
    await this.prepare();
    const sign = "CASE WHEN substr(msg_id,1,1)='-' THEN 0 ELSE 1 END";
    const negative = "CASE WHEN substr(msg_id,1,1)='-' THEN CAST(msg_id AS INTEGER) ELSE 0 END";
    const dir = descending ? 'DESC' : 'ASC';
    const negativeId = cursor?.msgId.startsWith('-') ?? false;
    const cursorParams: SqlValue[] = cursor
      ? [
          cursor.msgSeq,
          cursor.sendTime,
          negativeId ? 0 : 1,
          negativeId ? BigInt(cursor.msgId) : 0,
          cursor.msgId.length,
          cursor.msgId,
        ]
      : [];
    const buildBranch = (
      table: string,
      timeCol: string,
      extraWhere: string,
      payloadCols: string,
    ) => {
      const keyset = cursor
        ? `AND (seq,${timeCol},${sign},${negative},length(msg_id),msg_id) ${descending ? '<' : '>'} (?,?,?,?,?,?)`
        : '';
      return `SELECT identity, seq, ${timeCol} AS send_time, msg_id, ${payloadCols}
        FROM ${table}
        WHERE ${extraWhere} kind=? AND conv=? AND seq BETWEEN ? AND ? ${keyset}
        ORDER BY seq ${dir}, ${timeCol} ${dir}, ${sign} ${dir}, ${negative} ${dir}, length(msg_id) ${dir}, msg_id ${dir}
        LIMIT ?`;
    };
    const branchParams: SqlValue[] = [kind, conv, start, end, ...cursorParams, limit];
    const [coldRows, stagingRows, legacyRows] = await Promise.all([
      this.nt.executeSql(
        this.path,
        buildBranch('recall_cold_index', 'send_time', '', 'chunk_id, chunk_idx, NULL'),
        branchParams,
      ),
      this.nt.executeSql(
        this.path,
        buildBranch('recall_cold_staging', 'send_time', '', 'NULL, NULL, payload'),
        branchParams,
      ),
      this.nt.executeSql(
        this.path,
        buildBranch(
          'recall_snapshot',
          "CAST(json_extract(payload,'$.sendTime') AS INTEGER)",
          'recalled=1 AND',
          'NULL, NULL, payload',
        ),
        branchParams,
      ),
    ]);

    type Candidate = {
      identity: string;
      seq: bigint;
      sendTime: number;
      msgId: string;
      chunkId: number | null;
      chunkIdx: number | null;
      payload: string | null;
    };
    const dedup = new Map<string, Candidate>();
    const addRows = (rows: SqlValue[][]) => {
      for (const r of rows) {
        const identity = String(r[0]);
        if (dedup.has(identity)) continue;
        dedup.set(identity, {
          identity,
          seq: BigInt(String(r[1] ?? 0)),
          sendTime: toSafeInt(r[2]),
          msgId: String(r[3]),
          chunkId: r[4] == null ? null : Number(r[4]),
          chunkIdx: r[5] == null ? null : Number(r[5]),
          payload: r[6] == null ? null : String(r[6]),
        });
      }
    };
    addRows(coldRows);
    addRows(stagingRows);
    addRows(legacyRows);

    const sorted = [...dedup.values()]
      .sort((a, b) => {
        const cmp = compareRetainedOrder(a, b);
        return descending ? -cmp : cmp;
      })
      .slice(0, limit);

    const coldRefs: Array<{ idx: number; chunkId: number; chunkIdx: number }> = [];
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i]!;
      if (item.chunkId !== null) {
        coldRefs.push({ idx: i, chunkId: item.chunkId, chunkIdx: item.chunkIdx ?? 0 });
      }
    }
    const resolvedCold = coldRefs.length
      ? await this.resolveColdPayloads(
          coldRefs.map((r) => ({ chunkId: r.chunkId, chunkIdx: r.chunkIdx })),
        )
      : [];
    const coldByIdx = new Map<number, string>();
    for (let i = 0; i < coldRefs.length; i++) {
      coldByIdx.set(coldRefs[i]!.idx, resolvedCold[i]!);
    }
    return sorted.map((item, idx) =>
      markRetained(parse<GapFetchedMessage>(item.payload ?? coldByIdx.get(idx) ?? '{}')),
    );
  }

  async close() {
    await this.writes.catch(() => undefined);
    this.chunkCache.clear();
    this.nt.closeDb(this.path);
  }
}
