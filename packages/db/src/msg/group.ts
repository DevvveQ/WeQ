/**
 * `group_msg_table` — group-chat messages.
 *
 * Same column layout as c2c_msg_table, the conversation key being the group
 * code instead of a peer uid:
 *   40001  msgId           (INTEGER)
 *   40003  msgSeq          (INTEGER — per-group incrementing sequence)
 *   40020  senderUid       (TEXT)
 *   40027  targetGroupCode (INTEGER as text — 群号; conversation key, indexed)
 *   40033  senderUin       (INTEGER — sender QQ number)
 *   40040  sentSource      (INTEGER — 账号发送标记；1 不等于当前设备发出，含本人转发与
 *                          部分通话记录，0 含收到及少量他端补拉行)
 *   40050  sendTime        (INTEGER, unix seconds)
 *   40058  dayTimestamp    (INTEGER — midnight timestamp of the day)
 *   40800  msgBody         (BLOB — protobuf repeated ElementWire)
 *   40062  setEmoji        (BLOB — protobuf repeated sticker reactions / 贴表情)
 *
 * Group code (40027) is the indexed partition key; all conversation queries
 * order by 40003 to hit the `(40027,40003)` composite index.
 */

import {
  BOT_MSG_EXT_WIRE_KEY_HEX,
  inferOfflineClientClusterFromBlob,
  messageBotType,
} from '@weq/codec';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { databaseRequestSignal } from '../query_schedule';
import type { DatabaseAlgorithms, NtHelperBinding, SqlRow, SqlValue } from '@weq/native';
import {
  createGroupInteractionAggregator,
  tallyPokeEvents,
  type NativePokeEvent,
  type RawInteractionRow,
  type RawSentSpeechRow,
} from './group_interactions_agg';
import {
  readPersonHistoryPage,
  readPersonHistoryRecent,
  type PersonHistoryRequest,
  type PersonHistoryRecentRequest,
} from './person_history';
import {
  readContactDeviceSamples,
  readRawClientClusterGroups,
  tallyClientClustersFromTable,
  type RawGroupClientClusterRow,
} from './device_tally';
import type {
  ClientClusterTally,
  DressTally,
  GroupInteractionTally,
  GroupMonthlyTally,
  GroupMsg,
  RawMediaScanPage,
  RawMediaScanRow,
  SentSpeechRow,
  SentWeekdayHourlyGrid,
  SeqWindow,
} from './types';
import {
  buildWeekdayHourlyGrid,
  decodeBody,
  decodeEmoji,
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
import type { StorageOptimizationListener } from '../storage_optimization';
import {
  queryMessageDays,
  queryMessageBoundary,
  queryMessageYears,
  type MessageBounds,
} from './calendar';
import {
  browseConditions,
  queryBrowsePage,
  browseRow,
  type BrowseFilter,
  type BrowseCursor,
  type BrowseDirection,
} from './browse';
import { type SalvageStreamOptions, windowPlanFrom } from '../salvage';
import { nativeHistoryRange, newestHistoryPage, type HistoryCursor } from './history';
import { groupDirectoryTimes, recentGroupDirectoryTimes } from './directory_times';
import { listDeletedRefs } from './deleted_refs';
import { readMessageSourceRows } from './export_source';
import { GroupTimeIndex } from './group_time_index';
import { GroupSenderNameIndex } from './group_sender_name_index';
import { profileSenderNamePeriods } from './profile_sender_name_periods';
import { GroupSenderPeriodIndex } from './group_sender_period_index';
import {
  groupSenderNames,
  senderNameAtTime,
  SENDER_NAME_COLUMNS,
  wantsRecordedGroupSenderNames,
} from './group_sender_history';

// 保持旧行映射的顺序。40002 是发送请求、回执和落库对账使用的客户端随机数。
// 历史称呼是可选列，读取时追加在固定列之后。
const SELECT_COLUMN_NAMES = [
  '40001',
  '40020',
  '40027',
  '40033',
  '40050',
  '40800',
  '40062',
  '40003',
  '40011',
  '40012',
  '40801',
  '40002',
] as const;
const SELECT_COLUMNS = SELECT_COLUMN_NAMES.map((column) => `"${column}"`).join(',');

/**
 * rowid 键的**跨窗口跳空探针**（契约见 `SalvageWindowPlan.seekSql`）：给下一条真的存在
 * 的 rowid（`> 当前键` 的最小值，没有就返回空/NULL）。
 *
 * 为什么必需：QQ 的 `rowid` 实测在 `7.6e18` 量级，一个 `4096` 宽的窗口里往往一个键都
 * 没有，而 seq-less 迁移块的上界只能用全表 `MAX(rowid)` —— 没有探针就变成
 * `3.4e13` 个空窗口（实测 15 秒仍未结束）。
 *
 * 过滤条件必须与扫描语句**一字不差**：探针给出的键要能被扫描语句看见，否则
 * native 会按契约违规报错（键不前进时它宁可报错，也不默默少读一截）。
 */
const GROUP_ROWID_SEEK_SQL = `SELECT MIN(rowid) FROM group_msg_table
    WHERE "40027" = ? AND rowid > ?
      AND ("40003" = 0 OR "40003" IS NULL)`;

/**
 * Conversation ordering. 40003 alone is NOT a total order: gray tips share the
 * seq of the message they hang off (12631 colliding groups here), and the
 * UNIQUE `(40027,40003,40002)` index then breaks the tie on 40002 — a random —
 * so a same-seq run came back shuffled. Sending time then msgId settle it, and
 * keeping 40003 first still hits the `(40027,40003)` index.
 */
const ORDER_NEWEST_FIRST = `ORDER BY "40003" DESC, "40050" DESC, "40001" DESC`;
const ORDER_OLDEST_FIRST = `ORDER BY "40003" ASC, "40050" ASC, "40001" ASC`;

/**
 * 「这一行的 40020 是不是一个真实发送者」。
 *
 * QQ 删除 / 撤回留下的占位行会把 40020 写成**群号本身**（40033 = 0、40800 为空；
 * 实测 2719 行、47 个群全中），群号又恰好是纯数字，跟 QQ 号长得一样，单看
 * `!= ''` 分不出来。真实 uid 一律是 `u_` 前缀、非数字，所以按「非空且不是数字」
 * 判定即可把占位行和「只有 QQ 号的老行」都排除在发送者统计之外。
 *
 * 需要 SQL 片段时用 {@link SENDER_UID_SQL}，JS 侧用 {@link isSenderUid}。
 */
const SENDER_UID_SQL = `("40020" != '' AND "40020" NOT GLOB '[0-9]*')`;

/** 排除 QQ 客户端缺陷写入的 `40027 = 0` / `40021 = '0'` 脏分区。 */
export const VALID_GROUP_PARTITION_SQL = `("40027" IS NOT NULL AND CAST("40027" AS TEXT) NOT IN ('', '0'))`;

/** 群聊 `total_seq` 同步水位占位空壳指纹（使用 SELECT_COLUMNS 既有列，NULL 安全且无需额外 pragma 探测）。 */
export const GROUP_SYNC_PLACEHOLDER_SQL = `(COALESCE("40011", 0) = 1 AND COALESCE("40012", 0) = 1 AND "40800" IS NULL)`;
export const NOT_GROUP_SYNC_PLACEHOLDER_SQL = `("40800" IS NOT NULL OR COALESCE("40011", 0) != 1 OR COALESCE("40012", 0) != 1)`;

/** 检查 `group_msg_table` 是否包含占位指纹所需列（兼容仅建部分列的精简测试夹具）。 */
export async function hasGroupSyncPlaceholderColumns(qq: QqDb): Promise<boolean> {
  const columns = await qq.tableColumns('group_msg_table');
  return columns.has('40011') && columns.has('40012') && columns.has('40800');
}

/** 与 {@link SENDER_UID_SQL} 同口径的 JS 侧判定。 */
export function isSenderUid(uid: string | null | undefined): boolean {
  return typeof uid === 'string' && uid !== '' && !/^\d/.test(uid);
}

export interface GroupMsgDbOptions {
  /** 仅在读取完整的静态备份时复用群内时间摘要。 */
  staticTimeIndex?: () => boolean;
  senderNameIndexPath?: string | (() => string);
  /** 旧版群称呼索引无损迁移时的生命周期回调。 */
  onStorageOptimization?: StorageOptimizationListener;
  /** Absolute path to nt_msg.db. */
  dbPath: string;
  /** SQLCipher key. (omit for plain decrypted). */
  key?: string;
  /** Database algorithms (omit for plain decrypted). */
  algo?: DatabaseAlgorithms;
}

export class GroupMsgDb {
  personHistoryRecent(request: PersonHistoryRecentRequest) {
    return readPersonHistoryRecent(this.qq, request);
  }

  personHistoryPage(request: PersonHistoryRequest) {
    return readPersonHistoryPage(this.qq, request);
  }

  contactDeviceSamples(partition: string, uid: string) {
    return readContactDeviceSamples(this.qq, 'group', partition, uid);
  }

  private readonly qq: QqDb;
  private readonly timeIndex: GroupTimeIndex;
  private readonly senderNameIndexPath?: () => string;
  private storageOptimizationListener?: StorageOptimizationListener;
  private senderNameIndex?: GroupSenderNameIndex;
  private senderPeriodIndex?: GroupSenderPeriodIndex;

  constructor(nt: NtHelperBinding, opts: GroupMsgDbOptions) {
    this.qq = new QqDb(nt, { dbPath: opts.dbPath, key: opts.key, algo: opts.algo });
    this.timeIndex = new GroupTimeIndex(this.qq, opts.staticTimeIndex);
    const path = opts.senderNameIndexPath;
    this.senderNameIndexPath = typeof path === 'function' ? path : path ? () => path : undefined;
    this.storageOptimizationListener = opts.onStorageOptimization;
  }

  setStorageOptimizationListener(listener?: StorageOptimizationListener): void {
    this.storageOptimizationListener = listener;
  }
  async senderNames(filter: Parameters<typeof groupSenderNames>[1]) {
    const index = this.getSenderNameIndex(filter.groupCode);
    return index ? index.search(filter) : groupSenderNames(this.qq, filter);
  }

  async senderNamePeriods(filter: Parameters<typeof profileSenderNamePeriods>[1]) {
    if (!this.senderNameIndexPath)
      return {
        rows: filter.statusOnly ? [] : await profileSenderNamePeriods(this.qq, filter),
        indexPending: false,
        revision: 'direct',
      };
    this.senderPeriodIndex ??= new GroupSenderPeriodIndex(
      this.qq,
      this.senderNameIndexPath(),
      this.storageOptimizationListener,
    );
    return this.senderPeriodIndex.read(filter);
  }

  observeSenderNameMessages(
    messages: readonly Pick<GroupMsg, 'msgId' | 'senderUid' | 'targetGroupCode'>[],
  ) {
    this.senderPeriodIndex?.observe(messages);
  }

  refreshSenderNameMessage(group: string, id: bigint) {
    this.senderPeriodIndex?.messageChanged(group, String(id));
  }

  private getSenderNameIndex(groupCode?: string) {
    if (groupCode || !this.senderNameIndexPath) return undefined;
    this.senderNameIndex ??= new GroupSenderNameIndex(
      this.qq,
      this.senderNameIndexPath(),
      this.storageOptimizationListener,
    );
    return this.senderNameIndex;
  }

  async recordedSenderNames(conversation: string, ids: readonly string[]) {
    if (!ids.length) return [];
    const columns = await this.qq.tableColumns('group_msg_table');
    if (!SENDER_NAME_COLUMNS.some((column) => columns.has(column))) return [];
    const names = SENDER_NAME_COLUMNS.map((column) =>
      columns.has(column) ? `"${column}"` : 'NULL',
    );
    const rows = await this.qq.query(
      `SELECT "40001",${names.join(',')} FROM group_msg_table
       WHERE "40027"=? AND "40001" IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
      [conversation, JSON.stringify(ids)],
    );
    return rows.flatMap(([id, display, nickname]) => {
      const sender = senderNameAtTime(display, nickname);
      return sender ? [{ msgId: String(id), sender }] : [];
    });
  }

  get senderNamesPending() {
    return this.senderNameIndex?.pending ?? false;
  }

  private hasSendTypeColumnCache: Promise<boolean> | null = null;

  /** 检测表是否含 `40013`（sendType）列；兼容精简夹具或旧库。 */
  private hasSendTypeColumn(): Promise<boolean> {
    if (!this.hasSendTypeColumnCache) {
      this.hasSendTypeColumnCache = this.qq
        .tableColumns('group_msg_table')
        .then((cols) => cols.has('40013'))
        .catch(() => false);
    }
    return this.hasSendTypeColumnCache;
  }

  private async syncPlaceholderExcludeSql(): Promise<string> {
    return (await hasGroupSyncPlaceholderColumns(this.qq)) ? NOT_GROUP_SYNC_PLACEHOLDER_SQL : '';
  }

  private async messageFields(includeSendType = false): Promise<string> {
    const columns = await this.qq.tableColumns('group_msg_table');
    const fields = [
      SELECT_COLUMNS,
      ...SENDER_NAME_COLUMNS.map((column) => (columns.has(column) ? `"${column}"` : 'NULL')),
    ];
    if (includeSendType) fields.push(columns.has('40013') ? '"40013"' : 'NULL');
    return fields.join(',');
  }

  /** 为主聊天流查询附加 `40013`（固定落在第 14 索引位，兼容缺列夹具）。 */
  private async renderColumns(withSenderNames = false): Promise<string> {
    if (withSenderNames) return this.messageFields(true);
    return (await this.hasSendTypeColumn())
      ? `${SELECT_COLUMNS},NULL,NULL,"40013"`
      : `${SELECT_COLUMNS},NULL,NULL,NULL`;
  }
  get sourcePath(): string {
    return this.qq.dbPath;
  }
  directoryTimes(groupCode: string, selfUid: string, selfUin: string) {
    return groupDirectoryTimes(this.qq, groupCode, selfUid, selfUin);
  }
  recentDirectoryTimes(groupCodes: readonly string[], selfUid: string, selfUin: string) {
    return recentGroupDirectoryTimes(this.qq, groupCodes, selfUid, selfUin);
  }
  async exportSourceRows(conversation: string, ids: readonly string[], full = true) {
    const includeNames = wantsRecordedGroupSenderNames();
    const columns =
      !full && includeNames ? await this.qq.tableColumns('group_msg_table') : undefined;
    const fieldNames = includeNames
      ? [...SELECT_COLUMN_NAMES, ...SENDER_NAME_COLUMNS]
      : SELECT_COLUMN_NAMES;
    const rows = await readMessageSourceRows(
      this.qq,
      'group_msg_table',
      '40027',
      conversation,
      ids,
      full
        ? undefined
        : columns
          ? [...SELECT_COLUMN_NAMES, ...SENDER_NAME_COLUMNS.filter((column) => columns.has(column))]
          : SELECT_COLUMN_NAMES,
    );
    return rows.map((source) => ({
      ...source,
      message: rowToGroupMsg(fieldNames.map((column) => source.columns[column] ?? null)),
    }));
  }

  async calendar(targetGroupCode: string, bounds?: Required<MessageBounds>) {
    const exclude = await this.syncPlaceholderExcludeSql();
    return this.timeIndex.read(targetGroupCode, bounds ?? {}, ({ from, clause, value }) =>
      queryMessageDays(this.qq, from, clause, value, bounds, exclude || undefined),
    );
  }

  async browse(
    conv: string,
    filter: BrowseFilter & { botEvidence?: boolean },
    cursor?: BrowseCursor,
    limit = 500,
    direction: BrowseDirection = 'older',
  ) {
    const rows = await this.browseRows(conv, filter, cursor, limit, direction);
    return rows.map((row) => ({ rowId: row.rowId, message: row.decode() }));
  }

  async hasBotMessageEvidence() {
    return (await this.qq.tableColumns('group_msg_table')).has('40801');
  }

  /** 只在当前群查可能与漫游副本重合的行，不读取或解码正文。 */
  async listBotAnalysisMatches(conv: string, seqs: bigint[], ids: bigint[]) {
    if (!seqs.length && !ids.length) return [];
    const mark = (await this.hasBotMessageEvidence())
      ? `CASE WHEN instr("40801",x'${BOT_MSG_EXT_WIRE_KEY_HEX}') > 0 THEN "40801" END`
      : 'NULL';
    // 合并为 OR 时 SQLite 会对每批漫游消息重扫全群。ID 分支按主键查找后复核群号，
    // 序号分支走 (40027,40003) 索引；按非空分支组装 UNION，同一行命中两次也只需解码一次。
    const fields = `"40001","40003","40002","40020","40033","40050",${mark}`;
    const branches: string[] = [];
    const params: SqlValue[] = [];
    if (ids.length) {
      branches.push(
        `SELECT ${fields} FROM group_msg_table
           WHERE "40001" IN (${ids.map(() => '?').join(',')}) AND "40027"=?`,
      );
      params.push(...ids, conv);
    }
    if (seqs.length) {
      branches.push(
        `SELECT ${fields} FROM group_msg_table
           WHERE "40027"=? AND "40003" IN (${seqs.map(() => '?').join(',')})
             AND ${NOT_GROUP_SYNC_PLACEHOLDER_SQL}`,
      );
      params.push(conv, ...seqs);
    }
    const rows = await this.qq.query(branches.join('\nUNION\n'), params);
    return rows.map((row) => ({
      msgId: toBigint(row[0]),
      msgSeq: toBigint(row[1]),
      msgRandom: toBigint(row[2]),
      senderUid: toStr(row[3]),
      senderUin: toBigint(row[4]),
      sendTime: toBigint(row[5]),
      messageBotType: messageBotType(row[6]),
    }));
  }

  async browseRows(
    conv: string,
    filter: BrowseFilter & { botEvidence?: boolean },
    cursor?: BrowseCursor,
    limit = 500,
    direction: BrowseDirection = 'older',
  ) {
    const missingMarker = filter.botEvidence && !(await this.hasBotMessageEvidence());
    const columns: readonly (string | null)[] = missingMarker
      ? SELECT_COLUMN_NAMES.map((id) => (id === '40801' ? null : id))
      : SELECT_COLUMN_NAMES;
    const rows = await this.timeIndex.read(
      conv,
      filter,
      (partition) =>
        queryBrowsePage(
          this.qq,
          'group_msg_table',
          columns,
          partition,
          filter,
          cursor,
          limit,
          direction,
        ),
      { cursor, limit, direction },
    );
    const timeIndex = SELECT_COLUMN_NAMES.indexOf('40050');
    const bodyIndex = SELECT_COLUMN_NAMES.indexOf('40800');
    const botExtIndex = SELECT_COLUMN_NAMES.indexOf('40801');
    const decode = filter.botEvidence
      ? (fields: SqlRow) => ({
          ...rowToGroupMsg(fields),
          ...(missingMarker ? {} : { messageBotType: messageBotType(fields[botExtIndex]) }),
        })
      : rowToGroupMsg;
    return rows.map((row) => browseRow(row, timeIndex, bodyIndex, decode));
  }

  async boundary(targetGroupCode: string, newest: boolean, bounds?: MessageBounds) {
    const exclude = await this.syncPlaceholderExcludeSql();
    return this.timeIndex.read(targetGroupCode, bounds ?? {}, ({ from, clause, value }) =>
      queryMessageBoundary(this.qq, from, clause, value, newest, bounds, exclude || undefined),
    );
  }

  /** Newest N messages in one group, newest-first (DESC by seq). */
  async listLatest(
    targetGroupCode: string,
    limit = 50,
    includeSyncPlaceholders = false,
  ): Promise<GroupMsg[]> {
    const exclude = includeSyncPlaceholders ? '' : NOT_GROUP_SYNC_PLACEHOLDER_SQL;
    const rows = await this.qq.query(
      `SELECT ${await this.renderColumns()} FROM group_msg_table
        WHERE "40027" = ?${exclude ? ` AND ${exclude}` : ''}
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [targetGroupCode, BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  async listNewestHistory(
    targetGroupCode: string,
    limit: number,
    before?: HistoryCursor,
    includeSyncPlaceholders = false,
  ) {
    const rows = await newestHistoryPage(
      this.qq,
      'group_msg_table',
      await this.renderColumns(),
      { clause: '"40027"=?', value: targetGroupCode },
      limit,
      before,
      includeSyncPlaceholders ? undefined : NOT_GROUP_SYNC_PLACEHOLDER_SQL,
    );
    return rows.map(rowToGroupMsg);
  }

  /** 三字段键集游标，允许一页停在同序号灰条之间。 */
  async listHistory(
    targetGroupCode: string,
    options: {
      cursor?: HistoryCursor;
      min: bigint;
      max: bigint;
      descending: boolean;
      limit: number;
      includeSyncPlaceholders?: boolean;
    },
  ): Promise<GroupMsg[]> {
    const { cursor, min, max } = nativeHistoryRange(options);
    const direction = options.descending ? 'DESC' : 'ASC';
    const exclude = options.includeSyncPlaceholders ? '' : NOT_GROUP_SYNC_PLACEHOLDER_SQL;
    const rows = await this.qq.query(
      `SELECT ${await this.renderColumns()} FROM group_msg_table WHERE "40027" = ? AND "40003" BETWEEN ? AND ?
       ${exclude ? `AND ${exclude}` : ''}
       ${cursor ? `AND ("40003","40050","40001") ${options.descending ? '<' : '>'} (?,?,?)` : ''}
       ORDER BY "40003" ${direction}, "40050" ${direction}, "40001" ${direction} LIMIT ?`,
      [
        targetGroupCode,
        min,
        max,
        ...(cursor ? [cursor.msgSeq, cursor.sendTime, cursor.msgId] : []),
        BigInt(options.limit),
      ],
    );
    return rows.map(rowToGroupMsg);
  }

  /** The page of messages just older than `beforeSeq` (exclusive), newest-first. */
  async listBefore(
    targetGroupCode: string,
    beforeSeq: bigint,
    limit = 50,
    includeSyncPlaceholders = false,
  ): Promise<GroupMsg[]> {
    const exclude = includeSyncPlaceholders ? '' : NOT_GROUP_SYNC_PLACEHOLDER_SQL;
    const rows = await this.qq.query(
      `SELECT ${await this.renderColumns(wantsRecordedGroupSenderNames())} FROM group_msg_table
        WHERE "40027" = ? AND "40003" < ?${exclude ? ` AND ${exclude}` : ''}
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [targetGroupCode, beforeSeq, BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  /** The page of messages just newer than `afterSeq` (exclusive), oldest-first. */
  async listAfter(
    targetGroupCode: string,
    afterSeq: bigint,
    limit = 50,
    includeSyncPlaceholders = false,
  ): Promise<GroupMsg[]> {
    const exclude = includeSyncPlaceholders ? '' : NOT_GROUP_SYNC_PLACEHOLDER_SQL;
    const rows = await this.qq.query(
      `SELECT ${await this.renderColumns(wantsRecordedGroupSenderNames())} FROM group_msg_table
        WHERE "40027" = ? AND "40003" > ?${exclude ? ` AND ${exclude}` : ''}
        ${ORDER_OLDEST_FIRST}
        LIMIT ?`,
      [targetGroupCode, afterSeq, BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  /**
   * Batch-read messages oldest-first, starting from `afterSeq` (0n to begin).
   * Optionally filters by sendTime range (unix seconds). Use for analytics /
   * full-group scans that need to process every message in order.
   */
  async listBatch(
    targetGroupCode: string,
    afterSeq: bigint,
    limit = 500,
    startTime?: number,
    endTime?: number,
  ): Promise<GroupMsg[]> {
    const conditions: string[] = [`"40027" = ?`, `"40003" > ?`, NOT_GROUP_SYNC_PLACEHOLDER_SQL];
    const params: SqlValue[] = [targetGroupCode, afterSeq];
    if (startTime != null && startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(startTime));
    }
    if (endTime != null && endTime > 0) {
      conditions.push(`"40050" <= ?`);
      params.push(BigInt(endTime));
    }
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE ${conditions.join(' AND ')}
        ${ORDER_OLDEST_FIRST}
        LIMIT ?`,
      [...params, BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  /**
   * The page of **seq-less** messages (40003 = 0 / NULL) just newer than
   * `afterRowId` (exclusive), ordered by rowid ASC. Export-only: migration-
   * imported history lands with no per-group seq, so the normal `40003 > ?`
   * cursor never sees it. Those rows keep a real sendTime, so the export merges
   * this rowid-ordered stream (insertion order ≈ send-time order for an imported
   * block) against the seq stream by sendTime — see `message_source`. Restricting
   * to seq-less rows keeps the two streams disjoint (no dupes).
   */
  async listSeqlessAfterRowId(
    targetGroupCode: string,
    afterRowId: bigint,
    limit = 50,
  ): Promise<Array<GroupMsg & { rowId: bigint }>> {
    const rows = await this.qq.query(
      `SELECT rowid, ${wantsRecordedGroupSenderNames() ? await this.messageFields() : SELECT_COLUMNS} FROM group_msg_table
        WHERE "40027" = ? AND rowid > ? AND ("40003" = 0 OR "40003" IS NULL)
        ORDER BY rowid ASC
        LIMIT ?`,
      [targetGroupCode, afterRowId, BigInt(limit)],
    );
    return rows.map(rowToGroupMsgWithRowId);
  }

  /**
   * Messages with seq >= `sinceSeq`, newest-first, capped at `limit`. The
   * "re-read the currently-loaded window" query — picks up new tail messages
   * plus in-place edits (recall / sticker reactions) within the window.
   */
  async listFrom(
    targetGroupCode: string,
    sinceSeq: bigint,
    limit = 500,
    includeSyncPlaceholders = false,
  ): Promise<GroupMsg[]> {
    const exclude = includeSyncPlaceholders ? '' : NOT_GROUP_SYNC_PLACEHOLDER_SQL;
    const rows = await this.qq.query(
      `SELECT ${await this.renderColumns()} FROM group_msg_table
        WHERE "40027" = ? AND "40003" >= ?${exclude ? ` AND ${exclude}` : ''}
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [targetGroupCode, sinceSeq, BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  /** Most recent N messages across all groups, newest first. Useful for "test dump". */
  async listRecent(limit = 50, offset = 0): Promise<GroupMsg[]> {
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE ${VALID_GROUP_PARTITION_SQL} AND ${NOT_GROUP_SYNC_PLACEHOLDER_SQL}
        ORDER BY "40001" DESC
        LIMIT ? OFFSET ?`,
      [BigInt(limit), BigInt(offset)],
    );
    return rows.map(rowToGroupMsg);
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
    targetGroupCode: string,
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<SeqWindow> {
    const { startTime, endTime } = opts;
    const exclude = await this.syncPlaceholderExcludeSql();
    const extra = exclude ? ` AND ${exclude}` : '';
    if (startTime == null && endTime == null) {
      const rows = await this.qq.query(
        `SELECT DISTINCT "40003" FROM group_msg_table
          WHERE "40027" = ? AND "40003" > 0${extra}
          ORDER BY "40003" DESC`,
        [targetGroupCode],
      );
      return { seqs: rows.map((row) => toBigint(row[0])), below: null, above: null };
    }
    const rows = await this.qq.query(
      `SELECT "40003", "40050" FROM group_msg_table
        WHERE "40027" = ? AND "40003" > 0${extra}
        ORDER BY "40003" DESC`,
      [targetGroupCode],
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
   * 该会话的最大 seq（没有带 seq 的消息时为 0）。
   *
   * 分块容错续读用它当扫描上界 —— `MAX("40003")` 走 `(40027,40003)` 索引的最右一条，
   * 是便宜的；但它同样是**读数据库**，所以不能拿一个巨大的常数去兜底（那会让扫描器
   * 在空区间上白跑几十亿次）。
   */
  async maxSeq(targetGroupCode: string): Promise<bigint> {
    const rows = await this.qq.query(`SELECT MAX("40003") FROM group_msg_table WHERE "40027" = ?`, [
      targetGroupCode,
    ]);
    return toBigint(rows[0]?.[0]);
  }

  /** 逐群跳到复合索引的下一分区，再取该分区的最大正序号。 */
  async directoryMaxSeqs(): Promise<Record<string, string>> {
    const rows = await this.qq.query(
      `WITH RECURSIVE groups(code) AS (
         SELECT MIN("40027") FROM group_msg_table
         UNION ALL
         SELECT (SELECT MIN("40027") FROM group_msg_table WHERE "40027" > groups.code)
         FROM groups WHERE code IS NOT NULL
       )
       SELECT CAST(code AS TEXT), CAST((
         SELECT MAX("40003") FROM group_msg_table WHERE "40027" = groups.code AND "40003" > 0
       ) AS TEXT)
       FROM groups WHERE code IS NOT NULL`,
    );
    const result: Record<string, string> = {};
    for (const [code, seq] of rows) {
      if (typeof code !== 'string' || !/^[1-9]\d*$/.test(code)) continue;
      if (typeof seq === 'string' && /^[1-9]\d*$/.test(seq)) result[code] = seq;
    }
    return result;
  }

  /**
   * 损坏时的容错续读（导出用）：从 `afterSeq` 起按 seq 窗口把消息**流式**读完。
   *
   * 与 {@link listAfter} 的差别：后者是一条语句读一页，页内碰到损坏就整页失败；本方法
   * 沿 seq 轴逐块推进，块内坏了先换访问路径（L1），再二分到最小区间（L2）—— 真的读不出来
   * 就**跳过并如实汇报**。代价是会丢数据，所以有两道闸门：只在用户授权级别 ≥ 2 时可用，
   * 且跨窗口的降级预算用尽就按严格语义报错（绝不"越救越多"）。
   *
   * 它是为"严格读已经失败之后接着往下读"设计的：`afterSeq` 传当前游标，结果按 seq 升序，
   * 因此不会与已经导出的那部分重叠。
   */
  async *streamSalvageAfter(
    targetGroupCode: string,
    afterSeq: bigint,
    opts: SalvageStreamOptions,
  ): AsyncGenerator<GroupMsg[]> {
    const hi = opts.hi ?? (await this.maxSeq(targetGroupCode));
    if (hi <= afterSeq) return;
    const sql = `SELECT "40003", ${wantsRecordedGroupSenderNames() ? await this.messageFields() : SELECT_COLUMNS} FROM group_msg_table
        WHERE "40027" = ? AND "40003" > ? AND "40003" <= ? AND ${NOT_GROUP_SYNC_PLACEHOLDER_SQL}
        ORDER BY "40003" ASC`;
    for await (const rows of this.qq.scanWindows(
      sql,
      [targetGroupCode],
      windowPlanFrom(afterSeq, hi, opts),
      opts.salvage,
      opts,
    )) {
      // 第一列是扫描用的键（seq），消息本体复用同一套列映射（与 `SELECT_COLUMNS` 对齐）。
      yield rows.map((row) => rowToGroupMsg(row.slice(1)));
    }
  }

  /**
   * 同 {@link streamSalvageAfter}，但针对**无 seq** 的迁移导入块（rowid 当键）。
   *
   * 上界用全表 `MAX(rowid)`：会话内的 seq-less 行没有可用的索引上界。而 rowid 空间
   * 极其稀疏（`7.6e18` 量级），所以**必须配 {@link GROUP_ROWID_SEEK_SQL} 探针**：
   * 空窗口一次探针就跳到下一个真的存在的 rowid，否则窗口循环等于永远跑不完。
   */
  async *streamSalvageSeqlessAfterRowId(
    targetGroupCode: string,
    afterRowId: bigint,
    opts: SalvageStreamOptions,
  ): AsyncGenerator<Array<GroupMsg & { rowId: bigint }>> {
    const hi = opts.hi ?? (await this.latestRowId());
    if (hi <= afterRowId) return;
    const sql = `SELECT rowid, ${wantsRecordedGroupSenderNames() ? await this.messageFields() : SELECT_COLUMNS} FROM group_msg_table
        WHERE "40027" = ? AND rowid > ? AND rowid <= ?
          AND ("40003" = 0 OR "40003" IS NULL)
        ORDER BY rowid ASC`;
    for await (const rows of this.qq.scanWindows(
      sql,
      [targetGroupCode],
      windowPlanFrom(afterRowId, hi, { ...opts, seekSql: opts.seekSql ?? GROUP_ROWID_SEEK_SQL }),
      opts.salvage,
      opts,
    )) {
      yield rows.map(rowToGroupMsgWithRowId);
    }
  }

  /** Largest SQLite rowid currently in the table, or 0n if empty. */
  async latestRowId(): Promise<bigint> {
    const rows = await this.qq.query(`SELECT MAX(rowid) FROM group_msg_table`);
    return toBigint(rows[0]?.[0]);
  }

  /**
   * Rows inserted after `sinceRowId` (rowid strictly greater), oldest-first.
   * rowid is monotonic on insert, so this reliably finds newly-arrived group
   * messages even when their msgId sorts below an older gray-tip's msgId —
   * the basis of the new-message notification signal.
   */
  async listSinceRowId(sinceRowId: bigint, limit = 500): Promise<GroupMsg[]> {
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE rowid > ? AND ${VALID_GROUP_PARTITION_SQL} AND ${NOT_GROUP_SYNC_PLACEHOLDER_SQL}
        ORDER BY rowid ASC
        LIMIT ?`,
      [sinceRowId, BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  /** Get raw msgBody (column 40800) by msgId. */
  async getMsgBody(msgId: bigint): Promise<Uint8Array | null> {
    const rows = await this.qq.query(
      `SELECT "40800" FROM group_msg_table WHERE "40001" = ? LIMIT 1`,
      [msgId],
    );
    return (rows[0]?.[0] as Uint8Array) ?? null;
  }

  /** Get raw decoration blob (column 40801) by msgId. */
  async getMsgDressBlob(msgId: bigint): Promise<Uint8Array | null> {
    const rows = await this.qq.query(
      `SELECT "40801" FROM group_msg_table WHERE "40001" = ? LIMIT 1`,
      [msgId],
    );
    return (rows[0]?.[0] as Uint8Array) ?? null;
  }

  /**
   * Update the msgBody (column 40800) for a specific message.
   *
   * Also bumps 40002 (msgRandom) in the same UPDATE — the anti-recall trigger's
   * "it's me, allow it" signal. See {@link C2cMsgDb.updateMsgBody} for the full
   * rationale (QQ recall keeps 40002; our edits change it, so the trigger only
   * catches recall).
   */
  async updateMsgBody(
    msgId: bigint,
    blob: Uint8Array,
    before?: { body: Uint8Array; rowId: bigint },
  ): Promise<number> {
    const newRandom = BigInt(Math.floor(Math.random() * 0x7fffffff));
    const condition = before ? ' AND rowid = ? AND "40800" = ?' : '';
    return this.qq.write(
      `UPDATE group_msg_table SET "40800" = ?, "40002" = ? WHERE "40001" = ?${condition}`,
      before ? [blob, newRandom, msgId, before.rowId, before.body] : [blob, newRandom, msgId],
    );
  }

  /** 转写只更新正文，并检测期间发生的并发修改。 */
  async replaceMsgBody(msgId: bigint, before: Uint8Array, after: Uint8Array): Promise<number> {
    return this.qq.write(
      'UPDATE group_msg_table SET "40800" = ? WHERE "40001" = ? AND "40800" = ?',
      [after, msgId, before],
    );
  }

  /**
   * Read a message's type columns (40011 msgType / 40012 subType) by msgId, or
   * null if this table doesn't hold it. These are what QQ itself rewrites to
   * `(1,1)` when a message is recalled/deleted; WeQ's delete mirrors that (see
   * {@link writeMsgType}) and remembers the originals to restore them.
   */
  async readMsgType(msgId: bigint): Promise<{ msgType: bigint; subType: bigint } | null> {
    const rows = await this.qq.query(
      `SELECT "40011","40012" FROM group_msg_table WHERE "40001" = ? LIMIT 1`,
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
    return this.qq.write(`UPDATE group_msg_table SET "40011" = ?, "40012" = ? WHERE "40001" = ?`, [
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
  async listByMsgIds(msgIds: bigint[]): Promise<GroupMsg[]> {
    if (msgIds.length === 0) return [];
    const placeholders = msgIds.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE "40001" IN (${placeholders})
        ${ORDER_NEWEST_FIRST}`,
      msgIds,
    );
    return rows.map(rowToGroupMsg);
  }

  messageSendStatuses(ids: readonly bigint[]) {
    return readMessageSendStatuses(this.qq, 'group_msg_table', ids);
  }

  readReplySourcePointer(targetGroupCode: string, replyMsgId: bigint) {
    return readReplySourcePointer(
      this.qq,
      'group_msg_table',
      '"40027" = ?',
      targetGroupCode,
      replyMsgId,
    );
  }

  /**
   * Fetch full rows by msgSeq (40003) within ONE group (40027 = group code),
   * so the query hits the (40027,40003) composite index. Used to resolve FTS
   * search hits back to their original 40800 bodies: the FTS rows carry the
   * same 40027 partition + 40003 seq, so the join never leaves the partition.
   * Empty input short-circuits to [].
   */
  async listBySeqsInPartition(targetGroupCode: string, seqs: bigint[]): Promise<GroupMsg[]> {
    if (seqs.length === 0) return [];
    const placeholders = seqs.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT ${await this.renderColumns()} FROM group_msg_table
        WHERE "40027" = ? AND "40003" IN (${placeholders}) AND ${NOT_GROUP_SYNC_PLACEHOLDER_SQL}
        ${ORDER_NEWEST_FIRST}`,
      [targetGroupCode, ...seqs],
    );
    return rows.map(rowToGroupMsg);
  }

  /** Refresh exact reaction states without reading or decoding message bodies. */
  async listReactionStates(targetGroupCode: string, sequences: bigint[]) {
    if (!sequences.length) return [];
    const marks = sequences.map(() => '?').join(',');
    const rows = await this.qq.query(
      `SELECT "40001", "40003", "40062" FROM group_msg_table
         WHERE "40027" = ? AND "40003" IN (${marks})`,
      [targetGroupCode, ...sequences],
    );
    return rows.map(([msgId, msgSeq, reactions]) => ({
      msgId: toBigint(msgId).toString(),
      msgSeq: toBigint(msgSeq).toString(),
      setEmojiList: decodeEmoji(reactions),
    }));
  }

  /** 只在显式定位时扫描当前群的原始正文；返回含 token 的 ARK 候选，身份由上层校验。 */
  async findArkMessages(groupCode: string, token: string): Promise<GroupMsg[]> {
    if (token.length < 8 || token.length > 128) return [];
    const needle = Buffer.from(token, 'utf8');
    const matches: GroupMsg[] = [];
    const maxPages = 20;
    const collect = (rows: SqlRow[]) => {
      const candidates = rows.map(rowToGroupMsg);
      for (const candidate of candidates) {
        if (
          candidate.elements.some(
            (element) => element.kind === 'ark' && element.arkData.includes(token),
          )
        )
          matches.push(candidate);
      }
      return candidates;
    };
    // 常规序号行沿 (40027, 40003) 复合索引倒序扫描，避免 COALESCE 破坏索引排序。
    let before: { msgSeq: bigint; sendTime: bigint; msgId: bigint } | undefined;
    for (let page = 0; page < maxPages; page++) {
      const rows = await this.qq.query(
        `SELECT ${SELECT_COLUMNS} FROM group_msg_table
          WHERE "40027" = ? AND "40003" > 0 AND instr("40800", ?) > 0
          ${before ? 'AND ("40003", "40050", "40001") < (?, ?, ?)' : ''}
          ${ORDER_NEWEST_FIRST} LIMIT 50`,
        [groupCode, needle, ...(before ? [before.msgSeq, before.sendTime, before.msgId] : [])],
      );
      if (!rows.length) break;
      const candidates = collect(rows);
      if (rows.length < 50) break;
      const last = candidates.at(-1)!;
      const next = { msgSeq: last.msgSeq, sendTime: last.sendTime, msgId: last.msgId };
      if (
        before &&
        before.msgSeq === next.msgSeq &&
        before.sendTime === next.sendTime &&
        before.msgId === next.msgId
      )
        break;
      before = next;
    }
    // 补查无有效序号（0 或 NULL）的本地行，保留历史公告样本的命中能力。
    let unseqBefore: { sendTime: bigint; msgId: bigint } | undefined;
    for (let page = 0; page < maxPages; page++) {
      const rows = await this.qq.query(
        `SELECT ${SELECT_COLUMNS} FROM group_msg_table
          WHERE "40027" = ? AND ("40003" = 0 OR "40003" IS NULL) AND instr("40800", ?) > 0
          ${unseqBefore ? 'AND ("40050", "40001") < (?, ?)' : ''}
          ORDER BY "40050" DESC, "40001" DESC LIMIT 50`,
        [groupCode, needle, ...(unseqBefore ? [unseqBefore.sendTime, unseqBefore.msgId] : [])],
      );
      if (!rows.length) break;
      const candidates = collect(rows);
      if (rows.length < 50) break;
      const last = candidates.at(-1)!;
      const next = { sendTime: last.sendTime, msgId: last.msgId };
      if (unseqBefore && unseqBefore.sendTime === next.sendTime && unseqBefore.msgId === next.msgId)
        break;
      unseqBefore = next;
    }
    return matches;
  }

  /** 按文件 ID 查原消息；先筛原始正文，再校验元素，避免同名文件和文本误命中。 */
  async findFileMessages(
    targetGroupCode: string,
    fileId: string,
    before?: { msgSeq: bigint; sendTime: bigint; msgId: bigint },
    originalFileId?: string,
  ) {
    if (!fileId) return { messages: [], nextBefore: null };
    const fileIds =
      originalFileId && originalFileId !== fileId ? [fileId, originalFileId] : [fileId];
    const bodyMatches = fileIds.map(() => 'instr("40800", ?) > 0').join(' OR ');
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE "40027" = ? AND "40003" > 0
        AND (${bodyMatches})
        ${before ? 'AND ("40003", "40050", "40001") < (?, ?, ?)' : ''}
        ${ORDER_NEWEST_FIRST} LIMIT 51`,
      [
        targetGroupCode,
        ...fileIds.map((id) => Buffer.from(id, 'utf8')),
        ...(before ? [before.msgSeq, before.sendTime, before.msgId] : []),
      ],
    );
    const candidates = rows.slice(0, 50).map(rowToGroupMsg);
    const last = candidates.at(-1);
    return {
      messages: candidates.filter((row) =>
        row.elements.some(
          (element) => element.kind === 'file' && fileIds.includes(element.fileToken),
        ),
      ),
      nextBefore:
        rows.length > 50 && last
          ? { msgSeq: last.msgSeq, sendTime: last.sendTime, msgId: last.msgId }
          : null,
    };
  }

  /**
   * All rows in one group carrying the `(1,1)` deleted signature (40011=1 &
   * 40012=1), newest-first. Covers BOTH WeQ's own deletes and QQ's native
   * recalls — the caller splits them by consulting the DeletedMsgStore. This is
   * what lets the "deleted messages" panel surface QQ recalls the store never
   * recorded. `limit` bounds a pathologically recall-heavy group.
   */
  async listDeletedByConv(targetGroupCode: string, limit = 200): Promise<GroupMsg[]> {
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE "40027" = ? AND "40011" = 1 AND "40012" = 1 AND "40800" IS NOT NULL
        ${ORDER_NEWEST_FIRST}
        LIMIT ?`,
      [targetGroupCode, BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  async listDeletedRefs(groupCode: string, limit: number, before?: { time: number; id?: string }) {
    const columns = await this.qq.tableColumns('group_msg_table');
    const extra = columns.has('40800') ? '"40800" IS NOT NULL' : undefined;
    return listDeletedRefs(
      this.qq,
      'group_msg_table',
      { clause: '"40027" = ?', value: groupCode },
      limit,
      before,
      extra,
    );
  }

  /**
   * Append a new group message by cloning the group's newest row as a template
   * (see {@link appendClonedRow}). Returns the new msgId/msgSeq, or null if the
   * group has no message to clone.
   */
  async appendMessage(
    targetGroupCode: string,
    fields: AppendMsgFields,
  ): Promise<AppendMsgResult | null> {
    return appendClonedRow(this.qq, 'group_msg_table', '"40027" = ?', targetGroupCode, fields);
  }

  /**
   * Oldest sendTime (column 40050, unix seconds) in the whole table, or null
   * when empty. Unindexed — a single-pass MIN scan; used once per report open
   * to derive the first available year, then cached by the caller.
   */
  async oldestSendTime(): Promise<bigint | null> {
    const exclude = await this.syncPlaceholderExcludeSql();
    const rows = await this.qq.query(
      `SELECT MIN("40050") FROM group_msg_table WHERE "40050" > 0 AND ${VALID_GROUP_PARTITION_SQL}${exclude ? ` AND ${exclude}` : ''}`,
    );
    const value = rows[0]?.[0];
    return value == null ? null : toBigint(value);
  }

  /**
   * 群消息表中最新一条消息的发送时间（unix 秒），O(log N) 索引或尾行读取，
   * 供年度报告冻结同一会话的快照上界以消除跨页 +1 漂移。
   */
  async latestSendTime(): Promise<bigint | null> {
    const timeIndex = await this.qq.findIndexPrefix('group_msg_table', ['40050']);
    const rows = timeIndex
      ? await this.qq.query(
          `SELECT MAX("40050") FROM group_msg_table INDEXED BY "${timeIndex.replaceAll('"', '""')}" WHERE "40050" > 0`,
        )
      : await this.qq.query(`SELECT "40050" FROM group_msg_table ORDER BY rowid DESC LIMIT 1`);
    const value = rows[0]?.[0];
    if (value == null) return null;
    const sec = toBigint(value);
    return sec > 0n ? sec : null;
  }

  /** 无需正文解码，保留不在当前群资料缓存中的历史群。 */
  async listGroupCodes(): Promise<string[]> {
    const rows = await this.qq.query(`SELECT DISTINCT "40027" FROM group_msg_table`);
    return rows
      .map((row) => String(row[0] ?? ''))
      .filter((code) => /^\d+$/.test(code) && BigInt(code) > 0n);
  }

  /**
   * 每个群最后一条消息的发送时间（unix 秒）。分析目录按「最近活跃」排序要用，
   * 名册顺序与聊天时间无关。只扫 40027 / 40050 两列。
   */
  async lastSendTimes(): Promise<Map<string, number>> {
    const exclude = await this.syncPlaceholderExcludeSql();
    const rows = await this.qq.query(
      `SELECT "40027", MAX("40050") FROM group_msg_table
       WHERE ${VALID_GROUP_PARTITION_SQL} AND "40050" > 0${exclude ? ` AND ${exclude}` : ''}
       GROUP BY "40027"`,
    );
    const times = new Map<string, number>();
    for (const row of rows) {
      const code = String(row[0] ?? '');
      const time = Number(row[1] ?? 0);
      if (code && time > 0) times.set(code, time);
    }
    return times;
  }

  /**
   * 包括退群与无名册发言人；UID 缺失时仍保留原始 QQ 号。
   *
   * 只认「像 uid」的 40020：QQ 删除/撤回留下的占位行把 40020 写成群号
   * （纯数字），不能当成发言人混进名单。
   */
  async listSenderIdentities(groupCode: string): Promise<Array<{ uid: string; uin: string }>> {
    const rows = await this.qq.query(
      `SELECT COALESCE("40020",''),COALESCE("40033",0) FROM group_msg_table
       WHERE "40027" = ? AND (${SENDER_UID_SQL} OR "40033" > 0)
       GROUP BY COALESCE("40020",''),COALESCE("40033",0)`,
      [groupCode],
    );
    return rows.map((row) => ({
      uid: String(row[0]),
      uin: BigInt(String(row[1])) > 0n ? String(row[1]) : '',
    }));
  }

  /**
   * 从数据本身推断账号自己的 uin + uid：群聊没有 c2c 的 40021 对端列，使用
   * QQ 的 `40040 = 1` 账号发送标记（会含少量 `40011=19` 通话和本人转发，但
   * 众数仍稳定落在本账号）。取最常见的 `(40033, 40020)` 组合 —— 完全离线。
   *
   * 40020 必须「像 uid」：删除/撤回留下的占位行会把群号写进这一列。
   * 没有发过言时返回 `{ uin: null, uid: null }`。
   */
  async inferSelfIdentity(): Promise<{ uin: bigint | null; uid: string | null }> {
    const rows = await this.qq.query(
      `SELECT "40033", "40020", COUNT(*) AS n FROM group_msg_table
       WHERE "40040" = 1 AND "40033" > 0 AND ${SENDER_UID_SQL}
       GROUP BY "40033", "40020" ORDER BY n DESC LIMIT 1`,
    );
    const uin = rows[0]?.[0];
    if (uin == null) return { uin: null, uid: null };
    return { uin: toBigint(uin), uid: toStr(rows[0]?.[1]) || null };
  }

  /**
   * 从真实发送时间取北京日历年份，不依赖可能缺失或滞后的 40058 日字段。
   * 复用已有时间索引按年跳转；无索引时短分页，不筛发送方向。
   */
  async yearsWithMessages(): Promise<number[]> {
    const columns = await this.qq.tableColumns('group_msg_table');
    const parts: string[] = [];
    if (columns.has('40027')) parts.push(VALID_GROUP_PARTITION_SQL);
    if (columns.has('40011') && columns.has('40012') && columns.has('40800')) {
      parts.push(NOT_GROUP_SYNC_PLACEHOLDER_SQL);
    }
    return queryMessageYears(this.qq, 'group_msg_table', parts.join(' AND ') || undefined);
  }

  /**
   * 一个时间窗内**自己发出的**群聊按「星期 × 北京小时」聚合，返回 7×24 矩阵。
   *
   * 自证 marker 用 senderUid 优先、selfUin 兜底；两者都没有时返回全零矩阵 ——
   * 分不清哪些群消息是自己的时候，全群算给自己会把别人的作息也算进来。
   * 小时/星期用显式八小时偏移与报告口径对齐，不读取主机时区。
   */
  async sentWeekdayHourlyTallies(
    opts: { startTime?: number; endTime?: number; selfUin?: bigint; senderUid?: string } = {},
  ): Promise<SentWeekdayHourlyGrid> {
    if (!opts.senderUid && !(opts.selfUin !== undefined && opts.selfUin > 0n)) {
      return buildWeekdayHourlyGrid([]);
    }
    // 复用 `weq_annual_sendtime_src_group("40050","40013")` 覆盖索引，零回表且口径与总览页一致。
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
       FROM group_msg_table
       WHERE ${conditions.join(' AND ')}
       GROUP BY dow, hour`,
      params,
    );
    return buildWeekdayHourlyGrid(rows);
  }

  /**
   * 自己发出的群聊消息，逐条解码正文 —— 年度报告「我的话」页的原始素材。
   *
   * 自证 marker 用 senderUid 优先、selfUin 兜底；两者都没有时返回空数组，
   * 不把别人的群发言算给自己。窗口时间用调用方给的 unix 秒半开区间；
   * 空 body 的行在 SQL 侧滤掉。
   *
   * 逐批输出正文，只保留当前批次。
   */
  async *rawSentSpeechBatches(
    opts: { startTime?: number; endTime?: number; selfUin?: bigint; senderUid?: string } = {},
  ): AsyncGenerator<RawSentSpeechRow[]> {
    const hasSendType = await this.hasSendTypeColumn();
    const mine = hasSendType
      ? { clause: `"40013" IN (1, 2, 4, 5)`, params: [] as SqlValue[] }
      : opts.senderUid
        ? { clause: `"40020" = ? AND "40020" != ''`, params: [opts.senderUid as SqlValue] }
        : opts.selfUin !== undefined && opts.selfUin > 0n
          ? { clause: `"40033" = ?`, params: [opts.selfUin as SqlValue] }
          : null;
    if (!mine) return;

    const conditions: string[] = [`"40050" > 0`, mine.clause, `length("40800") > 0`];
    const params: SqlValue[] = [...mine.params];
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
      'group_msg_table',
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
    opts: { startTime?: number; endTime?: number; selfUin?: bigint; senderUid?: string } = {},
  ): AsyncGenerator<SentSpeechRow[]> {
    const mine = opts.senderUid
      ? { clause: `"40020" = ? AND "40020" != ''`, value: opts.senderUid as SqlValue }
      : opts.selfUin !== undefined && opts.selfUin > 0n
        ? { clause: `"40033" = ?`, value: opts.selfUin as SqlValue }
        : null;
    if (!mine) return;

    const conditions: string[] = [`"40050" > 0`, mine.clause, `length("40800") > 0`];
    const params: SqlValue[] = [mine.value];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    yield* reportSpeechBatches(
      reportRowBatches(this.qq, 'group_msg_table', '"40050","40800"', conditions, params),
    );
  }

  /**
   * 按 `rowid` 升序分批只读扫描群聊消息的原始 `40800` BLOB（供表情包博物馆后台 Worker 流式解析）。
   * 严格使用 `"40050"` 作为发送时间，并自动排除脏分区与 `NOT_GROUP_SYNC_PLACEHOLDER_SQL` 同步占位空壳。
   */
  async readRawMediaScanPage(afterRowId?: bigint, limit = 256): Promise<RawMediaScanPage> {
    const pageLimit = Math.max(16, Math.min(1024, Math.floor(limit) || 256));
    const columns = await this.qq.tableColumns('group_msg_table').catch(() => new Set<string>());
    if (!columns.size || !columns.has('40800') || !columns.has('40050')) {
      return { rows: [], hasMore: false };
    }
    const colMsgId = columns.has('40001') ? '"40001"' : 'rowid';
    const colMsgSeq = columns.has('40003') ? '"40003"' : '0';
    const colSenderUid = columns.has('40020') ? '"40020"' : "''";
    const colGroupCode = columns.has('40027') ? '"40027"' : "''";
    const colSenderUin = columns.has('40033') ? '"40033"' : '0';
    const colMsgType = columns.has('40011') ? '"40011"' : '0';
    const colSubMsgType = columns.has('40012') ? '"40012"' : '0';

    const conditions: string[] = [
      `"40050" > 0`,
      `length("40800") > 0`,
      ...(columns.has('40027') ? [VALID_GROUP_PARTITION_SQL] : []),
    ];
    if (columns.has('40011') && columns.has('40012')) {
      conditions.push(NOT_GROUP_SYNC_PLACEHOLDER_SQL);
    }
    const params: SqlValue[] = [];
    if (afterRowId !== undefined) {
      conditions.push('rowid > ?');
      params.push(afterRowId);
    }
    params.push(BigInt(pageLimit));

    const sqlRows = await this.qq.query(
      `SELECT rowid, ${colMsgId}, ${colMsgSeq}, ${colSenderUid}, ${colGroupCode}, ${colSenderUin}, "40050", ${colMsgType}, ${colSubMsgType}, "40800"
       FROM group_msg_table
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
        convType: 'group',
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

  /**
   * 某一个群的全体成员原始 40800 正文批次，供 Worker 线程异步解码与分词。
   */
  async *rawSpeechBatchesInGroup(
    targetGroupCode: string,
    opts: { startTime?: number; endTime?: number } = {},
  ): AsyncGenerator<RawSentSpeechRow[]> {
    const conditions: string[] = [`"40027" = ?`, `"40050" > 0`, `length("40800") > 0`];
    const params: SqlValue[] = [targetGroupCode];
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
      'group_msg_table',
      '"40050","40800"',
      conditions,
      params,
      true,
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

  /**
   * 某一个群的**全体成员**在时间窗内发出的正文行 —— 年度报告「我的主场」页
   * 给冠军群数词云用。与 {@link sentSpeechBatches} 不同，这一页要的是「大家聊了
   * 什么」，所以不按 sender 过滤，只锁群号与时间窗；空 body 的行在 SQL 侧滤掉。
   *
   * 窗口与报告口径一致：unix 秒半开区间 [startTime, endTime)。正文按批次交给调用方聚合。
   */
  async *speechBatchesInGroup(
    targetGroupCode: string,
    opts: { startTime?: number; endTime?: number } = {},
  ): AsyncGenerator<SentSpeechRow[]> {
    const conditions: string[] = [`"40027" = ?`, `"40050" > 0`, `length("40800") > 0`];
    const params: SqlValue[] = [targetGroupCode];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    yield* reportSpeechBatches(
      reportRowBatches(this.qq, 'group_msg_table', '"40050","40800"', conditions, params, true),
    );
  }

  /**
   * 群聊互动的年度聚合，年度报告 @ / 戳 / 复读三页共用：我自己发起的戳一戳与
   * 别人戳我、我 @ 出去的与别人 @ 到我的（含各自的去重人数）、以及全群与「我参与
   * 过」的复读回合（连续相同正文 >3 条，且至少两个人）。一次性全量扫描时间窗内
   * 的消息正文 —— 这是年度报告里最重的统计之一，页面排得靠后，由调用方决定何时
   * 计算。
   *
   * 扫法：先按时间窗取一次 DISTINCT 群号，再**逐群**把该窗正文行取出解码并
   * 当场聚合。绝不把所有群的整年消息同时装进内存 —— 任一时刻只有当前群的一
   * 份行数组和一份聚合。聚合结果只留冠军，不把整年长尾送回去。
   *
   * 复读口径：以「消息可见文本」为签名（text + at 元素拼接），同一群内按
   * `40003 / 40050 / 40001` 时间序连续相同签名、长度 >3 且至少两个发言者才
   * 算一个回合。中途插一条不同正文会断掉当前回合，媒体 / 灰条等无正文行不
   * 参与比较（它们不打断）。
   */
  /**
   * 原生 Rust 零拷贝互动扫描；旧产物不支持、时间窗过大（超过单次原生安全阈值）或
   * 触发单句执行超时时返回 null，交由可分块/可取消的 Worker / JS 路径安全接管。
   */
  async tallyInteractionsNative(
    opts: { startTime?: number; endTime?: number; senderUid?: string; selfUin?: bigint } = {},
  ): Promise<GroupInteractionTally | null> {
    const signal = databaseRequestSignal();
    signal?.throwIfAborted();
    const estimatedRows = await this.estimateInteractionRowCount(opts);
    if (estimatedRows !== null && estimatedRows > NATIVE_INTERACTION_MAX_ROWS) {
      return null;
    }
    let raw: string | null;
    try {
      raw = await this.qq.annualReportTallyInteractions(
        JSON.stringify({
          startTime: opts.startTime ?? null,
          endTime: opts.endTime ?? null,
          senderUid: opts.senderUid ?? null,
          selfUin: opts.selfUin !== undefined && opts.selfUin > 0n ? String(opts.selfUin) : null,
        }),
      );
    } catch (error) {
      if (isQueryExecutionTimeout(error)) return null;
      throw error;
    }
    signal?.throwIfAborted();
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as {
      pokeEvents: NativePokeEvent[];
      at: GroupInteractionTally['at'];
      atMe: GroupInteractionTally['atMe'];
      echo: GroupInteractionTally['echo'];
    };
    const pokes = tallyPokeEvents(parsed.pokeEvents ?? [], opts);
    return {
      poke: pokes.poke,
      pokeMe: pokes.pokeMe,
      at: parsed.at,
      atMe: parsed.atMe,
      echo: parsed.echo,
    };
  }

  /**
   * 利用 `("40050", ...)` 覆盖索引快速估算互动扫描行数；无索引时返回 null。
   */
  private async estimateInteractionRowCount(opts: {
    startTime?: number;
    endTime?: number;
  }): Promise<number | null> {
    const timeIndex = await this.qq.findIndexPrefix('group_msg_table', ['40050']);
    if (!timeIndex) return null;
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    this.appendTimeWindow(conditions, params, opts);
    if (conditions.length === 0) conditions.push(`"40050" > 0`);
    const rows = await this.qq.query(
      `SELECT COUNT(*) FROM group_msg_table INDEXED BY "${timeIndex.replaceAll('"', '""')}" WHERE ${conditions.join(' AND ')}`,
      params,
    );
    return Number(rows[0]?.[0] ?? 0);
  }

  /**
   * 按群分块输出未解码的原始 40800 正文行，供 Worker 线程异步解码聚合。
   *
   * 规避单次 SQL 千万行超时与 OOM：
   * - 有 `(40027, 40003)` 索引时按 `("40003", rowid)` 键集分批读每群，并对跨多年大群
   *   做二分序号缩窗与无交集群快跳；
   * - 遇到 `database_query_execution_timeout` 自动减半单批行数重试；
   * - 批次之间实时检查 `AbortSignal`；
   * - 大群按上限冲刷时避开相邻同文本复读回合边界，保证内存有界且复读口径精确。
   */
  async *rawInteractionGroupBatches(
    opts: { startTime?: number; endTime?: number } = {},
  ): AsyncGenerator<{ groupCode: string; rows: RawInteractionRow[] }> {
    const signal = databaseRequestSignal();
    signal?.throwIfAborted();
    const codes = await this.interactionGroupCodes(opts);
    const hasSeqIndex = await this.qq.hasIndexPrefix('group_msg_table', ['40027', '40003']);
    const startTime = opts.startTime != null && opts.startTime > 0 ? opts.startTime : undefined;
    const endTime = opts.endTime != null && opts.endTime > 0 ? opts.endTime : undefined;

    for (const groupCode of codes) {
      signal?.throwIfAborted();
      let pending: RawInteractionRow[] = [];

      const pushAndMaybeFlush = function* (
        batch: RawInteractionRow[],
      ): Generator<{ groupCode: string; rows: RawInteractionRow[] }> {
        if (batch.length === 0) return;
        for (const row of batch) pending.push(row);
        while (pending.length >= INTERACTION_FLUSH_ROWS) {
          yield { groupCode, rows: pending.slice(0, INTERACTION_FLUSH_ROWS) };
          pending = pending.slice(INTERACTION_FLUSH_ROWS);
        }
      };

      if (hasSeqIndex) {
        const range = await this.narrowInteractionSeqRange(groupCode, startTime, endTime);
        if (range !== 'empty') {
          let cursorSeq: bigint | undefined;
          let cursorRowId: bigint | undefined;
          let limit = INTERACTION_SQL_BATCH_SIZE;
          let tieSeq: bigint | null = null;
          let tieBuffer: Array<{ sendTime: bigint; msgId: bigint; row: RawInteractionRow }> = [];

          const flushTieBuffer = (): RawInteractionRow[] => {
            if (tieBuffer.length === 0) return [];
            if (tieBuffer.length > 1) {
              tieBuffer.sort((a, b) =>
                a.sendTime < b.sendTime
                  ? -1
                  : a.sendTime > b.sendTime
                    ? 1
                    : a.msgId < b.msgId
                      ? -1
                      : a.msgId > b.msgId
                        ? 1
                        : 0,
              );
            }
            const out = tieBuffer.map((item) => item.row);
            tieBuffer = [];
            tieSeq = null;
            return out;
          };

          const bodyExpr = buildConditionalBodyExpr(startTime, endTime);
          const bodyParams = buildConditionalBodyParams(startTime, endTime);

          for (;;) {
            signal?.throwIfAborted();
            const where: string[] = [`"40027" = ?`, `"40003" > 0`];
            const params: SqlValue[] = [...bodyParams, groupCode];
            if (range) {
              where.push(`"40003" >= ?`, `"40003" <= ?`);
              params.push(range.loSeq, range.hiSeq);
            }
            if (cursorSeq !== undefined && cursorRowId !== undefined) {
              where.push(`("40003", rowid) > (?, ?)`);
              params.push(cursorSeq, cursorRowId);
            }
            params.push(BigInt(limit));

            let rows: SqlRow[];
            try {
              rows = await this.qq.query(
                `SELECT rowid,"40001","40003","40020","40033","40050",${bodyExpr}
                 FROM group_msg_table
                 WHERE ${where.join(' AND ')}
                 ORDER BY "40003" ASC, rowid ASC
                 LIMIT ?`,
                params,
              );
            } catch (error) {
              if (isQueryExecutionTimeout(error) && limit > INTERACTION_MIN_SQL_BATCH_SIZE) {
                limit = Math.max(INTERACTION_MIN_SQL_BATCH_SIZE, Math.floor(limit / 2));
                await yieldToEventLoop(undefined, { signal });
                continue;
              }
              throw error;
            }
            if (rows.length === 0) break;

            const ready: RawInteractionRow[] = [];
            for (const row of rows) {
              const seq = toBigint(row[2]);
              if (tieSeq !== null && seq !== tieSeq) {
                ready.push(...flushTieBuffer());
              }
              const body = row[6];
              if (body instanceof Uint8Array && body.byteLength > 0) {
                const sendTime = toBigint(row[5]);
                const msgId = toBigint(row[1]);
                if (
                  sendTime > 0n &&
                  (startTime === undefined || sendTime >= BigInt(startTime)) &&
                  (endTime === undefined || sendTime < BigInt(endTime))
                ) {
                  tieSeq = seq;
                  tieBuffer.push({
                    sendTime,
                    msgId,
                    row: {
                      senderUid: toStr(row[3]),
                      senderUin: toBigint(row[4]),
                      body,
                    },
                  });
                }
              }
            }
            yield* pushAndMaybeFlush(ready);

            const last = rows[rows.length - 1]!;
            cursorRowId = toBigint(last[0]);
            cursorSeq = toBigint(last[2]);
            if (rows.length < limit) break;
          }
          yield* pushAndMaybeFlush(flushTieBuffer());
        }

        // 补扫无序号（40003 = 0 或 NULL）的本地/迁移历史行。
        let seqlessCursor: bigint | undefined;
        let seqlessLimit = INTERACTION_SQL_BATCH_SIZE;
        const bodyExpr = buildConditionalBodyExpr(startTime, endTime);
        const bodyParams = buildConditionalBodyParams(startTime, endTime);
        for (;;) {
          signal?.throwIfAborted();
          const where = [`"40027" = ?`, `("40003" = 0 OR "40003" IS NULL)`];
          const params: SqlValue[] = [...bodyParams, groupCode];
          if (seqlessCursor !== undefined) {
            where.push(`rowid > ?`);
            params.push(seqlessCursor);
          }
          params.push(BigInt(seqlessLimit));
          let rows: SqlRow[];
          try {
            rows = await this.qq.query(
              `SELECT rowid,"40001","40020","40033","40050",${bodyExpr}
               FROM group_msg_table
               WHERE ${where.join(' AND ')}
               ORDER BY rowid ASC
               LIMIT ?`,
              params,
            );
          } catch (error) {
            if (isQueryExecutionTimeout(error) && seqlessLimit > INTERACTION_MIN_SQL_BATCH_SIZE) {
              seqlessLimit = Math.max(INTERACTION_MIN_SQL_BATCH_SIZE, Math.floor(seqlessLimit / 2));
              await yieldToEventLoop(undefined, { signal });
              continue;
            }
            throw error;
          }
          if (rows.length === 0) break;
          const batch: RawInteractionRow[] = [];
          for (const row of rows) {
            const body = row[5];
            if (body instanceof Uint8Array && body.byteLength > 0) {
              const sendTime = toBigint(row[4]);
              if (
                sendTime > 0n &&
                (startTime === undefined || sendTime >= BigInt(startTime)) &&
                (endTime === undefined || sendTime < BigInt(endTime))
              ) {
                batch.push({
                  senderUid: toStr(row[2]),
                  senderUin: toBigint(row[3]),
                  body,
                });
              }
            }
          }
          yield* pushAndMaybeFlush(batch);
          seqlessCursor = toBigint(rows[rows.length - 1]![0]);
          if (rows.length < seqlessLimit) break;
        }
      } else {
        // 无 (40027, 40003) 索引的精简夹具：按原排序键分批分页读取。
        let cursor: [bigint, bigint, bigint, bigint] | undefined;
        let limit = INTERACTION_SQL_BATCH_SIZE;
        for (;;) {
          signal?.throwIfAborted();
          const conditions: string[] = [`"40027" = ?`, `"40050" > 0`, `length("40800") > 0`];
          const params: SqlValue[] = [groupCode];
          this.appendTimeWindow(conditions, params, opts);
          if (cursor) {
            conditions.push(`(COALESCE("40003", 0), "40050", "40001", rowid) > (?, ?, ?, ?)`);
            params.push(cursor[0], cursor[1], cursor[2], cursor[3]);
          }
          params.push(BigInt(limit));
          let rows: SqlRow[];
          try {
            rows = await this.qq.query(
              `SELECT rowid,"40001",COALESCE("40003", 0),"40020","40033","40050","40800"
               FROM group_msg_table
               WHERE ${conditions.join(' AND ')}
               ORDER BY COALESCE("40003", 0) ASC, "40050" ASC, "40001" ASC, rowid ASC
               LIMIT ?`,
              params,
            );
          } catch (error) {
            if (isQueryExecutionTimeout(error) && limit > INTERACTION_MIN_SQL_BATCH_SIZE) {
              limit = Math.max(INTERACTION_MIN_SQL_BATCH_SIZE, Math.floor(limit / 2));
              await yieldToEventLoop(undefined, { signal });
              continue;
            }
            throw error;
          }
          if (rows.length === 0) break;
          const batch: RawInteractionRow[] = [];
          for (const row of rows) {
            if (row[6] instanceof Uint8Array && row[6].byteLength > 0) {
              batch.push({
                senderUid: toStr(row[3]),
                senderUin: toBigint(row[4]),
                body: row[6],
              });
            }
          }
          yield* pushAndMaybeFlush(batch);
          const last = rows[rows.length - 1]!;
          cursor = [toBigint(last[2]), toBigint(last[5]), toBigint(last[1]), toBigint(last[0])];
          if (rows.length < limit) break;
        }
      }

      if (pending.length > 0) {
        yield { groupCode, rows: pending };
      }
    }
  }

  /**
   * 利用 `(40027, 40003)` 索引为单个群做时间窗快速跳过与大跨度序号二分缩窗。
   * 返回 `'empty'` 表示该群有序号消息完全落在时间窗外；返回 `null` 表示无需缩窗（小群直接扫）。
   */
  private async narrowInteractionSeqRange(
    groupCode: string,
    startTime: number | undefined,
    endTime: number | undefined,
  ): Promise<{ loSeq: bigint; hiSeq: bigint } | 'empty' | null> {
    if (startTime === undefined && endTime === undefined) return null;
    const bounds = await this.qq.query(
      `SELECT MIN("40003"), MAX("40003") FROM group_msg_table WHERE "40027" = ? AND "40003" > 0`,
      [groupCode],
    );
    const minVal = bounds[0]?.[0];
    const maxVal = bounds[0]?.[1];
    if (minVal == null || maxVal == null) return 'empty';
    const minSeq = toBigint(minVal);
    const maxSeq = toBigint(maxVal);
    if (maxSeq <= 0n || maxSeq < minSeq) return 'empty';

    const readEdgeTime = async (seq: bigint): Promise<number | null> => {
      const rows = await this.qq.query(
        `SELECT "40050" FROM group_msg_table WHERE "40027" = ? AND "40003" = ? AND "40050" > 0 LIMIT 1`,
        [groupCode, seq],
      );
      return rows[0]?.[0] != null ? Number(rows[0][0]) : null;
    };

    const marginSec = 86_400; // 容忍最多 1 天时钟/补拉抖动
    if (startTime !== undefined) {
      const maxTime = await readEdgeTime(maxSeq);
      if (maxTime !== null && maxTime + marginSec < startTime) return 'empty';
    }
    if (endTime !== undefined) {
      const minTime = await readEdgeTime(minSeq);
      if (minTime !== null && minTime - marginSec >= endTime) return 'empty';
    }
    if (maxSeq - minSeq <= 50_000n) return null;

    const probeAtOrAfter = async (seq: bigint): Promise<{ seq: bigint; time: number } | null> => {
      const rows = await this.qq.query(
        `SELECT "40003", "40050" FROM group_msg_table
         WHERE "40027" = ? AND "40003" >= ? AND "40003" <= ?
         ORDER BY "40003" ASC LIMIT 1`,
        [groupCode, seq, maxSeq],
      );
      if (!rows.length) return null;
      return { seq: toBigint(rows[0]![0]), time: Number(rows[0]![1] ?? 0) };
    };

    let loSeq = minSeq;
    let hiSeq = maxSeq;
    const seqPad = 2000n;

    if (startTime !== undefined) {
      let left = minSeq;
      let right = maxSeq;
      for (let i = 0; i < 24 && left < right; i++) {
        const mid = left + (right - left) / 2n;
        const hit = await probeAtOrAfter(mid);
        if (!hit || hit.time <= 0) break;
        if (hit.time < startTime) left = hit.seq + 1n;
        else right = mid;
      }
      loSeq = left > minSeq + seqPad ? left - seqPad : minSeq;
    }

    if (endTime !== undefined) {
      let left = loSeq;
      let right = maxSeq;
      for (let i = 0; i < 24 && left < right; i++) {
        const mid = left + (right - left) / 2n;
        const hit = await probeAtOrAfter(mid);
        if (!hit || hit.time <= 0) break;
        if (hit.time < endTime) left = hit.seq + 1n;
        else right = mid;
      }
      hiSeq = right + seqPad < maxSeq ? right + seqPad : maxSeq;
    }

    return loSeq <= hiSeq ? { loSeq, hiSeq } : 'empty';
  }

  async tallyInteractions(
    opts: { startTime?: number; endTime?: number; senderUid?: string; selfUin?: bigint } = {},
  ): Promise<GroupInteractionTally> {
    const signal = databaseRequestSignal();
    const agg = createGroupInteractionAggregator(opts);
    let deadline = performance.now() + 8;
    for await (const { groupCode, rows } of this.rawInteractionGroupBatches(opts)) {
      agg.processGroup(groupCode, rows);
      if (performance.now() >= deadline) {
        await yieldToEventLoop(undefined, { signal });
        deadline = performance.now() + 8;
      }
    }
    return agg.finish();
  }

  /**
   * 候选群号列表（去重、排序稳定）。
   * 有 `40027` 前导索引时走 B-tree 跳扫（千万行库 <2ms，不触碰 40800 BLOB）；
   * 无索引的精简夹具再走 `DISTINCT "40027"`。
   */
  private async interactionGroupCodes(opts: {
    startTime?: number;
    endTime?: number;
  }): Promise<string[]> {
    const groupIndex = await this.qq.findIndexPrefix('group_msg_table', ['40027']);
    if (groupIndex) {
      const rows = await this.qq.query(
        `WITH RECURSIVE groups(code) AS (
           SELECT MIN("40027") FROM group_msg_table
           UNION ALL
           SELECT (SELECT MIN("40027") FROM group_msg_table WHERE "40027" > groups.code)
           FROM groups WHERE code IS NOT NULL
         )
         SELECT CAST(code AS TEXT) FROM groups WHERE code IS NOT NULL`,
      );
      return rows
        .map((row) => toStr(row[0]))
        .filter((code) => code !== '' && code !== '0')
        .sort((a, b) => a.localeCompare(b, 'en'));
    }
    const conditions: string[] = [`"40050" > 0`, VALID_GROUP_PARTITION_SQL];
    const params: SqlValue[] = [];
    this.appendTimeWindow(conditions, params, opts);
    const rows = await this.qq.query(
      `SELECT DISTINCT "40027" FROM group_msg_table WHERE ${conditions.join(' AND ')}`,
      params,
    );
    return rows
      .map((row) => toStr(row[0]))
      .filter((code) => code !== '' && code !== '0')
      .sort((a, b) => a.localeCompare(b, 'en'));
  }

  /** 半开时间窗 [start, end)，0/缺省表示不设这一侧。 */
  private appendTimeWindow(
    conditions: string[],
    params: SqlValue[],
    opts: { startTime?: number; endTime?: number },
  ): void {
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
  }

  /**
   * 统计时间窗内群消息的发出与收到数量。
   *
   * 拆成两段纯索引查询，避免把 `40027` / `40800` / `40011` / `40012` 过滤塞进主扫描
   * 导致覆盖索引退化为千万级回表（实测 2026 年 1,171 万行曾达 45s）：
   *   1. 裸 `("40050","40013")` 覆盖扫描算出 `(total, sent)`；
   *   2. 复用 QQ 既有 `group_msg_table_idx40011_40012_40027` 扣除同步占位空壳。
   *
   * 实测 2026 年仅 9 条非 `(1,1)` 的 `40027` 脏分区行（0.00008%），年度概览不为此回表。
   * 精简夹具缺 `40013` 时退回 `"40040" = 1`。
   */
  async countByDirection(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<{ sent: number; received: number }> {
    const timeConditions: string[] = [];
    const whereParams: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      timeConditions.push(`"40050" >= ?`);
      whereParams.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      timeConditions.push(`"40050" < ?`);
      whereParams.push(BigInt(opts.endTime));
    }
    const timeWhere = timeConditions.length > 0 ? ` WHERE ${timeConditions.join(' AND ')}` : '';
    const sentExpr = (await this.hasSendTypeColumn()) ? `"40013" IN (1, 2, 4, 5)` : `"40040" = 1`;
    const rows = await this.qq.query(
      `SELECT COUNT(*) AS n, SUM(CASE WHEN ${sentExpr} THEN 1 ELSE 0 END) AS sent
       FROM group_msg_table${timeWhere}`,
      whereParams,
    );
    let total = Number(rows[0]?.[0] ?? 0);
    let sent = Number(rows[0]?.[1] ?? 0);
    if (await hasGroupSyncPlaceholderColumns(this.qq)) {
      const syncConditions = [`"40011" = 1`, `"40012" = 1`, `"40800" IS NULL`, ...timeConditions];
      const syncRows = await this.qq.query(
        `SELECT COUNT(*) AS n, SUM(CASE WHEN ${sentExpr} THEN 1 ELSE 0 END) AS sent
         FROM group_msg_table WHERE ${syncConditions.join(' AND ')}`,
        whereParams,
      );
      total = Math.max(0, total - Number(syncRows[0]?.[0] ?? 0));
      sent = Math.max(0, sent - Number(syncRows[0]?.[1] ?? 0));
    }
    const received = Math.max(0, total - sent);
    return { sent, received };
  }

  /**
   * 时间窗内按群拆分「我发的 / 全群总消息」—— 年度报告「我的主场」页的排行素材。
   *
   * 沿用 {@link countByDirection} 的两段式扫描，避免把 `40800` / `40011` / `40012`
   * 同步占位过滤塞进主查询导致全量回表：
   *   1. 裸时间/群扫描算出各群 `(total, sent)`（有 `40013` 时复用 `("40050","40013")`
   *      时间索引并与总览页同口径，缺 `40013` 时回退 `senderUid`/`selfUin`）；
   *   2. 复用 QQ 既有 `group_msg_table_idx40011_40012_40027` 单独扣除同步占位空壳。
   */
  async countByGroupAndDirection(
    groupCodes: string[],
    opts: { startTime?: number; endTime?: number; senderUid?: string; selfUin?: bigint } = {},
  ): Promise<Array<{ groupCode: string; sent: number; total: number }>> {
    if (groupCodes.length === 0) return [];
    const hasIdentity = Boolean(
      opts.senderUid || (opts.selfUin !== undefined && opts.selfUin > 0n),
    );
    if (!hasIdentity) {
      return groupCodes.map((code) => ({ groupCode: code, sent: 0, total: 0 }));
    }

    const hasSendType = await this.hasSendTypeColumn();
    const mineExpr = hasSendType
      ? `"40013" IN (1, 2, 4, 5)`
      : opts.senderUid
        ? `"40020" = ? AND "40020" != ''`
        : `"40033" = ?`;
    const mineParams: SqlValue[] = hasSendType
      ? []
      : [opts.senderUid ?? (opts.selfUin !== undefined ? opts.selfUin : 0n)];

    const timeConditions: string[] = [];
    const timeParams: SqlValue[] = [];
    if (opts.startTime != null && opts.startTime > 0) {
      timeConditions.push(`"40050" >= ?`);
      timeParams.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      timeConditions.push(`"40050" < ?`);
      timeParams.push(BigInt(opts.endTime));
    }

    const timeIndex =
      groupCodes.length > 1 && timeConditions.length > 0
        ? await this.qq.findIndexPrefix('group_msg_table', ['40050'])
        : undefined;
    const indexClause = timeIndex ? ` INDEXED BY "${timeIndex.replaceAll('"', '""')}"` : '';
    const placeholders = groupCodes.map(() => '?').join(',');
    const mainConditions = timeIndex
      ? timeConditions
      : [`"40027" IN (${placeholders})`, ...timeConditions];
    const mainParams: SqlValue[] = timeIndex
      ? [...mineParams, ...timeParams]
      : [...mineParams, ...groupCodes, ...timeParams];
    const mainWhere = mainConditions.length > 0 ? ` WHERE ${mainConditions.join(' AND ')}` : '';

    const rows = await this.qq.query(
      `SELECT "40027", COUNT(*) AS total, SUM(CASE WHEN ${mineExpr} THEN 1 ELSE 0 END) AS sent
       FROM group_msg_table${indexClause}${mainWhere}
       GROUP BY "40027"`,
      mainParams,
    );

    const tally = new Map<string, { sent: number; total: number }>();
    for (const code of groupCodes) tally.set(code, { sent: 0, total: 0 });
    for (const row of rows) {
      const code = String(row[0] ?? '');
      const bucket = tally.get(code);
      if (!bucket) continue;
      bucket.total += Number(row[1] ?? 0);
      bucket.sent += Number(row[2] ?? 0);
    }

    if (await hasGroupSyncPlaceholderColumns(this.qq)) {
      const syncConditions = [
        `"40011" = 1`,
        `"40012" = 1`,
        `"40800" IS NULL`,
        `"40027" IN (${placeholders})`,
        ...timeConditions,
      ];
      const syncRows = await this.qq.query(
        `SELECT "40027", COUNT(*) AS total, SUM(CASE WHEN ${mineExpr} THEN 1 ELSE 0 END) AS sent
         FROM group_msg_table
         WHERE ${syncConditions.join(' AND ')}
         GROUP BY "40027"`,
        [...mineParams, ...groupCodes, ...timeParams],
      );
      for (const row of syncRows) {
        const code = String(row[0] ?? '');
        const bucket = tally.get(code);
        if (!bucket) continue;
        bucket.total = Math.max(0, bucket.total - Number(row[1] ?? 0));
        bucket.sent = Math.max(0, bucket.sent - Number(row[2] ?? 0));
      }
    }

    return [...tally.entries()].map(([groupCode, bucket]) => ({
      groupCode,
      sent: bucket.sent,
      total: bucket.total,
    }));
  }

  /**
   * 统计时间窗内**全部有消息的群**（含已退群与已解散群）的「我发的 / 全群总消息」。
   *
   * 与 {@link countByDirection} 使用完全一致的发送方向判定（有 `40013` 列时按
   * `"40013" IN (1, 2, 4, 5)`，精简夹具缺 `40013` 时按 `senderUid` / `selfUin` /
   * `"40040" = 1` 回退），并沿用两段式同步占位空壳扣除，彻底消除按当前在群名册过滤
   * 导致的退群历史消息丢失。
   */
  async countAllGroupsByDirection(
    opts: {
      startTime?: number;
      endTime?: number;
      senderUid?: string;
      selfUin?: bigint;
      /**
       * 仅对「我发得最多」的前 N 个活跃群计算全群 `total`；其余活跃群保留精确 `sent`
       * 并以 `total = sent` 占位。省略时为全部有发言群计算精确 `total`。
       */
      totalForTop?: number;
    } = {},
  ): Promise<Array<{ groupCode: string; sent: number; total: number }>> {
    const signal = databaseRequestSignal();
    signal?.throwIfAborted();
    const hasSendType = await this.hasSendTypeColumn();
    const startTime = opts.startTime != null && opts.startTime > 0 ? opts.startTime : undefined;
    const endTime = opts.endTime != null && opts.endTime > 0 ? opts.endTime : undefined;

    const timeConditions: string[] = [];
    const timeParams: SqlValue[] = [];
    if (startTime !== undefined) {
      timeConditions.push(`"40050" >= ?`);
      timeParams.push(BigInt(startTime));
    }
    if (endTime !== undefined) {
      timeConditions.push(`"40050" < ?`);
      timeParams.push(BigInt(endTime));
    }

    const hasSyncCols = await hasGroupSyncPlaceholderColumns(this.qq);

    // 千万级群表快路径：有 40013 列时先借 ("40050", "40013") 覆盖索引只扫本人发出的行
    // （通常仅占全表的 <1%，彻底避免 1200 万行随机回表读 "40027" 触发超时），
    // 再按单群 "(40027, 40003)" 索引仅为主场前 N 群精准统计全群 total。
    if (hasSendType) {
      const coveringIndex = await this.qq.findIndexPrefix('group_msg_table', ['40050', '40013']);
      const coveringClause = coveringIndex
        ? ` INDEXED BY "${coveringIndex.replaceAll('"', '""')}"`
        : '';
      const sentConds = [`"40013" IN (1, 2, 4, 5)`, ...timeConditions];
      const sentRows = await this.qq.query(
        `SELECT "40027", COUNT(*) AS sent
         FROM group_msg_table${coveringClause}
         WHERE ${sentConds.join(' AND ')}
         GROUP BY "40027"`,
        timeParams,
      );

      const sentByGroup = new Map<string, number>();
      for (const row of sentRows) {
        const code = String(row[0] ?? '').trim();
        if (!code || code === '0') continue;
        const sent = Number(row[1] ?? 0);
        if (sent <= 0) continue;
        sentByGroup.set(code, (sentByGroup.get(code) ?? 0) + sent);
      }

      if (hasSyncCols && sentByGroup.size > 0) {
        const syncSentConds = [
          `"40013" IN (1, 2, 4, 5)`,
          `"40011" = 1`,
          `"40012" = 1`,
          `"40800" IS NULL`,
          ...timeConditions,
        ];
        const syncSentRows = await this.qq.query(
          `SELECT "40027", COUNT(*) AS sent
           FROM group_msg_table${coveringClause}
           WHERE ${syncSentConds.join(' AND ')}
           GROUP BY "40027"`,
          timeParams,
        );
        for (const row of syncSentRows) {
          const code = String(row[0] ?? '').trim();
          const prev = sentByGroup.get(code);
          if (prev === undefined) continue;
          const next = prev - Number(row[1] ?? 0);
          if (next <= 0) sentByGroup.delete(code);
          else sentByGroup.set(code, next);
        }
      }

      if (sentByGroup.size === 0) return [];

      const ranked = [...sentByGroup.entries()]
        .map(([groupCode, sent]) => ({ groupCode, sent, total: sent }))
        .sort((a, b) => b.sent - a.sent || a.groupCode.localeCompare(b.groupCode));

      const topCount =
        opts.totalForTop != null && opts.totalForTop > 0
          ? Math.min(opts.totalForTop, ranked.length)
          : ranked.length;
      const hasSeqIndex = await this.qq.hasIndexPrefix('group_msg_table', ['40027', '40003']);

      for (let i = 0; i < topCount; i++) {
        signal?.throwIfAborted();
        const item = ranked[i]!;
        const total = await this.countSingleGroupMessages(
          item.groupCode,
          startTime,
          endTime,
          hasSeqIndex,
          hasSyncCols,
        );
        item.total = Math.max(item.sent, total);
      }

      return ranked;
    }

    const mineExpr = opts.senderUid
      ? `"40020" = ? AND "40020" != ''`
      : opts.selfUin !== undefined && opts.selfUin > 0n
        ? `"40033" = ?`
        : `"40040" = 1`;
    const mineParams: SqlValue[] =
      !opts.senderUid && !(opts.selfUin !== undefined && opts.selfUin > 0n)
        ? []
        : [opts.senderUid ?? opts.selfUin!];
    const mainWhere = timeConditions.length > 0 ? ` WHERE ${timeConditions.join(' AND ')}` : '';

    const rows = await this.qq.query(
      `SELECT "40027", COUNT(*) AS total, SUM(CASE WHEN ${mineExpr} THEN 1 ELSE 0 END) AS sent
       FROM group_msg_table${mainWhere}
       GROUP BY "40027"`,
      [...mineParams, ...timeParams],
    );

    const tally = new Map<string, { sent: number; total: number }>();
    for (const row of rows) {
      const code = String(row[0] ?? '').trim();
      if (!code || code === '0') continue;
      const total = Number(row[1] ?? 0);
      const sent = Number(row[2] ?? 0);
      if (total <= 0) continue;
      const existing = tally.get(code);
      if (existing) {
        existing.total += total;
        existing.sent += sent;
      } else {
        tally.set(code, { sent, total });
      }
    }

    if (hasSyncCols) {
      const syncConditions = [`"40011" = 1`, `"40012" = 1`, `"40800" IS NULL`, ...timeConditions];
      const syncRows = await this.qq.query(
        `SELECT "40027", COUNT(*) AS total, SUM(CASE WHEN ${mineExpr} THEN 1 ELSE 0 END) AS sent
         FROM group_msg_table
         WHERE ${syncConditions.join(' AND ')}
         GROUP BY "40027"`,
        [...mineParams, ...timeParams],
      );
      for (const row of syncRows) {
        const code = String(row[0] ?? '').trim();
        const bucket = tally.get(code);
        if (!bucket) continue;
        bucket.total = Math.max(0, bucket.total - Number(row[1] ?? 0));
        bucket.sent = Math.max(0, bucket.sent - Number(row[2] ?? 0));
        if (bucket.total <= 0) tally.delete(code);
      }
    }

    return [...tally.entries()].map(([groupCode, bucket]) => ({
      groupCode,
      sent: bucket.sent,
      total: bucket.total,
    }));
  }

  /**
   * 统计单个群在 `[startTime, endTime)` 内的总消息数（扣除同步占位空壳）。
   * 有 `(40027, 40003)` 索引时先做序号缩窗，只扫该群在目标时间段内的连续行。
   */
  private async countSingleGroupMessages(
    groupCode: string,
    startTime: number | undefined,
    endTime: number | undefined,
    hasSeqIndex: boolean,
    hasSyncCols: boolean,
  ): Promise<number> {
    const timeConds: string[] = [];
    const timeParams: SqlValue[] = [];
    if (startTime !== undefined) {
      timeConds.push(`"40050" >= ?`);
      timeParams.push(BigInt(startTime));
    }
    if (endTime !== undefined) {
      timeConds.push(`"40050" < ?`);
      timeParams.push(BigInt(endTime));
    }

    let total = 0;
    if (hasSeqIndex) {
      const range = await this.narrowInteractionSeqRange(groupCode, startTime, endTime);
      if (range !== 'empty') {
        const seqConds = [`"40027" = ?`, `"40003" > 0`, ...timeConds];
        const seqParams: SqlValue[] = [groupCode, ...timeParams];
        if (range) {
          seqConds.push(`"40003" >= ?`, `"40003" <= ?`);
          seqParams.push(range.loSeq, range.hiSeq);
        }
        const rows = await this.qq.query(
          `SELECT COUNT(*) FROM group_msg_table WHERE ${seqConds.join(' AND ')}`,
          seqParams,
        );
        total += Number(rows[0]?.[0] ?? 0);
      }
      const seqlessConds = [`"40027" = ?`, `("40003" = 0 OR "40003" IS NULL)`, ...timeConds];
      const seqlessRows = await this.qq.query(
        `SELECT COUNT(*) FROM group_msg_table WHERE ${seqlessConds.join(' AND ')}`,
        [groupCode, ...timeParams],
      );
      total += Number(seqlessRows[0]?.[0] ?? 0);
    } else {
      const conds = [`"40027" = ?`, ...timeConds];
      const rows = await this.qq.query(
        `SELECT COUNT(*) FROM group_msg_table WHERE ${conds.join(' AND ')}`,
        [groupCode, ...timeParams],
      );
      total += Number(rows[0]?.[0] ?? 0);
    }

    if (hasSyncCols && total > 0) {
      const syncConds = [
        `"40027" = ?`,
        `"40011" = 1`,
        `"40012" = 1`,
        `"40800" IS NULL`,
        ...timeConds,
      ];
      const syncRows = await this.qq.query(
        `SELECT COUNT(*) FROM group_msg_table WHERE ${syncConds.join(' AND ')}`,
        [groupCode, ...timeParams],
      );
      total = Math.max(0, total - Number(syncRows[0]?.[0] ?? 0));
    }

    return total;
  }

  /**
   * 统计**我发出的**群消息里各套装扮各用了多少条（列 40801），顺带采样正文。与
   * {@link C2cMsgDb.tallyDress} 同形，只是「我」的判据换成群聊那一套：`senderUid`
   * （40020）优先，没有时退到 `selfUin`（40033）。两个都没有就返回空 tally ——
   * 分不清谁发的时候，把全群的装扮算成自己的会比不算更糟。
   */
  async tallyDress(
    opts: { startTime?: number; endTime?: number; selfUin?: bigint; senderUid?: string } = {},
  ): Promise<DressTally> {
    const hasSendType = await this.hasSendTypeColumn();
    const mine = hasSendType
      ? { clause: `"40013" IN (1, 2, 4, 5)`, params: [] as SqlValue[] }
      : opts.senderUid
        ? { clause: `"40020" = ? AND "40020" != ''`, params: [opts.senderUid as SqlValue] }
        : opts.selfUin !== undefined && opts.selfUin > 0n
          ? { clause: `"40033" = ?`, params: [opts.selfUin as SqlValue] }
          : null;
    if (!mine) return emptyDressTally();

    const conditions = [mine.clause, `length("40801") > 0`];
    const params: SqlValue[] = [...mine.params];
    if (opts.startTime != null && opts.startTime > 0) {
      conditions.push(`"40050" >= ?`);
      params.push(BigInt(opts.startTime));
    }
    if (opts.endTime != null && opts.endTime > 0) {
      conditions.push(`"40050" < ?`);
      params.push(BigInt(opts.endTime));
    }
    const coveringIndex = hasSendType
      ? await this.qq.findIndexPrefix('group_msg_table', ['40050', '40013'])
      : undefined;
    return tallyDressFromTable(
      this.qq,
      'group_msg_table',
      conditions,
      params,
      emptyDressTally(),
      coveringIndex,
    );
  }

  /** 仅返回 SQL GROUP BY 折叠后的 40801 原始分组，供 Worker 线程离线端簇推断。 */
  async rawClientClusterGroups(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<RawGroupClientClusterRow[]> {
    return (await readRawClientClusterGroups(
      this.qq,
      'group_msg_table',
      'group',
      opts,
    )) as RawGroupClientClusterRow[];
  }

  /** 统计收到的群纯文本与引用回复（`40013=0, 2/1 或 9/33`）在合并后 `40801` 参考端簇上的分布。 */
  async tallyClientClusters(
    opts: { startTime?: number; endTime?: number } = {},
  ): Promise<ClientClusterTally> {
    return tallyClientClustersFromTable(this.qq, 'group_msg_table', 'group', opts);
  }

  /**
   * 群内「每个发送者发了多少条」—— 一次 `GROUP BY 40020` 的索引扫描，不解码任何正文。
   *
   * 与小团体分析配套：入群时间只说明「谁跟谁一起进来」，要判断这个团体是不是
   * 「活人团」还得看发言量；走 SQL 聚合比 {@link GroupMsgDb.listBatch} 逐条读
   * 40800 再在 JS 里数便宜一个量级。空 uid（本地系统消息 / 灰条等）与占位行
   * （40020 写成群号）不计入。
   */
  async countBySenders(
    targetGroupCode: string,
    filter: BrowseFilter = {},
  ): Promise<Record<string, number>> {
    const query = browseConditions('"40027"=?', targetGroupCode, filter);
    const rows = await this.qq.query(
      `SELECT "40020", COUNT(*) FROM group_msg_table
       WHERE ${query.clause} AND ${SENDER_UID_SQL}
       GROUP BY "40020"`,
      query.params,
    );
    const result: Record<string, number> = {};
    for (const row of rows) {
      const uid = String(row[0] ?? '');
      if (!uid) continue;
      result[uid] = typeof row[1] === 'bigint' ? Number(row[1]) : Number(row[1] ?? 0);
    }
    return result;
  }

  /**
   * 「谁在什么时候发了消息」的时间线，按 seq 顺序翻页 —— 只读发送者（40020）与
   * 发送时间（40050），**不解码正文**（40800）。
   *
   * 会话切分 + 拉力计算（小团体分析）只需要这两个字段，走这条比
   * {@link listBatch} 便宜一个量级；命中 `(40027,40003)` 复合索引，和小团体分析
   * 那些逐条读正文的接口不是一个开销级别。发送者为空的行（系统消息 / 灰条）与
   * 占位行（40020 写成群号）跳过。
   */
  async listSenderTimeline(
    targetGroupCode: string,
    afterSeq: bigint,
    limit = 2000,
  ): Promise<Array<{ uid: string; sendTime: number; seq: bigint }>> {
    const rows = await this.qq.query(
      `SELECT "40020","40050","40003" FROM group_msg_table
        WHERE "40027" = ? AND "40003" > ? AND ${SENDER_UID_SQL}
        ${ORDER_OLDEST_FIRST}
        LIMIT ?`,
      [targetGroupCode, afterSeq, BigInt(limit)],
    );
    return rows.map((row) => ({
      uid: String(row[0] ?? ''),
      sendTime: Number(row[1] ?? 0),
      seq: toBigint(row[2]),
    }));
  }

  async browseSenderTimeline(
    conv: string,
    filter: BrowseFilter,
    cursor?: BrowseCursor,
    limit = 2000,
  ) {
    const rows = await this.timeIndex.read(conv, filter, ({ from, clause, value }) => {
      const query = browseConditions(clause, value, filter, cursor, 'newer');
      return this.qq.query(
        `SELECT rowid,"40020",COALESCE("40050",0) FROM ${from} WHERE ${query.clause} AND ${SENDER_UID_SQL} ORDER BY COALESCE("40050",0) ASC,rowid ASC LIMIT ?`,
        [...query.params, BigInt(limit)],
      );
    });
    return rows.map((row) => ({
      rowId: String(row[0]),
      uid: String(row[1] ?? ''),
      sendTime: Number(row[2] ?? 0),
      cursorTime: toBigint(row[2]),
    }));
  }

  /** 混合分析轻量页不读取正文。开启机器人过滤时只带回可能含机器人标记的装扮列。 */
  async browseAnalysisHeaders(
    conv: string,
    filter: BrowseFilter & { botEvidence?: boolean },
    cursor?: BrowseCursor,
    limit = 500,
  ) {
    const withMarker = filter.botEvidence && (await this.hasBotMessageEvidence());
    const rows = await this.timeIndex.read(
      conv,
      filter,
      ({ from, clause, value }) => {
        const query = browseConditions(clause, value, filter, cursor, 'newer');
        return this.qq.query(
          `SELECT rowid,"40001","40003","40020","40033",COALESCE("40050",0)
           ${withMarker ? `,CASE WHEN instr("40801",x'${BOT_MSG_EXT_WIRE_KEY_HEX}') > 0 THEN "40801" END` : ''} FROM ${from}
       WHERE ${query.clause} ORDER BY COALESCE("40050",0) ASC,rowid ASC LIMIT ?`,
          [...query.params, BigInt(limit)],
        );
      },
      { cursor, limit, direction: 'newer' },
    );
    return rows.map((row) => ({
      rowId: String(row[0]),
      message: {
        msgId: toBigint(row[1]),
        msgSeq: toBigint(row[2]),
        senderUid: toStr(row[3]),
        senderUin: toBigint(row[4]),
        sendTime: toBigint(row[5]),
        ...(filter.botEvidence ? { messageBotType: messageBotType(row[6]) } : {}),
        elements: [],
      },
    }));
  }

  /**
   * 每个群在时间窗内**按周**的消息数 —— 年度报告「我的主场」群聊卡片的 sparkline。
   *
   * 沿用两段式扫描（裸主查询 + 独立扣除同步占位空壳），并用对齐北京时间（UTC+8，
   * `+28800`）的整数除法替代逐行 `julianday(date(...,'localtime'))`。周序号以
   * `startTime` 所在周的周一 00:00+08:00 为 0。时间窗使用半开区间 [startTime, endTime)。
   */
  async countWeeklyByGroups(
    groupCodes: string[],
    opts: { startTime: number; endTime: number },
  ): Promise<Array<{ groupCode: string; week: number; count: number }>> {
    if (groupCodes.length === 0) return [];
    const placeholders = groupCodes.map(() => '?').join(',');
    const hasSyncCols = await hasGroupSyncPlaceholderColumns(this.qq);
    const timeConditions: string[] = [];
    const timeParams: SqlValue[] = [];
    if (opts.startTime > 0) {
      timeConditions.push(`"40050" >= ?`);
      timeParams.push(BigInt(opts.startTime));
    } else {
      timeConditions.push(`"40050" > 0`);
    }
    if (opts.endTime > 0) {
      timeConditions.push(`"40050" < ?`);
      timeParams.push(BigInt(opts.endTime));
    }
    let anchor = opts.startTime;
    if (!(opts.startTime > 0)) {
      const anchorConds = [`"40027" IN (${placeholders})`, `"40050" > 0`];
      if (hasSyncCols) anchorConds.push(NOT_GROUP_SYNC_PLACEHOLDER_SQL);
      const first = await this.qq.query(
        `SELECT MIN("40050") FROM group_msg_table WHERE ${anchorConds.join(' AND ')}`,
        groupCodes,
      );
      anchor = Number(first[0]?.[0] ?? 0);
    }
    if (!(anchor > 0)) return [];

    const signal = databaseRequestSignal();
    signal?.throwIfAborted();
    const startTime = opts.startTime > 0 ? opts.startTime : undefined;
    const endTime = opts.endTime > 0 ? opts.endTime : undefined;
    const firstWeekStartSec = BigInt(reportWeekStartSeconds(anchor));
    const hasSeqIndex = await this.qq.hasIndexPrefix('group_msg_table', ['40027', '40003']);
    const counts = new Map<string, { groupCode: string; week: number; count: number }>();

    const addBucket = (groupCode: string, week: number, delta: number): void => {
      if (delta === 0) return;
      const key = `${groupCode}:${week}`;
      const existing = counts.get(key);
      if (existing) {
        existing.count += delta;
        if (existing.count <= 0) counts.delete(key);
      } else if (delta > 0) {
        counts.set(key, { groupCode, week, count: delta });
      }
    };

    // 逐群走 ("40027", "40003") 缩窗扫描，只碰目标 8 个群的行，避免误扫全库 1200 万行触发超时。
    for (const groupCode of groupCodes) {
      signal?.throwIfAborted();
      if (hasSeqIndex) {
        const range = await this.narrowInteractionSeqRange(groupCode, startTime, endTime);
        if (range !== 'empty') {
          const seqConds = [`"40027" = ?`, `"40003" > 0`, ...timeConditions];
          const seqParams: SqlValue[] = [firstWeekStartSec, groupCode, ...timeParams];
          if (range) {
            seqConds.push(`"40003" >= ?`, `"40003" <= ?`);
            seqParams.push(range.loSeq, range.hiSeq);
          }
          const rows = await this.qq.query(
            `SELECT ("40050" - ?) / 604800 AS week, COUNT(*)
               FROM group_msg_table
              WHERE ${seqConds.join(' AND ')}
              GROUP BY week`,
            seqParams,
          );
          for (const row of rows) {
            addBucket(groupCode, Number(row[0] ?? 0), Number(row[1] ?? 0));
          }
        }
        const seqlessConds = [`"40027" = ?`, `("40003" = 0 OR "40003" IS NULL)`, ...timeConditions];
        const seqlessRows = await this.qq.query(
          `SELECT ("40050" - ?) / 604800 AS week, COUNT(*)
             FROM group_msg_table
            WHERE ${seqlessConds.join(' AND ')}
            GROUP BY week`,
          [firstWeekStartSec, groupCode, ...timeParams],
        );
        for (const row of seqlessRows) {
          addBucket(groupCode, Number(row[0] ?? 0), Number(row[1] ?? 0));
        }
      } else {
        const rows = await this.qq.query(
          `SELECT ("40050" - ?) / 604800 AS week, COUNT(*)
             FROM group_msg_table
            WHERE "40027" = ? AND ${timeConditions.join(' AND ')}
            GROUP BY week`,
          [firstWeekStartSec, groupCode, ...timeParams],
        );
        for (const row of rows) {
          addBucket(groupCode, Number(row[0] ?? 0), Number(row[1] ?? 0));
        }
      }

      if (hasSyncCols) {
        const syncConds = [
          `"40027" = ?`,
          `"40011" = 1`,
          `"40012" = 1`,
          `"40800" IS NULL`,
          ...timeConditions,
        ];
        const syncRows = await this.qq.query(
          `SELECT ("40050" - ?) / 604800 AS week, COUNT(*)
             FROM group_msg_table
            WHERE ${syncConds.join(' AND ')}
            GROUP BY week`,
          [firstWeekStartSec, groupCode, ...timeParams],
        );
        for (const row of syncRows) {
          addBucket(groupCode, Number(row[0] ?? 0), -Number(row[1] ?? 0));
        }
      }
    }

    return [...counts.values()].filter((item) => item.count > 0);
  }

  /**
   * Batch count messages per group. Returns { groupCode: count }.
   *
   * `opts` adds extra `AND`s onto the same indexed `40027 IN (…)` scan:
   *   - `startTime`/`endTime` (unix seconds) → window on `40050` sendTime;
   *   - `senderUid` → count only messages *this* uid sent (e.g. self, to rank
   *     「我在哪个群最活跃」 rather than the group's total traffic).
   */
  async countByGroups(
    groupCodes: string[],
    opts: { startTime?: number; endTime?: number; senderUid?: string } = {},
  ): Promise<Record<string, number>> {
    if (groupCodes.length === 0) return {};
    const placeholders = groupCodes.map(() => '?').join(',');
    const conditions = [`"40027" IN (${placeholders})`];
    const exclude = await this.syncPlaceholderExcludeSql();
    if (exclude) conditions.push(exclude);
    const params: SqlValue[] = [...groupCodes];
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
    // 多群有时间窗口时，用已存在的时间索引缩小范围，避免按群索引重复遍历整段历史。
    const timeIndex =
      groupCodes.length > 1 && (opts.startTime ?? 0) > 0
        ? await this.qq.findIndexPrefix('group_msg_table', ['40050'])
        : undefined;
    const index = timeIndex ? ` INDEXED BY "${timeIndex.replaceAll('"', '""')}"` : '';
    const rows = await this.qq.query(
      `SELECT "40027", COUNT(*) FROM group_msg_table${index} WHERE ${conditions.join(' AND ')} GROUP BY "40027"`,
      params,
    );
    const result: Record<string, number> = {};
    for (const row of rows) {
      const code = String(row[0] ?? '');
      const count = typeof row[1] === 'bigint' ? Number(row[1]) : Number(row[1] ?? 0);
      if (code) result[code] = count;
    }
    return result;
  }

  /**
   * 一次 SQL 聚合某天 [startSec, endSec) 全部群聊的消息计数、我的发言数、
   * 最后活跃秒数及按北京小时（相对 startSec）分布。
   */
  async dailyDigestStats(
    startSec: number,
    endSec: number,
    opts: { senderUid?: string; selfUin?: bigint } = {},
  ): Promise<{
    groups: Array<{ groupCode: string; total: number; myCount: number; lastSec: number }>;
    hourlyMine: Array<{ hour: number; count: number; firstSec: number; lastSec: number }>;
  }> {
    const mineExpr = opts.senderUid
      ? `"40020" = ? AND "40020" != ''`
      : opts.selfUin !== undefined && opts.selfUin > 0n
        ? `"40033" = ?`
        : null;
    const timeIndex = await this.qq.findIndexPrefix('group_msg_table', ['40050']);
    const index = timeIndex ? ` INDEXED BY "${timeIndex.replaceAll('"', '""')}"` : '';
    const exclude = await this.syncPlaceholderExcludeSql();
    const whereClause = `"40050" >= ? AND "40050" < ? AND ${VALID_GROUP_PARTITION_SQL}${exclude ? ` AND ${exclude}` : ''}`;
    const mineValue: SqlValue[] = mineExpr
      ? [opts.senderUid ?? (opts.selfUin !== undefined ? opts.selfUin : 0n)]
      : [];
    const groupSelect = mineExpr ? `SUM(CASE WHEN ${mineExpr} THEN 1 ELSE 0 END)` : '0';
    const [groupRows, hourRows] = await Promise.all([
      this.qq.query(
        `SELECT "40027", COUNT(*) AS total, ${groupSelect} AS mine, MAX("40050") AS lastSec
         FROM group_msg_table${index}
         WHERE ${whereClause}
         GROUP BY "40027"`,
        [...mineValue, BigInt(startSec), BigInt(endSec)],
      ),
      mineExpr
        ? this.qq.query(
            `SELECT CAST(("40050" - ?) / 3600 AS INTEGER) AS hr, COUNT(*) AS n, MIN("40050"), MAX("40050")
             FROM group_msg_table${index}
             WHERE ${whereClause} AND (${mineExpr})
             GROUP BY 1`,
            [BigInt(startSec), BigInt(startSec), BigInt(endSec), ...mineValue],
          )
        : Promise.resolve([]),
    ]);
    const groups: Array<{ groupCode: string; total: number; myCount: number; lastSec: number }> =
      [];
    for (const row of groupRows) {
      const groupCode = String(row[0] ?? '');
      const total = Number(row[1] ?? 0);
      const myCount = Math.min(Number(row[2] ?? 0), total);
      const lastSec = Number(row[3] ?? 0);
      if (groupCode && total > 0) groups.push({ groupCode, total, myCount, lastSec });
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
    return { groups, hourlyMine };
  }

  /**
   * 按群读取灰条消息行（`40011 = 5`，复用 QQ 既有索引避免扫描普通聊天记录），
   * 供群成员入群与邀请关系溯源离线使用。
   * 返回 `available: false` 表示数据源不含 `group_msg_table`（如精简备份）。
   */
  async listGrayTipRows(
    groupCode: string,
    options: { limit?: number } = {},
  ): Promise<{
    available: boolean;
    rows: Array<{
      msgId: bigint;
      msgSeq: bigint;
      sendTime: number;
      subType: number;
      elements: ReturnType<typeof decodeBody>;
    }>;
  }> {
    const source = await this.grayTipSource();
    if (!source?.usable) return { available: false, rows: [] };
    const limit = Math.max(1, Math.min(options.limit ?? 5000, 20_000));
    const rows = await this.qq.query(
      `SELECT ${source.fields} FROM group_msg_table WHERE ${source.where} ${source.order} LIMIT ?`,
      [groupCode, limit],
    );
    return { available: true, rows: this.decodeGrayTipRows(rows) };
  }

  private async grayTipSource() {
    if (!(await this.qq.hasTable('group_msg_table'))) return;
    const columns = await this.qq.tableColumns('group_msg_table');
    const usable = columns.has('40027') && columns.has('40800');
    const fields = ['40001', '40003', '40050', '40800', '40011', '40012']
      .map((name) => (columns.has(name) ? `"${name}"` : name === '40011' ? '5' : '0'))
      .join(',');
    const where = `"40027" = ? AND "40800" IS NOT NULL${columns.has('40011') ? ' AND "40011" = 5' : ''}`;
    const order = ['40050', '40003', '40001']
      .filter((name) => columns.has(name))
      .map((name) => `"${name}" DESC`)
      .join(',');
    return { fields, where, order: order ? `ORDER BY ${order}` : '', columns, usable };
  }

  private decodeGrayTipRows(rows: SqlRow[]) {
    return rows.map((row) => ({
      msgId: toBigint(row[0]),
      msgSeq: toBigint(row[1]),
      sendTime: Number(toBigint(row[2])),
      subType: Number(toBigint(row[5])),
      elements: decodeBody(row[3], row[4], row[5]),
    }));
  }

  /** 精简备份缺少完整消息列时才使用。先找不被同名列遮蔽的 SQLite 行号，否则使用完整非空主键。 */
  private async grayTipKeys(columns: ReadonlySet<string>): Promise<string[]> {
    const names = new Set([...columns].map((name) => name.toLowerCase()));
    const rowid = ['rowid', '_rowid_', 'oid'].find((name) => !names.has(name));
    if (rowid) {
      try {
        await this.qq.query(`SELECT m.${rowid} FROM group_msg_table m LIMIT 0`);
        return [rowid];
      } catch (error) {
        if (!(error instanceof Error && /no such column/i.test(error.message))) throw error;
      }
    }
    const pk = await this.qq.query(
      'SELECT name, "notnull" FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk',
      ['group_msg_table'],
    );
    if (pk.some(([name, required]) => !required || typeof name !== 'string' || !/^\w+$/.test(name)))
      return [];
    return pk.map(([name]) => `"${name}"`);
  }

  /** 入群证据按真实键续读。不要使用秒数、序列号或消息号单独翻页，旧表上它们可能重复。 */
  async *legacyGrayTipPages(
    groupCode: string,
    range = { start: 1, end: 0xffffffff },
  ): AsyncGenerator<Awaited<ReturnType<GroupMsgDb['listGrayTipRows']>> & { partial?: true }> {
    const signal = databaseRequestSignal();
    signal?.throwIfAborted();
    const source = await this.grayTipSource();
    if (!source) {
      yield { available: false, rows: [] };
      return;
    }
    if (!source.usable || !source.columns.has('40050')) {
      // 缺少群号、正文或时间时不能将灰条归入任何一次入群。
      yield { available: true, rows: [], partial: true };
      return;
    }
    const keys = await this.grayTipKeys(source.columns);
    const where = `${source.where} AND "40050" BETWEEN ? AND ?`;
    const params: SqlValue[] = [groupCode, range.start, range.end];
    let size = 128;
    if (!keys.length) {
      // 无唯一键时只能取一次快照。多读一行识别截断，仍然分批解码，让取消尽快生效。
      const limit = 5000;
      const rows = await this.qq.query(
        `SELECT ${source.fields} FROM group_msg_table WHERE ${where} ${source.order} LIMIT ?`,
        [...params, limit + 1],
      );
      const count = Math.min(rows.length, limit);
      for (let offset = 0; offset < count; offset += size) {
        signal?.throwIfAborted();
        const end = Math.min(offset + size, count);
        yield {
          available: true,
          rows: this.decodeGrayTipRows(rows.slice(offset, end)),
          ...(end === count && rows.length > count ? { partial: true as const } : {}),
        };
        if (end < count) await yieldToEventLoop(undefined, { signal });
      }
      return;
    }

    const key = keys.join(',');
    const order = keys.map((k) => `${k} DESC`).join(',');
    const seek = ` AND (${key}) < (${keys.map(() => '?').join(',')})`;
    let cursor: SqlValue[] = [];
    for (;;) {
      signal?.throwIfAborted();
      const page = await this.qq.queryPage(
        `SELECT ${source.fields},${key} FROM group_msg_table
         WHERE ${where}${cursor.length ? seek : ''} ORDER BY ${order} LIMIT ?`,
        [...params, ...cursor],
        size,
      );
      signal?.throwIfAborted();
      size = page.limit;
      const rows = this.decodeGrayTipRows(page.rows);
      if (rows.length < size) {
        yield { available: true, rows };
        return;
      }
      // 原样绑定整数键，不经 JS number 转换，保留负数和大于 2^53 的相邻行。
      cursor = page.rows.at(-1)!.slice(-keys.length);
      if (
        cursor.some(
          (value) => value === null || (typeof value === 'number' && !Number.isSafeInteger(value)),
        )
      ) {
        yield { available: true, rows, partial: true };
        return;
      }
      yield { available: true, rows };
      await yieldToEventLoop(undefined, { signal });
    }
  }

  /** 检查 group_msg_table 是否有以 40050 (sendTime) 为前导列的索引（供 Q4 Fast Path A 门禁）。 */
  hasLeadingSendTimeIndex(): Promise<boolean> {
    return this.qq.hasLeadingIndex('group_msg_table', '40050');
  }

  /** 按 sendTime (40050) + msgSeq (40003) 只读查找合并转发来源候选行（SQL 下推序号条件 + LIMIT）。 */
  async findBySendTimeAndSeq(
    sendTimeMin: bigint,
    sendTimeMax: bigint,
    msgSeq: bigint,
    limit = 8,
  ): Promise<GroupMsg[]> {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const timeClause = sendTimeMin === sendTimeMax ? `"40050" = ?` : `"40050" BETWEEN ? AND ?`;
    const params: SqlValue[] =
      sendTimeMin === sendTimeMax
        ? [sendTimeMin, msgSeq, BigInt(limit)]
        : [sendTimeMin, sendTimeMax, msgSeq, BigInt(limit)];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE ${timeClause} AND "40003" = ? AND ${syncExclude}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToGroupMsg);
  }

  /**
   * 按 sendTime (40050) 只读查找群聊候选行（仅用于缺 msgSeq 时的高熵内容指纹兜底）。
   * 调用方必须先验证 `hasLeadingSendTimeIndex()` 为真，避免无索引全表扫描。
   */
  async findBySendTime(sendTimeMin: bigint, sendTimeMax: bigint, limit = 16): Promise<GroupMsg[]> {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const timeClause = sendTimeMin === sendTimeMax ? `"40050" = ?` : `"40050" BETWEEN ? AND ?`;
    const params: SqlValue[] =
      sendTimeMin === sendTimeMax
        ? [sendTimeMin, BigInt(limit)]
        : [sendTimeMin, sendTimeMax, BigInt(limit)];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE ${timeClause} AND ${syncExclude}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToGroupMsg);
  }

  /** 在指定群分区内按 sendTime (40050) 范围只读查找非空壳行（用于缺序号时的节点对齐）。 */
  async findInPartitionBySendTime(
    groupCode: string,
    sendTimeMin: bigint,
    sendTimeMax: bigint,
    limit = 16,
  ): Promise<GroupMsg[]> {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const timeClause = sendTimeMin === sendTimeMax ? `"40050" = ?` : `"40050" BETWEEN ? AND ?`;
    const params: SqlValue[] =
      sendTimeMin === sendTimeMax
        ? [groupCode, sendTimeMin, BigInt(limit)]
        : [groupCode, sendTimeMin, sendTimeMax, BigInt(limit)];
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE "40027" = ? AND ${timeClause} AND ${syncExclude}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToGroupMsg);
  }

  /** Fallback C（仅限本地群数有界时）：走原生 (40027, 40003) 复合索引按群集合 + seq 反查，过滤 |dt| <= 1s。 */
  async findByGroupsAndSeq(
    groupCodes: readonly string[],
    msgSeq: bigint,
    sendTimeMin: bigint,
    sendTimeMax: bigint,
    limit = 8,
  ): Promise<GroupMsg[]> {
    if (groupCodes.length === 0) return [];
    const syncExclude = await this.nonSyncPlaceholderClause();
    const out: GroupMsg[] = [];
    for (let offset = 0; offset < groupCodes.length && out.length < limit; offset += 256) {
      const batch = groupCodes.slice(offset, offset + 256);
      const placeholders = batch.map(() => '?').join(',');
      const remaining = limit - out.length;
      const rows = await this.qq.query(
        `SELECT ${SELECT_COLUMNS} FROM group_msg_table
          WHERE "40027" IN (${placeholders}) AND "40003" = ?
            AND "40050" BETWEEN ? AND ? AND ${syncExclude}
          LIMIT ?`,
        [...batch, msgSeq, sendTimeMin, sendTimeMax, BigInt(remaining)],
      );
      out.push(...rows.map(rowToGroupMsg));
    }
    return out;
  }

  /** 按已验群号 + seq 集合批量只读拉取本地行（排除 total_seq 同步空壳，保留撤回灰条与已删行供比对/对齐）。 */
  async listNonShellBySeqsInPartition(
    targetGroupCode: string,
    seqs: readonly bigint[],
  ): Promise<GroupMsg[]> {
    if (seqs.length === 0) return [];
    const syncExclude = await this.nonSyncPlaceholderClause();
    const out: GroupMsg[] = [];
    for (let offset = 0; offset < seqs.length; offset += 256) {
      const batch = seqs.slice(offset, offset + 256);
      const placeholders = batch.map(() => '?').join(',');
      const rows = await this.qq.query(
        `SELECT ${SELECT_COLUMNS} FROM group_msg_table
          WHERE "40027" = ? AND "40003" IN (${placeholders}) AND ${syncExclude}
          ${ORDER_OLDEST_FIRST}`,
        [targetGroupCode, ...batch],
      );
      out.push(...rows.map(rowToGroupMsg));
    }
    return out;
  }

  /**
   * 省略上下文区间轻量元数据扫描（零 BLOB 读取）：
   * 走 `group_msg_table_idx40027_40003`，排除 `total_seq` 空壳与灰条（`40011=5`），
   * 按 `LIMIT` 封顶防止万行级跨度扫全页。
   */
  async listOmittedContextMeta(
    targetGroupCode: string,
    range: {
      afterSeq?: bigint;
      beforeSeq?: bigint;
      direction?: 'asc' | 'desc';
      excludeMsgIds?: readonly bigint[];
      includeDeletedMsgIds?: readonly bigint[];
    },
    limit = 501,
  ): Promise<
    Array<{
      msgId: bigint;
      msgSeq: bigint;
      sendTime: bigint;
      msgType: bigint;
      subType: bigint;
    }>
  > {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const conds: string[] = [`"40027" = ?`, syncExclude, `COALESCE("40011", 0) != 5`];
    const params: SqlValue[] = [targetGroupCode];
    if (range.afterSeq !== undefined) {
      conds.push(`"40003" > ?`);
      params.push(range.afterSeq);
    }
    if (range.beforeSeq !== undefined) {
      conds.push(`"40003" < ?`);
      params.push(range.beforeSeq);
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
    const order = range.direction === 'desc' ? ORDER_NEWEST_FIRST : ORDER_OLDEST_FIRST;
    params.push(BigInt(limit));
    const rows = await this.qq.query(
      `SELECT "40001", "40003", "40050", "40011", "40012" FROM group_msg_table
        WHERE ${conds.join(' AND ')}
        ${order}
        LIMIT ?`,
      params,
    );
    return rows.map((row) => ({
      msgId: toBigint(row[0]),
      msgSeq: toBigint(row[1]),
      sendTime: toBigint(row[2]),
      msgType: toBigint(row[3]),
      subType: toBigint(row[4]),
    }));
  }

  /**
   * 省略上下文分页拉取完整消息行（走 `group_msg_table_idx40027_40003`，每页 LIMIT 20）。
   * 排除 `total_seq` 空壳与灰条（`40011=5`）；`(1,1)` 已删行仅当 `includeDeletedMsgIds` 显式允许时返回。
   */
  async listOmittedContextPage(
    targetGroupCode: string,
    range: {
      afterSeq?: bigint;
      beforeSeq?: bigint;
      direction: 'asc' | 'desc';
      cursor?: { msgSeq: bigint; sendTime: bigint; msgId: bigint };
      excludeMsgIds?: readonly bigint[];
      includeDeletedMsgIds?: readonly bigint[];
    },
    limit = 20,
  ): Promise<GroupMsg[]> {
    const syncExclude = await this.nonSyncPlaceholderClause();
    const conds: string[] = [`"40027" = ?`, syncExclude, `COALESCE("40011", 0) != 5`];
    const params: SqlValue[] = [targetGroupCode];
    if (range.afterSeq !== undefined) {
      conds.push(`"40003" > ?`);
      params.push(range.afterSeq);
    }
    if (range.beforeSeq !== undefined) {
      conds.push(`"40003" < ?`);
      params.push(range.beforeSeq);
    }
    if (range.cursor) {
      const { msgSeq, sendTime, msgId } = range.cursor;
      if (range.direction === 'desc') {
        conds.push(
          `("40003" < ? OR ("40003" = ? AND ("40050" < ? OR ("40050" = ? AND "40001" < ?))))`,
        );
      } else {
        conds.push(
          `("40003" > ? OR ("40003" = ? AND ("40050" > ? OR ("40050" = ? AND "40001" > ?))))`,
        );
      }
      params.push(msgSeq, msgSeq, sendTime, sendTime, msgId);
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
    const order = range.direction === 'desc' ? ORDER_NEWEST_FIRST : ORDER_OLDEST_FIRST;
    params.push(BigInt(limit));
    const rows = await this.qq.query(
      `SELECT ${SELECT_COLUMNS} FROM group_msg_table
        WHERE ${conds.join(' AND ')}
        ${order}
        LIMIT ?`,
      params,
    );
    return rows.map(rowToGroupMsg);
  }

  private async nonSyncPlaceholderClause(): Promise<string> {
    // total_seq 同步空壳满足 40011=1, 40012=1, 40009=1 且 40800 IS NULL；
    // WeQ 已删行会改写 40011/40012=(1,1) 但保留原 40800 BLOB，因此必须以 "40800" IS NULL 区分。
    return NOT_GROUP_SYNC_PLACEHOLDER_SQL;
  }

  /**
   * 按「群聊 × 北京自然月（YYYY-MM）」聚合互动强度基础数据。
   * 时间切片严格走列 40050（绝不使用 40058），并严格排除群同步占位空壳
   * （`NOT_GROUP_SYNC_PLACEHOLDER_SQL`）。
   */
  async monthlyGroupTallies(
    opts: { startTime?: number; endTime?: number; senderUid?: string; selfUin?: bigint } = {},
  ): Promise<GroupMonthlyTally[]> {
    const signal = databaseRequestSignal();
    signal?.throwIfAborted();
    const cols = await this.qq.tableColumns('group_msg_table');
    const conditions: string[] = [`"40050" > 0`, VALID_GROUP_PARTITION_SQL];
    if (cols.has('40011') && cols.has('40012') && cols.has('40800')) {
      conditions.push(NOT_GROUP_SYNC_PLACEHOLDER_SQL);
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
    let sentExpr: string;
    const sentParams: SqlValue[] = [];
    if (cols.has('40013')) {
      sentExpr = `"40013" IN (1, 2, 4, 5)`;
    } else if (opts.senderUid) {
      sentExpr = `"40020" = ?`;
      sentParams.push(opts.senderUid);
    } else if (opts.selfUin && opts.selfUin > 0n) {
      sentExpr = `"40033" = ?`;
      sentParams.push(opts.selfUin);
    } else if (cols.has('40040')) {
      sentExpr = `"40040" = 1`;
    } else {
      sentExpr = `0`;
    }
    const rows = await this.qq.query(
      `SELECT "40027",
              strftime('%Y-%m', "40050", 'unixepoch', '+8 hours') AS month,
              COUNT(*) AS total,
              SUM(CASE WHEN ${sentExpr} THEN 1 ELSE 0 END) AS sent,
              COUNT(DISTINCT strftime('%Y-%m-%d', "40050", 'unixepoch', '+8 hours')) AS active_days,
              MIN("40050") AS first_time,
              MAX("40050") AS last_time
       FROM group_msg_table
       WHERE ${conditions.join(' AND ')}
       GROUP BY "40027", month`,
      [...sentParams, ...params],
    );
    const result: GroupMonthlyTally[] = [];
    for (const row of rows) {
      const groupCode = toStr(row[0]).trim();
      const month = toStr(row[1]).trim();
      const total = Number(row[2] ?? 0);
      if (!groupCode || groupCode === '0' || !month || total <= 0) continue;
      const sent = Number(row[3] ?? 0);
      result.push({
        groupCode,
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
   * 按列 40050 读取某群在指定时间窗（如某月）内的消息样本（最新优先，含解码正文），
   * 严格排除群同步占位空壳（`NOT_GROUP_SYNC_PLACEHOLDER_SQL`）。
   */
  async monthMessages(
    groupCode: string,
    opts: { startTime: number; endTime: number; limit?: number },
  ): Promise<GroupMsg[]> {
    const cols = await this.qq.tableColumns('group_msg_table');
    const selectFields = SELECT_COLUMN_NAMES.map((col) => (cols.has(col) ? `"${col}"` : 'NULL'));
    if (cols.has('40013')) {
      selectFields.push('NULL', 'NULL', '"40013"');
    }
    const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 500)));
    const conds: string[] = [`"40027" = ?`, `"40050" >= ?`, `"40050" < ?`, `"40800" IS NOT NULL`];
    if (cols.has('40011') && cols.has('40012') && cols.has('40800')) {
      conds.push(NOT_GROUP_SYNC_PLACEHOLDER_SQL);
    }
    const rows = await this.qq.query(
      `SELECT ${selectFields.join(',')} FROM group_msg_table
        WHERE ${conds.join(' AND ')}
        ORDER BY "40050" DESC, "40001" DESC
        LIMIT ?`,
      [groupCode, BigInt(opts.startTime), BigInt(opts.endTime), BigInt(limit)],
    );
    return rows.map(rowToGroupMsg);
  }

  /** Drop the cached native connection. Call on account switch / shutdown. */
  close(): void {
    this.timeIndex.close();
    this.senderNameIndex?.close();
    this.senderPeriodIndex?.close();
    this.qq.close();
  }
}

/** 原生单次互动扫描的安全行数上限；超出后改走可分块、可取消的逐群扫描，避免卡死 bulk 槽位或超时。 */
const NATIVE_INTERACTION_MAX_ROWS = 1_000_000;
const INTERACTION_SQL_BATCH_SIZE = 2000;
const INTERACTION_MIN_SQL_BATCH_SIZE = 128;
const INTERACTION_FLUSH_ROWS = 4096;

function isQueryExecutionTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes('database_query_execution_timeout');
}

function buildConditionalBodyExpr(
  startTime: number | undefined,
  endTime: number | undefined,
): string {
  const conds = [`"40050" > 0`, `length("40800") > 0`];
  if (startTime !== undefined) conds.push(`"40050" >= ?`);
  if (endTime !== undefined) conds.push(`"40050" < ?`);
  return `CASE WHEN ${conds.join(' AND ')} THEN "40800" END`;
}

function buildConditionalBodyParams(
  startTime: number | undefined,
  endTime: number | undefined,
): SqlValue[] {
  const params: SqlValue[] = [];
  if (startTime !== undefined) params.push(BigInt(startTime));
  if (endTime !== undefined) params.push(BigInt(endTime));
  return params;
}

/** unix 秒所在周的周一 00:00:00+08:00（北京时间），给周序号整数 SQL 做固定锚点。 */
function reportWeekStartSeconds(seconds: number): number {
  const day = Math.floor((seconds + 28800) / 86400);
  const mondayDay = day - ((((day + 3) % 7) + 7) % 7);
  return mondayDay * 86400 - 28800;
}

function rowToGroupMsg(row: SqlRow): GroupMsg {
  const msgType = toBigint(row[8]);
  const subType = toBigint(row[9]);
  const isSyncPlaceholder = row[5] == null && msgType === 1n && subType === 1n;
  const raw40801 = row[10] instanceof Uint8Array ? row[10] : undefined;
  const sendTypeRaw = row.length > 14 && row[14] != null ? Number(toBigint(row[14])) : null;
  const offlineDeviceCluster =
    !isSyncPlaceholder && raw40801 && sendTypeRaw !== null
      ? inferOfflineClientClusterFromBlob(
          'group',
          raw40801,
          Number(msgType),
          Number(subType),
          sendTypeRaw,
        )?.kind
      : undefined;
  const message: GroupMsg = {
    msgId: toBigint(row[0]),
    senderUid: toStr(row[1]),
    targetGroupCode: toStr(row[2]),
    senderUin: toBigint(row[3]),
    sendTime: toBigint(row[4]),
    elements: decodeBody(row[5], row[8], row[9]),
    setEmojiList: decodeEmoji(row[6]),
    msgSeq: toBigint(row[7]),
    msgType,
    subType,
    decoration: decodeDress(row[10]),
    ...(offlineDeviceCluster ? { offlineDeviceCluster } : {}),
    msgRandom: toBigint(row[11]),
    ...(sendTypeRaw !== null ? { sendType: BigInt(sendTypeRaw) } : {}),
    ...(isSyncPlaceholder ? { syncPlaceholder: true } : {}),
  };
  if (row.length > SELECT_COLUMN_NAMES.length) {
    const sender = senderNameAtTime(row[12], row[13]);
    if (sender) message.senderAtTime = sender;
  }
  return message;
}

/** As {@link rowToGroupMsg} but for a `SELECT rowid, …` row (indices shifted +1). */
function rowToGroupMsgWithRowId(row: SqlRow): GroupMsg & { rowId: bigint } {
  return { ...rowToGroupMsg(row.slice(1)), rowId: toBigint(row[0]) };
}
