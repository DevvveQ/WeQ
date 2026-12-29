/**
 * CollectionService — read QQ favorites (收藏).
 *
 * 网络优先、数据库回退:能拿到 weiyun.com 的 p_skey 就走微云 collector 网关
 * (最新数据、不依赖本地 collection.db);拿不到凭据或网络请求失败均回退到本地
 * collection.db,保证收藏功能始终可用。
 */

import type { AccountSession } from '@weq/account';
import type { CollectionCachedContent, CollectionItem } from '@weq/db';
import { searchCollectionItems } from './collection_search';
import { basename, dirname, join } from 'node:path';
import { QqRuntimeModulesMissingError, isErrnoPathMissing } from '@weq/platform';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { sanitizeSegment } from '../common/path_sanitize';
import type { NtHelperBinding } from '@weq/native';
import { applyCollectionFileDownload } from './web/collection_download';
import { writeFileAtomicSync } from '../common/atomic_write';
import { readJsonFile } from '../common/json_store';
import { getLogger, logErrorContext } from '../common/logger';
import { OperationError } from '../common/operation_error';
import { decodeStructured, encodeStructured } from '../common/structured_json';
import {
  WebAuthError,
  WebCredentialProvider,
  withRetry,
  type WebCredential,
  type WebNative,
} from './web/credential';
import { WebRequestError } from './web/http';
import {
  getCollectionDetailsNetwork,
  getCollectionListNetwork,
  getCollectionPageNetwork,
  normalizeCollectorAuthError,
  type CollectionNetworkCursor,
  type CollectionNetworkOptions,
  type NetworkCollectionCursorPage,
} from './web/collection';
import type { CollectionNetworkDetail } from './web/collection';
import { captureCollectionPages, type CollectionCaptureOptions } from './collection_capture';
import { CollectionHistoryStore, type CollectionHistorySummary } from './collection_history';
import { CollectionDetailStore } from './collection_detail_store';
import {
  CollectionMediaStore,
  buildDisplayMediaCandidates,
  collectionMediaReferences,
  collectionEmbeddedAudio,
  suggestDefaultMediaFilename,
  summarizeMediaIntegrity,
  validMediaExtension,
  type CollectionDisplayMediaItem,
  type CollectionMediaOptions,
  type CollectionMediaReceipt,
  type CollectionMediaExportEntry,
} from './collection_media';

export type { CollectionDisplayMediaItem };

function splitFilenameParts(rawName: string): { stem: string; ext: string } {
  const safe = sanitizeSegment(basename(rawName || ''), '收藏附件');
  const ext = validMediaExtension(safe);
  const stem = ext && ext.length < safe.length ? safe.slice(0, -ext.length) : safe;
  return { stem: stem || '收藏附件', ext: ext && ext.length < safe.length ? ext : '' };
}

function pickUniqueArchiveName(rawName: string, usedNames: Set<string>): string {
  const { stem, ext } = splitFilenameParts(rawName);
  for (let index = 1; index < 10_000; index++) {
    const candidate = index === 1 ? `${stem}${ext}` : `${stem} (${index})${ext}`;
    const key = candidate.toLowerCase();
    if (!usedNames.has(key)) {
      usedNames.add(key);
      return candidate;
    }
  }
  throw new Error('附件重名过多，无法生成打包文件名。');
}

async function pickUniqueDirectoryName(
  directory: string,
  rawName: string,
  usedNames: Set<string>,
): Promise<string> {
  const { stem, ext } = splitFilenameParts(rawName);
  for (let index = 1; index < 10_000; index++) {
    const candidate = index === 1 ? `${stem}${ext}` : `${stem} (${index})${ext}`;
    const key = candidate.toLowerCase();
    if (usedNames.has(key)) continue;
    try {
      await lstat(join(directory, candidate));
      continue;
    } catch (error) {
      if (!isErrnoPathMissing(error)) throw error;
    }
    usedNames.add(key);
    return candidate;
  }
  throw new Error('目标目录中同名文件过多，无法保存附件。');
}

const WEIYUN_DOMAIN = 'weiyun.com';
const NETWORK_SNAPSHOT_TTL_MS = 15_000;
const MERGED_LOCAL_CACHE_TTL_MS = 5_000;

/** 云端收藏同步错误的结构化分类码（供界面替代中文正则判定）。 */
export type CollectionCloudErrorCode =
  | 'offline'
  | 'capability-disabled'
  | 'credential-missing'
  | 'auth-failed'
  | 'rate-limited'
  | 'network'
  | 'service';

/** 结构化云端收藏错误：明确区分“离线/未启用在线能力/缺凭据”与真实网络或服务失败。 */
export class CollectionCloudError extends OperationError {
  readonly retryAfterMs?: number;
  readonly upstreamCode?: number;

  constructor(
    readonly code: CollectionCloudErrorCode,
    message: string,
    options?: { cause?: unknown; retryAfterMs?: number; upstreamCode?: number },
  ) {
    super(
      message,
      code === 'offline' || code === 'capability-disabled' || code === 'credential-missing'
        ? 'unavailable'
        : 'read-failure',
      { cause: options?.cause },
    );
    this.name = 'CollectionCloudError';
    this.retryAfterMs = options?.retryAfterMs;
    this.upstreamCode = options?.upstreamCode;
  }

  /** 是否属于离线、未启用在线能力或缺少凭据等“云端暂不可用”状态。 */
  get cloudUnavailable(): boolean {
    return (
      this.code === 'offline' ||
      this.code === 'capability-disabled' ||
      this.code === 'credential-missing'
    );
  }
}

export function isCollectionCloudUnavailableError(error: unknown): boolean {
  if (error instanceof CollectionCloudError) return error.cloudUnavailable;
  if (error instanceof OperationError && error.diagnostic === 'unavailable') return true;
  return false;
}

function classifyCredentialUnavailable(error: unknown): unknown {
  if (error instanceof CollectionCloudError) return error;
  if (error instanceof OperationError && error.diagnostic === 'unavailable') {
    const text = error.message;
    const code: CollectionCloudErrorCode =
      /安全模式|完全离线|能力档位|未启用 QQ 在线能力|在线能力已关闭|pt_login/i.test(text)
        ? 'capability-disabled'
        : /QQ 未在线|未登录|qqPid|no online qq/i.test(text)
          ? 'offline'
          : 'credential-missing';
    return new CollectionCloudError(code, text, { cause: error });
  }
  return error;
}

function asWeiyunAuthError(error: unknown): unknown {
  const normalized = normalizeCollectorAuthError(error);
  if (normalized instanceof WebAuthError) return normalized;
  if (normalized instanceof WebRequestError && normalized.kind === 'authentication') {
    return new WebAuthError(normalized.message, normalized.status);
  }
  return normalized;
}

function isValidCursor(value: unknown): value is CollectionNetworkCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const cursor = value as Partial<CollectionNetworkCursor>;
  return (
    typeof cursor.timeStamp === 'string' &&
    /^\d+$/.test(cursor.timeStamp) &&
    typeof cursor.sequence === 'number' &&
    Number.isSafeInteger(cursor.sequence) &&
    cursor.sequence > 0
  );
}

