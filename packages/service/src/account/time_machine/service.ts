/**
 * TimeMachineService — 全局严格只读「时光机」历史模拟后端服务。
 *
 * 红线与性能约束：
 * - 严格只读 `nt_msg.db`、`collection.db`、`profile_info.db`、`group_info.db`，绝不写入或建表/建索引。
 * - 所有时间截断严格基于 `"40050" <= asOfSec`（绝不使用 `"40058"`），绝不泄露 `asOfSec` 之后的未来数据。
 * - 群聊查询统一排除 `VALID_GROUP_PARTITION_SQL` 与 `NOT_GROUP_SYNC_PLACEHOLDER_SQL`（与 `packages/db/src/msg/group.ts` 同口径）。
 * - 所有日期切片严格按北京时间（UTC+8）计算，不受主机本地时区影响。
 * - 按北京自然日缓存 `baseConversations + dayEvents`，同日 24 小时时间轴拖动与回放零重复 SQLite 查询。
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import {
  datalineName,
  isDatalineSelfUid,
  isDatalineUid,
  type MsgDecoration,
  type SetEmojiItem,
} from '@weq/codec';
import { decodeBody, decodeDress, decodeEmoji, type CollectionItem, type QqDb } from '@weq/db';
import type { SqlValue } from '@weq/native';
import type {
  HistoricalAvatar,
  HistoricalSignature,
  ProfilePage,
  QzoneFeed,
  QzoneMsgListResult,
} from '@weqbot/protocol';
import { writeFileAtomic } from '../../common/atomic_write';
import { displayGroupName } from '../../common/display_name';
import { classifyLocalEmptyMessage } from '../../common/empty_message';
import { reportDatabaseRevision } from '../annual_report/cache';
import type { ContactFieldVersionRow } from '../contact_history';
import { toRenderElements } from '../msg_view';
import { elementsPreviewText, renderElementsPreviewText, truncatePreview } from './preview';
import {
  compareMsgIdAsc,
  createConvExclusionSet,
  isConvExcluded,
  projectConversationsAtTime,
  sortTimeMachineConversations,
  timeMachineConvKey,
} from './shared';
import {
  beijingCalendarParts,
  beijingDateKeyFromSec,
  beijingDayRange,
  formatBeijingDateKey,
  formatBeijingDateTime,
  formatBeijingTimeWithSeconds,
  MAX_VALID_SEND_TIME_SECONDS,
  normalizeTimestampToSec,
  parseBeijingDateKey,
} from './time';
import type {
  TimeMachineCollectionItem,
  TimeMachineCollectionPic,
  TimeMachineCollectionsInput,
  TimeMachineCollectionsResponse,
  TimeMachineConvKind,
  TimeMachineConversationItem,
  TimeMachineDayEvent,
  TimeMachineDayTimelineInput,
  TimeMachineDayTimelineResponse,
  TimeMachineDayTimelineSummary,
  TimeMachineFidelity,
  TimeMachineListConversationsInput,
  TimeMachineListConversationsResponse,
  TimeMachineMessageItem,
  TimeMachineMessagesInput,
  TimeMachineMessagesResponse,
  TimeMachineProfileFieldSnapshot,
  TimeMachineProfileObservedChange,
  TimeMachineProfileSnapshotInput,
  TimeMachineProfileSnapshotResponse,
  TimeMachineQzoneInput,
  TimeMachineQzonePost,
  TimeMachineQzoneResponse,
  TimeMachineQzoneStatus,
} from './types';

/** 与 `packages/db/src/msg/group.ts` 完全同口径的群分区与同步占位排除条件。 */
const VALID_GROUP_PARTITION_SQL = `("40027" IS NOT NULL AND CAST("40027" AS TEXT) NOT IN ('', '0'))`;
const NOT_GROUP_SYNC_PLACEHOLDER_SQL = `("40800" IS NOT NULL OR COALESCE("40011", 0) != 1 OR COALESCE("40012", 0) != 1)`;

const DEFAULT_CONV_LIMIT = 200;
const MAX_CONV_LIMIT = 500;
const DEFAULT_DAY_MAX_EVENTS = 4_000;
const MAX_DAY_MAX_EVENTS = 10_000;
const DEFAULT_MSG_LIMIT = 50;
const MAX_MSG_LIMIT = 200;
const DEFAULT_COLLECTION_LIMIT = 100;
const MAX_COLLECTION_LIMIT = 500;
const MAX_COLLECTION_SCAN = 5_000;
const DEFAULT_QZONE_MAX_PAGES = 8;
const MAX_QZONE_MAX_PAGES = 20;
const QZONE_PAGE_SIZE = 20;
const QZONE_TIMELINE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_AVATAR_HISTORY_PAGES = 5;
const MAX_SIGNATURE_HISTORY_PAGES = 10;
const MAX_DAY_CACHE_ENTRIES = 16;
const LIVE_CACHE_TTL_MS = 30_000;

const SELF_PROFILE_CACHE_VERSION = 1;
const QZONE_CACHE_VERSION = 1;

/** 资料历史在线懒缓存源（可选，未在线或未注入时严格降级到本地）。 */
export interface TimeMachineProfileExtrasSource {
  avatarHistory?: (
    before?: number,
  ) => Promise<Pick<ProfilePage<HistoricalAvatar, number>, 'items' | 'hasMore' | 'nextCursor'>>;
  signatureHistory?: (
    uin: string,
    before?: number,
  ) => Promise<Pick<ProfilePage<HistoricalSignature, number>, 'items' | 'hasMore' | 'nextCursor'>>;
}

/** 联系人本地字段历史只读源（兼容 `ContactHistoryService`）。 */
export interface TimeMachineContactHistorySource {
  fieldVersions: (
    entity: string,
    field: string,
    memberUid?: string,
    before?: number,
    limit?: number,
  ) => Promise<{ rows: ContactFieldVersionRow[]; nextBefore: number | null }>;
}

/** 空间只读源（兼容 `WebQueryService` 的 `getQzoneMemories` / `getQzoneMsgList`）。 */
export interface TimeMachineQzoneSource {
  getQzoneMemories?: (
    year: number,
    signal?: AbortSignal,
  ) => Promise<{ feeds: QzoneFeed[]; hasMore?: boolean }>;
  getQzoneMsgList?: (
    targetUin: string,
    pos?: number,
    num?: number,
    captureRaw?: (text: string) => Promise<void>,
    signal?: AbortSignal,
  ) => Promise<QzoneMsgListResult>;
}

export interface TimeMachineServiceOptions {
  /** 只读访问 `nt_msg.db` 的 `QqDb` 句柄。 */
  msgDb: QqDb;
  /** 本地派生缓存目录（用于本人历史头像/签名与空间时间线磁盘缓存，绝不写 QQ 原库）。 */
  cacheDirectory?: string;
  /** 判断当前 QQ 是否处于在线状态（默认 false，纯离线）。 */
  isOnline?: () => boolean;
  /** 可选：本人历史头像/签名在线懒加载源（对应 `ProfileExtrasService`）。 */
  profileExtras?: TimeMachineProfileExtrasSource;
  /** 可选：联系人本地字段变更历史源（对应 `ContactHistoryService`）。 */
  contactHistory?: TimeMachineContactHistorySource;
  /** 可选：QQ 空间在线按需读源（对应 `WebQueryService`）。 */
  qzone?: TimeMachineQzoneSource;
  /** 注入时钟，便于单测确定性验证“今日 MM-DD”与缓存刷新。 */
  now?: () => number;
}

type MsgTableName = 'c2c_msg_table' | 'group_msg_table' | 'dataline_msg_table';

interface TableCapabilities {
  exists: boolean;
  columns: ReadonlySet<string>;
}

interface RawMessageRow {
  kind: TimeMachineConvKind;
  conv: string;
  peerUin: string;
  msgId: string;
  msgSeq: string;
  msgRandom: string;
  clientSeq: string;
  senderUid: string;
  senderUin: string;
  sendTime: number;
  msgType: SqlValue | undefined;
  subType: SqlValue | undefined;
  sendType: number | null;
  recordedDisplay: unknown;
  recordedNick: unknown;
  body: SqlValue | undefined;
  dress: SqlValue | undefined;
  emoji: SqlValue | undefined;
}

interface NameLookup {
  groupNames: Map<string, string>;
  userNames: Map<string, string>;
  userUins: Map<string, string>;
  userAvatars: Map<string, string | null>;
}

interface CachedDayEntry {
  dateKey: string;
  dbRevision?: string;
  savedAt: number;
  baseLimit: number;
  maxEvents: number;
  dayStartSec: number;
  dayEndSec: number;
  baseConversations: TimeMachineConversationItem[];
  events: TimeMachineDayEvent[];
  truncated: boolean;
  summary: TimeMachineDayTimelineSummary;
}

interface CachedAvatarRecord {
  id: string;
  url: string;
  thumbnailUrl: string;
  firstUsedAt: number | null;
  lastUsedAt: number | null;
}

interface CachedSignatureRecord {
  id: string;
  createdAt: number;
  text: string;
  action?: string;
  data?: string;
  location?: string;
}

interface SelfProfileTimelineCacheFile {
  version: typeof SELF_PROFILE_CACHE_VERSION;
  uin: string;
  cachedDateKey: string;
  updatedAt: number;
  avatars: CachedAvatarRecord[];
  signatures: CachedSignatureRecord[];
}

interface QzoneCacheFile {
  version: typeof QZONE_CACHE_VERSION;
  uin: string;
  memoriesByDate: Record<string, { cachedAt: number; posts: TimeMachineQzonePost[] }>;
  msgList: {
    cachedAt: number;
    coveredFromSec: number;
    complete: boolean;
    pagesScanned: number;
    posts: TimeMachineQzonePost[];
  } | null;
}

function recordedSenderName(display: unknown, nickname: unknown): string {
  const card = typeof display === 'string' ? display.trim() : '';
  if (card) return card;
  return typeof nickname === 'string' ? nickname.trim() : '';
}

function colOrNull(columns: ReadonlySet<string>, name: string): string {
  return columns.has(name) ? `"${name}"` : 'NULL';
}

function toBigIntSafe(value: SqlValue | undefined): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return 0n;
}

function groupAvatarUrl(groupCode: string): string | null {
  return /^\d+$/.test(groupCode) ? `https://p.qlogo.cn/gh/${groupCode}/${groupCode}/100` : null;
}

