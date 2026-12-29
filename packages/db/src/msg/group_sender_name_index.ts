import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type { QqDb } from '../qq_db';
import { withDatabasePriority } from '../query_schedule';
import {
  isStorageDeferrableError,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  type StorageOptimizationListener,
} from '../storage_optimization';
import { migrateLegacySenderNameFileToV2 } from './sender_name_v2_migration';
import {
  SENDER_NAME_COLUMNS,
  type GroupSenderName,
  type GroupSenderNameFilter,
} from './group_sender_history';

const BATCH = 8192;
const RECONCILE_MS = 24 * 60 * 60 * 1000;
const CHECK_MS = 10_000;
const READER_IDLE_MS = 30_000;
const MIGRATION_BATCH_SIZE = 5_000;

type Checkpoint = {
  source: string;
  generation: number;
  floor: string | null;
  next: string | null;
  high: string | null;
  completedAt: number;
  rebuilding: boolean;
};

type ParsedEvidence = { sendTime: bigint; msgId: bigint; msgSeq: bigint };

function parseEvidenceTriple(raw: string): ParsedEvidence {
  const [t, id, seq] = raw.split(':');
  return {
    sendTime: toBigInt(t),
    msgId: toBigInt(id),
    msgSeq: toBigInt(seq),
  };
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

export class GroupSenderNameIndex {
  private db?: DatabaseSync;
  private running?: Promise<void>;
  private checkAfter = 0;
  private readerUntil = 0;
  private readonly searchReaders = new Map<AbortSignal, number>();
  private error?: unknown;
  private readonly stop = new AbortController();
  private readonly groupIds = new Map<string, number>();
  private readonly uidIds = new Map<string, number>();
  private hasLegacyNames = false;
  private deferredReported = false;
  pending = false;

  constructor(
    private readonly source: QqDb,
    private readonly path: string,
    private readonly onStorageOptimization?: StorageOptimizationListener,
  ) {}

  close() {
    this.stop.abort();
    this.groupIds.clear();
    this.uidIds.clear();
    this.db?.close();
    this.db = undefined;
  }

  private database() {
    if (this.db) return this.db;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    migrateLegacySenderNameFileToV2(this.path, this.onStorageOptimization);
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA auto_vacuum=INCREMENTAL;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA journal_size_limit=4194304;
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
      if (this.hasLegacyNames) {
        try {
          this.migrateLegacyNames(db);
        } catch {
          /* 写锁竞争或磁盘满时保留双读，下次操作续迁 */
        }
      } else {
        this.reclaimPages(db, false, true);
      }
      // 修复旧版本在完成时遗漏将 rebuilding 归零的历史状态。
      const rawCheckpoint = this.checkpoint(db);
      if (rawCheckpoint) {
        try {
          const parsed = JSON.parse(rawCheckpoint) as Checkpoint;
          if (parsed.completedAt > 0 && parsed.rebuilding) {
            this.commit(db, rawCheckpoint, () => {
              this.save(db, { ...parsed, rebuilding: false, next: null });
            });
          }
        } catch {
          /* ignore */
        }
      }
      this.db = db;
      return db;
    } catch (error) {
      this.groupIds.clear();
      this.uidIds.clear();
      db.close();
      throw error;
    }
  }

  private intern(
    db: DatabaseSync,
    cache: Map<string, number>,
    table: 'name_dict_group' | 'name_dict_uid',
    val: string,
  ): number {
    const cached = cache.get(val);
    if (cached !== undefined) return cached;
    const found = db.prepare(`SELECT id FROM ${table} WHERE val=?`).get(val) as
      | { id: number }
      | undefined;
    if (found) {
      const id = Number(found.id);
      cache.set(val, id);
      return id;
    }
    const id = Number(db.prepare(`INSERT INTO ${table}(val) VALUES(?)`).run(val).lastInsertRowid);
    cache.set(val, id);
    return id;
  }

  private lookup(
    db: DatabaseSync,
    cache: Map<string, number>,
    table: 'name_dict_group' | 'name_dict_uid',
    val: string,
  ): number | undefined {
    const cached = cache.get(val);
    if (cached !== undefined) return cached;
    const found = db.prepare(`SELECT id FROM ${table} WHERE val=?`).get(val) as
      | { id: number }
      | undefined;
    if (!found) return undefined;
    const id = Number(found.id);
    cache.set(val, id);
    return id;
  }

  private upsertNameStatement(db: DatabaseSync) {
    return db.prepare(`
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

  /** 分批原子迁移旧 `names` 表到整数化 + 字典化 + WITHOUT ROWID 的 `names_v2`。 */
  private migrateLegacyNames(db: DatabaseSync): void {
    const beforeBytes = sqliteSetBytes(this.path);
    const totalRows = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM names').get() as { n: number } | undefined)?.n ?? 0,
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
    const upsert = this.upsertNameStatement(db);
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
              this.onStorageOptimization?.({
                type: 'progress',
                stage: 'reclaiming',
                stageLabel: '正在回收死页…',
              });
              this.reclaimPages(db, true);
              return;
            }
            let maxRowid = 0;
            for (const row of rows) {
              const rid = Number(row.rowid);
              if (rid > maxRowid) maxRowid = rid;
              const uidId = this.intern(db, this.uidIds, 'name_dict_uid', String(row.uid));
              const groupId = this.intern(
                db,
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
            this.onStorageOptimization?.({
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
      this.onStorageOptimization?.({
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
          db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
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
      /* 并发读锁或磁盘空间不足时延后回收 */
    }
  }

  private checkpoint(db: DatabaseSync) {
    return db.prepare('SELECT checkpoint FROM state WHERE id=1').get()?.checkpoint as
      | string
      | undefined;
  }

  private commit(db: DatabaseSync, current: string | undefined, write: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (this.checkpoint(db) === current) write();
      db.exec('COMMIT');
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

  private save(db: DatabaseSync, state: Checkpoint) {
    db.prepare(
      `INSERT INTO state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET checkpoint=excluded.checkpoint`,
    ).run(JSON.stringify(state));
  }

  private sourceIdentity() {
    const sourceFile = statSync(this.source.dbPath);
    return JSON.stringify([1, sourceFile.dev, sourceFile.ino, sourceFile.birthtimeMs]);
  }

  private hasReader() {
    const now = Date.now();
    for (const [signal, until] of this.searchReaders)
      if (signal.aborted || until <= now) this.searchReaders.delete(signal);
    return this.readerUntil > now || this.searchReaders.size > 0;
  }

  async search(filter: GroupSenderNameFilter): Promise<GroupSenderName[]> {
    this.stop.signal.throwIfAborted();
    filter.signal?.throwIfAborted();
    const until = Date.now() + READER_IDLE_MS;
    if (filter.signal) this.searchReaders.set(filter.signal, until);
    else this.readerUntil = until;
    if (!this.running && Date.now() >= this.checkAfter) {
      this.error = undefined;
      this.running = this.scan()
        .catch((error: unknown) => {
          if (!this.stop.signal.aborted) this.error = error;
        })
        .finally(() => {
          this.running = undefined;
          this.pending = false;
          // 仅在扫描确实完成后才开启 CHECK_MS 节流；未收尾或中途中断时立即允许下次续扫。
          let completed = false;
          try {
            const meta = this.db ? this.checkpoint(this.db) : undefined;
            completed = Boolean(meta && (JSON.parse(meta) as Checkpoint).completedAt > 0);
          } catch {
            completed = false;
          }
          this.checkAfter = completed && this.hasReader() ? Date.now() + CHECK_MS : 0;
        });
    }
    const db = this.database();
    const meta = this.checkpoint(db);
    const checkpoint = meta ? (JSON.parse(meta) as Checkpoint) : undefined;
    const sourceMatches = checkpoint?.source === this.sourceIdentity();
    this.pending = Boolean(this.running && (!sourceMatches || !checkpoint?.completedAt));
    if (!sourceMatches) {
      if (this.error) throw this.error;
      return [];
    }

    const where: string[] = [];
    const params: Array<string | number> = [];
    let emptyByDict = false;
    if (filter.senderUid) {
      const uidId = this.lookup(db, this.uidIds, 'name_dict_uid', filter.senderUid);
      if (uidId === undefined) emptyByDict = true;
      else {
        where.push('n.uid_id=?');
        params.push(uidId);
      }
    }
    if (filter.groupCode) {
      const groupId = this.lookup(db, this.groupIds, 'name_dict_group', filter.groupCode);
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

    if (emptyByDict && !this.hasLegacyNames) {
      if (this.error) throw this.error;
      return [];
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
    if (this.hasLegacyNames) {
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
    const legacySelect = this.hasLegacyNames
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
    if (!rows.length && this.error) throw this.error;
    return rows.map((row) => ({
      groupCode: row.groupCode == null ? null : String(row.groupCode),
      senderUid: String(row.uid),
      senderUin: String(row.uin ?? 0n),
      name: String(row.name),
      kind: row.kind === 'display' ? 'display' : 'nickname',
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
    }));
  }

  private async scan() {
    const db = this.database();
    const signal = this.stop.signal;
    const identity = this.sourceIdentity();
    const query = (sql: string, params?: Array<bigint | null>) =>
      withDatabasePriority('background', () => this.source.query(sql, params), signal);
    const schema = await this.source.tableColumns('group_msg_table');
    signal.throwIfAborted();
    if (!this.hasReader() || !SENDER_NAME_COLUMNS.some((column) => schema.has(column))) return;
    const nameFields = SENDER_NAME_COLUMNS.map((column, i) =>
      schema.has(column) ? `trim("${column}") AS n${i}` : `NULL AS n${i}`,
    );
    let previous = this.checkpoint(db);
    const loaded = previous ? (JSON.parse(previous) as Checkpoint) : undefined;
    const high = (await query('SELECT max(rowid) FROM group_msg_table'))[0]?.[0];
    signal.throwIfAborted();
    const highKey = high == null ? null : String(high);
    if (!loaded || loaded.source !== identity) {
      this.commit(db, previous, () => {
        db.exec('DELETE FROM names_v2');
        if (this.hasLegacyNames) db.exec('DELETE FROM names');
        this.save(db, {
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
        loaded.completedAt < Date.now() - RECONCILE_MS ||
        (highKey !== null && loaded.high !== null && BigInt(highKey) < BigInt(loaded.high));
      if (!rebuild && loaded.high === highKey) return;
      this.commit(db, previous, () =>
        this.save(db, {
          ...loaded,
          high: highKey,
          next: null,
          floor: rebuild ? null : loaded.high,
          completedAt: 0,
          rebuilding: rebuild,
          generation: loaded.generation + Number(rebuild),
        }),
      );
    }

    if (this.hasLegacyNames) {
      try {
        this.migrateLegacyNames(db);
      } catch {
        /* 写锁竞争或磁盘满时继续扫描，收尾阶段再统一清理 */
      }
    }
    const collect = this.upsertNameStatement(db);
    while (this.hasReader()) {
      signal.throwIfAborted();
      previous = this.checkpoint(db);
      if (!previous) return;
      const state = JSON.parse(previous) as Checkpoint;
      if (state.completedAt || state.source !== identity) return;
      const exhaustedByBounds =
        state.high === null ||
        (state.next !== null && state.floor !== null && BigInt(state.next) <= BigInt(state.floor));
      const rows = exhaustedByBounds
        ? []
        : await query(
            `
        WITH page AS MATERIALIZED (
          SELECT rowid AS cursor,"40027" AS grp,"40020" AS uid,"40033" AS uin,"40011" AS type,
            "40050" AS sent,${nameFields.join(',')},
            printf('%020d:%020d:%020d',"40050","40001","40003") AS evidence
          FROM group_msg_table
          WHERE ${state.next === null ? 'rowid<=?' : 'rowid<?'} ${state.floor === null ? '' : 'AND rowid>?'}
          ORDER BY rowid DESC LIMIT ${BATCH}
        ), kinds(kind) AS (VALUES ('display'),('nickname')), observations AS (
          SELECT grp,uid,uin,CASE kind WHEN 'display' THEN n0 ELSE n1 END AS name,kind,evidence
          FROM page CROSS JOIN kinds WHERE uid GLOB 'u_*' AND type>1 AND type<>5 AND sent>0
        )
        SELECT grp,uid,max(uin),name,kind,min(evidence),max(evidence)
          FROM observations WHERE name<>'' GROUP BY grp,uid,name,kind
        UNION ALL SELECT min(cursor),count(*),NULL,NULL,NULL,NULL,NULL FROM page
      `,
            [
              BigInt(state.next ?? state.high!),
              ...(state.floor === null ? [] : [BigInt(state.floor)]),
            ],
          );
      signal.throwIfAborted();
      const sentinel = exhaustedByBounds ? undefined : rows.pop();
      const last = sentinel?.[0];
      const scanned = sentinel ? Number(sentinel[1] ?? 0) : 0;
      const finished = last == null || scanned < BATCH;
      this.commit(db, previous, () => {
        for (const row of rows) {
          const groupId = this.intern(
            db,
            this.groupIds,
            'name_dict_group',
            row[0] == null ? '' : String(row[0]),
          );
          const uidId = this.intern(db, this.uidIds, 'name_dict_uid', String(row[1] ?? ''));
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
            db.prepare('DELETE FROM names_v2 WHERE generation<>?').run(state.generation);
            if (this.hasLegacyNames) {
              db.exec('DROP TABLE IF EXISTS names');
              this.hasLegacyNames = false;
            }
          }
          // 收尾时必须将 rebuilding 归零，并一步写入 completedAt 防止尾页悬挂。
          this.save(db, { ...state, completedAt: Date.now(), rebuilding: false, next: null });
          return;
        }
        this.save(db, { ...state, next: String(last) });
      });
      if (finished) {
        if (state.rebuilding) this.reclaimPages(db, true);
        return;
      }
      await new Promise<void>((done) => setTimeout(done, 10));
    }
  }
}
