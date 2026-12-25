/**
 * `buddy_list` — Global buddy (friend) list.
 *
 * Column map:
 *   1000   uid         (TEXT)
 *   1001   qid         (TEXT)
 *   1002   uin         (INTEGER)
 *   25007  categoryId  (INTEGER) - Null if in default group
 */

import type { NtHelperBinding, SqlRow, SqlValue, DatabaseAlgorithms } from '@weq/native';
import { DATABASE_SCAN_PAGE_SIZE, QqDb } from '../qq_db';
import { databaseRequestSignal } from '../query_schedule';

export interface Buddy {
  uid: string;
  qid: string;
  uin: bigint;
  categoryId: number; // 0 for default
}

export interface BuddyDbOptions {
  dbPath: string;
  key?: string;
  algo?: DatabaseAlgorithms;
}

const BUDDY_COLUMNS = ['1000', '1001', '1002', '25007'] as const;

export class BuddyDb {
  get dbPath(): string {
    return this.qq.dbPath;
  }

  private readonly qq: QqDb;

  constructor(nt: NtHelperBinding, opts: BuddyDbOptions) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
  }

  /**
   * List buddies. Omit limit to fetch all rows (for AgentLab clone picker).
   */
  async listBuddies(limit?: number, offset = 0): Promise<Buddy[]> {
    const result: Buddy[] = [];
    if (limit === 0) return result;
    if (!(await this.qq.hasTable('buddy_list'))) return result;
    const columns = await this.qq.tableColumns('buddy_list');
    if (!columns.has('1000')) return result;
    const present = BUDDY_COLUMNS.filter((column) => columns.has(column));
    const mapRow = buildRowMapper(present);
    let skip = limit === undefined ? 0 : Math.max(0, offset);
    let lastRowid: SqlValue | undefined;
    try {
      for await (const rows of this.qq.rowidPages('buddy_list', present)) {
        for (const row of rows) {
          lastRowid = row[0];
          if (skip > 0) {
            skip--;
            continue;
          }
          result.push(mapRow(row.slice(1)));
          if (limit !== undefined && limit > 0 && result.length >= limit) return result;
        }
      }
      return result;
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (isMissingRowidError(error)) {
        return this.listWithoutRowid(present, mapRow, limit, limit === undefined ? 0 : offset);
      }
      if (isBudgetTimeoutError(error)) {
        return this.continueWithUnbudgetedRowidPages(
          present,
          mapRow,
          result,
          skip,
          lastRowid,
          limit,
        );
      }
      throw error;
    }
  }

  /**
   * Get a single buddy by UID.
   */
  async getBuddy(uid: string): Promise<Buddy | null> {
    if (!(await this.qq.hasTable('buddy_list'))) return null;
    const columns = await this.qq.tableColumns('buddy_list');
    if (!columns.has('1000')) return null;
    const select = BUDDY_COLUMNS.map((column) =>
      columns.has(column) ? `"${column}"` : 'NULL',
    ).join(',');
    const rows = await this.qq.query(
      `SELECT ${select} FROM "buddy_list" WHERE "1000" = ? LIMIT 1`,
      [uid],
    );
    if (rows.length === 0) return null;
    return rowToBuddy(rows[0]!);
  }

  private async listWithoutRowid(
    columns: readonly string[],
    mapRow: (row: SqlRow) => Buddy,
    limit: number | undefined,
    offset: number,
  ): Promise<Buddy[]> {
    const result: Buddy[] = [];
    const projection = columns.map((column) => `"${column}"`).join(',');
    let sqlOffset = Math.max(0, offset);
    for (;;) {
      databaseRequestSignal()?.throwIfAborted();
      const pageSize =
        limit !== undefined && limit > 0
          ? Math.min(DATABASE_SCAN_PAGE_SIZE, limit - result.length)
          : DATABASE_SCAN_PAGE_SIZE;
      if (pageSize <= 0) return result;
      const rows = await this.qq.query(
        `SELECT ${projection} FROM "buddy_list" ORDER BY "1000" LIMIT ? OFFSET ?`,
        [BigInt(pageSize), BigInt(sqlOffset)],
      );
      for (const row of rows) result.push(mapRow(row));
      if (rows.length < pageSize) return result;
      if (limit !== undefined && limit > 0 && result.length >= limit) return result;
      sqlOffset += rows.length;
    }
  }

  private async continueWithUnbudgetedRowidPages(
    columns: readonly string[],
    mapRow: (row: SqlRow) => Buddy,
    result: Buddy[],
    initialSkip: number,
    initialCursor: SqlValue | undefined,
    limit: number | undefined,
  ): Promise<Buddy[]> {
    const projection = columns.map((column) => `"${column}"`).join(',');
    let skip = initialSkip;
    let cursor = initialCursor;
    for (;;) {
      databaseRequestSignal()?.throwIfAborted();
      const rows =
        cursor === undefined
          ? await this.qq.query(
              `SELECT rowid AS rowid,${projection} FROM "buddy_list" ORDER BY rowid LIMIT ?`,
              [BigInt(DATABASE_SCAN_PAGE_SIZE)],
            )
          : await this.qq.query(
              `SELECT rowid AS rowid,${projection} FROM "buddy_list" WHERE rowid>? ORDER BY rowid LIMIT ?`,
              [cursor, BigInt(DATABASE_SCAN_PAGE_SIZE)],
            );
      if (rows.length === 0) return result;
      for (const row of rows) {
        cursor = row[0];
        if (skip > 0) {
          skip--;
          continue;
        }
        result.push(mapRow(row.slice(1)));
        if (limit !== undefined && limit > 0 && result.length >= limit) return result;
      }
      if (rows.length < DATABASE_SCAN_PAGE_SIZE) return result;
    }
  }

  close(): void {
    this.qq.close();
  }
}

function buildRowMapper(columns: readonly string[]): (row: SqlRow) => Buddy {
  const uidIndex = columns.indexOf('1000');
  const qidIndex = columns.indexOf('1001');
  const uinIndex = columns.indexOf('1002');
  const categoryIndex = columns.indexOf('25007');
  return (row: SqlRow): Buddy => ({
    uid: uidIndex >= 0 ? String(row[uidIndex] ?? '') : '',
    qid: qidIndex >= 0 ? String(row[qidIndex] ?? '') : '',
    uin: uinIndex >= 0 ? toBigint(row[uinIndex]) : 0n,
    categoryId: categoryIndex >= 0 ? toCategoryId(row[categoryIndex]) : 0,
  });
}

function rowToBuddy(row: SqlRow): Buddy {
  return {
    uid: String(row[0] ?? ''),
    qid: String(row[1] ?? ''),
    uin: toBigint(row[2]),
    categoryId: toCategoryId(row[3]),
  };
}

function toCategoryId(v: SqlValue | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toBigint(v: SqlValue | undefined): bigint {
  if (v === undefined || v === null) return 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? BigInt(Math.trunc(v)) : 0n;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return 0n;
    try {
      return BigInt(trimmed);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isMissingRowidError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such column:\s*rowid/i.test(message);
}

function isBudgetTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /database_query_(wait|execution)_timeout/.test(message);
}
