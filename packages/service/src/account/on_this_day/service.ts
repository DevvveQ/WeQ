/**
 * OnThisDayService — 统一多源「那年今日」与「时光日历」记忆引擎。
 *
 * 红线与性能约束：
 * - 严格只读所有 QQ 数据库（`nt_msg.db`、`collection.db`、`group_info.db`、`profile_info.db`、
 *   `file_assistant.db`、`guild_msg.db`），绝不写入或建表/建索引；同时兼容静态备份与活库。
 * - 时间切片一律走 `"40050"`（复用 `weq_annual_sendtime_src_*` 索引），严禁使用不可靠的 `"40058"`。
 * - 群聊查询统一排除 `NOT_GROUP_SYNC_PLACEHOLDER_SQL` 与无效脏分区 `VALID_GROUP_PARTITION_SQL`。
 * - 所有日期切片严格按北京时间（UTC+8）计算，不受主机本地时区影响。
 * - 全天采用 6 时段分桶 + 单会话配额 + 顶会话首尾锚点保底采样，消除下午/晚间漏采样；
 *   `getSummary` 与 `getDay` 复用完全同一条管线，保证主页胶囊候选与详情页 100% 一致。
 * - 照片墙仅展示本地已缓存实拍图（及在线补全后的空间图），绝不填充过期灰卡。
 * - 在线补全（Tier 3）仅由专用 `getOnlineEnrichment` 懒加载并按日落盘缓存，永不阻塞首屏。
 * - 防撤回记录（Tier 4）严禁进入主页胶囊 `candidates` 或顶层摘要字段。
 */

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { AccountSession } from '@weq/account';
import { classifyBotAccount } from '@weq/codec';
import { decodeBody, type QqDb } from '@weq/db';
import type { SqlValue } from '@weq/native';
import { writeFileAtomic } from '../../common/atomic_write';
import { displayGroupName } from '../../common/display_name';
import { reportDatabaseIdentity, reportDatabaseRevision } from '../annual_report/cache';
import { composeSummaryFromSlices } from './capsule';
import {
  attachMicroContextAndMatchedPhoto,
  evaluateHighlightCandidate,
  extractPhotosFromElements,
  extractQzoneHtmlSummary,
  extractReadableText,
  selectDiverseHighlights,
  type DecodedContextPoolItem,
  type RawMessageMeta,
  type ScoredHighlight,
} from './extract';
import {
  readAnniversariesForDay,
  readCollectionsForDay,
  readContactChangesForDay,
  readDatalineForDay,
  readFileAssistantForDay,
  readFirstSeenMemesForDay,
  readFriendBirthdaysForMonthDay,
  readGroupBulletinsForDay,
  readGroupEssencesForDay,
  readGuildDmsForDay,
  readMonthSpecialMarks,
  readAntiRecallForDay,
  type DayMatchTarget,
  type NameLookupLike,
  type ResolvedScope,
  type SourceReadContext,
} from './sources';
import {
  BEIJING_OFFSET_SECONDS,
  DAY_SECONDS,
  MAX_VALID_SEND_TIME_SECONDS,
  beijingCalendarParts,
  beijingDayNumberToParts,
  beijingDayUnixRange,
  beijingMonthUnixRange,
  formatBeijingDateKey,
  formatBeijingTime,
  formatBeijingYmdCompact,
  formatEraLabel,
  isLeapYear,
  isValidMonthDay,
  normalizeUnixSeconds,
} from './time';
import type {
  OnThisDayAnniversaryItem,
  OnThisDayAvatarHistoryItem,
  OnThisDayChatScope,
  OnThisDayCollectionItem,
  OnThisDayContactChangeItem,
  OnThisDayConvKind,
  OnThisDayConversation,
  OnThisDayDatalineItem,
  OnThisDayExpiredPhoto,
  OnThisDayFileItem,
  OnThisDayFriendBirthday,
  OnThisDayGroupBulletinItem,
  OnThisDayGroupEssenceItem,
  OnThisDayGuildDmItem,
  OnThisDayHighlight,
  OnThisDayMailItem,
  OnThisDayMemeItem,
  OnThisDayMemorySource,
  OnThisDayMonthMarkDay,
  OnThisDayMonthMarksOptions,
  OnThisDayMonthMarksResponse,
  OnThisDayOnlineEnrichmentOptions,
  OnThisDayOnlineEnrichmentResponse,
  OnThisDayPhoto,
  OnThisDayQueryOptions,
  OnThisDayQzoneMemoryItem,
  OnThisDayRandomOptions,
  OnThisDayRecalledItem,
  OnThisDayResponse,
  OnThisDayScope,
  OnThisDaySignatureItem,
  OnThisDaySportsStepsItem,
  OnThisDaySummary,
  OnThisDayYearSlice,
} from './types';

/** 与 `@weq/db` `packages/db/src/msg/group.ts` 完全同口径的群分区与同步占位排除条件。 */
const VALID_GROUP_PARTITION_SQL = `("40027" IS NOT NULL AND CAST("40027" AS TEXT) NOT IN ('', '0'))`;
const NOT_GROUP_SYNC_PLACEHOLDER_SQL = `("40800" IS NOT NULL OR COALESCE("40011", 0) != 1 OR COALESCE("40012", 0) != 1)`;

const SUMMARY_CACHE_VERSION = 3;
const DAY_INDEX_CACHE_VERSION = 1;
const ONLINE_CACHE_VERSION = 1;
const DAY_INDEX_LIVE_TTL_MS = 60 * 60 * 1000;
const ONLINE_CACHE_TODAY_TTL_MS = 6 * 60 * 60 * 1000;
const ONLINE_CACHE_PAST_TTL_MS = 24 * 60 * 60 * 1000;

const DEFAULT_MAX_CONVERSATIONS = 8;
const DEFAULT_MAX_PHOTOS = 16;
const DEFAULT_MAX_HIGHLIGHTS = 6;
const MAX_EXPIRED_PHOTO_META = 24;

/** 6 个 4 小时全天时段分桶（00-04 / 04-08 / 08-12 / 12-16 / 16-20 / 20-24）。 */
const DAY_BUCKET_COUNT = 6;
const DAY_BUCKET_SECONDS = DAY_SECONDS / DAY_BUCKET_COUNT;
const BUCKET_C2C_LIMIT = 100;
const BUCKET_GROUP_LIMIT = 150;
const PER_CONV_BUCKET_CANDIDATE_CAP = 20;
const TARGETED_CONV_ANCHOR_LIMIT = 12;

export interface OnThisDayOnlineProviders {
  /** 仅在查看「今日 MM-DD」时调用。 */
  getQzoneMemories?: (
    year: number,
    signal?: AbortSignal,
  ) => Promise<{
    feeds: Array<{
      uin: number;
      nickname: string;
      time: number;
      appid: number;
      key: string;
      html: string;
      actionHint?: string;
    }>;
    hasMore: boolean;
  }>;
  /** 历史个性签名分页读取。 */
  getSignatureHistory?: (
    targetUin: string,
    before?: number,
  ) => Promise<{
    items: Array<{
      id: string;
      text: string;
      action?: string | null;
      location?: string | null;
      createdAt: number;
      likes?: string | null;
    }>;
    nextCursor?: number | null;
    hasMore: boolean;
  }>;
  /** 本人历史头像分页读取。 */
  getSelfAvatarHistory?: (before?: number) => Promise<{
    items: Array<{
      id: string;
      thumbnailUrl: string;
      url: string;
      firstUsedAt: number | null;
      lastUsedAt: number | null;
    }>;
    nextCursor?: number | null;
    hasMore: boolean;
  }>;
  /** QQ 运动历史步数（beginDate/endDate 为 YYYYMMDD）。 */
  getYundongStepRecord?: (params: {
    targetUin: string;
    beginDate: string;
    endDate: string;
  }) => Promise<
    Array<{
      dateTimestamp: number;
      daySteps: number;
      praiseCount: number;
      praised: boolean;
    }>
  >;
  /** Tier 5 显式勾选可选：QQ 邮箱当日邮件（默认关闭）。 */
  listMailForDay?: (params: {
    startSec: number;
    endSec: number;
    year: number;
    month: number;
    day: number;
  }) => Promise<OnThisDayMailItem[]>;
}

export interface OnThisDayServiceOptions {
  /** 只读访问 `nt_msg.db` 的 `QqDb` 句柄。 */
  msgDb: QqDb;
  /** 可选只读 `group_info.db` 句柄（未传时自动降级到 `session` 仓库）。 */
  groupInfoDb?: QqDb;
  /** 可选只读 `profile_info.db` 句柄（未传时自动降级到 `session` 仓库）。 */
  profileInfoDb?: QqDb;
  /** 可选只读 `file_assistant.db` 句柄（未传时自动降级到 `session` 仓库）。 */
  fileAssistantDb?: QqDb;
  /** 可选只读 `guild_msg.db` 句柄（未传时自动降级到 `session` 仓库）。 */
  guildMsgDb?: QqDb;
  /** Tier 4 可选：WeQ 独立防撤回冷归档库路径（仅在文件存在时只读打开，永不新建）。 */
  recallArchiveDbPath?: string;
  /** Tier 4 可选：表情包博物馆索引库路径（仅在文件存在时只读打开，永不触发扫描）。 */
  memeMuseumDbPath?: string;
  /** Tier 4 可选：联系人历史库路径（`history.v2.sqlite`，仅在文件存在时只读打开）。 */
  contactHistoryDbPath?: string;
  /** Tier 3 / Tier 5 在线提供者（仅由 `getOnlineEnrichment` 或显式 `includeMail` 调用）。 */
  onlineProviders?: OnThisDayOnlineProviders;
  /** 本地派生缓存目录（存放轻量当日 summary、日密度索引与在线补全按日缓存，永不写进 `nt_msg.db`）。 */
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
  lastSendTime: number;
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
  onlineCacheStamp?: number;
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

interface OnlineCacheEnvelope {
  version: typeof ONLINE_CACHE_VERSION;
  uin: string;
  cacheKey: string;
  savedAt: number;
  data: OnThisDayOnlineEnrichmentResponse;
}

interface ExcludedConvSets {
  c2c: Set<string>;
  group: Set<string>;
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

function normalizeScopeInput(scope?: OnThisDayScope): OnThisDayScope {
  if (!scope || scope.kind === 'all') return { kind: 'all' };
  if (scope.kind === 'group') {
    const groupCode = scope.groupCode.trim();
    return groupCode ? { kind: 'group', groupCode } : { kind: 'all' };
  }
  const uid = scope.uid?.trim() || undefined;
  const uin = scope.uin?.trim() || undefined;
  const groupCodes = scope.groupCodes?.map((c) => c.trim()).filter(Boolean);
  if (!uid && !uin) return { kind: 'all' };
  return {
    kind: 'person',
    ...(uid ? { uid } : {}),
    ...(uin ? { uin } : {}),
    ...(groupCodes && groupCodes.length > 0 ? { groupCodes } : {}),
  };
}

function scopeCacheKey(scope: ResolvedScope): string {
  if (scope.kind === 'all') return 'all';
  if (scope.kind === 'group') return `group-${scope.groupCode}`;
  return `person-${scope.uid || scope.uin}`;
}

export class OnThisDayService {
  private readonly msgDb: QqDb;
  private readonly groupInfoDb?: QqDb;
  private readonly profileInfoDb?: QqDb;
  private readonly fileAssistantDb?: QqDb;
  private readonly guildMsgDb?: QqDb;
  private readonly recallArchiveDbPath?: string;
  private readonly memeMuseumDbPath?: string;
  private readonly contactHistoryDbPath?: string;
  private readonly onlineProviders?: OnThisDayOnlineProviders;
  private readonly cacheDir?: string;
  private readonly picDirOption?: string;
  private readonly mediaCacheDirOption?: string;
  private readonly hasLocalPhotoOption?: (photo: OnThisDayPhoto) => boolean | Promise<boolean>;
  private readonly now: () => number;
  private readonly random: () => number;

