/**
 * 表情包博物馆 & 梗起源考古主服务。
 *
 * 设计要点：
 * - 按需懒启：构造时绝不打开 SQLite、不扫库、不起 Worker，零启动开销；
 * - 严格只读 `nt_msg.db`：仅调用 `groupMsgs.readRawMediaScanPage` / `c2cMsgs.readRawMediaScanPage`
 *   （时间统一 `"40050"`，群表排除 `NOT_GROUP_SYNC_PLACEHOLDER_SQL`），所有索引写入独立派生 SQLite；
 * - 低优先级后台让出：通过 `withDatabasePriority('background', ...)` 与批间 `setImmediate` 保证前台聊天丝滑；
 * - 支持实时进度推送、暂停、断点续扫、增量更新与重建索引；
 * - 复用现有 `writeZipFile` / `sanitizeSegment` / `uniqueName` / `sniffImageExt` 完成高清原图打包导出。
 */

import { existsSync, statSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { AccountSession } from '@weq/account';
import { withDatabasePriority, type RawMediaScanPage } from '@weq/db';
import type { Platform } from '@weq/platform';
import { displayGroupName } from '../../common/display_name';
import { sanitizeSegment, uniqueName } from '../../common/path_sanitize';
import { writeZipFile } from '../../common/zip';
import { resolveChatpicFile } from '../chatpic';
import { sniffImageExt } from '../export/emoji_export';
import { MemeMuseumStore, resolveMemeMuseumStorePath, type MemeMuseumNameResolver } from './store';
import type {
  MemeExportItemFailure,
  MemeExportPackResult,
  MemeItemDetail,
  MemeItemSummary,
  MemeLeaderboardsResult,
  MemeMuseumListRequest,
  MemeMuseumListResponse,
  MemeScanMode,
  MemeScanPhase,
  MemeScanProgress,
} from './types';
import { MemeMuseumWorkerClient } from './worker_client';

const DEFAULT_BATCH_SIZE = 256;

export interface MemeMuseumSessionLike {
  readonly context: { uin: string };
  readonly msgDbPath: string;
  readonly selfUid?: string;
  readonly groupMsgs: {
    readRawMediaScanPage(afterRowId?: bigint, limit?: number): Promise<RawMediaScanPage>;
  };
  readonly c2cMsgs?: {
    readRawMediaScanPage(afterRowId?: bigint, limit?: number): Promise<RawMediaScanPage>;
  };
  readonly groupDetail?: Pick<AccountSession['groupDetail'], 'listAll'>;
  readonly profileInfo?: Partial<
    Pick<AccountSession['profileInfo'], 'listProfiles' | 'nicksByUids' | 'nicksByUins'>
  >;
  readonly uidMap?: Pick<AccountSession['uidMap'], 'uinByUid' | 'uidByUin'>;
}

export interface MemeMuseumServiceOptions {
  /** 派生索引缓存根目录（空时使用内存库，供离线单测使用）。 */
  cacheRoot?: string | null;
  /** 账号配置 ID，用于隔离活库与多份静态备份缓存。 */
  configId?: string;
  /** 后台解码 Worker 路径（`memeMuseumWorker.mjs`）；缺省时回退本地纯计算。 */
  workerPath?: string | URL;
  /** 平台目录解析器（用于解析本地原图/缩略图文件，支持一键收藏与原图打包导出）。 */
  platform?: Platform;
  /** 可选安卓 chatpic 备份根目录。 */
  chatpicRoot?: () => string | null;
  /** 可选商城表情本地解密读取（复用 `EmojiService.resolveMarketFace`）。 */
  resolveMarketFaceFile?: (packId: number, hash: string) => Promise<string | null>;
  /** 可选已缓存收藏表情原图读取（复用 `EmojiService` / `FavoriteEmojiCache`）。 */
  resolveFavoriteCacheFile?: (md5: string) => Promise<string | null>;
  /** 单批扫描行数（默认 256）。 */
  batchSize?: number;
}

interface NameCatalog {
  groupNames: Map<string, string>;
  senderNamesByUid: Map<string, string>;
  senderNamesByUin: Map<string, string>;
  loaded: boolean;
}

function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message))) {
    return true;
  }
  return false;
}

