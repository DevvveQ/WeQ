import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  FRIEND_ACCEPT_GREETING_TEXT,
  inferOfflineClientClusterFromBlob,
  type ConfirmedBotSourceKind,
  type OfflineClientClusterScope,
} from '@weq/codec';
import type { SqlRow, SqlValue } from '@weq/native';
import { databaseRequestSignal } from '../query_schedule';
import type { QqDb } from '../qq_db';
import type {
  BotSourceCounts,
  ClientClusterCounts,
  ClientClusterTally,
  PeerClusterTally,
} from './types';

/** 走时间索引分片时每片目标行数；小于该值一次查完，大表自动切片防单句超时。 */
const TIME_SLICE_TARGET_ROWS = 60_000;
const MAX_TIME_SLICES = 366;
/** 无时间索引或全历史扫描时按 rowid 顺序分块的初始/最小块大小。 */
const ROWID_CHUNK_SIZE = 40_000;
const MIN_ROWID_CHUNK_SIZE = 256;

function isExecutionTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes('database_query_execution_timeout');
}

function indexedByClause(indexName: string): string {
  return ` INDEXED BY "${indexName.replaceAll('"', '""')}"`;
}

function bytesKey(bytes: Uint8Array | undefined): string {
  if (!bytes || bytes.byteLength === 0) return '';
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

function mergeC2cRawRows(
  acc: Map<string, RawC2cClientClusterRow>,
  rows: SqlRow[],
  hasPeer: boolean,
  offset = 0,
): void {
  for (const row of rows) {
    const blob = row[offset + 1];
    const count = Number(row[offset + 2] ?? 0);
    if (!(blob instanceof Uint8Array) || blob.byteLength === 0 || count <= 0) continue;
    const peerUid = hasPeer
      ? typeof row[offset] === 'string'
        ? (row[offset] as string)
        : row[offset] == null
          ? ''
          : String(row[offset])
      : '';
    const isFirst = Boolean(Number(row[offset + 3]));
    const promptBody =
      row[offset + 4] instanceof Uint8Array ? (row[offset + 4] as Uint8Array) : undefined;
    const key = `${peerUid}\0${bytesKey(blob)}\0${isFirst ? 1 : 0}\0${bytesKey(promptBody)}`;
    const existing = acc.get(key);
    if (existing) {
      existing.count += count;
    } else {
      acc.set(key, {
        peerUid,
        blob,
        count,
        isFirst,
        ...(promptBody ? { promptBody } : {}),
      });
    }
  }
}

function mergeGroupRawRows(
  acc: Map<string, RawGroupClientClusterRow>,
  rows: SqlRow[],
  offset = 0,
): void {
  for (const row of rows) {
    const blob = row[offset];
    const count = Number(row[offset + 1] ?? 0);
    if (!(blob instanceof Uint8Array) || blob.byteLength === 0 || count <= 0) continue;
    const msgType = Number(row[offset + 2]);
    const subType = Number(row[offset + 3]);
    const key = `${bytesKey(blob)}\0${msgType}\0${subType}`;
    const existing = acc.get(key);
    if (existing) {
      existing.count += count;
    } else {
      acc.set(key, { blob, count, msgType, subType });
    }
  }
}

// 只将短提示候选交给 codec 核对全文，避免历史扫描传输所有私聊文本。
const promptBody = `CASE WHEN length("40800") <= 512 AND (instr("40800", CAST('请' AS BLOB)) > 0 OR instr("40800", CAST('添加为好友' AS BLOB)) > 0) THEN "40800" END`;
export const privateDeviceBody = `CASE WHEN "40011" = 2 THEN CASE
  WHEN "40012" IN (2,4096) THEN "40800"
  WHEN "40012" = 1 THEN ${promptBody} END END`;

export function emptyBotSourceCounts(): BotSourceCounts {
  return { 'third-party': 0, xiaoq: 0, 'ai-agent': 0, 'official-other': 0, 'unknown-bot': 0 };
}

export function emptyClientClusterCounts(): ClientClusterCounts {
  return { android: 0, ios: 0, desktop: 0, bot: 0 };
}

export function emptyClientClusterTally(): ClientClusterTally {
  return { totals: emptyClientClusterCounts(), peers: [] };
}

export function mergeClientClusterCounts(
  parts: readonly ClientClusterCounts[],
): ClientClusterCounts {
  const out = emptyClientClusterCounts();
  for (const part of parts) {
    out.android += part.android;
    out.ios += part.ios;
    out.desktop += part.desktop;
    out.bot += part.bot;
  }
  return out;
}

function addCluster(
  counts: ClientClusterCounts,
  kind: 'android-main' | 'ios-ipad' | 'desktop' | 'bot',
  delta: number,
  botBySource?: BotSourceCounts,
  botSource?: ConfirmedBotSourceKind,
) {
  if (kind === 'android-main') counts.android += delta;
  else if (kind === 'ios-ipad') counts.ios += delta;
  else if (kind === 'desktop') counts.desktop += delta;
  else {
    counts.bot += delta;
    if (botBySource) botBySource[botSource ?? 'unknown-bot'] += delta;
  }
}

export type RawC2cClientClusterRow = {
  peerUid: string;
  blob: Uint8Array;
  count: number;
  isFirst: boolean;
  promptBody?: Uint8Array;
};

export type RawGroupClientClusterRow = {
  blob: Uint8Array;
  count: number;
  msgType: number;
  subType: number;
};

/**
 * 仅执行 `GROUP BY` SQL 读取原始 `40801` 分组，供 Worker 线程异步做离线端簇推断。
 *
 * - 带时间窗口且存在 `40050` 前导索引时显式 `INDEXED BY`，避免 SQLite 误选
 *   `(40011, 40012, ...)` 复合索引把极小年份拖成千万级全表扫描；行数超过阈值时按
 *   时间子窗分片并在超时时二分细化，片间检查 `AbortSignal`；
 * - 无时间索引或全历史窗口时改走 `rowid` 顺序 `MATERIALIZED` 分块扫描，遇到执行超时
 *   自动缩块重试，绝不单句扫爆千万行。
 */
export async function readRawClientClusterGroups(
  db: QqDb,
  table: 'c2c_msg_table' | 'group_msg_table',
  scope: OfflineClientClusterScope,
  opts: { startTime?: number; endTime?: number } = {},
): Promise<RawC2cClientClusterRow[] | RawGroupClientClusterRow[]> {
  const signal = databaseRequestSignal();
  signal?.throwIfAborted();

  const columns = await db.tableColumns(table);
  if (
    !columns.has('40013') ||
    !columns.has('40011') ||
    !columns.has('40012') ||
    !columns.has('40801')
  ) {
    return [];
  }

  const baseConditions = [
    `"40013" = 0`,
    scope === 'c2c'
      ? `("40011" = 2 AND "40012" = 1)`
      : `(("40011" = 2 AND "40012" = 1) OR ("40011" = 9 AND "40012" = 33))`,
    `length("40801") > 0`,
  ];
  const hasTimeCol = columns.has('40050');
  const startTime =
    hasTimeCol && opts.startTime != null && opts.startTime > 0 ? opts.startTime : undefined;
  const endTime = hasTimeCol && opts.endTime != null && opts.endTime > 0 ? opts.endTime : undefined;

  const hasPeer = scope === 'c2c' && columns.has('40021');
  const hasBody = scope === 'c2c' && columns.has('40800');
  const firstExpr =
    scope === 'c2c' && columns.has('40003') && columns.has('40005')
      ? '("40003"=1 AND "40005"=1)'
      : '0';

  const c2cAcc = new Map<string, RawC2cClientClusterRow>();
  const groupAcc = new Map<string, RawGroupClientClusterRow>();

  const runDirectQuery = async (
    windowStart: number | undefined,
    windowEnd: number | undefined,
    indexClause: string,
  ): Promise<void> => {
    signal?.throwIfAborted();
    const conditions = [...baseConditions];
    const params: SqlValue[] = [];
    if (windowStart !== undefined) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(windowStart));
    }
    if (windowEnd !== undefined) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(windowEnd));
    }
    const filter = conditions.join(' AND ');
    if (scope === 'c2c') {
      const sql = `SELECT ${hasPeer ? '"40021"' : "''"}, "40801", COUNT(*), ${firstExpr},
        ${hasBody ? promptBody : 'NULL'} FROM ${table}${indexClause} WHERE ${filter} GROUP BY 1,2,4,5`;
      const rows = await db.query(sql, params);
      mergeC2cRawRows(c2cAcc, rows, hasPeer);
      return;
    }
    const rows = await db.query(
      `SELECT "40801", COUNT(*), "40011", "40012" FROM ${table}${indexClause} WHERE ${filter}
       GROUP BY "40801", "40011", "40012"`,
      params,
    );
    mergeGroupRawRows(groupAcc, rows);
  };

  const runRowidChunked = async (
    windowStart: number | undefined,
    windowEnd: number | undefined,
  ): Promise<void> => {
    signal?.throwIfAborted();
    const maxRow = (await db.query(`SELECT MAX(rowid) FROM ${table}`))[0]?.[0];
    if (maxRow == null) return;
    const endRowId = BigInt(maxRow as bigint);

    const conditions = [...baseConditions];
    const timeParams: SqlValue[] = [];
    if (windowStart !== undefined) {
      conditions.push(`"40050" >= ?`);
      timeParams.push(BigInt(windowStart));
    }
    if (windowEnd !== undefined) {
      conditions.push(`"40050" < ?`);
      timeParams.push(BigInt(windowEnd));
    }
    const filter = conditions.join(' AND ');
    const timeSelect = hasTimeCol ? ',"40050"' : '';

    let cursor: SqlValue | undefined;
    let limit = ROWID_CHUNK_SIZE;
    let deadline = performance.now() + 16;

    for (;;) {
      signal?.throwIfAborted();
      const rowidWhere = cursor === undefined ? 'rowid <= ?' : 'rowid <= ? AND rowid > ?';
      const rowidParams: SqlValue[] =
        cursor === undefined ? [endRowId, BigInt(limit)] : [endRowId, cursor, BigInt(limit)];

      let rows: SqlRow[];
      try {
        if (scope === 'c2c') {
          const sql = `WITH page AS MATERIALIZED (
              SELECT rowid, ${hasPeer ? '"40021" AS peer' : "'' AS peer"}, "40011", "40012", "40013"${timeSelect}, "40801",
                     ${firstExpr} AS is_first, ${hasBody ? promptBody : 'NULL'} AS prompt_body
              FROM ${table}
              WHERE ${rowidWhere}
              ORDER BY rowid ASC
              LIMIT ?
            )
            SELECT 0 AS kind, peer, "40801", COUNT(*), is_first, prompt_body, NULL AS last_rowid
            FROM page
            WHERE ${filter}
            GROUP BY peer, "40801", is_first, prompt_body
            UNION ALL
            SELECT 1 AS kind, NULL, NULL, COUNT(*), NULL, NULL, MAX(rowid) AS last_rowid
            FROM page`;
          rows = await db.query(sql, [...rowidParams, ...timeParams]);
        } else {
          const sql = `WITH page AS MATERIALIZED (
              SELECT rowid, "40011", "40012", "40013"${timeSelect}, "40801"
              FROM ${table}
              WHERE ${rowidWhere}
              ORDER BY rowid ASC
              LIMIT ?
            )
            SELECT 0 AS kind, "40801", COUNT(*), "40011", "40012", NULL AS last_rowid
            FROM page
            WHERE ${filter}
            GROUP BY "40801", "40011", "40012"
            UNION ALL
            SELECT 1 AS kind, NULL, COUNT(*), NULL, NULL, MAX(rowid) AS last_rowid
            FROM page`;
          rows = await db.query(sql, [...rowidParams, ...timeParams]);
        }
      } catch (error) {
        if (isExecutionTimeout(error) && limit > MIN_ROWID_CHUNK_SIZE) {
          limit = Math.max(MIN_ROWID_CHUNK_SIZE, Math.floor(limit / 2));
          await yieldToEventLoop(undefined, { signal });
          continue;
        }
        throw error;
      }

      let scanned = 0;
      let lastRowId: SqlValue | undefined;
      const dataRows: SqlRow[] = [];
      const lastCol = scope === 'c2c' ? 6 : 5;
      const countCol = scope === 'c2c' ? 3 : 2;
      for (const row of rows) {
        if (Number(row[0]) === 1) {
          scanned = Number(row[countCol] ?? 0);
          lastRowId = row[lastCol];
        } else {
          dataRows.push(row);
        }
      }
      if (scope === 'c2c') mergeC2cRawRows(c2cAcc, dataRows, hasPeer, 1);
      else mergeGroupRawRows(groupAcc, dataRows, 1);

      if (
        scanned === 0 ||
        lastRowId === null ||
        lastRowId === undefined ||
        scanned < limit ||
        BigInt(lastRowId as bigint) >= endRowId
      ) {
        break;
      }
      cursor = lastRowId;
      if (performance.now() >= deadline) {
        await yieldToEventLoop(undefined, { signal });
        deadline = performance.now() + 16;
      }
    }
  };

  const hasStartBound = startTime !== undefined;
  const coveringTimeIndex = hasStartBound
    ? await db.findIndexPrefix(table, ['40050', '40013'])
    : undefined;
  const timeIndex = hasStartBound
    ? (coveringTimeIndex ?? (await db.findIndexPrefix(table, ['40050'])))
    : undefined;

  if (timeIndex) {
    const indexClause = indexedByClause(timeIndex);
    const hasSrcIndex = coveringTimeIndex === timeIndex;
    const countConds: string[] = [];
    const countParams: SqlValue[] = [];
    if (startTime !== undefined) {
      countConds.push(`"40050" >= ?`);
      countParams.push(BigInt(startTime));
    }
    if (endTime !== undefined) {
      countConds.push(`"40050" < ?`);
      countParams.push(BigInt(endTime));
    }
    if (hasSrcIndex) countConds.push(`"40013" = 0`);

    const countRows = await db.query(
      `SELECT COUNT(*) FROM ${table}${indexClause} WHERE ${countConds.join(' AND ')}`,
      countParams,
    );
    const estimated = Number(countRows[0]?.[0] ?? 0);
    if (estimated <= 0) return [];

    let needsSlicing = estimated > TIME_SLICE_TARGET_ROWS;
    if (!needsSlicing) {
      try {
        await runDirectQuery(startTime, endTime, indexClause);
        return scope === 'c2c' ? [...c2cAcc.values()] : [...groupAcc.values()];
      } catch (error) {
        if (!isExecutionTimeout(error)) throw error;
        needsSlicing = true;
      }
    }

    if (needsSlicing) {
      let lo = startTime;
      if (lo === undefined) {
        const minConds = [`"40050" > 0`];
        const minParams: SqlValue[] = [];
        if (endTime !== undefined) {
          minConds.push(`"40050" < ?`);
          minParams.push(BigInt(endTime));
        }
        const minRows = await db.query(
          `SELECT MIN("40050") FROM ${table}${indexClause} WHERE ${minConds.join(' AND ')}`,
          minParams,
        );
        const minVal = minRows[0]?.[0];
        if (minVal == null) return [];
        lo = Number(minVal);
      }
      let hi = endTime;
      if (hi === undefined) {
        const maxRows = await db.query(
          `SELECT MAX("40050") FROM ${table}${indexClause} WHERE "40050" >= ?`,
          [BigInt(lo)],
        );
        const maxVal = maxRows[0]?.[0];
        if (maxVal == null) return [];
        hi = Number(maxVal) + 1;
      }
      if (hi <= lo) return [];

      const span = hi - lo;
      const sliceCount = Math.max(
        2,
        Math.min(MAX_TIME_SLICES, Math.min(span, Math.ceil(estimated / TIME_SLICE_TARGET_ROWS))),
      );
      const step = Math.max(1, Math.ceil(span / sliceCount));
      const stack: Array<[number, number]> = [];
      for (let cursor = lo; cursor < hi; cursor += step) {
        stack.push([cursor, Math.min(hi, cursor + step)]);
      }
      stack.reverse();

      let deadline = performance.now() + 16;
      while (stack.length > 0) {
        signal?.throwIfAborted();
        const [sliceStart, sliceEnd] = stack.pop()!;
        try {
          await runDirectQuery(sliceStart, sliceEnd, indexClause);
        } catch (error) {
          if (!isExecutionTimeout(error)) throw error;
          if (sliceEnd - sliceStart > 1) {
            const mid = sliceStart + Math.floor((sliceEnd - sliceStart) / 2);
            stack.push([mid, sliceEnd]);
            stack.push([sliceStart, mid]);
          } else {
            await runRowidChunked(sliceStart, sliceEnd);
          }
        }
        if (performance.now() >= deadline) {
          await yieldToEventLoop(undefined, { signal });
          deadline = performance.now() + 16;
        }
      }
      return scope === 'c2c' ? [...c2cAcc.values()] : [...groupAcc.values()];
    }
  }

  await runRowidChunked(startTime, endTime);
  return scope === 'c2c' ? [...c2cAcc.values()] : [...groupAcc.values()];
}

