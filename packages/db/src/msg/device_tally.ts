import { inferOfflineClientClusterFromBlob, type OfflineClientClusterScope } from '@weq/codec';
import type { SqlValue } from '@weq/native';
import type { QqDb } from '../qq_db';
import type { ClientClusterCounts, ClientClusterTally, PeerClusterTally } from './types';

// 只将短提示候选交给 codec 核对全文，避免历史扫描传输所有私聊文本。
const promptBody = `CASE WHEN length("40800") <= 512 AND instr("40800", CAST('请' AS BLOB)) > 0 THEN "40800" END`;
export const privateDeviceBody = `CASE WHEN "40011" = 2 THEN CASE
  WHEN "40012" IN (2,4096) THEN "40800"
  WHEN "40012" = 1 THEN ${promptBody} END END`;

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
) {
  if (kind === 'android-main') counts.android += delta;
  else if (kind === 'ios-ipad') counts.ios += delta;
  else if (kind === 'desktop') counts.desktop += delta;
  else counts.bot += delta;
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
 */
export async function readRawClientClusterGroups(
  db: QqDb,
  table: 'c2c_msg_table' | 'group_msg_table',
  scope: OfflineClientClusterScope,
  opts: { startTime?: number; endTime?: number } = {},
): Promise<RawC2cClientClusterRow[] | RawGroupClientClusterRow[]> {
  const columns = await db.tableColumns(table);
  if (
    !columns.has('40013') ||
    !columns.has('40011') ||
    !columns.has('40012') ||
    !columns.has('40801')
  ) {
    return [];
  }

  const conditions = [
    `"40013" = 0`,
    scope === 'c2c'
      ? `("40011" = 2 AND "40012" = 1)`
      : `(("40011" = 2 AND "40012" = 1) OR ("40011" = 9 AND "40012" = 33))`,
    `length("40801") > 0`,
  ];
  const params: SqlValue[] = [];
  if (opts.startTime != null && opts.startTime > 0) {
    conditions.push(`"40050" >= ?`);
    params.push(BigInt(opts.startTime));
  }
  if (opts.endTime != null && opts.endTime > 0) {
    conditions.push(`"40050" < ?`);
    params.push(BigInt(opts.endTime));
  }

  const filter = conditions.join(' AND ');
  if (scope === 'c2c') {
    const hasPeer = columns.has('40021');
    const first = columns.has('40003') && columns.has('40005') ? '("40003"=1 AND "40005"=1)' : '0';
    const sql = `SELECT ${hasPeer ? '"40021"' : "''"}, "40801", COUNT(*), ${first},
      ${columns.has('40800') ? promptBody : 'NULL'} FROM ${table} WHERE ${filter} GROUP BY 1,2,4,5`;
    const rows = await db.query(sql, params);
    const out: RawC2cClientClusterRow[] = [];
    for (const row of rows) {
      const blob = row[1];
      const count = Number(row[2] ?? 0);
      if (!(blob instanceof Uint8Array) || blob.byteLength === 0 || count <= 0) continue;
      out.push({
        peerUid: hasPeer
          ? typeof row[0] === 'string'
            ? row[0]
            : row[0] == null
              ? ''
              : String(row[0])
          : '',
        blob,
        count,
        isFirst: Boolean(Number(row[3])),
        ...(row[4] instanceof Uint8Array ? { promptBody: row[4] } : {}),
      });
    }
    return out;
  }

  const rows = await db.query(
    `SELECT "40801", COUNT(*), "40011", "40012" FROM ${table} WHERE ${filter}
     GROUP BY "40801", "40011", "40012"`,
    params,
  );
  const out: RawGroupClientClusterRow[] = [];
  for (const row of rows) {
    const blob = row[0];
    const count = Number(row[1] ?? 0);
    if (!(blob instanceof Uint8Array) || blob.byteLength === 0 || count <= 0) continue;
    out.push({
      blob,
      count,
      msgType: Number(row[2]),
      subType: Number(row[3]),
    });
  }
  return out;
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
  if (scope === 'c2c') {
    const cache = new Map<string, 'android-main' | 'ios-ipad' | 'desktop' | 'bot' | null>();
    const byPeer = new Map<string, PeerClusterTally>();
    const classifyBlob = (blob: Uint8Array) => {
      const key = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).toString('latin1');
      let hit = cache.get(key);
      if (hit === undefined) {
        const inferred = inferOfflineClientClusterFromBlob('c2c', blob, 2, 1, 0);
        hit = inferred?.kind ?? null;
        cache.set(key, hit);
      }
      return hit;
    };
    for (const row of rows as readonly RawC2cClientClusterRow[]) {
      if (row.count <= 0) continue;
      const kind =
        row.isFirst || row.promptBody
          ? inferOfflineClientClusterFromBlob(
              'c2c',
              row.blob,
              2,
              1,
              0,
              row.promptBody,
              row.isFirst ? { seq: 1, clientSeq: 1 } : undefined,
            )?.kind
          : classifyBlob(row.blob);
      if (!kind) continue;
      addCluster(totals, kind, row.count);
      if (!row.peerUid) continue;
      let bucket = byPeer.get(row.peerUid);
      if (!bucket) {
        bucket = { peerUid: row.peerUid, ...emptyClientClusterCounts() };
        byPeer.set(row.peerUid, bucket);
      }
      addCluster(bucket, kind, row.count);
    }
    return { totals, peers: [...byPeer.values()] };
  }

  for (const row of rows as readonly RawGroupClientClusterRow[]) {
    if (row.count <= 0) continue;
    // 引用和纯文本可能有相同装扮，只有后者能推断苹果或桌面。
    const kind = inferOfflineClientClusterFromBlob(
      'group',
      row.blob,
      row.msgType,
      row.subType,
      0,
    )?.kind;
    if (!kind) continue;
    addCluster(totals, kind, row.count);
  }
  return { totals, peers: [] };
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
  return rows.map(([seq, clientSeq, time, blob, type, sub, body]) => ({
    seq: String(seq),
    clientSeq: scope === 'c2c' ? Number(clientSeq) : 0,
    time: Number(time),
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
}
