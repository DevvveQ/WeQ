import type { SqlRow, SqlValue } from '@weq/native';
import type { QqDb } from '../qq_db';
import {
  hasGroupSyncPlaceholderColumns,
  NOT_GROUP_SYNC_PLACEHOLDER_SQL,
  VALID_GROUP_PARTITION_SQL,
} from './group';
import { decodeBody } from './util';

export type CalendarTable =
  | 'group_msg_table'
  | 'c2c_msg_table'
  | 'dataline_msg_table'
  | 'service_assistant_msg_table'
  | 'guild_msg_table';
export interface CalendarCursor {
  time: number;
  source: string | null;
  id: string;
  conv?: string;
  /** 生成该游标时使用的排序键：'40013' / '40040' / '40050' / 'rowid'；缺省视作来源不明的旧游标，须重置一次。 */
  indexCol?: string;
}
type TimeIndexSpec = { kind: 'compound'; secondCol: '40013' | '40040' } | { kind: 'single' };
function timeIndexKey(spec: TimeIndexSpec | null): string {
  if (!spec) return 'rowid';
  return spec.kind === 'compound' ? spec.secondCol : '40050';
}
function cursorMatchesIndex(cursor: CalendarCursor, spec: TimeIndexSpec): boolean {
  return cursor.indexCol !== undefined && cursor.indexCol === timeIndexKey(spec);
}
export interface CalendarSenderFilter {
  uid?: string;
  uin?: string;
}
export function normalizeCalendarSender(
  sender?: CalendarSenderFilter,
): CalendarSenderFilter | undefined {
  if (!sender) return undefined;
  const uid = sender.uid?.trim() || undefined;
  const rawUin = sender.uin?.trim() || '';
  const uin = /^[1-9]\d{0,19}$/.test(rawUin) ? rawUin : undefined;
  return uid || uin ? { ...(uid ? { uid } : {}), ...(uin ? { uin } : {}) } : undefined;
}
export function matchesCalendarSender(
  senderUid: string,
  senderUin: string,
  sender?: CalendarSenderFilter,
): boolean {
  const normalized = normalizeCalendarSender(sender);
  if (!normalized) return true;
  if (normalized.uid && senderUid === normalized.uid) return true;
  if (normalized.uin && senderUin === normalized.uin) return true;
  return false;
}
export interface CalendarMetadata {
  id: string;
  seq: string;
  time: number;
  conv: string;
  visible: boolean;
}
const columns: Record<CalendarTable, string> = {
  group_msg_table: '40027',
  c2c_msg_table: '40021',
  dataline_msg_table: '40021',
  service_assistant_msg_table: '40035',
  guild_msg_table: '40027',
};

/** 只读取计数/定位元数据；卡片专用源须验证其现有 ARK-only 展示条件。 */
export class CalendarMetadataDb {
  private indexed: Promise<TimeIndexSpec | null> | undefined;
  private conversationIndexed: Promise<TimeIndexSpec | null> | undefined;
  constructor(
    private readonly qq: QqDb,
    readonly table: CalendarTable,
  ) {}

  private timeIndex(): Promise<TimeIndexSpec | null> {
    if (this.indexed) return this.indexed;
    this.indexed = (async (): Promise<TimeIndexSpec | null> => {
      // 优先匹配现行年度覆盖索引 (40050,40013)，兼容旧版 (40050,40040) 与任意非部分 40050 前缀索引。
      const indexes = await this.qq.query(
        'SELECT i.name FROM pragma_index_list(?) i WHERE i.partial=0',
        [this.table],
      );
      let legacy = false;
      let single = false;
      for (const [name] of indexes) {
        const info = await this.qq.query('SELECT name FROM pragma_index_info(?) ORDER BY seqno', [
          String(name),
        ]);
        if (info[0]?.[0] !== '40050') continue;
        const second = info[1]?.[0];
        if (second === '40013') return { kind: 'compound', secondCol: '40013' };
        if (second === '40040') legacy = true;
        else single = true;
      }
      if (legacy) return { kind: 'compound', secondCol: '40040' };
      if (single) return { kind: 'single' };
      return null;
    })().catch((error: unknown) => {
      this.indexed = undefined;
      throw error;
    });
    return this.indexed;
  }

  private conversationTimeIndex(): Promise<TimeIndexSpec | null> {
    this.conversationIndexed ??= (async (): Promise<TimeIndexSpec | null> => {
      const convCol = columns[this.table];
      if (await this.qq.hasIndexPrefix(this.table, [convCol, '40050', '40013']))
        return { kind: 'compound', secondCol: '40013' };
      if (await this.qq.hasIndexPrefix(this.table, [convCol, '40050', '40040']))
        return { kind: 'compound', secondCol: '40040' };
      if (await this.qq.hasIndexPrefix(this.table, [convCol, '40050'])) return { kind: 'single' };
      return null;
    })().catch((error: unknown) => {
      this.conversationIndexed = undefined;
      throw error;
    });
    return this.conversationIndexed;
  }

