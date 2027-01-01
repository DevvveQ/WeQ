/**
 * 社交星轨派生本地 SQLite 缓存（参照 `group_invitation_store.ts` 与 `annual_report/cache.ts`）。
 *
 * - 独立于 QQ 原库，落盘在 `<cacheRoot>/star-orbit/<hash>.sqlite`（测试或无缓存根时用 `:memory:`）；
 * - 严格只读 `nt_msg.db`，本模块只写 WeQ 自有派生缓存库；
 * - 同时兼容静态备份（`dbRevision` 恒定，直接毫秒级命中缓存）与活库（检测 `-wal` / `-journal`
 *   修订变化后，仅从最近已索引自然月起始增量重扫，不重复扫封存历史月）。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { StarOrbitConversationKind } from './types';

const requireFromHere = createRequire(import.meta.url);

export const STAR_ORBIT_CACHE_SCHEMA_VERSION = 1;

export interface StarOrbitCacheIdentity {
  uin: string;
  configId?: string;
  msgDbPath: string;
  cacheRoot?: string | null;
}

export interface CachedMonthlyActivityRow {
  kind: StarOrbitConversationKind;
  targetId: string;
  month: string;
  total: number;
  sent: number;
  received: number;
  activeDays: number;
  firstTime: number;
  lastTime: number;
  peerUin: string;
}

export interface StarOrbitCacheMeta {
  dbRevision: string;
  lastMonth: string;
  builtAt: number;
}

function stableFileIdentity(filePath: string): [string, string, string] | [string, null] {
  try {
    const info = statSync(filePath, { bigint: true });
    return [filePath, String(info.dev), String(info.ino)];
  } catch {
    return [filePath, null];
  }
}

/**
 * 实时采集 `nt_msg.db`（含 `-wal` / `-journal`）的文件修订指纹。
 * - 静态备份：修订永不变化 → 持久命中本地派生缓存；
 * - 活库：QQ 收到新消息改变 `-wal` 大小/时间 → 自动触发增量更新。
 */
export function starOrbitDatabaseRevision(msgDbPath: string): string | undefined {
  try {
    const probe = (file: string) => {
      try {
        const info = statSync(file, { bigint: true });
        return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    };
    const main = probe(msgDbPath);
    if (!main) return undefined;
    return JSON.stringify([
      msgDbPath,
      main,
      probe(`${msgDbPath}-wal`),
      probe(`${msgDbPath}-journal`),
    ]);
  } catch {
    return undefined;
  }
}

/**
 * 按 `(schemaVersion, uin, configId, msgDbPath 文件身份)` 生成独立缓存库路径。
 */
export function resolveStarOrbitCachePath(identity: StarOrbitCacheIdentity): string {
  if (!identity.cacheRoot) return ':memory:';
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        `star-orbit-v${STAR_ORBIT_CACHE_SCHEMA_VERSION}`,
        identity.uin,
        identity.configId ?? '',
        stableFileIdentity(identity.msgDbPath),
      ]),
    )
    .digest('hex');
  return join(identity.cacheRoot, 'star-orbit', `${digest}.sqlite`);
}

export class StarOrbitCacheStore {
  private readonly db: DatabaseSync;
  private closed = false;
  private readonly getMetaStmt: StatementSync;
  private readonly setMetaStmt: StatementSync;
  private readonly upsertActivityStmt: StatementSync;
  private readonly deleteFromMonthStmt: StatementSync;
  private readonly queryAllStmt: StatementSync;

