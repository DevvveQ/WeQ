import { inferOfflineClientClusterFromBlob, type OfflineClientClusterKind } from '@weq/codec';
import type { SqlValue } from '@weq/native';
import type { QqDb } from '../qq_db';
import { withDatabasePriority, databaseRequestSignal } from '../query_schedule';

export interface PersonHistoryRequest {
  uid: string;
  self: boolean;
  kind: 'group' | 'c2c';
  groupCode?: string;
  /** 上页的末行，向前续读；after 则是上一轮已读的最高行号。 */
  cursor?: string;
  after?: string;
  limit: number;
  signal?: AbortSignal;
}

export interface PersonHistoryRecentRequest extends Omit<PersonHistoryRequest, 'cursor' | 'after'> {
  groupSources?: readonly { conv: string; seq: string }[];
}

export interface PersonHistoryRow {
  kind: PersonHistoryRequest['kind'];
  conv: string;
  msgId: string;
  seq: string;
  time: number;
  nickname?: string;
  card?: string;
  clientSeq: number;
  cluster?: OfflineClientClusterKind;
  isSelf: boolean;
  sendType?: number;
}

export interface PersonHistoryPage {
  rows: PersonHistoryRow[];
  scanned: number;
  nextCursor?: string;
  /** 首批的最高行号仅在整轮完成后用作下轮 after，包括没有匹配消息的首批。 */
  highWater?: string;
}

export function readPersonHistoryPage(
  qq: QqDb,
  request: PersonHistoryRequest,
): Promise<PersonHistoryPage> {
  return withDatabasePriority(
    'background',
    () => readPage(qq, request),
    request.signal ?? databaseRequestSignal(),
  );
}

type Sample =
  | { partition: string | bigint; offset: number }
  | { pairs: string[][]; offset: number };

/** 有会话索引时取对应会话的最近一段，否则沿用全表的有界窗口。 */
export function readPersonHistoryRecent(
  qq: QqDb,
  request: PersonHistoryRecentRequest,
  sortNo?: bigint,
) {
  return withDatabasePriority(
    'background',
    async () => {
      databaseRequestSignal()?.throwIfAborted();
      const group = request.kind === 'group';
      const table = group ? 'group_msg_table' : 'c2c_msg_table';
      const partition = group ? request.groupCode : sortNo;
      const sources = group && !partition ? request.groupSources : undefined;
      const limit = Math.min(4096, request.limit);
      let sample: Sample | undefined;
      if (
        (partition !== undefined || sources?.length) &&
        (await qq.hasIndexPrefix(table, ['40027', '40003']))
      ) {
        if (partition !== undefined) sample = { partition, offset: 0 };
        else if (sources) {
          const pairs = sources
            .slice(0, limit)
            .filter((source) => /^[1-9]\d*$/.test(source.seq))
            .map(({ conv, seq }) => [conv, seq]);
          sample = { pairs, offset: 0 };
        }
      }
      let cursor: string | undefined;
      let scanned = 0;
      const rows = new Map<string, PersonHistoryRow>();
      while (scanned < limit) {
        const batch = await readPage(
          qq,
          { ...request, cursor, limit: Math.min(256, limit - scanned) },
          sample,
        );
        for (const row of batch.rows) rows.set(`${row.conv}:${row.msgId}`, row);
        if (!batch.nextCursor) break;
        scanned += batch.scanned;
        if (sample) sample.offset = scanned;
        else cursor = batch.nextCursor;
      }
      return Array.from(rows.values());
    },
    request.signal ?? databaseRequestSignal(),
  );
}