interface CollectionCloudSnapshot {
  version: 1;
  uin: string;
  /** 最近一次落盘时间戳（毫秒）。 */
  updatedAt: number;
  /** 兼容旧字段：同 updatedAt。 */
  syncedAt: number;
  /** 是否已完整同步到服务端底部（!serverHasMore）。 */
  complete: boolean;
  /** 未拉到底时的下一页续拉游标；到底或完整快照为 null。 */
  nextCursor: CollectionNetworkCursor | null;
  /** 快照内来自服务端的最新收藏/修改时间戳（0 表示空快照），避免本机与服务端时钟偏差。 */
  maxServerTime: number;
  items: CollectionItem[];
}

function maxCollectionTime(items: readonly CollectionItem[]): number {
  let max = 0;
  for (const item of items) {
    const t = Math.max(item.collectTime || 0, item.modifyTime || 0);
    if (t > max) max = t;
  }
  return max;
}

function stripCachedContent(item: CollectionItem): CollectionItem {
  if (!item.cachedContent) return { ...item };
  const { cachedContent: _dropped, ...rest } = item;
  return rest;
}

function sortCollectionItems(items: CollectionItem[]): CollectionItem[] {
  return items.sort((a, b) => b.collectTime - a.collectTime || a.cid.localeCompare(b.cid));
}

function resolveCloudCacheRoot(historyRoot: string, explicitRoot?: string): string {
  if (explicitRoot) return explicitRoot;
  if (basename(dirname(historyRoot)) === 'collection-history') {
    return join(dirname(dirname(historyRoot)), 'collection-cloud', basename(historyRoot));
  }
  return join(historyRoot, 'collection-cloud');
}

class CollectionCloudCache {
  private readonly path: string;
  private readonly legacyPath?: string;
  private cached: CollectionCloudSnapshot | null | undefined;
  private cachedMtimeMs: number | null = null;

  constructor(
    root: string,
    private readonly uin: string,
    legacyPath?: string,
  ) {
    this.path = join(root, 'cloud-list.json');
    this.legacyPath = legacyPath && legacyPath !== this.path ? legacyPath : undefined;
  }

  invalidateMemory(): void {
    this.cached = undefined;
    this.cachedMtimeMs = null;
  }

  private parseSnapshot(filePath: string): CollectionCloudSnapshot | null {
    try {
      const raw = decodeStructured(
        readJsonFile(filePath),
      ) as Partial<CollectionCloudSnapshot> | null;
      const updatedAt =
        typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
          ? raw.updatedAt
          : typeof raw?.syncedAt === 'number' && Number.isFinite(raw.syncedAt)
            ? raw.syncedAt
            : null;
      if (
        raw &&
        typeof raw === 'object' &&
        raw.version === 1 &&
        raw.uin === this.uin &&
        updatedAt !== null &&
        Array.isArray(raw.items)
      ) {
        const items = sortCollectionItems(
          raw.items.filter(
            (item): item is CollectionItem =>
              Boolean(item) &&
              typeof item === 'object' &&
              typeof item.cid === 'string' &&
              item.cid.length > 0,
          ),
        );
        const maxServerTime =
          typeof raw.maxServerTime === 'number' && Number.isFinite(raw.maxServerTime)
            ? raw.maxServerTime
            : maxCollectionTime(items);
        const complete = typeof raw.complete === 'boolean' ? raw.complete : true;
        const nextCursor = !complete && isValidCursor(raw.nextCursor) ? raw.nextCursor : null;
        return {
          version: 1,
          uin: this.uin,
          updatedAt,
          syncedAt: updatedAt,
          complete,
          nextCursor,
          maxServerTime,
          items,
        };
      }
    } catch {
      /* 缓存文件损坏时视为未缓存，等待下次云端同步重建。 */
    }
    return null;
  }

  private cleanupLegacy(): void {
    if (!this.legacyPath) return;
    try {
      if (existsSync(this.legacyPath)) unlinkSync(this.legacyPath);
    } catch {
      /* 旧文件清理失败不影响主流程。 */
    }
  }

  private currentMtimeMs(): number | null {
    try {
      const st = statSync(this.path);
      return st.isFile() ? st.mtimeMs : null;
    } catch {
      return null;
    }
  }

  read(): CollectionCloudSnapshot | null {
    if (this.cached !== undefined) {
      const diskMtime = this.currentMtimeMs();
      if (this.cached === null) {
        if (diskMtime === null && !(this.legacyPath && existsSync(this.legacyPath))) return null;
      } else if (diskMtime !== null && diskMtime === this.cachedMtimeMs) {
        return this.cached;
      }
      // 磁盘文件被清理或被外部改写时使内存缓存失效重读。
      this.cached = undefined;
      this.cachedMtimeMs = null;
    }
    const primary = this.parseSnapshot(this.path);
    if (primary) {
      this.cleanupLegacy();
      this.cached = primary;
      this.cachedMtimeMs = this.currentMtimeMs();
      return primary;
    }
    if (this.legacyPath) {
      const migrated = this.parseSnapshot(this.legacyPath);
      if (migrated) {
        try {
          writeFileAtomicSync(this.path, JSON.stringify(encodeStructured(migrated)));
          this.cleanupLegacy();
          this.cached = migrated;
          this.cachedMtimeMs = this.currentMtimeMs();
        } catch {
          this.cached = migrated;
          this.cachedMtimeMs = null;
        }
        return migrated;
      }
    }
    this.cached = null;
    this.cachedMtimeMs = null;
    return null;
  }

  /**
   * 渐进式落盘：
   * - `complete === true`（本轮从头拉到服务端底部）：用全量结果覆盖快照（反映服务端删除）；
   * - `complete === false`（中途分页）：与已有本地云端快照按 cid 合并落盘，避免中途失败丢弃旧页。
   */
  save(
    items: readonly CollectionItem[],
    options: {
      complete?: boolean;
      nextCursor?: CollectionNetworkCursor | null;
      updatedAt?: number;
      mergeExisting?: boolean;
    } = {},
  ): void {
    const complete = options.complete !== false;
    const updatedAt = options.updatedAt ?? Date.now();
    const shouldMerge = options.mergeExisting ?? !complete;
    let nextItems: CollectionItem[];
    if (shouldMerge) {
      const existing = this.read();
      const byCid = new Map<string, CollectionItem>();
      for (const entry of existing?.items ?? []) byCid.set(entry.cid, stripCachedContent(entry));
      for (const entry of items) {
        if (!entry.cid) continue;
        byCid.set(entry.cid, stripCachedContent(entry));
      }
      nextItems = sortCollectionItems([...byCid.values()]);
    } else {
      nextItems = sortCollectionItems(
        items.filter((item) => Boolean(item.cid)).map(stripCachedContent),
      );
    }
    const snapshot: CollectionCloudSnapshot = {
      version: 1,
      uin: this.uin,
      updatedAt,
      syncedAt: updatedAt,
      complete,
      nextCursor: complete ? null : (options.nextCursor ?? null),
      maxServerTime: maxCollectionTime(nextItems),
      items: nextItems,
    };
    writeFileAtomicSync(this.path, JSON.stringify(encodeStructured(snapshot)));
    this.cleanupLegacy();
    this.cached = snapshot;
    this.cachedMtimeMs = this.currentMtimeMs();
  }
}