  constructor(readonly dbPath: string) {
    const { DatabaseSync: SqliteDatabase } = requireFromHere(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new SqliteDatabase(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout=250;
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA journal_size_limit=4194304;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS monthly_activity (
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        month TEXT NOT NULL,
        total INTEGER NOT NULL,
        sent INTEGER NOT NULL,
        received INTEGER NOT NULL,
        active_days INTEGER NOT NULL,
        first_time INTEGER NOT NULL,
        last_time INTEGER NOT NULL,
        peer_uin TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (kind, target_id, month)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_star_orbit_month
        ON monthly_activity(month, kind, total DESC);
    `);

    this.getMetaStmt = this.db.prepare('SELECT key, value FROM meta');
    this.setMetaStmt = this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    this.upsertActivityStmt = this.db.prepare(`
      INSERT INTO monthly_activity (
        kind, target_id, month, total, sent, received, active_days, first_time, last_time, peer_uin
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(kind, target_id, month) DO UPDATE SET
        total=excluded.total,
        sent=excluded.sent,
        received=excluded.received,
        active_days=excluded.active_days,
        first_time=excluded.first_time,
        last_time=excluded.last_time,
        peer_uin=CASE WHEN excluded.peer_uin <> '' THEN excluded.peer_uin ELSE monthly_activity.peer_uin END
    `);
    this.deleteFromMonthStmt = this.db.prepare('DELETE FROM monthly_activity WHERE month >= ?');
    this.queryAllStmt = this.db.prepare(`
      SELECT kind, target_id, month, total, sent, received, active_days, first_time, last_time, peer_uin
      FROM monthly_activity
      ORDER BY month ASC, total DESC, target_id ASC
    `);
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('社交星轨缓存库已关闭');
  }

  readMeta(): StarOrbitCacheMeta {
    this.ensureOpen();
    const rows = this.getMetaStmt.all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((row) => [row.key, row.value]));
    return {
      dbRevision: map.get('db_revision') ?? '',
      lastMonth: map.get('last_month') ?? '',
      builtAt: Number(map.get('built_at') ?? 0) || 0,
    };
  }

  readAll(): CachedMonthlyActivityRow[] {
    this.ensureOpen();
    const rows = this.queryAllStmt.all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      kind: row.kind === 'group' ? 'group' : 'c2c',
      targetId: String(row.target_id ?? ''),
      month: String(row.month ?? ''),
      total: Number(row.total ?? 0),
      sent: Number(row.sent ?? 0),
      received: Number(row.received ?? 0),
      activeDays: Number(row.active_days ?? 0),
      firstTime: Number(row.first_time ?? 0),
      lastTime: Number(row.last_time ?? 0),
      peerUin: String(row.peer_uin ?? ''),
    }));
  }

  /** 全量替换缓存（首次构建或强制刷新）。 */
  replaceAll(rows: readonly CachedMonthlyActivityRow[], meta: StarOrbitCacheMeta): void {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM monthly_activity');
      for (const row of rows) {
        this.upsertActivityStmt.run(
          row.kind,
          row.targetId,
          row.month,
          row.total,
          row.sent,
          row.received,
          row.activeDays,
          row.firstTime,
          row.lastTime,
          row.peerUin,
        );
      }
      this.writeMetaInTx(meta);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 增量替换 `fromMonth` 及之后的月份记录，保留已封存的历史月份。 */
  upsertFromMonth(
    fromMonth: string,
    rows: readonly CachedMonthlyActivityRow[],
    meta: StarOrbitCacheMeta,
  ): void {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.deleteFromMonthStmt.run(fromMonth);
      for (const row of rows) {
        if (row.month < fromMonth) continue;
        this.upsertActivityStmt.run(
          row.kind,
          row.targetId,
          row.month,
          row.total,
          row.sent,
          row.received,
          row.activeDays,
          row.firstTime,
          row.lastTime,
          row.peerUin,
        );
      }
      this.writeMetaInTx(meta);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private writeMetaInTx(meta: StarOrbitCacheMeta): void {
    this.setMetaStmt.run('schema_version', String(STAR_ORBIT_CACHE_SCHEMA_VERSION));
    this.setMetaStmt.run('db_revision', meta.dbRevision);
    this.setMetaStmt.run('last_month', meta.lastMonth);
    this.setMetaStmt.run('built_at', String(meta.builtAt));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