  private filter(
    convs: string[],
    start: number,
    end: number,
    hidden: string[],
    direct = false,
    sender?: CalendarSenderFilter,
  ) {
    if (!convs.length) throw new Error('日历会话范围为空');
    const params: SqlValue[] = [BigInt(start), BigInt(end), ...convs];
    const column = direct ? `"${columns[this.table]}"` : `CAST("${columns[this.table]}" AS TEXT)`;
    let sql = `"40050">=? AND "40050"<? AND ${column} IN (${convs.map(() => '?').join(',')})`;
    if (hidden.length) {
      sql += ` AND CAST("40001" AS TEXT) NOT IN (${hidden.map(() => '?').join(',')})`;
      params.push(...hidden);
    }
    const normalized =
      this.table === 'group_msg_table' ? normalizeCalendarSender(sender) : undefined;
    if (normalized) {
      if (normalized.uid && normalized.uin) {
        sql += ' AND ("40020"=? OR "40033"=?)';
        params.push(normalized.uid, BigInt(normalized.uin));
      } else if (normalized.uid) {
        sql += ' AND "40020"=?';
        params.push(normalized.uid);
      } else if (normalized.uin) {
        sql += ' AND "40033"=?';
        params.push(BigInt(normalized.uin));
      }
    }
    return { sql, params };
  }

  private async groupExtraWhere(): Promise<string> {
    if (this.table !== 'group_msg_table') return '';
    const hasSync = await hasGroupSyncPlaceholderColumns(this.qq);
    return hasSync
      ? `${VALID_GROUP_PARTITION_SQL} AND ${NOT_GROUP_SYNC_PLACEHOLDER_SQL}`
      : VALID_GROUP_PARTITION_SQL;
  }

  async count(
    convs: string[],
    start: number,
    end: number,
    hidden: string[],
    sender?: CalendarSenderFilter,
  ): Promise<number | null> {
    if (convs.length + hidden.length > 2048) return null;
    const scoped = convs.length === 1 && Boolean(await this.conversationTimeIndex());
    if (!scoped && !(await this.timeIndex())) return null;
    const filter = this.filter(convs, start, end, hidden, scoped, sender);
    const extra = await this.groupExtraWhere();
    const rows = await this.qq.query(
      `SELECT COUNT(*) FROM ${this.table} WHERE ${filter.sql}${extra ? ` AND ${extra}` : ''}`,
      filter.params,
    );
    return Number(rows[0]?.[0] ?? 0);
  }