export interface CollectionPage {
  /** Items on this page, newest-collected first. */
  items: CollectionItem[];
  /** Offset this page started at. */
  offset: number;
  /** Requested page size. */
  limit: number;
  /** Whether more items exist past this page. */
  hasMore: boolean;
  /** Where the items came from — useful for the UI / debugging. */
  source: 'network' | 'db';
  /** 离线读取时云端缓存尚未同步到服务端底部（仅拉取了部分分页）时为 true。 */
  cacheIncomplete?: boolean;
  /** 本地已缓存的云端收藏条目数（命中云端缓存时提供）。 */
  cachedCount?: number;
}

export interface CollectionDetailFetchOptions {
  force?: boolean;
  signal?: AbortSignal;
}

export interface CollectionServiceOptions {
  /** 独立可重建的云端收藏列表缓存目录（`collection-cloud/<id>`）。 */
  cloudCacheRoot?: string;
}

export class CollectionService {
  private readonly creds: WebCredentialProvider;
  private readonly logger;
  private readonly history?: CollectionHistoryStore;
  private readonly cloudCache?: CollectionCloudCache;
  private readonly details?: CollectionDetailStore;
  private readonly media?: CollectionMediaStore;
  private readonly listedItems = new Map<string, CollectionItem>();
  private networkSnapshot: {
    at: number;
    items: CollectionItem[];
    serverHasMore: boolean;
  } | null = null;
  private mergedCache: {
    snapshot: CollectionCloudSnapshot;
    dbCount: number;
    at: number;
    items: CollectionItem[];
  } | null = null;
  private networkFetchGeneration = 0;

  constructor(
    private readonly nt: WebNative &
      Partial<Pick<NtHelperBinding, 'resolveQqRuntimeModules' | 'resolveAppidFromMajor'>>,
    private readonly session: AccountSession,
    private readonly resolvePid: () => number,
    historyRoot?: string,
    credentialProvider?: WebCredentialProvider,
    options?: CollectionServiceOptions,
  ) {
    this.creds =
      credentialProvider ?? new WebCredentialProvider(nt, session.context.uin, resolvePid);
    this.logger = getLogger().child({ scope: 'collection', accountUin: session.context.uin });
    if (historyRoot) {
      this.history = new CollectionHistoryStore(historyRoot, session.context.uin);
      const cloudRoot = resolveCloudCacheRoot(historyRoot, options?.cloudCacheRoot);
      this.cloudCache = new CollectionCloudCache(
        cloudRoot,
        session.context.uin,
        join(historyRoot, 'cloud-list.json'),
      );
      this.details = new CollectionDetailStore(join(historyRoot, 'details'), session.context.uin);
      this.media = new CollectionMediaStore(join(historyRoot, 'media', session.context.uin));
    }
  }

  /** 清理缓存目录后同步失效全部内存态，避免继续读到已清空的旧快照。 */
  clearCache(): void {
    this.networkFetchGeneration += 1;
    this.networkSnapshot = null;
    this.mergedCache = null;
    this.listedItems.clear();
    this.cloudCache?.invalidateMemory();
    this.details?.reload();
  }

  /** 统一的 weiyun.com 凭据调用闭环：遇 WebAuthError 自动驱逐旧票并重试一次，确保过期 seed 不永久短路。 */
  private async withWeiyunCredential<T>(
    fn: (credential: WebCredential) => Promise<T>,
    beforeSend?: () => void,
  ): Promise<T> {
    const source = {
      forDomain: async (domain: string) => {
        try {
          const cred = await this.creds.forDomain(domain);
          if (!cred.pskey) {
            throw new CollectionCloudError(
              'credential-missing',
              '未获取到 weiyun.com 的 p_skey，无法同步云端收藏。',
            );
          }
          return cred;
        } catch (error) {
          throw classifyCredentialUnavailable(error);
        }
      },
      invalidate: (domain: string) => this.creds.invalidate(domain),
    };
    try {
      return await withRetry(
        source,
        WEIYUN_DOMAIN,
        async (credential) => {
          try {
            return await fn(credential);
          } catch (error) {
            throw asWeiyunAuthError(error);
          }
        },
        beforeSend,
      );
    } catch (error) {
      if (error instanceof WebAuthError) {
        this.creds.invalidate(WEIYUN_DOMAIN);
      }
      throw error;
    }
  }

  /**
   * List collected items with pagination. Tries the collector network path
   * first (pulls up to offset+limit+1 items so `hasMore` is exact); falls back
   * to local collection.db only when a p_skey can't be obtained.
   */
  async listCollections(limit = 50, offset = 0): Promise<CollectionPage> {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const safeOffset = Math.max(0, offset);

    const network = await this.tryNetwork(safeLimit, safeOffset);
    if (network) return network;

    return this.fromDb(safeLimit, safeOffset);
  }

  /**
   * Local-only path. Instant (no network round-trip) and always succeeds, so
   * the UI can paint something before the slow collector fetch lands.
   */
  async listCollectionsFromDb(limit = 50, offset = 0): Promise<CollectionPage> {
    return this.fromDb(Math.max(1, Math.min(limit, 200)), Math.max(0, offset));
  }

  /**
   * Network-only path. Returns null when no weiyun p_skey is available or the
   * collector request fails — callers already holding db rows should simply
   * keep them rather than showing an error.
   */
  async listCollectionsFromNetwork(limit = 50, offset = 0): Promise<CollectionPage | null> {
    return this.tryNetwork(Math.max(1, Math.min(limit, 200)), Math.max(0, offset));
  }

