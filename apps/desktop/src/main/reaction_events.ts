import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  isStorageDeferrableError,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  type StorageOptimizationListener,
} from '@weq/db';
import type { ReactionEventWire } from '../shared/reaction_events';

const requireHere = createRequire(import.meta.url);
const zlib = requireHere('node:zlib') as typeof import('node:zlib');

export interface ReactionEventInput {
  groupCode: string;
  targetSeq: string;
  emojiCode: string;
  operatorUid: string;
  added: boolean;
  eventTime: number;
  targetSenderUid?: string;
  targetSenderUin?: string;
  targetIsSelf?: boolean;
}

export interface ReactionEventStoreOptions {
  /** 超过该秒数的不可变记录归档到冷 zstd 块（默认 14 天）。 */
  coldArchiveAfterSec?: number;
  /** 单群冷记录至少累计多少行才打包成冷块，避免零散小块产生负收益（默认 64）。 */
  minArchiveChunkRows?: number;
  onStorageOptimization?: StorageOptimizationListener;
}

const MAX_SQLITE_INT64 = 9223372036854775807n;
const DEFAULT_COLD_ARCHIVE_AFTER_SEC = 14 * 86_400;
const DEFAULT_MIN_ARCHIVE_CHUNK_ROWS = 64;
const COLD_CHUNK_SIZE = 256;
const MIGRATION_BATCH_SIZE = 2_000;
const CHUNK_LRU_LIMIT = 32;
const ARCHIVE_WRITE_INTERVAL = 512;

type ColdReactionTuple = [
  id: number,
  targetSeq: string,
  emojiId: number,
  operatorId: number,
  added: number,
  eventTime: number,
  targetActorId: number,
  targetIsSelf: number,
];

function normalizeTargetSeq(raw: string): string | null {
  const text = raw.trim();
  if (!/^[1-9]\d*$/.test(text)) return null;
  try {
    const value = BigInt(text);
    return value > 0n && value <= MAX_SQLITE_INT64 ? text : null;
  } catch {
    return null;
  }
}

function compressTuples(rows: ColdReactionTuple[]): Buffer {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(rows), 'utf8'));
}

function decompressTuples(blob: Uint8Array): ColdReactionTuple[] {
  const raw = zlib.zstdDecompressSync(blob);
  return JSON.parse(raw.toString('utf8')) as ColdReactionTuple[];
}

class StringDict {
  private readonly strToId = new Map<string, number>();
  private readonly idToStr = new Map<number, string>();
  private readonly getIdStmt;
  private readonly putStmt;
  private readonly getValStmt;

