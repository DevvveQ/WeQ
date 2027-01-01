/**
 * `c2c_msg_table` — private-chat (one-on-one) messages.
 *
 * Column map (subset we read):
 *   40001  msgId       (INTEGER, PRIMARY KEY)
 *   40003  msgSeq      (INTEGER — per-peer incrementing sequence)
 *   40020  senderUid   (TEXT)
 *   40021  targetUid   (TEXT — the peer uid; app-facing conversation key)
 *   40027  sortNo      (INTEGER — per-account peer index; the *indexed* key)
 *   40030  targetUin   (INTEGER — peer QQ number)
 *   40033  senderUin   (INTEGER)
 *   40040  sentSource  (INTEGER — 账号发送标记；1 不等于当前设备发出，含本人转发与
 *                     部分通话记录，0 含收到及大量他端漫游补拉行，勿单独用于判「我发」)
 *   40050  sendTime    (INTEGER, unix seconds)
 *   40800  msgBody     (BLOB — protobuf repeated ElementWire)
 *
 * Partitioning: every useful composite index is on `40027` (the peer sort
 * number from `nt_uid_mapping_table`), NOT on `40021` (uid, unindexed). So the
 * fast path queries by `sortNo` and orders by `40003` — hitting the
 * `(40027,40003)` index. Callers resolve uid → sortNo via the session's
 * resident `UidMap`; when that lookup misses we fall back to a `40021` scan so
 * the conversation still loads (just slower).
 */