/** 纯内存对 `readRawClientClusterGroups` 输出做 `40801` 离线端簇推断与聚合（可运行在 Worker 中）。 */
export function classifyRawClientClusterGroups(
  scope: 'c2c',
  rows: readonly RawC2cClientClusterRow[],
): ClientClusterTally;
export function classifyRawClientClusterGroups(
  scope: 'group',
  rows: readonly RawGroupClientClusterRow[],
): ClientClusterTally;
export function classifyRawClientClusterGroups(
  scope: OfflineClientClusterScope,
  rows: readonly RawC2cClientClusterRow[] | readonly RawGroupClientClusterRow[],
): ClientClusterTally {
  const totals = emptyClientClusterCounts();
  const botBySource = emptyBotSourceCounts();
  if (scope === 'c2c') {
    const cache = new Map<
      string,
      {
        kind: 'android-main' | 'ios-ipad' | 'desktop' | 'bot';
        botSource?: ConfirmedBotSourceKind;
      } | null
    >();
    const byPeer = new Map<string, PeerClusterTally>();
    const classifyBlob = (blob: Uint8Array) => {
      const key = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).toString('latin1');
      let hit = cache.get(key);
      if (hit === undefined) {
        const inferred = inferOfflineClientClusterFromBlob('c2c', blob, 2, 1, 0);
        hit = inferred ? { kind: inferred.kind, botSource: inferred.botSource } : null;
        cache.set(key, hit);
      }
      return hit;
    };
    for (const row of rows as readonly RawC2cClientClusterRow[]) {
      if (row.count <= 0) continue;
      const inferred =
        row.isFirst || row.promptBody
          ? (() => {
              const hit = inferOfflineClientClusterFromBlob(
                'c2c',
                row.blob,
                2,
                1,
                0,
                row.promptBody,
                row.isFirst ? { seq: 1, clientSeq: 1 } : undefined,
              );
              return hit ? { kind: hit.kind, botSource: hit.botSource } : null;
            })()
          : classifyBlob(row.blob);
      if (!inferred) continue;
      addCluster(totals, inferred.kind, row.count, botBySource, inferred.botSource);
      if (!row.peerUid) continue;
      let bucket = byPeer.get(row.peerUid);
      if (!bucket) {
        bucket = { peerUid: row.peerUid, ...emptyClientClusterCounts() };
        byPeer.set(row.peerUid, bucket);
      }
      addCluster(bucket, inferred.kind, row.count);
    }
    return {
      totals,
      peers: [...byPeer.values()],
      ...(totals.bot > 0 ? { botBySource } : {}),
    };
  }

  for (const row of rows as readonly RawGroupClientClusterRow[]) {
    if (row.count <= 0) continue;
    // 引用和纯文本可能有相同装扮，只有后者能推断苹果或桌面。
    const inferred = inferOfflineClientClusterFromBlob(
      'group',
      row.blob,
      row.msgType,
      row.subType,
      0,
    );
    if (!inferred) continue;
    addCluster(totals, inferred.kind, row.count, botBySource, inferred.botSource);
  }
  return {
    totals,
    peers: [],
    ...(totals.bot > 0 ? { botBySource } : {}),
  };
}

