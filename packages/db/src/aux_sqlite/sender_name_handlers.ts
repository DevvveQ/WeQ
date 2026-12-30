import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SqlRow } from '@weq/native';
import {
  isStorageDeferrableError,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  type StorageOptimizationListener,
} from '../storage_optimization';
import { type GroupSenderName, readSenderNames } from '../msg/group_sender_history';
import type { ProfileNameFilter } from '../msg/profile_sender_name_periods';
import {
  createSenderNameBlockTables,
  type NameObservation,
  SenderNameBlocks,
} from '../msg/sender_name_blocks';
import { migrateLegacySenderNameFileToV2 } from '../msg/sender_name_v2_migration';
import type { AuxWorkerEmit, AuxWorkerHandler } from './protocol';

const requireFromHere = createRequire(import.meta.url);
const MIGRATION_BATCH_SIZE = 5_000;
const RECONCILE_MS = 24 * 60 * 60 * 1000;
const MAX_PROFILES = 128;
const UNKNOWN_CHANGE_MS = 10 * 60_000;
const PERIODIC_RECHECK_MS = 24 * 60 * 60_000;
const ACCESS_INTERVAL_MS = 60 * 60_000;

export interface SenderNameCheckpoint {
  source: string;
  generation: number;
  floor: string | null;
  next: string | null;
  high: string | null;
  completedAt: number;
  rebuilding: boolean;
}

export interface SenderPeriodSourceVersion {
  identity: string;
  revision: string;
}

export interface SenderPeriodTarget {
  target: string;
  uid: string;
  grp: string;
  identity: string;
  revision: string;
  phase: 'scan' | 'prune' | 'ready';
  cursor: string | null;
  generation: number;
  version: number;
  updated: number;
  accessed: number;
}

function toBigInt(raw: unknown): bigint {
  if (typeof raw === 'bigint') return raw;
  const text = String(raw ?? '').trim();
  if (!text) return 0n;
  try {
    return BigInt(text);
  } catch {
    return 0n;
  }
}

function parseEvidenceTriple(raw: string): { sendTime: bigint; msgId: bigint; msgSeq: bigint } {
  const [t, id, seq] = raw.split(':');
  return {
    sendTime: toBigInt(t),
    msgId: toBigInt(id),
    msgSeq: toBigInt(seq),
  };
}

class SharedSenderNameDb {
  readonly path: string;
  readonly db: DatabaseSync;
  readonly groupIds = new Map<string, number>();
  readonly uidIds = new Map<string, number>();
  nameReady = false;
  periodReady = false;
  hasLegacyNames = false;
  hasLegacyPeriodTargets = false;
  deferredReported = false;
  blocks?: SenderNameBlocks;
  nameRef = false;
  periodRef = false;

