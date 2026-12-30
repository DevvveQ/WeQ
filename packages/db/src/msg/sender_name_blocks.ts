import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { SqlRow } from '@weq/native';
import {
  isStorageDeferrableError,
  sqliteSetBytes,
  storageErrorMessage,
  withSyncFull,
  type StorageOptimizationListener,
} from '../storage_optimization';
import { readSenderNames } from './group_sender_history';
import type { ProfileNameFilter } from './profile_sender_name_periods';

const UNIFORM_LIMIT = 2048;
const MIXED_LIMIT = 512;
const RUN_LIMIT = 32;
const SIGNED_OFFSET = 1n << 63n;
const EMPTY_FENCE = Buffer.alloc(0);

export type NameObservation = {
  message: string;
  scope: string;
  name: string;
  point: string;
  uin: string;
};

type PointParts = {
  sendTime: bigint;
  msgId: bigint;
  msgGroup: bigint;
  msgSeq: bigint;
};

type DecodedObservation = {
  msgGroup: bigint;
  msgId: bigint;
  scopeId: number;
  nameId: number;
  sendTime: bigint;
  msgSeq: bigint;
  uin: bigint;
  pointBlob: Buffer;
};

type Run = { nameId: number; first: Buffer; last: Buffer; uin: bigint; start: number };
type Block = { id: number; scopeId: number; fence: Buffer; count: number };

function toBigInt(raw: unknown): bigint {
  if (typeof raw === 'bigint') return raw;
  const s = String(raw ?? '').trim();
  if (!s) return 0n;
  try {
    return BigInt(s);
  } catch {
    return 0n;
  }
}

/** 将大端 32 字节有序点编码为固定字节序列，保留 SQLite BLOB 字典序与数值顺序一致。 */
export function encodePointBlob(parts: PointParts): Buffer {
  const buf = Buffer.allocUnsafe(32);
  buf.writeBigUInt64BE(BigInt.asUintN(64, parts.sendTime + SIGNED_OFFSET), 0);
  buf.writeBigUInt64BE(BigInt.asUintN(64, parts.msgId + SIGNED_OFFSET), 8);
  buf.writeBigUInt64BE(BigInt.asUintN(64, parts.msgGroup), 16);
  buf.writeBigUInt64BE(BigInt.asUintN(64, parts.msgSeq), 24);
  return buf;
}

export function decodePointBlob(blob: Uint8Array): PointParts {
  const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  return {
    sendTime: buf.readBigUInt64BE(0) - SIGNED_OFFSET,
    msgId: buf.readBigUInt64BE(8) - SIGNED_OFFSET,
    msgGroup: buf.readBigUInt64BE(16),
    msgSeq: buf.readBigUInt64BE(24),
  };
}

export function pointBlobToEvidence(blob: Uint8Array): string {
  const { sendTime, msgId, msgGroup, msgSeq } = decodePointBlob(blob);
  return `${sendTime}:${msgId}:${msgSeq}:${msgGroup}`;
}

