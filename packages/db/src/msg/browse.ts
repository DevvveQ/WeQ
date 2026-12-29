import type { SqlRow, SqlValue } from '@weq/native';
import type { QqDb } from '../qq_db';
import { toBigint } from './util';

export interface BrowseCursor {
  time: number | bigint;
  rowId: string;
}
export interface BrowseFilter {
  messageIds?: string[];
  /** 入群记录等系统事件只读取灰条候选，避免把普通消息正文送入解码。 */
  grayTipsOnly?: boolean;
  start?: number;
  end?: number;
  sender?: string;
  senders?: string[];
  /** 已确认的同一人的 QQ 号，兼容缺 UID 的旧消息；与 sender 取并集。 */
  senderUin?: string;
  /**
   * 群聊按发送者浏览时一并召回缺少个人发送者列（40020 为空或群号且 40033=0）的
   * 灰条候选行（40011=5），交由上层按解码元素归因发送者。默认关闭以免污染纯 DB 扫描。
   */
  includeUnattributedGrayTips?: boolean;
}
export type BrowseDirection = 'older' | 'newer';
const BROWSE_TIME = 'COALESCE("40050",0)';

export function browseRow<T>(
  [id, ...fields]: SqlRow,
  timeIndex: number,
  bodyIndex: number,
  decode: (fields: SqlRow) => T,
) {
  const body = fields[bodyIndex];
  return {
    rowId: String(id),
    time: toBigint(fields[timeIndex]),
    body: body instanceof Uint8Array ? body : undefined,
    decode: () => decode(fields),
  };
}

export function browseConditions(
  clause: string,
  value: SqlValue | SqlValue[],
  filter: BrowseFilter,
  cursor?: BrowseCursor,
  direction: BrowseDirection = 'older',
  time = BROWSE_TIME,
) {
  const where = [clause];
  const params: SqlValue[] = Array.isArray(value) ? [...value] : [value];
  if (filter.grayTipsOnly) where.push('"40011"=5');
  if (filter.messageIds !== undefined) {
    where.push('"40001" IN (SELECT CAST(value AS INTEGER) FROM json_each(?))');
    params.push(JSON.stringify(filter.messageIds));
  }
  if (filter.start !== undefined) {
    where.push('"40050">=?');
    params.push(BigInt(filter.start));
  }
  if (filter.end !== undefined) {
    where.push('"40050"<=?');
    params.push(BigInt(filter.end));
  }
  const unattributedGrayTipSql =
    '("40011"=5 AND (COALESCE("40020",\'\') IN (\'\',\'0\') OR "40020"=CAST("40027" AS TEXT)) AND COALESCE("40033",0)=0)';
  const bindUin = (value: string): SqlValue => (/^[1-9]\d*$/.test(value) ? BigInt(value) : value);
  const wrapSenderClause = (sql: string) =>
    filter.includeUnattributedGrayTips ? `(${sql} OR ${unattributedGrayTipSql})` : sql;
  if (filter.senderUin) {
    const uinParam = bindUin(filter.senderUin);
    if (filter.sender && filter.sender !== filter.senderUin) {
      where.push(wrapSenderClause('("40020"=? OR "40020"=? OR "40033"=?)'));
      params.push(filter.sender, filter.senderUin, uinParam);
    } else {
      where.push(wrapSenderClause('("40020"=? OR "40033"=?)'));
      params.push(filter.senderUin, uinParam);
    }
  } else if (filter.sender) {
    where.push(wrapSenderClause('("40020"=? OR "40033"=?)'));
    params.push(filter.sender, bindUin(filter.sender));
  }
  if (filter.senders?.length) {
    where.push(
      wrapSenderClause(
        `("40020" IN (SELECT value FROM json_each(?)) OR "40033" IN (SELECT CAST(value AS INTEGER) FROM json_each(?) WHERE value NOT GLOB '*[^0-9]*'))`,
      ),
    );
    const senders = JSON.stringify(filter.senders);
    params.push(senders, senders);
  }
  if (cursor) {
    const comparison = direction === 'older' ? '<' : '>';
    // 显式时间范围让 SQLite 可以从索引定位，再按 rowid 处理同一秒的边界。
    where.push(`${time}${comparison}=? AND (${time}${comparison}? OR rowid${comparison}?)`);
    params.push(BigInt(cursor.time), BigInt(cursor.time), BigInt(cursor.rowId));
  }
  return { clause: where.join(' AND '), params };
}

/** 先按轻量时间键取页，再在同一读快照按 rowid 取正文，避免把 BLOB 放入候选排序。
 * 列项为 `null` 时直接在 SQL 投影 `NULL`，兼容旧库缺失的可选列而无需下游数组拼补。 */
export function queryBrowsePage(
  qq: QqDb,
  table: string,
  columns: readonly (string | null)[],
  partition: { from?: string; clause: string; value: SqlValue | SqlValue[] },
  filter: BrowseFilter,
  cursor: BrowseCursor | undefined,
  limit: number,
  direction: BrowseDirection,
) {
  const from = partition.from ?? table;
  const order = direction === 'older' ? 'DESC' : 'ASC';
  const orderPage = `ORDER BY send_time ${order},id ${order} LIMIT ?`;
  const conditions = (time: string) =>
    browseConditions(partition.clause, partition.value, filter, cursor, direction, time);
  const dated = conditions('"40050"');
  const params = [...dated.params, BigInt(limit)];
  // 用原列定位游标并按时间索引取一页。日期筛选会自然排除 NULL。
  let page = `SELECT rowid AS id,"40050" AS send_time FROM ${from}
              WHERE ${dated.clause} AND "40050" IS NOT NULL ${orderPage}`;
  if (filter.start === undefined && filter.end === undefined) {
    // NULL 与 0 按行号混排。只扣除严格排在 0 前的行，满页时跳过空时间扫描。
    const undated = conditions('0');
    const beforeZero = direction === 'older' ? '>' : '<';
    page = `WITH dated AS MATERIALIZED (${page})
            SELECT id,send_time FROM dated
            UNION ALL
            SELECT id,0 FROM (
              SELECT rowid AS id FROM ${from}
              WHERE ${undated.clause} AND "40050" IS NULL
              ORDER BY rowid ${order}
              LIMIT ? - (SELECT COUNT(*) FROM dated WHERE send_time${beforeZero}0)
            )
            ${orderPage}`;
    params.push(...undated.params, BigInt(limit), BigInt(limit));
  }
  const fields = columns.map((column) => (column === null ? 'NULL' : `m."${column}"`)).join(',');
  return qq.query(
    `WITH page AS MATERIALIZED (${page})
     SELECT page.id,${fields} FROM page CROSS JOIN ${table} m ON m.rowid=page.id
     ORDER BY page.send_time ${order},page.id ${order}`,
    params,
  );
}