function monthBucketsForTimes(timesSec: readonly number[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const sec of timesSec) {
    if (!(sec > 0)) continue;
    // 同时检查 UTC 与 UTC+8 跨月边界，避免午夜边界错月。
    for (const offsetSec of [8 * 3600, 0]) {
      const d = new Date((sec + offsetSec) * 1000);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const key = `${y}-${m}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
  }
  return out;
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

async function detectImageExt(filePath: string, fallbackName?: string): Promise<string> {
  try {
    const fh = await open(filePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const sniffed = sniffImageExt(buf.subarray(0, bytesRead));
      if (sniffed) return sniffed;
    } finally {
      await fh.close();
    }
  } catch {
    /* ignore */
  }
  const ext = extname(fallbackName || filePath).toLowerCase();
  if (/^\.(png|jpe?g|gif|webp|bmp|apng)$/.test(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  return '.png';
}

export class MemeMuseumService {
  private store: MemeMuseumStore | null = null;
  private readonly worker: MemeMuseumWorkerClient;
  private readonly batchSize: number;
  private activeScan: {
    controller: AbortController;
    promise: Promise<MemeScanProgress>;
  } | null = null;
  private phase: MemeScanPhase = 'idle';
  private currentTable: 'group' | 'c2c' | undefined;
  private lastError: string | undefined;
  private readonly listeners = new Set<(progress: MemeScanProgress) => void>();
  private disposed = false;
  private readonly names: NameCatalog = {
    groupNames: new Map(),
    senderNamesByUid: new Map(),
    senderNamesByUin: new Map(),
    loaded: false,
  };
  private nameLoadPromise: Promise<void> | null = null;
  private readonly monthDirCache = new Map<string, string[]>();

  constructor(
    private readonly session: MemeMuseumSessionLike,
    private readonly options: MemeMuseumServiceOptions = {},
  ) {
    this.worker = new MemeMuseumWorkerClient(options.workerPath);
    this.batchSize = Math.max(16, Math.min(1024, options.batchSize ?? DEFAULT_BATCH_SIZE));
  }

  private getStore(): MemeMuseumStore {
    if (this.disposed) throw new Error('表情包博物馆服务已释放');
    if (!this.store) {
      const dbPath = resolveMemeMuseumStorePath({
        uin: this.session.context.uin,
        configId: this.options.configId,
        msgDbPath: this.session.msgDbPath,
        cacheRoot: this.options.cacheRoot,
      });
      this.store = new MemeMuseumStore(dbPath);
      const state = this.store.getScanState();
      if (state.groupComplete && state.c2cComplete && state.scannedBatches > 0) {
        this.phase = 'completed';
      } else if (state.scannedBatches > 0) {
        this.phase = 'paused';
      }
    }
    return this.store;
  }

  private async ensureNamesLoaded(): Promise<void> {
    if (this.names.loaded) return;
    if (this.nameLoadPromise) return this.nameLoadPromise;
    this.nameLoadPromise = (async () => {
      try {
        if (this.session.groupDetail?.listAll) {
          const groups = await this.session.groupDetail.listAll().catch(() => []);
          for (const g of groups) {
            const code = String(g.groupCode ?? '');
            if (!code) continue;
            const name = displayGroupName(
              {
                groupName: g.groupName,
                remark:
                  (g as { remark?: string | null; remarkName?: string | null }).remark ??
                  (g as { remarkName?: string | null }).remarkName,
              },
              code,
            );
            if (name) this.names.groupNames.set(code, name);
          }
        }
        if (this.session.profileInfo?.listProfiles) {
          const profiles = await this.session.profileInfo.listProfiles(4000, 0).catch(() => []);
          for (const p of profiles) {
            const label = (p.remark || p.nick || '').trim();
            if (!label) continue;
            if (p.uid && !this.names.senderNamesByUid.has(p.uid)) {
              this.names.senderNamesByUid.set(p.uid, label);
            }
            if (p.uin && !this.names.senderNamesByUin.has(String(p.uin))) {
              this.names.senderNamesByUin.set(String(p.uin), label);
            }
          }
        }
      } finally {
        this.names.loaded = true;
      }
    })();
    return this.nameLoadPromise;
  }

  private async hydrateSenderNames(uids: readonly string[]): Promise<void> {
    if (!this.session.profileInfo?.nicksByUids) return;
    const missing = [...new Set(uids.filter((u) => u && !this.names.senderNamesByUid.has(u)))];
    if (!missing.length) return;
    const resolved = await this.session.profileInfo.nicksByUids(missing).catch(() => ({}));
    for (const [uid, nick] of Object.entries(resolved)) {
      const trimmed = nick?.trim();
      if (trimmed) this.names.senderNamesByUid.set(uid, trimmed);
    }
  }

  private createResolver(): MemeMuseumNameResolver {
    return {
      senderName: (uid, uin) => {
        if (uid) {
          const byUid = this.names.senderNamesByUid.get(uid);
          if (byUid) return byUid;
        }
        const resolvedUin =
          (uin && uin !== '0' ? uin : '') ||
          (uid && this.session.uidMap?.uinByUid?.(uid)
            ? String(this.session.uidMap.uinByUid(uid))
            : '');
        if (resolvedUin) {
          const byUin = this.names.senderNamesByUin.get(resolvedUin);
          if (byUin) return byUin;
          if (resolvedUin === this.session.context.uin) return '我';
          return resolvedUin;
        }
        if (uid && uid === this.session.selfUid) return '我';
        return uid ? uid.slice(0, 14) : '未知群友';
      },
      convName: (convType, convId) => {
        if (convType === 'group') {
          return this.names.groupNames.get(convId) || `群 ${convId}`;
        }
        const byUid = this.names.senderNamesByUid.get(convId);
        if (byUid) return `与 ${byUid} 的私聊`;
        const uin = this.session.uidMap?.uinByUid?.(convId);
        if (uin) {
          const byUin = this.names.senderNamesByUin.get(String(uin));
          if (byUin) return `与 ${byUin} 的私聊`;
          return `与 ${String(uin)} 的私聊`;
        }
        return convId ? `私聊 ${convId.slice(0, 12)}` : '私聊';
      },
    };
  }

  private emitProgress(): MemeScanProgress {
    const progress = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(progress);
      } catch {
        /* ignore subscriber error */
      }
    }
    return progress;
  }

  subscribeProgress(listener: (progress: MemeScanProgress) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 读取当前扫描进度与馆藏统计（按需打开本地派生索引库）。 */
  getStatus(): MemeScanProgress {
    const store = this.getStore();
    const state = store.getScanState();
    const stats = store.getStats();
    const running = Boolean(this.activeScan);
    const complete = state.groupComplete && state.c2cComplete && !running;
    const paused = !running && !complete && state.scannedBatches > 0 && this.phase !== 'error';
    const phase: MemeScanPhase = running
      ? this.phase
      : this.phase === 'error'
        ? 'error'
        : complete && state.scannedBatches > 0
          ? 'completed'
          : paused
            ? 'paused'
            : 'idle';
    return {
      phase,
      running,
      paused,
      complete: complete && state.scannedBatches > 0,
      hasData: stats.qualifiedCount > 0 || state.scannedBatches > 0,
      ...(running && this.currentTable ? { currentTable: this.currentTable } : {}),
      scannedBatches: state.scannedBatches,
      scannedMessages: state.scannedMessages,
      matchedEvents: state.matchedEvents,
      lastSendTime: state.lastSendTime,
      updatedAt: state.updatedAt,
      ...(this.lastError ? { error: this.lastError } : {}),
      stats,
    };
  }

  /** 启动、续扫、增量更新或重建表情包博物馆索引（异步后台流式扫描）。 */
  startScan(mode: MemeScanMode = 'resume'): MemeScanProgress {
    if (this.disposed) throw new Error('表情包博物馆服务已释放');
    if (this.activeScan) {
      return this.getStatus();
    }
    const store = this.getStore();
    this.lastError = undefined;
    if (mode === 'rebuild') {
      store.clearAll();
    } else if (mode === 'incremental') {
      store.saveScanState({
        groupComplete: false,
        c2cComplete: false,
      });
    } else {
      const state = store.getScanState();
      // 如果上次已经扫完，点击「继续/更新」自动切为增量检查新增消息。
      if (state.groupComplete && state.c2cComplete) {
        store.saveScanState({
          groupComplete: false,
          c2cComplete: false,
        });
      }
    }

    const controller = new AbortController();
    this.phase = 'scanning_group';
    this.currentTable = 'group';

    const finishActive = () => {
      if (this.activeScan?.controller === controller) {
        this.activeScan = null;
        this.currentTable = undefined;
      }
    };

    const promise = this.runScanLoop(controller.signal, finishActive);
    this.activeScan = { controller, promise };
    return this.emitProgress();
  }

  /** 等待当前后台扫描任务结束（主要用于测试与同步流程）。 */
  async waitForScan(): Promise<MemeScanProgress> {
    if (this.activeScan) {
      return this.activeScan.promise;
    }
    return this.getStatus();
  }

  /** 暂停当前后台扫描，已扫批次游标均已安全持久化。 */
  pauseScan(): MemeScanProgress {
    if (this.activeScan) {
      this.activeScan.controller.abort();
      this.phase = 'paused';
      this.currentTable = undefined;
    }
    return this.emitProgress();
  }

  /** 单步扫描一批（供需要精细步进控制或单测验证断点续扫使用）。 */
  async scanOneBatch(signal?: AbortSignal): Promise<{ done: boolean; progress: MemeScanProgress }> {
    const store = this.getStore();
    let state = store.getScanState();

    // 阶段 1：群聊表
    if (!state.groupComplete) {
      this.phase = 'scanning_group';
      this.currentTable = 'group';
      const after = state.groupCursorRowId ? BigInt(state.groupCursorRowId) : undefined;
      const page = await withDatabasePriority(
        'background',
        () => this.session.groupMsgs.readRawMediaScanPage(after, this.batchSize),
        signal,
      );
      signal?.throwIfAborted();
      const occurrences = await this.worker.extractBatch(page.rows, signal);
      signal?.throwIfAborted();

      const lastTimeInBatch = page.rows.reduce(
        (max, r) => (r.sendTime > max ? r.sendTime : max),
        state.lastSendTime,
      );
      const { applied, state: nextState } = store.applyBatch(occurrences, {
        ...(page.lastRowId !== undefined ? { groupCursorRowId: String(page.lastRowId) } : {}),
        groupComplete: !page.hasMore,
        scannedBatches: state.scannedBatches + 1,
        scannedMessages: state.scannedMessages + page.rows.length,
        matchedEvents: state.matchedEvents + occurrences.length,
        lastSendTime: lastTimeInBatch,
      });
      void applied;
      state = nextState;
      const done = state.groupComplete && state.c2cComplete;
      if (done) this.phase = 'completed';
      return { done, progress: this.emitProgress() };
    }

    // 阶段 2：私聊表
    if (!state.c2cComplete) {
      if (!this.session.c2cMsgs?.readRawMediaScanPage) {
        store.saveScanState({ c2cComplete: true });
        this.phase = 'completed';
        return { done: true, progress: this.emitProgress() };
      }
      this.phase = 'scanning_c2c';
      this.currentTable = 'c2c';
      const after = state.c2cCursorRowId ? BigInt(state.c2cCursorRowId) : undefined;
      const page = await withDatabasePriority(
        'background',
        () => this.session.c2cMsgs!.readRawMediaScanPage(after, this.batchSize),
        signal,
      );
      signal?.throwIfAborted();
      const occurrences = await this.worker.extractBatch(page.rows, signal);
      signal?.throwIfAborted();

      const lastTimeInBatch = page.rows.reduce(
        (max, r) => (r.sendTime > max ? r.sendTime : max),
        state.lastSendTime,
      );
      const { state: nextState } = store.applyBatch(occurrences, {
        ...(page.lastRowId !== undefined ? { c2cCursorRowId: String(page.lastRowId) } : {}),
        c2cComplete: !page.hasMore,
        scannedBatches: state.scannedBatches + 1,
        scannedMessages: state.scannedMessages + page.rows.length,
        matchedEvents: state.matchedEvents + occurrences.length,
        lastSendTime: lastTimeInBatch,
      });
      state = nextState;
      const done = state.groupComplete && state.c2cComplete;
      if (done) this.phase = 'completed';
      return { done, progress: this.emitProgress() };
    }

    this.phase = 'completed';
    return { done: true, progress: this.emitProgress() };
  }

  private async runScanLoop(
    signal: AbortSignal,
    finishActive: () => void,
  ): Promise<MemeScanProgress> {
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done } = await this.scanOneBatch(signal);
        if (done) {
          this.phase = 'completed';
          finishActive();
          return this.emitProgress();
        }
        await yieldToEventLoop();
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) {
        this.phase = 'paused';
        finishActive();
        return this.emitProgress();
      }
      this.phase = 'error';
      this.lastError = error instanceof Error ? error.message : String(error);
      finishActive();
      return this.emitProgress();
    }
  }

  async listItems(request: MemeMuseumListRequest = {}): Promise<MemeMuseumListResponse> {
    await this.ensureNamesLoaded();
    const store = this.getStore();
    const keyword = request.search?.trim().toLowerCase() ?? '';
    const matchedConvIds: string[] = [];
    const matchedSenderIds: string[] = [];
    if (keyword) {
      for (const [code, name] of this.names.groupNames) {
        if (name.toLowerCase().includes(keyword)) matchedConvIds.push(code);
      }
      for (const [uid, name] of this.names.senderNamesByUid) {
        if (name.toLowerCase().includes(keyword)) {
          matchedSenderIds.push(uid);
          matchedConvIds.push(uid);
        }
      }
      for (const [uin, name] of this.names.senderNamesByUin) {
        if (name.toLowerCase().includes(keyword)) matchedSenderIds.push(uin);
      }
    }
    const limit = Math.max(1, Math.min(200, Math.floor(request.limit ?? 60)));
    const offset = Math.max(0, Math.floor(request.offset ?? 0));
    const firstPass = store.listItems({
      filter: request.filter ?? 'all',
      sort: request.sort ?? 'hot',
      search: request.search,
      matchedConvIds,
      matchedSenderIds,
      limit,
      offset,
      resolver: this.createResolver(),
    });
    const missingUids = firstPass.items
      .map((item) => item.firstSenderUid)
      .filter((u) => u && !this.names.senderNamesByUid.has(u));
    if (missingUids.length) {
      await this.hydrateSenderNames(missingUids);
      const resolver = this.createResolver();
      for (const item of firstPass.items) {
        item.firstSenderName = resolver.senderName(item.firstSenderUid, item.firstSenderUin);
      }
    }
    return {
      items: firstPass.items,
      total: firstPass.total,
      hasMore: firstPass.hasMore,
      offset,
      limit,
    };
  }

  async getItemDetail(memeKey: string): Promise<MemeItemDetail | null> {
    await this.ensureNamesLoaded();
    const detail = this.getStore().getItemDetail(memeKey, this.createResolver());
    if (!detail) return null;
    const uids = [
      detail.item.firstSenderUid,
      ...detail.spreadChain.map((n) => n.senderUid),
      ...detail.topSenders.map((s) => s.senderUid),
    ];
    await this.hydrateSenderNames(uids);
    const resolver = this.createResolver();
    detail.item.firstSenderName = resolver.senderName(
      detail.item.firstSenderUid,
      detail.item.firstSenderUin,
    );
    for (const node of detail.spreadChain) {
      node.senderName = resolver.senderName(node.senderUid, node.senderUin);
    }
    for (const sender of detail.topSenders) {
      sender.senderName = resolver.senderName(sender.senderUid, sender.senderUin);
    }
    return detail;
  }

  async getLeaderboards(limit = 20): Promise<MemeLeaderboardsResult> {
    await this.ensureNamesLoaded();
    const boards = this.getStore().getLeaderboards(limit, this.createResolver());
    const uids = [
      ...boards.suppliers.map((s) => s.senderUid),
      ...boards.porters.map((p) => p.senderUid),
    ];
    await this.hydrateSenderNames(uids);
    const resolver = this.createResolver();
    for (const entry of [...boards.suppliers, ...boards.porters]) {
      entry.senderName = resolver.senderName(entry.senderUid, entry.senderUin);
    }
    return boards;
  }

  /**
   * 尝试在本地 QQ 缓存目录中定位该藏品的原图/缩略图文件（严格只读，供一键收藏与高清打包导出使用）。
   */
  async resolveLocalImagePath(item: MemeItemSummary): Promise<string | null> {
    if (item.kind === 'superface') return null;
    if (item.kind === 'mface') {
      if (this.options.resolveMarketFaceFile && item.packId > 0 && item.marketHash) {
        const resolved = await this.options
          .resolveMarketFaceFile(item.packId, item.marketHash)
          .catch(() => null);
        if (resolved && isExistingFile(resolved)) return resolved;
      }
      return null;
    }

    const platform = this.options.platform;
    const uin = this.session.context.uin;
    const md5 = item.md5.toLowerCase();
    const fileNames = [
      ...new Set(
        [item.lastFileName, item.fileName]
          .map((n) => basename(n.trim()))
          .filter((n) => Boolean(n) && n !== '.' && n !== '..'),
      ),
    ];

    // 1. WeQ 收藏原图缓存
    if (md5 && this.options.resolveFavoriteCacheFile) {
      const cached = await this.options.resolveFavoriteCacheFile(md5).catch(() => null);
      if (cached && isExistingFile(cached)) return cached;
    }

    // 2. QQ 本地 Emoji/personal_emoji、Emoji/emoji-recv 与 Pic/<YYYY-MM>/{Ori,Thumb}
    if (platform && uin) {
      const personalDir = platform.personalEmojiDir?.(uin);
      const recvDir = platform.emojiRecvDir?.(uin);
      const picDir = platform.picDir?.(uin);
      const priorityMonths = monthBucketsForTimes([
        item.lastTime,
        item.firstTime,
        Math.floor(item.lastSendTimeMs / 1000),
      ]);

      // 2a. personal_emoji/{Ori,Thumb}
      if (personalDir) {
        const found = await this.findInOriThumbDir(personalDir, fileNames, md5);
        if (found) return found;
      }

      // 2b. emoji-recv/<month>/{Ori,Thumb} (自定义表情优先)
      if (recvDir) {
        const found = await this.findInMonthTree(recvDir, priorityMonths, fileNames, md5);
        if (found) return found;
      }

      // 2c. nt_data/Pic/<month>/{Ori,Thumb}
      if (picDir) {
        const found = await this.findInMonthTree(picDir, priorityMonths, fileNames, md5);
        if (found) return found;
      }
    }

    // 3. 安卓 chatpic 备份（如有导入）
    const chatpicRoot = this.options.chatpicRoot?.();
    if (chatpicRoot && md5) {
      const found = resolveChatpicFile(chatpicRoot, md5);
      if (found && isExistingFile(found)) return found;
    }

    return null;
  }

  private async findInOriThumbDir(
    baseDir: string,
    fileNames: readonly string[],
    md5: string,
  ): Promise<string | null> {
    const stems = [
      ...new Set([
        ...fileNames.map((n) => n.replace(/\.[^.]+$/, '').toLowerCase()),
        ...(md5 ? [md5] : []),
      ]),
    ];
    for (const sub of ['Ori', 'Thumb']) {
      const dir = join(baseDir, sub);
      for (const name of fileNames) {
        const exact = join(dir, name);
        if (isExistingFile(exact)) return exact;
      }
      if (!stems.length) continue;
      for (const ext of ['.gif', '.png', '.jpg', '.jpeg', '.webp']) {
        for (const stem of stems) {
          const direct = join(dir, `${stem}${ext}`);
          if (isExistingFile(direct)) return direct;
          if (sub === 'Thumb') {
            for (const suffix of ['_0', '_720']) {
              const thumb = join(dir, `${stem}${suffix}${ext}`);
              if (isExistingFile(thumb)) return thumb;
            }
          }
        }
      }
    }
    return null;
  }

  private async listMonthDirs(rootDir: string): Promise<string[]> {
    const cached = this.monthDirCache.get(rootDir);
    if (cached) return cached;
    try {
      const entries = await readdir(rootDir, { withFileTypes: true });
      const months = entries
        .filter((e) => e.isDirectory() && /^\d{4}-\d{2}$/.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      this.monthDirCache.set(rootDir, months);
      return months;
    } catch {
      return [];
    }
  }

  private async findInMonthTree(
    rootDir: string,
    priorityMonths: readonly string[],
    fileNames: readonly string[],
    md5: string,
  ): Promise<string | null> {
    if (!existsSync(rootDir)) return null;
    for (const month of priorityMonths) {
      const found = await this.findInOriThumbDir(join(rootDir, month), fileNames, md5);
      if (found) return found;
    }
    const allMonths = await this.listMonthDirs(rootDir);
    const tried = new Set(priorityMonths);
    for (const month of allMonths) {
      if (tried.has(month)) continue;
      const found = await this.findInOriThumbDir(join(rootDir, month), fileNames, md5);
      if (found) return found;
    }
    return null;
  }

  async readLocalImageBytes(
    item: MemeItemSummary,
  ): Promise<{ bytes: Buffer; path: string } | null> {
    const path = await this.resolveLocalImagePath(item);
    if (!path) return null;
    const bytes = await readFile(path);
    return bytes.byteLength > 0 ? { bytes, path } : null;
  }

  /**
   * 高清原图打包导出（ZIP 或目录），带安全路径清洗、扩展名嗅探、去重命名及 `museum-manifest.json`。
   */
  async exportPack(options: {
    memeKeys?: readonly string[];
    topN?: number;
    filter?: MemeMuseumListRequest['filter'];
    sort?: MemeMuseumListRequest['sort'];
    search?: string;
    format: 'zip' | 'directory';
    destPath: string;
    signal?: AbortSignal;
  }): Promise<MemeExportPackResult> {
    await this.ensureNamesLoaded();
    const store = this.getStore();
    const resolver = this.createResolver();
    const items = options.memeKeys?.length
      ? store.getItemsByKeys(options.memeKeys, resolver)
      : (
          await this.listItems({
            filter: options.filter ?? 'all',
            sort: options.sort ?? 'hot',
            search: options.search,
            limit: Math.max(1, Math.min(200, options.topN ?? 50)),
            offset: 0,
          })
        ).items;

    const usedNames = new Set<string>(['museum-manifest.json']);
    const resolvedEntries: Array<{
      item: MemeItemSummary;
      entryName: string;
      sourcePath: string;
    }> = [];
    const failures: MemeExportItemFailure[] = [];
    let missingCount = 0;
    let skippedUnsupportedCount = 0;

    for (let index = 0; index < items.length; index++) {
      options.signal?.throwIfAborted();
      const item = items[index]!;
      if (item.kind === 'superface') {
        skippedUnsupportedCount += 1;
        failures.push({
          memeKey: item.memeKey,
          label: item.label || item.archiveCode,
          reason: '超级表情为内置动画贴纸，不含可导出的独立原图文件',
        });
        continue;
      }
      const sourcePath = await this.resolveLocalImagePath(item);
      if (!sourcePath) {
        missingCount += 1;
        failures.push({
          memeKey: item.memeKey,
          label: item.label || item.archiveCode,
          reason: '本地缓存未找到原图或缩略图文件',
        });
        continue;
      }
      const ext = await detectImageExt(sourcePath, item.lastFileName || item.fileName);
      const rankPrefix = String(index + 1).padStart(3, '0');
      const stemBase = sanitizeSegment(
        (item.label || item.archiveCode).replace(/\.{2,}/g, '_'),
        item.archiveCode,
        { maxLen: 42 },
      );
      const shortHash = (item.md5 || item.marketHash || item.archiveCode).slice(0, 8);
      const rawName = `${rankPrefix}_${stemBase}_${item.msgCount}次_${shortHash}${ext}`;
      const entryName = uniqueName(rawName, usedNames);
      resolvedEntries.push({ item, entryName, sourcePath });
    }

    const manifest = {
      exportedAt: new Date().toISOString(),
      accountUin: this.session.context.uin,
      totalRequested: items.length,
      exportedCount: resolvedEntries.length,
      missingCount,
      skippedUnsupportedCount,
      items: resolvedEntries.map(({ item, entryName }) => ({
        file: entryName,
        archiveCode: item.archiveCode,
        kind: item.kind,
        subtype: item.subtype,
        label: item.label,
        md5: item.md5,
        msgCount: item.msgCount,
        uniqueSenders: item.uniqueSenders,
        spreadConvCount: item.spreadConvCount,
        firstTime: item.firstTime,
        firstConvName: item.firstConvName,
        firstSenderName: item.firstSenderName,
      })),
      failures,
    };

    if (options.format === 'directory') {
      await mkdir(options.destPath, { recursive: true });
      for (const entry of resolvedEntries) {
        options.signal?.throwIfAborted();
        await copyFile(entry.sourcePath, join(options.destPath, entry.entryName));
      }
      await writeFile(
        join(options.destPath, 'museum-manifest.json'),
        JSON.stringify(manifest, null, 2),
        'utf8',
      );
      return {
        saved: true,
        path: options.destPath,
        fileName: basename(options.destPath),
        exportedCount: resolvedEntries.length,
        missingCount,
        skippedUnsupportedCount,
        failures,
      };
    }

    // ZIP 格式：先写入临时 ZIP 再原子替换目标路径（避免目标已存在时 link 报 EEXIST）
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const tempManifestPath = `${options.destPath}.manifest.${stamp}.json`;
    const tempZipPath = `${options.destPath}.tmp.${stamp}.zip`;
    await mkdir(join(options.destPath, '..'), { recursive: true });
    await writeFile(tempManifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    try {
      await writeZipFile(
        tempZipPath,
        [
          ...resolvedEntries.map((entry) => ({ name: entry.entryName, path: entry.sourcePath })),
          { name: 'museum-manifest.json', path: tempManifestPath },
        ],
        { signal: options.signal },
      );
      await rename(tempZipPath, options.destPath);
    } finally {
      await unlink(tempManifestPath).catch(() => {});
      await unlink(tempZipPath).catch(() => {});
    }

    return {
      saved: true,
      path: options.destPath,
      fileName: basename(options.destPath),
      exportedCount: resolvedEntries.length,
      missingCount,
      skippedUnsupportedCount,
      failures,
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.activeScan) {
      this.activeScan.controller.abort();
      this.activeScan = null;
    }
    this.listeners.clear();
    this.worker.dispose();
    if (this.store) {
      this.store.close();
      this.store = null;
    }
  }
}