  constructor(db: DatabaseSync, table: string) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table}(id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL)`,
    );
    this.getIdStmt = db.prepare(`SELECT id FROM ${table} WHERE val = ?`);
    this.putStmt = db.prepare(`INSERT INTO ${table}(val) VALUES (?)`);
    this.getValStmt = db.prepare(`SELECT val FROM ${table} WHERE id = ?`);
  }

  lookup(val: string): number | undefined {
    const cached = this.strToId.get(val);
    if (cached !== undefined) return cached;
    const row = this.getIdStmt.get(val) as { id: number } | undefined;
    if (!row) return undefined;
    const id = Number(row.id);
    this.strToId.set(val, id);
    this.idToStr.set(id, val);
    return id;
  }

  intern(val: string): number {
    const existing = this.lookup(val);
    if (existing !== undefined) return existing;
    const id = Number(this.putStmt.run(val).lastInsertRowid);
    this.strToId.set(val, id);
    this.idToStr.set(id, val);
    return id;
  }

  getStr(id: number): string {
    const cached = this.idToStr.get(id);
    if (cached !== undefined) return cached;
    const row = this.getValStmt.get(id) as { val: string } | undefined;
    const val = row ? String(row.val) : '';
    if (row) {
      this.idToStr.set(id, val);
      this.strToId.set(val, id);
    }
    return val;
  }

  clear(): void {
    this.strToId.clear();
    this.idToStr.clear();
  }
}

/** 合并 `(uid, uin)` 字典：同一对 `(uid, uin)` 仅存一个整数 ID，兼顾无 uin 的操作人。 */
class ActorDict {
  private readonly keyToId = new Map<string, number>();
  private readonly idToActor = new Map<number, { uid: string; uin: string }>();
  private readonly getIdStmt;
  private readonly putStmt;
  private readonly getValStmt;

  constructor(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS dict_actor(
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL,
      uin TEXT NOT NULL,
      UNIQUE(uid, uin)
    )`);
    this.getIdStmt = db.prepare('SELECT id FROM dict_actor WHERE uid = ? AND uin = ?');
    this.putStmt = db.prepare('INSERT INTO dict_actor(uid, uin) VALUES (?, ?)');
    this.getValStmt = db.prepare('SELECT uid, uin FROM dict_actor WHERE id = ?');
  }

  private key(uid: string, uin: string): string {
    return `${uid}\0${uin}`;
  }

  lookup(uid: string, uin: string): number | undefined {
    const k = this.key(uid, uin);
    const cached = this.keyToId.get(k);
    if (cached !== undefined) return cached;
    const row = this.getIdStmt.get(uid, uin) as { id: number } | undefined;
    if (!row) return undefined;
    const id = Number(row.id);
    this.keyToId.set(k, id);
    this.idToActor.set(id, { uid, uin });
    return id;
  }

  intern(uid: string, uin: string): number {
    const existing = this.lookup(uid, uin);
    if (existing !== undefined) return existing;
    const id = Number(this.putStmt.run(uid, uin).lastInsertRowid);
    this.keyToId.set(this.key(uid, uin), id);
    this.idToActor.set(id, { uid, uin });
    return id;
  }

  get(id: number): { uid: string; uin: string } {
    const cached = this.idToActor.get(id);
    if (cached !== undefined) return cached;
    const row = this.getValStmt.get(id) as { uid: string; uin: string } | undefined;
    const val = row ? { uid: String(row.uid), uin: String(row.uin) } : { uid: '', uin: '' };
    if (row) {
      this.idToActor.set(id, val);
      this.keyToId.set(this.key(val.uid, val.uin), id);
    }
    return val;
  }

  clear(): void {
    this.keyToId.clear();
    this.idToActor.clear();
  }
}

type ReactionDicts = {
  group: StringDict;
  emoji: StringDict;
  actor: ActorDict;
};

/**
 * 完整模式代理实时捕获的群消息表情回应事件库（`0x2dc/16, f13=35`）。
 *
 * - 按需打开 SQLite：从未收到事件时不创建文件、查询直接返回空，保证关闭或未用时零开销；
 * - 合并 `(uid, uin)` 及 `group_code`/`emoji_code` 字典化，并将 `target_is_self` 改为部分索引；
 * - 超过 14 天的不可变历史事件按群 256 行分块 zstd 归档，避免重度群聊长期线性膨胀。
 */
export class ReactionEventStore {
  private db?: DatabaseSync;
  private dicts?: ReactionDicts;
  private hasLegacyTable = false;
  private deferredReported = false;
  private hasColdChunks = false;
  private writesSinceArchive = 0;
  private readonly coldArchiveAfterSec: number;
  private readonly minArchiveChunkRows: number;
  private readonly onStorageOptimization?: StorageOptimizationListener;
  private readonly chunkCache = new Map<number, ColdReactionTuple[]>();

  constructor(
    private readonly path: string,
    options?: ReactionEventStoreOptions,
  ) {
    this.coldArchiveAfterSec = options?.coldArchiveAfterSec ?? DEFAULT_COLD_ARCHIVE_AFTER_SEC;
    this.minArchiveChunkRows = options?.minArchiveChunkRows ?? DEFAULT_MIN_ARCHIVE_CHUNK_ROWS;
    this.onStorageOptimization = options?.onStorageOptimization;
  }

  private hasStore(): boolean {
    return this.db !== undefined || existsSync(this.path);
  }

  private clearCaches(): void {
    this.chunkCache.clear();
    if (!this.dicts) return;
    this.dicts.group.clear();
    this.dicts.emoji.clear();
    this.dicts.actor.clear();
  }

