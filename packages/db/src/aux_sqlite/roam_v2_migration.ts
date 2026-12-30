import { mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  fsyncDirSync,
  fsyncFileSync,
  isStorageDeferrableError,
  removeSqliteFiles,
  sqliteSetBytes,
  storageErrorMessage,
  type StorageOptimizationListener,
} from '../storage_optimization';

const requireFromHere = createRequire(import.meta.url);
const zlib = requireFromHere('node:zlib') as typeof import('node:zlib');

const TABLE = 'gap_msg';
const NATIVE_TABLE = 'native_gap_msg';
const PROTOCOL_TABLE = 'protocol_gap_msg';
const OBSERVATION_TABLE = 'protocol_gap_observation';
const SENT_FILE_TABLE = 'protocol_sent_file';
const CHUNK_TABLE = 'msg_body_chunks';
const SCHEMA_META_TABLE = 'roam_schema_meta';
const BACKFILL_DONE_KEY = 'v2_backfill_done';
const CHUNK_SIZE = 64;
const SOURCE_NATIVE = 1;
const SOURCE_PROTOCOL = 2;
const CONFIRMED_SENT_V2 = "local_sent=1 AND (kind='group' OR nt_seq_verified=1)";

function toSafeInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function parseJson<T>(text: string): T {
  return JSON.parse(text, (_key, v) => {
    if (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.keys(v).length === 1 &&
      typeof (v as { __bigint?: unknown }).__bigint === 'string' &&
      /^-?\d+$/.test((v as { __bigint: string }).__bigint)
    ) {
      return (v as { __bigint: string }).__bigint;
    }
    return v;
  }) as T;
}

function compressChunkPayloads(payloads: string[]): Buffer {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(payloads), 'utf8'));
}

interface RoamPayloadShape {
  sendTime?: unknown;
  localSent?: unknown;
  recall?: unknown;
  ntSeqVerified?: unknown;
  senderUid?: unknown;
  senderUin?: unknown;
  msgRandom?: unknown;
  clientSeq?: string | null;
}

function extractProtocolMeta(message: RoamPayloadShape) {
  return {
    sendTime: toSafeInt(message.sendTime),
    localSent: message.localSent ? 1 : 0,
    hasRecall: message.recall ? 1 : 0,
    senderUid: String(message.senderUid ?? ''),
    senderUin: String(message.senderUin ?? ''),
    msgRandom: String(message.msgRandom ?? ''),
    clientSeq: message.clientSeq ?? null,
  };
}

function extractNativeMeta(message: RoamPayloadShape) {
  return {
    sendTime: toSafeInt(message.sendTime),
    hasRecall: message.recall ? 1 : 0,
    ntSeqVerified: message.ntSeqVerified ? 1 : 0,
    senderUid: String(message.senderUid ?? ''),
    senderUin: String(message.senderUin ?? ''),
    msgRandom: String(message.msgRandom ?? ''),
  };
}

/**
 * 从旧版 `cache/roam-msg/<uin>.db` 只读无损迁移至 `<uin>.v2.db`（在共享辅助 SQLite Worker 中执行）：
 * 写入 `<uin>.v2.db.tmp`（独立列 + 64 条 zstd 块 + `auto_vacuum=INCREMENTAL`）→
 * `wal_checkpoint(TRUNCATE)` + `quick_check(1)` + `fsyncFile` → 原子 rename + `fsyncDir` →
 * 重开核对各表行数 → 自动删除旧 `<uin>.db`（及 `-wal`/`-shm`）。
 */