import { inferOfflineClientClusterFromBlob } from '@weq/codec';
import type { DatabaseAlgorithms, NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import { readMessageSourceRows } from './export_source';
import { senderNameAtTime } from './group_sender_history';
import { nativeHistoryRange, newestHistoryPage, type HistoryCursor } from './history';
import { directoryTimePage } from './directory_times';
import { listDeletedRefs } from './deleted_refs';
import type { RawSentSpeechRow } from './group_interactions_agg';
import {
  readPersonHistoryPage,
  readPersonHistoryRecent,
  type PersonHistoryRequest,
  type PersonHistoryRecentRequest,
} from './person_history';
import {
  findFriendVerifyContextSeqs,
  readContactDeviceSamples,
  readRawClientClusterGroups,
  tallyClientClustersFromTable,
  type RawC2cClientClusterRow,
} from './device_tally';
import type {
  C2cInitiationTally,
  C2cMonthlyPeerTally,
  C2cMsg,
  C2cPeerDayTally,
  ClientClusterTally,
  DressTally,
  RawMediaScanPage,
  RawMediaScanRow,
  SentSpeechRow,
  SentWeekdayHourlyGrid,
  SeqWindow,
} from './types';
import {
  buildWeekdayHourlyGrid,
  decodeBody,
  decodeDress,
  emptyDressTally,
  readMessageSendStatuses,
  readReplySourcePointer,
  reportRowBatches,
  reportSpeechBatches,
  tallyDressFromTable,
  toBigint,
  toStr,
} from './util';
import { appendClonedRow, type AppendMsgFields, type AppendMsgResult } from './append';
import { QqDb } from '../qq_db';
import {
  queryMessageDays,
  queryMessageBoundary,
  queryMessageYears,
  type MessageBounds,
} from './calendar';
import {
  queryBrowsePage,
  browseRow,
  type BrowseFilter,
  type BrowseCursor,
  type BrowseDirection,
} from './browse';
import { type SalvageStreamOptions, windowPlanFrom } from '../salvage';

// 40002 (msgRandom) and 40005 (clientSeq) are appended LAST on purpose: every row
// mapper below indexes this list positionally, so inserting a column in the
// middle would silently shift every column after it.
//   40002 = the client-generated `random` we echo into the send request — the one
//           stable id shared by the DB, the send receipt, and the server-fetched
//           history (see C2cMsg.msgRandom);
//   40005 = the sender-local client sequence = the wire `contentHead.sequence`
//           (tag 5) that a private-chat reply must quote (see C2cMsg.clientSeq).
const SELECT_COLUMN_NAMES = [
  '40001',
  '40020',
  '40021',
  '40030',
  '40033',
  '40050',
  '40800',
  '40003',
  '40011',
  '40012',
  '40801',
  '40002',
  '40005',
  '40013',
] as const;
const SELECT_COLUMNS = SELECT_COLUMN_NAMES.map((column) => `"${column}"`).join(',');

/**
 * 会话切分阈值：沉默超过这个时长，下一次说话就是一场新对话。私聊总结
 * （`BuddyAnalyticsService`）逐好友扫描与年度报告全私聊聚合共用同一个值。
 */
export const CONVERSATION_GAP_SECONDS = 5 * 60 * 60;

/**
 * Conversation ordering. 40003 alone is NOT a total order: gray tips share the
 * seq of the message they hang off, so a same-seq run's order fell to whatever
 * index SQLite happened to walk. Sending time then msgId settle it, and keeping
 * 40003 first still hits the `(40027,40003)` index.
 */
const ORDER_NEWEST_FIRST = `ORDER BY "40003" DESC, "40050" DESC, "40001" DESC`;
const ORDER_OLDEST_FIRST = `ORDER BY "40003" ASC, "40050" ASC, "40001" ASC`;

/**
 * Which partition column to filter a c2c conversation by. Prefer `sortNo`
 * (column 40027 — indexed); `uid` (column 40021 — unindexed) is the fallback
 * for peers missing from the uid map. `appId` (column 40035) is for
 * `service_assistant_msg_table` reuse — that table has no per-peer uid (40020/
 * 40021 are both always the account's own uid), so its conversations partition
 * by the numeric service/app id instead.
 */
export type C2cPartition = { sortNo: bigint } | { uid: string } | { appId: bigint };

export function partitionWhere(part: C2cPartition): { clause: string; value: SqlValue } {
  if ('sortNo' in part) return { clause: '"40027" = ?', value: part.sortNo };
  if ('appId' in part) return { clause: '"40035" = ?', value: part.appId };
  return { clause: '"40021" = ?', value: part.uid };
}

export interface C2cMsgDbOptions {
  /** Absolute path to nt_msg.db. */
  dbPath: string;
  /** SQLCipher key. (omit for plain decrypted). */
  key?: string;
  /** Database algorithms (omit for plain decrypted). */
  algo?: DatabaseAlgorithms;
  /**
   * Which table to read/write. Defaults to `c2c_msg_table`. `dataline_msg_table`
   * (cross-device sync — 我的手机/我的电脑) is structurally identical, so the same
   * class serves it verbatim; only the table name differs.
   */
  table?: string;
}

export class C2cMsgDb {
  personHistoryRecent(request: PersonHistoryRecentRequest, sortNo?: bigint) {
    return readPersonHistoryRecent(this.qq, request, sortNo);
  }

  personHistoryPage(request: PersonHistoryRequest) {
    return readPersonHistoryPage(this.qq, request);
  }

  contactDeviceSamples(partition: bigint, uid: string) {
    return readContactDeviceSamples(this.qq, 'c2c', partition, uid);
  }

  async hasFriendVerifyContext(partition: bigint | string, seq: bigint | number | string) {
    const matched = await findFriendVerifyContextSeqs(this.qq, partition, [seq], this.table);
    return matched.size > 0;
  }

  private readonly qq: QqDb;
  private readonly table: string;
  private hasChatTypeColumnCache: Promise<boolean> | null = null;

  async countIncomingAfter(
    part: C2cPartition,
    cursor: { msgSeq: bigint; sendTime: bigint; msgId: bigint },
  ): Promise<number> {
    const { clause, value } = partitionWhere(part);
    const floor = cursor.msgSeq > 0n ? 'AND "40003" >= ?' : '';
    const rows = await this.qq.query(
      `SELECT COUNT(*) FROM ${this.table} WHERE ${clause} ${floor} AND (COALESCE("40003",0),COALESCE("40050",0),"40001") > (?,?,?) AND "40013" = 0`,
      [
        value,
        ...(cursor.msgSeq > 0n ? [cursor.msgSeq] : []),
        cursor.msgSeq,
        cursor.sendTime,
        cursor.msgId,
      ],
    );
    return Number(rows[0]?.[0] ?? 0);
  }

  constructor(nt: NtHelperBinding, opts: C2cMsgDbOptions) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
    this.table = opts.table ?? 'c2c_msg_table';
  }
  get sourcePath(): string {
    return this.qq.dbPath;
  }
  hasTable(): Promise<boolean> {
    return this.qq.hasTable(this.table);
  }
  async recordedSenderNames(peerUid: string, ids: readonly string[]) {
    if (!ids.length || !(await this.qq.tableColumns(this.table)).has('40093')) return [];
    const rows = await this.qq.query(
      `SELECT "40001","40093" FROM ${this.table}
       WHERE "40021"=? AND "40001" IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
      [peerUid, JSON.stringify(ids)],
    );
    return rows.flatMap(([id, nickname]) => {
      const sender = senderNameAtTime(undefined, nickname);
      return sender ? [{ msgId: String(id), sender }] : [];
    });
  }

  directoryTimePage(before?: string) {
    return directoryTimePage(this.qq, before);
  }

  /** 按索引跳过已分区的私聊历史，未分区的记录按对端 UID 归并。 */
  async directoryMaxSeqs(): Promise<Record<string, string>> {
    // 一元 + 禁用 weq_read_uid_seq_c2c 等 "40021" 索引，避免未分区空分支退化为全表回表扫描。
    const rows = await this.qq.query(
      `WITH RECURSIVE peers(sort_no) AS (
         SELECT MIN("40027") FROM ${this.table} WHERE "40027">0
         UNION ALL
         SELECT (SELECT MIN("40027") FROM ${this.table} WHERE "40027">peers.sort_no)
         FROM peers WHERE sort_no IS NOT NULL
       )
       SELECT m."40021", CAST(m."40003" AS TEXT)
       FROM peers JOIN ${this.table} m ON m.rowid=(
         SELECT rowid FROM ${this.table}
         WHERE "40027"=peers.sort_no AND "40003">0 AND "40021" GLOB 'u_?*'
         ORDER BY "40003" DESC LIMIT 1
       )
       UNION ALL
       SELECT "40021", CAST(MAX("40003") AS TEXT) FROM ${this.table}
       WHERE ("40027" IS NULL OR "40027"<=0) AND "40003">0 AND +"40021" GLOB 'u_?*'
       GROUP BY +"40021"`,
    );
    const result: Record<string, string> = {};
    for (const [uid, seq] of rows) {
      if (typeof uid !== 'string' || typeof seq !== 'string' || !/^[1-9]\d*$/.test(seq)) continue;
      const previous = result[uid];
      if (previous === undefined || BigInt(seq) > BigInt(previous)) result[uid] = seq;
    }
    return result;
  }

  async calendarMessage(part: C2cPartition, id: bigint): Promise<C2cMsg[]> {
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE "40001"=? AND ${clause}`,
      [id, value],
    );
    return rows.map(rowToC2cMsg);
  }
  async exportSourceRows(part: C2cPartition, ids: readonly string[], full = true) {
    const column = 'sortNo' in part ? '40027' : 'appId' in part ? '40035' : '40021';
    const value = 'sortNo' in part ? part.sortNo : 'appId' in part ? part.appId : part.uid;
    const rows = await readMessageSourceRows(
      this.qq,
      this.table,
      column,
      value,
      ids,
      full ? undefined : [...new Set([...SELECT_COLUMN_NAMES, column])],
    );
    return rows.map((source) => ({
      ...source,
      message: rowToC2cMsg(SELECT_COLUMN_NAMES.map((column) => source.columns[column] ?? null)),
    }));
  }

  calendar(part: C2cPartition, bounds?: Required<MessageBounds>) {
    const { clause, value } = partitionWhere(part);
    return queryMessageDays(this.qq, this.table, clause, value, bounds);
  }

  async browse(
    part: C2cPartition,
    filter: BrowseFilter,
    cursor?: BrowseCursor,
    limit = 500,
    direction: BrowseDirection = 'older',
  ) {
    const rows = await this.browseRows(part, filter, cursor, limit, direction);
    return rows.map((row) => ({ rowId: row.rowId, message: row.decode() }));
  }

  async browseRows(
    part: C2cPartition,
    filter: BrowseFilter,
    cursor?: BrowseCursor,
    limit = 500,
    direction: BrowseDirection = 'older',
  ) {
    const rows = await queryBrowsePage(
      this.qq,
      this.table,
      SELECT_COLUMN_NAMES,
      partitionWhere(part),
      filter,
      cursor,
      limit,
      direction,
    );
    const timeIndex = SELECT_COLUMN_NAMES.indexOf('40050');
    const bodyIndex = SELECT_COLUMN_NAMES.indexOf('40800');
    return rows.map((row) => browseRow(row, timeIndex, bodyIndex, rowToC2cMsg));
  }

  boundary(part: C2cPartition, newest: boolean, bounds?: MessageBounds) {
    const { clause, value } = partitionWhere(part);
    return queryMessageBoundary(this.qq, this.table, clause, value, newest, bounds);
  }

  /** Newest N messages in one conversation, newest-first (DESC by seq). */
  async listLatest(part: C2cPartition, limit = 50): Promise<C2cMsg[]> {
    if ('uid' in part && !(await this.qq.hasLeadingIndex(this.table, '40021')))
      return this.listUidPage(part.uid, limit, true);
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause}
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [value, BigInt(limit)],
    );
    return rows.map(rowToC2cMsg);
  }

  /** 私聊未接收传输没有可用的会话序号。只走类型、子类型和好友联合索引。 */
  async listPendingTransfers(sortNo: bigint, from: bigint, to: bigint): Promise<C2cMsg[]> {
    const index = await this.qq.findIndexPrefix(this.table, ['40011', '40012', '40027']);
    if (!index) return [];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table} INDEXED BY "${index.replaceAll('"', '""')}"
       WHERE "40011" IN (21,27) AND "40012" = 0 AND "40027" = ?
         AND "40050" BETWEEN ? AND ?
       ORDER BY "40050" DESC, "40001" DESC LIMIT 100`,
      [sortNo, from, to],
    );
    return rows.reverse().map(rowToC2cMsg);
  }

  async listNewestHistory(part: C2cPartition, limit: number, before?: HistoryCursor) {
    if ('uid' in part && !(await this.qq.hasLeadingIndex(this.table, '40021'))) {
      const older = (row: SqlRow) => {
        if (!before) return true;
        const seq = toBigint(row[2]);
        if (seq !== before.msgSeq) return seq < before.msgSeq;
        const time = toBigint(row[3]);
        return time === before.sendTime ? toBigint(row[4]) < before.msgId : time < before.sendTime;
      };
      return this.listUidPage(part.uid, limit, true, older, true);
    }
    const rows = await newestHistoryPage(
      this.qq,
      this.table,
      SELECT_COLUMNS,
      partitionWhere(part),
      limit,
      before,
    );
    return rows.map(rowToC2cMsg);
  }

  /** 与群消息相同的三字段键集游标，不把 clientSeq 当分页序号。 */
  async listHistory(
    part: C2cPartition,
    options: {
      cursor?: HistoryCursor;
      min: bigint;
      max: bigint;
      descending: boolean;
      limit: number;
      includeSeqless?: boolean;
    },
  ): Promise<C2cMsg[]> {
    const { clause, value } = partitionWhere(part);
    const { cursor, min, max } = nativeHistoryRange(options);
    const direction = options.descending ? 'DESC' : 'ASC';
    const sequence = options.includeSeqless ? 'COALESCE("40003",0)' : '"40003"';
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table} WHERE ${clause} AND ${sequence} BETWEEN ? AND ?
       ${cursor ? `AND (${sequence},"40050","40001") ${options.descending ? '<' : '>'} (?,?,?)` : ''}
       ORDER BY ${sequence} ${direction}, "40050" ${direction}, "40001" ${direction} LIMIT ?`,
      [
        value,
        min,
        max,
        ...(cursor ? [cursor.msgSeq, cursor.sendTime, cursor.msgId] : []),
        BigInt(options.limit),
      ],
    );
    return rows.map(rowToC2cMsg);
  }

  /** The page of messages just older than `beforeSeq` (exclusive), newest-first. */
  async listBefore(part: C2cPartition, beforeSeq: bigint, limit = 50): Promise<C2cMsg[]> {
    if ('uid' in part && !(await this.qq.hasLeadingIndex(this.table, '40021')))
      return this.listUidPage(
        part.uid,
        limit,
        true,
        (row) => row[2] !== null && toBigint(row[2]) < beforeSeq,
      );
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND "40003" < ?
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [value, beforeSeq, BigInt(limit)],
    );
    return rows.map(rowToC2cMsg);
  }

  /** The page of messages just newer than `afterSeq` (exclusive), oldest-first. */
  async listAfter(part: C2cPartition, afterSeq: bigint, limit = 50): Promise<C2cMsg[]> {
    if ('uid' in part && !(await this.qq.hasLeadingIndex(this.table, '40021')))
      return this.listUidPage(
        part.uid,
        limit,
        false,
        (row) => row[2] !== null && toBigint(row[2]) > afterSeq,
      );
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND "40003" > ?
        ${ORDER_OLDEST_FIRST}
        LIMIT ?`,
      [value, afterSeq, BigInt(limit)],
    );
    return rows.map(rowToC2cMsg);
  }

  /**
   * The page of **seq-less** messages (40003 = 0 / NULL) just newer than
   * `afterRowId` (exclusive), ordered by rowid ASC. Export-only: phone→PC
   * migrated history lands with no per-peer seq, so the normal `40003 > ?`
   * cursor never sees it. Those rows still carry a real sendTime, so the export
   * merges this rowid-ordered stream (insertion order ≈ send-time order for a
   * migrated block) against the seq stream by sendTime — see `message_source`.
   * Restricting to seq-less rows keeps the two streams disjoint (no dupes).
   */
  async listSeqlessAfterRowId(
    part: C2cPartition,
    afterRowId: bigint,
    limit = 50,
  ): Promise<Array<C2cMsg & { rowId: bigint }>> {
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT rowid, ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND rowid > ? AND ("40003" = 0 OR "40003" IS NULL)
        ORDER BY rowid ASC
        LIMIT ?`,
      [value, afterRowId, BigInt(limit)],
    );
    return rows.map(rowToC2cMsgWithRowId);
  }

  /**
   * Messages with seq >= `sinceSeq`, newest-first, capped at `limit`. The
   * "re-read the currently-loaded window" query — picks up new tail messages
   * plus in-place edits (recall) within the window.
   */
  async listFrom(part: C2cPartition, sinceSeq: bigint, limit = 500): Promise<C2cMsg[]> {
    if ('uid' in part && !(await this.qq.hasLeadingIndex(this.table, '40021')))
      return this.listUidPage(
        part.uid,
        limit,
        true,
        (row) => row[2] !== null && toBigint(row[2]) >= sinceSeq,
      );
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND "40003" >= ?
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [value, sinceSeq, BigInt(limit)],
    );
    return rows.map(rowToC2cMsg);
  }

  /** 缺失映射时只分段扫描轻量列；正文最后按主键读取，不让 UID 全表扫描占住队列。 */
  private async listUidPage(
    uid: string,
    limit: number,
    descending: boolean,
    accept: (row: SqlRow) => boolean = () => true,
    normalizeMissing = false,
  ): Promise<C2cMsg[]> {
    if (limit === 0) return [];
    const selected: SqlRow[] = [];
    const compare = (a: SqlRow, b: SqlRow) => {
      for (const index of [2, 3, 4]) {
        const left = normalizeMissing ? toBigint(a[index]) : a[index],
          right = normalizeMissing ? toBigint(b[index]) : b[index];
        const order =
          left === null
            ? right === null
              ? 0
              : -1
            : right === null
              ? 1
              : toBigint(left) < toBigint(right)
                ? -1
                : toBigint(left) > toBigint(right)
                  ? 1
                  : 0;
        if (order) return descending ? -order : order;
      }
      return 0;
    };
    for await (const rows of this.qq.rowidPages(
      this.table,
      ['40021', '40003', '40050', '40001'],
      undefined,
      { column: '40021', value: uid },
    )) {
      selected.push(...rows.filter(accept));
      selected.sort(compare);
      if (limit >= 0 && selected.length > limit) selected.length = limit;
    }
    const messages = new Map<string, C2cMsg>();
    for (let offset = 0; offset < selected.length; offset += 16) {
      let ids = selected.slice(offset, offset + 16).map((row) => String(row[0]));
      while (ids.length) {
        const page = await this.qq.queryPage(
          `SELECT rowid,${SELECT_COLUMNS} FROM ${this.table}
           WHERE rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY rowid LIMIT ?`,
          [JSON.stringify(ids)],
          ids.length,
        );
        if (!page.rows.length) break;
        for (const row of page.rows) messages.set(String(row[0]), rowToC2cMsg(row.slice(1)));
        const read = new Set(page.rows.map((row) => String(row[0])));
        ids = ids.filter((id) => !read.has(id));
      }
    }
    return selected.flatMap((row) => {
      const message = messages.get(String(row[0]));
      return message ? [message] : [];
    });
  }

  /** Most recent N messages across all peers, newest first. Useful for "test dump". */
  async listRecent(limit = 50, offset = 0): Promise<C2cMsg[]> {
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        ORDER BY "40050" DESC
        LIMIT ? OFFSET ?`,
      [BigInt(limit), BigInt(offset)],
    );
    return rows.map(rowToC2cMsg);
  }

  /**
   * The conversation's seq window for a time range (40003 > 0), newest-first.
   * Powers the export 「消息补全」seq 空窗扫描.
   *
   * No time bounds keeps the original index-only DISTINCT scan over the
   * `(40027,40003)` composite index. With `startTime`/`endTime` (unix seconds)
   * it reads each row's 40050 once and returns only the seqs inside the
   * window, plus the boundary anchors `below` (newest seq older than
   * `startTime`) and `above` (oldest seq newer than `endTime`) — the caller
   * clamps its bottom gap with them so a narrow window doesn't pull the whole
   * pre-window history.
   */
  async listSeqDesc(
    part: C2cPartition,
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<SeqWindow> {
    const { clause, value } = partitionWhere(part);
    const { startTime, endTime } = opts;
    if (startTime == null && endTime == null) {
      const rows = await this.qq.query(
        `SELECT DISTINCT "40003" FROM ${this.table}
          WHERE ${clause} AND "40003" > 0
          ORDER BY "40003" DESC`,
        [value],
      );
      return { seqs: rows.map((row) => toBigint(row[0])), below: null, above: null };
    }
    const rows = await this.qq.query(
      `SELECT "40003", "40050" FROM ${this.table}
        WHERE ${clause} AND "40003" > 0
        ORDER BY "40003" DESC`,
      [value],
    );
    const seqs: bigint[] = [];
    let below: bigint | null = null;
    let above: bigint | null = null;
    for (const row of rows) {
      const seq = toBigint(row[0]);
      const time = Number(row[1]);
      if (startTime != null && time < startTime) {
        below ??= seq; // 新→旧扫描：首个（最新）早于窗的消息即 below。
        continue;
      }
      if (endTime != null && time > endTime) {
        above = seq; // 覆盖式赋值：最后一个（最旧）晚于窗的消息即 above。
        continue;
      }
      seqs.push(seq);
    }
    return { seqs, below, above };
  }

  /**
   * 该会话的最大 seq（没有带 seq 的消息时为 0）。分块容错续读用它当扫描上界；
   * `MAX("40003")` 走分区索引的最右一条，是便宜的，但**不能**用巨大常数兜底
   * （那会让扫描器在空区间上白跑）。详见 `GroupMsgDb.maxSeq`。
   */
  async maxSeq(part: C2cPartition): Promise<bigint> {
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(`SELECT MAX("40003") FROM ${this.table} WHERE ${clause}`, [
      value,
    ]);
    return toBigint(rows[0]?.[0]);
  }

  /**
   * 损坏时的容错续读（导出用）：从 `afterSeq` 起按 seq 窗口把消息**流式**读完。
   * 语义、闸门与上界规则与 `GroupMsgDb.streamSalvageAfter` 完全一致。
   */
  async *streamSalvageAfter(
    part: C2cPartition,
    afterSeq: bigint,
    opts: SalvageStreamOptions,
  ): AsyncGenerator<C2cMsg[]> {
    const { clause, value } = partitionWhere(part);
    const hi = opts.hi ?? (await this.maxSeq(part));
    if (hi <= afterSeq) return;
    const sql = `SELECT "40003", ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND "40003" > ? AND "40003" <= ?
        ORDER BY "40003" ASC`;
    for await (const rows of this.qq.scanWindows(
      sql,
      [value],
      windowPlanFrom(afterSeq, hi, opts),
      opts.salvage,
      opts,
    )) {
      yield rows.map((row) => rowToC2cMsg(row.slice(1)));
    }
  }

  /**
   * 同 {@link streamSalvageAfter}，但针对**无 seq** 的迁移导入块（rowid 当键）。
   * 上界用全表 `MAX(rowid)`，探针、理由同 `GroupMsgDb.streamSalvageSeqlessAfterRowId`。
   */
  async *streamSalvageSeqlessAfterRowId(
    part: C2cPartition,
    afterRowId: bigint,
    opts: SalvageStreamOptions,
  ): AsyncGenerator<Array<C2cMsg & { rowId: bigint }>> {
    const { clause, value } = partitionWhere(part);
    const hi = opts.hi ?? (await this.latestRowId());
    if (hi <= afterRowId) return;
    const sql = `SELECT rowid, ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND rowid > ? AND rowid <= ?
          AND ("40003" = 0 OR "40003" IS NULL)
        ORDER BY rowid ASC`;
    // 跨窗口跳空探针：过滤条件与上面的扫描语句一字不差（探针给出的键必须能被它看见）。
    const seekSql =
      opts.seekSql ??
      `SELECT MIN(rowid) FROM ${this.table}
          WHERE ${clause} AND rowid > ?
            AND ("40003" = 0 OR "40003" IS NULL)`;
    for await (const rows of this.qq.scanWindows(
      sql,
      [value],
      windowPlanFrom(afterRowId, hi, { ...opts, seekSql }),
      opts.salvage,
      opts,
    )) {
      yield rows.map(rowToC2cMsgWithRowId);
    }
  }

  /** Largest SQLite rowid currently in the table, or 0n if empty. */
  async latestRowId(): Promise<bigint> {
    const rows = await this.qq.query(`SELECT MAX(rowid) FROM ${this.table}`);
    return toBigint(rows[0]?.[0]);
  }

  /**
   * Rows inserted after `sinceRowId` (rowid strictly greater), oldest-first.
   * rowid is monotonic on insert, so this reliably finds newly-arrived
   * messages regardless of msgId ordering — the basis of the new-message
   * notification signal.
   */
  async listSinceRowId(sinceRowId: bigint, limit = 500): Promise<C2cMsg[]> {
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE rowid > ?
        ORDER BY rowid ASC
        LIMIT ?`,
      [sinceRowId, BigInt(limit)],
    );
    return rows.map(rowToC2cMsg);
  }

  /** Get raw msgBody (column 40800) by msgId. */
  async getMsgBody(msgId: bigint): Promise<Uint8Array | null> {
    const rows = await this.qq.query(
      `SELECT "40800" FROM ${this.table} WHERE "40001" = ? LIMIT 1`,
      [msgId],
    );
    return (rows[0]?.[0] as Uint8Array) ?? null;
  }

  /** Get raw decoration blob (column 40801) by msgId. */
  async getMsgDressBlob(msgId: bigint): Promise<Uint8Array | null> {
    const rows = await this.qq.query(
      `SELECT "40801" FROM ${this.table} WHERE "40001" = ? LIMIT 1`,
      [msgId],
    );
    return (rows[0]?.[0] as Uint8Array) ?? null;
  }

  /**
   * Update the msgBody (column 40800) for a specific message.
   *
   * We ALSO bump 40002 (msgRandom) to a fresh value in the same UPDATE. This is
   * the "it's me, allow it" signal for the anti-recall trigger: QQ's own recall
   * rewrites 40800 while leaving 40002 untouched (proven in
   * test/compare_recall_40002.ts), so the trigger cancels any 40800/40900 change
   * that keeps 40002 the same. WeQ's legitimate edits change 40002, so they slip
   * past the trigger while QQ's recall is caught. Harmless when anti-recall is
   * off — 40002 is just a random tiebreaker column.
   */
  async updateMsgBody(
    msgId: bigint,
    blob: Uint8Array,
    before?: { body: Uint8Array; rowId: bigint },
  ): Promise<number> {
    const newRandom = BigInt(Math.floor(Math.random() * 0x7fffffff));
    const condition = before ? ' AND rowid = ? AND "40800" = ?' : '';
    return this.qq.write(
      `UPDATE ${this.table} SET "40800" = ?, "40002" = ? WHERE "40001" = ?${condition}`,
      before ? [blob, newRandom, msgId, before.rowId, before.body] : [blob, newRandom, msgId],
    );
  }

  /** 转写只更新正文，并检测期间发生的并发修改。 */
  async replaceMsgBody(msgId: bigint, before: Uint8Array, after: Uint8Array): Promise<number> {
    return this.qq.write(`UPDATE ${this.table} SET "40800" = ? WHERE "40001" = ? AND "40800" = ?`, [
      after,
      msgId,
      before,
    ]);
  }

  /**
   * Read a message's type columns (40011 msgType / 40012 subType) by msgId, or
   * null if this table doesn't hold it. QQ itself rewrites these to `(1,1)` on
   * recall/delete; WeQ's delete mirrors that (see {@link writeMsgType}) and
   * remembers the originals to restore them.
   */
  async readMsgType(msgId: bigint): Promise<{ msgType: bigint; subType: bigint } | null> {
    const rows = await this.qq.query(
      `SELECT "40011","40012" FROM ${this.table} WHERE "40001" = ? LIMIT 1`,
      [msgId],
    );
    const row = rows[0];
    if (!row) return null;
    return { msgType: toBigint(row[0]), subType: toBigint(row[1]) };
  }

  /**
   * Overwrite a message's type columns (40011/40012) in place. Delete writes
   * `(1,1)` — byte-identical to QQ's own recall — leaving the 40800 body intact
   * so the message still renders; restore writes the remembered originals back.
   */
  async writeMsgType(msgId: bigint, msgType: bigint, subType: bigint): Promise<number> {
    return this.qq.write(`UPDATE ${this.table} SET "40011" = ?, "40012" = ? WHERE "40001" = ?`, [
      msgType,
      subType,
      msgId,
    ]);
  }

  /**
   * Fetch full message rows by msgId (40001), newest-first. Used to render the
   * "deleted messages" list: WeQ's delete leaves rows in their normal partition
   * (only 40011/40012 change), so the deleted set is addressed by msgId, not a
   * hidden partition key. Empty input short-circuits to [].
   */
  async listByMsgIds(msgIds: bigint[], opts?: { directOnly?: boolean }): Promise<C2cMsg[]> {
    if (msgIds.length === 0) return [];
    const placeholders = msgIds.map(() => '?').join(',');
    const directCond = opts?.directOnly ? await this.directChatTypeCondition() : null;
    const chatTypeClause = directCond ? ` AND ${directCond}` : '';
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE "40001" IN (${placeholders})${chatTypeClause}
        ${ORDER_NEWEST_FIRST}`,
      msgIds,
    );
    return rows.map(rowToC2cMsg);
  }

  messageSendStatuses(ids: readonly bigint[]) {
    return readMessageSendStatuses(this.qq, this.table, ids);
  }

  /** 同一序号可同时有正文和灰条。保留全部候选，已读上报无需读取正文和装扮。 */
  async readReportCandidates(part: C2cPartition, seq: bigint) {
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT "40050", "40011" FROM ${this.table} WHERE ${clause} AND "40003" = ?`,
      [value, seq],
    );
    return rows.map(([time, type]) => ({ sendTime: toBigint(time), msgType: toBigint(type) }));
  }

  /**
   * Fetch full rows by msgSeq (40003) within ONE partition (40027), so the
   * query hits the (40027,40003) composite index. Used to resolve FTS search
   * hits back to their original 40800 bodies: the FTS rows carry the same
   * 40027 partition + 40003 seq, so the join never leaves the partition.
   * Empty input short-circuits to [].
   */
  async listBySeqsInPartition(part: C2cPartition, seqs: bigint[]): Promise<C2cMsg[]> {
    if (seqs.length === 0) return [];
    const { clause, value } = partitionWhere(part);
    const placeholders = seqs.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND "40003" IN (${placeholders})
        ${ORDER_NEWEST_FIRST}`,
      [value, ...seqs],
    );
    return rows.map(rowToC2cMsg);
  }

  /** undefined 表示本地未命中；null 表示重号仍有歧义，不能改用较少的缓存候选猜测。 */
  async resolveReplySeq(
    part: C2cPartition,
    clientSeq: bigint,
    senderUin?: bigint,
    sendTime?: bigint,
    senderUid?: string,
  ): Promise<bigint | null | undefined> {
    const { clause, value } = partitionWhere(part);
    const params: SqlValue[] = [value, clientSeq];
    const conditions = [clause, '"40005" = ?', '"40003" > 0'];
    if (senderUid) {
      conditions.push('"40020" = ?');
      params.push(senderUid);
    } else if (senderUin && senderUin > 0n) {
      conditions.push('"40033" = ?');
      params.push(senderUin);
    }
    const rows = await this.qq.query(
      `SELECT "40003", MAX(CASE WHEN "40050"=? THEN 1 ELSE 0 END) AS exact_time
       FROM ${this.table} WHERE ${conditions.join(' AND ')} GROUP BY "40003"
       ORDER BY exact_time DESC LIMIT 2`,
      [sendTime ?? null, ...params],
    );
    const [first, second] = rows;
    if (!first) return;
    return !second || Number(first[1]) > Number(second[1]) ? toBigint(first[0]) : null;
  }

  readReplySourcePointer(part: C2cPartition, replyMsgId: bigint) {
    const { clause, value } = partitionWhere(part);
    return readReplySourcePointer(this.qq, this.table, clause, value, replyMsgId);
  }

  /**
   * All rows for one peer carrying the `(1,1)` deleted signature (40011=1 &
   * 40012=1), newest-first. Covers BOTH WeQ's own deletes and QQ's native
   * recalls — the caller splits them via the DeletedMsgStore. Lets the "deleted
   * messages" panel surface QQ recalls the store never recorded. `limit` bounds
   * a pathologically recall-heavy conversation.
   */
  async listDeletedByConv(targetUid: string, limit = 200): Promise<C2cMsg[]> {
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE "40021" = ? AND "40011" = 1 AND "40012" = 1
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [targetUid, BigInt(limit)],
    );
    return rows.map(rowToC2cMsg);
  }

  listDeletedRefs(part: C2cPartition, limit: number, before?: { time: number; id?: string }) {
    return listDeletedRefs(this.qq, this.table, partitionWhere(part), limit, before);
  }

  /**
   * Append a new private-chat message by cloning the peer's newest row as a
   * template (see {@link appendClonedRow}). Returns the new msgId/msgSeq, or
   * null if the conversation has no message to clone.
   */
  async appendMessage(
    part: C2cPartition,
    fields: AppendMsgFields,
  ): Promise<AppendMsgResult | null> {
    const { clause, value } = partitionWhere(part);
    return appendClonedRow(this.qq, this.table, clause, value, fields);
  }

  /**
   * Oldest sendTime (column 40050, unix seconds) in the whole table, or null
   * when empty. Unindexed — a single-pass MIN scan; used once per report open
   * to derive the first available year, then cached by the caller.
   */
  async oldestSendTime(): Promise<bigint | null> {
    const rows = await this.qq.query(`SELECT MIN("40050") FROM ${this.table} WHERE "40050" > 0`);
    const value = rows[0]?.[0];
    return value == null ? null : toBigint(value);
  }

  /**
   * 每个私聊分区最后一条消息的发送时间（unix 秒）。分析目录用它按「最近聊过」
   * 排序：名册顺序是数据库插入顺序，跟会话时间无关，看起来像乱排。
   * 只扫 40050，走覆盖索引，不做 JOIN。
   */
  async lastSendTimes(): Promise<Map<string, number>> {
    const rows = await this.qq.query(
      `SELECT "40021", MAX("40050") FROM ${this.table}
       WHERE "40021" IS NOT NULL AND "40021" != '' AND "40050" > 0
       GROUP BY "40021"`,
    );
    const times = new Map<string, number>();
    for (const row of rows) {
      const uid = String(row[0] ?? '');
      const time = Number(row[1] ?? 0);
      if (uid && time > 0) times.set(uid, time);
    }
    return times;
  }

  /** 分析对象来自真实私聊分区，不依赖好友名册或最近会话是否还在。 */
  async listPeerIdentities(): Promise<Array<{ uid: string; uin: string }>> {
    const rows = await this.qq.query(
      `SELECT "40021", CASE WHEN MIN(NULLIF("40030",0)) = MAX(NULLIF("40030",0))
         THEN MAX(NULLIF("40030",0)) ELSE NULL END
       FROM ${this.table} WHERE "40021" IS NOT NULL AND "40021" != '' GROUP BY "40021"`,
    );
    return rows.map((row) => ({ uid: String(row[0]), uin: row[1] == null ? '' : String(row[1]) }));
  }

  /**
   * 从真实发送时间取北京日历年份，不依赖可能缺失或滞后的 40058 日字段。
   * 复用已有时间索引按年跳转；无索引时短分页，不筛发送方向。
   */
  async yearsWithMessages(): Promise<number[]> {
    return queryMessageYears(this.qq, this.table);
  }

  /**
   * Infer the account's own uin + uid from the data itself, in ONE pass: in
   * `c2c_msg_table` column 40021 (targetUid) is always the peer, and the rows
   * we sent are exactly the ones whose 40020 (senderUid) differs from the
   * peer. So the most common (40033, 40020) pair among those rows is our own
   * identity — fully independent of profile_info / session identity, and always
   * consistent with the database being scanned.
   *
   * `40020 NOT GLOB '[0-9]*'` drops QQ's deleted/recalled placeholder rows,
   * which write the group code (digits) into the sender column. Either field is
   * null when there is no evidence (no sent rows at all) — the pair is only
   * meaningful together, so callers should treat a null uin as "no identity".
   */
  async inferSelfIdentity(): Promise<{ uin: bigint | null; uid: string | null }> {
    const rows = await this.qq.query(
      `SELECT "40033", "40020", COUNT(*) AS n FROM ${this.table}
       WHERE "40020" != "40021" AND "40020" != '' AND "40033" > 0
         AND "40020" NOT GLOB '[0-9]*'
       GROUP BY "40033", "40020" ORDER BY n DESC LIMIT 1`,
    );
    const uin = rows[0]?.[0];
    if (uin == null) return { uin: null, uid: null };
    return { uin: toBigint(uin), uid: toStr(rows[0]?.[1]) || null };
  }

  /**
   * The account's own uin only. Kept as the narrow accessor for callers that
   * feed a group direction count; it shares {@link inferSelfIdentity}'s query
   * so the two can never disagree. Returns null when there is no evidence.
   */
  async inferSelfUin(): Promise<bigint | null> {
    return (await this.inferSelfIdentity()).uin;
  }

  /**
   * Split the whole table's rows in a time window into sent / received, in ONE
   * pass. Prefer `40013 IN (1, 2, 4, 5)` (self / other-device / self-forward /
   * self-multi-forward) whenever column `40013` exists — QQ's `40040 = 1`
   * misses roaming-pulled other-device self-sent rows (72.7% in one 2025
   * sample) and marks some incoming `40011=19` call rows as 1. Minimal test
   * fixtures without `40013` fall back to `40040 = 1`.
   */
  async countByDirection(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<{ sent: number; received: number }> {
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const sentExpr = (await this.hasSendTypeColumn()) ? `"40013" IN (1, 2, 4, 5)` : `"40040" = 1`;
    const rows = await this.qq.query(
      `SELECT COUNT(*) AS n, SUM(CASE WHEN ${sentExpr} THEN 1 ELSE 0 END) AS sent
       FROM ${this.table}${where}`,
      params,
    );
    const total = Number(rows[0]?.[0] ?? 0);
    const sent = Number(rows[0]?.[1] ?? 0);
    const received = total - sent;
    return { sent, received };
  }

  private hasSendTypeColumnCache: Promise<boolean> | null = null;

  /**
   * 检测表是否含 `40013`（sendType）列；兼容精简夹具或旧库。
   */
  private hasSendTypeColumn(): Promise<boolean> {
    if (!this.hasSendTypeColumnCache) {
      this.hasSendTypeColumnCache = this.qq
        .tableColumns(this.table)
        .then((cols) => cols.has('40013'))
        .catch(() => false);
    }
    return this.hasSendTypeColumnCache;
  }

  /**
   * 仅保留真实个人私聊（1 普通私聊 + 10/99/100/101 各类临时会话），排除住在
   * `c2c_msg_table` 里的公众号(103)/服务号(118)/数据线(8,134)/AI助手(45)等。
   * 兼容缺失 40010 列的旧库或精简夹具。
   */
  private async directChatTypeCondition(): Promise<string | null> {
    if (!this.hasChatTypeColumnCache) {
      this.hasChatTypeColumnCache = this.qq
        .tableColumns(this.table)
        .then((cols) => cols.has('40010'))
        .catch(() => false);
    }
    if (!(await this.hasChatTypeColumnCache)) return null;
    return `("40010" IS NULL OR "40010" IN (1, 10, 99, 100, 101))`;
  }

  /**
   * One-pass aggregation of the whole table (or a time window) into
   * `(peer, Beijing calendar day)` buckets. Direction follows the same self-proof
   * as {@link countByDirection}, so `mine` can be subtracted from `total` to get
   * the peer's side without any external identity.
   *
   * 日期显式加八小时，与报告的北京午夜边界一致，不读取主机时区。
   * No body column is touched — this is the cheapest way to answer "which
   * conversation, on which day, was the busiest" and to feed per-day walls.
   */
  async peerDayTallies(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<C2cPeerDayTally[]> {
    // 0 不是合法 sendTime；年度报告的「某年某月某日」故事不能落到 1970 上。
    const conditions: string[] = [`"40050" > 0`];
    const directCond = await this.directChatTypeCondition();
    if (directCond) conditions.push(directCond);
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    const where = ` WHERE ${conditions.join(' AND ')}`;
    const sentExpr = (await this.hasSendTypeColumn())
      ? `"40013" IN (1, 2, 4, 5)`
      : `"40020" != "40021" AND "40020" != ''`;
    const rows = await this.qq.query(
      `SELECT "40021",
              strftime('%Y-%m-%d',"40050",'unixepoch','+8 hours') AS day,
              COUNT(*) AS total,
              SUM(CASE WHEN ${sentExpr} THEN 1 ELSE 0 END) AS mine
       FROM ${this.table}${where}
       GROUP BY "40021", day`,
      params,
    );
    return rows.map((row) => ({
      peerUid: String(row[0] ?? ''),
      date: String(row[1] ?? ''),
      total: Number(row[2] ?? 0),
      mine: Number(row[3] ?? 0),
    }));
  }

  /**
   * 一个时间窗内**自己发出的**私聊按「星期 × 北京小时」聚合，返回 7×24 矩阵。
   *
   * 方向与 {@link countByDirection} 保持一致：有 `40013` 列时按
   * `"40013" IN (1, 2, 4, 5)`（不漏掉 `40040=0` 的他端漫游补拉行），精简夹具
   * 缺少 `40013` 时退回 `"40040" = 1`。小时/星期使用显式八小时偏移。
   */
  async sentWeekdayHourlyTallies(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<SentWeekdayHourlyGrid> {
    const sentExpr = (await this.hasSendTypeColumn()) ? `"40013" IN (1, 2, 4, 5)` : `"40040" = 1`;
    const conditions: string[] = [`"40050" > 0`, sentExpr];
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    const rows = await this.qq.query(
      `SELECT ((("40050" + 28800) / 86400) + 4) % 7 AS dow,
              (("40050" + 28800) / 3600) % 24 AS hour,
              COUNT(*) AS n
       FROM ${this.table}
       WHERE ${conditions.join(' AND ')}
       GROUP BY dow, hour`,
      params,
    );
    return buildWeekdayHourlyGrid(rows);
  }

  /**
   * 自己发出的消息，逐条解码正文 —— 年度报告「我的话」页的原始素材。
   *
   * 方向与 {@link countByDirection} 一致：有 `40013` 列时用
   * `"40013" IN (1, 2, 4, 5)`，缺列时退回 `"40020" != "40021" AND "40020" != ''`。
   * 窗口时间用调用方给的 unix 秒半开区间；逐批输出正文，只保留当前批次。
   */
  /** 原生 Rust「我的话」单遍扫描（私聊+群聊 + 结巴分词）；旧产物不支持时返回 null。 */
  async summarizeVoiceNative(optionsJson: string): Promise<string | null> {
    return this.qq.annualReportSummarizeVoice(optionsJson);
  }

  /**
   * 按 `rowid` 升序分批只读扫描私聊消息的原始 `40800` BLOB（供表情包博物馆后台 Worker 流式解析）。
   * 严格使用 `"40050"` 作为发送时间，自动忽略缺表与空正文行。
   */
  async readRawMediaScanPage(afterRowId?: bigint, limit = 256): Promise<RawMediaScanPage> {
    const pageLimit = Math.max(16, Math.min(1024, Math.floor(limit) || 256));
    if (!(await this.hasTable())) return { rows: [], hasMore: false };
    const columns = await this.qq.tableColumns(this.table).catch(() => new Set<string>());
    if (!columns.size || !columns.has('40800') || !columns.has('40050')) {
      return { rows: [], hasMore: false };
    }
    const colMsgId = columns.has('40001') ? '"40001"' : 'rowid';
    const colMsgSeq = columns.has('40003') ? '"40003"' : '0';
    const colSenderUid = columns.has('40020') ? '"40020"' : "''";
    const colPeerUid = columns.has('40021') ? '"40021"' : "''";
    const colSenderUin = columns.has('40033') ? '"40033"' : '0';
    const colMsgType = columns.has('40011') ? '"40011"' : '0';
    const colSubMsgType = columns.has('40012') ? '"40012"' : '0';

    const conditions: string[] = [`"40050" > 0`, `length("40800") > 0`];
    if (columns.has('40021')) {
      conditions.push(`"40021" IS NOT NULL AND "40021" != '' AND CAST("40021" AS TEXT) != '0'`);
    }
    const directCond = await this.directChatTypeCondition();
    if (directCond) conditions.push(directCond);

    const params: SqlValue[] = [];
    if (afterRowId !== undefined) {
      conditions.push('rowid > ?');
      params.push(afterRowId);
    }
    params.push(BigInt(pageLimit));

    const sqlRows = await this.qq.query(
      `SELECT rowid, ${colMsgId}, ${colMsgSeq}, ${colSenderUid}, ${colPeerUid}, ${colSenderUin}, "40050", ${colMsgType}, ${colSubMsgType}, "40800"
       FROM ${this.table}
       WHERE ${conditions.join(' AND ')}
       ORDER BY rowid ASC
       LIMIT ?`,
      params,
    );

    const rows: RawMediaScanRow[] = [];
    let lastRowId: bigint | undefined;
    for (const row of sqlRows) {
      const rowId = toBigint(row[0]);
      lastRowId = rowId;
      const body = row[9];
      if (!(body instanceof Uint8Array) || body.byteLength === 0) continue;
      const convId = toStr(row[4]);
      if (!convId || convId === '0') continue;
      const sendTime = Number(row[6] ?? 0);
      if (!Number.isFinite(sendTime) || sendTime <= 0) continue;
      rows.push({
        rowId,
        convType: 'c2c',
        convId,
        msgId: String(toBigint(row[1])),
        msgSeq: String(toBigint(row[2])),
        senderUid: toStr(row[3]),
        senderUin: String(toBigint(row[5])),
        sendTime,
        msgType: Number(row[7] ?? 0),
        subMsgType: Number(row[8] ?? 0),
        body,
      });
    }
    return {
      rows,
      ...(lastRowId !== undefined ? { lastRowId } : {}),
      hasMore: sqlRows.length >= pageLimit,
    };
  }

  async *rawSentSpeechBatches(
    opts: { startTime?: number; endTime?: number } = {},
  ): AsyncGenerator<RawSentSpeechRow[]> {
    const sentConds = (await this.hasSendTypeColumn())
      ? [`"40013" IN (1, 2, 4, 5)`]
      : [`"40020" != "40021"`, `"40020" != ''`];
    const conditions: string[] = [`"40050" > 0`, ...sentConds, `length("40800") > 0`];
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    for await (const rows of reportRowBatches(
      this.qq,
      this.table,
      '"40050","40800"',
      conditions,
      params,
    )) {
      const batch: RawSentSpeechRow[] = [];
      for (const row of rows) {
        if (row[1] instanceof Uint8Array && row[1].byteLength > 0) {
          batch.push({ sendTime: toBigint(row[0]), body: row[1] });
        }
      }
      if (batch.length > 0) yield batch;
    }
  }

  async *sentSpeechBatches(
    opts: { startTime?: number; endTime?: number } = {},
  ): AsyncGenerator<SentSpeechRow[]> {
    const sentConds = (await this.hasSendTypeColumn())
      ? [`"40013" IN (1, 2, 4, 5)`]
      : [`"40020" != "40021"`, `"40020" != ''`];
    const conditions: string[] = [`"40050" > 0`, ...sentConds, `length("40800") > 0`];
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    yield* reportSpeechBatches(
      reportRowBatches(this.qq, this.table, '"40050","40800"', conditions, params),
    );
  }

  /**
   * 一个时间窗内每个会话的「开场次数」拆分 —— 只扫四列元数据（对端 / 发送者 /
   * 时间 / 会话序号），不触碰 40800 消息体。
   *
   * 切分规则与 {@link CONVERSATION_GAP_SECONDS} 一致：通过 SQLite `LAG()` 窗口函数
   * 在库内直接完成会话内 5 小时静默切分与聚合，避免把百万行逐条传回 JS。
   * 窗口为 0/缺省时覆盖整表，供「历史以来」口径。
   */
  async initiationTallies(
    opts: { startTime?: number; endTime?: number; gapSeconds?: number } = {},
  ): Promise<C2cInitiationTally[]> {
    const conditions: string[] = [`"40050" > 0`, `"40021" IS NOT NULL`, `"40021" != ''`];
    const directCond = await this.directChatTypeCondition();
    if (directCond) conditions.push(directCond);
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    const gapSeconds = opts.gapSeconds ?? CONVERSATION_GAP_SECONDS;
    const gapParam: SqlValue = Number.isInteger(gapSeconds) ? BigInt(gapSeconds) : gapSeconds;
    const hasSendType = await this.hasSendTypeColumn();
    const mineExpr = hasSendType
      ? `CASE WHEN "40013" IN (1, 2, 4, 5) THEN 1 ELSE 0 END`
      : `CASE WHEN "40020" IS NOT NULL AND "40020" != '' AND "40020" != "40021" THEN 1 ELSE 0 END`;

    const rows = await this.qq.query(
      `WITH ordered AS (
         SELECT "40021" AS peer_uid,
                "40050" AS send_time,
                ${mineExpr} AS is_mine,
                LAG("40050") OVER (
                  PARTITION BY "40021"
                  ORDER BY "40027" ASC, "40003" ASC, "40050" ASC, "40001" ASC
                ) AS prev_time
         FROM ${this.table}
         WHERE ${conditions.join(' AND ')}
       )
       SELECT peer_uid,
              SUM(CASE WHEN prev_time IS NULL OR send_time - prev_time > ? THEN is_mine ELSE 0 END) AS mine,
              SUM(CASE WHEN prev_time IS NULL OR send_time - prev_time > ? THEN 1 - is_mine ELSE 0 END) AS theirs,
              SUM(is_mine) AS my_messages,
              SUM(1 - is_mine) AS their_messages
       FROM ordered
       GROUP BY peer_uid`,
      [...params, gapParam, gapParam],
    );

    return rows.map((row) => {
      const mine = Number(row[1] ?? 0);
      const theirs = Number(row[2] ?? 0);
      return {
        peerUid: String(row[0] ?? ''),
        mine,
        theirs,
        total: mine + theirs,
        myMessages: Number(row[3] ?? 0),
        theirMessages: Number(row[4] ?? 0),
      };
    });
  }

  /**
   * 仅读取单个会话在半开时间窗内的原始 40800 正文 BLOB，供 Worker 线程异步解码分词。
   */
  async listRawBodiesInWindow(
    part: C2cPartition,
    opts: { startTime: number; endTime: number },
  ): Promise<Uint8Array[]> {
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT "40800" FROM ${this.table}
        WHERE ${clause} AND "40050" >= ? AND "40050" < ? AND length("40800") > 0`,
      [value, BigInt(Math.floor(opts.startTime)), BigInt(Math.floor(opts.endTime))],
    );
    const bodies: Uint8Array[] = [];
    for (const row of rows) {
      if (row[0] instanceof Uint8Array && row[0].byteLength > 0) bodies.push(row[0]);
    }
    return bodies;
  }

  /**
   * Full rows of ONE conversation whose sendTime falls inside a half-open
   * window, oldest first. Used by the annual report's highlights page to
   * decode just the bodies of the busiest peer-day (for its common words)
   * instead of decoding every conversation in the database.
   */
  async listTimeWindow(
    part: C2cPartition,
    opts: { startTime: number; endTime: number },
  ): Promise<C2cMsg[]> {
    const { clause, value } = partitionWhere(part);
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${clause} AND "40050" >= ? AND "40050" < ?
        ${ORDER_OLDEST_FIRST}`,
      [value, BigInt(Math.floor(opts.startTime)), BigInt(Math.floor(opts.endTime))],
    );
    return rows.map(rowToC2cMsg);
  }

  /**
   * 统计**我发出的**私聊消息里各套装扮各用了多少条（列 40801），顺带采样正文。
   *
   * 一次单向扫描：`SELECT "40801","40800","40050"` + 与 {@link countByDirection} 同一个
   * 方向判据（40021 恒为对端，`senderUid != targetUid` 即我发的）。40800 虽然选进来了，
   * 但**只在某套装扮的样本还没攒够时才解码**（见 {@link tallyDressBlobs}），全表扫描里
   * 真正解正文的次数是「套数 × 每套上限」这个常数级的量。
   *
   * 空 BLOB 的行在 SQL 侧就滤掉（`length("40801") > 0`），没装扮的账号几乎整表被
   * 过滤，扫描量远小于行数。
   */
  async tallyDress(opts: { startTime?: number; endTime?: number } = {}): Promise<DressTally> {
    const conditions = [`"40020" != "40021"`, `"40020" != ''`, `length("40801") > 0`];
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    return tallyDressFromTable(this.qq, this.table, conditions, params, emptyDressTally());
  }

  /** 仅返回 SQL GROUP BY 折叠后的 40801 原始分组，供 Worker 线程离线端簇推断。 */
  async rawClientClusterGroups(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<RawC2cClientClusterRow[]> {
    if (this.table !== 'c2c_msg_table') return [];
    return (await readRawClientClusterGroups(
      this.qq,
      'c2c_msg_table',
      'c2c',
      opts,
    )) as RawC2cClientClusterRow[];
  }

  /** 统计收到的私聊纯文本（`40013=0, 2/1`）在 `40801` 参考端簇上的总体与按好友分布。 */
  async tallyClientClusters(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<ClientClusterTally> {
    if (this.table !== 'c2c_msg_table') {
      return { totals: { android: 0, ios: 0, desktop: 0, bot: 0 }, peers: [] };
    }
    return tallyClientClustersFromTable(this.qq, 'c2c_msg_table', 'c2c', opts);
  }

  /**
   * Batch count messages per peer by uid. Returns { uid: count }.
   *
   * `opts` narrows the count without changing the (indexed) `40021 IN (…)`
   * grouping — every filter is an extra `AND` on the same scan:
   *   - `startTime`/`endTime` (unix seconds) → window on `40050` sendTime;
   *   - `senderUid` → count only messages *this* uid sent (e.g. self, to get
   *     「我发了多少」 rather than the conversation total).
   */
  async countByUids(
    uids: string[],
    opts: { startTime?: number; endTime?: number; senderUid?: string } = {},
  ): Promise<Record<string, number>> {
    if (uids.length === 0) return {};
    const placeholders = uids.map(() => '?').join(',');
    const conditions = [`"40021" IN (${placeholders})`];
    const params: SqlValue[] = [...uids];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" <= ?`);
      params.push(BigInt(opts.endTime));
    }
    if (opts.senderUid) {
      conditions.push(`"40020" = ?`);
      params.push(opts.senderUid);
    }
    const rows = await this.qq.query(
      `SELECT "40021", COUNT(*) FROM ${this.table} WHERE ${conditions.join(' AND ')} GROUP BY "40021"`,
      params,
    );
    const result: Record<string, number> = {};
    for (const row of rows) {
      const uid = String(row[0] ?? '');
      const count = typeof row[1] === 'bigint' ? Number(row[1]) : Number(row[1] ?? 0);
      if (uid) result[uid] = count;
    }
    return result;
  }

  /**
   * 一次扫描统计全部个人私聊会话（含已删好友与临时会话，排除公众号/服务号/数据线/AI助手）
   * 在指定时间窗内的总条数与自己发出的条数。
   */
  async countByPeerDirection(
    opts: { startTime?: number; endTime?: number; senderUid?: string } = {},
  ): Promise<Array<{ peerUid: string; total: number; mine: number }>> {
    const conditions: string[] = [`"40021" IS NOT NULL`, `"40021" != ''`];
    const directCond = await this.directChatTypeCondition();
    if (directCond) conditions.push(directCond);
    const params: SqlValue[] = [];
    const mineExpr = opts.senderUid
      ? `SUM(CASE WHEN "40020" = ? THEN 1 ELSE 0 END)`
      : `SUM(CASE WHEN "40020" != "40021" AND "40020" != '' THEN 1 ELSE 0 END)`;
    if (opts.senderUid) params.push(opts.senderUid);
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" <= ?`);
      params.push(BigInt(opts.endTime));
    }
    const rows = await this.qq.query(
      `SELECT "40021", COUNT(*) AS total, ${mineExpr} AS mine
       FROM ${this.table}
       WHERE ${conditions.join(' AND ')}
       GROUP BY "40021"`,
      params,
    );
    const out: Array<{ peerUid: string; total: number; mine: number }> = [];
    for (const row of rows) {
      const peerUid = String(row[0] ?? '');
      const total = typeof row[1] === 'bigint' ? Number(row[1]) : Number(row[1] ?? 0);
      const mine = typeof row[2] === 'bigint' ? Number(row[2]) : Number(row[2] ?? 0);
      if (peerUid && total > 0) out.push({ peerUid, total, mine: Math.min(mine, total) });
    }
    return out;
  }

  /**
   * 一次 SQL 聚合某天 [startSec, endSec) 全部个人私聊会话的消息计数、我的发言数、
   * 最后活跃秒数及按北京小时（相对 startSec）分布，避免逐会话解码 protobuf。
   */
  async dailyDigestStats(
    startSec: number,
    endSec: number,
    opts: { senderUid?: string } = {},
  ): Promise<{
    peers: Array<{ peerUid: string; total: number; myCount: number; lastSec: number }>;
    hourlyMine: Array<{ hour: number; count: number; firstSec: number; lastSec: number }>;
  }> {
    const conditions: string[] = [
      `"40021" IS NOT NULL`,
      `"40021" != ''`,
      `"40050" >= ?`,
      `"40050" < ?`,
    ];
    const directCond = await this.directChatTypeCondition();
    if (directCond) conditions.push(directCond);
    const minePredicate = opts.senderUid ? `"40020" = ?` : `"40020" != "40021" AND "40020" != ''`;
    const whereClause = conditions.join(' AND ');
    const peerParams: SqlValue[] = [
      ...(opts.senderUid ? [opts.senderUid] : []),
      BigInt(startSec),
      BigInt(endSec),
    ];
    const hourParams: SqlValue[] = [
      BigInt(startSec),
      BigInt(startSec),
      BigInt(endSec),
      ...(opts.senderUid ? [opts.senderUid] : []),
    ];
    const [peerRows, hourRows] = await Promise.all([
      this.qq.query(
        `SELECT "40021", COUNT(*) AS total, SUM(CASE WHEN ${minePredicate} THEN 1 ELSE 0 END) AS mine, MAX("40050") AS lastSec
         FROM ${this.table}
         WHERE ${whereClause}
         GROUP BY "40021"`,
        peerParams,
      ),
      this.qq.query(
        `SELECT CAST(("40050" - ?) / 3600 AS INTEGER) AS hr, COUNT(*) AS n, MIN("40050"), MAX("40050")
         FROM ${this.table}
         WHERE ${whereClause} AND (${minePredicate})
         GROUP BY 1`,
        hourParams,
      ),
    ]);
    const peers: Array<{ peerUid: string; total: number; myCount: number; lastSec: number }> = [];
    for (const row of peerRows) {
      const peerUid = String(row[0] ?? '');
      const total = Number(row[1] ?? 0);
      const myCount = Math.min(Number(row[2] ?? 0), total);
      const lastSec = Number(row[3] ?? 0);
      if (peerUid && total > 0) peers.push({ peerUid, total, myCount, lastSec });
    }
    const hourlyMine: Array<{ hour: number; count: number; firstSec: number; lastSec: number }> =
      [];
    for (const row of hourRows) {
      const hour = Number(row[0] ?? -1);
      const count = Number(row[1] ?? 0);
      if (hour >= 0 && hour < 24 && count > 0) {
        hourlyMine.push({
          hour,
          count,
          firstSec: Number(row[2] ?? 0),
          lastSec: Number(row[3] ?? 0),
        });
      }
    }
    return { peers, hourlyMine };
  }

  /** 检查 c2c_msg_table 是否有以 40050 (sendTime) 为前导列的索引（供 Q4 Fast Path A 门禁）。 */
  hasLeadingSendTimeIndex(): Promise<boolean> {
    return this.qq.hasLeadingIndex(this.table, '40050');
  }

  /** 按 sendTime (40050) + clientSeq (40005) 只读查找私聊合并转发来源候选行。 */
  async findBySendTimeAndClientSeq(
    sendTimeMin: bigint,
    sendTimeMax: bigint,
    clientSeq: bigint,
    limit = 8,
  ): Promise<C2cMsg[]> {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const timeClause = sendTimeMin === sendTimeMax ? `"40050" = ?` : `"40050" BETWEEN ? AND ?`;
    const params: SqlValue[] =
      sendTimeMin === sendTimeMax
        ? [sendTimeMin, clientSeq, BigInt(limit)]
        : [sendTimeMin, sendTimeMax, clientSeq, BigInt(limit)];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${timeClause} AND "40005" = ? AND ${syncExclude}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToC2cMsg);
  }

  /**
   * 按 sendTime (40050) + msgSeq (40003) 只读查找私聊/群临时会话合并转发来源候选行。
   * 用于群临时会话（`40010=100` 等）被 QQ 序列化为群聊形态（`40010=2, 40003=msgSeq, 40005=0`）
   * 时的兜底反查；调用方必须先验证 `hasLeadingSendTimeIndex()` 为真，避免全表扫描。
   */
  async findBySendTimeAndMsgSeq(
    sendTimeMin: bigint,
    sendTimeMax: bigint,
    msgSeq: bigint,
    limit = 8,
  ): Promise<C2cMsg[]> {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const timeClause = sendTimeMin === sendTimeMax ? `"40050" = ?` : `"40050" BETWEEN ? AND ?`;
    const directCond = await this.directChatTypeCondition();
    const chatTypeClause = directCond ? ` AND ${directCond}` : '';
    const params: SqlValue[] =
      sendTimeMin === sendTimeMax
        ? [sendTimeMin, msgSeq, BigInt(limit)]
        : [sendTimeMin, sendTimeMax, msgSeq, BigInt(limit)];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${timeClause} AND "40003" = ?${chatTypeClause} AND ${syncExclude}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToC2cMsg);
  }

  /**
   * 按 sendTime (40050) 只读查找私聊候选行（仅用于缺序号时的高熵内容指纹兜底）。
   * 调用方必须先验证 `hasLeadingSendTimeIndex()` 为真，避免无索引全表扫描。
   */
  async findBySendTime(sendTimeMin: bigint, sendTimeMax: bigint, limit = 16): Promise<C2cMsg[]> {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const timeClause = sendTimeMin === sendTimeMax ? `"40050" = ?` : `"40050" BETWEEN ? AND ?`;
    const params: SqlValue[] =
      sendTimeMin === sendTimeMax
        ? [sendTimeMin, BigInt(limit)]
        : [sendTimeMin, sendTimeMax, BigInt(limit)];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${timeClause} AND ${syncExclude}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToC2cMsg);
  }

  /** 在已知私聊分区内按 sendTime (40050) 范围（可选精确 clientSeq 40005）查找对齐候选行。 */
  async findInPartitionBySendTime(
    part: C2cPartition,
    sendTimeMin: bigint,
    sendTimeMax: bigint,
    clientSeq?: bigint,
    limit = 16,
  ): Promise<C2cMsg[]> {
    const { clause, value } = partitionWhere(part);
    const syncExclude = await this.nonSyncPlaceholderClause();
    const conds: string[] = [clause, `"40050" BETWEEN ? AND ?`, syncExclude];
    const params: SqlValue[] = [value, sendTimeMin, sendTimeMax];
    if (clientSeq !== undefined) {
      conds.push(`"40005" = ?`);
      params.push(clientSeq);
    }
    params.push(BigInt(limit));
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${conds.join(' AND ')}
        ORDER BY "40050" ASC, "40001" ASC
        LIMIT ?`,
      params,
    );
    return rows.map(rowToC2cMsg);
  }

  /**
   * 私聊省略上下文区间轻量元数据扫描（零 BLOB 读取）：
   * 走 `c2c_msg_table_idx40027_40050`，排除灰条（`40011=5`）与空壳，并排除已在转发中的 `40001`。
   * 传入边界 `minMsgId`/`maxMsgId` 时按 `(40050, 40001)` 严格元组切分，消除同秒消息重复计入或越界。
   */
  async listOmittedContextMeta(
    part: C2cPartition,
    range: {
      minSendTime?: bigint;
      minMsgId?: bigint;
      maxSendTime?: bigint;
      maxMsgId?: bigint;
      strictMin?: boolean;
      strictMax?: boolean;
      direction?: 'asc' | 'desc';
      excludeMsgIds?: readonly bigint[];
      includeDeletedMsgIds?: readonly bigint[];
    },
    limit = 501,
  ): Promise<
    Array<{
      msgId: bigint;
      msgSeq: bigint;
      clientSeq: bigint;
      sendTime: bigint;
      msgType: bigint;
      subType: bigint;
    }>
  > {
    const { clause, value } = partitionWhere(part);
    const syncExclude = await this.nonSyncPlaceholderClause();
    const conds: string[] = [clause, syncExclude, `COALESCE("40011", 0) != 5`];
    const params: SqlValue[] = [value];
    if (range.minSendTime !== undefined) {
      if (range.minMsgId !== undefined) {
        conds.push(`"40050" >= ? AND ("40050" > ? OR ("40050" = ? AND "40001" > ?))`);
        params.push(range.minSendTime, range.minSendTime, range.minSendTime, range.minMsgId);
      } else {
        conds.push(range.strictMin ? `"40050" > ?` : `"40050" >= ?`);
        params.push(range.minSendTime);
      }
    }
    if (range.maxSendTime !== undefined) {
      if (range.maxMsgId !== undefined) {
        conds.push(`"40050" <= ? AND ("40050" < ? OR ("40050" = ? AND "40001" < ?))`);
        params.push(range.maxSendTime, range.maxSendTime, range.maxSendTime, range.maxMsgId);
      } else {
        conds.push(range.strictMax ? `"40050" < ?` : `"40050" <= ?`);
        params.push(range.maxSendTime);
      }
    }
    if (range.includeDeletedMsgIds && range.includeDeletedMsgIds.length > 0) {
      const uniqueDeleted = [...new Set(range.includeDeletedMsgIds.map((id) => id.toString()))];
      conds.push(
        `(NOT (COALESCE("40011", 0) = 1 AND COALESCE("40012", 0) = 1) OR "40001" IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`,
      );
      params.push(JSON.stringify(uniqueDeleted));
    } else {
      conds.push(`NOT (COALESCE("40011", 0) = 1 AND COALESCE("40012", 0) = 1)`);
    }
    if (range.excludeMsgIds && range.excludeMsgIds.length > 0) {
      const uniqueExcluded = [...new Set(range.excludeMsgIds.map((id) => id.toString()))];
      conds.push(`"40001" NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`);
      params.push(JSON.stringify(uniqueExcluded));
    }
    const order =
      range.direction === 'desc'
        ? `ORDER BY "40050" DESC, "40001" DESC`
        : `ORDER BY "40050" ASC, "40001" ASC`;
    params.push(BigInt(limit));
    const rows = await this.qq.query(
      `SELECT "40001", "40003", "40005", "40050", "40011", "40012" FROM ${this.table}
        WHERE ${conds.join(' AND ')}
        ${order}
        LIMIT ?`,
      params,
    );
    return rows.map((row) => ({
      msgId: toBigint(row[0]),
      msgSeq: toBigint(row[1]),
      clientSeq: toBigint(row[2]),
      sendTime: toBigint(row[3]),
      msgType: toBigint(row[4]),
      subType: toBigint(row[5]),
    }));
  }

  /**
   * 私聊省略上下文分页拉取完整消息行（走 `c2c_msg_table_idx40027_40050`，每页 LIMIT 20）。
   * 传入边界 `minMsgId`/`maxMsgId` 时按 `(40050, 40001)` 严格元组切分。
   */
  async listOmittedContextPage(
    part: C2cPartition,
    range: {
      minSendTime?: bigint;
      minMsgId?: bigint;
      maxSendTime?: bigint;
      maxMsgId?: bigint;
      strictMin?: boolean;
      strictMax?: boolean;
      direction: 'asc' | 'desc';
      cursor?: { sendTime: bigint; msgId: bigint };
      excludeMsgIds?: readonly bigint[];
      includeDeletedMsgIds?: readonly bigint[];
    },
    limit = 20,
  ): Promise<C2cMsg[]> {
    const { clause, value } = partitionWhere(part);
    const syncExclude = await this.nonSyncPlaceholderClause();
    const conds: string[] = [clause, syncExclude, `COALESCE("40011", 0) != 5`];
    const params: SqlValue[] = [value];
    if (range.minSendTime !== undefined) {
      if (range.minMsgId !== undefined) {
        conds.push(`"40050" >= ? AND ("40050" > ? OR ("40050" = ? AND "40001" > ?))`);
        params.push(range.minSendTime, range.minSendTime, range.minSendTime, range.minMsgId);
      } else {
        conds.push(range.strictMin ? `"40050" > ?` : `"40050" >= ?`);
        params.push(range.minSendTime);
      }
    }
    if (range.maxSendTime !== undefined) {
      if (range.maxMsgId !== undefined) {
        conds.push(`"40050" <= ? AND ("40050" < ? OR ("40050" = ? AND "40001" < ?))`);
        params.push(range.maxSendTime, range.maxSendTime, range.maxSendTime, range.maxMsgId);
      } else {
        conds.push(range.strictMax ? `"40050" < ?` : `"40050" <= ?`);
        params.push(range.maxSendTime);
      }
    }
    if (range.cursor) {
      const { sendTime, msgId } = range.cursor;
      if (range.direction === 'desc') {
        conds.push(`("40050" < ? OR ("40050" = ? AND "40001" < ?))`);
      } else {
        conds.push(`("40050" > ? OR ("40050" = ? AND "40001" > ?))`);
      }
      params.push(sendTime, sendTime, msgId);
    }
    if (range.includeDeletedMsgIds && range.includeDeletedMsgIds.length > 0) {
      const uniqueDeleted = [...new Set(range.includeDeletedMsgIds.map((id) => id.toString()))];
      conds.push(
        `(NOT (COALESCE("40011", 0) = 1 AND COALESCE("40012", 0) = 1) OR "40001" IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))`,
      );
      params.push(JSON.stringify(uniqueDeleted));
    } else {
      conds.push(`NOT (COALESCE("40011", 0) = 1 AND COALESCE("40012", 0) = 1)`);
    }
    if (range.excludeMsgIds && range.excludeMsgIds.length > 0) {
      const uniqueExcluded = [...new Set(range.excludeMsgIds.map((id) => id.toString()))];
      conds.push(`"40001" NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`);
      params.push(JSON.stringify(uniqueExcluded));
    }
    const order =
      range.direction === 'desc'
        ? `ORDER BY "40050" DESC, "40001" DESC`
        : `ORDER BY "40050" ASC, "40001" ASC`;
    params.push(BigInt(limit));
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM ${this.table}
        WHERE ${conds.join(' AND ')}
        ${order}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToC2cMsg);
  }

  private async nonSyncPlaceholderClause(): Promise<string> {
    return `NOT (COALESCE("40011", 0) = 1 AND COALESCE("40012", 0) = 1 AND "40800" IS NULL)`;
  }

  /**
   * 私聊表最新一条消息的发送时间（列 40050，unix 秒）。
   */
  async latestSendTime(): Promise<bigint | null> {
    const timeIndex = await this.qq.findIndexPrefix(this.table, ['40050']);
    const rows = timeIndex
      ? await this.qq.query(
          `SELECT MAX("40050") FROM ${this.table} INDEXED BY "${timeIndex.replaceAll('"', '""')}" WHERE "40050" > 0`,
        )
      : await this.qq.query(`SELECT "40050" FROM ${this.table} ORDER BY rowid DESC LIMIT 1`);
    const value = rows[0]?.[0];
    if (value == null) return null;
    const sec = toBigint(value);
    return sec > 0n ? sec : null;
  }

  /**
   * 按「私聊好友 × 北京自然月（YYYY-MM）」聚合互动强度基础数据。
   * 时间切片严格走列 40050（绝不使用 40058），并过滤公众号/服务号/数据线/AI 助手。
   */
  async monthlyPeerTallies(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<C2cMonthlyPeerTally[]> {
    const cols = await this.qq.tableColumns(this.table);
    const conditions: string[] = [
      `"40050" > 0`,
      `"40021" IS NOT NULL`,
      `"40021" != ''`,
      `"40021" != '0'`,
    ];
    const directCond = await this.directChatTypeCondition();
    if (directCond) conditions.push(directCond);
    if (cols.has('40011') && cols.has('40012') && cols.has('40800')) {
      conditions.push(
        `("40800" IS NOT NULL OR COALESCE("40011", 0) != 1 OR COALESCE("40012", 0) != 1)`,
      );
    }
    const params: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    const sentExpr = cols.has('40013')
      ? `"40013" IN (1, 2, 4, 5)`
      : cols.has('40040')
        ? `"40040" = 1`
        : `"40020" != "40021" AND "40020" != ''`;
    const peerUinExpr = cols.has('40030')
      ? `MAX(CASE WHEN "40030" > 0 THEN "40030" ELSE 0 END)`
      : `0`;
    const rows = await this.qq.query(
      `SELECT "40021",
              strftime('%Y-%m', "40050", 'unixepoch', '+8 hours') AS month,
              COUNT(*) AS total,
              SUM(CASE WHEN ${sentExpr} THEN 1 ELSE 0 END) AS sent,
              COUNT(DISTINCT strftime('%Y-%m-%d', "40050", 'unixepoch', '+8 hours')) AS active_days,
              MIN("40050") AS first_time,
              MAX("40050") AS last_time,
              ${peerUinExpr} AS peer_uin
       FROM ${this.table}
       WHERE ${conditions.join(' AND ')}
       GROUP BY "40021", month`,
      params,
    );
    const result: C2cMonthlyPeerTally[] = [];
    for (const row of rows) {
      const peerUid = toStr(row[0]).trim();
      const month = toStr(row[1]).trim();
      const total = Number(row[2] ?? 0);
      if (!peerUid || !month || total <= 0) continue;
      const sent = Number(row[3] ?? 0);
      const uinNum = toBigint(row[7]);
      result.push({
        peerUid,
        peerUin: uinNum > 0n ? uinNum.toString() : '',
        month,
        total,
        sent,
        received: Math.max(0, total - sent),
        activeDays: Number(row[4] ?? 0),
        firstTime: Number(row[5] ?? 0),
        lastTime: Number(row[6] ?? 0),
      });
    }
    return result;
  }

  /**
   * 按列 40050 读取某私聊在指定时间窗（如某月）内的消息样本（最新优先，含解码正文）。
   * 兼容精简夹具中缺失可选列（40002/40005/40013/40801）的场景。
   */
  async monthMessages(
    part: C2cPartition,
    opts: { startTime: number; endTime: number; limit?: number },
  ): Promise<C2cMsg[]> {
    const cols = await this.qq.tableColumns(this.table);
    const selectExpr = SELECT_COLUMN_NAMES.map((col) => (cols.has(col) ? `"${col}"` : 'NULL')).join(
      ',',
    );
    const { clause, value } = partitionWhere(part);
    const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 500)));
    const conds: string[] = [clause, `"40050" >= ?`, `"40050" < ?`, `"40800" IS NOT NULL`];
    if (cols.has('40011') && cols.has('40012')) {
      conds.push(`NOT (COALESCE("40011", 0) = 1 AND COALESCE("40012", 0) = 1)`);
    }
    const rows = await this.qq.query(
      `SELECT ${selectExpr} FROM ${this.table}
        WHERE ${conds.join(' AND ')}
        ORDER BY "40050" DESC, "40001" DESC
        LIMIT ?`,
      [value, BigInt(opts.startTime), BigInt(opts.endTime), BigInt(limit)],
    );
    return rows.map(rowToC2cMsg);
  }

  /** Drop the cached native connection. Call on account switch / shutdown. */
  close(): void {
    this.qq.close();
  }
}