  /**
   * 显式云端刷新路径：不吞掉凭据或网络错误，调用方可明确区分「云端确无收藏」
   * 与「未能连上云端同步」。拉取到完整云端列表后自动持久化到 WeQ 本地缓存。
   */
  async fetchCollectionsFromNetwork(
    limit = 50,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<CollectionPage> {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const safeOffset = Math.max(0, offset);
    return this.fetchNetworkStrict(safeLimit, safeOffset, signal);
  }

  /** A single resumable cloud page; errors remain visible and never fall back to a local summary. */
  async readNetworkPage(
    cursor: CollectionNetworkCursor | null = null,
    options: CollectionNetworkOptions = {},
  ): Promise<NetworkCollectionCursorPage> {
    const page = await this.withWeiyunCredential(
      (credential) => getCollectionPageNetwork(credential, cursor, options),
      () => options.signal?.throwIfAborted(),
    );
    try {
      this.cloudCache?.save(page.items, {
        complete: cursor === null && !page.hasMore,
        nextCursor: page.nextCursor,
        mergeExisting: cursor !== null || page.hasMore,
      });
      this.mergedCache = null;
    } catch (error) {
      this.logger.warn('failed to persist progressive collection page cache', {
        event: 'collection-cloud-cache-save-failed',
        ...logErrorContext(error),
      });
    }
    return page;
  }

  captureNetworkPages(
    options: CollectionCaptureOptions,
    networkOptions: CollectionNetworkOptions = {},
  ) {
    return captureCollectionPages(
      this.session.context.uin,
      (cursor) =>
        this.readNetworkPage(cursor, {
          ...networkOptions,
          signal: options.signal ?? networkOptions.signal,
        }),
      options,
    );
  }

  async syncNetworkHistory(signal?: AbortSignal): Promise<CollectionHistorySummary> {
    if (!this.history) throw new Error('收藏历史存储未配置。');
    const checkpoint = this.history.checkpointForResume();
    await this.captureNetworkPages({
      ...(checkpoint ? { checkpoint } : {}),
      signal,
      maxPages: 1000,
      onPage: async (page) => this.history?.savePage(page),
    });
    return this.history.summary();
  }

  collectionHistorySummary(): CollectionHistorySummary | null {
    return this.history?.summary() ?? null;
  }

  writeCollectionHistorySnapshot(path: string): void {
    if (!this.history) throw new Error('收藏历史存储未配置。');
    this.history.writeSnapshot(path);
  }

  writeCollectionDetailSnapshot(path: string): void {
    if (!this.details) throw new Error('收藏详情存储未配置。');
    this.details.writeSnapshot(path);
  }

  /** Total number of collected items (db-backed + persisted cloud cache). */
  async countCollections(): Promise<number> {
    const snapshot = this.cloudCache?.read();
    if (!snapshot) return this.session.collection.count();
    return (await this.mergedLocalItems(snapshot)).length;
  }

  /** 合并当前账号的本地库、已同步云端缓存、已采集历史和已浏览摘要；搜索绝不隐式联网。 */
  async searchLocal(keyword: string, limit = 20, offset = 0) {
    if (!keyword.trim()) return { items: [], total: 0 };
    const items = new Map<string, CollectionItem>();
    const merge = (item: CollectionItem) => {
      const previous = items.get(item.cid);
      if (!previous || item.modifyTime >= previous.modifyTime) items.set(item.cid, { ...item });
    };
    for (let page = 0; ; page++) {
      const rows = await this.session.collection.listAll(200, page * 200);
      for (const item of rows) merge(item);
      if (rows.length < 200) break;
    }
    for (const item of this.cloudCache?.read()?.items ?? []) merge(item);
    for (const item of this.history?.localItems() ?? []) merge(item);
    for (const item of this.listedItems.values()) merge(item);
    const rows = await this.hydrateAuthors([...items.values()]);
    for (let offset = 0; offset < rows.length; offset += 200) {
      const batch = rows.slice(offset, offset + 200);
      const cached = await this.cached(batch.map((item) => item.cid));
      for (const item of batch) {
        const content = cached.get(item.cid);
        if (content) item.cachedContent = content;
      }
    }
    return {
      ...searchCollectionItems(rows, keyword, offset, limit),
      coverage: {
        scope: 'local-database' as const,
        records: rows.length,
        limited: false,
        updatedAt: this.cloudCache?.read()?.syncedAt ?? null,
        available:
          rows.length > 0 ||
          Boolean(this.cloudCache?.read()) ||
          (await this.session.collection.hasLocalList()),
      },
    };
  }

  async readLocalItem(cid: string): Promise<CollectionItem | null> {
    const cloudItem = this.cloudCache?.read()?.items.find((entry) => entry.cid === cid);
    const candidates = [this.listedItems.get(cid), cloudItem, this.history?.getByCid(cid)];
    try {
      candidates.push(await this.session.collection.getByCid(cid));
    } catch {
      /* 本地库暂不可读时仍可打开独立保存的历史。 */
    }
    const item = candidates
      .filter((candidate): candidate is CollectionItem => Boolean(candidate))
      .sort((a, b) => b.modifyTime - a.modifyTime)[0];
    if (!item) return null;
    const content = await this.readCachedContent(cid);
    const [hydrated] = await this.hydrateAuthors([
      { ...item, ...(content ? { cachedContent: content } : {}) },
    ]);
    return hydrated ?? null;
  }

  /** Fresh local detail lookup; never sends a request to QQ. */
  async readCachedDetail(cid: string): Promise<CollectionItem | null> {
    const item = await this.session.collection.getByCid(cid);
    if (!item) return null;
    const stored = this.details?.get(cid);
    if (stored) item.cachedContent = stored;
    const [hydrated] = await this.hydrateAuthors([item]);
    return hydrated ?? item;
  }

  /** Cached content is independent of whether QQ has a local list row for it. */
  async readCachedContent(cid: string): Promise<CollectionCachedContent | null> {
    const stored = this.details?.get(cid);
    if (stored) return stored;
    const local = await this.session.collection.cachedContentByCids([cid]);
    return local.get(cid) ?? null;
  }

  private async cachedListItem(cid: string): Promise<CollectionItem | null> {
    const item = this.listedItems.get(cid);
    if (item) return item;
    const cloudItem = this.cloudCache?.read()?.items.find((entry) => entry.cid === cid);
    if (cloudItem) return cloudItem;
    const historical = this.history?.getByCid(cid);
    if (historical) return historical;
    try {
      return await this.session.collection.getByCid(cid);
    } catch {
      return null;
    }
  }

  mediaCacheDirectory(): string {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    return this.media.root;
  }

  async cachedMediaName(id: string): Promise<string> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    return (await this.media.savedFile(id)).name;
  }

