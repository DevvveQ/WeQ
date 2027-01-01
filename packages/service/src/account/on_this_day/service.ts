/**
 * OnThisDayService — 全历史「那年今日」时光胶囊 & 盲盒穿越服务。
 *
 * 红线与性能约束：
 * - 严格只读 `nt_msg.db`，绝不写入或建表/建索引；同时兼容静态备份与活库。
 * - 时间切片一律走 `"40050"`（复用 `weq_annual_sendtime_src_*` 索引），严禁使用不可靠的 `"40058"`。
 * - 群聊查询统一排除 `NOT_GROUP_SYNC_PLACEHOLDER_SQL` 与无效脏分区 `VALID_GROUP_PARTITION_SQL`。
 * - 所有日期切片严格按北京时间（UTC+8）计算，不受主机本地时区影响。
 * - `getSummary` 专供 ChatHome 底部回忆胶囊使用，仅扫历史往年且按北京日历日落盘缓存，绝不拖慢启动。
 */

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { AccountSession } from '@weq/account';
import { decodeBody, type QqDb } from '@weq/db';
import type { SqlValue } from '@weq/native';
import { writeFileAtomic } from '../../common/atomic_write';
import { displayGroupName } from '../../common/display_name';
import { reportDatabaseIdentity, reportDatabaseRevision } from '../annual_report/cache';
import {
  extractPhotosFromElements,
  evaluateHighlightCandidate,
  selectDiverseHighlights,
  type RawMessageMeta,
  type ScoredHighlight,
} from './extract';
import {
  BEIJING_OFFSET_SECONDS,
  DAY_SECONDS,
  MAX_VALID_SEND_TIME_SECONDS,
  beijingCalendarParts,
  beijingDayNumberToParts,
  beijingDayUnixRange,
  formatBeijingDateKey,
  formatCapsuleEraLabel,
  formatEraLabel,
  isLeapYear,
  isValidMonthDay,
} from './time';
import type {
  OnThisDayConvKind,
  OnThisDayConversation,
  OnThisDayHighlight,
  OnThisDayPhoto,
  OnThisDayQueryOptions,
  OnThisDayRandomOptions,
  OnThisDayResponse,
  OnThisDaySummary,
  OnThisDayYearSlice,
} from './types';

/** 与 `@weq/db` `packages/db/src/msg/group.ts` 完全同口径的群分区与同步占位排除条件。 */
const VALID_GROUP_PARTITION_SQL = `("40027" IS NOT NULL AND CAST("40027" AS TEXT) NOT IN ('', '0'))`;
const NOT_GROUP_SYNC_PLACEHOLDER_SQL = `("40800" IS NOT NULL OR COALESCE("40011", 0) != 1 OR COALESCE("40012", 0) != 1)`;

const SUMMARY_CACHE_VERSION = 2;
const DAY_INDEX_CACHE_VERSION = 1;
const DAY_INDEX_LIVE_TTL_MS = 60 * 60 * 1000;

const DEFAULT_MAX_CONVERSATIONS = 8;
const DEFAULT_MAX_PHOTOS = 16;
const DEFAULT_MAX_HIGHLIGHTS = 6;
const DEFAULT_C2C_SAMPLE_LIMIT = 450;
const DEFAULT_GROUP_SAMPLE_LIMIT = 750;
const SUMMARY_C2C_SAMPLE_LIMIT = 120;
const SUMMARY_GROUP_SAMPLE_LIMIT = 180;

export interface OnThisDayServiceOptions {
  /** 只读访问 `nt_msg.db` 的 `QqDb` 句柄。 */
  msgDb: QqDb;
  /** 本地派生缓存目录（存放轻量当日 summary 与日密度索引，永不写进 `nt_msg.db`）。 */
  cacheDirectory?: string;
  /** 可选显式指定 QQ 本地图片根目录（`nt_data/Pic`），未传时按 `msgDbPath` 邻近目录自动探测。 */
  picDirectory?: string;
  /** 可选显式指定 WeQ 媒体下载缓存目录（`cache/media`），未传时按 `cacheDirectory` 推断。 */
  mediaCacheDirectory?: string;
  /** 注入本地图片存在性判定，便于测试或上层自定义缓存探测。 */
  hasLocalPhoto?: (photo: OnThisDayPhoto) => boolean | Promise<boolean>;
  /** 注入时钟便于离线单测覆盖跨午夜与闰年边界。 */
  now?: () => number;
  /** 注入随机源便于离线单测确定性验证盲盒抽日。 */
  random?: () => number;
}

interface TableCapabilities {
  exists: boolean;
  columns: ReadonlySet<string>;
}

interface RawConvAgg {
  kind: OnThisDayConvKind;
  conv: string;
  uin: string;
  messageCount: number;
  sentCount: number;
  firstSendTime: number;
}

interface RawMessageRow {
  kind: OnThisDayConvKind;
  conv: string;
  peerUin: string;
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  sendTime: number;
  msgType: SqlValue | undefined;
  subType: SqlValue | undefined;
  sendType: number | null;
  body: SqlValue | undefined;
}

interface DayDensityEntry {
  dayNumber: number;
  dateKey: string;
  year: number;
  month: number;
  day: number;
  count: number;
}

interface SummaryCacheEnvelope {
  version: typeof SUMMARY_CACHE_VERSION;
  uin: string;
  dbIdentity?: string;
  todayDateKey: string;
  summary: OnThisDaySummary;
}

interface DayIndexCacheEnvelope {
  version: typeof DAY_INDEX_CACHE_VERSION;
  uin: string;
  dbIdentity?: string;
  dbRevision?: string;
  savedAt: number;
  days: DayDensityEntry[];
}

interface NameLookup {
  groupNames: Map<string, string>;
  userNames: Map<string, string>;
  userUins: Map<string, string>;
  userAvatars: Map<string, string | null>;
}

function groupAvatarUrl(groupCode: string): string | null {
  return /^\d+$/.test(groupCode) ? `https://p.qlogo.cn/gh/${groupCode}/${groupCode}/100` : null;
}

function userAvatarUrl(uin: string, profileAvatar?: string | null): string | null {
  if (uin && /^\d+$/.test(uin) && uin !== '0') {
    return `https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=${uin}`;
  }
  return profileAvatar?.trim() || null;
}

interface DirFileIndex {
  exact: Set<string>;
  stems: Set<string>;
  variantBases: Set<string>;
}

