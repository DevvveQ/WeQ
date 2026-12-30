import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getAuxSqliteWorkerClient } from '../aux_sqlite/client';
import {
  fsyncDirSync,
  fsyncFileSync,
  isStorageDeferrableError,
  removeSqliteFiles,
  sqliteSetBytes,
  storageErrorMessage,
  type StorageOptimizationListener,
} from '../storage_optimization';
import {
  createSenderNameBlockTables,
  encodePointBlob,
  parseLegacyPointText,
} from './sender_name_blocks';

const EMPTY_FENCE = Buffer.alloc(0);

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

function parseMessageKey(message: string): { msgGroup: bigint; msgId: bigint } {
  const sep = message.indexOf(':');
  if (sep < 0) return { msgGroup: 0n, msgId: toBigInt(message) };
  return {
    msgGroup: toBigInt(message.slice(0, sep)),
    msgId: toBigInt(message.slice(sep + 1)),
  };
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function internDict(
  db: DatabaseSync,
  cache: Map<string, number>,
  table: string,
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

/** 根据 `.v2.sqlite` 路径推导旧版 `<hash>.sqlite` 路径；非 `.v2.sqlite` 返回 undefined。 */
export function legacySenderNameIndexPath(v2Path: string): string | undefined {
  return v2Path.endsWith('.v2.sqlite') ? `${v2Path.slice(0, -10)}.sqlite` : undefined;
}

/**
 * 将旧版 `cache/group-sender-names/<hash>.sqlite` 只读无损迁移到 `<hash>.v2.sqlite`：
 * - 若 `.v2.sqlite` 已存在，直接返回、绝不覆盖；
 * - 若仅旧文件存在，只读读取旧库并写入 `.v2.sqlite.tmp` → `checkpoint` + `quick_check(1)` + `fsyncFile`
 *   → 原子 rename 到 `.v2.sqlite` + `fsyncDir` → 重开核对记录数 → 自动删除旧 `.sqlite`（及 `-wal`/`-shm`）。
 */
export function migrateLegacySenderNameFileToV2(
  v2Path: string,
  onStorageOptimization?: StorageOptimizationListener,
): boolean {
  const legacyPath = legacySenderNameIndexPath(v2Path);
  if (!legacyPath) return false;
  const tmpPath = `${v2Path}.tmp`;
  if (existsSync(tmpPath) || existsSync(`${tmpPath}-wal`) || existsSync(`${tmpPath}-shm`)) {
    removeSqliteFiles(tmpPath);
  }
  if (existsSync(v2Path)) return false;
  if (!existsSync(legacyPath) || sqliteSetBytes(legacyPath) === 0) return false;

  mkdirSync(dirname(v2Path), { recursive: true, mode: 0o700 });
  const beforeBytes = sqliteSetBytes(legacyPath);
  onStorageOptimization?.({
    type: 'start',
    beforeBytes,
    stage: 'migrating',
    stageLabel: '正在压缩群称呼索引…',
  });

  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite',
  ) as typeof import('node:sqlite');
  let legacyDb: DatabaseSync | undefined;
  let tmpDb: DatabaseSync | undefined;

  let expectedNames = 0;
  let expectedTargets = 0;
  let expectedBlocks = 0;
  let expectedObs = 0;
  let expectedRuns = 0;
  let expectedHistNames = 0;

  try {
    const openLegacyRo = () => {
      const handle = new DatabaseSync(legacyPath, { readOnly: true });
      try {
        handle.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON;');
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
        rw.exec('PRAGMA busy_timeout=5000;');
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
      PRAGMA busy_timeout=5000;
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA journal_size_limit=4194304;
      PRAGMA foreign_keys=ON;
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
      CREATE TABLE IF NOT EXISTS sender_history_targets (
        target TEXT PRIMARY KEY, uid TEXT NOT NULL, grp TEXT NOT NULL,
        identity TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL, cursor TEXT,
        generation INTEGER NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL, accessed INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    createSenderNameBlockTables(tmpDb);

    const groupCache = new Map<string, number>();
    const uidCache = new Map<string, number>();
    const targetCache = new Map<string, number>();
    const scopeCache = new Map<string, number>();
    const nameCache = new Map<string, number>();

    tmpDb.exec('BEGIN IMMEDIATE');
    try {
      // 1) state
      if (tableExists(legacyDb, 'state')) {
        const putState = tmpDb.prepare('INSERT OR REPLACE INTO state(id, checkpoint) VALUES(?, ?)');
        for (const row of legacyDb.prepare('SELECT id, checkpoint FROM state').all() as Array<{
          id: number;
          checkpoint: string | null;
        }>) {
          let cp = row.checkpoint;
          if (cp) {
            try {
              const parsed = JSON.parse(cp) as {
                completedAt?: number;
                rebuilding?: boolean;
                next?: string | null;
              };
              if ((parsed.completedAt ?? 0) > 0 && parsed.rebuilding) {
                cp = JSON.stringify({ ...parsed, rebuilding: false, next: null });
              }
            } catch {
              /* ignore */
            }
          }
          putState.run(Number(row.id), cp);
        }
      }

      // 2) names / names_v2
      const upsertName = tmpDb.prepare(`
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

      if (tableExists(legacyDb, 'names_v2') && tableExists(legacyDb, 'name_dict_uid')) {
        const stmt = legacyDb.prepare(`
          SELECT u.val AS uid, g.val AS grp, n.kind, n.name, n.uin,
                 n.first_time, n.first_msg_id, n.first_seq,
                 n.last_time, n.last_msg_id, n.last_seq, n.generation
          FROM names_v2 n
          JOIN name_dict_uid u ON u.id = n.uid_id
          JOIN name_dict_group g ON g.id = n.group_id
        `);
        stmt.setReadBigInts(true);
        for (const row of stmt.iterate() as Iterable<{
          uid: string;
          grp: string;
          kind: bigint;
          name: string;
          uin: bigint;
          first_time: bigint;
          first_msg_id: bigint;
          first_seq: bigint;
          last_time: bigint;
          last_msg_id: bigint;
          last_seq: bigint;
          generation: bigint;
        }>) {
          upsertName.run(
            internDict(tmpDb, uidCache, 'name_dict_uid', String(row.uid)),
            internDict(tmpDb, groupCache, 'name_dict_group', String(row.grp)),
            Number(row.kind),
            String(row.name),
            row.uin,
            row.first_time,
            row.first_msg_id,
            row.first_seq,
            row.last_time,
            row.last_msg_id,
            row.last_seq,
            Number(row.generation),
          );
        }
      }
      if (tableExists(legacyDb, 'names')) {
        for (const row of legacyDb
          .prepare('SELECT groupCode, uid, uin, name, kind, first, last, generation FROM names')
          .iterate() as Iterable<{
          groupCode: string | null;
          uid: string;
          uin: string | null;
          name: string;
          kind: string;
          first: string;
          last: string;
          generation: number;
        }>) {
          const first = parseEvidenceTriple(String(row.first ?? '0:0:0'));
          const last = parseEvidenceTriple(String(row.last ?? '0:0:0'));
          upsertName.run(
            internDict(tmpDb, uidCache, 'name_dict_uid', String(row.uid)),
            internDict(
              tmpDb,
              groupCache,
              'name_dict_group',
              row.groupCode == null ? '' : String(row.groupCode),
            ),
            row.kind === 'display' ? 1 : 0,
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
      }

      // 3) sender_history_targets
      if (tableExists(legacyDb, 'sender_history_targets')) {
        const putTarget = tmpDb.prepare(`
          INSERT OR REPLACE INTO sender_history_targets
          (target,uid,grp,identity,revision,phase,cursor,generation,version,updated,accessed)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)
        `);
        for (const row of legacyDb
          .prepare(
            'SELECT target,uid,grp,identity,revision,phase,cursor,generation,version,updated,accessed FROM sender_history_targets',
          )
          .all() as Array<{
          target: string;
          uid: string;
          grp: string;
          identity: string;
          revision: string;
          phase: string;
          cursor: string | null;
          generation: number;
          version: number;
          updated: number;
          accessed: number;
        }>) {
          putTarget.run(
            row.target,
            row.uid,
            row.grp,
            row.identity,
            row.revision,
            row.phase,
            row.cursor,
            Number(row.generation),
            Number(row.version),
            Number(row.updated),
            Number(row.accessed),
          );
        }
      }

      // 4) sender_history_* blocks / observations / runs / names
      if (tableExists(legacyDb, 'sender_history_blocks')) {
        const cols = legacyDb.prepare('PRAGMA table_info(sender_history_blocks)').all() as Array<{
          name: string;
        }>;
        const isLegacyBlocks = cols.some((col) => col.name === 'target');
        const insBlock = tmpDb.prepare(
          'INSERT OR REPLACE INTO sender_history_blocks(id, target_id, scope_id, fence, count) VALUES(?,?,?,?,?)',
        );
        const insObs = tmpDb.prepare(`
          INSERT OR REPLACE INTO sender_history_observations_v2(
            target_id, msg_group, msg_id, scope_id, name_id, send_time, msg_seq, uin, block, generation
          ) VALUES(?,?,?,?,?,?,?,?,?,?)
        `);
        const insRun = tmpDb.prepare(
          'INSERT OR REPLACE INTO sender_history_runs(block, target_id, scope_id, name_id, first, last, uin) VALUES(?,?,?,?,?,?,?)',
        );
        const insHistName = tmpDb.prepare(
          'INSERT OR REPLACE INTO sender_history_names(target_id, scope_id, name_id, first, last, uin) VALUES(?,?,?,?,?,?)',
        );

        if (isLegacyBlocks) {
          for (const b of legacyDb
            .prepare('SELECT id, target, scope, fence, count FROM sender_history_blocks')
            .iterate() as Iterable<{
            id: number;
            target: string;
            scope: string;
            fence: string;
            count: number;
          }>) {
            const fenceBlob = b.fence
              ? encodePointBlob(parseLegacyPointText(String(b.fence)))
              : EMPTY_FENCE;
            insBlock.run(
              Number(b.id),
              internDict(tmpDb, targetCache, 'sh_dict_target', String(b.target)),
              internDict(tmpDb, scopeCache, 'sh_dict_scope', String(b.scope)),
              fenceBlob,
              Number(b.count),
            );
          }
          if (tableExists(legacyDb, 'sender_history_observations')) {
            for (const o of legacyDb
              .prepare(
                'SELECT target, message, scope, name, point, uin, block, generation FROM sender_history_observations',
              )
              .iterate() as Iterable<{
              target: string;
              message: string;
              scope: string;
              name: string;
              point: string;
              uin: string;
              block: number;
              generation: number;
            }>) {
              const msg = parseMessageKey(String(o.message));
              const pt = parseLegacyPointText(String(o.point));
              insObs.run(
                internDict(tmpDb, targetCache, 'sh_dict_target', String(o.target)),
                msg.msgGroup,
                msg.msgId,
                internDict(tmpDb, scopeCache, 'sh_dict_scope', String(o.scope)),
                internDict(tmpDb, nameCache, 'sh_dict_name', String(o.name)),
                pt.sendTime,
                pt.msgSeq,
                toBigInt(o.uin),
                Number(o.block),
                Number(o.generation),
              );
            }
          }
          if (tableExists(legacyDb, 'sender_history_runs')) {
            for (const r of legacyDb
              .prepare(
                'SELECT block, target, scope, name, first, last, uin FROM sender_history_runs',
              )
              .iterate() as Iterable<{
              block: number;
              target: string;
              scope: string;
              name: string;
              first: string;
              last: string;
              uin: string;
            }>) {
              insRun.run(
                Number(r.block),
                internDict(tmpDb, targetCache, 'sh_dict_target', String(r.target)),
                internDict(tmpDb, scopeCache, 'sh_dict_scope', String(r.scope)),
                internDict(tmpDb, nameCache, 'sh_dict_name', String(r.name)),
                encodePointBlob(parseLegacyPointText(String(r.first))),
                encodePointBlob(parseLegacyPointText(String(r.last))),
                toBigInt(r.uin),
              );
            }
          }
          if (tableExists(legacyDb, 'sender_history_names')) {
            for (const n of legacyDb
              .prepare('SELECT target, scope, name, first, last, uin FROM sender_history_names')
              .iterate() as Iterable<{
              target: string;
              scope: string;
              name: string;
              first: string;
              last: string;
              uin: string;
            }>) {
              insHistName.run(
                internDict(tmpDb, targetCache, 'sh_dict_target', String(n.target)),
                internDict(tmpDb, scopeCache, 'sh_dict_scope', String(n.scope)),
                internDict(tmpDb, nameCache, 'sh_dict_name', String(n.name)),
                encodePointBlob(parseLegacyPointText(String(n.first))),
                encodePointBlob(parseLegacyPointText(String(n.last))),
                toBigInt(n.uin),
              );
            }
          }
        } else if (tableExists(legacyDb, 'sh_dict_target')) {
          // 兼容中间过渡版本已在旧路径写出的 V2 布局
          for (const b of legacyDb
            .prepare(`
              SELECT b.id, t.val AS target, s.val AS scope, b.fence, b.count
              FROM sender_history_blocks b
              JOIN sh_dict_target t ON t.id = b.target_id
              JOIN sh_dict_scope s ON s.id = b.scope_id
            `)
            .iterate() as Iterable<{
            id: number;
            target: string;
            scope: string;
            fence: Uint8Array;
            count: number;
          }>) {
            insBlock.run(
              Number(b.id),
              internDict(tmpDb, targetCache, 'sh_dict_target', String(b.target)),
              internDict(tmpDb, scopeCache, 'sh_dict_scope', String(b.scope)),
              Buffer.from(b.fence),
              Number(b.count),
            );
          }
          if (tableExists(legacyDb, 'sender_history_observations_v2')) {
            const obsStmt = legacyDb.prepare(`
              SELECT t.val AS target, o.msg_group, o.msg_id, s.val AS scope, n.val AS name,
                     o.send_time, o.msg_seq, o.uin, o.block, o.generation
              FROM sender_history_observations_v2 o
              JOIN sh_dict_target t ON t.id = o.target_id
              JOIN sh_dict_scope s ON s.id = o.scope_id
              JOIN sh_dict_name n ON n.id = o.name_id
            `);
            obsStmt.setReadBigInts(true);
            for (const o of obsStmt.iterate() as Iterable<{
              target: string;
              msg_group: bigint;
              msg_id: bigint;
              scope: string;
              name: string;
              send_time: bigint;
              msg_seq: bigint;
              uin: bigint;
              block: bigint;
              generation: bigint;
            }>) {
              insObs.run(
                internDict(tmpDb, targetCache, 'sh_dict_target', String(o.target)),
                o.msg_group,
                o.msg_id,
                internDict(tmpDb, scopeCache, 'sh_dict_scope', String(o.scope)),
                internDict(tmpDb, nameCache, 'sh_dict_name', String(o.name)),
                o.send_time,
                o.msg_seq,
                o.uin,
                Number(o.block),
                Number(o.generation),
              );
            }
          }
          if (tableExists(legacyDb, 'sender_history_runs')) {
            const runStmt = legacyDb.prepare(`
              SELECT r.block, t.val AS target, s.val AS scope, n.val AS name, r.first, r.last, r.uin
              FROM sender_history_runs r
              JOIN sh_dict_target t ON t.id = r.target_id
              JOIN sh_dict_scope s ON s.id = r.scope_id
              JOIN sh_dict_name n ON n.id = r.name_id
            `);
            runStmt.setReadBigInts(true);
            for (const r of runStmt.iterate() as Iterable<{
              block: bigint;
              target: string;
              scope: string;
              name: string;
              first: Uint8Array;
              last: Uint8Array;
              uin: bigint;
            }>) {
              insRun.run(
                Number(r.block),
                internDict(tmpDb, targetCache, 'sh_dict_target', String(r.target)),
                internDict(tmpDb, scopeCache, 'sh_dict_scope', String(r.scope)),
                internDict(tmpDb, nameCache, 'sh_dict_name', String(r.name)),
                Buffer.from(r.first),
                Buffer.from(r.last),
                r.uin,
              );
            }
          }
          if (tableExists(legacyDb, 'sender_history_names')) {
            const nameStmt = legacyDb.prepare(`
              SELECT t.val AS target, s.val AS scope, n.val AS name, h.first, h.last, h.uin
              FROM sender_history_names h
              JOIN sh_dict_target t ON t.id = h.target_id
              JOIN sh_dict_scope s ON s.id = h.scope_id
              JOIN sh_dict_name n ON n.id = h.name_id
            `);
            nameStmt.setReadBigInts(true);
            for (const n of nameStmt.iterate() as Iterable<{
              target: string;
              scope: string;
              name: string;
              first: Uint8Array;
              last: Uint8Array;
              uin: bigint;
            }>) {
              insHistName.run(
                internDict(tmpDb, targetCache, 'sh_dict_target', String(n.target)),
                internDict(tmpDb, scopeCache, 'sh_dict_scope', String(n.scope)),
                internDict(tmpDb, nameCache, 'sh_dict_name', String(n.name)),
                Buffer.from(n.first),
                Buffer.from(n.last),
                n.uin,
              );
            }
          }
        }
      }

      tmpDb.exec('COMMIT');
    } catch (error) {
      try {
        tmpDb.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    }

    expectedNames = Number(
      (tmpDb.prepare('SELECT COUNT(*) AS n FROM names_v2').get() as { n: number }).n,
    );
    expectedTargets = Number(
      (tmpDb.prepare('SELECT COUNT(*) AS n FROM sender_history_targets').get() as { n: number }).n,
    );
    expectedBlocks = Number(
      (tmpDb.prepare('SELECT COUNT(*) AS n FROM sender_history_blocks').get() as { n: number }).n,
    );
    expectedObs = Number(
      (
        tmpDb.prepare('SELECT COUNT(*) AS n FROM sender_history_observations_v2').get() as {
          n: number;
        }
      ).n,
    );
    expectedRuns = Number(
      (tmpDb.prepare('SELECT COUNT(*) AS n FROM sender_history_runs').get() as { n: number }).n,
    );
    expectedHistNames = Number(
      (tmpDb.prepare('SELECT COUNT(*) AS n FROM sender_history_names').get() as { n: number }).n,
    );

    const cp = tmpDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { busy?: number }
      | undefined;
    if (Number(cp?.busy ?? 0) !== 0) {
      throw new Error('群称呼索引 V2 临时库检查点受阻');
    }
    const quick = tmpDb.prepare('PRAGMA quick_check(1)').get() as
      | Record<string, unknown>
      | undefined;
    if (String(Object.values(quick ?? {})[0] ?? '').toLowerCase() !== 'ok') {
      throw new Error('群称呼索引 V2 迁移产物完整性校验失败');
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

    const parentDir = dirname(v2Path);
    fsyncFileSync(tmpPath);
    renameSync(tmpPath, v2Path);
    for (const sidecar of [`${tmpPath}-wal`, `${tmpPath}-shm`]) {
      try {
        rmSync(sidecar, { force: true });
      } catch {
        /* ignore */
      }
    }
    fsyncDirSync(parentDir);

    let verified: DatabaseSync | undefined;
    try {
      verified = new DatabaseSync(v2Path, { readOnly: true });
      verified.exec('PRAGMA busy_timeout=1000; PRAGMA query_only=ON;');
      const recheck = verified.prepare('PRAGMA quick_check(1)').get() as
        | Record<string, unknown>
        | undefined;
      if (String(Object.values(recheck ?? {})[0] ?? '').toLowerCase() !== 'ok') {
        throw new Error('群称呼索引 V2 切换后完整性校验失败');
      }
      const counts = [
        [
          Number((verified.prepare('SELECT COUNT(*) AS n FROM names_v2').get() as { n: number }).n),
          expectedNames,
        ],
        [
          Number(
            (
              verified.prepare('SELECT COUNT(*) AS n FROM sender_history_targets').get() as {
                n: number;
              }
            ).n,
          ),
          expectedTargets,
        ],
        [
          Number(
            (
              verified.prepare('SELECT COUNT(*) AS n FROM sender_history_blocks').get() as {
                n: number;
              }
            ).n,
          ),
          expectedBlocks,
        ],
        [
          Number(
            (
              verified
                .prepare('SELECT COUNT(*) AS n FROM sender_history_observations_v2')
                .get() as { n: number }
            ).n,
          ),
          expectedObs,
        ],
        [
          Number(
            (
              verified.prepare('SELECT COUNT(*) AS n FROM sender_history_runs').get() as {
                n: number;
              }
            ).n,
          ),
          expectedRuns,
        ],
        [
          Number(
            (
              verified.prepare('SELECT COUNT(*) AS n FROM sender_history_names').get() as {
                n: number;
              }
            ).n,
          ),
          expectedHistNames,
        ],
      ];
      if (counts.some(([actual, expected]) => actual !== expected)) {
        throw new Error('群称呼索引 V2 迁移记录数核对不一致');
      }
    } catch (verifyError) {
      try {
        verified?.close();
      } catch {
        /* ignore */
      }
      removeSqliteFiles(v2Path);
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

    // 校验通过后自动删除旧 V1 文件，立即释放空间并避免降级旧版读取到 V2 结构。
    removeSqliteFiles(legacyPath);
    try {
      fsyncDirSync(parentDir);
    } catch {
      /* ignore */
    }

    const afterBytes = sqliteSetBytes(v2Path);
    onStorageOptimization?.({
      type: 'complete',
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    });
    return true;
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

/** 在共享辅助 SQLite Worker 线程中异步执行旧版群称呼索引 V1→V2 迁移。 */
export function migrateLegacySenderNameFileToV2Async(
  v2Path: string,
  onStorageOptimization?: StorageOptimizationListener,
): Promise<boolean> {
  return getAuxSqliteWorkerClient().call<boolean>(
    'senderName:migrateV2',
    { v2Path },
    { onEvent: onStorageOptimization },
  );
}