export function parseLegacyPointText(point: string): PointParts {
  const [time, idOffset, group, seq] = point.split(':');
  return {
    sendTime: toBigInt(time),
    msgId: toBigInt(idOffset) - SIGNED_OFFSET,
    msgGroup: toBigInt(group),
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

function compareBuffers(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

class BlockDict {
  private readonly strToId = new Map<string, number>();
  private readonly idToStr = new Map<number, string>();
  private readonly getIdStmt: StatementSync;
  private readonly putStmt: StatementSync;

  constructor(db: DatabaseSync, table: string) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table}(id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL)`,
    );
    this.getIdStmt = db.prepare(`SELECT id FROM ${table} WHERE val=?`);
    this.putStmt = db.prepare(`INSERT INTO ${table}(val) VALUES(?)`);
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

  clear(): void {
    this.strToId.clear();
    this.idToStr.clear();
  }
}

export function createSenderNameBlockTables(
  db: DatabaseSync,
  options?: { dbPath?: string; onStorageOptimization?: StorageOptimizationListener },
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sh_dict_target (id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS sh_dict_scope (id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS sh_dict_name (id INTEGER PRIMARY KEY, val TEXT UNIQUE NOT NULL);
  `);

  const blocksInfo = db.prepare('PRAGMA table_info(sender_history_blocks)').all() as Array<{
    name: string;
  }>;
  const hasLegacyLayout = blocksInfo.some((col) => col.name === 'target');
  if (hasLegacyLayout) {
    migrateLegacyBlockTables(db, options);
    return;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS sender_history_blocks (
      id INTEGER PRIMARY KEY,
      target_id INTEGER NOT NULL,
      scope_id INTEGER NOT NULL,
      fence BLOB NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      UNIQUE(target_id, scope_id, fence)
    );
    CREATE TABLE IF NOT EXISTS sender_history_observations_v2 (
      target_id INTEGER NOT NULL,
      msg_group INTEGER NOT NULL,
      msg_id INTEGER NOT NULL,
      scope_id INTEGER NOT NULL,
      name_id INTEGER NOT NULL,
      send_time INTEGER NOT NULL,
      msg_seq INTEGER NOT NULL,
      uin INTEGER NOT NULL,
      block INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      PRIMARY KEY(target_id, msg_group, msg_id, scope_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sh_obs_v2_block
      ON sender_history_observations_v2(block, send_time, msg_id, msg_group, msg_seq);
    CREATE INDEX IF NOT EXISTS sh_obs_v2_generation
      ON sender_history_observations_v2(target_id, generation);
    CREATE INDEX IF NOT EXISTS sh_obs_v2_message
      ON sender_history_observations_v2(msg_group, msg_id, target_id);
    CREATE TABLE IF NOT EXISTS sender_history_runs (
      block INTEGER NOT NULL,
      target_id INTEGER NOT NULL,
      scope_id INTEGER NOT NULL,
      name_id INTEGER NOT NULL,
      first BLOB NOT NULL,
      last BLOB NOT NULL,
      uin INTEGER NOT NULL,
      PRIMARY KEY(target_id, scope_id, first)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sender_history_runs_block ON sender_history_runs(block);
    CREATE INDEX IF NOT EXISTS sender_history_runs_name
      ON sender_history_runs(target_id, scope_id, name_id, first);
    CREATE INDEX IF NOT EXISTS sender_history_runs_name_last
      ON sender_history_runs(target_id, scope_id, name_id, last);
    CREATE TABLE IF NOT EXISTS sender_history_names (
      target_id INTEGER NOT NULL,
      scope_id INTEGER NOT NULL,
      name_id INTEGER NOT NULL,
      first BLOB NOT NULL,
      last BLOB NOT NULL,
      uin INTEGER NOT NULL,
      PRIMARY KEY(target_id, scope_id, name_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sender_history_names_order
      ON sender_history_names(target_id, scope_id, last DESC, name_id);
  `);
}

function migrateLegacyBlockTables(
  db: DatabaseSync,
  options?: { dbPath?: string; onStorageOptimization?: StorageOptimizationListener },
) {
  const onEvent = options?.onStorageOptimization;
  const beforeBytes = options?.dbPath ? sqliteSetBytes(options.dbPath) : undefined;
  onEvent?.({
    type: 'start',
    beforeBytes,
    stage: 'migrating',
    stageLabel: '正在压缩群称呼索引…',
  });
  const targetDict = new BlockDict(db, 'sh_dict_target');
  const scopeDict = new BlockDict(db, 'sh_dict_scope');
  const nameDict = new BlockDict(db, 'sh_dict_name');

  try {
    withSyncFull(db, () => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
      CREATE TABLE IF NOT EXISTS sender_history_blocks_v2 (
        id INTEGER PRIMARY KEY,
        target_id INTEGER NOT NULL,
        scope_id INTEGER NOT NULL,
        fence BLOB NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(target_id, scope_id, fence)
      );
      CREATE TABLE IF NOT EXISTS sender_history_observations_v2 (
        target_id INTEGER NOT NULL,
        msg_group INTEGER NOT NULL,
        msg_id INTEGER NOT NULL,
        scope_id INTEGER NOT NULL,
        name_id INTEGER NOT NULL,
        send_time INTEGER NOT NULL,
        msg_seq INTEGER NOT NULL,
        uin INTEGER NOT NULL,
        block INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        PRIMARY KEY(target_id, msg_group, msg_id, scope_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sender_history_runs_v2 (
        block INTEGER NOT NULL,
        target_id INTEGER NOT NULL,
        scope_id INTEGER NOT NULL,
        name_id INTEGER NOT NULL,
        first BLOB NOT NULL,
        last BLOB NOT NULL,
        uin INTEGER NOT NULL,
        PRIMARY KEY(target_id, scope_id, first)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sender_history_names_v2 (
        target_id INTEGER NOT NULL,
        scope_id INTEGER NOT NULL,
        name_id INTEGER NOT NULL,
        first BLOB NOT NULL,
        last BLOB NOT NULL,
        uin INTEGER NOT NULL,
        PRIMARY KEY(target_id, scope_id, name_id)
      ) WITHOUT ROWID;
    `);

        const insBlock = db.prepare(
          'INSERT OR REPLACE INTO sender_history_blocks_v2(id, target_id, scope_id, fence, count) VALUES(?,?,?,?,?)',
        );
        for (const b of db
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
            targetDict.intern(String(b.target)),
            scopeDict.intern(String(b.scope)),
            fenceBlob,
            Number(b.count),
          );
        }

        const hasObs = Boolean(
          db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sender_history_observations'",
            )
            .get(),
        );
        if (hasObs) {
          const insObs = db.prepare(`
        INSERT OR REPLACE INTO sender_history_observations_v2(
          target_id, msg_group, msg_id, scope_id, name_id, send_time, msg_seq, uin, block, generation
        ) VALUES(?,?,?,?,?,?,?,?,?,?)
      `);
          for (const o of db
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
              targetDict.intern(String(o.target)),
              msg.msgGroup,
              msg.msgId,
              scopeDict.intern(String(o.scope)),
              nameDict.intern(String(o.name)),
              pt.sendTime,
              pt.msgSeq,
              toBigInt(o.uin),
              Number(o.block),
              Number(o.generation),
            );
          }
        }

        const insRun = db.prepare(
          'INSERT OR REPLACE INTO sender_history_runs_v2(block, target_id, scope_id, name_id, first, last, uin) VALUES(?,?,?,?,?,?,?)',
        );
        for (const r of db
          .prepare('SELECT block, target, scope, name, first, last, uin FROM sender_history_runs')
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
            targetDict.intern(String(r.target)),
            scopeDict.intern(String(r.scope)),
            nameDict.intern(String(r.name)),
            encodePointBlob(parseLegacyPointText(String(r.first))),
            encodePointBlob(parseLegacyPointText(String(r.last))),
            toBigInt(r.uin),
          );
        }

        const insName = db.prepare(
          'INSERT OR REPLACE INTO sender_history_names_v2(target_id, scope_id, name_id, first, last, uin) VALUES(?,?,?,?,?,?)',
        );
        for (const n of db
          .prepare('SELECT target, scope, name, first, last, uin FROM sender_history_names')
          .iterate() as Iterable<{
          target: string;
          scope: string;
          name: string;
          first: string;
          last: string;
          uin: string;
        }>) {
          insName.run(
            targetDict.intern(String(n.target)),
            scopeDict.intern(String(n.scope)),
            nameDict.intern(String(n.name)),
            encodePointBlob(parseLegacyPointText(String(n.first))),
            encodePointBlob(parseLegacyPointText(String(n.last))),
            toBigInt(n.uin),
          );
        }

        db.exec(`
      DROP TABLE IF EXISTS sender_history_observations;
      DROP TABLE IF EXISTS sender_history_runs;
      DROP TABLE IF EXISTS sender_history_names;
      DROP TABLE IF EXISTS sender_history_blocks;
      ALTER TABLE sender_history_blocks_v2 RENAME TO sender_history_blocks;
      ALTER TABLE sender_history_runs_v2 RENAME TO sender_history_runs;
      ALTER TABLE sender_history_names_v2 RENAME TO sender_history_names;
      CREATE INDEX IF NOT EXISTS sh_obs_v2_block
        ON sender_history_observations_v2(block, send_time, msg_id, msg_group, msg_seq);
      CREATE INDEX IF NOT EXISTS sh_obs_v2_generation
        ON sender_history_observations_v2(target_id, generation);
      CREATE INDEX IF NOT EXISTS sh_obs_v2_message
        ON sender_history_observations_v2(msg_group, msg_id, target_id);
      CREATE INDEX IF NOT EXISTS sender_history_runs_block ON sender_history_runs(block);
      CREATE INDEX IF NOT EXISTS sender_history_runs_name
        ON sender_history_runs(target_id, scope_id, name_id, first);
      CREATE INDEX IF NOT EXISTS sender_history_runs_name_last
        ON sender_history_runs(target_id, scope_id, name_id, last);
      CREATE INDEX IF NOT EXISTS sender_history_names_order
        ON sender_history_names(target_id, scope_id, last DESC, name_id);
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
      onEvent?.({
        type: 'progress',
        stage: 'reclaiming',
        stageLabel: '正在回收死页…',
      });
      try {
        const mode = Number(
          (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
        );
        if (mode !== 2) db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
        else db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum;');
      } catch {
        /* ignore */
      }
    });
    const afterBytes = options?.dbPath ? sqliteSetBytes(options.dbPath) : undefined;
    onEvent?.({
      type: 'complete',
      beforeBytes,
      afterBytes,
      reclaimedBytes:
        beforeBytes !== undefined && afterBytes !== undefined
          ? Math.max(0, beforeBytes - afterBytes)
          : undefined,
    });
  } catch (error) {
    const reason = storageErrorMessage(error);
    if (isStorageDeferrableError(error)) {
      onEvent?.({ type: 'deferred', reason, beforeBytes });
    } else {
      onEvent?.({ type: 'failed', reason });
    }
    throw error;
  }
}

function runsOf(rows: readonly DecodedObservation[]) {
  const runs: Run[] = [];
  for (const [start, row] of rows.entries()) {
    const previous = runs.at(-1);
    if (previous?.nameId === row.nameId) previous.last = row.pointBlob;
    else
      runs.push({
        nameId: row.nameId,
        first: row.pointBlob,
        last: row.pointBlob,
        uin: row.uin,
        start,
      });
  }
  return runs;
}

/** 保存原消息的轻量整数化锚点，拆分和合并只接触被改动的小块。 */
export class SenderNameBlocks {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly targetDict: BlockDict;
  private readonly scopeDict: BlockDict;
  private readonly nameDict: BlockDict;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.targetDict = new BlockDict(db, 'sh_dict_target');
    this.scopeDict = new BlockDict(db, 'sh_dict_scope');
    this.nameDict = new BlockDict(db, 'sh_dict_name');
  }

  clearCaches() {
    this.targetDict.clear();
    this.scopeDict.clear();
    this.nameDict.clear();
  }

  private sql(text: string, readBigInts = false) {
    const key = readBigInts ? `b:${text}` : text;
    let stmt = this.statements.get(key);
    if (!stmt) {
      stmt = this.db.prepare(text);
      if (readBigInts) stmt.setReadBigInts(true);
      this.statements.set(key, stmt);
    }
    return stmt;
  }

  /** 清理某个 target 下的所有子表行（替代跨字典表的外键级联）。 */
  deleteTarget(target: string) {
    const targetId = this.targetDict.lookup(target);
    if (targetId === undefined) return;
    this.sql('DELETE FROM sender_history_observations_v2 WHERE target_id=?').run(targetId);
    this.sql('DELETE FROM sender_history_runs WHERE target_id=?').run(targetId);
    this.sql('DELETE FROM sender_history_names WHERE target_id=?').run(targetId);
    this.sql('DELETE FROM sender_history_blocks WHERE target_id=?').run(targetId);
  }

  /** 查询一组 `(group, msgId)` 消息对应的已索引 target 名称列表。 */
  targetsForMessages(group: string, ids: readonly string[]): string[] {
    if (!ids.length) return [];
    const msgGroup = toBigInt(group);
    const msgIds = ids.map((id) => toBigInt(id));
    const placeholders = msgIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`
        SELECT DISTINCT t.val AS target
        FROM sender_history_observations_v2 o
        JOIN sh_dict_target t ON t.id = o.target_id
        WHERE o.msg_group=? AND o.msg_id IN (${placeholders})
      `)
      .all(msgGroup, ...msgIds) as Array<{ target: string }>;
    return rows.map((r) => String(r.target));
  }

  apply(
    target: string,
    generation: number,
    observations: readonly NameObservation[],
    removed: readonly { message: string; scope: string }[],
  ) {
    const targetId = this.targetDict.intern(target);
    const dirty = new Map<number, DecodedObservation[] | null>();
    const get = this.sql(
      `SELECT name_id, send_time, msg_seq, uin, block, generation
       FROM sender_history_observations_v2
       WHERE target_id=? AND msg_group=? AND msg_id=? AND scope_id=?`,
      true,
    );
    const drop = this.sql(
      `DELETE FROM sender_history_observations_v2
       WHERE target_id=? AND msg_group=? AND msg_id=? AND scope_id=?
       RETURNING block`,
    );
    for (const { message, scope } of removed) {
      const scopeId = this.scopeDict.lookup(scope);
      if (scopeId === undefined) continue;
      const { msgGroup, msgId } = parseMessageKey(message);
      const row = drop.get(targetId, msgGroup, msgId, scopeId) as { block: number } | undefined;
      if (row) dirty.set(Number(row.block), null);
    }

    const save = this.sql(`
      INSERT INTO sender_history_observations_v2
        (target_id, msg_group, msg_id, scope_id, name_id, send_time, msg_seq, uin, block, generation)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(target_id, msg_group, msg_id, scope_id) DO UPDATE SET
        name_id=excluded.name_id, send_time=excluded.send_time, msg_seq=excluded.msg_seq,
        uin=excluded.uin, block=excluded.block, generation=excluded.generation
    `);
    for (const row of observations) {
      const scopeId = this.scopeDict.intern(row.scope);
      const nameId = this.nameDict.intern(row.name);
      const { msgGroup, msgId } = parseMessageKey(row.message);
      const pt = parseLegacyPointText(row.point);
      const uin = toBigInt(row.uin);
      const pointBlob = encodePointBlob({
        sendTime: pt.sendTime,
        msgId,
        msgGroup,
        msgSeq: pt.msgSeq,
      });
      const old = get.get(targetId, msgGroup, msgId, scopeId) as
        | {
            name_id: bigint;
            send_time: bigint;
            msg_seq: bigint;
            uin: bigint;
            block: bigint;
            generation: bigint;
          }
        | undefined;
      const samePoint =
        old !== undefined && old.send_time === pt.sendTime && old.msg_seq === pt.msgSeq;
      const same = samePoint && Number(old.name_id) === nameId && old.uin === uin;
      if (same && Number(old.generation) === generation) continue;
      const block = samePoint ? Number(old!.block) : this.findBlock(targetId, scopeId, pointBlob);
      save.run(
        targetId,
        msgGroup,
        msgId,
        scopeId,
        nameId,
        pt.sendTime,
        pt.msgSeq,
        uin,
        block,
        generation,
      );
      if (same) continue;
      const decoded: DecodedObservation = {
        msgGroup,
        msgId,
        scopeId,
        nameId,
        sendTime: pt.sendTime,
        msgSeq: pt.msgSeq,
        uin,
        pointBlob,
      };
      if (old) {
        dirty.set(Number(old.block), null);
        dirty.set(block, null);
      } else {
        const appended = dirty.get(block);
        if (appended) appended.push(decoded);
        else if (appended === undefined) dirty.set(block, [decoded]);
      }
    }

    const affectedNames = new Map<number, Set<number>>();
    for (const [block, appended] of dirty) {
      const info = this.sql(
        'SELECT id, scope_id, fence, count FROM sender_history_blocks WHERE id=?',
      ).get(block) as
        | { id: number; scope_id: number; fence: Uint8Array; count: number }
        | undefined;
      if (!info) continue;
      const blk: Block = {
        id: Number(info.id),
        scopeId: Number(info.scope_id),
        fence: Buffer.from(info.fence),
        count: Number(info.count),
      };
      if (!appended || !this.extend(targetId, blk, appended, affectedNames))
        this.rebuild(targetId, blk, affectedNames);
    }
    for (const [scopeId, nameIds] of affectedNames)
      for (const nameId of nameIds) this.updateSummary(targetId, scopeId, nameId);
    return dirty.size > 0;
  }

  private findBlock(targetId: number, scopeId: number, pointBlob: Buffer) {
    const before = this.sql(`SELECT id FROM sender_history_blocks
      WHERE target_id=? AND scope_id=? AND fence<=? ORDER BY fence DESC LIMIT 1`).get(
      targetId,
      scopeId,
      pointBlob,
    ) as { id: number } | undefined;
    if (before) return Number(before.id);
    const first = this.sql(`SELECT id FROM sender_history_blocks
      WHERE target_id=? AND scope_id=? ORDER BY fence LIMIT 1`).get(targetId, scopeId) as
      | { id: number }
      | undefined;
    return first ? Number(first.id) : this.create(targetId, scopeId, EMPTY_FENCE);
  }

  private create(targetId: number, scopeId: number, fence: Buffer) {
    return Number(
      this.sql('INSERT INTO sender_history_blocks(target_id,scope_id,fence) VALUES (?,?,?)').run(
        targetId,
        scopeId,
        fence,
      ).lastInsertRowid,
    );
  }

  private rows(id: number): DecodedObservation[] {
    const raw = this.sql(
      `SELECT msg_group, msg_id, scope_id, name_id, send_time, msg_seq, uin
       FROM sender_history_observations_v2
       WHERE block=?
       ORDER BY send_time, msg_id, msg_group, msg_seq`,
      true,
    ).all(id) as Array<{
      msg_group: bigint;
      msg_id: bigint;
      scope_id: bigint;
      name_id: bigint;
      send_time: bigint;
      msg_seq: bigint;
      uin: bigint;
    }>;
    return raw.map((r) => ({
      msgGroup: r.msg_group,
      msgId: r.msg_id,
      scopeId: Number(r.scope_id),
      nameId: Number(r.name_id),
      sendTime: r.send_time,
      msgSeq: r.msg_seq,
      uin: r.uin,
      pointBlob: encodePointBlob({
        sendTime: r.send_time,
        msgId: r.msg_id,
        msgGroup: r.msg_group,
        msgSeq: r.msg_seq,
      }),
    }));
  }

  private clearRuns(id: number, scopeId: number, changed: Map<number, Set<number>>) {
    const names = this.affected(scopeId, changed);
    for (const row of this.sql(
      'DELETE FROM sender_history_runs WHERE block=? RETURNING name_id',
    ).all(id) as Array<{ name_id: number }>)
      names.add(Number(row.name_id));
    return names;
  }

  private affected(scopeId: number, changed: Map<number, Set<number>>) {
    let names = changed.get(scopeId);
    if (!names) {
      names = new Set();
      changed.set(scopeId, names);
    }
    return names;
  }

  /** 纯追加或向前补齐时只改边界，避免反复重读整个同名块。 */
  private extend(
    targetId: number,
    block: Block,
    added: DecodedObservation[],
    changed: Map<number, Set<number>>,
  ) {
    if (!block.count) return false;
    const existing = this.sql(
      'SELECT name_id, first, last FROM sender_history_runs WHERE block=? ORDER BY first',
    ).all(block.id) as Array<{ name_id: number; first: Uint8Array; last: Uint8Array }>;
    const first = existing[0];
    const last = existing.at(-1);
    if (!first || !last) return false;
    added.sort((a, b) => compareBuffers(a.pointBlob, b.pointBlob));
    const prepend = compareBuffers(added.at(-1)!.pointBlob, first.first) < 0;
    if (!prepend && compareBuffers(added[0]!.pointBlob, last.last) <= 0) return false;
    const runs = runsOf(added);
    const seam = prepend ? runs.at(-1)! : runs[0]!;
    const boundary = prepend ? first : last;
    const joined = Number(boundary.name_id) === seam.nameId;
    const count = block.count + added.length;
    const runCount = existing.length + runs.length - Number(joined);
    if (count > (runCount === 1 ? UNIFORM_LIMIT : MIXED_LIMIT) || runCount > RUN_LIMIT)
      return false;

    const names = this.affected(block.scopeId, changed);
    if (joined) {
      if (prepend) {
        this.sql(
          'UPDATE sender_history_runs SET first=?,uin=? WHERE target_id=? AND scope_id=? AND first=?',
        ).run(seam.first, seam.uin, targetId, block.scopeId, boundary.first);
        runs.pop();
      } else {
        this.sql(
          'UPDATE sender_history_runs SET last=? WHERE target_id=? AND scope_id=? AND first=?',
        ).run(seam.last, targetId, block.scopeId, boundary.first);
        runs.shift();
      }
      names.add(Number(boundary.name_id));
    }
    this.sql('UPDATE sender_history_blocks SET count=? WHERE id=?').run(count, block.id);
    this.insertRuns(targetId, block, runs, names);
    return true;
  }

  private rebuild(targetId: number, block: Block, changed: Map<number, Set<number>>) {
    const affected = this.clearRuns(block.id, block.scopeId, changed);
    let rows = this.rows(block.id);
    if (!rows.length) {
      this.sql('DELETE FROM sender_history_blocks WHERE id=?').run(block.id);
      return;
    }
    let runs = runsOf(rows);
    if (rows.length <= UNIFORM_LIMIT / 2 && runs.length <= RUN_LIMIT / 2) {
      const next = this.sql(`SELECT id, scope_id, fence, count FROM sender_history_blocks
        WHERE target_id=? AND scope_id=? AND fence>? ORDER BY fence LIMIT 1`).get(
        targetId,
        block.scopeId,
        block.fence,
      ) as { id: number; scope_id: number; fence: Uint8Array; count: number } | undefined;
      if (next && Number(next.count) + rows.length <= UNIFORM_LIMIT / 2) {
        const merged = rows.concat(this.rows(Number(next.id)));
        const mergedRuns = runsOf(merged);
        if (
          merged.length <= (mergedRuns.length === 1 ? UNIFORM_LIMIT : MIXED_LIMIT) / 2 &&
          mergedRuns.length <= RUN_LIMIT / 2
        ) {
          this.clearRuns(Number(next.id), block.scopeId, changed);
          this.sql('UPDATE sender_history_observations_v2 SET block=? WHERE block=?').run(
            block.id,
            Number(next.id),
          );
          this.sql('DELETE FROM sender_history_blocks WHERE id=?').run(Number(next.id));
          rows = merged;
          runs = mergedRuns;
        }
      }
    }
    this.writeBlock(targetId, block, rows, runs, affected);
  }

  private writeBlock(
    targetId: number,
    block: Block,
    rows: DecodedObservation[],
    runs: Run[],
    changed: Set<number>,
  ) {
    if (
      rows.length > (runs.length === 1 ? UNIFORM_LIMIT : MIXED_LIMIT) ||
      runs.length > RUN_LIMIT
    ) {
      const middle = Math.floor(rows.length / 2);
      const near = runs
        .slice(1)
        .reduce<number | undefined>(
          (best, run) =>
            best === undefined || Math.abs(run.start - middle) < Math.abs(best - middle)
              ? run.start
              : best,
          undefined,
        );
      const at = near !== undefined && Math.abs(near - middle) <= middle / 2 ? near : middle;
      const right = rows.slice(at);
      const fenceRow = right[0]!;
      const fence = fenceRow.pointBlob;
      const id = this.create(targetId, block.scopeId, fence);
      this.sql(`
        UPDATE sender_history_observations_v2 SET block=?
        WHERE block=?
          AND (send_time, msg_id, msg_group, msg_seq) >= (?, ?, ?, ?)
      `).run(id, block.id, fenceRow.sendTime, fenceRow.msgId, fenceRow.msgGroup, fenceRow.msgSeq);
      const left = rows.slice(0, at);
      this.writeBlock(targetId, block, left, runsOf(left), changed);
      this.writeBlock(
        targetId,
        { id, scopeId: block.scopeId, count: 0, fence },
        right,
        runsOf(right),
        changed,
      );
      return;
    }
    this.sql('UPDATE sender_history_blocks SET count=? WHERE id=?').run(rows.length, block.id);
    this.insertRuns(targetId, block, runs, changed);
  }

  private insertRuns(targetId: number, block: Block, runs: readonly Run[], changed: Set<number>) {
    const insert = this.sql(
      'INSERT INTO sender_history_runs(block,target_id,scope_id,name_id,first,last,uin) VALUES (?,?,?,?,?,?,?)',
    );
    for (const run of runs) {
      insert.run(block.id, targetId, block.scopeId, run.nameId, run.first, run.last, run.uin);
      changed.add(run.nameId);
    }
  }

  private updateSummary(targetId: number, scopeId: number, nameId: number) {
    const first = this.sql(`SELECT first FROM sender_history_runs
      WHERE target_id=? AND scope_id=? AND name_id=? ORDER BY first LIMIT 1`).get(
      targetId,
      scopeId,
      nameId,
    ) as { first: Uint8Array } | undefined;
    if (!first) {
      this.sql(
        'DELETE FROM sender_history_names WHERE target_id=? AND scope_id=? AND name_id=?',
      ).run(targetId, scopeId, nameId);
      return;
    }
    const last = this.sql(
      `SELECT last, uin FROM sender_history_runs
       WHERE target_id=? AND scope_id=? AND name_id=? ORDER BY last DESC LIMIT 1`,
      true,
    ).get(targetId, scopeId, nameId) as { last: Uint8Array; uin: bigint };
    this.sql(`INSERT INTO sender_history_names(target_id,scope_id,name_id,first,last,uin) VALUES (?,?,?,?,?,?)
      ON CONFLICT(target_id,scope_id,name_id) DO UPDATE SET first=excluded.first,last=excluded.last,uin=excluded.uin`).run(
      targetId,
      scopeId,
      nameId,
      first.first,
      last.last,
      last.uin,
    );
  }

  stale(target: string, generation: number) {
    const targetId = this.targetDict.lookup(target);
    if (targetId === undefined) return [];
    const rows = this.sql(
      `SELECT o.msg_group, o.msg_id, s.val AS scope
       FROM sender_history_observations_v2 o
       JOIN sh_dict_scope s ON s.id = o.scope_id
       WHERE o.target_id=? AND o.generation<? LIMIT 256`,
      true,
    ).all(targetId, generation) as Array<{ msg_group: bigint; msg_id: bigint; scope: string }>;
    return rows.map((r) => ({
      message: `${r.msg_group}:${r.msg_id}`,
      scope: String(r.scope),
    }));
  }

  messageScopes(target: string, messages: readonly string[]) {
    const targetId = this.targetDict.lookup(target);
    if (targetId === undefined || !messages.length) return [];
    const parsed = messages.map(parseMessageKey);
    const rows = this.db
      .prepare(`
        WITH keys(msg_group, msg_id) AS (VALUES ${parsed.map(() => '(?,?)').join(',')})
        SELECT o.msg_group, o.msg_id, s.val AS scope
        FROM sender_history_observations_v2 o
        JOIN keys k ON k.msg_group=o.msg_group AND k.msg_id=o.msg_id
        JOIN sh_dict_scope s ON s.id = o.scope_id
        WHERE o.target_id=?
      `)
      .all(...parsed.flatMap((p) => [p.msgGroup, p.msgId]), targetId) as Array<{
      msg_group: number | bigint;
      msg_id: number | bigint;
      scope: string;
    }>;
    return rows.map((r) => ({
      message: `${r.msg_group}:${r.msg_id}`,
      scope: String(r.scope),
    }));
  }

  page(target: string, filter: ProfileNameFilter) {
    const targetId = this.targetDict.lookup(target);
    if (targetId === undefined) return [];
    const params: (string | number)[] = [targetId];
    const scoped = filter.groupCode !== undefined || filter.historyName !== undefined;
    let scopeCond = '';
    let nameCond = '';
    if (scoped) {
      const scopeId = this.scopeDict.lookup(filter.groupCode ?? '');
      if (scopeId === undefined) return [];
      scopeCond = ' AND r.scope_id=?';
      params.push(scopeId);
    }
    if (filter.historyName !== undefined) {
      const nameId = this.nameDict.lookup(filter.historyName);
      if (nameId === undefined) return [];
      nameCond = ' AND r.name_id=?';
      params.push(nameId);
    }
    const where = `r.target_id=?${scopeCond}${nameCond}`;
    const source = filter.summary
      ? `SELECT s.val AS scope, n.val AS name, r.first, r.last, CAST(r.uin AS TEXT) AS uin
         FROM sender_history_names r
         JOIN sh_dict_scope s ON s.id = r.scope_id
         JOIN sh_dict_name n ON n.id = r.name_id
         WHERE ${where}`
      : `
      WITH candidates AS (
        SELECT r.scope_id, r.name_id, r.first, r.last, r.uin,
          LAG(r.name_id) OVER timeline AS priorName, LAG(r.first) OVER timeline AS priorFirst,
          (SELECT p.first FROM sender_history_runs p
             WHERE p.target_id=r.target_id AND p.scope_id=r.scope_id AND p.first<r.first
             ORDER BY p.first DESC LIMIT 1) AS previous
        FROM sender_history_runs r WHERE ${where}
        WINDOW timeline AS (PARTITION BY r.scope_id ORDER BY r.first)
      ), numbered AS (
        SELECT *, SUM(priorName IS NOT name_id OR priorFirst IS NOT previous)
          OVER (PARTITION BY scope_id ORDER BY first) AS period
        FROM candidates
      )
      SELECT s.val AS scope, n.val AS name, min(numbered.first) AS first, max(numbered.last) AS last,
             CAST(numbered.uin AS TEXT) AS uin
      FROM numbered
      JOIN sh_dict_scope s ON s.id = numbered.scope_id
      JOIN sh_dict_name n ON n.id = numbered.name_id
      GROUP BY numbered.scope_id, numbered.period, numbered.name_id`;
    const stmt = this.db.prepare(`SELECT NULLIF(scope,''), ?, uin, name,
      CASE WHEN scope='' THEN 'nickname' ELSE 'display' END, first, last FROM (${source})
      ORDER BY scope<>'', last DESC, scope, name, first DESC LIMIT ? OFFSET ?`);
    stmt.setReturnArrays(true);
    const rows = stmt.all(
      filter.senderUid,
      ...params,
      filter.limit,
      filter.offset ?? 0,
    ) as unknown as SqlRow[];
    for (const row of rows) {
      row[5] = pointBlobToEvidence(row[5] as Uint8Array);
      row[6] = pointBlobToEvidence(row[6] as Uint8Array);
    }
    return readSenderNames(rows);
  }
}