function isExistingFile(filePath: string): boolean {
  try {
    const info = statSync(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function stripExt(filename: string): string {
  const ext = extname(filename);
  return ext ? filename.slice(0, -ext.length) : filename;
}

function sha1Hex(value: string): string {
  return createHash('sha1').update(value).digest('hex');
}

function monthBucketsForSendTime(sendTimeSec: number): string[] {
  const { year, month } = beijingCalendarParts(sendTimeSec * 1000);
  const buckets = new Set<string>();
  for (const offset of [0, -1, 1]) {
    const d = new Date(Date.UTC(year, month - 1 + offset, 1));
    buckets.add(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return [...buckets];
}

function colOrNull(columns: ReadonlySet<string>, name: string): string {
  return columns.has(name) ? `"${name}"` : 'NULL';
}

export class OnThisDayService {
  private readonly msgDb: QqDb;
  private readonly cacheDir?: string;
  private readonly picDirOption?: string;
  private readonly mediaCacheDirOption?: string;
  private readonly hasLocalPhotoOption?: (photo: OnThisDayPhoto) => boolean | Promise<boolean>;
  private readonly now: () => number;
  private readonly random: () => number;

  private c2cCapPromise?: Promise<TableCapabilities>;
  private groupCapPromise?: Promise<TableCapabilities>;
  private yearsCache?: { revision?: string; savedAt: number; years: number[] };
  private dayIndexCache?: { revision?: string; savedAt: number; days: DayDensityEntry[] };
  private summaryMemoryCache?: {
    todayDateKey: string;
    dbIdentity?: string;
    summary: OnThisDaySummary;
  };
  private readonly dirIndexCache = new Map<string, Promise<DirFileIndex | null>>();

  constructor(
    private readonly session: AccountSession,
    options: OnThisDayServiceOptions,
  ) {
    this.msgDb = options.msgDb;
    this.cacheDir = options.cacheDirectory;
    this.picDirOption = options.picDirectory;
    this.mediaCacheDirOption = options.mediaCacheDirectory;
    this.hasLocalPhotoOption = options.hasLocalPhoto;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  clearCache(): void {
    this.yearsCache = undefined;
    this.dayIndexCache = undefined;
    this.summaryMemoryCache = undefined;
    this.dirIndexCache.clear();
  }

  dispose(): void {
    this.clearCache();
  }

  private async tableCaps(table: 'c2c_msg_table' | 'group_msg_table'): Promise<TableCapabilities> {
    const existing = table === 'c2c_msg_table' ? this.c2cCapPromise : this.groupCapPromise;
    if (existing) return existing;
    const promise = (async (): Promise<TableCapabilities> => {
      const exists = await this.msgDb.hasTable(table);
      if (!exists) return { exists: false, columns: new Set() };
      const columns = await this.msgDb.tableColumns(table);
      return { exists: columns.has('40050'), columns };
    })().catch((error: unknown) => {
      if (table === 'c2c_msg_table') this.c2cCapPromise = undefined;
      else this.groupCapPromise = undefined;
      throw error;
    });
    if (table === 'c2c_msg_table') this.c2cCapPromise = promise;
    else this.groupCapPromise = promise;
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

  /**
   * 获取账号全历史存在消息的北京日历年份（严格基于 `"40050"`）。
   * 优先复用 `c2cMsgs/groupMsgs.yearsWithMessages()`，缺失时走本服务只读 `"40050"` 跳年查询。
   */
  async getAvailableYears(): Promise<number[]> {
    const revision = reportDatabaseRevision(this.session.msgDbPath);
    const nowMs = this.now();
    if (
      this.yearsCache &&
      ((revision && this.yearsCache.revision === revision) ||
        (!revision && nowMs - this.yearsCache.savedAt < 60_000))
    ) {
      return this.yearsCache.years;
    }

    const years = new Set<number>();
    const [c2cYears, groupYears] = await Promise.all([
      this.readTableYears('c2c_msg_table'),
      this.readTableYears('group_msg_table'),
    ]);
    for (const y of c2cYears) years.add(y);
    for (const y of groupYears) years.add(y);

    const sorted = [...years].sort((a, b) => a - b);
    this.yearsCache = { revision, savedAt: nowMs, years: sorted };
    return sorted;
  }

  private async readTableYears(table: 'c2c_msg_table' | 'group_msg_table'): Promise<number[]> {
    const caps = await this.tableCaps(table);
    if (!caps.exists) return [];
    const extra =
      table === 'group_msg_table'
        ? this.groupExtraWhere(caps.columns)
        : this.c2cExtraWhere(caps.columns);
    const extraClause = extra ? ` AND (${extra})` : '';
    const indexed = await this.msgDb.hasLeadingIndex(table, '40050');
    const years = new Set<number>();
    const yearOf = (value: unknown): number | undefined => {
      const sec = Number(value);
      if (!(sec > 0 && sec < MAX_VALID_SEND_TIME_SECONDS)) return undefined;
      const year = beijingCalendarParts(sec * 1000).year;
      return year >= 1970 && year <= 9999 ? year : undefined;
    };

    if (indexed) {
      let after = 0n;
      let first = true;
      for (;;) {
        const rows = await this.msgDb.query(
          `SELECT "40050" FROM ${table}
           WHERE "40050" ${first ? '>' : '>='} ? AND "40050" < ?${extraClause}
           ORDER BY "40050" ASC LIMIT 1`,
          [after, BigInt(MAX_VALID_SEND_TIME_SECONDS)],
        );
        const year = yearOf(rows[0]?.[0]);
        if (year === undefined) break;
        years.add(year);
        if (year >= 9999) break;
        after = BigInt(beijingDayUnixRange(year + 1, 1, 1).startSec);
        first = false;
      }
    } else {
      const rows = await this.msgDb.query(
        `SELECT DISTINCT CAST(strftime('%Y', "40050", 'unixepoch', '+8 hours') AS INTEGER)
         FROM ${table}
         WHERE "40050" > 0 AND "40050" < ?${extraClause}`,
        [BigInt(MAX_VALID_SEND_TIME_SECONDS)],
      );
      for (const row of rows) {
        const y = Number(row[0]);
        if (Number.isInteger(y) && y >= 1970 && y <= 9999) years.add(y);
      }
    }
    return [...years].sort((a, b) => a - b);
  }

  /**
   * 按北京时间指定月-日（默认今日 MM-DD）跨所有历史年份切片。
   */
  async getDay(options: OnThisDayQueryOptions = {}): Promise<OnThisDayResponse> {
    const today = beijingCalendarParts(this.now());
    const month = options.month ?? today.month;
    const day = options.day ?? today.day;
    if (!isValidMonthDay(month, day)) {
      throw new Error(`无效的日期：${month} 月 ${day} 日`);
    }

    const includeCurrentYear = options.includeCurrentYear ?? true;
    const maxConversations = Math.max(
      1,
      Math.min(20, options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS),
    );
    const maxPhotos = Math.max(0, Math.min(48, options.maxPhotos ?? DEFAULT_MAX_PHOTOS));
    const maxHighlights = Math.max(
      0,
      Math.min(16, options.maxHighlights ?? DEFAULT_MAX_HIGHLIGHTS),
    );

    const availableYears = await this.getAvailableYears();
    const hasAnyHistory = availableYears.length > 0;
    const candidateYears = availableYears
      .filter((year) => {
        if (!includeCurrentYear && year >= today.year) return false;
        if (year > today.year) return false;
        if (month === 2 && day === 29 && !isLeapYear(year)) return false;
        return true;
      })
      .sort((a, b) => b - a);

    const rawSlices = await this.buildYearSlices(candidateYears, month, day, today.year, {
      maxConversations,
      maxPhotos,
      maxHighlights,
      c2cSampleLimit: DEFAULT_C2C_SAMPLE_LIMIT,
      groupSampleLimit: DEFAULT_GROUP_SAMPLE_LIMIT,
    });

    const totalMessagesAcrossYears = rawSlices.reduce((sum, s) => sum + s.totalMessages, 0);
    const earliestYear = rawSlices.length ? rawSlices[rawSlices.length - 1]!.year : null;

    return {
      month,
      day,
      todayYear: today.year,
      todayMonth: today.month,
      todayDay: today.day,
      isToday: month === today.month && day === today.day,
      isBlindBox: false,
      totalYears: rawSlices.length,
      earliestYear,
      totalMessagesAcrossYears,
      hasAnyHistory,
      years: rawSlices,
    };
  }

  /**
   * 盲盒穿越：从账号真实存在消息的历史日期中随机抽取一天。
   * 排除空日期，按消息密度加权优先抽取有图或消息丰富的日子，支持排除已抽日期连续切换。
   */
  async randomDay(options: OnThisDayRandomOptions = {}): Promise<OnThisDayResponse> {
    const today = beijingCalendarParts(this.now());
    const todayKey = formatBeijingDateKey(today.year, today.month, today.day);
    const excludeSet = new Set(options.excludeDateKeys ?? []);
    const excludeCurrentDay = options.excludeCurrentDay ?? true;
    const includeCurrentYear = options.includeCurrentYear ?? true;

    const allDays = await this.getDayDensityIndex();
    if (allDays.length === 0) {
      const empty = await this.getDay({ includeCurrentYear });
      return { ...empty, isBlindBox: true };
    }

    const filterPool = (strictExclude: boolean, avoidToday: boolean): DayDensityEntry[] =>
      allDays.filter((entry) => {
        if (entry.year > today.year) return false;
        if (!includeCurrentYear && entry.year >= today.year) return false;
        if (avoidToday && entry.dateKey === todayKey) return false;
        if (strictExclude && excludeSet.has(entry.dateKey)) return false;
        return entry.count > 0;
      });

    let pool = filterPool(true, excludeCurrentDay);
    if (pool.length === 0) pool = filterPool(true, false);
    if (pool.length === 0) pool = filterPool(false, excludeCurrentDay);
    if (pool.length === 0) pool = filterPool(false, false);

    if (pool.length === 0) {
      const empty = await this.getDay({ includeCurrentYear });
      return { ...empty, isBlindBox: true };
    }

    // 抽取最多 3 个不重复候选日，优先挑选「有实拍图或高光最丰富」的一天，兼顾惊喜感与内容密度。
    const candidates = this.pickWeightedCandidates(pool, Math.min(3, pool.length));
    let best: { entry: DayDensityEntry; response: OnThisDayResponse; richness: number } | null =
      null;

    for (const entry of candidates) {
      const response = await this.getDay({
        month: entry.month,
        day: entry.day,
        includeCurrentYear,
      });
      const focusYear = response.years.find((y) => y.year === entry.year) ?? response.years[0];
      if (!focusYear) continue;
      const richness =
        focusYear.photos.length * 14 +
        focusYear.highlights.length * 6 +
        Math.min(focusYear.totalMessages, 80) * 0.4 +
        response.years.length * 4;
      if (!best || richness > best.richness) {
        best = { entry, response, richness };
      }
      // 命中图文并茂的优质日期直接返回，无需继续多查
      if (focusYear.photos.length >= 2 && focusYear.highlights.length >= 2) break;
    }

    if (!best) {
      const fallback = candidates[0]!;
      const response = await this.getDay({
        month: fallback.month,
        day: fallback.day,
        includeCurrentYear,
      });
      return {
        ...response,
        isBlindBox: true,
        blindBoxYear: fallback.year,
      };
    }

    return {
      ...best.response,
      isBlindBox: true,
      blindBoxYear: best.entry.year,
    };
  }

  /**
   * 极轻量 `summary` 接口：专供 ChatHome 底部回忆胶囊使用。
   * - 仅看历史上今日（`year < todayYear`），避免出现「0 年前的今天」；
   * - 内存 + 磁盘按北京日历日缓存，同日二次打开零 DB 开销；
   * - 无历史数据时返回 `hasData: false`。
   */
  async getSummary(options: { forceRefresh?: boolean } = {}): Promise<OnThisDaySummary> {
    const today = beijingCalendarParts(this.now());
    const todayDateKey = formatBeijingDateKey(today.year, today.month, today.day);
    const dbIdentity = reportDatabaseIdentity(this.session.msgDbPath);
    const uin = String(this.session.context.uin ?? '');

    if (
      !options.forceRefresh &&
      this.summaryMemoryCache &&
      this.summaryMemoryCache.todayDateKey === todayDateKey &&
      this.summaryMemoryCache.dbIdentity === dbIdentity
    ) {
      return this.summaryMemoryCache.summary;
    }

    if (!options.forceRefresh) {
      const disk = await this.readSummaryDiskCache(todayDateKey, uin, dbIdentity);
      if (disk) {
        this.summaryMemoryCache = { todayDateKey, dbIdentity, summary: disk };
        return disk;
      }
    }

    const availableYears = await this.getAvailableYears();
    const pastYears = availableYears
      .filter((year) => {
        if (year >= today.year) return false;
        if (today.month === 2 && today.day === 29 && !isLeapYear(year)) return false;
        return true;
      })
      .sort((a, b) => b - a);

    const slices =
      pastYears.length > 0
        ? await this.buildYearSlices(pastYears, today.month, today.day, today.year, {
            maxConversations: 3,
            maxPhotos: 4,
            maxHighlights: 3,
            c2cSampleLimit: SUMMARY_C2C_SAMPLE_LIMIT,
            groupSampleLimit: SUMMARY_GROUP_SAMPLE_LIMIT,
          })
        : [];

    const summary = this.composeSummary(slices, today, todayDateKey);
    this.summaryMemoryCache = { todayDateKey, dbIdentity, summary };
    await this.writeSummaryDiskCache(todayDateKey, uin, dbIdentity, summary);
    return summary;
  }

  private composeSummary(
    slices: readonly OnThisDayYearSlice[],
    today: { year: number; month: number; day: number },
    todayDateKey: string,
  ): OnThisDaySummary {
    const computedAt = this.now();
    if (slices.length === 0) {
      return {
        hasData: false,
        month: today.month,
        day: today.day,
        todayDateKey,
        yearCount: 0,
        featuredYear: 0,
        yearsAgo: 0,
        eraLabel: '',
        totalMessages: 0,
        convKind: 'c2c',
        conv: '',
        convName: '',
        convUin: '',
        convAvatarUrl: null,
        excerpt: '',
        computedAt,
      };
    }

    // 选择最有温度的一条往年切片作为胶囊封面（优先有高光语录或有实拍图的年份）
    const featured = [...slices].sort((a, b) => {
      const scoreA =
        (a.highlights.length > 0 ? 40 : 0) +
        (a.photos.length > 0 ? 25 : 0) +
        Math.min(a.totalMessages, 100) * 0.25;
      const scoreB =
        (b.highlights.length > 0 ? 40 : 0) +
        (b.photos.length > 0 ? 25 : 0) +
        Math.min(b.totalMessages, 100) * 0.25;
      return scoreB - scoreA || b.year - a.year;
    })[0]!;

    const topHighlight = featured.highlights[0];
    const topConv = featured.conversations[0];
    const topPhoto = featured.photos[0];

    const convKind = topHighlight?.kind ?? topConv?.kind ?? topPhoto?.kind ?? 'c2c';
    const conv = topHighlight?.conv ?? topConv?.conv ?? topPhoto?.conv ?? '';
    const convName = topHighlight?.convName ?? topConv?.name ?? topPhoto?.convName ?? conv;
    const convUin = topHighlight?.convUin ?? topConv?.uin ?? '';
    const convAvatarUrl =
      topHighlight?.convAvatarUrl ??
      topConv?.avatarUrl ??
      (convKind === 'group' ? groupAvatarUrl(conv) : userAvatarUrl(convUin));

    const excerpt = topHighlight
      ? topHighlight.text
      : topPhoto
        ? `留下 ${featured.photos.length} 张照片与 ${featured.totalMessages} 条聊天记录`
        : `一共聊了 ${featured.totalMessages} 条消息`;

    return {
      hasData: true,
      month: today.month,
      day: today.day,
      todayDateKey,
      yearCount: slices.length,
      featuredYear: featured.year,
      yearsAgo: featured.yearsAgo,
      eraLabel: formatCapsuleEraLabel(featured.year, today.year),
      totalMessages: featured.totalMessages,
      convKind,
      conv,
      convName,
      convUin,
      convAvatarUrl,
      excerpt,
      ...(topPhoto ? { thumbnailPhoto: topPhoto } : {}),
      computedAt,
    };
  }

  private async buildYearSlices(
    years: readonly number[],
    month: number,
    day: number,
    todayYear: number,
    limits: {
      maxConversations: number;
      maxPhotos: number;
      maxHighlights: number;
      c2cSampleLimit: number;
      groupSampleLimit: number;
    },
  ): Promise<OnThisDayYearSlice[]> {
    if (years.length === 0) return [];

    // 1. 逐年按 `"40050"` 半开区间先做轻聚合，跳过当天无消息的年份（零 BLOB 读取）
    const activeYears: Array<{
      year: number;
      startSec: number;
      endSec: number;
      c2cAggs: RawConvAgg[];
      groupAggs: RawConvAgg[];
      c2cTotal: number;
      groupTotal: number;
    }> = [];

    for (const year of years) {
      const { startSec, endSec } = beijingDayUnixRange(year, month, day);
      const [c2cAggs, groupAggs] = await Promise.all([
        this.aggregateC2cDay(startSec, endSec),
        this.aggregateGroupDay(startSec, endSec),
      ]);
      const c2cTotal = c2cAggs.reduce((s, r) => s + r.messageCount, 0);
      const groupTotal = groupAggs.reduce((s, r) => s + r.messageCount, 0);
      if (c2cTotal + groupTotal === 0) continue;
      activeYears.push({
        year,
        startSec,
        endSec,
        c2cAggs,
        groupAggs,
        c2cTotal,
        groupTotal,
      });
    }

    if (activeYears.length === 0) return [];

    // 2. 仅为有记录的年份拉取有界样本行并解码图片与高光
    const yearRawRows = await Promise.all(
      activeYears.map(async (item) => {
        const [c2cRows, groupRows] = await Promise.all([
          item.c2cTotal > 0
            ? this.sampleC2cDayRows(item.startSec, item.endSec, limits.c2cSampleLimit)
            : Promise.resolve([]),
          item.groupTotal > 0
            ? this.sampleGroupDayRows(item.startSec, item.endSec, limits.groupSampleLimit)
            : Promise.resolve([]),
        ]);
        return { item, rows: [...c2cRows, ...groupRows] };
      }),
    );

    // 3. 批量解析涉及的全部群名、好友昵称/备注与头像 UIN
    const groupCodes = new Set<string>();
    const userUids = new Set<string>();
    for (const { item, rows } of yearRawRows) {
      for (const agg of item.groupAggs) groupCodes.add(agg.conv);
      for (const agg of item.c2cAggs) userUids.add(agg.conv);
      for (const row of rows) {
        if (row.kind === 'group') groupCodes.add(row.conv);
        else userUids.add(row.conv);
        if (row.senderUid) userUids.add(row.senderUid);
      }
    }
    if (this.session.selfUid) userUids.add(this.session.selfUid);
    const names = await this.resolveNames([...groupCodes], [...userUids]);

    // 4. 组装每年的杂志切片
    const selfUid = this.session.selfUid || '';
    const selfUin = String(this.session.context.uin ?? '');

    return Promise.all(
      yearRawRows.map(async ({ item, rows }) => {
        const combinedAggs = [...item.c2cAggs, ...item.groupAggs].sort(
          (a, b) => b.messageCount - a.messageCount || a.firstSendTime - b.firstSendTime,
        );

        // 建立会话名次加成与首个/代表性消息锚点
        const convRankBonusMap = new Map<string, number>();
        combinedAggs.forEach((agg, idx) => {
          convRankBonusMap.set(`${agg.kind}:${agg.conv}`, Math.max(0, 10 - idx * 2));
        });

        const convAnchorMap = new Map<
          string,
          {
            firstMsgId: string;
            firstMsgSeq: string;
            firstSendTime: number;
            sampleMsgId: string;
            sampleMsgSeq: string;
            sampleSendTime: number;
          }
        >();

        const seenPhotoKeys = new Set<string>();
        const photoCandidates: OnThisDayPhoto[] = [];
        const highlightCandidates: ScoredHighlight[] = [];

        // 按发送时间升序遍历，便于提取首个锚点并保持图片时间顺
        rows.sort((a, b) => a.sendTime - b.sendTime || a.msgId.localeCompare(b.msgId));

        for (const row of rows) {
          const convKey = `${row.kind}:${row.conv}`;
          const existingAnchor = convAnchorMap.get(convKey);
          if (!existingAnchor) {
            convAnchorMap.set(convKey, {
              firstMsgId: row.msgId,
              firstMsgSeq: row.msgSeq,
              firstSendTime: row.sendTime,
              sampleMsgId: row.msgId,
              sampleMsgSeq: row.msgSeq,
              sampleSendTime: row.sendTime,
            });
          } else {
            existingAnchor.sampleMsgId = row.msgId;
            existingAnchor.sampleMsgSeq = row.msgSeq;
            existingAnchor.sampleSendTime = row.sendTime;
          }

          const elements = decodeBody(row.body, row.msgType, row.subType);
          if (elements.length === 0) continue;

          const isSelf = this.isRowSentBySelf(row, selfUid, selfUin);
          const convName =
            row.kind === 'group'
              ? names.groupNames.get(row.conv) || row.conv
              : names.userNames.get(row.conv) || row.peerUin || row.conv;
          const convUin =
            row.kind === 'group' ? row.conv : names.userUins.get(row.conv) || row.peerUin || '';
          const convAvatarUrl =
            row.kind === 'group'
              ? groupAvatarUrl(row.conv)
              : userAvatarUrl(convUin, names.userAvatars.get(row.conv));

          const senderUin =
            row.senderUin && row.senderUin !== '0'
              ? row.senderUin
              : isSelf
                ? selfUin
                : names.userUins.get(row.senderUid) || '';
          const senderName = isSelf
            ? '我'
            : names.userNames.get(row.senderUid) ||
              (row.kind === 'c2c' ? convName : '') ||
              senderUin ||
              row.senderUid ||
              '群友';

          const meta: RawMessageMeta = {
            kind: row.kind,
            conv: row.conv,
            convName,
            convUin,
            convAvatarUrl,
            msgId: row.msgId,
            msgSeq: row.msgSeq,
            senderUid: row.senderUid,
            senderUin,
            senderName,
            isSelf,
            sendTime: row.sendTime,
          };

          if (limits.maxPhotos > 0) {
            const foundPhotos = extractPhotosFromElements(elements, meta, seenPhotoKeys);
            for (const photo of foundPhotos) {
              photoCandidates.push(photo);
            }
          }

          if (limits.maxHighlights > 0) {
            const scored = evaluateHighlightCandidate(
              elements,
              meta,
              convRankBonusMap.get(convKey) ?? 0,
            );
            if (scored) highlightCandidates.push(scored);
          }
        }

        const photos = await this.selectWallPhotos(photoCandidates, limits.maxPhotos);

        const conversations: OnThisDayConversation[] = combinedAggs
          .slice(0, limits.maxConversations)
          .map((agg) => {
            const convKey = `${agg.kind}:${agg.conv}`;
            const anchor = convAnchorMap.get(convKey);
            const uin =
              agg.kind === 'group' ? agg.conv : names.userUins.get(agg.conv) || agg.uin || '';
            const name =
              agg.kind === 'group'
                ? names.groupNames.get(agg.conv) || agg.conv
                : names.userNames.get(agg.conv) || uin || agg.conv;
            const avatarUrl =
              agg.kind === 'group'
                ? groupAvatarUrl(agg.conv)
                : userAvatarUrl(uin, names.userAvatars.get(agg.conv));
            return {
              kind: agg.kind,
              conv: agg.conv,
              uin,
              name,
              avatarUrl,
              messageCount: agg.messageCount,
              sentCount: agg.sentCount,
              firstMsgId: anchor?.firstMsgId ?? '',
              firstMsgSeq: anchor?.firstMsgSeq ?? '',
              firstSendTime: anchor?.firstSendTime ?? agg.firstSendTime,
              sampleMsgId: anchor?.sampleMsgId ?? '',
              sampleMsgSeq: anchor?.sampleMsgSeq ?? '',
              sampleSendTime: anchor?.sampleSendTime ?? agg.firstSendTime,
            };
          });

        const highlights: OnThisDayHighlight[] = selectDiverseHighlights(
          highlightCandidates,
          limits.maxHighlights,
        );

        const yearsAgo = Math.max(0, todayYear - item.year);
        return {
          year: item.year,
          dateKey: formatBeijingDateKey(item.year, month, day),
          yearsAgo,
          eraLabel: formatEraLabel(item.year, todayYear),
          totalMessages: item.c2cTotal + item.groupTotal,
          c2cMessages: item.c2cTotal,
          groupMessages: item.groupTotal,
          activeConversations: combinedAggs.length,
          conversations,
          photos,
          highlights,
        };
      }),
    );
  }

  private resolvePicRootDirs(): string[] {
    const candidates: string[] = [];
    if (this.picDirOption) candidates.push(this.picDirOption);
    if (this.session.msgDbPath) {
      const dbDir = dirname(this.session.msgDbPath);
      candidates.push(join(dbDir, 'nt_data', 'Pic'));
      candidates.push(join(dirname(dbDir), 'nt_data', 'Pic'));
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const dir of candidates) {
      const resolved = resolve(dir);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (existsSync(resolved)) unique.push(resolved);
    }
    return unique;
  }

  private resolveMediaCacheDirs(): string[] {
    const candidates: string[] = [];
    if (this.mediaCacheDirOption) candidates.push(this.mediaCacheDirOption);
    if (this.cacheDir) {
      // app_context 传入 `<cacheRoot>/on-this-day/<configId>`，媒体下载缓存位于 `<cacheRoot>/media`
      candidates.push(resolve(this.cacheDir, '..', '..', 'media'));
      candidates.push(resolve(this.cacheDir, '..', 'media'));
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const dir of candidates) {
      const resolved = resolve(dir);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (existsSync(resolved)) unique.push(resolved);
    }
    return unique;
  }

  private readDirFileIndex(dir: string): Promise<DirFileIndex | null> {
    const cached = this.dirIndexCache.get(dir);
    if (cached) return cached;
    const task = (async (): Promise<DirFileIndex | null> => {
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        const exact = new Set<string>();
        const stems = new Set<string>();
        const variantBases = new Set<string>();
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const lower = entry.name.toLowerCase();
          const stem = stripExt(lower);
          exact.add(lower);
          stems.add(stem);
          const variantBase = stem.replace(/_\d+$/, '');
          if (variantBase && variantBase !== stem) variantBases.add(variantBase);
        }
        return { exact, stems, variantBases };
      } catch {
        return null;
      }
    })();
    if (this.dirIndexCache.size < 256) this.dirIndexCache.set(dir, task);
    return task;
  }

  private async hasLocalCachedPhoto(
    photo: OnThisDayPhoto,
    picRoots: readonly string[],
    mediaCacheDirs: readonly string[],
  ): Promise<{ available: boolean; validLocalPath: boolean }> {
    const validLocalPath = Boolean(photo.localPath && isExistingFile(photo.localPath));
    if (validLocalPath) return { available: true, validLocalPath: true };

    if (this.hasLocalPhotoOption) {
      const injected = await this.hasLocalPhotoOption(photo);
      if (injected) return { available: true, validLocalPath: false };
    }

    // 1. QQ 本地 `nt_data/Pic/<YYYY-MM>/{Ori,Thumb}`
    if (picRoots.length > 0) {
      const needles = new Set<string>();
      if (photo.md5 && /^[a-f0-9]{32}$/i.test(photo.md5)) needles.add(photo.md5.toLowerCase());
      const baseName = basename(photo.fileName.trim()).toLowerCase();
      if (baseName && baseName !== '.' && baseName !== '..') {
        needles.add(baseName);
        const stem = stripExt(baseName);
        if (stem) needles.add(stem);
      }
      if (needles.size > 0) {
        const months = monthBucketsForSendTime(photo.sendTime);
        for (const root of picRoots) {
          for (const month of months) {
            for (const sub of ['Ori', 'Thumb']) {
              const index = await this.readDirFileIndex(join(root, month, sub));
              if (!index) continue;
              for (const needle of needles) {
                if (
                  index.exact.has(needle) ||
                  index.stems.has(needle) ||
                  index.variantBases.has(needle)
                ) {
                  return { available: true, validLocalPath: false };
                }
              }
            }
          }
        }
      }
    }

    // 2. WeQ 媒体下载缓存（按 fileToken / thumbnailUrl SHA-1 命中）
    if (mediaCacheDirs.length > 0) {
      const hashes: string[] = [];
      if (photo.fileToken) hashes.push(sha1Hex(photo.fileToken));
      if (photo.thumbnailUrl) {
        try {
          hashes.push(sha1Hex(`thumbnail:${new URL(photo.thumbnailUrl).href}`));
        } catch {
          /* ignore invalid url */
        }
      }
      if (hashes.length > 0) {
        for (const dir of mediaCacheDirs) {
          const index = await this.readDirFileIndex(dir);
          if (!index) continue;
          for (const h of hashes) {
            if (index.exact.has(h) || index.stems.has(h)) {
              return { available: true, validLocalPath: false };
            }
          }
        }
      }
    }

    return { available: false, validLocalPath: false };
  }

  /**
   * 照片墙优先筛选本地文件已存在或已缓存的候选图，再以其余候选补足剩余名额，
   * 避免大量 CDN 已过期的历史旧图挤满 16 张配额导致整墙灰卡。
   */
  private async selectWallPhotos(
    candidates: readonly OnThisDayPhoto[],
    maxPhotos: number,
  ): Promise<OnThisDayPhoto[]> {
    if (maxPhotos <= 0 || candidates.length === 0) return [];
    const picRoots = this.resolvePicRootDirs();
    const mediaCacheDirs = this.resolveMediaCacheDirs();

    const localCached: OnThisDayPhoto[] = [];
    const remoteOnly: OnThisDayPhoto[] = [];

    for (const candidate of candidates) {
      const { available, validLocalPath } = await this.hasLocalCachedPhoto(
        candidate,
        picRoots,
        mediaCacheDirs,
      );
      const normalized: OnThisDayPhoto =
        candidate.localPath && !validLocalPath ? { ...candidate, localPath: undefined } : candidate;
      if (available) localCached.push(normalized);
      else remoteOnly.push(normalized);
    }

    if (localCached.length >= maxPhotos) {
      return localCached.slice(0, maxPhotos);
    }
    return [...localCached, ...remoteOnly.slice(0, maxPhotos - localCached.length)];
  }

  private isRowSentBySelf(row: RawMessageRow, selfUid: string, selfUin: string): boolean {
    if (row.sendType !== null && [1, 2, 4, 5].includes(row.sendType)) return true;
    if (selfUid && row.senderUid && row.senderUid === selfUid) return true;
    if (selfUin && row.senderUin && row.senderUin === selfUin) return true;
    if (row.kind === 'c2c' && row.senderUid && row.conv && row.senderUid !== row.conv) {
      return !/^\d+$/.test(row.senderUid);
    }
    return false;
  }

  private async aggregateC2cDay(startSec: number, endSec: number): Promise<RawConvAgg[]> {
    const caps = await this.tableCaps('c2c_msg_table');
    if (!caps.exists || !caps.columns.has('40021')) return [];
    const extra = this.c2cExtraWhere(caps.columns);
    const sentExpr = caps.columns.has('40013')
      ? `SUM(CASE WHEN "40013" IN (1, 2, 4, 5) THEN 1 ELSE 0 END)`
      : caps.columns.has('40020')
        ? `SUM(CASE WHEN "40020" != "40021" AND "40020" != '' THEN 1 ELSE 0 END)`
        : '0';
    const uinExpr = caps.columns.has('40030') ? `MAX(NULLIF("40030", 0))` : 'NULL';
    const rows = await this.msgDb.query(
      `SELECT "40021", COUNT(*) AS cnt, ${sentExpr} AS sent_cnt, MIN("40050") AS first_t, ${uinExpr} AS peer_uin
       FROM c2c_msg_table
       WHERE "40050" >= ? AND "40050" < ?${extra ? ` AND (${extra})` : ''}
       GROUP BY "40021"
       ORDER BY cnt DESC`,
      [BigInt(startSec), BigInt(endSec)],
    );
    return rows.map((row) => ({
      kind: 'c2c',
      conv: String(row[0] ?? ''),
      messageCount: Number(row[1] ?? 0),
      sentCount: Number(row[2] ?? 0),
      firstSendTime: Number(row[3] ?? startSec),
      uin: row[4] == null ? '' : String(row[4]),
    }));
  }

  private async aggregateGroupDay(startSec: number, endSec: number): Promise<RawConvAgg[]> {
    const caps = await this.tableCaps('group_msg_table');
    if (!caps.exists || !caps.columns.has('40027')) return [];
    const extra = this.groupExtraWhere(caps.columns);
    const params: SqlValue[] = [BigInt(startSec), BigInt(endSec)];
    let sentExpr = '0';
    if (caps.columns.has('40013')) {
      sentExpr = `SUM(CASE WHEN "40013" IN (1, 2, 4, 5) THEN 1 ELSE 0 END)`;
    } else if (caps.columns.has('40020') && this.session.selfUid) {
      sentExpr = `SUM(CASE WHEN "40020" = ? THEN 1 ELSE 0 END)`;
      params.unshift(this.session.selfUid);
    }
    const rows = await this.msgDb.query(
      `SELECT CAST("40027" AS TEXT), COUNT(*) AS cnt, ${sentExpr} AS sent_cnt, MIN("40050") AS first_t
       FROM group_msg_table
       WHERE "40050" >= ? AND "40050" < ?${extra ? ` AND (${extra})` : ''}
       GROUP BY CAST("40027" AS TEXT)
       ORDER BY cnt DESC`,
      params,
    );
    return rows.map((row) => ({
      kind: 'group',
      conv: String(row[0] ?? ''),
      uin: String(row[0] ?? ''),
      messageCount: Number(row[1] ?? 0),
      sentCount: Number(row[2] ?? 0),
      firstSendTime: Number(row[3] ?? startSec),
    }));
  }

  private async sampleC2cDayRows(
    startSec: number,
    endSec: number,
    limit: number,
  ): Promise<RawMessageRow[]> {
    const caps = await this.tableCaps('c2c_msg_table');
    if (!caps.exists || !caps.columns.has('40021') || !caps.columns.has('40800')) return [];
    const extra = this.c2cExtraWhere(caps.columns);
    const cols = caps.columns;
    const rows = await this.msgDb.query(
      `SELECT ${colOrNull(cols, '40001')},
              ${colOrNull(cols, '40003')},
              "40021",
              ${colOrNull(cols, '40030')},
              ${colOrNull(cols, '40020')},
              ${colOrNull(cols, '40033')},
              "40050",
              ${colOrNull(cols, '40011')},
              ${colOrNull(cols, '40012')},
              ${colOrNull(cols, '40013')},
              "40800"
       FROM c2c_msg_table
       WHERE "40050" >= ? AND "40050" < ? AND length("40800") > 0${extra ? ` AND (${extra})` : ''}
       ORDER BY "40050" ASC, ${cols.has('40001') ? '"40001"' : 'rowid'} ASC
       LIMIT ?`,
      [BigInt(startSec), BigInt(endSec), BigInt(limit)],
    );
    return rows.map((row) => ({
      kind: 'c2c',
      msgId: row[0] == null ? '' : String(row[0]),
      msgSeq: row[1] == null ? '' : String(row[1]),
      conv: String(row[2] ?? ''),
      peerUin: row[3] == null || String(row[3]) === '0' ? '' : String(row[3]),
      senderUid: row[4] == null ? '' : String(row[4]),
      senderUin: row[5] == null || String(row[5]) === '0' ? '' : String(row[5]),
      sendTime: Number(row[6] ?? startSec),
      msgType: row[7],
      subType: row[8],
      sendType: row[9] == null ? null : Number(row[9]),
      body: row[10],
    }));
  }

  private async sampleGroupDayRows(
    startSec: number,
    endSec: number,
    limit: number,
  ): Promise<RawMessageRow[]> {
    const caps = await this.tableCaps('group_msg_table');
    if (!caps.exists || !caps.columns.has('40027') || !caps.columns.has('40800')) return [];
    const extra = this.groupExtraWhere(caps.columns);
    const cols = caps.columns;
    const rows = await this.msgDb.query(
      `SELECT ${colOrNull(cols, '40001')},
              ${colOrNull(cols, '40003')},
              CAST("40027" AS TEXT),
              ${colOrNull(cols, '40020')},
              ${colOrNull(cols, '40033')},
              "40050",
              ${colOrNull(cols, '40011')},
              ${colOrNull(cols, '40012')},
              ${colOrNull(cols, '40013')},
              "40800"
       FROM group_msg_table
       WHERE "40050" >= ? AND "40050" < ? AND length("40800") > 0${extra ? ` AND (${extra})` : ''}
       ORDER BY "40050" ASC, ${cols.has('40001') ? '"40001"' : 'rowid'} ASC
       LIMIT ?`,
      [BigInt(startSec), BigInt(endSec), BigInt(limit)],
    );
    return rows.map((row) => ({
      kind: 'group',
      msgId: row[0] == null ? '' : String(row[0]),
      msgSeq: row[1] == null ? '' : String(row[1]),
      conv: String(row[2] ?? ''),
      peerUin: String(row[2] ?? ''),
      senderUid: row[3] == null ? '' : String(row[3]),
      senderUin: row[4] == null || String(row[4]) === '0' ? '' : String(row[4]),
      sendTime: Number(row[5] ?? startSec),
      msgType: row[6],
      subType: row[7],
      sendType: row[8] == null ? null : Number(row[8]),
      body: row[9],
    }));
  }

  private async resolveNames(groupCodes: string[], userUids: string[]): Promise<NameLookup> {
    const groupNames = new Map<string, string>();
    const userNames = new Map<string, string>();
    const userUins = new Map<string, string>();
    const userAvatars = new Map<string, string | null>();

    // 1. 群名解析（优先群备注，其次真实群名）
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
        /* 静态备份或精简夹具缺失 group_info.db 时静默回退 */
      }
    }

    // 1b. 退群/不在 group_info.db 的历史群回退 recent_contact_v3_table（参考 forward_source.ts）
    const missingGroupCodes = uniqueGroupCodes.filter((code) => !groupNames.has(code));
    if (missingGroupCodes.length > 0 && this.session.recentContacts?.getByTargetUids) {
      try {
        const batchSize = 200;
        for (let i = 0; i < missingGroupCodes.length; i += batchSize) {
          const recents = await this.session.recentContacts.getByTargetUids(
            missingGroupCodes.slice(i, i + batchSize),
            { summaryOnly: true },
          );
          for (const item of recents) {
            const code = String(item.targetUid ?? '').trim();
            if (!code || groupNames.has(code)) continue;
            const label = displayGroupName(
              {
                remark: item.targetRemark,
                name: item.targetDisplayName,
              },
              '',
            );
            if (label) groupNames.set(code, label);
          }
        }
      } catch {
        /* 静默回退群号 */
      }
    }

    // 2. 用户昵称/备注与 UIN 解析
    const uniqueUids = [...new Set(userUids.filter(Boolean))];
    if (uniqueUids.length > 0 && this.session.profileInfo?.profilesByUids) {
      try {
        const batchSize = 200;
        for (let i = 0; i < uniqueUids.length; i += batchSize) {
          const profiles = await this.session.profileInfo.profilesByUids(
            uniqueUids.slice(i, i + batchSize),
          );
          for (const p of profiles) {
            const label = p.remark?.trim() || p.nick?.trim() || '';
            if (label) userNames.set(p.uid, label);
            if (p.uin && p.uin > 0n) userUins.set(p.uid, String(p.uin));
            if (p.avatarUrl?.trim()) userAvatars.set(p.uid, p.avatarUrl.trim());
          }
        }
      } catch {
        /* profile_info.db 缺失时回退 recentContacts / uidMap / uin */
      }
    }

    // 2b. 未命中 profile_info.db 的历史私聊回退 recent_contact_v3_table
    const missingUserUids = uniqueUids.filter((uid) => !userNames.has(uid));
    if (missingUserUids.length > 0 && this.session.recentContacts?.getByTargetUids) {
      try {
        const batchSize = 200;
        for (let i = 0; i < missingUserUids.length; i += batchSize) {
          const recents = await this.session.recentContacts.getByTargetUids(
            missingUserUids.slice(i, i + batchSize),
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

    // 3. uidMap 兜底 UIN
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

  /**
   * 盲盒抽日使用的全历史北京日历日密度索引（缓存于内存 + 本地派生 JSON）。
   * 严格走 `"40050"` 并排除群同步占位行，绝不写入 `nt_msg.db`。
   */
  private async getDayDensityIndex(): Promise<DayDensityEntry[]> {
    const nowMs = this.now();
    const dbIdentity = reportDatabaseIdentity(this.session.msgDbPath);
    const dbRevision = reportDatabaseRevision(this.session.msgDbPath);
    const uin = String(this.session.context.uin ?? '');

    if (this.dayIndexCache) {
      const unchanged = Boolean(dbRevision && this.dayIndexCache.revision === dbRevision);
      const fresh = nowMs - this.dayIndexCache.savedAt < DAY_INDEX_LIVE_TTL_MS;
      if (unchanged || fresh) return this.dayIndexCache.days;
    }

    const disk = await this.readDayIndexDiskCache(uin, dbIdentity, dbRevision, nowMs);
    if (disk) {
      this.dayIndexCache = { revision: dbRevision, savedAt: nowMs, days: disk };
      return disk;
    }

    const merged = new Map<number, number>();
    const [c2cDays, groupDays] = await Promise.all([
      this.queryTableDayCounts('c2c_msg_table'),
      this.queryTableDayCounts('group_msg_table'),
    ]);
    for (const [dayNum, count] of c2cDays) merged.set(dayNum, (merged.get(dayNum) ?? 0) + count);
    for (const [dayNum, count] of groupDays) merged.set(dayNum, (merged.get(dayNum) ?? 0) + count);

    const days: DayDensityEntry[] = [];
    for (const [dayNumber, count] of merged) {
      if (count <= 0) continue;
      const { year, month, day } = beijingDayNumberToParts(dayNumber);
      if (year < 1970 || year > 9999) continue;
      days.push({
        dayNumber,
        dateKey: formatBeijingDateKey(year, month, day),
        year,
        month,
        day,
        count,
      });
    }
    days.sort((a, b) => b.dayNumber - a.dayNumber);

    this.dayIndexCache = { revision: dbRevision, savedAt: nowMs, days };
    await this.writeDayIndexDiskCache(uin, dbIdentity, dbRevision, nowMs, days);
    return days;
  }

  private async queryTableDayCounts(
    table: 'c2c_msg_table' | 'group_msg_table',
  ): Promise<Array<[number, number]>> {
    const caps = await this.tableCaps(table);
    if (!caps.exists) return [];
    const extra =
      table === 'group_msg_table'
        ? this.groupExtraWhere(caps.columns)
        : this.c2cExtraWhere(caps.columns);
    const rows = await this.msgDb.query(
      `SELECT CAST(("40050" + ${BEIJING_OFFSET_SECONDS}) / ${DAY_SECONDS} AS INTEGER) AS day_num,
              COUNT(*) AS cnt
       FROM ${table}
       WHERE "40050" > 0 AND "40050" < ?${extra ? ` AND (${extra})` : ''}
       GROUP BY day_num`,
      [BigInt(MAX_VALID_SEND_TIME_SECONDS)],
    );
    const out: Array<[number, number]> = [];
    for (const row of rows) {
      const dayNum = Number(row[0]);
      const count = Number(row[1]);
      if (Number.isInteger(dayNum) && count > 0) out.push([dayNum, count]);
    }
    return out;
  }

  private pickWeightedCandidates(
    pool: readonly DayDensityEntry[],
    count: number,
  ): DayDensityEntry[] {
    const remaining = [...pool];
    const picked: DayDensityEntry[] = [];
    const weightOf = (entry: DayDensityEntry): number => {
      if (entry.count >= 25) return Math.min(entry.count, 240) * 2.4;
      if (entry.count >= 8) return entry.count * 1.6;
      return Math.max(1, entry.count * 0.5);
    };

    for (let i = 0; i < count && remaining.length > 0; i++) {
      let totalWeight = 0;
      for (const item of remaining) totalWeight += weightOf(item);
      let cursor = this.random() * totalWeight;
      let chosenIdx = remaining.length - 1;
      for (let j = 0; j < remaining.length; j++) {
        cursor -= weightOf(remaining[j]!);
        if (cursor <= 0) {
          chosenIdx = j;
          break;
        }
      }
      const [chosen] = remaining.splice(chosenIdx, 1);
      if (chosen) picked.push(chosen);
    }
    return picked;
  }

  private summaryCachePath(todayDateKey: string): string | null {
    if (!this.cacheDir) return null;
    return join(this.cacheDir, `summary-${todayDateKey}.json`);
  }

  private dayIndexCachePath(): string | null {
    if (!this.cacheDir) return null;
    return join(this.cacheDir, 'day-index.json');
  }

  private async readSummaryDiskCache(
    todayDateKey: string,
    uin: string,
    dbIdentity: string | undefined,
  ): Promise<OnThisDaySummary | null> {
    const file = this.summaryCachePath(todayDateKey);
    if (!file) return null;
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<SummaryCacheEnvelope>;
      if (
        parsed.version !== SUMMARY_CACHE_VERSION ||
        parsed.uin !== uin ||
        parsed.todayDateKey !== todayDateKey ||
        !parsed.summary
      ) {
        return null;
      }
      if (dbIdentity && parsed.dbIdentity && parsed.dbIdentity !== dbIdentity) return null;
      return parsed.summary;
    } catch {
      return null;
    }
  }

  private async writeSummaryDiskCache(
    todayDateKey: string,
    uin: string,
    dbIdentity: string | undefined,
    summary: OnThisDaySummary,
  ): Promise<void> {
    const file = this.summaryCachePath(todayDateKey);
    if (!file) return;
    try {
      const envelope: SummaryCacheEnvelope = {
        version: SUMMARY_CACHE_VERSION,
        uin,
        ...(dbIdentity ? { dbIdentity } : {}),
        todayDateKey,
        summary,
      };
      await writeFileAtomic(file, JSON.stringify(envelope));
    } catch {
      /* 缓存写入失败不阻断正常展示 */
    }
  }

  private async readDayIndexDiskCache(
    uin: string,
    dbIdentity: string | undefined,
    dbRevision: string | undefined,
    nowMs: number,
  ): Promise<DayDensityEntry[] | null> {
    const file = this.dayIndexCachePath();
    if (!file) return null;
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<DayIndexCacheEnvelope>;
      if (
        parsed.version !== DAY_INDEX_CACHE_VERSION ||
        parsed.uin !== uin ||
        !Array.isArray(parsed.days)
      ) {
        return null;
      }
      if (dbIdentity && parsed.dbIdentity && parsed.dbIdentity !== dbIdentity) return null;
      const unchanged = Boolean(
        dbRevision && parsed.dbRevision && parsed.dbRevision === dbRevision,
      );
      const fresh =
        typeof parsed.savedAt === 'number' && nowMs - parsed.savedAt < DAY_INDEX_LIVE_TTL_MS;
      if (!unchanged && !fresh) return null;
      return parsed.days;
    } catch {
      return null;
    }
  }

  private async writeDayIndexDiskCache(
    uin: string,
    dbIdentity: string | undefined,
    dbRevision: string | undefined,
    savedAt: number,
    days: DayDensityEntry[],
  ): Promise<void> {
    const file = this.dayIndexCachePath();
    if (!file) return;
    try {
      const envelope: DayIndexCacheEnvelope = {
        version: DAY_INDEX_CACHE_VERSION,
        uin,
        ...(dbIdentity ? { dbIdentity } : {}),
        ...(dbRevision ? { dbRevision } : {}),
        savedAt,
        days,
      };
      await writeFileAtomic(file, JSON.stringify(envelope));
    } catch {
      /* 缓存写入失败不影响盲盒正常返回 */
    }
  }
}