/**
 * 基于 `GROUP BY` 折叠后的 `40801` BLOB 统计离线参考端簇。
 *
 * - 仅统计收到的消息（`40013=0`），避免混入本机或 WeqBot 发包骨架；
 * - 私聊限 `40011/40012 = 2/1` 并按对端 `40021` 分组，可兼顾好友常用设备画像；
 * - 群聊限 `2/1` 与 `9/33`，不读取超大 `"40800"` 正文列；
 * - 缺 `40013` 列的精简夹具或旧库直接返回空结果，避免把本人消息误计为收到。
 */
export async function tallyClientClustersFromTable(
  db: QqDb,
  table: 'c2c_msg_table' | 'group_msg_table',
  scope: OfflineClientClusterScope,
  opts: { startTime?: number; endTime?: number } = {},
): Promise<ClientClusterTally> {
  if (scope === 'c2c') {
    const rows = (await readRawClientClusterGroups(
      db,
      table,
      'c2c',
      opts,
    )) as RawC2cClientClusterRow[];
    return classifyRawClientClusterGroups('c2c', rows);
  }
  const rows = (await readRawClientClusterGroups(
    db,
    table,
    'group',
    opts,
  )) as RawGroupClientClusterRow[];
  return classifyRawClientClusterGroups('group', rows);
}