  async page(
    start: number,
    end: number,
    cursor: CalendarCursor | undefined,
    limit: number,
    ark = false,
    conv?: string,
    sender?: CalendarSenderFilter,
  ): Promise<{
    items: CalendarMetadata[];
    cursor: CalendarCursor | undefined;
    done: boolean;
    scanned: number;
    reset?: boolean;
  }> {
    // 仅在已有匹配索引时收窄 SQL；索引变更或旧游标失配时通知上层从头按当前索引重查，避免漏计或重计。
    const scopedIndex =
      conv !== undefined && (!cursor || cursor.conv === conv)
        ? await this.conversationTimeIndex()
        : null;
    const globalIndex = await this.timeIndex();
    let activeIndex: TimeIndexSpec | null = null;
    let scoped = false;
    if (!cursor) {
      if (scopedIndex) {
        activeIndex = scopedIndex;
        scoped = true;
      } else {
        activeIndex = globalIndex;
      }
    } else if (
      cursor.conv !== undefined &&
      conv === cursor.conv &&
      scopedIndex &&
      cursorMatchesIndex(cursor, scopedIndex)
    ) {
      activeIndex = scopedIndex;
      scoped = true;
    } else if (globalIndex && cursorMatchesIndex(cursor, globalIndex)) {
      activeIndex = globalIndex;
    } else if (cursor.indexCol === 'rowid') {
      activeIndex = null;
    } else {
      return { items: [], cursor: undefined, done: false, scanned: 0, reset: true };
    }
    const compoundCol = activeIndex?.kind === 'compound' ? activeIndex.secondCol : null;
    const indexed = activeIndex !== null;
    const normalized =
      this.table === 'group_msg_table' ? normalizeCalendarSender(sender) : undefined;
    const hasSender = Boolean(normalized);
    const baseLimit = Math.max(1, Math.min(256, limit));
    const batchLimit = hasSender ? baseLimit * 8 : baseLimit;
    const params: SqlValue[] = [];
    let where = '';
    if (activeIndex) {
      if (compoundCol && cursor && cursor.source !== null && cursor.time >= start) {
        // 显式声明可寻址的索引前缀；仅用三元组条件会让 SQLite 从当天开头反复过滤。
        where = `("40050","${compoundCol}")>=(?,?) AND "40050"<?`;
        params.push(BigInt(cursor.time), BigInt(cursor.source), BigInt(end));
      } else {
        where = '"40050">=? AND "40050"<?';
        params.push(BigInt(Math.max(start, cursor?.time ?? start)), BigInt(end));
      }
      if (scoped) {
        where = `"${columns[this.table]}"=? AND ${where}`;
        params.unshift(conv!);
      }
      if (cursor) {
        if (!compoundCol) {
          where += ' AND ("40050">? OR ("40050"=? AND rowid>?))';
          params.push(BigInt(cursor.time), BigInt(cursor.time), BigInt(cursor.id));
        } else if (cursor.source === null) {
          where += ` AND ("40050">? OR ("40050"=? AND ("${compoundCol}" IS NOT NULL OR ("${compoundCol}" IS NULL AND rowid>?))))`;
          params.push(BigInt(cursor.time), BigInt(cursor.time), BigInt(cursor.id));
        } else {
          where += ` AND ("40050","${compoundCol}",rowid)>(?,?,?)`;
          params.push(BigInt(cursor.time), BigInt(cursor.source), BigInt(cursor.id));
        }
      }
    } else if (cursor) {
      where = 'rowid>?';
      params.push(BigInt(cursor.id));
    }
    const extra = await this.groupExtraWhere();
    const combinedWhere = where && extra ? `${where} AND ${extra}` : where || extra;
    const order = compoundCol
      ? `"40050","${compoundCol}",rowid`
      : indexed
        ? '"40050",rowid'
        : 'rowid';
    const senderOffset = ark ? 6 : 5;
    const rows = await this.qq.query(
      `SELECT rowid,"40003","40050","${columns[this.table]}",${compoundCol ? `"${compoundCol}"` : 'NULL'}${ark ? ',"40800"' : ''}${hasSender ? ',"40020","40033"' : ''} FROM ${this.table}${combinedWhere ? ` WHERE ${combinedWhere}` : ''} ORDER BY ${order} LIMIT ?`,
      [...params, BigInt(batchLimit)],
    );
    const last = rows.at(-1);
    const indexCol = timeIndexKey(activeIndex);
    return {
      scanned: rows.length,
      items: rows
        .filter((row) => {
          if (Number(row[2]) < start || Number(row[2]) >= end) return false;
          if (!normalized) return true;
          const rowUid = row[senderOffset] == null ? '' : String(row[senderOffset]);
          const rowUin = row[senderOffset + 1] == null ? '' : String(row[senderOffset + 1]);
          return matchesCalendarSender(rowUid, rowUin, normalized);
        })
        .map((row) => ({
          id: String(row[0]),
          seq: String(row[1] ?? '0'),
          time: Number(row[2]),
          conv: String(row[3] ?? ''),
          visible: !ark || arkVisible(row),
        })),
      cursor: last
        ? {
            id: String(last[0]),
            time: Number(last[2]),
            source: compoundCol && last[4] !== null ? String(last[4]) : null,
            indexCol,
            ...(scoped ? { conv } : {}),
          }
        : cursor,
      done: rows.length < (hasSender ? batchLimit : limit),
    };
  }

  async exists(id: string, conv?: string, time?: number): Promise<boolean> {
    return (
      (
        await this.qq.query(
          `SELECT 1 FROM ${this.table} WHERE rowid=?${conv !== undefined ? ` AND CAST("${columns[this.table]}" AS TEXT)=? AND "40050"=?` : ''}`,
          [BigInt(id), ...(conv !== undefined ? [conv, time ?? 0] : [])],
        )
      ).length > 0
    );
  }
  async localTimeline(conv: string, sequences: string[], sortNo?: bigint) {
    if (!sequences.length) return [];
    const column =
      this.table === 'c2c_msg_table' && sortNo !== undefined ? '40027' : columns[this.table];
    const rows = await this.qq.query(
      `SELECT "40001","40003","40050","40002","40020" FROM ${this.table} WHERE "${column}"=? AND "40003" IN (${sequences.map(() => '?').join(',')}) LIMIT 257`,
      [sortNo ?? conv, ...sequences.map(BigInt)],
    );
    if (rows.length > 256) throw new Error('同序号本地记录过多，日历去重统计已暂停');
    return rows.map((row) => ({
      msgId: String(row[0]),
      msgSeq: String(row[1]),
      sendTime: String(row[2]),
      msgRandom: String(row[3] ?? ''),
      senderUid: String(row[4] ?? ''),
    }));
  }
}

function arkVisible(row: SqlRow): boolean {
  const first = decodeBody(row[5]).find((element) => element.kind === 'ark');
  if (first?.kind !== 'ark') return false;
  try {
    const prompt = JSON.parse(first.arkData).prompt;
    return typeof prompt === 'string' && prompt.length > 0;
  } catch {
    return false;
  }
}