  async saveMediaAs(id: string, path: string): Promise<void> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    await this.media.saveAs(id, path);
  }

  /**
   * 面向详情界面的去重附件清单：只读本地元数据与缓存状态，不发网络请求。
   */
  async listDisplayMedia(cid: string): Promise<CollectionDisplayMediaItem[]> {
    const content = await this.readCachedContent(cid);
    const item = await this.cachedListItem(cid);
    if (!content && !item) return [];
    const refs = collectionMediaReferences(cid, content, item);
    const candidates = buildDisplayMediaCandidates(refs);
    const result: CollectionDisplayMediaItem[] = [];
    for (const candidate of candidates) {
      let activeRef = candidate.reference;
      let cached = this.media ? await this.media.peekCached(activeRef) : null;
      if (!cached && this.media) {
        for (const member of candidate.members) {
          if (member.id === activeRef.id) continue;
          const memberCached = await this.media.peekCached(member);
          if (memberCached) {
            cached = memberCached;
            activeRef = member;
            break;
          }
        }
      }
      const aliasIds = candidate.members
        .map((member) => member.id)
        .filter((memberId) => memberId !== activeRef.id);
      const expectedBytes =
        activeRef.expectedSize && /^\d+$/.test(activeRef.expectedSize)
          ? Number(activeRef.expectedSize)
          : null;
      const bytes = cached
        ? cached.bytes
        : expectedBytes !== null && Number.isSafeInteger(expectedBytes) && expectedBytes > 0
          ? expectedBytes
          : null;
      const available = Boolean(activeRef.uri || activeRef.embeddedSha256 || activeRef.storedFile);
      const needsOnlineQq = Boolean(
        !cached && !activeRef.uri && !activeRef.embeddedSha256 && activeRef.storedFile,
      );
      const role = cached
        ? cached.role
        : activeRef.sourceRole === 'preview'
          ? 'preview'
          : activeRef.sourceRole === 'original-candidate'
            ? 'original'
            : 'unverified';
      const { integrityWarning, integrityDetail } = summarizeMediaIntegrity(cached);
      result.push({
        id: activeRef.id,
        ...(aliasIds.length > 0 ? { aliasIds } : {}),
        kind: activeRef.kind,
        name: candidate.displayName,
        bytes,
        previewUri: candidate.previewUri,
        cached: Boolean(cached),
        available,
        needsOnlineQq,
        role,
        integrityWarning,
        integrityDetail,
      });
    }
    return result;
  }

  async suggestMediaSaveName(cid: string, id: string, fallbackName?: string): Promise<string> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    const content = await this.readCachedContent(cid);
    const item = await this.cachedListItem(cid);
    if (!content && !item) throw new Error('未找到这条收藏。');
    const refs = collectionMediaReferences(cid, content, item);
    const ref = refs.find((entry) => entry.id === id);
    if (!ref) throw new Error('未找到对应的收藏附件。');
    const peeked = await this.media.peekCached(ref);
    if (peeked) {
      try {
        return (await this.media.savedFile(ref.id, fallbackName)).name;
      } catch {
        /* 缓存不可读时回退元数据建议文件名 */
      }
    }
    return suggestDefaultMediaFilename(ref, fallbackName);
  }

  /** 拉取或复用单条附件缓存，返回已校验缓存文件路径、推荐文件名与完整性摘要。 */
  async ensureMediaItem(
    cid: string,
    id: string,
    options: CollectionMediaOptions & { fallbackName?: string } = {},
  ): Promise<{
    receipt: CollectionMediaReceipt;
    path: string;
    name: string;
    integrityWarning: boolean;
    integrityDetail: string | null;
  }> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    options.signal?.throwIfAborted();
    const content = await this.readCachedContent(cid);
    const item = await this.cachedListItem(cid);
    if (!content && !item) throw new Error('未找到这条收藏。');
    const refs = collectionMediaReferences(cid, content, item);
    const ref = refs.find((entry) => entry.id === id);
    if (!ref) throw new Error('未找到对应的收藏附件。');
    const receipt = await this.media.download(ref, {
      ...options,
      resolveDownload: (reference, signal) => this.resolveFileDownload(reference, signal),
      embeddedBytes: ref.embeddedSha256
        ? (collectionEmbeddedAudio(content) ?? undefined)
        : undefined,
    });
    if (receipt.state !== 'downloaded') {
      throw new Error(receipt.error || '收藏附件下载失败。');
    }
    const saved = await this.media.savedFile(ref.id, options.fallbackName, options.signal);
    const { integrityWarning, integrityDetail } = summarizeMediaIntegrity(saved.receipt);
    return {
      receipt: saved.receipt,
      path: saved.path,
      name: saved.name,
      integrityWarning,
      integrityDetail,
    };
  }

  /** 确保单条附件已缓存并原子写入指定目标文件；中途失败不在目标位置留残文件。 */
  async saveMediaItemAs(
    cid: string,
    id: string,
    destination: string,
    options: CollectionMediaOptions & { fallbackName?: string } = {},
  ): Promise<{
    receipt: CollectionMediaReceipt;
    name: string;
    integrityWarning: boolean;
    integrityDetail: string | null;
  }> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    const ensured = await this.ensureMediaItem(cid, id, options);
    options.signal?.throwIfAborted();
    await this.media.copyVerifiedToDestination(
      ensured.path,
      ensured.receipt,
      destination,
      options.signal,
    );
    return {
      receipt: ensured.receipt,
      name: basename(destination) || ensured.name,
      integrityWarning: ensured.integrityWarning,
      integrityDetail: ensured.integrityDetail,
    };
  }

  /** 将单条附件以不重名的真实文件名写入指定目录（批量保存用，不覆盖已有文件）。 */
  async saveMediaItemToDirectory(
    cid: string,
    id: string,
    directory: string,
    usedNames: Set<string>,
    options: CollectionMediaOptions & { fallbackName?: string } = {},
  ): Promise<{
    receipt: CollectionMediaReceipt;
    path: string;
    name: string;
    integrityWarning: boolean;
    integrityDetail: string | null;
  }> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    const ensured = await this.ensureMediaItem(cid, id, options);
    options.signal?.throwIfAborted();
    const fileName = await pickUniqueDirectoryName(directory, ensured.name, usedNames);
    const destination = join(directory, fileName);
    await this.media.copyVerifiedToDestination(
      ensured.path,
      ensured.receipt,
      destination,
      options.signal,
    );
    return {
      receipt: ensured.receipt,
      path: destination,
      name: fileName,
      integrityWarning: ensured.integrityWarning,
      integrityDetail: ensured.integrityDetail,
    };
  }

  /** 收集指定收藏下已缓存好的多个附件，用于 Web/Remote 实时流式打包 ZIP。 */
  async resolveCachedMediaArchiveEntries(
    cid: string,
    entries: readonly { id: string; fallbackName?: string }[],
  ): Promise<Array<{ path: string; name: string }>> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    const content = await this.readCachedContent(cid);
    const item = await this.cachedListItem(cid);
    if (!content && !item) throw new Error('未找到这条收藏。');
    const allowedIds = new Set(collectionMediaReferences(cid, content, item).map((ref) => ref.id));
    const usedNames = new Set<string>();
    const files: Array<{ path: string; name: string }> = [];
    for (const entry of entries) {
      if (!allowedIds.has(entry.id)) continue;
      const saved = await this.media.savedFile(entry.id, entry.fallbackName);
      const uniqueName = pickUniqueArchiveName(saved.name, usedNames);
      files.push({ path: saved.path, name: uniqueName });
    }
    if (!files.length) throw new Error('没有可打包下载的已缓存附件。');
    return files;
  }

  async exportCachedMedia(
    cid: string,
    directory: string,
    signal?: AbortSignal,
  ): Promise<CollectionMediaExportEntry[]> {
    if (!this.media) return [];
    signal?.throwIfAborted();
    const content = await this.readCachedContent(cid);
    const item = await this.cachedListItem(cid);
    const refs = collectionMediaReferences(cid, content, item);
    const entries: CollectionMediaExportEntry[] = [];
    for (const reference of refs) {
      // Detail-embedded audio is already cached; extract it without network I/O.
      if (reference.embeddedSha256)
        await this.media.download(reference, {
          signal,
          embeddedBytes: collectionEmbeddedAudio(content) ?? undefined,
        });
      entries.push(await this.media.exportCached(reference, directory, signal));
    }
    return entries;
  }

  /** URLs and identities come from the account's own metadata, never IPC input. */
  async downloadMedia(
    cid: string,
    options: CollectionMediaOptions = {},
  ): Promise<CollectionMediaReceipt[]> {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    options.signal?.throwIfAborted();
    const content = await this.readCachedContent(cid);
    const item = await this.cachedListItem(cid);
    if (!content && !item) throw new Error('未找到这条收藏。');
    const refs = collectionMediaReferences(cid, content, item);
    if (refs.length > 1000) throw new Error('此收藏附件过多，请分批处理。');
    const receipts: CollectionMediaReceipt[] = [];
    for (const ref of refs) {
      options.signal?.throwIfAborted();
      receipts.push(
        await this.media.download(ref, {
          ...options,
          resolveDownload: (reference, signal) => this.resolveFileDownload(reference, signal),
          embeddedBytes: ref.embeddedSha256
            ? (collectionEmbeddedAudio(content) ?? undefined)
            : undefined,
        }),
      );
    }
    return receipts;
  }

  private async resolveFileDownload(
    reference: import('./collection_media').CollectionMediaReference,
    signal: AbortSignal,
  ): Promise<{ url: string; cookie: string }> {
    signal.throwIfAborted();
    const descriptor = reference.storedFile;
    if (
      !descriptor ||
      !reference.expectedMd5 ||
      !reference.expectedSize ||
      !/^[0-9a-f]{32}$/.test(reference.expectedMd5) ||
      !/^\d+$/.test(reference.expectedSize)
    )
      throw new Error('收藏附件的来源信息不完整。');
    if (!this.nt.resolveQqRuntimeModules || !this.nt.resolveAppidFromMajor)
      throw new Error('当前原生助手无法识别运行中的 QQ 构建。');
    const pid = this.resolvePid();
    const modules = this.nt.resolveQqRuntimeModules(pid);
    if (!modules)
      throw new Error('无法确认运行中 QQ 的原生模块版本；如果 QQ 刚完成热更新，请重启 QQ 后重试。');
    const stamp = (path: string): string => {
      let value: ReturnType<typeof statSync>;
      try {
        value = statSync(path, { bigint: true });
      } catch (error) {
        if (isErrnoPathMissing(error))
          throw new QqRuntimeModulesMissingError(path, { cause: error });
        throw error;
      }
      if (!value.isFile()) throw new Error('运行中 QQ 的模块不可用。');
      return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
    };
    const generation = [stamp(modules.majorPath), stamp(modules.wrapperPath)].join('/');
    const check = (): void => {
      signal.throwIfAborted();
      const current = this.nt.resolveQqRuntimeModules!(pid);
      if (!current)
        throw new Error(
          '无法确认运行中 QQ 的原生模块版本；如果 QQ 刚完成热更新，请重启 QQ 后重试。',
        );
      if (
        this.resolvePid() !== pid ||
        current.majorPath !== modules.majorPath ||
        current.wrapperPath !== modules.wrapperPath ||
        [stamp(modules.majorPath), stamp(modules.wrapperPath)].join('/') !== generation
      )
        throw new Error('QQ 会话或版本已变化，请重新连接后重试。');
    };
    const info = this.nt.resolveAppidFromMajor(modules.majorPath);
    check();
    if (!info.version || !info.build)
      throw new Error('无法识别运行中的 QQ 构建，不能申请收藏附件下载。');
    const build = `${info.version}-${info.build}`;
    const resource = await this.withWeiyunCredential(
      (cred) =>
        applyCollectionFileDownload(
          cred,
          reference.cid,
          {
            ...descriptor,
            name: reference.name,
            uid: descriptor.uid === undefined ? undefined : BigInt(descriptor.uid),
            size: BigInt(reference.expectedSize!),
            md5: Buffer.from(reference.expectedMd5!, 'hex'),
            sha1: descriptor.sha1 === undefined ? undefined : Buffer.from(descriptor.sha1, 'hex'),
          },
          build,
          { signal },
        ),
      check,
    );
    check();
    return resource;
  }

  /** Fetch declared file/video originals before export; offline export only copies the cache. */
  async downloadOriginalFiles(
    cid: string,
    signal?: AbortSignal,
  ): Promise<{ failed: number; attempted: number; stopRequests: boolean }> {
    return this.downloadExportAttachments(cid, signal, false);
  }

  /** 导出时获取所有已声明附件；缓存、原件/预览身份和失败退避沿用同一条链路。 */
  async downloadExportMedia(cid: string, signal?: AbortSignal) {
    return this.downloadExportAttachments(cid, signal, true);
  }

  private async downloadExportAttachments(
    cid: string,
    signal: AbortSignal | undefined,
    includeReferenced: boolean,
  ) {
    if (!this.media) throw new Error('收藏附件缓存未配置。');
    const content = await this.readCachedContent(cid);
    const item = await this.cachedListItem(cid);
    const refs = collectionMediaReferences(cid, content, item).filter(
      (ref) => ref.storedFile || (includeReferenced && (ref.uri || ref.embeddedSha256)),
    );
    if (refs.length > 1000) throw new Error('此收藏附件过多，请分批处理。');
    let failed = 0;
    let consecutiveFailures = 0;
    let attempted = 0;
    let stopRequests = false;
    for (const ref of refs) {
      signal?.throwIfAborted();
      if (!ref.storedFile && ref.uri && !(await this.media.cached(ref, signal))) attempted++;
      const receipt = await this.media.download(ref, {
        signal,
        embeddedBytes: ref.embeddedSha256
          ? (collectionEmbeddedAudio(content) ?? undefined)
          : undefined,
        resolveDownload: (reference, requestSignal) => {
          attempted++;
          return this.resolveFileDownload(reference, requestSignal);
        },
      });
      if (receipt.state !== 'downloaded' || (ref.storedFile && receipt.role !== 'original')) {
        failed++;
        stopRequests =
          /QQ 构建|在线|认证|登录|p_skey|credential|过于频繁|代码 -10003|版本已变化/i.test(
            receipt.error ?? '',
          );
        if (stopRequests || ++consecutiveFailures >= 3) break;
      } else consecutiveFailures = 0;
    }
    return { failed, attempted, stopRequests };
  }

  /**
   * Fetch up to 20 full favorite bodies from operation 20001. Existing official
   * QQ or WeQ cache entries are reused unless `force` is requested.
   */
  async fetchDetails(
    cids: readonly string[],
    options: CollectionDetailFetchOptions = {},
  ): Promise<CollectionNetworkDetail[]> {
    if (cids.length < 1 || cids.length > 20 || new Set(cids).size !== cids.length) {
      throw new Error('收藏详情每批需要 1–20 个不同的 ID。');
    }
    options.signal?.throwIfAborted();
    const cached = options.force
      ? new Map<string, CollectionCachedContent>()
      : await this.cached(cids);
    const missing = cids.filter((cid) => !cached.has(cid));
    if (missing.length > 0) {
      let capture: ReturnType<CollectionDetailStore['saveRawBatch']> | undefined;
      const fetched = await this.withWeiyunCredential(
        (credential) => {
          capture = undefined;
          return getCollectionDetailsNetwork(credential, missing, {
            signal: options.signal,
            onRawResponse: this.details
              ? ({ cids: responseCids, response }) => {
                  capture = this.details?.saveRawBatch(responseCids, response);
                }
              : undefined,
          });
        },
        () => options.signal?.throwIfAborted(),
      );
      options.signal?.throwIfAborted();
      if (this.details) {
        if (!capture) throw new Error('收藏详情原始响应未保存。');
        this.details.commitBatch(fetched, capture);
      }
      for (const detail of fetched) {
        detail.content.fetched = true;
        cached.set(detail.cid, detail.content);
      }
    }
    return cids.map((cid) => {
      const content = cached.get(cid);
      if (!content) throw new Error(`收藏详情未返回：${cid}`);
      return { cid, content };
    });
  }

  /**
   * 严格云端拉取路径：拿 weiyun.com p_skey → collector.fcg 拉取；失败直接抛出错误。
   * 每拉完一页即渐进合并并落盘到 `collection-cloud/<id>/cloud-list.json`。
   */
  private async fetchNetworkStrict(
    limit: number,
    offset: number,
    signal?: AbortSignal,
  ): Promise<CollectionPage> {
    const wanted = offset + limit + 1;
    let itemsAll: CollectionItem[];
    let serverHasMore: boolean;
    const cachedSnapshot =
      offset > 0 &&
      this.networkSnapshot &&
      Date.now() - this.networkSnapshot.at <= NETWORK_SNAPSHOT_TTL_MS &&
      (!this.networkSnapshot.serverHasMore || this.networkSnapshot.items.length >= wanted)
        ? this.networkSnapshot
        : null;

    if (cachedSnapshot) {
      itemsAll = cachedSnapshot.items;
      serverHasMore = cachedSnapshot.serverHasMore;
    } else {
      if (offset === 0) {
        this.networkFetchGeneration += 1;
        this.networkSnapshot = null;
      }
      const generation = this.networkFetchGeneration;
      let persistedViaCallback = false;
      const persistSnapshot = (
        items: readonly CollectionItem[],
        complete: boolean,
        nextCursor: CollectionNetworkCursor | null,
      ) => {
        if (generation !== this.networkFetchGeneration) return;
        this.mergedCache = null;
        if (complete) {
          this.listedItems.clear();
        }
        for (const item of items) this.listedItems.set(item.cid, item);
        try {
          this.cloudCache?.save(items, {
            complete,
            nextCursor,
            mergeExisting: !complete,
          });
        } catch (error) {
          this.logger.warn('failed to persist cloud collection cache', {
            event: 'collection-cloud-cache-save-failed',
            ...logErrorContext(error),
          });
        }
      };

      const page = await this.withWeiyunCredential(
        (cred) =>
          getCollectionListNetwork(cred, wanted, {
            ...(signal ? { signal } : {}),
            onPage: ({ items, hasMore, nextCursor }) => {
              persistedViaCallback = true;
              persistSnapshot(items, !hasMore, nextCursor);
            },
          }),
        () => signal?.throwIfAborted(),
      );
      itemsAll = page.items;
      serverHasMore = page.serverHasMore ?? page.hasMore;
      if (generation === this.networkFetchGeneration) {
        this.networkSnapshot = { at: Date.now(), items: itemsAll, serverHasMore };
        if (!persistedViaCallback) {
          persistSnapshot(itemsAll, !serverHasMore, page.nextCursor ?? null);
        }
      }
    }

    const window = await this.hydrateAuthors(itemsAll.slice(offset, offset + limit));
    for (const item of window) this.listedItems.set(item.cid, item);
    // Cloud summaries do not carry full content. Preserve independently loaded
    // local details when the network stage replaces the initial database page.
    try {
      const cached = await this.cached(window.map((item) => item.cid));
      for (const item of window) {
        const content = cached.get(item.cid);
        if (content) item.cachedContent = content;
      }
    } catch (error) {
      this.logger.warn('collection detail cache unavailable', {
        event: 'collection-detail-cache-failed',
        ...logErrorContext(error),
      });
    }
    const hasMore = serverHasMore || itemsAll.length > offset + limit;
    return { items: window, offset, limit, hasMore, source: 'network' };
  }

  /**
   * 网络路径:拿 weiyun.com p_skey → collector.fcg 拉取。拿不到 p_skey 或网络请求
   * 失败均返回 null,让调用方回退 collection.db。
   */
  private async tryNetwork(limit: number, offset: number): Promise<CollectionPage | null> {
    try {
      return await this.fetchNetworkStrict(limit, offset);
    } catch (error) {
      this.logger.warn('collection network fetch failed — falling back to collection.db', {
        event: 'collection-network-fetch-failed',
        ...logErrorContext(error),
      });
      return null;
    }
  }

  private async mergedLocalItems(snapshot: CollectionCloudSnapshot): Promise<CollectionItem[]> {
    const now = Date.now();
    let dbCount = -1;
    try {
      dbCount = await this.session.collection.count();
    } catch {
      /* 本地 collection.db 不可读时退化为仅用云端快照。 */
    }
    if (
      this.mergedCache &&
      this.mergedCache.snapshot === snapshot &&
      this.mergedCache.dbCount === dbCount &&
      now - this.mergedCache.at < MERGED_LOCAL_CACHE_TTL_MS
    ) {
      return this.mergedCache.items;
    }
    if (dbCount === 0) {
      const items = snapshot.items;
      this.mergedCache = { snapshot, dbCount, at: now, items };
      return items;
    }
    const byCid = new Map<string, CollectionItem>();
    for (const item of snapshot.items) byCid.set(item.cid, { ...item });
    // 非空快照优先使用服务端最新时间戳作为基线，避免本机与服务端时钟偏差误滤新项或复活已删项。
    // 渐进缓存尚未拉到底时，本地较旧条目同样保留，避免遮蔽未同步到的历史本地收藏。
    const newerCutoff = snapshot.maxServerTime > 0 ? snapshot.maxServerTime : snapshot.syncedAt;
    try {
      for (let page = 0; ; page++) {
        const rows = await this.session.collection.listAll(200, page * 200);
        for (const row of rows) {
          const existing = byCid.get(row.cid);
          if (existing) {
            if (row.modifyTime > existing.modifyTime) byCid.set(row.cid, { ...row });
            else if (row.cachedContent && !existing.cachedContent)
              existing.cachedContent = row.cachedContent;
          } else if (
            !snapshot.complete ||
            Math.max(row.collectTime, row.modifyTime) > newerCutoff
          ) {
            byCid.set(row.cid, { ...row });
          }
        }
        if (rows.length < 200) break;
      }
    } catch {
      /* 本地 collection.db 暂不可读时仍保留已持久化的云端收藏列表。 */
    }
    const items = sortCollectionItems([...byCid.values()]);
    this.mergedCache = { snapshot, dbCount, at: now, items };
    return items;
  }

  /** Local collection.db (+ persisted cloud cache) path — fetches one extra row to compute `hasMore`. */
  private async fromDb(limit: number, offset: number): Promise<CollectionPage> {
    const snapshot = this.cloudCache?.read();
    let rows: CollectionItem[];
    let hasMore: boolean;
    if (snapshot) {
      const merged = await this.mergedLocalItems(snapshot);
      rows = merged.slice(offset, offset + limit).map((item) => ({ ...item }));
      hasMore = merged.length > offset + limit;
    } else {
      const raw = await this.session.collection.listAll(limit + 1, offset);
      hasMore = raw.length > limit;
      rows = hasMore ? raw.slice(0, limit) : raw;
    }
    const items = await this.hydrateAuthors(rows);
    const stored = this.details?.getMany(items.map((item) => item.cid));
    if (stored) {
      for (const item of items) {
        const content = stored.get(item.cid);
        if (content) item.cachedContent = content;
      }
    }
    return {
      items,
      offset,
      limit,
      hasMore,
      source: 'db',
      ...(snapshot
        ? {
            cacheIncomplete: !snapshot.complete,
            cachedCount: snapshot.items.length,
          }
        : {}),
    };
  }

  /**
   * 批量补全收藏作者展示名（remark || nick || groupCard || strId || numId）。
   * 查询异常不阻塞主链路，单源覆盖列表、详情、本地搜索、导出与 MCP。
   */
  private async hydrateAuthors(items: readonly CollectionItem[]): Promise<CollectionItem[]> {
    if (items.length === 0) return [];
    const uids = new Set<string>();
    const uins = new Set<bigint>();
    for (const item of items) {
      const author = item.author;
      if (!author) continue;
      const uid = author.uid?.trim();
      if (uid) uids.add(uid);
      if (author.numId && author.numId > 0n) uins.add(author.numId);
    }

    const byUid = new Map<string, { nick: string; remark: string }>();
    const byUin = new Map<string, { uid: string; nick: string; remark: string }>();
    const profileInfo = this.session.profileInfo;

    if (profileInfo?.memberNamesByUids && uids.size > 0) {
      try {
        const rows = await profileInfo.memberNamesByUids([...uids]);
        for (const row of rows) {
          const uid = row.uid.trim();
          if (!uid) continue;
          byUid.set(uid, { nick: row.nick.trim(), remark: row.remark.trim() });
        }
      } catch (error) {
        this.logger.warn('collection author uid lookup failed', {
          event: 'collection-author-uid-lookup-failed',
          ...logErrorContext(error),
        });
      }
    }

    if (profileInfo?.namesByUins && uins.size > 0) {
      try {
        const map = await profileInfo.namesByUins([...uins]);
        for (const [uinKey, entry] of Object.entries(map)) {
          byUin.set(uinKey, {
            uid: entry.uid.trim(),
            nick: entry.nick.trim(),
            remark: entry.remark.trim(),
          });
        }
      } catch (error) {
        this.logger.warn('collection author uin lookup failed', {
          event: 'collection-author-uin-lookup-failed',
          ...logErrorContext(error),
        });
      }
    }

    // 仅对资料库未命中的群来源收藏回退查本地群成员表（群名片 / 群昵称）。
    const missingByGroup = new Map<bigint, { uids: Set<string>; uins: Set<bigint> }>();
    const groupMembers = this.session.groupMembers;
    if (groupMembers) {
      for (const item of items) {
        const author = item.author;
        if (!author?.groupId || author.groupId <= 0n) continue;
        const uid = author.uid?.trim() ?? '';
        const uinKey = author.numId && author.numId > 0n ? author.numId.toString() : '';
        const profile =
          (uid ? byUid.get(uid) : undefined) ?? (uinKey ? byUin.get(uinKey) : undefined);
        if (profile?.remark || profile?.nick) continue;
        if (!uid && !(author.numId && author.numId > 0n)) continue;
        let bucket = missingByGroup.get(author.groupId);
        if (!bucket) {
          bucket = { uids: new Set<string>(), uins: new Set<bigint>() };
          missingByGroup.set(author.groupId, bucket);
        }
        if (uid) bucket.uids.add(uid);
        if (author.numId && author.numId > 0n) bucket.uins.add(author.numId);
      }
    }

    const groupCardByUid = new Map<string, string>();
    const groupCardByUin = new Map<string, string>();
    if (groupMembers && missingByGroup.size > 0) {
      const chunkSize = 400;
      for (const [groupId, bucket] of missingByGroup) {
        const uidList = [...bucket.uids];
        for (let i = 0; i < uidList.length; i += chunkSize) {
          try {
            const members = await groupMembers.getMembersByUids(
              groupId,
              uidList.slice(i, i + chunkSize),
            );
            for (const member of members) {
              const display = member.card.trim() || member.nick.trim();
              if (!display) continue;
              if (member.uid) groupCardByUid.set(`${groupId}:${member.uid}`, display);
              if (member.uin > 0n) groupCardByUin.set(`${groupId}:${member.uin}`, display);
            }
          } catch (error) {
            this.logger.warn('collection group member uid lookup failed', {
              event: 'collection-group-member-uid-failed',
              ...logErrorContext(error),
            });
          }
        }
        const unresolvedUins = [...bucket.uins].filter(
          (uin) => !groupCardByUin.has(`${groupId}:${uin}`),
        );
        for (let i = 0; i < unresolvedUins.length; i += chunkSize) {
          try {
            const members = await groupMembers.getMembersByUins(
              groupId,
              unresolvedUins.slice(i, i + chunkSize),
            );
            for (const member of members) {
              const display = member.card.trim() || member.nick.trim();
              if (!display) continue;
              if (member.uid) groupCardByUid.set(`${groupId}:${member.uid}`, display);
              if (member.uin > 0n) groupCardByUin.set(`${groupId}:${member.uin}`, display);
            }
          } catch (error) {
            this.logger.warn('collection group member uin lookup failed', {
              event: 'collection-group-member-uin-failed',
              ...logErrorContext(error),
            });
          }
        }
      }
    }

    return items.map((item) => {
      const author = item.author;
      if (!author) return item;
      const uid = author.uid?.trim() ?? '';
      const numId = author.numId && author.numId > 0n ? author.numId : 0n;
      const uinKey = numId > 0n ? numId.toString() : '';
      const fromUid = uid ? byUid.get(uid) : undefined;
      const fromUin = uinKey ? byUin.get(uinKey) : undefined;
      const remark = fromUid?.remark || fromUin?.remark || '';
      const nick = fromUid?.nick || fromUin?.nick || '';
      const groupCard =
        author.groupId && author.groupId > 0n
          ? (uid ? groupCardByUid.get(`${author.groupId}:${uid}`) : undefined) ||
            (uinKey ? groupCardByUin.get(`${author.groupId}:${uinKey}`) : undefined) ||
            ''
          : '';
      const strId = author.strId?.trim() ?? '';
      const resolved = remark || nick || groupCard || strId || uinKey || author.name?.trim() || '';
      if (!resolved || resolved === author.name) return item;
      return {
        ...item,
        author: {
          ...author,
          name: resolved,
        },
      };
    });
  }

  /** Merge official QQ detail rows with WeQ's durable network detail cache. */
  private async cached(cids: readonly string[]): Promise<Map<string, CollectionCachedContent>> {
    let cached = new Map<string, CollectionCachedContent>();
    try {
      cached = await this.session.collection.cachedContentByCids(cids);
    } catch (error) {
      this.logger.warn('official collection detail cache unavailable', {
        event: 'collection-detail-db-failed',
        ...logErrorContext(error),
      });
    }
    const stored = this.details?.getMany(cids);
    if (stored) {
      for (const [cid, content] of stored) cached.set(cid, content);
    }
    return cached;
  }
}