function rowToC2cMsg(row: SqlRow): C2cMsg {
  const msgType = toBigint(row[8]);
  const subType = toBigint(row[9]);
  const raw40801 = row[10] instanceof Uint8Array ? row[10] : undefined;
  const sendTypeRaw = row[13] == null ? null : Number(toBigint(row[13]));
  const offlineDeviceCluster = raw40801
    ? inferOfflineClientClusterFromBlob(
        'c2c',
        raw40801,
        Number(msgType),
        Number(subType),
        sendTypeRaw,
        row[6] instanceof Uint8Array ? row[6] : undefined,
        { seq: Number(row[7]), clientSeq: Number(row[12]) },
      )?.kind
    : undefined;
  return {
    msgId: toBigint(row[0]),
    senderUid: toStr(row[1]),
    targetUid: toStr(row[2]),
    targetUin: toBigint(row[3]),
    senderUin: toBigint(row[4]),
    sendTime: toBigint(row[5]),
    elements: decodeBody(row[6], row[8], row[9]),
    msgSeq: toBigint(row[7]),
    msgType,
    subType,
    decoration: decodeDress(row[10]),
    ...(offlineDeviceCluster ? { offlineDeviceCluster } : {}),
    msgRandom: toBigint(row[11]),
    clientSeq: toBigint(row[12]),
    sendType: toBigint(row[13]),
  };
}

/** As {@link rowToC2cMsg} but for a `SELECT rowid, …` row (indices shifted +1). */
function rowToC2cMsgWithRowId(row: SqlRow): C2cMsg & { rowId: bigint } {
  return { ...rowToC2cMsg(row.slice(1)), rowId: toBigint(row[0]) };
}