/**
 * 按 `(40027, 40003)` 轻量核对候选私聊 `seq` 是否属于好友验证消息上下文：
 * 同 `seq` 存在「以上为验证消息」灰条（`40011=5, 40012=12`），
 * 或 `seq + 1` 为好友通过自动打招呼（`40011=2, 40012=1, 40005=10` + 固定文案）。
 */
export async function findFriendVerifyContextSeqs(
  db: QqDb,
  partition: string | bigint,
  seqs: readonly (bigint | number | string)[],
  table = 'c2c_msg_table',
): Promise<Set<string>> {
  const unique: bigint[] = [];
  const seen = new Set<string>();
  for (const raw of seqs) {
    let seq: bigint;
    try {
      seq = typeof raw === 'bigint' ? raw : BigInt(raw);
    } catch {
      continue;
    }
    if (seq <= 0n) continue;
    const key = seq.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(seq);
  }
  const matched = new Set<string>();
  if (!unique.length) return matched;
  const cols = await db.tableColumns(table);
  if (
    !cols.has('40027') ||
    !cols.has('40003') ||
    !cols.has('40011') ||
    !cols.has('40012') ||
    !cols.has('40800')
  ) {
    return matched;
  }
  const hasClientSeq = cols.has('40005');
  const partValue: SqlValue = typeof partition === 'bigint' ? partition : partition;
  if (partValue === 0n || partValue === '0') return matched;
  const CHUNK_SIZE = 400;
  for (let offset = 0; offset < unique.length; offset += CHUNK_SIZE) {
    const chunk = unique.slice(offset, offset + CHUNK_SIZE);
    const seqPlaceholders = chunk.map(() => '?').join(',');
    const tipRows = await db.query(
      `SELECT DISTINCT "40003" FROM ${table}
        WHERE "40027" = ?
          AND "40003" IN (${seqPlaceholders})
          AND "40011" = 5
          AND "40012" = 12
          AND instr("40800", CAST('以上为验证消息' AS BLOB)) > 0`,
      [partValue, ...chunk],
    );
    for (const [seq] of tipRows) {
      if (seq != null) matched.add(String(seq));
    }
  }
  if (hasClientSeq && matched.size < unique.length) {
    const remaining = unique.filter((s) => !matched.has(s.toString()));
    for (let offset = 0; offset < remaining.length; offset += CHUNK_SIZE) {
      const nextSeqs = remaining.slice(offset, offset + CHUNK_SIZE).map((s) => s + 1n);
      const nextPlaceholders = nextSeqs.map(() => '?').join(',');
      const greetingRows = await db.query(
        `SELECT DISTINCT "40003" FROM ${table}
          WHERE "40027" = ?
            AND "40003" IN (${nextPlaceholders})
            AND "40011" = 2
            AND "40012" = 1
            AND "40005" = 10
            AND length("40800") <= 512
            AND instr("40800", CAST(? AS BLOB)) > 0`,
        [partValue, ...nextSeqs, FRIEND_ACCEPT_GREETING_TEXT],
      );
      for (const [nextSeq] of greetingRows) {
        if (nextSeq == null) continue;
        const prev = BigInt(nextSeq as bigint | number | string) - 1n;
        if (prev > 0n && seen.has(prev.toString())) matched.add(prev.toString());
      }
    }
  }
  return matched;
}