  constructor(path: string, emit?: StorageOptimizationListener) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    migrateLegacySenderNameFileToV2(path, emit);
    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA auto_vacuum=INCREMENTAL;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA journal_size_limit=4194304;
      `);
      this.db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  ensureNameSchema(emit?: StorageOptimizationListener): void {
    this.nameRef = true;
    if (this.nameReady) return;
    const db = this.db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, checkpoint TEXT);
      CREATE TABLE IF NOT EXISTS name_dict_group (id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS name_dict_uid (id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS names_v2 (
        uid_id INTEGER NOT NULL,
        group_id INTEGER NOT NULL,
        kind INTEGER NOT NULL,
        name TEXT NOT NULL,
        uin INTEGER NOT NULL,
        first_time INTEGER NOT NULL,
        first_msg_id INTEGER NOT NULL,
        first_seq INTEGER NOT NULL,
        last_time INTEGER NOT NULL,
        last_msg_id INTEGER NOT NULL,
        last_seq INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        PRIMARY KEY (uid_id, group_id, kind, name)
      ) WITHOUT ROWID;
    `);
    this.hasLegacyNames = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='names'").get(),
    );
    const rawCheckpoint = this.checkpoint();
    if (rawCheckpoint) {
      try {
        const parsed = JSON.parse(rawCheckpoint) as SenderNameCheckpoint;
        if (parsed.completedAt > 0 && parsed.rebuilding) {
          this.commitCheckpoint(rawCheckpoint, () => {
            this.saveCheckpoint({ ...parsed, rebuilding: false, next: null });
          });
        }
      } catch {
        /* ignore */
      }
    }
    if (this.hasLegacyNames) {
      try {
        this.migrateLegacyNames(emit);
      } catch {
        /* 写锁竞争或磁盘满时保留双读，下次操作续迁 */
      }
    } else {
      this.reclaimPages(false, true, emit);
    }
    this.nameReady = true;
  }

  ensurePeriodSchema(emit?: StorageOptimizationListener): void {
    this.periodRef = true;
    if (this.periodReady) return;
    const db = this.db;
    db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sender_history_targets (
        target TEXT PRIMARY KEY, uid TEXT NOT NULL, grp TEXT NOT NULL,
        identity TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL, cursor TEXT,
        generation INTEGER NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL, accessed INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    createSenderNameBlockTables(db, {
      dbPath: this.path,
      onStorageOptimization: emit,
    });
    this.hasLegacyPeriodTargets = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE name='profile_name_targets'`).get(),
    );
    this.blocks = new SenderNameBlocks(db);
    this.periodReady = true;
  }

  intern(
    cache: Map<string, number>,
    table: 'name_dict_group' | 'name_dict_uid',
    val: string,
  ): number {
    const cached = cache.get(val);
    if (cached !== undefined) return cached;
    const found = this.db.prepare(`SELECT id FROM ${table} WHERE val=?`).get(val) as
      | { id: number }
      | undefined;
    if (found) {
      const id = Number(found.id);
      cache.set(val, id);
      return id;
    }
    const id = Number(
      this.db.prepare(`INSERT INTO ${table}(val) VALUES(?)`).run(val).lastInsertRowid,
    );
    cache.set(val, id);
    return id;
  }

  lookup(
    cache: Map<string, number>,
    table: 'name_dict_group' | 'name_dict_uid',
    val: string,
  ): number | undefined {
    const cached = cache.get(val);
    if (cached !== undefined) return cached;
    const found = this.db.prepare(`SELECT id FROM ${table} WHERE val=?`).get(val) as
      | { id: number }
      | undefined;
    if (!found) return undefined;
    const id = Number(found.id);
    cache.set(val, id);
    return id;
  }

  upsertNameStatement() {
    return this.db.prepare(`
      INSERT INTO names_v2(
        uid_id, group_id, kind, name, uin,
        first_time, first_msg_id, first_seq,
        last_time, last_msg_id, last_seq, generation
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(uid_id, group_id, kind, name) DO UPDATE SET
        uin = CASE WHEN excluded.generation <> names_v2.generation OR names_v2.uin = 0 THEN excluded.uin ELSE names_v2.uin END,
        first_time = CASE WHEN excluded.generation <> names_v2.generation OR (excluded.first_time, excluded.first_msg_id, excluded.first_seq) < (names_v2.first_time, names_v2.first_msg_id, names_v2.first_seq) THEN excluded.first_time ELSE names_v2.first_time END,
        first_msg_id = CASE WHEN excluded.generation <> names_v2.generation OR (excluded.first_time, excluded.first_msg_id, excluded.first_seq) < (names_v2.first_time, names_v2.first_msg_id, names_v2.first_seq) THEN excluded.first_msg_id ELSE names_v2.first_msg_id END,
        first_seq = CASE WHEN excluded.generation <> names_v2.generation OR (excluded.first_time, excluded.first_msg_id, excluded.first_seq) < (names_v2.first_time, names_v2.first_msg_id, names_v2.first_seq) THEN excluded.first_seq ELSE names_v2.first_seq END,
        last_time = CASE WHEN excluded.generation <> names_v2.generation OR (excluded.last_time, excluded.last_msg_id, excluded.last_seq) > (names_v2.last_time, names_v2.last_msg_id, names_v2.last_seq) THEN excluded.last_time ELSE names_v2.last_time END,
        last_msg_id = CASE WHEN excluded.generation <> names_v2.generation OR (excluded.last_time, excluded.last_msg_id, excluded.last_seq) > (names_v2.last_time, names_v2.last_msg_id, names_v2.last_seq) THEN excluded.last_msg_id ELSE names_v2.last_msg_id END,
        last_seq = CASE WHEN excluded.generation <> names_v2.generation OR (excluded.last_time, excluded.last_msg_id, excluded.last_seq) > (names_v2.last_time, names_v2.last_msg_id, names_v2.last_seq) THEN excluded.last_seq ELSE names_v2.last_seq END,
        generation = excluded.generation
    `);
  }

  migrateLegacyNames(emit?: StorageOptimizationListener): void {
    const db = this.db;
    const beforeBytes = sqliteSetBytes(this.path);
    const totalRows = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM names').get() as { n: number } | undefined)?.n ?? 0,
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
        stageLabel: '正在压缩群称呼索引…',
      });
    };
    if (!this.deferredReported) ensureStarted();
    const selectBatch = db.prepare(`
      SELECT rowid, groupCode, uid, uin, name, kind, first, last, generation
      FROM names
      ORDER BY rowid ASC
      LIMIT ?
    `);
    const upsert = this.upsertNameStatement();
    const deleteBatch = db.prepare('DELETE FROM names WHERE rowid <= ?');
    let doneBatches = 0;
    try {
      withSyncFull(db, () => {
        for (;;) {
          db.exec('BEGIN IMMEDIATE');
          try {
            const rows = selectBatch.all(MIGRATION_BATCH_SIZE) as Array<{
              rowid: number;
              groupCode: string | null;
              uid: string;
              uin: string | null;
              name: string;
              kind: string;
              first: string;
              last: string;
              generation: number;
            }>;
            if (!rows.length) {
              db.exec('DROP TABLE names;');
              db.exec('COMMIT');
              ensureStarted();
              this.hasLegacyNames = false;
              this.deferredReported = false;
              emit?.({
                type: 'progress',
                stage: 'reclaiming',
                stageLabel: '正在回收死页…',
              });
              this.reclaimPages(true, false, emit);
              return;
            }
            let maxRowid = 0;
            for (const row of rows) {
              const rid = Number(row.rowid);
              if (rid > maxRowid) maxRowid = rid;
              const uidId = this.intern(this.uidIds, 'name_dict_uid', String(row.uid));
              const groupId = this.intern(
                this.groupIds,
                'name_dict_group',
                row.groupCode == null ? '' : String(row.groupCode),
              );
              const kindCode = row.kind === 'display' ? 1 : 0;
              const first = parseEvidenceTriple(String(row.first ?? '0:0:0'));
              const last = parseEvidenceTriple(String(row.last ?? '0:0:0'));
              upsert.run(
                uidId,
                groupId,
                kindCode,
                String(row.name),
                toBigInt(row.uin),
                first.sendTime,
                first.msgId,
                first.msgSeq,
                last.sendTime,
                last.msgId,
                last.msgSeq,
                Number(row.generation ?? 1),
              );
            }
            deleteBatch.run(maxRowid);
            db.exec('COMMIT');
            ensureStarted();
            doneBatches++;
            emit?.({
              type: 'progress',
              doneUnits: Math.min(doneBatches, totalBatches),
              totalUnits: totalBatches,
              stage: 'migrating',
            });
          } catch (error) {
            try {
              db.exec('ROLLBACK');
            } catch {
              /* ignore */
            }
            this.groupIds.clear();
            this.uidIds.clear();
            throw error;
          }
        }
      });
      const afterBytes = sqliteSetBytes(this.path);
      emit?.({
        type: 'complete',
        beforeBytes,
        afterBytes,
        reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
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

  reclaimPages(force: boolean, emitStandalone = false, emit?: StorageOptimizationListener): void {
    const db = this.db;
    let startedStandalone = false;
    const beforeBytes = emitStandalone ? sqliteSetBytes(this.path) : undefined;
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
          db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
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
          const afterBytes = sqliteSetBytes(this.path);
          emit?.({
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
          emit?.({ type: 'deferred', reason, beforeBytes });
        } else {
          emit?.({ type: 'failed', reason });
        }
      }
    }
  }

  checkpoint(): string | undefined {
    return this.db.prepare('SELECT checkpoint FROM state WHERE id=1').get()?.checkpoint as
      | string
      | undefined;
  }

  commitCheckpoint(current: string | undefined, write: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.checkpoint() === current) write();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      this.groupIds.clear();
      this.uidIds.clear();
      throw error;
    }
  }

  saveCheckpoint(state: SenderNameCheckpoint): void {
    this.db
      .prepare(
        `INSERT INTO state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET checkpoint=excluded.checkpoint`,
      )
      .run(JSON.stringify(state));
  }

  periodEntry(target: string): SenderPeriodTarget | undefined {
    return this.db.prepare('SELECT * FROM sender_history_targets WHERE target=?').get(target) as
      | SenderPeriodTarget
      | undefined;
  }

  periodTransaction(write: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      this.blocks?.clearCaches();
      throw error;
    }
  }

  trimPeriodTargets(keep: string): string[] {
    const removed = this.db
      .prepare(`DELETE FROM sender_history_targets WHERE target IN (
      SELECT target FROM sender_history_targets WHERE target<>?
      ORDER BY accessed DESC,updated DESC,target LIMIT -1 OFFSET ?
    ) RETURNING target`)
      .all(keep, MAX_PROFILES - 1) as Array<{ target: string }>;
    const targets: string[] = [];
    for (const row of removed) {
      const target = String(row.target);
      this.blocks?.deleteTarget(target);
      targets.push(target);
    }
    return targets;
  }

  legacyPeriodPage(
    target: string,
    identity: string,
    filter: Omit<ProfileNameFilter, 'signal'>,
  ): GroupSenderName[] | undefined {
    if (!this.hasLegacyPeriodTargets) return undefined;
    const exists = this.db.prepare(
      'SELECT 1 FROM profile_name_targets WHERE target=? AND identity=?',
    );
    const fallback = `${filter.senderUid}:`;
    const saved = exists.get(target, identity)
      ? target
      : filter.groupCode && exists.get(fallback, identity)
        ? fallback
        : undefined;
    if (!saved) return undefined;
    const scope = filter.groupCode ?? '';
    const scoped = filter.groupCode !== undefined || filter.historyName !== undefined;
    const stmt = this.db.prepare(`SELECT groupCode,uid,uin,name,kind,
      ${filter.summary ? 'min(first) AS first,max(last) AS last' : 'first,last'}
      FROM profile_name_periods WHERE target=?
      ${scoped ? "AND coalesce(groupCode,'')=?" : ''}
      ${filter.historyName !== undefined ? 'AND name=?' : ''}
      ${filter.summary ? 'GROUP BY groupCode,name,kind' : ''}
      ORDER BY groupCode IS NOT NULL,last DESC,groupCode,name,first DESC LIMIT ? OFFSET ?`);
    stmt.setReturnArrays(true);
    return readSenderNames(
      stmt.all(
        saved,
        ...(scoped ? [scope] : []),
        ...(filter.historyName !== undefined ? [filter.historyName] : []),
        filter.limit,
        filter.offset ?? 0,
      ) as unknown as SqlRow[],
    );
  }

  close(): void {
    this.groupIds.clear();
    this.uidIds.clear();
    this.blocks?.clearCaches();
    this.blocks = undefined;
    this.db.close();
  }
}

export function registerSenderNameHandlers(
  handlers: Map<string, AuxWorkerHandler>,
  closers: Array<() => void>,
  openHandleCounters?: Array<() => number>,
): void {
  const handles = new Map<string, SharedSenderNameDb>();
  openHandleCounters?.push(() => handles.size);

  const normalizeKey = (rawPath: string) => resolve(rawPath);

  const getOrOpen = (rawPath: string, emit?: AuxWorkerEmit): SharedSenderNameDb => {
    const key = normalizeKey(rawPath);
    let entry = handles.get(key);
    if (!entry) {
      entry = new SharedSenderNameDb(rawPath, emit);
      handles.set(key, entry);
    }
    return entry;
  };

  const releaseRole = (rawPath: string, role: 'name' | 'period'): void => {
    const key = normalizeKey(rawPath);
    const entry = handles.get(key);
    if (!entry) return;
    if (role === 'name') entry.nameRef = false;
    else entry.periodRef = false;
    if (!entry.nameRef && !entry.periodRef) {
      handles.delete(key);
      try {
        entry.close();
      } catch {
        /* ignore */
      }
    }
  };

  closers.push(() => {
    for (const entry of handles.values()) {
      try {
        entry.close();
      } catch {
        /* ignore */
      }
    }
    handles.clear();
  });

  handlers.set('senderName:migrateV2', (payload, emit) => {
    const { v2Path } = payload as { v2Path: string };
    return migrateLegacySenderNameFileToV2(v2Path, emit);
  });

  handlers.set('senderName:checkpoint', (payload) => {
    const { path } = payload as { path: string };
    const entry = handles.get(normalizeKey(path));
    if (!entry?.nameReady) return undefined;
    return entry.checkpoint();
  });

  handlers.set('senderName:search', (payload, emit) => {
    const { path, sourceIdentity, filter } = payload as {
      path: string;
      sourceIdentity: string;
      filter: {
        senderUid?: string;
        groupCode?: string;
        keyword?: string;
        limit: number;
        offset?: number;
        distinctSenders?: boolean;
      };
    };
    const entry = getOrOpen(path, emit);
    entry.ensureNameSchema(emit);
    const meta = entry.checkpoint();
    const checkpoint = meta ? (JSON.parse(meta) as SenderNameCheckpoint) : undefined;
    const sourceMatches = checkpoint?.source === sourceIdentity;
    if (!sourceMatches) {
      return {
        rows: [] as GroupSenderName[],
        sourceMatches: false,
        completedAt: checkpoint?.completedAt ?? 0,
      };
    }

    const db = entry.db;
    const where: string[] = [];
    const params: Array<string | number> = [];
    let emptyByDict = false;
    if (filter.senderUid) {
      const uidId = entry.lookup(entry.uidIds, 'name_dict_uid', filter.senderUid);
      if (uidId === undefined) emptyByDict = true;
      else {
        where.push('n.uid_id=?');
        params.push(uidId);
      }
    }
    if (filter.groupCode) {
      const groupId = entry.lookup(entry.groupIds, 'name_dict_group', filter.groupCode);
      if (groupId === undefined) emptyByDict = true;
      else {
        where.push('n.group_id=?');
        params.push(groupId);
      }
    }
    if (filter.keyword) {
      where.push('instr(lower(n.name),lower(?))>0');
      params.push(filter.keyword);
    }

    if (emptyByDict && !entry.hasLegacyNames) {
      return {
        rows: [] as GroupSenderName[],
        sourceMatches: true,
        completedAt: checkpoint?.completedAt ?? 0,
      };
    }

    const v2Select = emptyByDict
      ? ''
      : `SELECT NULLIF(g.val,'') AS groupCode, u.val AS uid, n.uin AS uin, n.name AS name,
                CASE WHEN n.kind=1 THEN 'display' ELSE 'nickname' END AS kind,
                n.first_time, n.first_msg_id, n.first_seq,
                n.last_time, n.last_msg_id, n.last_seq
         FROM names_v2 n
         JOIN name_dict_uid u ON u.id = n.uid_id
         JOIN name_dict_group g ON g.id = n.group_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;

    const legacyWhere: string[] = [];
    const legacyParams: Array<string | number> = [];
    if (entry.hasLegacyNames) {
      if (filter.senderUid) {
        legacyWhere.push('uid=?');
        legacyParams.push(filter.senderUid);
      }
      if (filter.groupCode) {
        legacyWhere.push('groupCode=?');
        legacyParams.push(filter.groupCode);
      }
      if (filter.keyword) {
        legacyWhere.push('instr(lower(name),lower(?))>0');
        legacyParams.push(filter.keyword);
      }
    }
    const legacySelect = entry.hasLegacyNames
      ? `SELECT groupCode, uid, CAST(uin AS INTEGER) AS uin, name, kind,
                CAST(substr(first, 1, 20) AS INTEGER) AS first_time,
                CAST(substr(first, 22, 20) AS INTEGER) AS first_msg_id,
                CAST(substr(first, 43, 20) AS INTEGER) AS first_seq,
                CAST(substr(last, 1, 20) AS INTEGER) AS last_time,
                CAST(substr(last, 22, 20) AS INTEGER) AS last_msg_id,
                CAST(substr(last, 43, 20) AS INTEGER) AS last_seq
         FROM names ${legacyWhere.length ? `WHERE ${legacyWhere.join(' AND ')}` : ''}`
      : '';

    const subset =
      v2Select && legacySelect ? `${v2Select} UNION ALL ${legacySelect}` : v2Select || legacySelect;
    const allParams = [
      ...(v2Select ? params : []),
      ...(legacySelect ? legacyParams : []),
      filter.limit,
      filter.offset ?? 0,
    ];
    const order = filter.keyword
      ? 'length(name), last_time DESC, last_msg_id DESC, last_seq DESC,'
      : 'last_time DESC, last_msg_id DESC, last_seq DESC,';
    const sql = filter.distinctSenders
      ? `WITH matches AS (${subset}), ranked AS (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY uid ORDER BY ${order} groupCode, name, kind) AS rank
           FROM matches
         )
         SELECT groupCode, uid, uin, name, kind,
                first_time, first_msg_id, first_seq,
                last_time, last_msg_id, last_seq
         FROM ranked WHERE rank=1
         ORDER BY ${order} groupCode, uid, name, kind LIMIT ? OFFSET ?`
      : `SELECT groupCode, uid, uin, name, kind,
                first_time, first_msg_id, first_seq,
                last_time, last_msg_id, last_seq
         FROM (${subset})
         ORDER BY ${order} groupCode, uid, name, kind LIMIT ? OFFSET ?`;

    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    const rows = stmt.all(...allParams) as Array<{
      groupCode: string | null;
      uid: string;
      uin: bigint;
      name: string;
      kind: string;
      first_time: bigint;
      first_msg_id: bigint;
      first_seq: bigint;
      last_time: bigint;
      last_msg_id: bigint;
      last_seq: bigint;
    }>;
    return {
      rows: rows.map((row) => ({
        groupCode: row.groupCode == null ? null : String(row.groupCode),
        senderUid: String(row.uid),
        senderUin: String(row.uin ?? 0n),
        name: String(row.name),
        kind: row.kind === 'display' ? ('display' as const) : ('nickname' as const),
        first: {
          sendTime: Number(row.first_time),
          msgId: String(row.first_msg_id),
          msgSeq: String(row.first_seq),
        },
        last: {
          sendTime: Number(row.last_time),
          msgId: String(row.last_msg_id),
          msgSeq: String(row.last_seq),
        },
      })),
      sourceMatches: true,
      completedAt: checkpoint?.completedAt ?? 0,
    };
  });

  handlers.set('senderName:prepareScan', (payload, emit) => {
    const { path, identity, highKey, now } = payload as {
      path: string;
      identity: string;
      highKey: string | null;
      now: number;
    };
    const entry = getOrOpen(path, emit);
    entry.ensureNameSchema(emit);
    const previous = entry.checkpoint();
    const loaded = previous ? (JSON.parse(previous) as SenderNameCheckpoint) : undefined;
    if (!loaded || loaded.source !== identity) {
      entry.commitCheckpoint(previous, () => {
        entry.db.exec('DELETE FROM names_v2');
        if (entry.hasLegacyNames) entry.db.exec('DELETE FROM names');
        entry.saveCheckpoint({
          source: identity,
          generation: 1,
          high: highKey,
          next: null,
          floor: null,
          completedAt: 0,
          rebuilding: true,
        });
      });
    } else if (loaded.completedAt) {
      const rebuild =
        loaded.completedAt < now - RECONCILE_MS ||
        (highKey !== null && loaded.high !== null && BigInt(highKey) < BigInt(loaded.high));
      if (!rebuild && loaded.high === highKey) {
        return { shouldScan: false, checkpointRaw: previous };
      }
      entry.commitCheckpoint(previous, () => {
        entry.saveCheckpoint({
          ...loaded,
          high: highKey,
          next: null,
          floor: rebuild ? null : loaded.high,
          completedAt: 0,
          rebuilding: rebuild,
          generation: loaded.generation + Number(rebuild),
        });
      });
    }
    if (entry.hasLegacyNames) {
      try {
        entry.migrateLegacyNames(emit);
      } catch {
        /* 写锁竞争或磁盘满时继续扫描，收尾阶段再统一清理 */
      }
    }
    return { shouldScan: true, checkpointRaw: entry.checkpoint() };
  });

  handlers.set('senderName:commitScanBatch', (payload, emit) => {
    const { path, previous, state, rows, finished, lastCursor, now } = payload as {
      path: string;
      previous: string;
      state: SenderNameCheckpoint;
      rows: Array<
        [
          grp: string | null,
          uid: string,
          uin: string | number | bigint | null,
          name: string,
          kind: string,
          first: string,
          last: string,
        ]
      >;
      finished: boolean;
      lastCursor: string | null;
      now: number;
    };
    const entry = getOrOpen(path, emit);
    entry.ensureNameSchema(emit);
    const collect = entry.upsertNameStatement();
    entry.commitCheckpoint(previous, () => {
      for (const row of rows) {
        const groupId = entry.intern(
          entry.groupIds,
          'name_dict_group',
          row[0] == null ? '' : String(row[0]),
        );
        const uidId = entry.intern(entry.uidIds, 'name_dict_uid', String(row[1] ?? ''));
        const uin = toBigInt(row[2]);
        const name = String(row[3] ?? '');
        const kindCode = String(row[4]) === 'display' ? 1 : 0;
        const first = parseEvidenceTriple(String(row[5] ?? '0:0:0'));
        const lastEv = parseEvidenceTriple(String(row[6] ?? '0:0:0'));
        collect.run(
          uidId,
          groupId,
          kindCode,
          name,
          uin,
          first.sendTime,
          first.msgId,
          first.msgSeq,
          lastEv.sendTime,
          lastEv.msgId,
          lastEv.msgSeq,
          state.generation,
        );
      }
      if (finished) {
        if (state.rebuilding) {
          entry.db.prepare('DELETE FROM names_v2 WHERE generation<>?').run(state.generation);
          if (entry.hasLegacyNames) {
            entry.db.exec('DROP TABLE IF EXISTS names');
            entry.hasLegacyNames = false;
          }
        }
        entry.saveCheckpoint({ ...state, completedAt: now, rebuilding: false, next: null });
        return;
      }
      entry.saveCheckpoint({ ...state, next: lastCursor });
    });
    if (finished && state.rebuilding) {
      entry.reclaimPages(true, false, emit);
    }
    return { checkpointRaw: entry.checkpoint() };
  });

  handlers.set('senderName:close', (payload) => {
    const { path } = payload as { path: string };
    releaseRole(path, 'name');
    return null;
  });

  // ---- GroupSenderPeriodIndex ----

  handlers.set('senderPeriod:read', (payload, emit) => {
    const {
      path,
      source,
      filter,
      now,
      runningTargets,
      maxBuilds,
      synchronizedTargets,
      observedRevision,
    } = payload as {
      path: string;
      source: SenderPeriodSourceVersion;
      filter: Omit<ProfileNameFilter, 'signal'>;
      now: number;
      runningTargets: string[];
      maxBuilds: number;
      synchronizedTargets: string[];
      observedRevision?: string;
    };
    const entry = getOrOpen(path, emit);
    entry.ensurePeriodSchema(emit);
    const db = entry.db;
    const all = `${filter.senderUid}:`;
    const requested = all + (filter.groupCode ?? '');
    const shared = filter.groupCode ? entry.periodEntry(all) : undefined;
    const dedicated = filter.groupCode ? entry.periodEntry(requested) : undefined;
    const target =
      shared?.identity === source.identity &&
      (shared.phase === 'ready' ||
        dedicated?.identity !== source.identity ||
        dedicated.phase !== 'ready')
        ? all
        : requested;
    let row = entry.periodEntry(target);
    let resetTarget = false;
    let trimmedTargets: string[] = [];
    if (row?.identity !== source.identity) {
      resetTarget = true;
      entry.periodTransaction(() => {
        entry.blocks!.deleteTarget(target);
        db.prepare('DELETE FROM sender_history_targets WHERE target=?').run(target);
        db.prepare(`INSERT INTO sender_history_targets
          (target,uid,grp,identity,revision,phase,generation,version,updated,accessed)
          VALUES (?,?,?,?,?,'scan',1,0,0,?)`).run(
          target,
          filter.senderUid,
          target === all ? '' : filter.groupCode!,
          source.identity,
          source.revision,
          now,
        );
        trimmedTargets = entry.trimPeriodTargets(target);
      });
      row = entry.periodEntry(target)!;
    }
    if (now - row.accessed >= ACCESS_INTERVAL_MS) {
      db.prepare('UPDATE sender_history_targets SET accessed=? WHERE target=?').run(now, target);
    }
    const revisionChanged = row.revision !== source.revision;
    const synchronizedSet = new Set(synchronizedTargets);
    if (resetTarget) synchronizedSet.delete(target);
    const observed = synchronizedSet.has(target) && observedRevision === source.revision;
    const stale =
      revisionChanged &&
      (!observed || now - row.updated >= PERIODIC_RECHECK_MS) &&
      now - row.updated >= UNKNOWN_CHANGE_MS;
    const markSynchronized = row.phase === 'ready' && !revisionChanged;
    const runningSet = new Set(runningTargets);
    let shouldBuild = false;
    if (
      !runningSet.has(target) &&
      runningSet.size < maxBuilds &&
      (row.phase !== 'ready' || (stale && (filter.offset ?? 0) === 0))
    ) {
      if (row.phase === 'ready') {
        db.prepare(`UPDATE sender_history_targets SET generation=generation+1, cursor=NULL,
          phase='scan', revision=?, version=version+1 WHERE target=? AND phase='ready' AND generation=?`).run(
          source.revision,
          target,
          row.generation,
        );
        row = entry.periodEntry(target)!;
      }
      shouldBuild = true;
    }
    const indexPending = row.phase !== 'ready' || stale;
    let rows: GroupSenderName[] = [];
    if (!filter.statusOnly) {
      const legacy =
        row.phase !== 'ready' ? entry.legacyPeriodPage(target, source.identity, filter) : undefined;
      rows = legacy ?? entry.blocks!.page(target, filter);
    }
    return {
      rows,
      indexPending,
      revision: `${target}:${row.version}`,
      target,
      resetTarget,
      trimmedTargets,
      markSynchronized,
      shouldBuild,
    };
  });

  handlers.set('senderPeriod:observeCheck', (payload) => {
    const { path, candidates } = payload as {
      path: string;
      candidates: Array<{ senderUid: string; group: string; msgId: string }>;
    };
    const entry = handles.get(normalizeKey(path));
    if (!entry?.periodReady || !candidates.length)
      return [] as Array<{ group: string; msgId: string }>;
    const indexed = entry.db.prepare(
      'SELECT 1 FROM sender_history_targets WHERE target IN (?,?) LIMIT 1',
    );
    const checks = new Map<string, boolean>();
    const matched: Array<{ group: string; msgId: string }> = [];
    for (const item of candidates) {
      const all = `${item.senderUid}:`;
      const key = all + item.group;
      let exists = checks.get(key);
      if (exists === undefined) {
        exists = Boolean(indexed.get(all, key));
        checks.set(key, exists);
      }
      if (exists) matched.push({ group: item.group, msgId: item.msgId });
    }
    return matched;
  });

  handlers.set('senderPeriod:applyFlush', (payload) => {
    const { path, group, ids, identity, rows } = payload as {
      path: string;
      group: string;
      ids: string[];
      identity: string;
      rows: Array<{ uid: string; group: string; observations: NameObservation[] }>;
    };
    const entry = handles.get(normalizeKey(path));
    if (!entry?.periodReady) return null;
    entry.periodTransaction(() => {
      const keys = ids.map((id) => `${group}:${id}`);
      const targets = new Set(entry.blocks!.targetsForMessages(group, ids));
      for (const row of rows) {
        targets.add(`${row.uid}:`);
        targets.add(`${row.uid}:${group}`);
      }
      for (const target of targets) {
        const targetEntry = entry.periodEntry(target);
        if (!targetEntry || targetEntry.identity !== identity) continue;
        const observations = rows
          .filter(
            (row) =>
              row.uid === targetEntry.uid && (!targetEntry.grp || targetEntry.grp === row.group),
          )
          .flatMap((row) =>
            targetEntry.grp
              ? row.observations.filter((item) => item.scope === targetEntry.grp)
              : row.observations,
          );
        const current = new Set(observations.map((row) => `${row.message}:${row.scope}`));
        const removed = entry
          .blocks!.messageScopes(target, keys)
          .filter((row) => !current.has(`${row.message}:${row.scope}`));
        if (entry.blocks!.apply(target, targetEntry.generation, observations, removed)) {
          entry.db
            .prepare('UPDATE sender_history_targets SET version=version+1 WHERE target=?')
            .run(target);
        }
      }
    });
    return null;
  });

  handlers.set('senderPeriod:buildStep', (payload) => {
    const { path, target, sourceIdentity, now } = payload as {
      path: string;
      target: string;
      sourceIdentity: string;
      now: number;
    };
    const entry = handles.get(normalizeKey(path));
    if (!entry?.periodReady) return { action: 'done' as const };
    const before = entry.periodEntry(target);
    if (!before || before.phase === 'ready') return { action: 'done' as const };
    if (sourceIdentity !== before.identity) return { action: 'done' as const };
    if (before.phase === 'prune') {
      let markSynchronized = false;
      let trimmedTargets: string[] = [];
      entry.periodTransaction(() => {
        const current = entry.periodEntry(target);
        if (
          current?.phase !== 'prune' ||
          current.generation !== before.generation ||
          current.identity !== before.identity
        )
          return;
        const removed = entry.blocks!.stale(target, before.generation);
        if (removed.length) {
          entry.blocks!.apply(target, before.generation, [], removed);
          entry.db
            .prepare('UPDATE sender_history_targets SET version=version+1 WHERE target=?')
            .run(target);
          return;
        }
        entry.db
          .prepare(`UPDATE sender_history_targets SET phase='ready', cursor=NULL,
            version=version+1, updated=? WHERE target=?`)
          .run(now, target);
        markSynchronized = true;
        if (entry.hasLegacyPeriodTargets) {
          entry.db
            .prepare('DELETE FROM profile_name_targets WHERE target=? AND identity=?')
            .run(target, before.identity);
        }
        trimmedTargets = entry.trimPeriodTargets(target);
      });
      return {
        action: 'continue' as const,
        markSynchronized,
        trimmedTargets,
      };
    }
    return {
      action: 'scan' as const,
      entry: before,
    };
  });

  handlers.set('senderPeriod:commitScanPage', (payload) => {
    const { path, target, before, observations, nextCursor, nextPhase } = payload as {
      path: string;
      target: string;
      before: SenderPeriodTarget;
      observations: NameObservation[];
      nextCursor: string | null;
      nextPhase: 'scan' | 'prune';
    };
    const entry = handles.get(normalizeKey(path));
    if (!entry?.periodReady) return { writeElapsedMs: 0 };
    const start = performance.now();
    entry.periodTransaction(() => {
      const current = entry.periodEntry(target);
      if (
        current?.generation !== before.generation ||
        current.cursor !== before.cursor ||
        current.phase !== 'scan' ||
        current.identity !== before.identity
      )
        return;
      const changed = entry.blocks!.apply(target, before.generation, observations, []);
      entry.db
        .prepare(
          'UPDATE sender_history_targets SET cursor=?,phase=?,version=version+? WHERE target=?',
        )
        .run(nextCursor, nextPhase, Number(changed || nextPhase !== before.phase), target);
    });
    return { writeElapsedMs: performance.now() - start };
  });

  handlers.set('senderPeriod:close', (payload) => {
    const { path } = payload as { path: string };
    releaseRole(path, 'period');
    return null;
  });
}