function sourceWindow(table: string, request: PersonHistoryRequest, sample?: Sample) {
  const { uid, kind, groupCode, cursor, after } = request;
  if (sample && 'pairs' in sample) {
    return {
      sql: `SELECT key AS rid, ? AS uid, json_extract(value,'$[0]') AS conv,
                   CAST(json_extract(value,'$[1]') AS INTEGER) AS seq
            FROM json_each(?) LIMIT ?`,
      match: 'm."40027"=page.conv AND m."40003"=page.seq AND m."40020"=page.uid',
      params: [
        uid,
        JSON.stringify(sample.pairs.slice(sample.offset, sample.offset + request.limit)),
      ],
    };
  }
  if (sample) {
    return {
      sql: `SELECT rowid AS rid, ? AS uid FROM ${table} WHERE "40027"=?
           ORDER BY "40003" DESC LIMIT ?,?`,
      match: 'm.rowid=page.rid AND m."40020"=page.uid',
      params: [uid, sample.partition, sample.offset],
    };
  }
  const group = kind === 'group';
  const params: SqlValue[] = [uid];
  const bounds: string[] = [];
  if (group && groupCode) params.push(groupCode);
  if (cursor !== undefined) {
    bounds.push('rowid < ?');
    params.push(BigInt(cursor));
  }
  if (after !== undefined) {
    bounds.push('rowid > ?');
    params.push(BigInt(after));
  }
  return {
    sql: `SELECT rowid AS rid, "40020"=? ${group && groupCode ? 'AND "40027"=?' : ''} AS wanted
       FROM ${table} NOT INDEXED ${bounds.length ? `WHERE ${bounds.join(' AND ')}` : ''}
       ORDER BY rowid DESC LIMIT ?`,
    match: 'page.wanted AND m.rowid=page.rid',
    params,
  };
}

async function readPage(
  qq: QqDb,
  request: PersonHistoryRequest,
  sample?: Sample,
): Promise<PersonHistoryPage> {
  const { self, kind, limit } = request;
  databaseRequestSignal()?.throwIfAborted();
  const group = kind === 'group';
  const table = group ? 'group_msg_table' : 'c2c_msg_table';
  const columns = await qq.tableColumns(table);
  if (!columns.size) return { rows: [], scanned: 0 };
  const field = (column: string) => (columns.has(column) ? `m."${column}"` : 'NULL');
  const window = sourceWindow(table, request, sample);
  const conversation = group ? '40027' : '40021';
  const valid = group ? 'CAST(m."40027" AS INTEGER)>0' : `m."40021" GLOB 'u_?*'`;
  // 与称呼索引一样先限定本批物理行数。只为命中的消息回表读 40801，避免冷门成员一次读穿整库。
  const page = await qq.queryPage(
    `WITH page AS MATERIALIZED (${window.sql})
     SELECT m."40001",m."40003",m."40050",m."${conversation}",${field('40093')},
       ${group ? field('40090') : 'NULL'},${group ? 'NULL' : field('40005')},
       ${field('40013')},m."40011",${field('40012')},${field('40801')},
       ${!group && columns.has('40800') ? `CASE WHEN m."40011"=2 AND ${field('40012')} IN (2,4096) THEN m."40800" END` : 'NULL'}
     FROM page CROSS JOIN ${table} m ON ${window.match}
     WHERE m."40011">1 AND m."40011"<>5 AND m."40050">0 AND ${valid}
     UNION ALL SELECT min(rid),max(rid),count(*),NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL FROM page`,
    window.params,
    limit,
  );
  const [low, high, count] = page.rows.pop()!;
  const scanned = Number(count);
  const rows = page.rows.map(
    ([id, seq, time, conv, nickname, card, clientSeq, send, type, sub, blob, body]) => {
      const sendType = send == null ? undefined : Number(send);
      return {
        kind,
        conv: String(conv),
        msgId: String(id),
        seq: String(seq ?? 0),
        time: Number(time),
        nickname: typeof nickname === 'string' ? nickname.trim() || undefined : undefined,
        card: typeof card === 'string' ? card.trim() || undefined : undefined,
        clientSeq: Number(clientSeq ?? 0),
        isSelf: self,
        sendType,
        cluster:
          blob instanceof Uint8Array
            ? inferOfflineClientClusterFromBlob(
                kind,
                blob,
                Number(type),
                sub == null ? null : Number(sub),
                sendType ?? null,
                body instanceof Uint8Array ? body : undefined,
              )?.kind
            : undefined,
      };
    },
  );
  return {
    rows,
    scanned,
    nextCursor: scanned === page.limit ? String(low) : undefined,
    highWater: high == null ? undefined : String(high),
  };
}