/** 按会话索引限定窗口。群里先截取最近消息，再筛发言人，避免为不活跃成员遍历大群。 */
export async function readContactDeviceSamples(
  db: QqDb,
  scope: OfflineClientClusterScope,
  partition: string | bigint,
  uid: string,
) {
  const table = scope === 'group' ? 'group_msg_table' : 'c2c_msg_table';
  const withBody = scope === 'c2c' && (await db.tableColumns(table)).has('40800');
  const innerBody = withBody ? `, ${privateDeviceBody} AS "pic40800"` : ', NULL AS "pic40800"';
  const rows = await db.query(
    `SELECT "40003", "40005", "40050", "40801","40011","40012","pic40800" FROM (
       SELECT "40003","40005","40050","40801","40020","40013","40011","40012","40001"${innerBody}
       FROM ${table} WHERE "40027" = ?
       ORDER BY "40003" DESC, "40050" DESC, "40001" DESC LIMIT 4096
     ) WHERE "40020" = ? AND "40013" = 0 AND "40011" IN (2,6,8,9)
     ORDER BY "40003", "40050", "40001"`,
    [partition, uid],
  );
  const samples = rows.map(([seq, clientSeq, time, blob, type, sub, body]) => ({
    seq: String(seq),
    clientSeq: scope === 'c2c' ? Number(clientSeq) : 0,
    time: Number(time),
    msgType: Number(type),
    subType: Number(sub),
    cluster:
      blob instanceof Uint8Array
        ? inferOfflineClientClusterFromBlob(
            scope,
            blob,
            Number(type),
            Number(sub),
            0,
            body instanceof Uint8Array ? body : undefined,
            { seq: Number(seq), clientSeq: Number(clientSeq) },
          )?.kind
        : undefined,
  }));
  if (scope === 'c2c') {
    const verifyCandidates = samples
      .filter(
        (s) =>
          s.cluster === 'desktop' &&
          s.clientSeq === 1 &&
          Number(s.seq) > 1 &&
          s.msgType === 2 &&
          s.subType === 1,
      )
      .map((s) => s.seq);
    if (verifyCandidates.length > 0) {
      const verified = await findFriendVerifyContextSeqs(db, partition, verifyCandidates, table);
      if (verified.size > 0) {
        for (const s of samples) {
          if (s.cluster === 'desktop' && s.clientSeq === 1 && verified.has(s.seq)) {
            s.cluster = undefined;
          }
        }
      }
    }
  }
  return samples.map(({ seq, clientSeq, time, cluster }) => ({
    seq,
    clientSeq,
    time,
    cluster,
  }));
}