  private c2cCapPromise?: Promise<TableCapabilities>;
  private groupCapPromise?: Promise<TableCapabilities>;
  private botUidsPromise?: Promise<ReadonlySet<string>>;
  private yearsCache?: { revision?: string; savedAt: number; years: number[] };
  private dayIndexCache?: { revision?: string; savedAt: number; days: DayDensityEntry[] };
  private summaryMemoryCache?: {
    todayDateKey: string;
    dbIdentity?: string;
    onlineCacheStamp?: number;
    summary: OnThisDaySummary;
  };
  private readonly dirIndexCache = new Map<string, Promise<DirFileIndex | null>>();

  constructor(
    private readonly session: AccountSession,
    options: OnThisDayServiceOptions,
  ) {
    this.msgDb = options.msgDb;
    this.groupInfoDb = options.groupInfoDb;
    this.profileInfoDb = options.profileInfoDb;
    this.fileAssistantDb = options.fileAssistantDb;
    this.guildMsgDb = options.guildMsgDb;
    this.recallArchiveDbPath = options.recallArchiveDbPath;
    this.memeMuseumDbPath = options.memeMuseumDbPath;
    this.contactHistoryDbPath = options.contactHistoryDbPath;
    this.onlineProviders = options.onlineProviders;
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
    this.botUidsPromise = undefined;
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

  private async getBotUids(): Promise<ReadonlySet<string>> {
    if (this.botUidsPromise) return this.botUidsPromise;
    this.botUidsPromise = (async () => {
      try {
        if (this.session.profileInfo?.botUids) {
          return await this.session.profileInfo.botUids();
        }
      } catch {
        /* 静态/精简夹具无资料库时返回空集合 */
      }
      return new Set<string>();
    })();
    return this.botUidsPromise;
  }

  private isBotSender(uid: string, uin: string, botUids: ReadonlySet<string>): boolean {
    if (uid && botUids.has(uid)) return true;
    if (uin && /^\d+$/.test(uin)) {
      try {
        const res = classifyBotAccount({
          profile: {
            uid,
            uin: BigInt(uin),
            botMarkPresent: false,
            isEnterprise: false,
          },
        });
        if (res.isBot) return true;
      } catch {
        /* ignore */
      }
    }
    return false;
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

  private async resolveScope(raw?: OnThisDayScope): Promise<ResolvedScope> {
    const norm = normalizeScopeInput(raw);
    if (norm.kind === 'all') {
      return { kind: 'all', uid: '', uin: '', groupCode: '', groupCodes: null };
    }
    if (norm.kind === 'group') {
      return {
        kind: 'group',
        uid: '',
        uin: '',
        groupCode: norm.groupCode,
        groupCodes: new Set([norm.groupCode]),
      };
    }
    let uid = norm.uid ?? '';
    let uin = norm.uin ?? '';
    if (uid && !uin && this.session.uidMap?.uinByUid) {
      try {
        const mapped = this.session.uidMap.uinByUid(uid);
        if (mapped && mapped > 0n) uin = String(mapped);
      } catch {
        /* ignore */
      }
    }
    if (!uid && uin && /^\d+$/.test(uin)) {
      try {
        const mapped = this.session.uidMap?.uidByUin?.(BigInt(uin));
        if (mapped) uid = mapped;
      } catch {
        /* ignore */
      }
      if (!uid && this.session.profileInfo?.getUidByUin) {
        try {
          uid = (await this.session.profileInfo.getUidByUin(BigInt(uin))) || '';
        } catch {
          /* ignore */
        }
      }
    }
    return {
      kind: 'person',
      uid,
      uin,
      groupCode: '',
      groupCodes: norm.groupCodes && norm.groupCodes.length > 0 ? new Set(norm.groupCodes) : null,
    };
  }

  private async resolveExcludedConversations(options: {
    excludeHidden?: boolean;
    excludeDeleted?: boolean;
    excludedConversations?: Array<{ kind: OnThisDayConvKind; conv: string }>;
  }): Promise<ExcludedConvSets> {
    const c2c = new Set<string>();
    const group = new Set<string>();
    for (const item of options.excludedConversations ?? []) {
      const conv = item.conv?.trim();
      if (!conv) continue;
      if (item.kind === 'group') group.add(conv);
      else c2c.add(conv);
    }

    if (options.excludeHidden && this.session.hiddenSessions?.listHiddenSessions) {
      try {
        const rows = await this.session.hiddenSessions.listHiddenSessions();
        const inRecent = this.session.recentContacts?.hasTargetUids
          ? await this.session.recentContacts.hasTargetUids(rows.map((r) => r.targetUid))
          : null;
        for (const r of rows) {
          if (inRecent && !inRecent.has(r.targetUid)) continue;
          if (r.chatType === 'KCHATTYPEGROUP' || r.chatType === 2) group.add(r.targetUid);
          else if (r.targetUid) c2c.add(r.targetUid);
        }
      } catch {
        /* ignore */
      }
    }

    if (options.excludeDeleted && this.session.deletedSessions?.listDeletedSessions) {
      try {
        const rows = await this.session.deletedSessions.listDeletedSessions();
        const inRecent = this.session.recentContacts?.hasTargetUids
          ? await this.session.recentContacts.hasTargetUids(rows.map((r) => r.targetUid))
          : null;
        for (const r of rows) {
          if (inRecent?.has(r.targetUid)) continue;
          if (r.chatType === 2) group.add(r.targetUid);
          else if (r.targetUid) c2c.add(r.targetUid);
        }
      } catch {
        /* ignore */
      }
    }

    return { c2c, group };
  }

  private buildScopeClause(
    table: 'c2c_msg_table' | 'group_msg_table',
    columns: ReadonlySet<string>,
    scope: ResolvedScope,
    excluded: ExcludedConvSets,
  ): { clause: string; params: SqlValue[]; impossible?: boolean } {
    const clauses: string[] = [];
    const params: SqlValue[] = [];

    if (table === 'c2c_msg_table') {
      if (scope.kind === 'group') return { clause: '', params: [], impossible: true };
      if (scope.kind === 'person') {
        const sub: string[] = [];
        if (scope.uid && columns.has('40021')) {
          sub.push(`"40021" = ?`);
          params.push(scope.uid);
        }
        if (scope.uin && /^\d+$/.test(scope.uin) && columns.has('40030')) {
          sub.push(`"40030" = ?`);
          params.push(BigInt(scope.uin));
        }
        if (sub.length === 0) return { clause: '', params: [], impossible: true };
        clauses.push(`(${sub.join(' OR ')})`);
      }
      if (excluded.c2c.size > 0 && columns.has('40021')) {
        const list = [...excluded.c2c];
        clauses.push(`"40021" NOT IN (${list.map(() => '?').join(',')})`);
        params.push(...list);
      }
    } else {
      if (scope.kind === 'group') {
        clauses.push(`CAST("40027" AS TEXT) = ?`);
        params.push(scope.groupCode);
      } else if (scope.kind === 'person') {
        const senderSub: string[] = [];
        if (scope.uid && columns.has('40020')) {
          senderSub.push(`"40020" = ?`);
          params.push(scope.uid);
        }
        if (scope.uin && /^\d+$/.test(scope.uin) && columns.has('40033')) {
          senderSub.push(`"40033" = ?`);
          params.push(BigInt(scope.uin));
        }
        if (senderSub.length === 0) return { clause: '', params: [], impossible: true };
        clauses.push(`(${senderSub.join(' OR ')})`);
        if (scope.groupCodes && scope.groupCodes.size > 0) {
          const gList = [...scope.groupCodes];
          clauses.push(`CAST("40027" AS TEXT) IN (${gList.map(() => '?').join(',')})`);
          params.push(...gList);
        }
      }
      if (excluded.group.size > 0) {
        const list = [...excluded.group];
        clauses.push(`CAST("40027" AS TEXT) NOT IN (${list.map(() => '?').join(',')})`);
        params.push(...list);
      }
    }

    return { clause: clauses.join(' AND '), params };
  }

  private sourceReadContext(scope: ResolvedScope): SourceReadContext {
    return {
      session: this.session,
      msgDb: this.msgDb,
      groupInfoDb: this.groupInfoDb,
      profileInfoDb: this.profileInfoDb,
      fileAssistantDb: this.fileAssistantDb,
      guildMsgDb: this.guildMsgDb,
      recallArchiveDbPath: this.recallArchiveDbPath,
      memeMuseumDbPath: this.memeMuseumDbPath,
      contactHistoryDbPath: this.contactHistoryDbPath,
      scope,
    };
  }

  /**
   * 获取账号全历史存在消息的北京日历年份（严格基于 `"40050"`）。
   */
  async getAvailableYears(scopeInput?: OnThisDayScope): Promise<number[]> {
    const normalized = normalizeScopeInput(scopeInput);
    if (normalized.kind !== 'all') {
      const scope = await this.resolveScope(normalized);
      const tables = await Promise.all([
        this.readTableYears('c2c_msg_table', scope),
        this.readTableYears('group_msg_table', scope),
      ]);
      return [...new Set(tables.flat())].sort((a, b) => a - b);
    }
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

  private async readTableYears(
    table: 'c2c_msg_table' | 'group_msg_table',
    scope?: ResolvedScope,
  ): Promise<number[]> {
    const caps = await this.tableCaps(table);
    if (!caps.exists) return [];
    const extra =
      table === 'group_msg_table'
        ? this.groupExtraWhere(caps.columns)
        : this.c2cExtraWhere(caps.columns);
    let extraClause = extra ? ` AND (${extra})` : '';
    let scopeParams: SqlValue[] = [];
    if (scope) {
      const scoped = this.buildScopeClause(table, caps.columns, scope, {
        c2c: new Set(),
        group: new Set(),
      });
      if (scoped.impossible) return [];
      if (scoped.clause) {
        extraClause += ` AND (${scoped.clause})`;
        scopeParams = scoped.params;
      }
    }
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
          [after, BigInt(MAX_VALID_SEND_TIME_SECONDS), ...scopeParams],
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
        [BigInt(MAX_VALID_SEND_TIME_SECONDS), ...scopeParams],
      );
      for (const row of rows) {
        const y = Number(row[0]);
        if (Number.isInteger(y) && y >= 1970 && y <= 9999) years.add(y);
      }
    }
    return [...years].sort((a, b) => a - b);
  }

  /**
   * 按北京时间指定月-日（跨年 MM-DD）或单日（传入 `year` 时为 YYYY-MM-DD）切片。
   */
  async getDay(options: OnThisDayQueryOptions = {}): Promise<OnThisDayResponse> {
    const today = beijingCalendarParts(this.now());
    const month = options.month ?? today.month;
    const day = options.day ?? today.day;
    if (!isValidMonthDay(month, day)) {
      throw new Error(`无效的日期：${month} 月 ${day} 日`);
    }
    if (options.year !== undefined) {
      if (!Number.isInteger(options.year) || options.year < 1970 || options.year > 9999) {
        throw new Error(`无效的年份：${options.year}`);
      }
      if (month === 2 && day === 29 && !isLeapYear(options.year)) {
        throw new Error(`${options.year} 年没有 2 月 29 日`);
      }
    }

    const singleYear = options.year;
    const includeCurrentYear =
      singleYear !== undefined ? true : (options.includeCurrentYear ?? true);
    const chatScope: OnThisDayChatScope = options.chatScope ?? 'all';
    const normalizedScope = normalizeScopeInput(options.scope);
    const resolvedScope = await this.resolveScope(normalizedScope);
    const excluded = await this.resolveExcludedConversations(options);
    const maxConversations = Math.max(
      1,
      Math.min(20, options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS),
    );
    const maxPhotos = Math.max(0, Math.min(48, options.maxPhotos ?? DEFAULT_MAX_PHOTOS));
    const maxHighlights = Math.max(
      0,
      Math.min(16, options.maxHighlights ?? DEFAULT_MAX_HIGHLIGHTS),
    );

    const enabledSet = options.enabledSources ? new Set(options.enabledSources) : null;
    const isEnabled = (source: OnThisDayMemorySource): boolean => {
      if (source === 'mail') {
        return options.includeMail === true || Boolean(enabledSet?.has('mail'));
      }
      return enabledSet ? enabledSet.has(source) : true;
    };

    const availableYears = await this.getAvailableYears();
    const hasAnyHistory = availableYears.length > 0;
    const candidateYears =
      singleYear !== undefined
        ? [singleYear]
        : availableYears
            .filter((year) => {
              if (!includeCurrentYear && year >= today.year) return false;
              if (year > today.year) return false;
              if (month === 2 && day === 29 && !isLeapYear(year)) return false;
              return true;
            })
            .sort((a, b) => b - a);

    const { slices, birthdays } = await this.buildMultiSourceDaySlices({
      candidateYears,
      singleYear,
      month,
      day,
      todayYear: today.year,
      includeCurrentYear,
      chatScope,
      scope: resolvedScope,
      excluded,
      maxConversations,
      maxPhotos,
      maxHighlights,
      isEnabled,
    });

    const totalMessagesAcrossYears = slices.reduce((sum, s) => sum + s.totalMessages, 0);
    const earliestYear = slices.length ? slices[slices.length - 1]!.year : null;

    return {
      month,
      day,
      ...(singleYear !== undefined ? { singleYear } : {}),
      todayYear: today.year,
      todayMonth: today.month,
      todayDay: today.day,
      isToday: month === today.month && day === today.day,
      isBlindBox: false,
      scope: normalizedScope,
      chatScope,
      totalYears: slices.length,
      earliestYear,
      totalMessagesAcrossYears,
      hasAnyHistory,
      birthdays,
      years: slices,
    };
  }

  /**
   * 盲盒穿越：从账号真实存在消息的历史日期中随机抽取一天（支持对象 scope 过滤）。
   */
  async randomDay(options: OnThisDayRandomOptions = {}): Promise<OnThisDayResponse> {
    const today = beijingCalendarParts(this.now());
    const todayKey = formatBeijingDateKey(today.year, today.month, today.day);
    const excludeSet = new Set(options.excludeDateKeys ?? []);
    const excludeCurrentDay = options.excludeCurrentDay ?? true;
    const includeCurrentYear = options.includeCurrentYear ?? true;
    const chatScope: OnThisDayChatScope = options.chatScope ?? 'all';
    const normalizedScope = normalizeScopeInput(options.scope);
    const resolvedScope = await this.resolveScope(normalizedScope);
    const excluded = await this.resolveExcludedConversations(options);

    const allDays =
      resolvedScope.kind === 'all' &&
      chatScope === 'all' &&
      excluded.c2c.size === 0 &&
      excluded.group.size === 0
        ? await this.getDayDensityIndex()
        : await this.queryScopedDayDensityIndex(resolvedScope, chatScope, excluded);

    if (allDays.length === 0) {
      const empty = await this.getDay({
        includeCurrentYear,
        chatScope,
        scope: normalizedScope,
        excludeHidden: options.excludeHidden,
        excludeDeleted: options.excludeDeleted,
        excludedConversations: options.excludedConversations,
      });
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
      const empty = await this.getDay({
        includeCurrentYear,
        chatScope,
        scope: normalizedScope,
      });
      return { ...empty, isBlindBox: true };
    }

    const candidates = this.pickWeightedCandidates(pool, Math.min(3, pool.length));
    let best: { entry: DayDensityEntry; response: OnThisDayResponse; richness: number } | null =
      null;

    for (const entry of candidates) {
      const response = await this.getDay({
        month: entry.month,
        day: entry.day,
        includeCurrentYear,
        chatScope,
        scope: normalizedScope,
        excludeHidden: options.excludeHidden,
        excludeDeleted: options.excludeDeleted,
        excludedConversations: options.excludedConversations,
      });
      const focusYear = response.years.find((y) => y.year === entry.year) ?? response.years[0];
      if (!focusYear) continue;
      const richness =
        focusYear.photos.length * 14 +
        focusYear.highlights.length * 6 +
        (focusYear.collections.length + focusYear.groupEssences.length) * 8 +
        Math.min(focusYear.totalMessages, 80) * 0.4 +
        response.years.length * 4;
      if (!best || richness > best.richness) {
        best = { entry, response, richness };
      }
      if (focusYear.photos.length >= 2 && focusYear.highlights.length >= 2) break;
    }

    if (!best) {
      const fallback = candidates[0]!;
      const response = await this.getDay({
        month: fallback.month,
        day: fallback.day,
        includeCurrentYear,
        chatScope,
        scope: normalizedScope,
        excludeHidden: options.excludeHidden,
        excludeDeleted: options.excludeDeleted,
        excludedConversations: options.excludedConversations,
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
   * 极轻量 `summary` 接口：专供 ChatHome 底部回忆胶囊与未来每日简报使用。
   * - 与 `getDay` 共用完全同一条多源切片管线与相同默认采样限额，保证 100% 锚点一致；
   * - 仅看历史上往年（`year < todayYear`）+ 今日好友生日，绝不纳入 `anti_recall`；
   * - 若磁盘上已有今日在线补全缓存（空间回忆/历史签名），零网络直接水合并纳入候选；
   * - 按北京日历日缓存，不阻塞启动。
   */
  async getSummary(options: { forceRefresh?: boolean } = {}): Promise<OnThisDaySummary> {
    const today = beijingCalendarParts(this.now());
    const todayDateKey = formatBeijingDateKey(today.year, today.month, today.day);
    const dbIdentity = reportDatabaseIdentity(this.session.msgDbPath);
    const uin = String(this.session.context.uin ?? '');
    const onlineKey = this.onlineCacheKey(today.month, today.day, undefined, 'all', false);
    // 只缓存了带 QQ 邮箱的版本时，也要让摘要缓存随对应文件更新。
    const onlineStamp = Math.max(
      this.readOnlineCacheStamp(onlineKey) ?? 0,
      this.readOnlineCacheStamp(`${onlineKey}-mail`) ?? 0,
    );

    if (
      !options.forceRefresh &&
      this.summaryMemoryCache &&
      this.summaryMemoryCache.todayDateKey === todayDateKey &&
      this.summaryMemoryCache.dbIdentity === dbIdentity &&
      (this.summaryMemoryCache.onlineCacheStamp ?? 0) === onlineStamp
    ) {
      return this.summaryMemoryCache.summary;
    }

    if (!options.forceRefresh) {
      const disk = await this.readSummaryDiskCache(todayDateKey, uin, dbIdentity, onlineStamp);
      if (disk) {
        this.summaryMemoryCache = {
          todayDateKey,
          dbIdentity,
          onlineCacheStamp: onlineStamp,
          summary: disk,
        };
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

    const scope: ResolvedScope = { kind: 'all', uid: '', uin: '', groupCode: '', groupCodes: null };
    const { slices, birthdays } = await this.buildMultiSourceDaySlices({
      candidateYears: pastYears,
      singleYear: undefined,
      month: today.month,
      day: today.day,
      todayYear: today.year,
      includeCurrentYear: false,
      chatScope: 'all',
      scope,
      excluded: { c2c: new Set(), group: new Set() },
      maxConversations: DEFAULT_MAX_CONVERSATIONS,
      maxPhotos: DEFAULT_MAX_PHOTOS,
      maxHighlights: DEFAULT_MAX_HIGHLIGHTS,
      // 胶囊绝不拉防撤回、绝不触发邮箱
      isEnabled: (source) => source !== 'anti_recall' && source !== 'mail',
    });

    const summary = composeSummaryFromSlices(slices, birthdays, today, todayDateKey, this.now());
    this.summaryMemoryCache = {
      todayDateKey,
      dbIdentity,
      onlineCacheStamp: onlineStamp,
      summary,
    };
    await this.writeSummaryDiskCache(todayDateKey, uin, dbIdentity, onlineStamp, summary);
    return summary;
  }

  /**
   * 「时光日历」月历格标记 API：一次返回整月每日消息量、是否命中往年同日回忆、
   * 以及 Tier 1/2/4 特殊来源标记，支持 `all / person / group` 范围筛选。
   */
  async getMonthMarks(options: OnThisDayMonthMarksOptions): Promise<OnThisDayMonthMarksResponse> {
    if (!Number.isInteger(options.year) || options.year < 1970 || options.year > 9999) {
      throw new Error(`无效的年份：${options.year}`);
    }
    if (!Number.isInteger(options.month) || options.month < 1 || options.month > 12) {
      throw new Error(`无效的月份：${options.month}`);
    }

    const {
      startSec,
      endSec,
      days: daysCount,
    } = beijingMonthUnixRange(options.year, options.month);
    const chatScope: OnThisDayChatScope = options.chatScope ?? 'all';
    const normalizedScope = normalizeScopeInput(options.scope);
    const resolvedScope = await this.resolveScope(normalizedScope);
    const excluded = await this.resolveExcludedConversations(options);

    const [c2cDaily, groupDaily, specialMarks, densityIndex] = await Promise.all([
      chatScope !== 'group'
        ? this.queryMonthDailyCounts('c2c_msg_table', startSec, endSec, resolvedScope, excluded)
        : Promise.resolve(new Map<number, number>()),
      chatScope !== 'c2c'
        ? this.queryMonthDailyCounts('group_msg_table', startSec, endSec, resolvedScope, excluded)
        : Promise.resolve(new Map<number, number>()),
      readMonthSpecialMarks(
        this.sourceReadContext(resolvedScope),
        options.year,
        options.month,
        startSec,
        endSec,
      ),
      resolvedScope.kind === 'all' &&
      chatScope === 'all' &&
      excluded.c2c.size === 0 &&
      excluded.group.size === 0
        ? this.getDayDensityIndex()
        : this.queryScopedDayDensityIndex(resolvedScope, chatScope, excluded),
    ]);

    // 计算本月哪几天在「其他历史年份」也存在同月同日消息
    const otherYearDays = new Set<number>();
    for (const entry of densityIndex) {
      if (entry.month === options.month && entry.year !== options.year && entry.count > 0) {
        otherYearDays.add(entry.day);
      }
    }

    const daysRecord: Record<string, OnThisDayMonthMarkDay> = {};
    const dayList: OnThisDayMonthMarkDay[] = [];

    for (let d = 1; d <= daysCount; d++) {
      const c2cCount = c2cDaily.get(d) ?? 0;
      const groupCount = groupDaily.get(d) ?? 0;
      const messageCount = c2cCount + groupCount;
      const sources: OnThisDayMemorySource[] = [];
      if (messageCount > 0) sources.push('chat_highlight');
      const hasBirthday = specialMarks.birthdays.has(d);
      const hasAnniversary = specialMarks.anniversaries.has(d);
      const hasCollection = specialMarks.collections.has(d);
      const hasEssence = specialMarks.essences.has(d);
      if (hasBirthday) sources.push('friend_birthday');
      if (hasAnniversary) sources.push('group_anniversary');
      if (hasCollection) sources.push('collection');
      if (hasEssence) sources.push('group_essence');
      if (specialMarks.bulletins.has(d)) sources.push('group_bulletin');
      if (specialMarks.dataline.has(d)) sources.push('dataline');
      if (specialMarks.files.has(d)) sources.push('file_assistant');
      if (specialMarks.guildDms.has(d)) sources.push('guild_dm');
      if (specialMarks.antiRecall.has(d)) sources.push('anti_recall');
      if (specialMarks.memes.has(d)) sources.push('meme_first_seen');
      if (specialMarks.contactChanges.has(d)) sources.push('contact_change');

      const specialCount = sources.filter((s) => s !== 'chat_highlight').length;
      const hasOnThisDayMemories = otherYearDays.has(d);
      const dateKey = formatBeijingDateKey(options.year, options.month, d);

      const mark: OnThisDayMonthMarkDay = {
        day: d,
        dateKey,
        messageCount,
        c2cCount,
        groupCount,
        hasOnThisDayMemories,
        sources,
        specialCount,
        ...(hasBirthday ? { hasBirthday: true } : {}),
        ...(hasAnniversary ? { hasAnniversary: true } : {}),
        ...(hasCollection ? { hasCollection: true } : {}),
        ...(hasEssence ? { hasEssence: true } : {}),
      };

      if (messageCount > 0 || specialCount > 0 || hasOnThisDayMemories) {
        daysRecord[dateKey] = mark;
        dayList.push(mark);
      }
    }

    return {
      year: options.year,
      month: options.month,
      daysInMonth: daysCount,
      scope: normalizedScope,
      days: daysRecord,
      dayList,
    };
  }

  /**
   * Tier 3（+ Tier 5 显式勾选邮箱）在线懒加载补全：
   * - 按日落盘缓存，绝不阻塞首屏；
   * - `getQzoneMemories(year)` 严格只在查看「今日 MM-DD」时调用；
   * - 成功后刷新当日缓存，同时使主页 `summary` 内存缓存失效以便纳入空间/签名高光。
   */
  async getOnlineEnrichment(
    options: OnThisDayOnlineEnrichmentOptions = {},
  ): Promise<OnThisDayOnlineEnrichmentResponse> {
    const today = beijingCalendarParts(this.now());
    const month = options.month ?? today.month;
    const day = options.day ?? today.day;
    if (!isValidMonthDay(month, day)) {
      throw new Error(`无效的日期：${month} 月 ${day} 日`);
    }
    const singleYear = options.year;
    const isToday = month === today.month && day === today.day;
    const resolvedScope = await this.resolveScope(options.scope);
    const includeMail = options.includeMail === true;
    const scopeKey = scopeCacheKey(resolvedScope);
    const cacheKey = this.onlineCacheKey(month, day, singleYear, scopeKey, includeMail);

    if (!options.forceRefresh) {
      const cached = await this.readOnlineEnrichmentDiskCache(cacheKey, isToday);
      if (cached) {
        return { ...cached, fromCache: true };
      }
    }

    const providers = this.onlineProviders;
    const selfUin = String(this.session.context.uin ?? '');
    const targetPersonUin = resolvedScope.kind === 'person' ? resolvedScope.uin || '' : selfUin;
    // 指定群聊没有可按人查询的在线来源（空间、签名、头像、步数和邮箱都属于账号或联系人）。
    if (resolvedScope.kind === 'group') {
      return {
        month,
        day,
        ...(singleYear !== undefined ? { singleYear } : {}),
        isToday,
        fromCache: false,
        fetchedAt: this.now(),
        qzoneMemories: [],
        qzonePhotos: [],
        signatures: [],
        avatars: [],
        sportsSteps: [],
        mails: [],
        errors: {},
      };
    }

    const availableYears =
      options.years && options.years.length > 0
        ? options.years
        : singleYear !== undefined
          ? [singleYear]
          : (await this.getAvailableYears()).filter((y) => y < today.year);

    const targetYears = [...new Set(availableYears)]
      .filter((y) => y >= 1970 && y <= today.year && (month !== 2 || day !== 29 || isLeapYear(y)))
      .sort((a, b) => b - a);

    const qzoneMemories: OnThisDayQzoneMemoryItem[] = [];
    const qzonePhotos: OnThisDayPhoto[] = [];
    const signatures: OnThisDaySignatureItem[] = [];
    const avatars: OnThisDayAvatarHistoryItem[] = [];
    const sportsSteps: OnThisDaySportsStepsItem[] = [];
    const mails: OnThisDayMailItem[] = [];
    const errors: OnThisDayOnlineEnrichmentResponse['errors'] = {};

    // 1. QQ 空间官方那年今日（严格仅查看今日 MM-DD 时调用）
    let qzoneSkippedReason: OnThisDayOnlineEnrichmentResponse['qzoneSkippedReason'];
    const wantQzone = options.includeQzone ?? true;
    if (!wantQzone) {
      qzoneSkippedReason = 'disabled';
    } else if (!isToday) {
      qzoneSkippedReason = 'only_supported_for_today';
    } else if (!providers?.getQzoneMemories) {
      qzoneSkippedReason = 'provider_unavailable';
    } else {
      const qzoneYears =
        singleYear !== undefined
          ? singleYear < today.year
            ? [singleYear]
            : []
          : targetYears.filter((y) => y < today.year).slice(0, 8);
      // 若本地尚无历史聊天年份，也探测近 3 年空间回忆
      const yearsToFetch =
        qzoneYears.length > 0
          ? qzoneYears
          : singleYear !== undefined
            ? []
            : [today.year - 1, today.year - 2, today.year - 3].filter((y) => y >= 2005);

      const seenFeed = new Set<string>();
      for (const yr of yearsToFetch) {
        try {
          const res = await providers.getQzoneMemories(yr);
          for (const feed of res.feeds ?? []) {
            const feedUin = String(feed.uin || '');
            if (
              resolvedScope.kind === 'person' &&
              resolvedScope.uin &&
              feedUin !== resolvedScope.uin
            ) {
              continue;
            }
            const ts = normalizeUnixSeconds(feed.time);
            const parts = ts > 0 ? beijingCalendarParts(ts * 1000) : null;
            const feedYear = parts?.year ?? yr;
            if (singleYear !== undefined && feedYear !== singleYear) continue;
            const key = `${feedYear}:${feed.key || ts}`;
            if (seenFeed.has(key)) continue;
            seenFeed.add(key);

            const extracted = extractQzoneHtmlSummary(feed.html || '');
            const id = `qzone:${feedYear}:${feed.key || ts}`;
            qzoneMemories.push({
              id,
              year: feedYear,
              key: feed.key || String(ts),
              uin: feedUin,
              nickname: feed.nickname || feedUin || 'QQ 空间',
              appid: feed.appid || 0,
              text: extracted.text,
              imageUrls: extracted.imageUrls,
              timestamp: ts || beijingDayUnixRange(feedYear, month, day).startSec,
              timeText: ts > 0 ? formatBeijingTime(ts) : '00:00',
            });

            extracted.imageUrls.forEach((url, idx) => {
              qzonePhotos.push({
                id: `qzone-photo:${feedYear}:${feed.key || ts}:${idx}`,
                fileName: `qzone_${feedYear}_${idx}.jpg`,
                fileToken: '',
                originalUrl: url,
                thumbnailUrl: url,
                imgWidth: 0,
                imgHeight: 0,
                fileSize: 0,
                kind: 'c2c',
                conv: feedUin,
                convName: feed.nickname ? `${feed.nickname} · QQ 空间` : 'QQ 空间',
                senderName: feed.nickname || 'QQ 空间',
                senderUid: '',
                senderUin: feedUin,
                msgId: feed.key || String(ts),
                msgSeq: '',
                sendTime: ts || beijingDayUnixRange(feedYear, month, day).startSec,
                timeText: ts > 0 ? formatBeijingTime(ts) : '00:00',
                source: 'qzone',
                isLocalCached: false,
              });
            });
          }
        } catch (error) {
          errors.qzone = error instanceof Error ? error.message : String(error);
          break;
        }
      }
    }

    // 2. 历史个性签名
    const wantSignatures = options.includeSignatures ?? true;
    if (wantSignatures && providers?.getSignatureHistory && targetPersonUin) {
      try {
        let cursor: number | undefined;
        const seenSig = new Set<string>();
        for (let page = 0; page < 10; page++) {
          const res = await providers.getSignatureHistory(targetPersonUin, cursor);
          for (const item of res.items ?? []) {
            const ts = normalizeUnixSeconds(item.createdAt);
            if (ts <= 0) continue;
            const p = beijingCalendarParts(ts * 1000);
            if (p.month !== month || p.day !== day) continue;
            if (singleYear !== undefined && p.year !== singleYear) continue;
            if (seenSig.has(item.id)) continue;
            seenSig.add(item.id);
            signatures.push({
              id: `sig:${item.id}`,
              year: p.year,
              targetUin: targetPersonUin,
              text: item.text,
              ...(item.action ? { action: item.action } : {}),
              ...(item.location ? { location: item.location } : {}),
              ...(item.likes ? { likes: item.likes } : {}),
              timestamp: ts,
              timeText: formatBeijingTime(ts),
            });
          }
          if (!res.hasMore || !res.nextCursor || res.nextCursor === cursor) break;
          cursor = res.nextCursor;
        }
      } catch (error) {
        errors.signatures = error instanceof Error ? error.message : String(error);
      }
    }

    // 3. 本人历史头像
    const wantAvatars = options.includeAvatars ?? true;
    if (wantAvatars && providers?.getSelfAvatarHistory && resolvedScope.kind === 'all') {
      try {
        let cursor: number | undefined;
        const seenAv = new Set<string>();
        for (let page = 0; page < 6; page++) {
          const res = await providers.getSelfAvatarHistory(cursor);
          for (const item of res.items ?? []) {
            const firstSec = normalizeUnixSeconds(item.firstUsedAt);
            const lastSec = normalizeUnixSeconds(item.lastUsedAt);
            if (seenAv.has(item.id)) continue;

            let matchedYear: number | null = null;
            let matchKind: 'changed_on_day' | 'used_on_day' = 'changed_on_day';
            let ts = firstSec || lastSec;

            if (singleYear !== undefined) {
              const { startSec, endSec } = beijingDayUnixRange(singleYear, month, day);
              if (firstSec >= startSec && firstSec < endSec) {
                matchedYear = singleYear;
                matchKind = 'changed_on_day';
                ts = firstSec;
              } else if (
                firstSec > 0 &&
                firstSec <= endSec &&
                (lastSec === 0 || lastSec >= startSec)
              ) {
                matchedYear = singleYear;
                matchKind = 'used_on_day';
                ts = firstSec;
              }
            } else {
              for (const candidateSec of [firstSec, lastSec]) {
                if (candidateSec <= 0) continue;
                const p = beijingCalendarParts(candidateSec * 1000);
                if (p.month === month && p.day === day) {
                  matchedYear = p.year;
                  matchKind = candidateSec === firstSec ? 'changed_on_day' : 'used_on_day';
                  ts = candidateSec;
                  break;
                }
              }
            }

            if (matchedYear !== null) {
              seenAv.add(item.id);
              avatars.push({
                id: `avatar:${item.id}`,
                year: matchedYear,
                url: item.url,
                thumbnailUrl: item.thumbnailUrl || item.url,
                firstUsedAt: firstSec || null,
                lastUsedAt: lastSec || null,
                matchKind,
                timestamp: ts,
                timeText: ts > 0 ? formatBeijingTime(ts) : '00:00',
              });
            }
          }
          if (!res.hasMore || !res.nextCursor || res.nextCursor === cursor) break;
          cursor = res.nextCursor;
        }
      } catch (error) {
        errors.avatars = error instanceof Error ? error.message : String(error);
      }
    }

    // 4. QQ 运动历史步数
    const wantSports = options.includeSports ?? true;
    if (wantSports && providers?.getYundongStepRecord && targetPersonUin) {
      const sportsYears = (singleYear !== undefined ? [singleYear] : targetYears).slice(0, 5);
      for (const yr of sportsYears) {
        try {
          const ymd = formatBeijingYmdCompact(yr, month, day);
          const records = await providers.getYundongStepRecord({
            targetUin: targetPersonUin,
            beginDate: ymd,
            endDate: ymd,
          });
          for (const rec of records ?? []) {
            if (rec.daySteps <= 0) continue;
            const dateKey = formatBeijingDateKey(yr, month, day);
            sportsSteps.push({
              id: `sports:${dateKey}:${targetPersonUin}`,
              year: yr,
              dateKey,
              targetUin: targetPersonUin,
              daySteps: rec.daySteps,
              praiseCount: rec.praiseCount ?? 0,
              timestamp:
                normalizeUnixSeconds(rec.dateTimestamp) ||
                beijingDayUnixRange(yr, month, day).startSec,
            });
          }
        } catch (error) {
          errors.sports = error instanceof Error ? error.message : String(error);
          break;
        }
      }
    }

    // 5. Tier 5：QQ 邮箱当日邮件（严格默认关闭，仅 includeMail === true 时查询）
    if (includeMail && providers?.listMailForDay) {
      const mailYears = (singleYear !== undefined ? [singleYear] : targetYears).slice(0, 5);
      for (const yr of mailYears) {
        try {
          const { startSec, endSec } = beijingDayUnixRange(yr, month, day);
          const items = await providers.listMailForDay({
            startSec,
            endSec,
            year: yr,
            month,
            day,
          });
          mails.push(...items);
        } catch (error) {
          errors.mail = error instanceof Error ? error.message : String(error);
          break;
        }
      }
    }

    const fetchedAt = this.now();
    const response: OnThisDayOnlineEnrichmentResponse = {
      month,
      day,
      ...(singleYear !== undefined ? { singleYear } : {}),
      isToday,
      fromCache: false,
      fetchedAt,
      ...(qzoneSkippedReason ? { qzoneSkippedReason } : {}),
      qzoneMemories,
      qzonePhotos,
      signatures,
      avatars,
      sportsSteps,
      mails,
      errors,
    };

    await this.writeOnlineEnrichmentDiskCache(cacheKey, response);
    // 今日默认全局缓存更新后，清除 summary 内存缓存，让主页胶囊立即吃到空间与签名
    if (isToday && singleYear === undefined && scopeKey === 'all') {
      this.summaryMemoryCache = undefined;
    }
    return response;
  }

  // ── 统一多源年度切片核心管线（getDay 与 getSummary 共享同一实现） ───────────

  private async buildMultiSourceDaySlices(params: {
    candidateYears: readonly number[];
    singleYear: number | undefined;
    month: number;
    day: number;
    todayYear: number;
    includeCurrentYear: boolean;
    chatScope: OnThisDayChatScope;
    scope: ResolvedScope;
    excluded: ExcludedConvSets;
    maxConversations: number;
    maxPhotos: number;
    maxHighlights: number;
    isEnabled: (source: OnThisDayMemorySource) => boolean;
  }): Promise<{ slices: OnThisDayYearSlice[]; birthdays: OnThisDayFriendBirthday[] }> {
    const {
      candidateYears,
      singleYear,
      month,
      day,
      todayYear,
      includeCurrentYear,
      chatScope,
      scope,
      excluded,
      maxConversations,
      maxPhotos,
      maxHighlights,
      isEnabled,
    } = params;

    const srcCtx = this.sourceReadContext(scope);
    const maxAllowedYear =
      singleYear !== undefined ? singleYear : includeCurrentYear ? todayYear : todayYear - 1;
    const matchTarget: DayMatchTarget = {
      month,
      day,
      allowedYears: singleYear !== undefined ? new Set([singleYear]) : null,
      maxYear: maxAllowedYear,
    };

    // 1. 聊天消息逐年聚合（严格 40050 半开区间，零 BLOB 读）
    const chatByYear = new Map<
      number,
      {
        year: number;
        startSec: number;
        endSec: number;
        c2cAggs: RawConvAgg[];
        groupAggs: RawConvAgg[];
        c2cTotal: number;
        groupTotal: number;
      }
    >();

    for (const year of candidateYears) {
      const { startSec, endSec } = beijingDayUnixRange(year, month, day);
      const [c2cAggs, groupAggs] = await Promise.all([
        chatScope !== 'group'
          ? this.aggregateC2cDay(startSec, endSec, scope, excluded)
          : Promise.resolve([]),
        chatScope !== 'c2c'
          ? this.aggregateGroupDay(startSec, endSec, scope, excluded)
          : Promise.resolve([]),
      ]);
      const c2cTotal = c2cAggs.reduce((s, r) => s + r.messageCount, 0);
      const groupTotal = groupAggs.reduce((s, r) => s + r.messageCount, 0);
      if (c2cTotal + groupTotal > 0) {
        chatByYear.set(year, {
          year,
          startSec,
          endSec,
          c2cAggs,
          groupAggs,
          c2cTotal,
          groupTotal,
        });
      }
    }

    // 2. 并行读取不依赖具体年份集合的 Tier 1 来源 + 本地当日在线缓存（零网络！）
    const emptyNames: NameLookupLike = {
      groupNames: new Map(),
      userNames: new Map(),
      userUins: new Map(),
      userAvatars: new Map(),
    };
    const isTodayDay =
      month === beijingCalendarParts(this.now()).month &&
      day === beijingCalendarParts(this.now()).day;
    const scopeKey = scopeCacheKey(scope);
    const directOnlineKeys = [
      this.onlineCacheKey(month, day, singleYear, scopeKey, false),
      this.onlineCacheKey(month, day, singleYear, scopeKey, true),
    ];
    const fallbackOnlineKeys =
      singleYear !== undefined
        ? [
            this.onlineCacheKey(month, day, undefined, scopeKey, false),
            this.onlineCacheKey(month, day, undefined, scopeKey, true),
          ]
        : [];
    const [birthdays, collectionsByYear, cachedOnline] = await Promise.all([
      isEnabled('friend_birthday')
        ? readFriendBirthdaysForMonthDay(srcCtx, month, day, singleYear ?? todayYear)
        : Promise.resolve<OnThisDayFriendBirthday[]>([]),
      isEnabled('collection')
        ? readCollectionsForDay(srcCtx, matchTarget)
        : Promise.resolve(new Map<number, OnThisDayCollectionItem[]>()),
      (async () => {
        for (const key of directOnlineKeys) {
          const hit = await this.readOnlineEnrichmentDiskCache(key, isTodayDay);
          if (hit) return hit;
        }
        for (const key of fallbackOnlineKeys) {
          const hit = await this.readOnlineEnrichmentDiskCache(key, isTodayDay);
          if (hit) return hit;
        }
        return null;
      })(),
    ]);

    // 3. 汇总全部有数据的年份集合（聊天 + 收藏 + 缓存在线 + 单日指定年）
    const activeYearSet = new Set<number>(chatByYear.keys());
    for (const y of collectionsByYear.keys()) activeYearSet.add(y);
    if (cachedOnline) {
      for (const q of cachedOnline.qzoneMemories) {
        if (q.year <= maxAllowedYear && (singleYear === undefined || q.year === singleYear)) {
          activeYearSet.add(q.year);
        }
      }
      for (const s of cachedOnline.signatures) {
        if (s.year <= maxAllowedYear && (singleYear === undefined || s.year === singleYear)) {
          activeYearSet.add(s.year);
        }
      }
      for (const a of cachedOnline.avatars) {
        if (a.year <= maxAllowedYear && (singleYear === undefined || a.year === singleYear)) {
          activeYearSet.add(a.year);
        }
      }
      for (const sp of cachedOnline.sportsSteps) {
        if (sp.year <= maxAllowedYear && (singleYear === undefined || sp.year === singleYear)) {
          activeYearSet.add(sp.year);
        }
      }
    }

    // 也先探测一次无需按年拆查的 Tier 1（精华/公告/纪念日）与文件助手，以便发现无聊天的纯纪念日年份
    const [essencesPre, bulletinsPre, anniversariesPre, filesPre] = await Promise.all([
      isEnabled('group_essence')
        ? readGroupEssencesForDay(srcCtx, matchTarget, emptyNames)
        : Promise.resolve(new Map<number, OnThisDayGroupEssenceItem[]>()),
      isEnabled('group_bulletin')
        ? readGroupBulletinsForDay(srcCtx, matchTarget, emptyNames)
        : Promise.resolve(new Map<number, OnThisDayGroupBulletinItem[]>()),
      isEnabled('group_anniversary') || isEnabled('friend_anniversary')
        ? readAnniversariesForDay(srcCtx, matchTarget, emptyNames)
        : Promise.resolve(new Map<number, OnThisDayAnniversaryItem[]>()),
      isEnabled('file_assistant')
        ? readFileAssistantForDay(srcCtx, matchTarget, emptyNames)
        : Promise.resolve(new Map<number, OnThisDayFileItem[]>()),
    ]);
    for (const y of essencesPre.keys()) activeYearSet.add(y);
    for (const y of bulletinsPre.keys()) activeYearSet.add(y);
    for (const y of anniversariesPre.keys()) activeYearSet.add(y);
    for (const y of filesPre.keys()) activeYearSet.add(y);

    // 对于按年份范围查询的 Tier 2 / Tier 4，候选年份 = activeYearSet ∪ candidateYears
    const probeYears = [...new Set([...activeYearSet, ...candidateYears])]
      .filter((y) => y <= maxAllowedYear && (singleYear === undefined || y === singleYear))
      .sort((a, b) => b - a);

    const [datalineByYear, guildDmsByYear, antiRecallPre, memesPre, contactChangesPre] =
      await Promise.all([
        isEnabled('dataline')
          ? readDatalineForDay(srcCtx, probeYears, month, day)
          : Promise.resolve(new Map<number, OnThisDayDatalineItem[]>()),
        isEnabled('guild_dm')
          ? readGuildDmsForDay(srcCtx, probeYears, month, day)
          : Promise.resolve(new Map<number, OnThisDayGuildDmItem[]>()),
        isEnabled('anti_recall')
          ? readAntiRecallForDay(srcCtx, matchTarget, emptyNames)
          : Promise.resolve(new Map<number, OnThisDayRecalledItem[]>()),
        isEnabled('meme_first_seen')
          ? Promise.resolve(readFirstSeenMemesForDay(srcCtx, probeYears, month, day, emptyNames))
          : Promise.resolve(new Map<number, OnThisDayMemeItem[]>()),
        isEnabled('contact_change')
          ? Promise.resolve(readContactChangesForDay(srcCtx, probeYears, month, day, emptyNames))
          : Promise.resolve(new Map<number, OnThisDayContactChangeItem[]>()),
      ]);

    for (const y of datalineByYear.keys()) activeYearSet.add(y);
    for (const y of guildDmsByYear.keys()) activeYearSet.add(y);
    for (const y of antiRecallPre.keys()) activeYearSet.add(y);
    for (const y of memesPre.keys()) activeYearSet.add(y);
    for (const y of contactChangesPre.keys()) activeYearSet.add(y);

    // Tier 5（仅显式开启时查询）
    const mailByYear = new Map<number, OnThisDayMailItem[]>();
    if (isEnabled('mail') && this.onlineProviders?.listMailForDay) {
      const mailYears = (singleYear !== undefined ? [singleYear] : probeYears).slice(0, 5);
      for (const y of mailYears) {
        try {
          const { startSec, endSec } = beijingDayUnixRange(y, month, day);
          const list = await this.onlineProviders.listMailForDay({
            startSec,
            endSec,
            year: y,
            month,
            day,
          });
          if (list.length > 0) {
            mailByYear.set(y, list);
            activeYearSet.add(y);
          }
        } catch {
          /* ignore */
        }
      }
    }

    const sortedActiveYears = [...activeYearSet]
      .filter((y) => y <= maxAllowedYear && (singleYear === undefined || y === singleYear))
      .sort((a, b) => b - a);

    if (sortedActiveYears.length === 0) {
      return { slices: [], birthdays };
    }

    // 4. 对有聊天消息的年份执行「全天 6 时段分桶 + 顶会话首尾锚点保底」均衡采样
    const sampledRowsByYear = new Map<number, RawMessageRow[]>();
    await Promise.all(
      sortedActiveYears.map(async (year) => {
        const chat = chatByYear.get(year);
        if (!chat) {
          sampledRowsByYear.set(year, []);
          return;
        }
        const [c2cRows, groupRows] = await Promise.all([
          chat.c2cTotal > 0
            ? this.sampleBalancedDayRows(
                'c2c_msg_table',
                chat.startSec,
                chat.endSec,
                chat.c2cAggs,
                scope,
                excluded,
                maxConversations,
              )
            : Promise.resolve([]),
          chat.groupTotal > 0
            ? this.sampleBalancedDayRows(
                'group_msg_table',
                chat.startSec,
                chat.endSec,
                chat.groupAggs,
                scope,
                excluded,
                maxConversations,
              )
            : Promise.resolve([]),
        ]);
        sampledRowsByYear.set(year, [...c2cRows, ...groupRows]);
      }),
    );

    // 5. 批量解析全部涉及的群名、好友昵称/备注与头像 UIN（涵盖全部 Tier 1/2/4）
    const groupCodes = new Set<string>();
    const userUids = new Set<string>();

    for (const year of sortedActiveYears) {
      const chat = chatByYear.get(year);
      if (chat) {
        for (const agg of chat.groupAggs) groupCodes.add(agg.conv);
        for (const agg of chat.c2cAggs) userUids.add(agg.conv);
      }
      for (const row of sampledRowsByYear.get(year) ?? []) {
        if (row.kind === 'group') groupCodes.add(row.conv);
        else userUids.add(row.conv);
        if (row.senderUid) userUids.add(row.senderUid);
      }
      for (const e of essencesPre.get(year) ?? []) groupCodes.add(e.groupCode);
      for (const b of bulletinsPre.get(year) ?? []) {
        groupCodes.add(b.groupCode);
        if (b.publisherUid) userUids.add(b.publisherUid);
      }
      for (const a of anniversariesPre.get(year) ?? []) {
        if (a.kind === 'friend_added') userUids.add(a.targetId);
        else groupCodes.add(a.targetId);
      }
      for (const f of filesPre.get(year) ?? []) {
        if (/^\d+$/.test(f.peerUid)) groupCodes.add(f.peerUid);
        else if (f.peerUid) userUids.add(f.peerUid);
        if (f.senderUid) userUids.add(f.senderUid);
      }
      for (const r of antiRecallPre.get(year) ?? []) {
        if (r.kind === 'group') groupCodes.add(r.conv);
        else if (r.kind === 'c2c') userUids.add(r.conv);
        if (r.senderUid) userUids.add(r.senderUid);
        if (r.revokeUid) userUids.add(r.revokeUid);
      }
      for (const m of memesPre.get(year) ?? []) {
        if (m.firstConvType === 'group') groupCodes.add(m.firstConvId);
        else userUids.add(m.firstConvId);
        if (m.firstSenderUid) userUids.add(m.firstSenderUid);
      }
      for (const c of contactChangesPre.get(year) ?? []) {
        if (c.entityKind === 'group') groupCodes.add(c.targetId);
        else userUids.add(c.targetId);
      }
    }
    if (this.session.selfUid) userUids.add(this.session.selfUid);

    const [names, botUids] = await Promise.all([
      this.resolveNames([...groupCodes], [...userUids]),
      this.getBotUids(),
    ]);

    // 回填非聊天来源中的群名与人名
    const hydrateNamesOnYear = (year: number) => {
      const essences = (essencesPre.get(year) ?? []).map((e) => ({
        ...e,
        groupName: names.groupNames.get(e.groupCode) || e.groupName,
      }));
      const bulletins = (bulletinsPre.get(year) ?? []).map((b) => ({
        ...b,
        groupName: names.groupNames.get(b.groupCode) || b.groupName,
        publisherName: names.userNames.get(b.publisherUid) || b.publisherName,
      }));
      const anniversaries = (anniversariesPre.get(year) ?? [])
        .filter((a) =>
          a.kind === 'friend_added'
            ? isEnabled('friend_anniversary')
            : isEnabled('group_anniversary'),
        )
        .map((a) => {
          if (a.kind === 'friend_added') {
            const uin = names.userUins.get(a.targetId) || a.targetUin;
            return {
              ...a,
              targetUin: uin,
              targetName: names.userNames.get(a.targetId) || a.targetName,
              avatarUrl: userAvatarUrl(uin, names.userAvatars.get(a.targetId)) ?? a.avatarUrl,
            };
          }
          return {
            ...a,
            targetName: names.groupNames.get(a.targetId) || a.targetName,
          };
        });
      const files = (filesPre.get(year) ?? []).map((f) => ({
        ...f,
        peerName: names.groupNames.get(f.peerUid) || names.userNames.get(f.peerUid) || f.peerName,
        senderName:
          f.senderUid === this.session.selfUid
            ? '我'
            : names.userNames.get(f.senderUid) || f.senderName,
      }));
      const recalledMessages = (antiRecallPre.get(year) ?? []).map((r) => {
        const senderName =
          r.senderUid === this.session.selfUid
            ? '我'
            : names.userNames.get(r.senderUid) || r.senderName;
        const revokeName =
          !r.revokeUid || r.revokeUid === r.senderUid
            ? senderName
            : r.revokeUid === this.session.selfUid
              ? '我'
              : names.userNames.get(r.revokeUid) || r.revokeName;
        return {
          ...r,
          convName:
            r.kind === 'group'
              ? names.groupNames.get(r.conv) || r.convName
              : r.kind === 'c2c'
                ? names.userNames.get(r.conv) || r.convName
                : r.convName,
          senderName,
          revokeName,
        };
      });
      const firstSeenMemes = (memesPre.get(year) ?? []).map((m) => ({
        ...m,
        firstConvName:
          m.firstConvType === 'group'
            ? names.groupNames.get(m.firstConvId) || m.firstConvName
            : names.userNames.get(m.firstConvId) || m.firstConvName,
        firstSenderName:
          m.firstSenderUid === this.session.selfUid
            ? '我'
            : names.userNames.get(m.firstSenderUid) || m.firstSenderName,
      }));
      const contactChanges = (contactChangesPre.get(year) ?? []).map((c) => ({
        ...c,
        targetName:
          c.entityKind === 'group'
            ? names.groupNames.get(c.targetId) || c.targetName
            : names.userNames.get(c.targetId) || c.targetName,
      }));
      return {
        essences,
        bulletins,
        anniversaries,
        files,
        recalledMessages,
        firstSeenMemes,
        contactChanges,
      };
    };

    // 6. 组装各年切片
    const selfUid = this.session.selfUid || '';
    const selfUin = String(this.session.context.uin ?? '');

    const slices = await Promise.all(
      sortedActiveYears.map(async (year): Promise<OnThisDayYearSlice> => {
        const chat = chatByYear.get(year);
        const rows = sampledRowsByYear.get(year) ?? [];
        const combinedAggs = chat
          ? [...chat.c2cAggs, ...chat.groupAggs].sort(
              (a, b) => b.messageCount - a.messageCount || a.firstSendTime - b.firstSendTime,
            )
          : [];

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
        const convMessagePool = new Map<string, DecodedContextPoolItem[]>();
        const perConvCandidateCount = new Map<string, number>();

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
          const isBot = !isSelf && this.isBotSender(row.senderUid, senderUin, botUids);

          const readable = extractReadableText(elements, { allowArkFallback: false });
          if (readable.hasTextElement && readable.text && !readable.isGrayTipOnly) {
            let timeline = convMessagePool.get(convKey);
            if (!timeline) {
              timeline = [];
              convMessagePool.set(convKey, timeline);
            }
            timeline.push({
              msgId: row.msgId,
              msgSeq: row.msgSeq,
              senderUid: row.senderUid,
              senderUin,
              senderName,
              isSelf,
              isBot,
              text: readable.text,
              sendTime: row.sendTime,
              timeText: formatBeijingTime(row.sendTime),
            });
          }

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
            isBot,
            sendTime: row.sendTime,
          };

          // 按「会话 × 4 小时时段桶」施加候选配额，防止单个群上午刷屏挤占该群下午/晚间候选
          const bucketIdx = Math.max(
            0,
            Math.min(
              DAY_BUCKET_COUNT - 1,
              Math.floor((row.sendTime - (chat?.startSec ?? row.sendTime)) / DAY_BUCKET_SECONDS),
            ),
          );
          const bucketConvKey = `${convKey}:${bucketIdx}`;
          const prevQuota = perConvCandidateCount.get(bucketConvKey) ?? 0;
          if (prevQuota < PER_CONV_BUCKET_CANDIDATE_CAP) {
            perConvCandidateCount.set(bucketConvKey, prevQuota + 1);
            if (maxPhotos > 0 && isEnabled('chat_photo')) {
              const foundPhotos = extractPhotosFromElements(elements, meta, seenPhotoKeys);
              for (const photo of foundPhotos) photoCandidates.push(photo);
            }
            if (maxHighlights > 0 && isEnabled('chat_highlight')) {
              const scored = evaluateHighlightCandidate(
                elements,
                meta,
                convRankBonusMap.get(convKey) ?? 0,
              );
              if (scored) highlightCandidates.push(scored);
            }
          }
        }

        // 照片墙：仅保留本地已缓存可展示照片，未缓存远端图记入 expiredPhotoCount / expiredPhotos
        const {
          photos: localPhotos,
          expiredPhotoCount,
          expiredPhotos,
        } = await this.selectWallPhotos(photoCandidates, maxPhotos);

        // 若磁盘缓存中有当年 QQ 空间照片，补充进照片墙（受 maxPhotos 上限约束）
        const cachedQzoneMemories =
          cachedOnline?.qzoneMemories.filter((q) => q.year === year) ?? [];
        const cachedQzonePhotos =
          cachedOnline?.qzonePhotos.filter(
            (p) => beijingCalendarParts(p.sendTime * 1000).year === year,
          ) ?? [];
        const cachedSignatures = cachedOnline?.signatures.filter((s) => s.year === year) ?? [];
        const cachedAvatars = cachedOnline?.avatars.filter((a) => a.year === year) ?? [];
        const cachedSports = cachedOnline?.sportsSteps.filter((sp) => sp.year === year) ?? [];

        const wallPhotos =
          cachedQzonePhotos.length > 0 && localPhotos.length < maxPhotos
            ? [...localPhotos, ...cachedQzonePhotos.slice(0, maxPhotos - localPhotos.length)]
            : localPhotos;

        const conversations: OnThisDayConversation[] = combinedAggs
          .slice(0, maxConversations)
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
              sampleSendTime: anchor?.sampleSendTime ?? agg.lastSendTime,
            };
          });

        const baseHighlights = selectDiverseHighlights(highlightCandidates, maxHighlights);
        const highlights: OnThisDayHighlight[] = attachMicroContextAndMatchedPhoto(
          baseHighlights,
          convMessagePool,
          localPhotos,
        );

        const hydrated = hydrateNamesOnYear(year);
        const yearsAgo = Math.max(0, todayYear - year);
        const mails = mailByYear.get(year);

        return {
          year,
          dateKey: formatBeijingDateKey(year, month, day),
          yearsAgo,
          eraLabel: formatEraLabel(year, todayYear),
          totalMessages: (chat?.c2cTotal ?? 0) + (chat?.groupTotal ?? 0),
          c2cMessages: chat?.c2cTotal ?? 0,
          groupMessages: chat?.groupTotal ?? 0,
          activeConversations: combinedAggs.length,
          conversations,
          photos: wallPhotos,
          expiredPhotoCount,
          ...(expiredPhotos.length > 0 ? { expiredPhotos } : {}),
          highlights,
          collections: collectionsByYear.get(year) ?? [],
          groupEssences: hydrated.essences,
          groupBulletins: hydrated.bulletins,
          anniversaries: hydrated.anniversaries,
          datalineItems: datalineByYear.get(year) ?? [],
          files: hydrated.files,
          guildDms: guildDmsByYear.get(year) ?? [],
          ...(cachedQzoneMemories.length > 0 ? { qzoneMemories: cachedQzoneMemories } : {}),
          ...(cachedSignatures.length > 0 ? { signatures: cachedSignatures } : {}),
          ...(cachedAvatars.length > 0 ? { avatars: cachedAvatars } : {}),
          ...(cachedSports.length > 0 ? { sportsSteps: cachedSports } : {}),
          recalledMessages: hydrated.recalledMessages,
          firstSeenMemes: hydrated.firstSeenMemes,
          contactChanges: hydrated.contactChanges,
          ...(mails && mails.length > 0 ? { mails } : {}),
        };
      }),
    );

    return { slices, birthdays };
  }

  // ── 全天 6 时段分桶 + 顶会话首尾锚点保底均衡采样 ────────────────────────────

  private async sampleBalancedDayRows(
    table: 'c2c_msg_table' | 'group_msg_table',
    startSec: number,
    endSec: number,
    aggs: readonly RawConvAgg[],
    scope: ResolvedScope,
    excluded: ExcludedConvSets,
    maxConversations: number,
  ): Promise<RawMessageRow[]> {
    const caps = await this.tableCaps(table);
    const convCol = table === 'group_msg_table' ? '40027' : '40021';
    if (!caps.exists || !caps.columns.has(convCol) || !caps.columns.has('40800')) return [];

    const scopePart = this.buildScopeClause(table, caps.columns, scope, excluded);
    if (scopePart.impossible) return [];

    const bucketLimit = table === 'group_msg_table' ? BUCKET_GROUP_LIMIT : BUCKET_C2C_LIMIT;
    const bucketPromises: Promise<RawMessageRow[]>[] = [];
    for (let b = 0; b < DAY_BUCKET_COUNT; b++) {
      const bStart = startSec + b * DAY_BUCKET_SECONDS;
      const bEnd = b === DAY_BUCKET_COUNT - 1 ? endSec : bStart + DAY_BUCKET_SECONDS;
      bucketPromises.push(
        this.queryDayRowsRange(
          table,
          caps.columns,
          bStart,
          bEnd,
          bucketLimit,
          scopePart.clause,
          scopePart.params,
        ),
      );
    }

    const bucketResults = await Promise.all(bucketPromises);
    const mergedMap = new Map<string, RawMessageRow>();
    const convMinTime = new Map<string, number>();
    const convRowCount = new Map<string, number>();

    const recordRow = (row: RawMessageRow) => {
      const key = `${row.kind}:${row.conv}:${row.msgId}`;
      if (mergedMap.has(key)) return;
      mergedMap.set(key, row);
      const prevMin = convMinTime.get(row.conv);
      if (prevMin === undefined || row.sendTime < prevMin) convMinTime.set(row.conv, row.sendTime);
      convRowCount.set(row.conv, (convRowCount.get(row.conv) ?? 0) + 1);
    };

    for (const list of bucketResults) {
      for (const row of list) recordRow(row);
    }

    // 顶会话保底：确保前 maxConversations + 4 个活跃会话绝不丢失首条锚点或被刷屏群挤出
    const topConvs = aggs.slice(0, Math.max(maxConversations + 4, 12));
    const convFilterSql = table === 'group_msg_table' ? `CAST("40027" AS TEXT) = ?` : `"40021" = ?`;

    const targetedTasks: Promise<RawMessageRow[]>[] = [];
    for (const agg of topConvs) {
      const gotCount = convRowCount.get(agg.conv) ?? 0;
      const gotMin = convMinTime.get(agg.conv);
      const missedFirst = gotCount === 0 || (gotMin !== undefined && gotMin > agg.firstSendTime);
      if (missedFirst) {
        const combinedClause = scopePart.clause
          ? `(${scopePart.clause}) AND ${convFilterSql}`
          : convFilterSql;
        targetedTasks.push(
          this.queryDayRowsRange(
            table,
            caps.columns,
            startSec,
            endSec,
            TARGETED_CONV_ANCHOR_LIMIT,
            combinedClause,
            [...scopePart.params, agg.conv],
          ),
        );
      }
      // 若该会话在后半天有消息但样本里全是前半天，补采后半天片段
      if (gotCount > 0 && gotCount < 6 && agg.lastSendTime >= startSec + DAY_SECONDS / 2) {
        const combinedClause = scopePart.clause
          ? `(${scopePart.clause}) AND ${convFilterSql}`
          : convFilterSql;
        targetedTasks.push(
          this.queryDayRowsRange(
            table,
            caps.columns,
            startSec + DAY_SECONDS / 2,
            endSec,
            TARGETED_CONV_ANCHOR_LIMIT,
            combinedClause,
            [...scopePart.params, agg.conv],
          ),
        );
      }
    }

    if (targetedTasks.length > 0) {
      const extras = await Promise.all(targetedTasks);
      for (const list of extras) {
        for (const row of list) recordRow(row);
      }
    }

    return [...mergedMap.values()];
  }

  private async queryDayRowsRange(
    table: 'c2c_msg_table' | 'group_msg_table',
    cols: ReadonlySet<string>,
    startSec: number,
    endSec: number,
    limit: number,
    extraScopeClause: string,
    extraScopeParams: readonly SqlValue[],
  ): Promise<RawMessageRow[]> {
    const baseExtra =
      table === 'group_msg_table' ? this.groupExtraWhere(cols) : this.c2cExtraWhere(cols);
    const clauses = [`"40050" >= ?`, `"40050" < ?`, `length("40800") > 0`];
    if (baseExtra) clauses.push(`(${baseExtra})`);
    if (extraScopeClause) clauses.push(`(${extraScopeClause})`);

    if (table === 'c2c_msg_table') {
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
         WHERE ${clauses.join(' AND ')}
         ORDER BY "40050" ASC, ${cols.has('40001') ? '"40001"' : 'rowid'} ASC
         LIMIT ?`,
        [BigInt(startSec), BigInt(endSec), ...extraScopeParams, BigInt(limit)],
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
       WHERE ${clauses.join(' AND ')}
       ORDER BY "40050" ASC, ${cols.has('40001') ? '"40001"' : 'rowid'} ASC
       LIMIT ?`,
      [BigInt(startSec), BigInt(endSec), ...extraScopeParams, BigInt(limit)],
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

  // ── 本地图片探测（严格只返回本地可展示照片，绝不填充过期灰卡） ──────────────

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
   * 仅返回本地文件已存在或已缓存的可展示照片；
   * 未缓存的远端旧图绝不填充进照片墙（避免灰卡），改由 `expiredPhotoCount` 与 `expiredPhotos` 汇报。
   */
  private async selectWallPhotos(
    candidates: readonly OnThisDayPhoto[],
    maxPhotos: number,
  ): Promise<{
    photos: OnThisDayPhoto[];
    expiredPhotoCount: number;
    expiredPhotos: OnThisDayExpiredPhoto[];
  }> {
    if (candidates.length === 0) {
      return { photos: [], expiredPhotoCount: 0, expiredPhotos: [] };
    }
    const picRoots = this.resolvePicRootDirs();
    const mediaCacheDirs = this.resolveMediaCacheDirs();

    const localCached: OnThisDayPhoto[] = [];
    const expiredPhotos: OnThisDayExpiredPhoto[] = [];
    let expiredPhotoCount = 0;

    for (const candidate of candidates) {
      const { available, validLocalPath } = await this.hasLocalCachedPhoto(
        candidate,
        picRoots,
        mediaCacheDirs,
      );
      if (available) {
        const normalized: OnThisDayPhoto = {
          ...candidate,
          ...(candidate.localPath && !validLocalPath ? { localPath: undefined } : {}),
          isLocalCached: true,
        };
        localCached.push(normalized);
      } else {
        expiredPhotoCount++;
        if (expiredPhotos.length < MAX_EXPIRED_PHOTO_META) {
          expiredPhotos.push({
            id: candidate.id,
            ...(candidate.md5 ? { md5: candidate.md5 } : {}),
            fileName: candidate.fileName,
            kind: candidate.kind,
            conv: candidate.conv,
            convName: candidate.convName,
            senderName: candidate.senderName,
            msgId: candidate.msgId,
            msgSeq: candidate.msgSeq,
            sendTime: candidate.sendTime,
            timeText: candidate.timeText,
          });
        }
      }
    }

    return {
      photos: maxPhotos > 0 ? localCached.slice(0, maxPhotos) : [],
      expiredPhotoCount,
      expiredPhotos,
    };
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

  // ── 轻聚合与按月统计 ────────────────────────────────────────────────────────

  private async aggregateC2cDay(
    startSec: number,
    endSec: number,
    scope: ResolvedScope,
    excluded: ExcludedConvSets,
  ): Promise<RawConvAgg[]> {
    const caps = await this.tableCaps('c2c_msg_table');
    if (!caps.exists || !caps.columns.has('40021')) return [];
    const scopePart = this.buildScopeClause('c2c_msg_table', caps.columns, scope, excluded);
    if (scopePart.impossible) return [];

    const extra = this.c2cExtraWhere(caps.columns);
    const clauses = [`"40050" >= ?`, `"40050" < ?`];
    if (extra) clauses.push(`(${extra})`);
    if (scopePart.clause) clauses.push(`(${scopePart.clause})`);

    const sentExpr = caps.columns.has('40013')
      ? `SUM(CASE WHEN "40013" IN (1, 2, 4, 5) THEN 1 ELSE 0 END)`
      : caps.columns.has('40020')
        ? `SUM(CASE WHEN "40020" != "40021" AND "40020" != '' THEN 1 ELSE 0 END)`
        : '0';
    const uinExpr = caps.columns.has('40030') ? `MAX(NULLIF("40030", 0))` : 'NULL';
    const rows = await this.msgDb.query(
      `SELECT "40021", COUNT(*) AS cnt, ${sentExpr} AS sent_cnt, MIN("40050") AS first_t, MAX("40050") AS last_t, ${uinExpr} AS peer_uin
       FROM c2c_msg_table
       WHERE ${clauses.join(' AND ')}
       GROUP BY "40021"
       ORDER BY cnt DESC`,
      [BigInt(startSec), BigInt(endSec), ...scopePart.params],
    );
    return rows.map((row) => ({
      kind: 'c2c',
      conv: String(row[0] ?? ''),
      messageCount: Number(row[1] ?? 0),
      sentCount: Number(row[2] ?? 0),
      firstSendTime: Number(row[3] ?? startSec),
      lastSendTime: Number(row[4] ?? startSec),
      uin: row[5] == null ? '' : String(row[5]),
    }));
  }

  private async aggregateGroupDay(
    startSec: number,
    endSec: number,
    scope: ResolvedScope,
    excluded: ExcludedConvSets,
  ): Promise<RawConvAgg[]> {
    const caps = await this.tableCaps('group_msg_table');
    if (!caps.exists || !caps.columns.has('40027')) return [];
    const scopePart = this.buildScopeClause('group_msg_table', caps.columns, scope, excluded);
    if (scopePart.impossible) return [];

    const extra = this.groupExtraWhere(caps.columns);
    const clauses = [`"40050" >= ?`, `"40050" < ?`];
    if (extra) clauses.push(`(${extra})`);
    if (scopePart.clause) clauses.push(`(${scopePart.clause})`);

    const params: SqlValue[] = [BigInt(startSec), BigInt(endSec), ...scopePart.params];
    let sentExpr = '0';
    if (caps.columns.has('40013')) {
      sentExpr = `SUM(CASE WHEN "40013" IN (1, 2, 4, 5) THEN 1 ELSE 0 END)`;
    } else if (caps.columns.has('40020') && this.session.selfUid) {
      sentExpr = `SUM(CASE WHEN "40020" = ? THEN 1 ELSE 0 END)`;
      params.unshift(this.session.selfUid);
    }
    const rows = await this.msgDb.query(
      `SELECT CAST("40027" AS TEXT), COUNT(*) AS cnt, ${sentExpr} AS sent_cnt, MIN("40050") AS first_t, MAX("40050") AS last_t
       FROM group_msg_table
       WHERE ${clauses.join(' AND ')}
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
      lastSendTime: Number(row[4] ?? startSec),
    }));
  }

  private async queryMonthDailyCounts(
    table: 'c2c_msg_table' | 'group_msg_table',
    startSec: number,
    endSec: number,
    scope: ResolvedScope,
    excluded: ExcludedConvSets,
  ): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    const caps = await this.tableCaps(table);
    if (!caps.exists) return out;
    const scopePart = this.buildScopeClause(table, caps.columns, scope, excluded);
    if (scopePart.impossible) return out;

    const extra =
      table === 'group_msg_table'
        ? this.groupExtraWhere(caps.columns)
        : this.c2cExtraWhere(caps.columns);
    const clauses = [`"40050" >= ?`, `"40050" < ?`];
    if (extra) clauses.push(`(${extra})`);
    if (scopePart.clause) clauses.push(`(${scopePart.clause})`);

    const rows = await this.msgDb.query(
      `SELECT CAST(("40050" + ${BEIJING_OFFSET_SECONDS}) / ${DAY_SECONDS} AS INTEGER) AS day_num,
              COUNT(*) AS cnt
       FROM ${table}
       WHERE ${clauses.join(' AND ')}
       GROUP BY day_num`,
      [BigInt(startSec), BigInt(endSec), ...scopePart.params],
    );
    for (const row of rows) {
      const dayNum = Number(row[0]);
      const count = Number(row[1]);
      if (!Number.isInteger(dayNum) || count <= 0) continue;
      const { day } = beijingDayNumberToParts(dayNum);
      out.set(day, (out.get(day) ?? 0) + count);
    }
    return out;
  }

  // ── 批量名称解析 ────────────────────────────────────────────────────────────

  private async resolveNames(groupCodes: string[], userUids: string[]): Promise<NameLookupLike> {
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
        /* 静态备份或精简夹具缺失 group_info.db 时静默回退 */
      }
    }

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
              { remark: item.targetRemark, name: item.targetDisplayName },
              '',
            );
            if (label) groupNames.set(code, label);
          }
        }
      } catch {
        /* 静默回退群号 */
      }
    }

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
        /* ignore */
      }
    }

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

  // ── 日密度索引（全库与按 scope 过滤） ───────────────────────────────────────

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

    const emptyScope: ResolvedScope = {
      kind: 'all',
      uid: '',
      uin: '',
      groupCode: '',
      groupCodes: null,
    };
    const days = await this.queryScopedDayDensityIndex(emptyScope, 'all', {
      c2c: new Set(),
      group: new Set(),
    });

    this.dayIndexCache = { revision: dbRevision, savedAt: nowMs, days };
    await this.writeDayIndexDiskCache(uin, dbIdentity, dbRevision, nowMs, days);
    return days;
  }

  private async queryScopedDayDensityIndex(
    scope: ResolvedScope,
    chatScope: OnThisDayChatScope,
    excluded: ExcludedConvSets,
  ): Promise<DayDensityEntry[]> {
    const merged = new Map<number, number>();
    const [c2cDays, groupDays] = await Promise.all([
      chatScope !== 'group'
        ? this.queryTableDayCounts('c2c_msg_table', scope, excluded)
        : Promise.resolve([]),
      chatScope !== 'c2c'
        ? this.queryTableDayCounts('group_msg_table', scope, excluded)
        : Promise.resolve([]),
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
    return days;
  }

  private async queryTableDayCounts(
    table: 'c2c_msg_table' | 'group_msg_table',
    scope: ResolvedScope,
    excluded: ExcludedConvSets,
  ): Promise<Array<[number, number]>> {
    const caps = await this.tableCaps(table);
    if (!caps.exists) return [];
    const scopePart = this.buildScopeClause(table, caps.columns, scope, excluded);
    if (scopePart.impossible) return [];

    const extra =
      table === 'group_msg_table'
        ? this.groupExtraWhere(caps.columns)
        : this.c2cExtraWhere(caps.columns);
    const clauses = [`"40050" > 0`, `"40050" < ?`];
    if (extra) clauses.push(`(${extra})`);
    if (scopePart.clause) clauses.push(`(${scopePart.clause})`);

    const rows = await this.msgDb.query(
      `SELECT CAST(("40050" + ${BEIJING_OFFSET_SECONDS}) / ${DAY_SECONDS} AS INTEGER) AS day_num,
              COUNT(*) AS cnt
       FROM ${table}
       WHERE ${clauses.join(' AND ')}
       GROUP BY day_num`,
      [BigInt(MAX_VALID_SEND_TIME_SECONDS), ...scopePart.params],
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

  // ── 磁盘缓存（summary / day-index / online-enrichment） ─────────────────────

  private summaryCachePath(todayDateKey: string): string | null {
    if (!this.cacheDir) return null;
    return join(this.cacheDir, `summary-${todayDateKey}.json`);
  }

  private dayIndexCachePath(): string | null {
    if (!this.cacheDir) return null;
    return join(this.cacheDir, 'day-index.json');
  }

  private onlineCacheKey(
    month: number,
    day: number,
    singleYear: number | undefined,
    scopeKey: string,
    includeMail = false,
  ): string {
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const safeScope = scopeKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    const yearPart = singleYear !== undefined ? `-${singleYear}` : '';
    const mailPart = includeMail ? '-mail' : '';
    return `${safeScope}-${mm}-${dd}${yearPart}${mailPart}`;
  }

  private onlineCachePath(cacheKey: string): string | null {
    if (!this.cacheDir) return null;
    return join(this.cacheDir, `online-${cacheKey}.json`);
  }

  private readOnlineCacheStamp(cacheKey: string): number | undefined {
    const file = this.onlineCachePath(cacheKey);
    if (!file) return undefined;
    try {
      const st = statSync(file);
      return Math.trunc(st.mtimeMs);
    } catch {
      return undefined;
    }
  }

  private async readOnlineEnrichmentDiskCache(
    cacheKey: string,
    isToday: boolean,
  ): Promise<OnThisDayOnlineEnrichmentResponse | null> {
    const file = this.onlineCachePath(cacheKey);
    if (!file) return null;
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<OnlineCacheEnvelope>;
      const uin = String(this.session.context.uin ?? '');
      if (
        parsed.version !== ONLINE_CACHE_VERSION ||
        parsed.uin !== uin ||
        parsed.cacheKey !== cacheKey ||
        !parsed.data ||
        typeof parsed.savedAt !== 'number'
      ) {
        return null;
      }
      const ttl = isToday ? ONLINE_CACHE_TODAY_TTL_MS : ONLINE_CACHE_PAST_TTL_MS;
      if (this.now() - parsed.savedAt > ttl) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }

  private async writeOnlineEnrichmentDiskCache(
    cacheKey: string,
    data: OnThisDayOnlineEnrichmentResponse,
  ): Promise<void> {
    const file = this.onlineCachePath(cacheKey);
    if (!file) return;
    try {
      const envelope: OnlineCacheEnvelope = {
        version: ONLINE_CACHE_VERSION,
        uin: String(this.session.context.uin ?? ''),
        cacheKey,
        savedAt: this.now(),
        data,
      };
      await writeFileAtomic(file, JSON.stringify(envelope));
    } catch {
      /* ignore cache write failure */
    }
  }

  private async readSummaryDiskCache(
    todayDateKey: string,
    uin: string,
    dbIdentity: string | undefined,
    onlineCacheStamp: number | undefined,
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
      if (parsed.onlineCacheStamp !== onlineCacheStamp) return null;
      return parsed.summary;
    } catch {
      return null;
    }
  }

  private async writeSummaryDiskCache(
    todayDateKey: string,
    uin: string,
    dbIdentity: string | undefined,
    onlineCacheStamp: number | undefined,
    summary: OnThisDaySummary,
  ): Promise<void> {
    const file = this.summaryCachePath(todayDateKey);
    if (!file) return;
    try {
      const envelope: SummaryCacheEnvelope = {
        version: SUMMARY_CACHE_VERSION,
        uin,
        ...(dbIdentity ? { dbIdentity } : {}),
        ...(onlineCacheStamp !== undefined ? { onlineCacheStamp } : {}),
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
