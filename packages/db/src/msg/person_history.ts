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

async function readPage(qq: QqDb, request: PersonHistoryRequest): Promise<PersonHistoryPage> {
  const { uid, self, kind, groupCode, cursor, after, limit } = request;
  databaseRequestSignal()?.throwIfAborted();
  const group = kind === 'group';
  const table = group ? 'group_msg_table' : 'c2c_msg_table';
  const columns = await qq.tableColumns(table);
  if (!columns.size) return { rows: [], scanned: 0 };
  const field = (column: string) => (columns.has(column) ? `m."${column}"` : 'NULL');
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
  const conversation = group ? '40027' : '40021';
  const valid = group ? 'CAST(m."40027" AS INTEGER)>0' : `m."40021" GLOB 'u_?*'`;
  // 与称呼索引一样先限定本批物理行数。只为命中的消息回表读 40801，避免冷门成员一次读穿整库。
  const page = await qq.queryPage(
    `WITH page AS MATERIALIZED (
       SELECT rowid AS rid, "40020"=? ${group && groupCode ? 'AND "40027"=?' : ''} AS wanted
       FROM ${table} NOT INDEXED ${bounds.length ? `WHERE ${bounds.join(' AND ')}` : ''}
       ORDER BY rowid DESC LIMIT ?
     )
     SELECT m."40001",m."40003",m."40050",m."${conversation}",${field('40093')},
       ${group ? field('40090') : 'NULL'},${group ? 'NULL' : field('40005')},
       ${field('40013')},m."40011",${field('40012')},${field('40801')}
     FROM page CROSS JOIN ${table} m ON m.rowid=page.rid
     WHERE page.wanted AND m."40011">1 AND m."40011"<>5 AND m."40050">0 AND ${valid}
     UNION ALL SELECT min(rid),max(rid),count(*),NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL FROM page`,
    params,
    limit,
  );
  const [low, high, count] = page.rows.pop()!;
  const scanned = Number(count);
  const rows = page.rows.map(
    ([id, seq, time, conv, nickname, card, clientSeq, send, type, sub, blob]) => {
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