  private getChunkRows(chunkId: number, blob: Uint8Array): ColdReactionTuple[] {
    const cached = this.chunkCache.get(chunkId);
    if (cached) {
      this.chunkCache.delete(chunkId);
      this.chunkCache.set(chunkId, cached);
      return cached;
    }
    const decoded = decompressTuples(blob);
    this.chunkCache.set(chunkId, decoded);
    if (this.chunkCache.size > CHUNK_LRU_LIMIT) {
      const oldest = this.chunkCache.keys().next().value;
      if (oldest !== undefined) this.chunkCache.delete(oldest);
    }
    return decoded;
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true });
    const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA journal_size_limit = 4194304;
        CREATE TABLE IF NOT EXISTS schema_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS reaction_events_v2 (
          id INTEGER PRIMARY KEY,
          group_id INTEGER NOT NULL,
          target_seq INTEGER NOT NULL,
          emoji_id INTEGER NOT NULL,
          operator_id INTEGER NOT NULL,
          added INTEGER NOT NULL,
          event_time INTEGER NOT NULL,
          target_actor_id INTEGER NOT NULL,
          target_is_self INTEGER NOT NULL DEFAULT 0
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_reaction_v2_dedupe
          ON reaction_events_v2(group_id, target_seq, emoji_id, operator_id, added, event_time);
        CREATE INDEX IF NOT EXISTS idx_reaction_v2_group_time
          ON reaction_events_v2(group_id, event_time, id);
        CREATE INDEX IF NOT EXISTS idx_reaction_v2_group_self_time
          ON reaction_events_v2(group_id, event_time, id) WHERE target_is_self = 1;
        CREATE INDEX IF NOT EXISTS idx_reaction_v2_target_emoji
          ON reaction_events_v2(group_id, target_seq, emoji_id, id);
        CREATE TABLE IF NOT EXISTS reaction_cold_chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_id INTEGER NOT NULL,
          min_time INTEGER NOT NULL,
          max_time INTEGER NOT NULL,
          min_seq INTEGER NOT NULL,
          max_seq INTEGER NOT NULL,
          has_self INTEGER NOT NULL DEFAULT 0,
          row_count INTEGER NOT NULL,
          zstd_blob BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_reaction_cold_group_time
          ON reaction_cold_chunks(group_id, min_time, max_time);
        CREATE INDEX IF NOT EXISTS idx_reaction_cold_group_seq
          ON reaction_cold_chunks(group_id, min_seq, max_seq);
      `);
      this.dicts = {
        group: new StringDict(db, 'dict_group'),
        emoji: new StringDict(db, 'dict_emoji'),
        actor: new ActorDict(db),
      };
      this.hasLegacyTable = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reaction_events'")
          .get(),
      );
      if (this.hasLegacyTable) {
        try {
          this.migrateLegacy(db);
        } catch {
          // 锁竞争或磁盘不足时保留双读状态，待后续恢复。
        }
      } else {
        db.prepare("INSERT OR IGNORE INTO schema_meta(key, value) VALUES('version', '2')").run();
        this.reclaimPages(db, false, true);
      }
      this.syncNextId(db);
      this.hasColdChunks = Boolean(db.prepare('SELECT 1 FROM reaction_cold_chunks LIMIT 1').get());
      this.db = db;
      try {
        this.archiveCold();
      } catch {
        /* 冷归档失败不影响正常读写 */
      }
      return db;
    } catch (error) {
      this.dicts = undefined;
      db.close();
      throw error;
    }
  }

  private syncNextId(db: DatabaseSync): void {
    const meta = db.prepare("SELECT value FROM schema_meta WHERE key = 'next_id'").get() as
      | { value: string }
      | undefined;
    const hotMax = Number(
      (
        db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM reaction_events_v2').get() as {
          m: number;
        }
      ).m,
    );
    const legacyMax = this.hasLegacyTable
      ? Number(
          (
            db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM reaction_events').get() as {
              m: number;
            }
          ).m,
        )
      : 0;
    const current = meta ? Number(meta.value) : 0;
    const floor = Math.max(current, hotMax, legacyMax);
    if (!meta || floor > current) {
      db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES('next_id', ?)").run(
        String(floor),
      );
    }
  }

  private allocateId(db: DatabaseSync): number {
    const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'next_id'").get() as
      | { value: string }
      | undefined;
    const next = (row ? Number(row.value) : 0) + 1;
    db.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES('next_id', ?)").run(
      String(next),
    );
    return next;
  }

  /** 分批原子迁移旧 `reaction_events` 宽表至字典化 v2 表，并在完成后清理旧表与回收死页。 */
  private migrateLegacy(db: DatabaseSync, maxBatches = Number.POSITIVE_INFINITY): boolean {
    const dicts = this.dicts!;
    const beforeBytes = sqliteSetBytes(this.path);
    const totalRows = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM reaction_events').get() as { n: number } | undefined)
        ?.n ?? 0,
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
        stageLabel: '正在压缩表态事件库…',
      });
    };
    if (!this.deferredReported) ensureStarted();
    const selectBatch = db.prepare(`
      SELECT id, group_code, CAST(target_seq AS TEXT) AS target_seq, emoji_code, operator_uid,
             added, event_time, target_sender_uid, target_sender_uin, target_is_self
      FROM reaction_events
      ORDER BY id ASC
      LIMIT ?
    `);
    const insertV2 = db.prepare(`
      INSERT OR IGNORE INTO reaction_events_v2 (
        id, group_id, target_seq, emoji_id, operator_id, added, event_time,
        target_actor_id, target_is_self
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deleteBatch = db.prepare('DELETE FROM reaction_events WHERE id <= ?');

    let batches = 0;
    try {
      return withSyncFull(db, () => {
        while (batches < maxBatches) {
          db.exec('BEGIN IMMEDIATE');
          try {
            const rows = selectBatch.all(MIGRATION_BATCH_SIZE) as Array<{
              id: number;
              group_code: string;
              target_seq: string;
              emoji_code: string;
              operator_uid: string;
              added: number;
              event_time: number;
              target_sender_uid: string;
              target_sender_uin: string;
              target_is_self: number;
            }>;
            if (!rows.length) {
              db.exec('DROP TABLE reaction_events;');
              db.prepare(
                "INSERT OR REPLACE INTO schema_meta(key, value) VALUES('version', '2')",
              ).run();
              db.exec('COMMIT');
              ensureStarted();
              this.hasLegacyTable = false;
              this.deferredReported = false;
              this.onStorageOptimization?.({
                type: 'progress',
                stage: 'reclaiming',
                stageLabel: '正在回收死页…',
              });
              this.reclaimPages(db, true);
              const afterBytes = sqliteSetBytes(this.path);
              this.onStorageOptimization?.({
                type: 'complete',
                beforeBytes,
                afterBytes,
                reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
              });
              return true;
            }
            let maxId = 0;
            for (const row of rows) {
              const id = Number(row.id);
              if (id > maxId) maxId = id;
              insertV2.run(
                id,
                dicts.group.intern(String(row.group_code)),
                BigInt(row.target_seq),
                dicts.emoji.intern(String(row.emoji_code)),
                dicts.actor.intern(String(row.operator_uid ?? ''), ''),
                Number(row.added) ? 1 : 0,
                Number(row.event_time),
                dicts.actor.intern(
                  String(row.target_sender_uid ?? ''),
                  String(row.target_sender_uin ?? ''),
                ),
                Number(row.target_is_self) ? 1 : 0,
              );
            }
            deleteBatch.run(maxId);
            db.exec('COMMIT');
            ensureStarted();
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
            this.clearCaches();
            throw error;
          }
        }
        this.hasLegacyTable = Boolean(
          db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reaction_events'",
            )
            .get(),
        );
        if (!this.hasLegacyTable) {
          ensureStarted();
          this.deferredReported = false;
          const afterBytes = sqliteSetBytes(this.path);
          this.onStorageOptimization?.({
            type: 'complete',
            beforeBytes,
            afterBytes,
            reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
          });
        } else if (started || !this.deferredReported) {
          this.deferredReported = true;
          this.onStorageOptimization?.({
            type: 'deferred',
            reason: '本轮已达到分批上限，剩余记录稍后继续迁移',
            beforeBytes,
          });
        }
        return !this.hasLegacyTable;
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

  private reclaimPages(db: DatabaseSync, force: boolean, emitStandalone = false): void {
    let startedStandalone = false;
    const beforeBytes = emitStandalone ? sqliteSetBytes(this.path) : undefined;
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
          const afterBytes = sqliteSetBytes(this.path);
          this.onStorageOptimization?.({
            type: 'complete',
            beforeBytes,
            afterBytes,
            reclaimedBytes:
              beforeBytes !== undefined ? Math.max(0, beforeBytes - afterBytes) : undefined,
          });
        }
      } else if (force) {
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
      /* 并发读锁或磁盘满时延迟回收 */
    }
  }

  /** 将早于 `nowSec - coldArchiveAfterSec` 的不可变记录按群分块 zstd 归档。 */
  archiveCold(nowSec = Math.floor(Date.now() / 1000), minRows = this.minArchiveChunkRows): number {
    if (!this.hasStore()) return 0;
    const db = this.open();
    if (this.hasLegacyTable) this.migrateLegacy(db);
    const cutoff = nowSec - this.coldArchiveAfterSec;
    const eligibleGroups = db
      .prepare(`
        SELECT group_id, COUNT(*) AS cnt
        FROM reaction_events_v2
        WHERE event_time < ?
        GROUP BY group_id
        HAVING COUNT(*) >= ?
      `)
      .all(cutoff, Math.max(1, minRows)) as Array<{ group_id: number; cnt: number }>;
    if (!eligibleGroups.length) return 0;

    const selectChunk = db.prepare(`
      SELECT id, CAST(target_seq AS TEXT) AS target_seq, emoji_id, operator_id, added,
             event_time, target_actor_id, target_is_self
      FROM reaction_events_v2
      WHERE group_id = ? AND event_time < ?
      ORDER BY event_time ASC, id ASC
      LIMIT ?
    `);
    const insertChunk = db.prepare(`
      INSERT INTO reaction_cold_chunks (
        group_id, min_time, max_time, min_seq, max_seq, has_self, row_count, zstd_blob
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let archived = 0;
    for (const { group_id } of eligibleGroups) {
      for (;;) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const rows = selectChunk.all(group_id, cutoff, COLD_CHUNK_SIZE) as Array<{
            id: number;
            target_seq: string;
            emoji_id: number;
            operator_id: number;
            added: number;
            event_time: number;
            target_actor_id: number;
            target_is_self: number;
          }>;
          if (rows.length < Math.max(1, minRows)) {
            db.exec('COMMIT');
            break;
          }
          let minTime = Number.MAX_SAFE_INTEGER;
          let maxTime = 0;
          let minSeq = MAX_SQLITE_INT64;
          let maxSeq = 0n;
          let hasSelf = 0;
          const tuples: ColdReactionTuple[] = [];
          const ids: number[] = [];
          for (const row of rows) {
            const id = Number(row.id);
            const eventTime = Number(row.event_time);
            const seq = BigInt(row.target_seq);
            const isSelf = Number(row.target_is_self) ? 1 : 0;
            if (eventTime < minTime) minTime = eventTime;
            if (eventTime > maxTime) maxTime = eventTime;
            if (seq < minSeq) minSeq = seq;
            if (seq > maxSeq) maxSeq = seq;
            if (isSelf) hasSelf = 1;
            ids.push(id);
            tuples.push([
              id,
              row.target_seq,
              Number(row.emoji_id),
              Number(row.operator_id),
              Number(row.added) ? 1 : 0,
              eventTime,
              Number(row.target_actor_id),
              isSelf,
            ]);
          }
          const blob = compressTuples(tuples);
          insertChunk.run(group_id, minTime, maxTime, minSeq, maxSeq, hasSelf, tuples.length, blob);
          const placeholders = ids.map(() => '?').join(',');
          db.prepare(`DELETE FROM reaction_events_v2 WHERE id IN (${placeholders})`).run(...ids);
          db.exec('COMMIT');
          archived += tuples.length;
          this.hasColdChunks = true;
          if (rows.length < COLD_CHUNK_SIZE) break;
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* ignore */
          }
          throw error;
        }
      }
    }
    if (archived > 0) this.reclaimPages(db, true);
    return archived;
  }

  private existsInCold(
    db: DatabaseSync,
    groupId: number,
    targetSeq: string,
    emojiId: number,
    operatorId: number,
    added: number,
    eventTime: number,
  ): boolean {
    if (!this.hasColdChunks) return false;
    const chunks = db
      .prepare(`
        SELECT id, zstd_blob FROM reaction_cold_chunks
        WHERE group_id = ? AND min_time <= ? AND max_time >= ?
      `)
      .all(groupId, eventTime, eventTime) as Array<{ id: number; zstd_blob: Uint8Array }>;
    for (const chunk of chunks) {
      const tuples = this.getChunkRows(Number(chunk.id), chunk.zstd_blob);
      for (const t of tuples) {
        if (
          t[1] === targetSeq &&
          t[2] === emojiId &&
          t[3] === operatorId &&
          t[4] === added &&
          t[5] === eventTime
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /** 记录一条实时表情回应；重复推送按唯一键幂等忽略并返回 null。 */
  record(input: ReactionEventInput): ReactionEventWire | null {
    const targetSeq = normalizeTargetSeq(input.targetSeq);
    if (
      !input.groupCode ||
      !targetSeq ||
      !input.emojiCode ||
      !Number.isSafeInteger(input.eventTime) ||
      input.eventTime <= 0
    ) {
      return null;
    }
    const operatorUid = input.operatorUid.trim();
    const targetSenderUid = (input.targetSenderUid ?? '').trim();
    const targetSenderUin = (input.targetSenderUin ?? '').trim();
    const targetIsSelf = Boolean(input.targetIsSelf);
    const added = input.added ? 1 : 0;
    const db = this.open();
    const dicts = this.dicts!;

    if (this.hasLegacyTable) {
      const dupLegacy = db
        .prepare(`
          SELECT 1 FROM reaction_events
          WHERE group_code = ? AND target_seq = ? AND emoji_code = ?
            AND operator_uid = ? AND added = ? AND event_time = ?
        `)
        .get(
          input.groupCode,
          BigInt(targetSeq),
          input.emojiCode,
          operatorUid,
          added,
          input.eventTime,
        );
      if (dupLegacy) return null;
    }

    let insertedId: number | null = null;
    db.exec('BEGIN IMMEDIATE');
    try {
      const groupId = dicts.group.intern(input.groupCode);
      const emojiId = dicts.emoji.intern(input.emojiCode);
      const operatorId = dicts.actor.intern(operatorUid, '');
      const targetActorId = dicts.actor.intern(targetSenderUid, targetSenderUin);

      if (this.existsInCold(db, groupId, targetSeq, emojiId, operatorId, added, input.eventTime)) {
        db.exec('COMMIT');
        return null;
      }

      const existing = db
        .prepare(`
          SELECT 1 FROM reaction_events_v2
          WHERE group_id = ? AND target_seq = ? AND emoji_id = ?
            AND operator_id = ? AND added = ? AND event_time = ?
        `)
        .get(groupId, BigInt(targetSeq), emojiId, operatorId, added, input.eventTime);
      if (existing) {
        db.exec('COMMIT');
        return null;
      }

      const id = this.allocateId(db);
      const result = db
        .prepare(`
          INSERT OR IGNORE INTO reaction_events_v2 (
            id, group_id, target_seq, emoji_id, operator_id, added, event_time,
            target_actor_id, target_is_self
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          groupId,
          BigInt(targetSeq),
          emojiId,
          operatorId,
          added,
          input.eventTime,
          targetActorId,
          targetIsSelf ? 1 : 0,
        );
      db.exec('COMMIT');
      if (Number(result.changes) > 0) insertedId = id;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      this.clearCaches();
      throw error;
    }

    if (insertedId === null) return null;
    this.writesSinceArchive++;
    if (this.writesSinceArchive >= ARCHIVE_WRITE_INTERVAL) {
      this.writesSinceArchive = 0;
      try {
        this.archiveCold();
      } catch {
        /* ignore */
      }
    }
    return {
      id: insertedId,
      groupCode: input.groupCode,
      targetSeq,
      emojiCode: input.emojiCode,
      operatorUid,
      added: input.added,
      eventTime: input.eventTime,
      targetSenderUid,
      targetSenderUin,
      targetIsSelf,
    };
  }

  /** 按当前聊天页时间范围查询表情回应，命中 `(group_id, event_time)` / 部分索引并透明合并冷块。 */
  listInRange(
    groupCode: string,
    minTime: number,
    maxTime: number,
    onlySelf = false,
    limit = 500,
  ): ReactionEventWire[] {
    if (!groupCode || !this.hasStore() || maxTime < minTime) return [];
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const db = this.open();
    const dicts = this.dicts!;
    const results: ReactionEventWire[] = [];

    const groupId = dicts.group.lookup(groupCode);
    if (groupId !== undefined) {
      const hotSql = onlySelf
        ? `SELECT id, CAST(target_seq AS TEXT) AS target_seq, emoji_id, operator_id, added, event_time,
                  target_actor_id, target_is_self
           FROM reaction_events_v2
           WHERE group_id = ? AND target_is_self = 1 AND event_time >= ? AND event_time <= ?
           ORDER BY event_time ASC, id ASC
           LIMIT ?`
        : `SELECT id, CAST(target_seq AS TEXT) AS target_seq, emoji_id, operator_id, added, event_time,
                  target_actor_id, target_is_self
           FROM reaction_events_v2
           WHERE group_id = ? AND event_time >= ? AND event_time <= ?
           ORDER BY event_time ASC, id ASC
           LIMIT ?`;
      const hotRows = db.prepare(hotSql).all(groupId, minTime, maxTime, safeLimit) as Array<{
        id: number;
        target_seq: string;
        emoji_id: number;
        operator_id: number;
        added: number;
        event_time: number;
        target_actor_id: number;
        target_is_self: number;
      }>;
      for (const row of hotRows) {
        const op = dicts.actor.get(Number(row.operator_id));
        const target = dicts.actor.get(Number(row.target_actor_id));
        results.push({
          id: Number(row.id),
          groupCode,
          targetSeq: String(row.target_seq),
          emojiCode: dicts.emoji.getStr(Number(row.emoji_id)),
          operatorUid: op.uid,
          added: Number(row.added) === 1,
          eventTime: Number(row.event_time),
          targetSenderUid: target.uid,
          targetSenderUin: target.uin,
          targetIsSelf: Number(row.target_is_self) === 1,
        });
      }

      if (this.hasColdChunks) {
        const coldChunks = db
          .prepare(`
            SELECT id, zstd_blob FROM reaction_cold_chunks
            WHERE group_id = ? AND max_time >= ? AND min_time <= ?
              ${onlySelf ? 'AND has_self = 1' : ''}
            ORDER BY min_time ASC, id ASC
          `)
          .all(groupId, minTime, maxTime) as Array<{ id: number; zstd_blob: Uint8Array }>;
        for (const chunk of coldChunks) {
          const tuples = this.getChunkRows(Number(chunk.id), chunk.zstd_blob);
          for (const t of tuples) {
            const eventTime = t[5];
            if (eventTime < minTime || eventTime > maxTime) continue;
            if (onlySelf && t[7] !== 1) continue;
            const op = dicts.actor.get(t[3]);
            const target = dicts.actor.get(t[6]);
            results.push({
              id: t[0],
              groupCode,
              targetSeq: t[1],
              emojiCode: dicts.emoji.getStr(t[2]),
              operatorUid: op.uid,
              added: t[4] === 1,
              eventTime,
              targetSenderUid: target.uid,
              targetSenderUin: target.uin,
              targetIsSelf: t[7] === 1,
            });
          }
        }
      }
    }

    if (this.hasLegacyTable) {
      const legacySql = onlySelf
        ? `SELECT id, CAST(target_seq AS TEXT) AS target_seq, emoji_code, operator_uid, added, event_time,
                  target_sender_uid, target_sender_uin, target_is_self
           FROM reaction_events
           WHERE group_code = ? AND target_is_self = 1 AND event_time >= ? AND event_time <= ?
           ORDER BY event_time ASC, id ASC
           LIMIT ?`
        : `SELECT id, CAST(target_seq AS TEXT) AS target_seq, emoji_code, operator_uid, added, event_time,
                  target_sender_uid, target_sender_uin, target_is_self
           FROM reaction_events
           WHERE group_code = ? AND event_time >= ? AND event_time <= ?
           ORDER BY event_time ASC, id ASC
           LIMIT ?`;
      const legacyRows = db
        .prepare(legacySql)
        .all(groupCode, minTime, maxTime, safeLimit) as Array<{
        id: number;
        target_seq: string;
        emoji_code: string;
        operator_uid: string;
        added: number;
        event_time: number;
        target_sender_uid: string;
        target_sender_uin: string;
        target_is_self: number;
      }>;
      for (const row of legacyRows) {
        results.push({
          id: Number(row.id),
          groupCode,
          targetSeq: String(row.target_seq),
          emojiCode: String(row.emoji_code),
          operatorUid: String(row.operator_uid),
          added: Number(row.added) === 1,
          eventTime: Number(row.event_time),
          targetSenderUid: String(row.target_sender_uid ?? ''),
          targetSenderUin: String(row.target_sender_uin ?? ''),
          targetIsSelf: Number(row.target_is_self) === 1,
        });
      }
    }

    if (results.length > 1) {
      results.sort((a, b) => a.eventTime - b.eventTime || a.id - b.id);
    }
    return results.length > safeLimit ? results.slice(0, safeLimit) : results;
  }

  /**
   * 查某条消息上某个表情的已知操作人最近一次「贴上」时间（Unix 秒）。
   * 仅返回实时推送记录的精确时间，不用 40002 空壳推断。
   */
  latestAddedTimes(groupCode: string, targetSeq: string, emojiCode: string): Map<string, number> {
    const out = new Map<string, number>();
    const safeSeq = normalizeTargetSeq(targetSeq);
    if (!groupCode || !safeSeq || !emojiCode || !this.hasStore()) return out;
    const db = this.open();
    const dicts = this.dicts!;
    const seqBig = BigInt(safeSeq);

    const recordMax = (uid: string, time: number) => {
      if (!uid || time <= 0) return;
      const prev = out.get(uid);
      if (prev === undefined || time > prev) out.set(uid, time);
    };

    const groupId = dicts.group.lookup(groupCode);
    const emojiId = dicts.emoji.lookup(emojiCode);
    if (groupId !== undefined && emojiId !== undefined) {
      const rows = db
        .prepare(`
          SELECT operator_id, MAX(event_time) AS latest_time
          FROM reaction_events_v2
          WHERE group_id = ? AND target_seq = ? AND emoji_id = ? AND added = 1
          GROUP BY operator_id
        `)
        .all(groupId, seqBig, emojiId) as Array<{ operator_id: number; latest_time: number }>;
      for (const row of rows) {
        const uid = dicts.actor.get(Number(row.operator_id)).uid;
        recordMax(uid, Number(row.latest_time ?? 0));
      }

      if (this.hasColdChunks) {
        const chunks = db
          .prepare(`
            SELECT id, zstd_blob FROM reaction_cold_chunks
            WHERE group_id = ? AND min_seq <= ? AND max_seq >= ?
          `)
          .all(groupId, seqBig, seqBig) as Array<{ id: number; zstd_blob: Uint8Array }>;
        for (const chunk of chunks) {
          for (const t of this.getChunkRows(Number(chunk.id), chunk.zstd_blob)) {
            if (t[1] === safeSeq && t[2] === emojiId && t[4] === 1) {
              recordMax(dicts.actor.get(t[3]).uid, t[5]);
            }
          }
        }
      }
    }

    if (this.hasLegacyTable) {
      const rows = db
        .prepare(`
          SELECT operator_uid, MAX(event_time) AS latest_time
          FROM reaction_events
          WHERE group_code = ? AND target_seq = ? AND emoji_code = ? AND added = 1 AND operator_uid != ''
          GROUP BY operator_uid
        `)
        .all(groupCode, seqBig, emojiCode) as Array<{ operator_uid: string; latest_time: number }>;
      for (const row of rows) {
        recordMax(String(row.operator_uid ?? ''), Number(row.latest_time ?? 0));
      }
    }

    return out;
  }

  dispose(): void {
    this.db?.close();
    this.db = undefined;
    this.dicts = undefined;
    this.chunkCache.clear();
  }
}