function userAvatarUrl(uin: string, profileAvatar?: string | null): string | null {
  if (uin && /^\d+$/.test(uin) && uin !== '0') {
    return `https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=${uin}`;
  }
  const trimmed = profileAvatar?.trim();
  return trimmed && /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function sanitizeAsOfSec(raw: number): number {
  if (!Number.isFinite(raw) || raw < 0) {
    throw new Error(`无效的目标时间戳：${raw}`);
  }
  return Math.min(MAX_VALID_SEND_TIME_SECONDS, Math.floor(raw));
}

function tableNameForKind(kind: TimeMachineConvKind): MsgTableName {
  if (kind === 'group') return 'group_msg_table';
  if (kind === 'dataline') return 'dataline_msg_table';
  return 'c2c_msg_table';
}

function fileExt(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

function collectionPics(
  pics: readonly { uri?: string; width?: number; height?: number }[] | undefined,
): TimeMachineCollectionPic[] {
  return (pics ?? [])
    .filter((p): p is { uri: string; width?: number; height?: number } => Boolean(p?.uri))
    .map((p) => ({ uri: p.uri, width: p.width ?? 0, height: p.height ?? 0 }));
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function extractTextAndImagesFromHtml(html: string): { text: string; images: string[] } {
  const images: string[] = [];
  const seen = new Set<string>();
  const imgRe = /<img\b[^>]*\b(?:src|data-src)=["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null = imgRe.exec(html);
  while (match !== null) {
    const src = match[1]?.trim();
    if (src && /^https?:\/\//i.test(src) && !seen.has(src)) {
      seen.add(src);
      images.push(src);
    }
    match = imgRe.exec(html);
  }
  const stripped = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: stripped, images };
}

function formatSignatureText(
  item: Pick<CachedSignatureRecord, 'text' | 'action' | 'data'>,
): string {
  return [item.action?.trim(), item.data?.trim(), item.text?.trim()].filter(Boolean).join(' ');
}

function stringifyFieldHistoryValue(value: unknown, allowEmptyString = false): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || allowEmptyString ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return null;
}

function emptySummary(): TimeMachineDayTimelineSummary {
  return {
    totalMessages: 0,
    c2cMessages: 0,
    groupMessages: 0,
    datalineMessages: 0,
    activeConversations: 0,
    hourlyCounts: new Array<number>(24).fill(0),
    quarterHourCounts: new Array<number>(96).fill(0),
  };
}

function buildSummaryFromEvents(
  events: readonly TimeMachineDayEvent[],
  dayStartSec: number,
): TimeMachineDayTimelineSummary {
  const summary = emptySummary();
  const convKeys = new Set<string>();
  for (const ev of events) {
    summary.totalMessages += 1;
    if (ev.kind === 'c2c') summary.c2cMessages += 1;
    else if (ev.kind === 'group') summary.groupMessages += 1;
    else summary.datalineMessages += 1;
    convKeys.add(timeMachineConvKey(ev.kind, ev.conv));
    const offset = Math.max(0, ev.sendTime - dayStartSec);
    const hour = Math.min(23, Math.floor(offset / 3600));
    const slot = Math.min(95, Math.floor(offset / 900));
    summary.hourlyCounts[hour] = (summary.hourlyCounts[hour] ?? 0) + 1;
    summary.quarterHourCounts[slot] = (summary.quarterHourCounts[slot] ?? 0) + 1;
  }
  summary.activeConversations = convKeys.size;
  return summary;
}

export class TimeMachineService {
  private readonly msgDb: QqDb;
  private readonly cacheDir?: string;
  private readonly isOnlineFn: () => boolean;
  private readonly profileExtras?: TimeMachineProfileExtrasSource;
  private readonly contactHistory?: TimeMachineContactHistorySource;
  private readonly qzone?: TimeMachineQzoneSource;
  private readonly now: () => number;

  private readonly capPromises = new Map<MsgTableName, Promise<TableCapabilities>>();
  private readonly dayCache = new Map<string, CachedDayEntry>();
  private selfProfileMemoryCache: SelfProfileTimelineCacheFile | null | undefined;
  private qzoneMemoryCache: QzoneCacheFile | null | undefined;

  constructor(
    private readonly session: AccountSession,
    options: TimeMachineServiceOptions,
  ) {
    this.msgDb = options.msgDb;
    this.cacheDir = options.cacheDirectory;
    this.isOnlineFn = options.isOnline ?? (() => false);
    this.profileExtras = options.profileExtras;
    this.contactHistory = options.contactHistory;
    this.qzone = options.qzone;
    this.now = options.now ?? Date.now;
  }

  clearCache(): void {
    this.dayCache.clear();
    this.selfProfileMemoryCache = undefined;
    this.qzoneMemoryCache = undefined;
  }

  dispose(): void {
    this.clearCache();
    this.capPromises.clear();
  }

  // ---------------------------------------------------------------------------
  // 1. listConversationsAsOf
  // ---------------------------------------------------------------------------

  async listConversationsAsOf(
    input: TimeMachineListConversationsInput,
  ): Promise<TimeMachineListConversationsResponse> {
    const asOfSec = sanitizeAsOfSec(input.asOfSec);
    const limit = clampInt(input.limit, DEFAULT_CONV_LIMIT, 1, MAX_CONV_LIMIT);
    const includeDataline = input.includeDataline ?? true;
    const excluded = createConvExclusionSet(input);
    const dateKey = beijingDateKeyFromSec(asOfSec);
    const { startSec: dayStartSec, endSec: dayEndSec } = beijingDayRange(dateKey);

    const desiredBaseLimit = Math.min(MAX_CONV_LIMIT, limit + Math.min(100, excluded.size));
    const entry = await this.getOrBuildDayCache(dateKey, desiredBaseLimit, DEFAULT_DAY_MAX_EVENTS);

    if (!entry.truncated) {
      const projected = projectConversationsAtTime(entry.baseConversations, entry.events, asOfSec, {
        limit,
        includeDataline,
        hiddenConvs: input.hiddenConvs,
        deletedConvs: input.deletedConvs,
      });
      return {
        asOfSec,
        dateKey,
        dayStartSec,
        dayEndSec,
        conversations: projected.conversations,
        totalConversations: projected.totalConversations,
        totalDayMessages: projected.totalDayMessages,
      };
    }

    // 超大消息日（当日事件超过 maxEvents）：复用基准快照 + 精准 SQLite [dayStartSec, asOfSec] 聚合，保证零误差且零未来泄露
    const byKey = new Map<string, TimeMachineConversationItem>();
    for (const item of entry.baseConversations) {
      if (!includeDataline && item.kind === 'dataline') continue;
      if (isConvExcluded(excluded, item.kind, item.conv)) continue;
      if (item.lastSendTime > asOfSec) continue;
      byKey.set(timeMachineConvKey(item.kind, item.conv), { ...item, dayMessageCount: 0 });
    }

    const kinds: TimeMachineConvKind[] = includeDataline
      ? ['c2c', 'group', 'dataline']
      : ['c2c', 'group'];
    const dayAggs = (
      await Promise.all(
        kinds.map((kind) => this.queryRangeConversationAgg(kind, dayStartSec, asOfSec)),
      )
    ).flat();

    let totalDayMessages = 0;
    const activeEntries: Array<{
      kind: TimeMachineConvKind;
      conv: string;
      count: number;
      lastTime: number;
    }> = [];
    for (const agg of dayAggs) {
      if (isConvExcluded(excluded, agg.kind, agg.conv)) continue;
      totalDayMessages += agg.count;
      activeEntries.push(agg);
    }

    const latestRows = await this.fetchWinningRowsForConvs(
      activeEntries.map((a) => ({ kind: a.kind, conv: a.conv, lastTime: a.lastTime })),
      asOfSec,
    );
    const names = await this.resolveNamesForRows(latestRows);
    const rowByKey = new Map<string, RawMessageRow>();
    for (const row of latestRows) rowByKey.set(timeMachineConvKey(row.kind, row.conv), row);

    for (const agg of activeEntries) {
      const key = timeMachineConvKey(agg.kind, agg.conv);
      const row = rowByKey.get(key);
      if (row) {
        const built = this.rawRowToConversationItem(row, names, agg.count);
        byKey.set(key, built);
      } else {
        const existing = byKey.get(key);
        if (existing) existing.dayMessageCount = agg.count;
      }
    }

    const all = sortTimeMachineConversations([...byKey.values()]);
    return {
      asOfSec,
      dateKey,
      dayStartSec,
      dayEndSec,
      conversations: all.slice(0, limit),
      totalConversations: all.length,
      totalDayMessages,
    };
  }

  // ---------------------------------------------------------------------------
  // 2. getDayTimeline
  // ---------------------------------------------------------------------------

  async getDayTimeline(
    input: TimeMachineDayTimelineInput,
  ): Promise<TimeMachineDayTimelineResponse> {
    if (!parseBeijingDateKey(input.dateKey)) {
      throw new Error(`无效的北京日期格式：${input.dateKey}`);
    }
    const baseLimit = clampInt(input.baseLimit, DEFAULT_CONV_LIMIT, 1, MAX_CONV_LIMIT);
    const maxEvents = clampInt(input.maxEvents, DEFAULT_DAY_MAX_EVENTS, 1, MAX_DAY_MAX_EVENTS);
    const includeDataline = input.includeDataline ?? true;
    const excluded = createConvExclusionSet(input);

    const desiredBaseLimit = Math.min(MAX_CONV_LIMIT, baseLimit + Math.min(100, excluded.size));
    const entry = await this.getOrBuildDayCache(input.dateKey, desiredBaseLimit, maxEvents);

    const hasFilters = !includeDataline || excluded.size > 0;
    const baseConversations = entry.baseConversations
      .filter(
        (item) =>
          (includeDataline || item.kind !== 'dataline') &&
          !isConvExcluded(excluded, item.kind, item.conv),
      )
      .slice(0, baseLimit);

    const filteredEvents = hasFilters
      ? entry.events.filter(
          (ev) =>
            (includeDataline || ev.kind !== 'dataline') &&
            !isConvExcluded(excluded, ev.kind, ev.conv),
        )
      : entry.events;

    const events =
      filteredEvents.length > maxEvents
        ? this.sampleChronologicalEvents(filteredEvents, maxEvents)
        : filteredEvents;
    const truncated = entry.truncated || filteredEvents.length > maxEvents;

    let summary: TimeMachineDayTimelineSummary;
    if (!hasFilters) {
      summary = {
        ...entry.summary,
        hourlyCounts: [...entry.summary.hourlyCounts],
        quarterHourCounts: [...entry.summary.quarterHourCounts],
      };
    } else if (!entry.truncated) {
      summary = buildSummaryFromEvents(filteredEvents, entry.dayStartSec);
    } else {
      summary = await this.queryDaySummaryCounts(
        entry.dayStartSec,
        entry.dayEndSec,
        includeDataline,
        excluded,
      );
    }

    return {
      dateKey: entry.dateKey,
      dayStartSec: entry.dayStartSec,
      dayEndSec: entry.dayEndSec,
      baseConversations,
      events,
      truncated,
      summary,
    };
  }

  // ---------------------------------------------------------------------------
  // 3. getMessagesAsOf
  // ---------------------------------------------------------------------------

  async getMessagesAsOf(input: TimeMachineMessagesInput): Promise<TimeMachineMessagesResponse> {
    const asOfSec = sanitizeAsOfSec(input.asOfSec);
    const limit = clampInt(input.limit, DEFAULT_MSG_LIMIT, 1, MAX_MSG_LIMIT);
    const conv = input.conv.trim();
    if (!conv) {
      return {
        kind: input.kind,
        conv: '',
        asOfSec,
        messages: [],
        hasMore: false,
        nextBeforeSendTime: null,
        nextBeforeMsgId: null,
      };
    }

    const table = tableNameForKind(input.kind);
    const caps = await this.tableCaps(table);
    if (!caps.exists) {
      return {
        kind: input.kind,
        conv,
        asOfSec,
        messages: [],
        hasMore: false,
        nextBeforeSendTime: null,
        nextBeforeMsgId: null,
      };
    }

    const cols = caps.columns;
    const where: string[] = ['"40050" > 0', '"40050" <= ?'];
    const params: SqlValue[] = [BigInt(asOfSec)];

    if (input.kind === 'group') {
      if (!cols.has('40027')) {
        return {
          kind: input.kind,
          conv,
          asOfSec,
          messages: [],
          hasMore: false,
          nextBeforeSendTime: null,
          nextBeforeMsgId: null,
        };
      }
      where.push('"40027" = ?');
      params.push(conv);
      const extra = this.groupExtraWhere(cols);
      if (extra) where.push(`(${extra})`);
    } else {
      if (!cols.has('40021')) {
        return {
          kind: input.kind,
          conv,
          asOfSec,
          messages: [],
          hasMore: false,
          nextBeforeSendTime: null,
          nextBeforeMsgId: null,
        };
      }
      // c2c 优先走 40027 索引分区，缺失映射或列时退回 40021
      const sortNo =
        input.kind === 'c2c' && cols.has('40027')
          ? (this.session.uidMap?.sortNoByUid?.(conv) ?? null)
          : null;
      if (sortNo !== null) {
        where.push('"40027" = ?', '"40021" = ?');
        params.push(sortNo, conv);
      } else {
        where.push('"40021" = ?');
        params.push(conv);
      }
      const extra = this.c2cExtraWhere(cols);
      if (extra) where.push(`(${extra})`);
    }

    if (input.beforeSendTime !== undefined && Number.isFinite(input.beforeSendTime)) {
      const cursorSec = Math.floor(input.beforeSendTime);
      if (
        input.beforeMsgId !== undefined &&
        /^-?\d+$/.test(input.beforeMsgId.trim()) &&
        cols.has('40001')
      ) {
        where.push('("40050" < ? OR ("40050" = ? AND "40001" < ?))');
        params.push(BigInt(cursorSec), BigInt(cursorSec), BigInt(input.beforeMsgId.trim()));
      } else {
        where.push('"40050" < ?');
        params.push(BigInt(cursorSec));
      }
    }

    const orderCol = cols.has('40001') ? '"40001"' : 'rowid';
    const sql = `SELECT ${this.selectMessageColumns(input.kind, cols)}
      FROM ${table}
      WHERE ${where.join(' AND ')}
      ORDER BY "40050" DESC, ${orderCol} DESC
      LIMIT ?`;
    params.push(BigInt(limit + 1));

    const sqlRows = await this.msgDb.query(sql, params);
    const hasMore = sqlRows.length > limit;
    const rawRows = sqlRows
      .slice(0, limit)
      .map((row) => this.mapSqlRowToRawMessage(input.kind, row))
      .reverse();

    const names = await this.resolveNamesForRows(rawRows);
    const messages = rawRows.map((row) => this.rawRowToMessageItem(row, names));

    const oldest = messages[0];
    return {
      kind: input.kind,
      conv,
      asOfSec,
      messages,
      hasMore,
      nextBeforeSendTime: hasMore && oldest ? oldest.sendTime : null,
      nextBeforeMsgId: hasMore && oldest ? oldest.msgId : null,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. getCollectionsAsOf
  // ---------------------------------------------------------------------------

  async getCollectionsAsOf(
    input: TimeMachineCollectionsInput,
  ): Promise<TimeMachineCollectionsResponse> {
    const asOfSec = sanitizeAsOfSec(input.asOfSec);
    const limit = clampInt(input.limit, DEFAULT_COLLECTION_LIMIT, 1, MAX_COLLECTION_LIMIT);
    const offset = clampInt(input.offset, 0, 0, MAX_COLLECTION_SCAN);

    const collectionDb = this.session.collection;
    if (!collectionDb) {
      return { asOfSec, items: [], total: 0, hasMore: false, available: false };
    }

    let available = false;
    try {
      available = await collectionDb.hasLocalList();
    } catch {
      available = false;
    }
    if (!available) {
      return { asOfSec, items: [], total: 0, hasMore: false, available: false };
    }

    const collected: Array<{
      item: CollectionItem;
      createSec: number;
      collectSec: number;
      effectiveSec: number;
    }> = [];
    const batchSize = 200;
    for (let cursor = 0; cursor < MAX_COLLECTION_SCAN; cursor += batchSize) {
      let rows: CollectionItem[];
      try {
        rows = await collectionDb.listAll(batchSize, cursor);
      } catch {
        break;
      }
      if (rows.length === 0) break;
      for (const item of rows) {
        const createSec = normalizeTimestampToSec(item.createTime);
        const collectSec = normalizeTimestampToSec(item.collectTime);
        const effectiveSec = collectSec > 0 ? collectSec : createSec;
        if (effectiveSec <= 0 || effectiveSec > asOfSec) continue;
        collected.push({ item, createSec, collectSec, effectiveSec });
      }
      if (rows.length < batchSize) break;
    }

    collected.sort(
      (a, b) => b.effectiveSec - a.effectiveSec || a.item.cid.localeCompare(b.item.cid),
    );

    const total = collected.length;
    const page = collected.slice(offset, offset + limit);
    const hasMore = offset + page.length < total;

    const authorUids = page.map((entry) => entry.item.author?.uid?.trim() ?? '').filter(Boolean);
    const groupCodes = page
      .map((entry) =>
        entry.item.author?.groupId && entry.item.author.groupId > 0n
          ? String(entry.item.author.groupId)
          : '',
      )
      .filter(Boolean);
    const names = await this.resolveNames(groupCodes, authorUids);

    const items = page.map(({ item, createSec, collectSec, effectiveSec }) =>
      this.toTimeMachineCollectionItem(item, createSec, collectSec, effectiveSec, names),
    );

    return {
      asOfSec,
      items,
      total,
      hasMore,
      available: true,
    };
  }

  // ---------------------------------------------------------------------------
  // 5. getProfileSnapshotAsOf
  // ---------------------------------------------------------------------------

  async getProfileSnapshotAsOf(
    input: TimeMachineProfileSnapshotInput,
  ): Promise<TimeMachineProfileSnapshotResponse> {
    const asOfSec = sanitizeAsOfSec(input.asOfSec);
    const dateKey = beijingDateKeyFromSec(asOfSec);
    const selfUin = String(this.session.context.uin ?? '');
    const selfUid = this.session.selfUid ?? '';
    const requestedUin = input.targetUin?.trim() || '';
    const requestedUid = input.targetUid?.trim() || '';
    const isSelf =
      (!requestedUin && !requestedUid) ||
      (Boolean(requestedUin) && requestedUin === selfUin) ||
      (Boolean(requestedUid) && Boolean(selfUid) && requestedUid === selfUid);

    let targetUin = isSelf ? selfUin : requestedUin;
    let targetUid = isSelf ? selfUid : requestedUid;

    if (!targetUid && targetUin && /^\d+$/.test(targetUin)) {
      try {
        targetUid = this.session.uidMap?.uidByUin?.(BigInt(targetUin)) ?? '';
      } catch {
        /* ignore */
      }
    }
    if (!targetUin && targetUid) {
      try {
        const uin = this.session.uidMap?.uinByUid?.(targetUid);
        if (uin && uin > 0n) targetUin = String(uin);
      } catch {
        /* ignore */
      }
    }

    const currentProfile = await this.readCurrentLocalProfile(targetUid, targetUin);
    if (!targetUid && currentProfile?.uid) targetUid = currentProfile.uid;
    if (!targetUin && currentProfile?.uin && currentProfile.uin > 0n) {
      targetUin = String(currentProfile.uin);
    }

    const contactEntities = this.contactEntitiesFor(targetUid, targetUin);
    const [nickObs, remarkObs, sigObs, avatarObs] = await Promise.all([
      this.readHistoricalFieldBefore(contactEntities, 'nick', asOfSec),
      this.readHistoricalFieldBefore(contactEntities, 'remark', asOfSec),
      this.readHistoricalFieldBefore(contactEntities, 'signature', asOfSec),
      this.readHistoricalFieldBefore(contactEntities, 'avatar', asOfSec),
    ]);

    const observedChanges: TimeMachineProfileObservedChange[] = [];
    for (const [field, obs] of [
      ['nick', nickObs],
      ['remark', remarkObs],
      ['signature', sigObs],
      ['avatar', avatarObs],
    ] as const) {
      if (obs) observedChanges.push({ field, value: obs.value, observedAt: obs.observedAt });
    }
    observedChanges.sort((a, b) => b.observedAt - a.observedAt);

    if (isSelf) {
      const todayParts = beijingCalendarParts(this.now());
      const todayDateKey = formatBeijingDateKey(todayParts.year, todayParts.month, todayParts.day);
      let cache = await this.readSelfProfileCache(selfUin);
      let refreshedOnline = false;

      if (
        input.allowOnlineCache &&
        this.isOnlineFn() &&
        this.profileExtras &&
        cache?.cachedDateKey !== todayDateKey
      ) {
        const refreshed = await this.refreshSelfProfileCache(selfUin, todayDateKey, cache);
        if (refreshed) {
          cache = refreshed;
          refreshedOnline = true;
        }
      }

      const avatarSnap = this.resolveSelfAvatarAt(
        asOfSec,
        cache,
        avatarObs,
        currentProfile?.avatarUrl ?? null,
        targetUin,
      );
      const signatureSnap = this.resolveSelfSignatureAt(
        asOfSec,
        cache,
        sigObs,
        currentProfile?.signature ?? null,
        currentProfile?.sigUpdateTime ?? 0,
      );
      const nickSnap = this.resolveFieldWithFallback(
        nickObs,
        currentProfile?.nick?.trim() || null,
        '来自本地资料变更历史记录',
        '未记录该时间点的昵称变更，暂显示当前资料',
        '暂无昵称记录',
      );
      const remarkSnap: TimeMachineProfileFieldSnapshot<string> = {
        value: null,
        fidelity: 'unavailable',
        recordedAt: null,
        note: '本人资料无备注字段',
      };

      const overall = this.combineFidelity(
        [avatarSnap, signatureSnap, nickSnap],
        true,
        Boolean(cache && (cache.avatars.length > 0 || cache.signatures.length > 0)),
      );

      return {
        asOfSec,
        dateKey,
        isSelf: true,
        targetUin,
        targetUid,
        fidelity: overall.fidelity,
        note: overall.note,
        nick: nickSnap,
        remark: remarkSnap,
        avatarUrl: avatarSnap,
        signature: signatureSnap,
        observedChanges,
        cacheStatus: {
          avatarTimelineCached: Boolean(cache && cache.avatars.length > 0),
          signatureTimelineCached: Boolean(cache && cache.signatures.length > 0),
          refreshedOnline,
        },
      };
    }

    // 联系人历史快照：严格基于本地 contact_field_history，不伪造未记录历史
    const nickSnap = this.resolveFieldWithFallback(
      nickObs,
      currentProfile?.nick?.trim() || null,
      '来自本地联系人历史变更记录',
      '早于本地联系人变更记录起点，暂显示当前昵称',
      '暂无该联系人昵称记录',
    );
    const remarkSnap = this.resolveFieldWithFallback(
      remarkObs,
      currentProfile?.remark?.trim() || null,
      '来自本地联系人历史变更记录',
      '早于本地联系人变更记录起点，暂显示当前备注',
      '该联系人暂无备注记录',
    );
    const currentAvatar = userAvatarUrl(targetUin, currentProfile?.avatarUrl ?? null);
    const avatarSnap = this.resolveFieldWithFallback(
      avatarObs,
      currentAvatar,
      '来自本地联系人历史头像记录',
      '早于本地联系人变更记录起点，暂显示当前头像',
      '暂无该联系人头像记录',
    );

    let signatureSnap: TimeMachineProfileFieldSnapshot<string>;
    if (sigObs) {
      signatureSnap = {
        value: sigObs.value,
        fidelity: 'exact',
        recordedAt: sigObs.observedAt,
        note: '来自本地联系人历史签名记录',
      };
    } else if (
      currentProfile &&
      currentProfile.sigUpdateTime > 0 &&
      normalizeTimestampToSec(currentProfile.sigUpdateTime) <= asOfSec &&
      currentProfile.signature.trim()
    ) {
      signatureSnap = {
        value: currentProfile.signature.trim(),
        fidelity: 'exact',
        recordedAt: normalizeTimestampToSec(currentProfile.sigUpdateTime),
        note: '依据本地资料签名更新时间匹配',
      };
    } else {
      signatureSnap = {
        value: null,
        fidelity: 'unavailable',
        recordedAt: null,
        note: '未记录该时间点之前的个性签名，不以当前签名替代',
      };
    }

    const overall = this.combineFidelity(
      [nickSnap, remarkSnap, avatarSnap, signatureSnap],
      false,
      false,
    );

    return {
      asOfSec,
      dateKey,
      isSelf: false,
      targetUin,
      targetUid,
      fidelity: overall.fidelity,
      note: overall.note,
      nick: nickSnap,
      remark: remarkSnap,
      avatarUrl: avatarSnap,
      signature: signatureSnap,
      observedChanges,
    };
  }

  // ---------------------------------------------------------------------------
  // 6. getQzoneAsOf
  // ---------------------------------------------------------------------------

  async getQzoneAsOf(input: TimeMachineQzoneInput): Promise<TimeMachineQzoneResponse> {
    const parsed = parseBeijingDateKey(input.dateKey);
    if (!parsed) {
      throw new Error(`无效的北京日期格式：${input.dateKey}`);
    }
    const { startSec: dayStartSec, endSec: dayEndSec } = beijingDayRange(input.dateKey);
    const selfUin = String(this.session.context.uin ?? '');
    const maxPages = clampInt(input.maxPages, DEFAULT_QZONE_MAX_PAGES, 1, MAX_QZONE_MAX_PAGES);
    const nowMs = this.now();

    const cache = await this.readQzoneCache(selfUin);

    // 1. 优先命中按日期缓存（例如那年今日空间回顾缓存）
    const cachedMemoryDay = cache.memoriesByDate[input.dateKey];
    if (cachedMemoryDay) {
      const posts = this.filterPostsStrictlyInDay(
        cachedMemoryDay.posts,
        dayStartSec,
        dayEndSec,
        'cache',
      );
      return {
        dateKey: input.dateKey,
        status: posts.length > 0 ? 'loaded' : 'empty',
        note: posts.length > 0 ? '来自本地空间缓存' : '本地缓存显示该日无空间动态',
        posts,
        fromCache: true,
      };
    }

    // 2. 命中本地 msglist 时间线缓存（仅当缓存已完整或覆盖至 dayStartSec 之前）
    const cachedMsgList = cache.msgList;
    if (
      cachedMsgList &&
      (cachedMsgList.complete ||
        (cachedMsgList.coveredFromSec > 0 && cachedMsgList.coveredFromSec <= dayStartSec))
    ) {
      const posts = this.filterPostsStrictlyInDay(
        cachedMsgList.posts,
        dayStartSec,
        dayEndSec,
        'cache',
      );
      return {
        dateKey: input.dateKey,
        status: posts.length > 0 ? 'loaded' : 'empty',
        note: posts.length > 0 ? '来自本地空间时间线缓存' : '该日没有发表过空间说说',
        posts,
        fromCache: true,
        scannedThroughSec: cachedMsgList.coveredFromSec || null,
        pagesScanned: cachedMsgList.pagesScanned,
      };
    }

    // 3. 本地未覆盖：未允许在线或当前离线/无能力时如实返回 offline
    if (!input.allowOnline || !this.isOnlineFn() || !this.qzone) {
      return {
        dateKey: input.dateKey,
        status: 'offline',
        note: !input.allowOnline
          ? '本地暂无该日空间缓存，可在线按需查询'
          : '当前 QQ 未在线，无法拉取该日空间动态',
        posts: [],
        fromCache: false,
        scannedThroughSec: cachedMsgList?.coveredFromSec || null,
      };
    }

    // 4. 在线分支 A：若目标日期的 MM-DD 恰好是今天（北京日期）且为往年，优先走 getQzoneMemories(year)
    const today = beijingCalendarParts(nowMs);
    if (
      parsed.month === today.month &&
      parsed.day === today.day &&
      parsed.year < today.year &&
      this.qzone.getQzoneMemories
    ) {
      try {
        const result = await this.qzone.getQzoneMemories(parsed.year);
        const mapped = (result.feeds ?? [])
          .map((feed) => this.qzoneFeedToPost(feed, 'memories'))
          .filter((post) => post.time >= dayStartSec && post.time < dayEndSec)
          .sort((a, b) => a.time - b.time || a.tid.localeCompare(b.tid));
        cache.memoriesByDate[input.dateKey] = { cachedAt: nowMs, posts: mapped };
        await this.writeQzoneCache(cache);
        return {
          dateKey: input.dateKey,
          status: mapped.length > 0 ? 'loaded' : 'empty',
          note: mapped.length > 0 ? '来自 QQ 空间「那年今日」回顾' : '该日空间回顾暂无动态',
          posts: mapped,
          fromCache: false,
        };
      } catch {
        // 回顾接口失败时继续尝试受限 msglist 分页，或最终诚实返回 offline
      }
    }

    // 5. 在线分支 B：受限翻页 getQzoneMsgList（严格 maxPages 封顶，永不挂死）
    if (!this.qzone.getQzoneMsgList) {
      return {
        dateKey: input.dateKey,
        status: 'offline',
        note: '当前未提供空间说说列表在线能力',
        posts: [],
        fromCache: false,
      };
    }

    const canResume =
      cachedMsgList !== null &&
      nowMs - cachedMsgList.cachedAt < QZONE_TIMELINE_TTL_MS &&
      !cachedMsgList.complete;
    const byTid = new Map<string, TimeMachineQzonePost>();
    if (canResume && cachedMsgList) {
      for (const post of cachedMsgList.posts) byTid.set(post.tid, post);
    }

    let pos = canResume && cachedMsgList ? cachedMsgList.posts.length : 0;
    let coveredFromSec = canResume && cachedMsgList ? cachedMsgList.coveredFromSec : 0;
    let complete = false;
    let pagesScanned = 0;

    try {
      while (pagesScanned < maxPages) {
        const page = await this.qzone.getQzoneMsgList(selfUin, pos, QZONE_PAGE_SIZE);
        pagesScanned += 1;
        const ownerName = page.owner?.nickname?.trim() || '';
        const list = page.list ?? [];
        if (list.length === 0) {
          complete = true;
          break;
        }

        let pageOldestSec = 0;
        for (const emotion of list) {
          const post = this.qzoneEmotionToPost(emotion, selfUin, ownerName);
          if (post.tid) byTid.set(post.tid, post);
          if (post.time > 0 && (pageOldestSec === 0 || post.time < pageOldestSec)) {
            pageOldestSec = post.time;
          }
        }
        if (pageOldestSec > 0 && (coveredFromSec === 0 || pageOldestSec < coveredFromSec)) {
          coveredFromSec = pageOldestSec;
        }

        pos += list.length;
        if (list.length < QZONE_PAGE_SIZE || (page.totalKnown && pos >= page.total)) {
          complete = true;
          break;
        }
        if (coveredFromSec > 0 && coveredFromSec < dayStartSec) {
          break;
        }
      }
    } catch {
      return {
        dateKey: input.dateKey,
        status: 'offline',
        note: '读取 QQ 空间动态失败，请确认登录态或稍后再试',
        posts: [],
        fromCache: false,
        scannedThroughSec: coveredFromSec || null,
        pagesScanned,
      };
    }

    const mergedPosts = [...byTid.values()].sort(
      (a, b) => b.time - a.time || a.tid.localeCompare(b.tid),
    );
    cache.msgList = {
      cachedAt: nowMs,
      coveredFromSec,
      complete,
      pagesScanned: (canResume && cachedMsgList ? cachedMsgList.pagesScanned : 0) + pagesScanned,
      posts: mergedPosts,
    };
    await this.writeQzoneCache(cache);

    const matched = this.filterPostsStrictlyInDay(mergedPosts, dayStartSec, dayEndSec, 'msglist');
    let status: TimeMachineQzoneStatus;
    let note: string;
    if (matched.length > 0) {
      status = 'loaded';
      note = `已从空间说说中找到 ${matched.length} 条当日动态`;
    } else if (complete || (coveredFromSec > 0 && coveredFromSec <= dayStartSec)) {
      status = 'empty';
      note = '该日没有发表过空间说说';
    } else {
      status = 'out_of_range';
      note = `已向历史翻阅 ${cache.msgList.pagesScanned} 页空间说说，仍早于当前覆盖窗口`;
    }

    return {
      dateKey: input.dateKey,
      status,
      note,
      posts: matched,
      fromCache: false,
      scannedThroughSec: coveredFromSec || null,
      pagesScanned,
    };
  }

  // ---------------------------------------------------------------------------
  // Day cache & SQLite query helpers
  // ---------------------------------------------------------------------------

  private async tableCaps(table: MsgTableName): Promise<TableCapabilities> {
    const existing = this.capPromises.get(table);
    if (existing) return existing;
    const promise = (async (): Promise<TableCapabilities> => {
      const exists = await this.msgDb.hasTable(table);
      if (!exists) return { exists: false, columns: new Set() };
      const columns = await this.msgDb.tableColumns(table);
      return { exists: columns.has('40050'), columns };
    })().catch((error: unknown) => {
      this.capPromises.delete(table);
      throw error;
    });
    this.capPromises.set(table, promise);
    return promise;
  }

  private c2cExtraWhere(columns: ReadonlySet<string>): string {
    const parts: string[] = [];
    if (columns.has('40021')) parts.push(`"40021" IS NOT NULL AND "40021" != ''`);
    if (columns.has('40011') && columns.has('40012') && columns.has('40800')) {
      parts.push(NOT_GROUP_SYNC_PLACEHOLDER_SQL);
    }
    return parts.join(' AND ');
  }

  private groupExtraWhere(columns: ReadonlySet<string>): string {
    const parts: string[] = [];
    if (columns.has('40027')) parts.push(VALID_GROUP_PARTITION_SQL);
    if (columns.has('40011') && columns.has('40012') && columns.has('40800')) {
      parts.push(NOT_GROUP_SYNC_PLACEHOLDER_SQL);
    }
    return parts.join(' AND ');
  }

  private extraWhereForKind(kind: TimeMachineConvKind, columns: ReadonlySet<string>): string {
    return kind === 'group' ? this.groupExtraWhere(columns) : this.c2cExtraWhere(columns);
  }

  private selectMessageColumns(kind: TimeMachineConvKind, cols: ReadonlySet<string>): string {
    const convExpr = kind === 'group' ? `CAST("40027" AS TEXT)` : `"40021"`;
    const peerUinExpr = kind === 'group' ? `CAST("40027" AS TEXT)` : colOrNull(cols, '40030');
    return [
      colOrNull(cols, '40001'),
      colOrNull(cols, '40003'),
      colOrNull(cols, '40002'),
      colOrNull(cols, '40005'),
      convExpr,
      peerUinExpr,
      colOrNull(cols, '40020'),
      colOrNull(cols, '40033'),
      '"40050"',
      colOrNull(cols, '40011'),
      colOrNull(cols, '40012'),
      colOrNull(cols, '40013'),
      colOrNull(cols, '40090'),
      colOrNull(cols, '40093'),
      colOrNull(cols, '40800'),
      colOrNull(cols, '40801'),
      colOrNull(cols, '40062'),
    ].join(',');
  }

  private mapSqlRowToRawMessage(
    kind: TimeMachineConvKind,
    row: readonly SqlValue[],
  ): RawMessageRow {
    return {
      kind,
      msgId: row[0] == null ? '' : String(row[0]),
      msgSeq: row[1] == null ? '0' : String(row[1]),
      msgRandom: row[2] == null ? '0' : String(row[2]),
      clientSeq: row[3] == null || String(row[3]) === '0' ? '' : String(row[3]),
      conv: String(row[4] ?? ''),
      peerUin: row[5] == null || String(row[5]) === '0' ? '' : String(row[5]),
      senderUid: row[6] == null ? '' : String(row[6]),
      senderUin: row[7] == null || String(row[7]) === '0' ? '' : String(row[7]),
      sendTime: Number(row[8] ?? 0),
      msgType: row[9],
      subType: row[10],
      sendType: row[11] == null ? null : Number(row[11]),
      recordedDisplay: row[12],
      recordedNick: row[13],
      body: row[14],
      dress: row[15],
      emoji: row[16],
    };
  }

  private async getOrBuildDayCache(
    dateKey: string,
    baseLimit: number,
    maxEvents: number,
  ): Promise<CachedDayEntry> {
    const dbRevision = reportDatabaseRevision(this.session.msgDbPath);
    const nowMs = this.now();
    const cached = this.dayCache.get(dateKey);
    if (cached) {
      const revisionOk = dbRevision
        ? cached.dbRevision === dbRevision
        : nowMs - cached.savedAt < LIVE_CACHE_TTL_MS;
      const baseOk =
        cached.baseLimit >= baseLimit || cached.baseConversations.length < cached.baseLimit;
      const eventsOk = !cached.truncated || cached.maxEvents >= maxEvents;
      if (revisionOk && baseOk && eventsOk) {
        // LRU refresh
        this.dayCache.delete(dateKey);
        this.dayCache.set(dateKey, cached);
        return cached;
      }
    }

    const { startSec: dayStartSec, endSec: dayEndSec } = beijingDayRange(dateKey);
    const effectiveBaseLimit = Math.max(baseLimit, DEFAULT_CONV_LIMIT);
    const effectiveMaxEvents = Math.max(maxEvents, DEFAULT_DAY_MAX_EVENTS);

    const [baseConversations, summary] = await Promise.all([
      dayStartSec > 1
        ? this.queryBaseConversations(dayStartSec - 1, effectiveBaseLimit)
        : Promise.resolve([]),
      this.queryDaySummaryCounts(dayStartSec, dayEndSec, true, new Set()),
    ]);

    let truncated = false;
    let rawDayRows: RawMessageRow[] = [];

    if (summary.totalMessages > 0) {
      if (summary.totalMessages <= effectiveMaxEvents) {
        const [c2cRows, groupRows, datalineRows] = await Promise.all([
          this.queryDayRows('c2c', dayStartSec, dayEndSec, effectiveMaxEvents),
          this.queryDayRows('group', dayStartSec, dayEndSec, effectiveMaxEvents),
          this.queryDayRows('dataline', dayStartSec, dayEndSec, effectiveMaxEvents),
        ]);
        rawDayRows = [...c2cRows, ...groupRows, ...datalineRows];
      } else {
        truncated = true;
        rawDayRows = await this.queryStratifiedDayRows(
          dayStartSec,
          dayEndSec,
          summary,
          effectiveMaxEvents,
        );
      }
      rawDayRows.sort((a, b) => a.sendTime - b.sendTime || compareMsgIdAsc(a.msgId, b.msgId));
      if (rawDayRows.length > effectiveMaxEvents) {
        truncated = true;
        rawDayRows = this.sampleChronologicalRows(rawDayRows, effectiveMaxEvents);
      }
    }

    const names = await this.resolveNamesForRows(rawDayRows);
    const events = rawDayRows.map((row) => this.rawRowToDayEvent(row, names));

    const entry: CachedDayEntry = {
      dateKey,
      dbRevision,
      savedAt: nowMs,
      baseLimit: effectiveBaseLimit,
      maxEvents: effectiveMaxEvents,
      dayStartSec,
      dayEndSec,
      baseConversations,
      events,
      truncated,
      summary,
    };

    this.dayCache.set(dateKey, entry);
    if (this.dayCache.size > MAX_DAY_CACHE_ENTRIES) {
      const oldestKey = this.dayCache.keys().next().value;
      if (oldestKey !== undefined) this.dayCache.delete(oldestKey);
    }
    return entry;
  }

  private async queryBaseConversations(
    cutoffSec: number,
    limit: number,
  ): Promise<TimeMachineConversationItem[]> {
    const kinds: TimeMachineConvKind[] = ['c2c', 'group', 'dataline'];
    const candidates = (
      await Promise.all(kinds.map((kind) => this.queryTopConversationTimes(kind, cutoffSec, limit)))
    )
      .flat()
      .sort((a, b) => b.lastTime - a.lastTime || a.conv.localeCompare(b.conv))
      .slice(0, limit);

    if (candidates.length === 0) return [];

    const winningRows = await this.fetchWinningRowsForConvs(candidates, cutoffSec);
    const names = await this.resolveNamesForRows(winningRows);
    const items = winningRows.map((row) => this.rawRowToConversationItem(row, names, 0));
    return sortTimeMachineConversations(items);
  }

  private async queryTopConversationTimes(
    kind: TimeMachineConvKind,
    cutoffSec: number,
    limit: number,
  ): Promise<Array<{ kind: TimeMachineConvKind; conv: string; lastTime: number }>> {
    const table = tableNameForKind(kind);
    const caps = await this.tableCaps(table);
    if (!caps.exists) return [];
    const convCol = kind === 'group' ? '40027' : '40021';
    if (!caps.columns.has(convCol)) return [];
    const extra = this.extraWhereForKind(kind, caps.columns);
    const convExpr = kind === 'group' ? `CAST("40027" AS TEXT)` : `"40021"`;

    const rows = await this.msgDb.query(
      `SELECT ${convExpr} AS conv, MAX("40050") AS last_time
       FROM ${table}
       WHERE "40050" > 0 AND "40050" <= ?${extra ? ` AND (${extra})` : ''}
       GROUP BY "${convCol}"
       ORDER BY last_time DESC
       LIMIT ?`,
      [BigInt(cutoffSec), BigInt(limit)],
    );

    const out: Array<{ kind: TimeMachineConvKind; conv: string; lastTime: number }> = [];
    for (const row of rows) {
      const conv = String(row[0] ?? '').trim();
      const lastTime = Number(row[1] ?? 0);
      if (conv && lastTime > 0 && lastTime <= cutoffSec) {
        out.push({ kind, conv, lastTime });
      }
    }
    return out;
  }

  private async queryRangeConversationAgg(
    kind: TimeMachineConvKind,
    startSec: number,
    endInclusiveSec: number,
  ): Promise<Array<{ kind: TimeMachineConvKind; conv: string; count: number; lastTime: number }>> {
    const table = tableNameForKind(kind);
    const caps = await this.tableCaps(table);
    if (!caps.exists) return [];
    const convCol = kind === 'group' ? '40027' : '40021';
    if (!caps.columns.has(convCol)) return [];
    const extra = this.extraWhereForKind(kind, caps.columns);
    const convExpr = kind === 'group' ? `CAST("40027" AS TEXT)` : `"40021"`;

    const rows = await this.msgDb.query(
      `SELECT ${convExpr} AS conv, COUNT(*) AS cnt, MAX("40050") AS last_time
       FROM ${table}
       WHERE "40050" >= ? AND "40050" <= ?${extra ? ` AND (${extra})` : ''}
       GROUP BY "${convCol}"`,
      [BigInt(startSec), BigInt(endInclusiveSec)],
    );

    const out: Array<{ kind: TimeMachineConvKind; conv: string; count: number; lastTime: number }> =
      [];
    for (const row of rows) {
      const conv = String(row[0] ?? '').trim();
      const count = Number(row[1] ?? 0);
      const lastTime = Number(row[2] ?? 0);
      if (conv && count > 0 && lastTime <= endInclusiveSec) {
        out.push({ kind, conv, count, lastTime });
      }
    }
    return out;
  }

  private async fetchWinningRowsForConvs(
    targets: ReadonlyArray<{ kind: TimeMachineConvKind; conv: string; lastTime: number }>,
    maxCutoffSec: number,
  ): Promise<RawMessageRow[]> {
    const out: RawMessageRow[] = [];
    for (const target of targets) {
      const table = tableNameForKind(target.kind);
      const caps = await this.tableCaps(table);
      if (!caps.exists) continue;
      const cols = caps.columns;
      const extra = this.extraWhereForKind(target.kind, cols);
      const orderCol = cols.has('40001') ? '"40001"' : 'rowid';
      const where: string[] = ['"40050" = ?', '"40050" <= ?'];
      const params: SqlValue[] = [BigInt(target.lastTime), BigInt(maxCutoffSec)];

      if (target.kind === 'group') {
        where.push('"40027" = ?');
        params.push(target.conv);
      } else {
        const sortNo =
          target.kind === 'c2c' && cols.has('40027')
            ? (this.session.uidMap?.sortNoByUid?.(target.conv) ?? null)
            : null;
        if (sortNo !== null) {
          where.push('"40027" = ?', '"40021" = ?');
          params.push(sortNo, target.conv);
        } else {
          where.push('"40021" = ?');
          params.push(target.conv);
        }
      }
      if (extra) where.push(`(${extra})`);

      const rows = await this.msgDb.query(
        `SELECT ${this.selectMessageColumns(target.kind, cols)}
         FROM ${table}
         WHERE ${where.join(' AND ')}
         ORDER BY ${orderCol} DESC
         LIMIT 1`,
        params,
      );
      if (rows[0]) {
        out.push(this.mapSqlRowToRawMessage(target.kind, rows[0]));
      }
    }
    return out;
  }

  private async queryDaySummaryCounts(
    dayStartSec: number,
    dayEndSec: number,
    includeDataline: boolean,
    excluded: ReadonlySet<string>,
  ): Promise<TimeMachineDayTimelineSummary> {
    const summary = emptySummary();
    const kinds: TimeMachineConvKind[] = includeDataline
      ? ['c2c', 'group', 'dataline']
      : ['c2c', 'group'];
    const activeConvs = new Set<string>();

    await Promise.all(
      kinds.map(async (kind) => {
        const table = tableNameForKind(kind);
        const caps = await this.tableCaps(table);
        if (!caps.exists) return;
        const convCol = kind === 'group' ? '40027' : '40021';
        if (!caps.columns.has(convCol)) return;
        const extra = this.extraWhereForKind(kind, caps.columns);
        const convExpr = kind === 'group' ? `CAST("40027" AS TEXT)` : `"40021"`;

        if (excluded.size === 0) {
          const [slotRows, convRows] = await Promise.all([
            this.msgDb.query(
              `SELECT CAST(("40050" - ?) / 900 AS INTEGER) AS slot, COUNT(*) AS cnt
               FROM ${table}
               WHERE "40050" >= ? AND "40050" < ?${extra ? ` AND (${extra})` : ''}
               GROUP BY slot`,
              [BigInt(dayStartSec), BigInt(dayStartSec), BigInt(dayEndSec)],
            ),
            this.msgDb.query(
              `SELECT DISTINCT ${convExpr}
               FROM ${table}
               WHERE "40050" >= ? AND "40050" < ?${extra ? ` AND (${extra})` : ''}`,
              [BigInt(dayStartSec), BigInt(dayEndSec)],
            ),
          ]);
          for (const row of slotRows) {
            const slot = Math.max(0, Math.min(95, Number(row[0] ?? 0)));
            const cnt = Number(row[1] ?? 0);
            if (cnt <= 0) continue;
            const hour = Math.min(23, Math.floor(slot / 4));
            summary.quarterHourCounts[slot] = (summary.quarterHourCounts[slot] ?? 0) + cnt;
            summary.hourlyCounts[hour] = (summary.hourlyCounts[hour] ?? 0) + cnt;
            summary.totalMessages += cnt;
            if (kind === 'c2c') summary.c2cMessages += cnt;
            else if (kind === 'group') summary.groupMessages += cnt;
            else summary.datalineMessages += cnt;
          }
          for (const row of convRows) {
            const conv = String(row[0] ?? '').trim();
            if (conv) activeConvs.add(timeMachineConvKey(kind, conv));
          }
        } else {
          const rows = await this.msgDb.query(
            `SELECT ${convExpr}, CAST(("40050" - ?) / 900 AS INTEGER) AS slot, COUNT(*) AS cnt
             FROM ${table}
             WHERE "40050" >= ? AND "40050" < ?${extra ? ` AND (${extra})` : ''}
             GROUP BY "${convCol}", slot`,
            [BigInt(dayStartSec), BigInt(dayStartSec), BigInt(dayEndSec)],
          );
          for (const row of rows) {
            const conv = String(row[0] ?? '').trim();
            if (!conv || isConvExcluded(excluded, kind, conv)) continue;
            const slot = Math.max(0, Math.min(95, Number(row[1] ?? 0)));
            const cnt = Number(row[2] ?? 0);
            if (cnt <= 0) continue;
            activeConvs.add(timeMachineConvKey(kind, conv));
            const hour = Math.min(23, Math.floor(slot / 4));
            summary.quarterHourCounts[slot] = (summary.quarterHourCounts[slot] ?? 0) + cnt;
            summary.hourlyCounts[hour] = (summary.hourlyCounts[hour] ?? 0) + cnt;
            summary.totalMessages += cnt;
            if (kind === 'c2c') summary.c2cMessages += cnt;
            else if (kind === 'group') summary.groupMessages += cnt;
            else summary.datalineMessages += cnt;
          }
        }
      }),
    );

    summary.activeConversations = activeConvs.size;
    return summary;
  }

  private async queryDayRows(
    kind: TimeMachineConvKind,
    startSec: number,
    endSec: number,
    limit: number,
  ): Promise<RawMessageRow[]> {
    if (limit <= 0) return [];
    const table = tableNameForKind(kind);
    const caps = await this.tableCaps(table);
    if (!caps.exists) return [];
    const convCol = kind === 'group' ? '40027' : '40021';
    if (!caps.columns.has(convCol)) return [];
    const extra = this.extraWhereForKind(kind, caps.columns);
    const orderCol = caps.columns.has('40001') ? '"40001"' : 'rowid';

    const rows = await this.msgDb.query(
      `SELECT ${this.selectMessageColumns(kind, caps.columns)}
       FROM ${table}
       WHERE "40050" >= ? AND "40050" < ?${extra ? ` AND (${extra})` : ''}
       ORDER BY "40050" ASC, ${orderCol} ASC
       LIMIT ?`,
      [BigInt(startSec), BigInt(endSec), BigInt(limit)],
    );
    return rows.map((row) => this.mapSqlRowToRawMessage(kind, row));
  }

  /** 超大消息日按 24 小时比例分层抽样，避免晚间事件全部被截断。 */
  private async queryStratifiedDayRows(
    dayStartSec: number,
    dayEndSec: number,
    summary: TimeMachineDayTimelineSummary,
    maxEvents: number,
  ): Promise<RawMessageRow[]> {
    const activeHours = summary.hourlyCounts
      .map((count, hour) => ({ hour, count }))
      .filter((entry) => entry.count > 0);
    if (activeHours.length === 0) return [];

    const total = Math.max(1, summary.totalMessages);
    const results: RawMessageRow[] = [];

    for (const { hour, count } of activeHours) {
      const hourStart = dayStartSec + hour * 3600;
      const hourEnd = Math.min(dayEndSec, hourStart + 3600);
      const hourBudget = Math.max(1, Math.round((count / total) * maxEvents));
      const perKindBudget = Math.max(1, Math.ceil(hourBudget / 2));
      const [c2c, group, dataline] = await Promise.all([
        this.queryDayRows('c2c', hourStart, hourEnd, perKindBudget),
        this.queryDayRows('group', hourStart, hourEnd, perKindBudget),
        this.queryDayRows('dataline', hourStart, hourEnd, Math.max(1, Math.ceil(hourBudget / 4))),
      ]);
      const combined = [...c2c, ...group, ...dataline].sort(
        (a, b) => a.sendTime - b.sendTime || compareMsgIdAsc(a.msgId, b.msgId),
      );
      results.push(
        ...(combined.length > hourBudget
          ? this.sampleChronologicalRows(combined, hourBudget)
          : combined),
      );
    }

    return results;
  }

  private sampleChronologicalRows(
    rows: readonly RawMessageRow[],
    maxCount: number,
  ): RawMessageRow[] {
    if (rows.length <= maxCount) return [...rows];
    if (maxCount <= 1) return [rows[rows.length - 1]!];
    const out: RawMessageRow[] = [];
    const step = (rows.length - 1) / (maxCount - 1);
    for (let i = 0; i < maxCount; i++) {
      const idx = Math.min(rows.length - 1, Math.round(i * step));
      out.push(rows[idx]!);
    }
    return out;
  }

  private sampleChronologicalEvents(
    events: readonly TimeMachineDayEvent[],
    maxCount: number,
  ): TimeMachineDayEvent[] {
    if (events.length <= maxCount) return [...events];
    if (maxCount <= 1) return [events[events.length - 1]!];
    const out: TimeMachineDayEvent[] = [];
    const step = (events.length - 1) / (maxCount - 1);
    for (let i = 0; i < maxCount; i++) {
      const idx = Math.min(events.length - 1, Math.round(i * step));
      out.push(events[idx]!);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Row projection & name resolution
  // ---------------------------------------------------------------------------

  private isSelfRow(row: RawMessageRow): boolean {
    if (row.kind === 'dataline') {
      return isDatalineSelfUid(row.senderUid) || (!row.senderUid && row.sendType === 1);
    }
    const selfUid = this.session.selfUid ?? '';
    const selfUin = String(this.session.context.uin ?? '');
    if (selfUid && row.senderUid === selfUid) return true;
    if (selfUin && row.senderUin === selfUin) return true;
    if (!row.senderUid && !row.senderUin && row.sendType === 1) return true;
    return false;
  }

  private resolveConvMeta(
    row: RawMessageRow,
    names: NameLookup,
  ): { name: string; uin: string; avatarUrl: string | null } {
    if (row.kind === 'group') {
      const name = names.groupNames.get(row.conv) || `群 ${row.conv}`;
      return { name, uin: row.conv, avatarUrl: groupAvatarUrl(row.conv) };
    }
    if (row.kind === 'dataline' || isDatalineUid(row.conv)) {
      return {
        name: datalineName(row.conv) ?? '我的设备',
        uin: '',
        avatarUrl: null,
      };
    }
    const uin = row.peerUin || names.userUins.get(row.conv) || '';
    const name = names.userNames.get(row.conv) || uin || row.conv;
    const avatarUrl = userAvatarUrl(uin, names.userAvatars.get(row.conv) ?? null);
    return { name, uin, avatarUrl };
  }

  private resolveSenderName(row: RawMessageRow, names: NameLookup): string {
    const recorded = recordedSenderName(row.recordedDisplay, row.recordedNick);
    if (recorded) return recorded;
    if (row.kind === 'dataline' || isDatalineUid(row.senderUid)) {
      return datalineName(row.senderUid) ?? (this.isSelfRow(row) ? '我' : '我的设备');
    }
    if (this.isSelfRow(row)) {
      return names.userNames.get(row.senderUid) || '我';
    }
    return names.userNames.get(row.senderUid) || row.senderUin || row.senderUid || '未知成员';
  }

  private rawRowToConversationItem(
    row: RawMessageRow,
    names: NameLookup,
    dayMessageCount: number,
  ): TimeMachineConversationItem {
    const meta = this.resolveConvMeta(row, names);
    const decoded = decodeBody(row.body, row.msgType, row.subType);
    const preview = elementsPreviewText(
      decoded,
      toBigIntSafe(row.msgType),
      toBigIntSafe(row.subType),
    );
    return {
      kind: row.kind,
      conv: row.conv,
      name: meta.name,
      uin: meta.uin,
      avatarUrl: meta.avatarUrl,
      lastSendTime: row.sendTime,
      lastMsgId: row.msgId,
      lastMsgSeq: row.msgSeq,
      lastSenderUid: row.senderUid,
      lastSenderName: this.resolveSenderName(row, names),
      lastPreviewText: preview,
      dayMessageCount,
    };
  }

  private rawRowToDayEvent(row: RawMessageRow, names: NameLookup): TimeMachineDayEvent {
    const meta = this.resolveConvMeta(row, names);
    const decoded = decodeBody(row.body, row.msgType, row.subType);
    const preview = elementsPreviewText(
      decoded,
      toBigIntSafe(row.msgType),
      toBigIntSafe(row.subType),
    );
    return {
      sendTime: row.sendTime,
      timeText: formatBeijingTimeWithSeconds(row.sendTime),
      kind: row.kind,
      conv: row.conv,
      convName: meta.name,
      convUin: meta.uin,
      convAvatarUrl: meta.avatarUrl,
      msgId: row.msgId,
      msgSeq: row.msgSeq,
      senderUid: row.senderUid,
      senderUin: row.senderUin || names.userUins.get(row.senderUid) || '',
      senderName: this.resolveSenderName(row, names),
      isSelf: this.isSelfRow(row),
      previewText: preview,
    };
  }

  private rawRowToMessageItem(row: RawMessageRow, names: NameLookup): TimeMachineMessageItem {
    const msgTypeBig = toBigIntSafe(row.msgType);
    const subTypeBig = toBigIntSafe(row.subType);
    const decoded = decodeBody(row.body, row.msgType, row.subType);
    const elements = toRenderElements(decoded);
    const previewText = renderElementsPreviewText(elements, msgTypeBig, subTypeBig);
    const decoration: MsgDecoration | undefined = decodeDress(row.dress);
    const setEmojiList: SetEmojiItem[] | undefined =
      row.kind === 'group' ? decodeEmoji(row.emoji) : undefined;
    const emptyKind =
      elements.length === 0 ? classifyLocalEmptyMessage(msgTypeBig, subTypeBig) : undefined;

    return {
      kind: row.kind,
      conv: row.conv,
      msgId: row.msgId,
      msgSeq: row.msgSeq,
      msgRandom: row.msgRandom,
      ...(row.clientSeq ? { clientSeq: row.clientSeq } : {}),
      sendTime: row.sendTime,
      sendTimeText: String(row.sendTime),
      senderUid: row.senderUid,
      senderUin: row.senderUin || names.userUins.get(row.senderUid) || '',
      senderName: this.resolveSenderName(row, names),
      isSelf: this.isSelfRow(row),
      elements,
      previewText,
      ...(decoration ? { decoration } : {}),
      ...(setEmojiList && setEmojiList.length > 0 ? { setEmojiList } : {}),
      ...(emptyKind ? { emptyKind } : {}),
      ...(row.sendType !== null ? { sendType: String(row.sendType) } : {}),
    };
  }

  private async resolveNamesForRows(rows: readonly RawMessageRow[]): Promise<NameLookup> {
    const groupCodes: string[] = [];
    const userUids: string[] = [];
    for (const row of rows) {
      if (row.kind === 'group') groupCodes.push(row.conv);
      else if (row.kind === 'c2c') userUids.push(row.conv);
      if (row.senderUid) userUids.push(row.senderUid);
    }
    return this.resolveNames(groupCodes, userUids);
  }

  private async resolveNames(groupCodes: string[], userUids: string[]): Promise<NameLookup> {
    const groupNames = new Map<string, string>();
    const userNames = new Map<string, string>();
    const userUins = new Map<string, string>();
    const userAvatars = new Map<string, string | null>();

    const uniqueGroupCodes = [...new Set(groupCodes.filter(Boolean))];
    const numericGroupCodes = uniqueGroupCodes
      .filter((code) => /^\d+$/.test(code))
      .map((code) => BigInt(code));
    if (numericGroupCodes.length > 0 && this.session.groupDetail?.detailsByGroupCodes) {
      try {
        const details = await this.session.groupDetail.detailsByGroupCodes(numericGroupCodes);
        for (const detail of details) {
          const code = String(detail.groupCode);
          const label = displayGroupName(detail, '');
          if (label) groupNames.set(code, label);
        }
      } catch {
        /* 缺失 group_info.db 时静默回退 */
      }
    }

    const missingGroups = uniqueGroupCodes.filter((code) => !groupNames.has(code));
    if (missingGroups.length > 0 && this.session.recentContacts?.getByTargetUids) {
      try {
        for (let i = 0; i < missingGroups.length; i += 200) {
          const recents = await this.session.recentContacts.getByTargetUids(
            missingGroups.slice(i, i + 200),
            { summaryOnly: true },
          );
          for (const item of recents) {
            const code = String(item.targetUid ?? '').trim();
            if (!code || groupNames.has(code)) continue;
            const label = displayGroupName(
              { remark: item.targetRemark, name: item.targetDisplayName },
              '',
            );
            if (label) groupNames.set(code, label);
          }
        }
      } catch {
        /* ignore */
      }
    }

    const uniqueUids = [...new Set(userUids.filter((u) => u && !isDatalineUid(u)))];
    if (uniqueUids.length > 0 && this.session.profileInfo?.profilesByUids) {
      try {
        for (let i = 0; i < uniqueUids.length; i += 200) {
          const profiles = await this.session.profileInfo.profilesByUids(
            uniqueUids.slice(i, i + 200),
          );
          for (const p of profiles) {
            const label = p.remark?.trim() || p.nick?.trim() || '';
            if (label) userNames.set(p.uid, label);
            if (p.uin && p.uin > 0n) userUins.set(p.uid, String(p.uin));
            if (p.avatarUrl?.trim()) userAvatars.set(p.uid, p.avatarUrl.trim());
          }
        }
      } catch {
        /* ignore */
      }
    }

    const missingUids = uniqueUids.filter((uid) => !userNames.has(uid));
    if (missingUids.length > 0 && this.session.recentContacts?.getByTargetUids) {
      try {
        for (let i = 0; i < missingUids.length; i += 200) {
          const recents = await this.session.recentContacts.getByTargetUids(
            missingUids.slice(i, i + 200),
            { summaryOnly: true },
          );
          for (const item of recents) {
            const uid = String(item.targetUid ?? '').trim();
            if (!uid) continue;
            if (!userNames.has(uid)) {
              const label = item.targetRemark?.trim() || item.targetDisplayName?.trim() || '';
              if (label) userNames.set(uid, label);
            }
            if (!userUins.has(uid) && item.targetUin && item.targetUin > 0n) {
              userUins.set(uid, String(item.targetUin));
            }
          }
        }
      } catch {
        /* ignore */
      }
    }

    if (this.session.uidMap?.uinByUid) {
      for (const uid of uniqueUids) {
        if (userUins.has(uid)) continue;
        try {
          const uin = this.session.uidMap.uinByUid(uid);
          if (uin && uin > 0n) userUins.set(uid, String(uin));
        } catch {
          /* ignore */
        }
      }
    }

    return { groupNames, userNames, userUins, userAvatars };
  }

  // ---------------------------------------------------------------------------
  // Collection mapping helper
  // ---------------------------------------------------------------------------

  private toTimeMachineCollectionItem(
    it: CollectionItem,
    createTimeSec: number,
    collectTimeSec: number,
    effectiveTimeSec: number,
    names: NameLookup,
  ): TimeMachineCollectionItem {
    const s = it.summary;
    const author = it.author;
    const numId = author?.numId ?? 0n;
    const authorUid = author?.uid?.trim() ?? '';
    const authorUin = numId > 0n ? numId.toString() : (names.userUins.get(authorUid) ?? '');
    const authorName =
      author?.name?.trim() ||
      (authorUid ? names.userNames.get(authorUid) : undefined) ||
      author?.strId?.trim() ||
      authorUin ||
      '';
    const groupIdStr = author?.groupId && author.groupId > 0n ? author.groupId.toString() : '';
    const groupName =
      author?.groupName?.trim() || (groupIdStr ? (names.groupNames.get(groupIdStr) ?? '') : '');

    const text = s.textSummary?.text ?? it.cachedContent?.textContent?.data ?? '';
    const link = s.linkSummary
      ? {
          url: s.linkSummary.url ?? '',
          title: s.linkSummary.title ?? '',
          publisher: s.linkSummary.publisher ?? '',
          brief: s.linkSummary.brief ?? '',
          pics: collectionPics(s.linkSummary.picList),
        }
      : null;
    const gallery = s.gallerySummary ? { pics: collectionPics(s.gallerySummary.picList) } : null;
    const audio = s.audioSummary
      ? { duration: s.audioSummary.duration ?? 0, stt: s.audioSummary.stt ?? '' }
      : null;
    const video = s.videoSummary
      ? {
          title: s.videoSummary.title ?? '',
          duration: s.videoSummary.duration ?? 0,
          cover: s.videoSummary.previewPicInfo?.uri
            ? {
                uri: s.videoSummary.previewPicInfo.uri,
                width: s.videoSummary.previewPicInfo.width ?? 0,
                height: s.videoSummary.previewPicInfo.height ?? 0,
              }
            : null,
          fileName: s.videoSummary.storeFileInfo?.name ?? '',
          fileSize: (s.videoSummary.storeFileInfo?.size ?? 0n).toString(),
        }
      : null;
    const fileInfo = s.fileSummary?.fileInfo ?? s.fileSummary?.srcFileInfo;
    const file = s.fileSummary
      ? {
          name: fileInfo?.name ?? '',
          size: (fileInfo?.size ?? 0n).toString(),
          ext: fileExt(fileInfo?.name ?? ''),
        }
      : null;
    const location = s.locationSummary
      ? {
          name: s.locationSummary.name ?? '',
          address: s.locationSummary.address ?? '',
          latitude: s.locationSummary.latitude ?? 0,
          longitude: s.locationSummary.longitude ?? 0,
        }
      : null;
    const richMedia = s.richMediaSummary
      ? {
          title: s.richMediaSummary.title ?? '',
          subTitle: s.richMediaSummary.subTitle ?? '',
          brief: s.richMediaSummary.brief ?? '',
          originalUri: s.richMediaSummary.originalUri ?? '',
          pics: collectionPics(s.richMediaSummary.picList),
        }
      : null;

    const title =
      truncatePreview(
        link?.title ||
          richMedia?.title ||
          file?.name ||
          video?.title ||
          video?.fileName ||
          location?.name ||
          text ||
          (gallery ? `[图片收藏 ${gallery.pics.length} 张]` : '') ||
          (audio ? `[语音收藏 ${audio.duration}s]` : ''),
        64,
      ) || '[收藏内容]';

    const previewText =
      truncatePreview(
        text ||
          link?.brief ||
          link?.title ||
          richMedia?.brief ||
          richMedia?.subTitle ||
          audio?.stt ||
          location?.address ||
          file?.name ||
          video?.title ||
          title,
        120,
      ) || title;

    return {
      cid: it.cid,
      type: it.type,
      kind: it.kind,
      createTimeSec,
      collectTimeSec,
      effectiveTimeSec,
      authorName,
      authorUin,
      groupName,
      title,
      previewText,
      text,
      link,
      gallery,
      audio,
      video,
      file,
      location,
      richMedia,
    };
  }

  // ---------------------------------------------------------------------------
  // Profile snapshot & cache helpers
  // ---------------------------------------------------------------------------

  private async readCurrentLocalProfile(uid: string, uin: string) {
    if (!this.session.profileInfo) return null;
    if (uid && this.session.profileInfo.profilesByUids) {
      try {
        const list = await this.session.profileInfo.profilesByUids([uid]);
        if (list[0]) return list[0];
      } catch {
        /* ignore */
      }
    }
    if (uin && /^\d+$/.test(uin) && this.session.profileInfo.getProfileByUin) {
      try {
        return await this.session.profileInfo.getProfileByUin(BigInt(uin));
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  private contactEntitiesFor(uid: string, uin: string): string[] {
    const out: string[] = [];
    if (uid) out.push(`friend:${uid}`);
    if (uin) out.push(`friend:${uin}`);
    return [...new Set(out)];
  }

  private async readHistoricalFieldBefore(
    entities: readonly string[],
    field: string,
    asOfSec: number,
  ): Promise<{ value: string; observedAt: number } | null> {
    if (!this.contactHistory || entities.length === 0) return null;
    let best: { value: string; observedAt: number } | null = null;

    for (const entity of entities) {
      let before: number | undefined;
      for (let page = 0; page < 5; page++) {
        let res: { rows: ContactFieldVersionRow[]; nextBefore: number | null };
        try {
          res = await this.contactHistory.fieldVersions(entity, field, '', before, 50);
        } catch {
          break;
        }
        if (!res.rows.length) break;
        const allowEmpty = field === 'signature' || field === 'remark';
        for (const row of res.rows) {
          const textVal = stringifyFieldHistoryValue(row.value, allowEmpty);
          if (textVal === null) continue;
          const tsSec = normalizeTimestampToSec(row.evidenced_at ?? row.first_at);
          if (tsSec <= 0 || tsSec > asOfSec) continue;
          if (!best || tsSec > best.observedAt) {
            best = { value: textVal, observedAt: tsSec };
          }
        }
        if (best) break;
        if (res.nextBefore === null || res.nextBefore === before) break;
        before = res.nextBefore;
      }
      if (best) break;
    }

    return best;
  }

  private selfProfileCachePath(): string | null {
    return this.cacheDir ? join(this.cacheDir, 'self-profile-timeline.json') : null;
  }

  private async readSelfProfileCache(uin: string): Promise<SelfProfileTimelineCacheFile | null> {
    if (this.selfProfileMemoryCache !== undefined) {
      return this.selfProfileMemoryCache?.uin === uin ? this.selfProfileMemoryCache : null;
    }
    const file = this.selfProfileCachePath();
    if (!file) {
      this.selfProfileMemoryCache = null;
      return null;
    }
    try {
      const parsed = JSON.parse(
        await readFile(file, 'utf8'),
      ) as Partial<SelfProfileTimelineCacheFile>;
      if (
        parsed.version === SELF_PROFILE_CACHE_VERSION &&
        parsed.uin === uin &&
        typeof parsed.cachedDateKey === 'string' &&
        Array.isArray(parsed.avatars) &&
        Array.isArray(parsed.signatures)
      ) {
        this.selfProfileMemoryCache = parsed as SelfProfileTimelineCacheFile;
        return this.selfProfileMemoryCache;
      }
    } catch {
      /* 缓存缺失或损坏时视为未缓存 */
    }
    this.selfProfileMemoryCache = null;
    return null;
  }

  private async refreshSelfProfileCache(
    selfUin: string,
    todayDateKey: string,
    existing: SelfProfileTimelineCacheFile | null,
  ): Promise<SelfProfileTimelineCacheFile | null> {
    const avatarMap = new Map<string, CachedAvatarRecord>();
    for (const a of existing?.avatars ?? []) avatarMap.set(a.id, a);
    const sigMap = new Map<string, CachedSignatureRecord>();
    for (const s of existing?.signatures ?? []) sigMap.set(s.id, s);

    let fetchedAny = false;

    if (this.profileExtras?.avatarHistory) {
      try {
        let cursor: number | undefined;
        for (let page = 0; page < MAX_AVATAR_HISTORY_PAGES; page++) {
          const res = await this.profileExtras.avatarHistory(cursor);
          fetchedAny = true;
          for (const item of res.items) {
            avatarMap.set(item.id, {
              id: item.id,
              url: item.url,
              thumbnailUrl: item.thumbnailUrl,
              firstUsedAt: item.firstUsedAt,
              lastUsedAt: item.lastUsedAt,
            });
          }
          if (!res.hasMore || res.nextCursor == null || res.nextCursor === cursor) break;
          cursor = res.nextCursor;
        }
      } catch {
        /* 单个在线维度失败不影响另一维度与本地回退 */
      }
    }

    if (this.profileExtras?.signatureHistory) {
      try {
        let cursor: number | undefined;
        for (let page = 0; page < MAX_SIGNATURE_HISTORY_PAGES; page++) {
          const res = await this.profileExtras.signatureHistory(selfUin, cursor);
          fetchedAny = true;
          for (const item of res.items) {
            sigMap.set(item.id, {
              id: item.id,
              createdAt: item.createdAt,
              text: item.text,
              ...(item.action ? { action: item.action } : {}),
              ...(item.data ? { data: item.data } : {}),
              ...(item.location ? { location: item.location } : {}),
            });
          }
          if (!res.hasMore || res.nextCursor == null || res.nextCursor === cursor) break;
          cursor = res.nextCursor;
        }
      } catch {
        /* ignore */
      }
    }

    if (!fetchedAny) return existing;

    const updated: SelfProfileTimelineCacheFile = {
      version: SELF_PROFILE_CACHE_VERSION,
      uin: selfUin,
      cachedDateKey: todayDateKey,
      updatedAt: this.now(),
      avatars: [...avatarMap.values()],
      signatures: [...sigMap.values()],
    };
    this.selfProfileMemoryCache = updated;

    const file = this.selfProfileCachePath();
    if (file) {
      try {
        await writeFileAtomic(file, JSON.stringify(updated));
      } catch {
        /* 落盘失败不阻断返回 */
      }
    }
    return updated;
  }

  private resolveSelfAvatarAt(
    asOfSec: number,
    cache: SelfProfileTimelineCacheFile | null,
    contactObs: { value: string; observedAt: number } | null,
    currentProfileAvatar: string | null,
    selfUin: string,
  ): TimeMachineProfileFieldSnapshot<string> {
    const avatars = cache?.avatars ?? [];
    if (avatars.length > 0) {
      let bracketing: { item: CachedAvatarRecord; start: number } | null = null;
      let latestBefore: { item: CachedAvatarRecord; at: number } | null = null;

      for (const item of avatars) {
        const first = item.firstUsedAt !== null ? normalizeTimestampToSec(item.firstUsedAt) : null;
        const last = item.lastUsedAt !== null ? normalizeTimestampToSec(item.lastUsedAt) : null;
        const earliest = first ?? last;
        if (earliest === null || earliest <= 0 || earliest > asOfSec) continue;

        if (first !== null && first <= asOfSec && (last === null || last >= asOfSec)) {
          if (!bracketing || first > bracketing.start) {
            bracketing = { item, start: first };
          }
        }
        const anchor = last !== null && last <= asOfSec ? last : first!;
        if (anchor <= asOfSec && (!latestBefore || anchor > latestBefore.at)) {
          latestBefore = { item, at: anchor };
        }
      }

      const winner = bracketing?.item ?? latestBefore?.item ?? null;
      if (winner) {
        const url = winner.url || winner.thumbnailUrl;
        const recordedAt =
          winner.firstUsedAt !== null
            ? normalizeTimestampToSec(winner.firstUsedAt)
            : winner.lastUsedAt !== null
              ? normalizeTimestampToSec(winner.lastUsedAt)
              : null;
        return {
          value: url,
          fidelity: 'exact',
          recordedAt,
          note: '来自本人历史头像时间线记录',
        };
      }
    }

    if (contactObs) {
      return {
        value: contactObs.value,
        fidelity: 'exact',
        recordedAt: contactObs.observedAt,
        note: '来自本地历史头像变更记录',
      };
    }

    const fallbackUrl = userAvatarUrl(selfUin, currentProfileAvatar);
    if (fallbackUrl) {
      return {
        value: fallbackUrl,
        fidelity: 'fallback',
        recordedAt: null,
        note:
          avatars.length > 0
            ? '早于历史头像时间线覆盖范围，暂显示当前头像'
            : '尚未缓存历史头像时间线，暂显示当前头像',
      };
    }

    return {
      value: null,
      fidelity: 'unavailable',
      recordedAt: null,
      note: '暂无可用历史头像记录',
    };
  }

  private resolveSelfSignatureAt(
    asOfSec: number,
    cache: SelfProfileTimelineCacheFile | null,
    contactObs: { value: string; observedAt: number } | null,
    currentSignature: string | null,
    currentSigUpdateTime: number,
  ): TimeMachineProfileFieldSnapshot<string> {
    const signatures = cache?.signatures ?? [];
    let bestSig: { item: CachedSignatureRecord; createdAt: number } | null = null;
    for (const item of signatures) {
      const createdAt = normalizeTimestampToSec(item.createdAt);
      if (createdAt <= 0 || createdAt > asOfSec) continue;
      if (!bestSig || createdAt > bestSig.createdAt) {
        bestSig = { item, createdAt };
      }
    }

    if (bestSig) {
      return {
        value: formatSignatureText(bestSig.item),
        fidelity: 'exact',
        recordedAt: bestSig.createdAt,
        note: '来自本人历史个性签名时间线',
      };
    }

    if (contactObs) {
      return {
        value: contactObs.value,
        fidelity: 'exact',
        recordedAt: contactObs.observedAt,
        note: '来自本地签名变更历史记录',
      };
    }

    const sigUpdateSec = normalizeTimestampToSec(currentSigUpdateTime);
    if (sigUpdateSec > 0 && sigUpdateSec <= asOfSec && currentSignature?.trim()) {
      return {
        value: currentSignature.trim(),
        fidelity: 'exact',
        recordedAt: sigUpdateSec,
        note: '依据本地签名更新时间匹配',
      };
    }

    return {
      value: null,
      fidelity: 'unavailable',
      recordedAt: null,
      note:
        signatures.length > 0
          ? '该时间点早于最早一条历史签名记录，未以当前签名替代'
          : '暂无该时间点之前的个性签名记录，未以当前签名替代',
    };
  }

  private resolveFieldWithFallback(
    obs: { value: string; observedAt: number } | null,
    currentValue: string | null,
    exactNote: string,
    fallbackNote: string,
    unavailableNote: string,
  ): TimeMachineProfileFieldSnapshot<string> {
    if (obs) {
      return {
        value: obs.value,
        fidelity: 'exact',
        recordedAt: obs.observedAt,
        note: exactNote,
      };
    }
    if (currentValue) {
      return {
        value: currentValue,
        fidelity: 'fallback',
        recordedAt: null,
        note: fallbackNote,
      };
    }
    return {
      value: null,
      fidelity: 'unavailable',
      recordedAt: null,
      note: unavailableNote,
    };
  }

  private combineFidelity(
    fields: readonly TimeMachineProfileFieldSnapshot<string>[],
    isSelf: boolean,
    hasSelfTimelineCache: boolean,
  ): { fidelity: TimeMachineFidelity; note: string } {
    const exactCount = fields.filter((f) => f.fidelity === 'exact').length;
    const fallbackCount = fields.filter((f) => f.fidelity === 'fallback').length;
    if (exactCount > 0) {
      return {
        fidelity: 'exact',
        note:
          fallbackCount > 0
            ? '部分资料已匹配历史精确快照，其余字段以当前本地资料兜底'
            : '已匹配该时间点的历史精确资料快照',
      };
    }
    if (fallbackCount > 0) {
      return {
        fidelity: 'fallback',
        note: isSelf
          ? hasSelfTimelineCache
            ? '目标时间早于历史头像/签名记录范围，暂以当前本地资料展示'
            : '尚未缓存本人历史资料时间线，暂以当前本地资料展示'
          : '目标时间早于 WeQ 本地联系人变更记录起点，暂以当前本地资料展示',
      };
    }
    return {
      fidelity: 'unavailable',
      note: '该时间点暂无可还原的本地历史资料',
    };
  }

  // ---------------------------------------------------------------------------
  // QZone cache & mapping helpers
  // ---------------------------------------------------------------------------

  private qzoneCachePath(): string | null {
    return this.cacheDir ? join(this.cacheDir, 'qzone-timeline.json') : null;
  }

  private async readQzoneCache(uin: string): Promise<QzoneCacheFile> {
    if (this.qzoneMemoryCache && this.qzoneMemoryCache.uin === uin) {
      return this.qzoneMemoryCache;
    }
    const empty: QzoneCacheFile = {
      version: QZONE_CACHE_VERSION,
      uin,
      memoriesByDate: {},
      msgList: null,
    };
    const file = this.qzoneCachePath();
    if (!file) {
      this.qzoneMemoryCache = empty;
      return empty;
    }
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<QzoneCacheFile>;
      if (
        parsed.version === QZONE_CACHE_VERSION &&
        parsed.uin === uin &&
        parsed.memoriesByDate &&
        typeof parsed.memoriesByDate === 'object'
      ) {
        this.qzoneMemoryCache = {
          version: QZONE_CACHE_VERSION,
          uin,
          memoriesByDate: parsed.memoriesByDate,
          msgList: parsed.msgList ?? null,
        };
        return this.qzoneMemoryCache;
      }
    } catch {
      /* ignore corrupt/missing cache */
    }
    this.qzoneMemoryCache = empty;
    return empty;
  }

  private async writeQzoneCache(cache: QzoneCacheFile): Promise<void> {
    this.qzoneMemoryCache = cache;
    const file = this.qzoneCachePath();
    if (!file) return;
    try {
      await writeFileAtomic(file, JSON.stringify(cache));
    } catch {
      /* 落盘失败不阻断返回 */
    }
  }

  private filterPostsStrictlyInDay(
    posts: readonly TimeMachineQzonePost[],
    dayStartSec: number,
    dayEndSec: number,
    sourceOverride: 'memories' | 'msglist' | 'cache',
  ): TimeMachineQzonePost[] {
    return posts
      .filter((p) => p.time >= dayStartSec && p.time < dayEndSec)
      .sort((a, b) => a.time - b.time || a.tid.localeCompare(b.tid))
      .map((p) => ({ ...p, source: sourceOverride }));
  }

  private qzoneFeedToPost(
    feed: QzoneFeed,
    source: 'memories' | 'msglist' | 'cache',
  ): TimeMachineQzonePost {
    const time = normalizeTimestampToSec(feed.time);
    const { text, images } = extractTextAndImagesFromHtml(feed.html || '');
    return {
      tid: feed.key || `${feed.uin}:${time}:${feed.appid}`,
      time,
      timeText: time > 0 ? formatBeijingDateTime(time) : '',
      content: text,
      images,
      videos: [],
      commentNum: null,
      isPrivate: false,
      authorUin: feed.uin ? String(feed.uin) : '',
      authorName: feed.nickname?.trim() || '',
      source,
    };
  }

  private qzoneEmotionToPost(
    emotion: QzoneMsgListResult['list'][number],
    ownerUin: string,
    ownerName: string,
  ): TimeMachineQzonePost {
    const time = normalizeTimestampToSec(emotion.time);
    return {
      tid: emotion.tid,
      time,
      timeText: time > 0 ? formatBeijingDateTime(time) : '',
      content: emotion.content ?? '',
      images: emotion.images ?? [],
      videos: (emotion.videos ?? []).map((v) => ({
        coverUrl: v.coverUrl,
        videoUrl: v.videoUrl,
        duration: v.duration,
      })),
      commentNum: emotion.commentNum ?? null,
      ...(emotion.forwardNum !== undefined ? { forwardNum: emotion.forwardNum } : {}),
      isPrivate: Boolean(emotion.isPrivate),
      authorUin: ownerUin,
      authorName: ownerName,
      source: 'msglist',
      ...(emotion.repost
        ? {
            repost: {
              tid: emotion.repost.tid,
              uin: emotion.repost.uin,
              nickname: emotion.repost.nickname,
              content: emotion.repost.content,
              images: emotion.repost.images ?? [],
            },
          }
        : {}),
    };
  }
}