export function migrateLegacyRoamFileToV2Sync(
  dbPath: string,
  legacyPath: string,
  onStorageOptimization?: StorageOptimizationListener,
): { beforeBytes: number; afterBytes: number } {
  const tmpPath = `${dbPath}.tmp`;
  removeSqliteFiles(tmpPath);
  mkdirSync(dirname(dbPath), { recursive: true });
  const beforeBytes = sqliteSetBytes(legacyPath);
  onStorageOptimization?.({
    type: 'start',
    beforeBytes,
    stage: 'migrating',
    stageLabel: '正在压缩漫游消息缓存…',
  });

  const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
  let legacyDb: DatabaseSync | undefined;
  let tmpDb: DatabaseSync | undefined;
  const hasTable = (conn: DatabaseSync, name: string) =>
    Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const columnsOf = (conn: DatabaseSync, table: string) =>
    new Set(
      (conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) =>
        String(c.name),
      ),
    );

  let expectedGap = 0;
  let expectedNative = 0;
  let expectedProto = 0;
  let expectedObs = 0;
  let expectedSentFile = 0;

  try {
    const openLegacyRo = () => {
      const handle = new DatabaseSync(legacyPath, { readOnly: true });
      try {
        handle.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;');
        handle.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
        return handle;
      } catch (err) {
        try {
          handle.close();
        } catch {
          /* ignore */
        }
        throw err;
      }
    };
    try {
      legacyDb = openLegacyRo();
    } catch (err) {
      const errcode = (err as { errcode?: unknown } | null)?.errcode;
      const msg = err instanceof Error ? err.message : String(err);
      if (errcode !== 264 && !/SQLITE_READONLY_RECOVERY/i.test(msg)) throw err;
      const rw = new DatabaseSync(legacyPath);
      try {
        rw.exec('PRAGMA busy_timeout = 3000;');
        rw.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      } finally {
        try {
          rw.close();
        } catch {
          /* ignore */
        }
      }
      legacyDb = openLegacyRo();
    }

    tmpDb = new DatabaseSync(tmpPath);
    tmpDb.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE ${TABLE} (
        kind TEXT NOT NULL,
        conv TEXT NOT NULL,
        msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL,
        sender_uid TEXT NOT NULL,
        sender_uin TEXT NOT NULL,
        send_time INTEGER NOT NULL,
        elements TEXT NOT NULL,
        decoration TEXT,
        fetched_at INTEGER NOT NULL,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, conv, msg_seq)
      );
      CREATE TABLE ${NATIVE_TABLE} (
        kind TEXT NOT NULL, conv TEXT NOT NULL, msg_seq INTEGER NOT NULL,
        msg_id TEXT NOT NULL, accepted INTEGER NOT NULL, payload TEXT NOT NULL,
        send_time INTEGER NOT NULL DEFAULT 0,
        has_recall INTEGER NOT NULL DEFAULT 0,
        nt_seq_verified INTEGER NOT NULL DEFAULT 0,
        sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '',
        msg_random TEXT NOT NULL DEFAULT '',
        chunk_id INTEGER,
        chunk_idx INTEGER,
        PRIMARY KEY(kind,conv,msg_seq,msg_id,accepted)
      );
      CREATE TABLE ${PROTOCOL_TABLE}(
        kind TEXT NOT NULL, conv TEXT NOT NULL,
        msg_seq INTEGER NOT NULL, msg_id TEXT NOT NULL,
        nt_seq_verified INTEGER NOT NULL, payload TEXT NOT NULL,
        send_time INTEGER NOT NULL DEFAULT 0,
        local_sent INTEGER NOT NULL DEFAULT 0,
        has_recall INTEGER NOT NULL DEFAULT 0,
        sender_uid TEXT NOT NULL DEFAULT '',
        sender_uin TEXT NOT NULL DEFAULT '',
        msg_random TEXT NOT NULL DEFAULT '',
        client_seq TEXT,
        chunk_id INTEGER,
        chunk_idx INTEGER,
        PRIMARY KEY(kind,conv,msg_seq,msg_id)
      );
      CREATE TABLE ${OBSERVATION_TABLE}(
        kind TEXT NOT NULL, conv TEXT NOT NULL,
        msg_seq INTEGER NOT NULL, raw_hash TEXT NOT NULL,
        reason TEXT NOT NULL, protocol_raw TEXT NOT NULL,
        raw_zstd BLOB,
        PRIMARY KEY(kind,conv,msg_seq,raw_hash)
      );
      CREATE TABLE ${SENT_FILE_TABLE}(
        kind TEXT NOT NULL, conv TEXT NOT NULL,
        file_token TEXT NOT NULL, sender_uid TEXT NOT NULL, sent_at INTEGER NOT NULL,
        PRIMARY KEY(kind,conv,file_token)
      );
      CREATE TABLE ${CHUNK_TABLE}(
        id INTEGER PRIMARY KEY,
        source INTEGER NOT NULL,
        kind TEXT NOT NULL,
        conv TEXT NOT NULL,
        min_seq INTEGER NOT NULL,
        max_seq INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        zstd_blob BLOB NOT NULL
      );
      CREATE TABLE ${SCHEMA_META_TABLE}(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) WITHOUT ROWID;
    `);

    tmpDb.exec('BEGIN IMMEDIATE');
    try {
      // 1) gap_msg
      if (hasTable(legacyDb, TABLE)) {
        const cols = columnsOf(legacyDb, TABLE);
        const hasVer = cols.has('nt_seq_verified');
        const insGap = tmpDb.prepare(
          `INSERT INTO ${TABLE}(kind,conv,msg_seq,msg_id,sender_uid,sender_uin,send_time,elements,decoration,fetched_at,nt_seq_verified)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        );
        const stmt = legacyDb.prepare(
          `SELECT kind,conv,msg_seq,msg_id,sender_uid,sender_uin,send_time,elements,decoration,fetched_at,${hasVer ? 'nt_seq_verified' : '0 AS nt_seq_verified'} FROM ${TABLE}`,
        );
        stmt.setReadBigInts(true);
        for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
          insGap.run(
            String(row.kind),
            String(row.conv),
            row.msg_seq as bigint,
            String(row.msg_id),
            String(row.sender_uid),
            String(row.sender_uin),
            row.send_time as bigint,
            String(row.elements),
            row.decoration == null ? null : String(row.decoration),
            row.fetched_at as bigint,
            Number(row.nt_seq_verified ?? 0),
          );
          expectedGap++;
        }
      }

      // 2) protocol_sent_file
      if (hasTable(legacyDb, SENT_FILE_TABLE)) {
        const insSent = tmpDb.prepare(
          `INSERT INTO ${SENT_FILE_TABLE}(kind,conv,file_token,sender_uid,sent_at) VALUES (?,?,?,?,?)`,
        );
        for (const row of legacyDb
          .prepare(`SELECT kind,conv,file_token,sender_uid,sent_at FROM ${SENT_FILE_TABLE}`)
          .iterate() as Iterable<Record<string, unknown>>) {
          insSent.run(
            String(row.kind),
            String(row.conv),
            String(row.file_token),
            String(row.sender_uid),
            Number(row.sent_at),
          );
          expectedSentFile++;
        }
      }

      // 3) protocol_gap_observation
      if (hasTable(legacyDb, OBSERVATION_TABLE)) {
        const cols = columnsOf(legacyDb, OBSERVATION_TABLE);
        const hasZstd = cols.has('raw_zstd');
        const insObs = tmpDb.prepare(
          `INSERT INTO ${OBSERVATION_TABLE}(kind,conv,msg_seq,raw_hash,reason,protocol_raw,raw_zstd) VALUES (?,?,?,?,?,?,?)`,
        );
        const stmt = legacyDb.prepare(
          `SELECT kind,conv,msg_seq,raw_hash,reason,protocol_raw,${hasZstd ? 'raw_zstd' : 'NULL AS raw_zstd'} FROM ${OBSERVATION_TABLE}`,
        );
        stmt.setReadBigInts(true);
        for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
          const rawText = String(row.protocol_raw ?? '');
          const existingBlob =
            row.raw_zstd instanceof Uint8Array ? Buffer.from(row.raw_zstd) : null;
          let finalRaw = rawText;
          let finalBlob = existingBlob;
          if (!finalBlob && rawText.length > 0) {
            try {
              finalBlob = zlib.zstdCompressSync(Buffer.from(rawText, 'utf8'));
              finalRaw = '';
            } catch {
              finalBlob = null;
            }
          }
          insObs.run(
            String(row.kind),
            String(row.conv),
            row.msg_seq as bigint,
            String(row.raw_hash),
            String(row.reason),
            finalRaw,
            finalBlob,
          );
          expectedObs++;
        }
      }

      // 4) msg_body_chunks（若旧库已含过渡分块则原样保留）
      let nextChunkId = 1;
      if (hasTable(legacyDb, CHUNK_TABLE)) {
        const insChunk = tmpDb.prepare(
          `INSERT INTO ${CHUNK_TABLE}(id,source,kind,conv,min_seq,max_seq,row_count,zstd_blob) VALUES (?,?,?,?,?,?,?,?)`,
        );
        const stmt = legacyDb.prepare(
          `SELECT id,source,kind,conv,min_seq,max_seq,row_count,zstd_blob FROM ${CHUNK_TABLE}`,
        );
        stmt.setReadBigInts(true);
        for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
          const cid = Number(row.id);
          if (cid >= nextChunkId) nextChunkId = cid + 1;
          insChunk.run(
            cid,
            Number(row.source),
            String(row.kind),
            String(row.conv),
            row.min_seq as bigint,
            row.max_seq as bigint,
            Number(row.row_count),
            Buffer.from(row.zstd_blob as Uint8Array),
          );
        }
      }

      // 5) protocol_gap_msg（提取独立列）
      if (hasTable(legacyDb, PROTOCOL_TABLE)) {
        const cols = columnsOf(legacyDb, PROTOCOL_TABLE);
        const hasChunk = cols.has('chunk_id');
        const hasSendTime = cols.has('send_time');
        const insProto = tmpDb.prepare(
          `INSERT INTO ${PROTOCOL_TABLE}(
            kind,conv,msg_seq,msg_id,nt_seq_verified,payload,
            send_time,local_sent,has_recall,sender_uid,sender_uin,msg_random,client_seq,
            chunk_id,chunk_idx
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        );
        const stmt = legacyDb.prepare(
          `SELECT kind,conv,msg_seq,msg_id,nt_seq_verified,payload,
                  ${hasSendTime ? 'send_time,local_sent,has_recall,sender_uid,sender_uin,msg_random,client_seq' : "0 AS send_time,0 AS local_sent,0 AS has_recall,'' AS sender_uid,'' AS sender_uin,'' AS msg_random,NULL AS client_seq"},
                  ${hasChunk ? 'chunk_id,chunk_idx' : 'NULL AS chunk_id,NULL AS chunk_idx'}
           FROM ${PROTOCOL_TABLE}`,
        );
        stmt.setReadBigInts(true);
        for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
          const payload = String(row.payload ?? '');
          const chunkId = row.chunk_id == null ? null : Number(row.chunk_id);
          const chunkIdx = row.chunk_idx == null ? null : Number(row.chunk_idx);
          let meta = {
            sendTime: Number(row.send_time ?? 0),
            localSent: Number(row.local_sent ?? 0),
            hasRecall: Number(row.has_recall ?? 0),
            senderUid: String(row.sender_uid ?? ''),
            senderUin: String(row.sender_uin ?? ''),
            msgRandom: String(row.msg_random ?? ''),
            clientSeq: row.client_seq == null ? null : String(row.client_seq),
          };
          if (payload) {
            try {
              meta = extractProtocolMeta(parseJson<RoamPayloadShape>(payload));
            } catch {
              /* 保留回退列 */
            }
          }
          insProto.run(
            String(row.kind),
            String(row.conv),
            row.msg_seq as bigint,
            String(row.msg_id),
            Number(row.nt_seq_verified ?? 0),
            payload,
            meta.sendTime,
            meta.localSent,
            meta.hasRecall,
            meta.senderUid,
            meta.senderUin,
            meta.msgRandom,
            meta.clientSeq,
            chunkId,
            chunkIdx,
          );
          expectedProto++;
        }
      }

      // 6) native_gap_msg（提取独立列）
      if (hasTable(legacyDb, NATIVE_TABLE)) {
        const cols = columnsOf(legacyDb, NATIVE_TABLE);
        const hasChunk = cols.has('chunk_id');
        const hasSendTime = cols.has('send_time');
        const insNative = tmpDb.prepare(
          `INSERT INTO ${NATIVE_TABLE}(
            kind,conv,msg_seq,msg_id,accepted,payload,
            send_time,has_recall,nt_seq_verified,sender_uid,sender_uin,msg_random,
            chunk_id,chunk_idx
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        );
        const stmt = legacyDb.prepare(
          `SELECT kind,conv,msg_seq,msg_id,accepted,payload,
                  ${hasSendTime ? 'send_time,has_recall,nt_seq_verified,sender_uid,sender_uin,msg_random' : "0 AS send_time,0 AS has_recall,0 AS nt_seq_verified,'' AS sender_uid,'' AS sender_uin,'' AS msg_random"},
                  ${hasChunk ? 'chunk_id,chunk_idx' : 'NULL AS chunk_id,NULL AS chunk_idx'}
           FROM ${NATIVE_TABLE}`,
        );
        stmt.setReadBigInts(true);
        for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
          const payload = String(row.payload ?? '');
          const chunkId = row.chunk_id == null ? null : Number(row.chunk_id);
          const chunkIdx = row.chunk_idx == null ? null : Number(row.chunk_idx);
          let meta = {
            sendTime: Number(row.send_time ?? 0),
            hasRecall: Number(row.has_recall ?? 0),
            ntSeqVerified: Number(row.nt_seq_verified ?? 0),
            senderUid: String(row.sender_uid ?? ''),
            senderUin: String(row.sender_uin ?? ''),
            msgRandom: String(row.msg_random ?? ''),
          };
          if (payload) {
            try {
              meta = extractNativeMeta(parseJson<RoamPayloadShape>(payload));
            } catch {
              /* 保留回退列 */
            }
          }
          insNative.run(
            String(row.kind),
            String(row.conv),
            row.msg_seq as bigint,
            String(row.msg_id),
            Number(row.accepted ?? 0),
            payload,
            meta.sendTime,
            meta.hasRecall,
            meta.ntSeqVerified,
            meta.senderUid,
            meta.senderUin,
            meta.msgRandom,
            chunkId,
            chunkIdx,
          );
          expectedNative++;
        }
      }

      // 7) 打包已有 ≥ 64 行的会话正文为 zstd 分块
      const insChunk = tmpDb.prepare(
        `INSERT INTO ${CHUNK_TABLE}(id,source,kind,conv,min_seq,max_seq,row_count,zstd_blob) VALUES (?,?,?,?,?,?,?,?)`,
      );
      const packScopes: Array<{
        table: typeof PROTOCOL_TABLE | typeof NATIVE_TABLE;
        sourceCode: number;
        kind: string;
        conv: string;
      }> = [];
      for (const [table, sourceCode] of [
        [PROTOCOL_TABLE, SOURCE_PROTOCOL],
        [NATIVE_TABLE, SOURCE_NATIVE],
      ] as const) {
        const scopes = tmpDb
          .prepare(
            `SELECT kind, conv FROM ${table}
             WHERE chunk_id IS NULL AND payload <> ''
             GROUP BY kind, conv
             HAVING COUNT(*) >= ${CHUNK_SIZE}`,
          )
          .all() as Array<{ kind: string; conv: string }>;
        for (const s of scopes) {
          packScopes.push({ table, sourceCode, kind: String(s.kind), conv: String(s.conv) });
        }
      }
      const updProtoChunk = tmpDb.prepare(
        `UPDATE ${PROTOCOL_TABLE} SET chunk_id=?, chunk_idx=?, payload='' WHERE kind=? AND conv=? AND msg_seq=? AND msg_id=?`,
      );
      const updNativeChunk = tmpDb.prepare(
        `UPDATE ${NATIVE_TABLE} SET chunk_id=?, chunk_idx=?, payload='' WHERE kind=? AND conv=? AND msg_seq=? AND msg_id=? AND accepted=?`,
      );
      for (let scopeIdx = 0; scopeIdx < packScopes.length; scopeIdx++) {
        const scope = packScopes[scopeIdx]!;
        const selectStmt = tmpDb.prepare(
          scope.table === PROTOCOL_TABLE
            ? `SELECT msg_seq, msg_id, payload FROM ${PROTOCOL_TABLE}
               WHERE kind=? AND conv=? AND chunk_id IS NULL AND payload <> ''
               ORDER BY msg_seq ASC, msg_id ASC LIMIT ${CHUNK_SIZE}`
            : `SELECT msg_seq, msg_id, accepted, payload FROM ${NATIVE_TABLE}
               WHERE kind=? AND conv=? AND chunk_id IS NULL AND payload <> ''
               ORDER BY msg_seq ASC, msg_id ASC, accepted ASC LIMIT ${CHUNK_SIZE}`,
        );
        selectStmt.setReadBigInts(true);
        for (;;) {
          const batch = selectStmt.all(scope.kind, scope.conv) as Array<Record<string, unknown>>;
          if (batch.length < CHUNK_SIZE) break;
          const cid = nextChunkId++;
          const payloads = batch.map((r) => String(r.payload));
          let minSeq = batch[0]!.msg_seq as bigint;
          let maxSeq = minSeq;
          for (const r of batch) {
            const seq = r.msg_seq as bigint;
            if (seq < minSeq) minSeq = seq;
            if (seq > maxSeq) maxSeq = seq;
          }
          insChunk.run(
            cid,
            scope.sourceCode,
            scope.kind,
            scope.conv,
            minSeq,
            maxSeq,
            payloads.length,
            compressChunkPayloads(payloads),
          );
          for (let idx = 0; idx < batch.length; idx++) {
            const r = batch[idx]!;
            if (scope.table === PROTOCOL_TABLE) {
              updProtoChunk.run(
                cid,
                idx,
                scope.kind,
                scope.conv,
                r.msg_seq as bigint,
                String(r.msg_id),
              );
            } else {
              updNativeChunk.run(
                cid,
                idx,
                scope.kind,
                scope.conv,
                r.msg_seq as bigint,
                String(r.msg_id),
                Number(r.accepted),
              );
            }
          }
        }
        onStorageOptimization?.({
          type: 'progress',
          doneUnits: scopeIdx + 1,
          totalUnits: packScopes.length,
          stage: 'migrating',
        });
      }

      // 8) 创建 V2 索引与完成标记
      tmpDb.exec(`
        CREATE INDEX native_gap_seq ON ${NATIVE_TABLE}(kind,conv,accepted,msg_seq);
        CREATE INDEX protocol_sent_preview ON ${PROTOCOL_TABLE}(kind,conv,msg_seq) WHERE ${CONFIRMED_SENT_V2};
        CREATE INDEX protocol_gap_id ON ${PROTOCOL_TABLE}(msg_id);
        CREATE INDEX native_gap_accepted_id ON ${NATIVE_TABLE}(msg_id) WHERE accepted=1;
        CREATE INDEX msg_body_chunks_scope ON ${CHUNK_TABLE}(source,kind,conv,min_seq);
      `);
      tmpDb
        .prepare(`INSERT OR REPLACE INTO ${SCHEMA_META_TABLE}(key, value) VALUES (?, '1')`)
        .run(BACKFILL_DONE_KEY);
      tmpDb.exec('COMMIT');
    } catch (error) {
      try {
        tmpDb.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    }

    const cp = tmpDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { busy?: number }
      | undefined;
    if (Number(cp?.busy ?? 0) !== 0) {
      throw new Error('漫游缓存 V2 临时库检查点受阻');
    }
    const quick = tmpDb.prepare('PRAGMA quick_check(1)').get() as
      | Record<string, unknown>
      | undefined;
    if (String(Object.values(quick ?? {})[0] ?? '').toLowerCase() !== 'ok') {
      throw new Error('漫游缓存 V2 迁移产物完整性校验失败');
    }
    tmpDb.close();
    tmpDb = undefined;
    legacyDb.close();
    legacyDb = undefined;

    onStorageOptimization?.({
      type: 'progress',
      stage: 'swapping',
      stageLabel: '正在校验并安全替换旧库…',
    });

    const parentDir = dirname(dbPath);
    fsyncFileSync(tmpPath);
    renameSync(tmpPath, dbPath);
    try {
      unlinkSync(`${tmpPath}-wal`);
    } catch {
      /* ignore */
    }
    try {
      unlinkSync(`${tmpPath}-shm`);
    } catch {
      /* ignore */
    }
    fsyncDirSync(parentDir);

    let verified: DatabaseSync | undefined;
    try {
      verified = new DatabaseSync(dbPath, { readOnly: true });
      verified.exec('PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;');
      const recheck = verified.prepare('PRAGMA quick_check(1)').get() as
        | Record<string, unknown>
        | undefined;
      if (String(Object.values(recheck ?? {})[0] ?? '').toLowerCase() !== 'ok') {
        throw new Error('漫游缓存 V2 切换后完整性校验失败');
      }
      const countOf = (t: string) =>
        Number((verified!.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
      if (
        countOf(TABLE) !== expectedGap ||
        countOf(NATIVE_TABLE) !== expectedNative ||
        countOf(PROTOCOL_TABLE) !== expectedProto ||
        countOf(OBSERVATION_TABLE) !== expectedObs ||
        countOf(SENT_FILE_TABLE) !== expectedSentFile
      ) {
        throw new Error('漫游缓存 V2 迁移记录数核对不一致');
      }
    } catch (verifyError) {
      try {
        verified?.close();
      } catch {
        /* ignore */
      }
      removeSqliteFiles(dbPath);
      try {
        fsyncDirSync(parentDir);
      } catch {
        /* ignore */
      }
      throw verifyError;
    } finally {
      try {
        verified?.close();
      } catch {
        /* ignore */
      }
    }

    removeSqliteFiles(legacyPath);
    try {
      fsyncDirSync(parentDir);
    } catch {
      /* ignore */
    }

    const afterBytes = sqliteSetBytes(dbPath);
    onStorageOptimization?.({
      type: 'complete',
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    });
    return { beforeBytes, afterBytes };
  } catch (error) {
    try {
      tmpDb?.close();
    } catch {
      /* ignore */
    }
    try {
      legacyDb?.close();
    } catch {
      /* ignore */
    }
    removeSqliteFiles(tmpPath);
    const reason = storageErrorMessage(error);
    if (isStorageDeferrableError(error)) {
      onStorageOptimization?.({ type: 'deferred', reason, beforeBytes });
    } else {
      onStorageOptimization?.({ type: 'failed', reason });
    }
    throw error;
  }
}
