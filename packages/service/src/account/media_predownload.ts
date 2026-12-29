import {
  allowChatImagePredownload,
  type ChatImagePredownloadMode,
  type DataSaverBehavior,
} from '../common/data_saver';
import { networkScope, transferBehavior } from '../common/network_scope';
import { transferRestricted, watchTransferPolicy } from '../common/transfer_policy';
import {
  GROUP_IMAGE_RKEY_TYPE,
  PRIVATE_IMAGE_RKEY_TYPE,
  type MediaDownloadService,
} from './media_download';

export interface ChatImagePredownloadItem {
  /** 同批次与跨批次去重键（例如小图地址、凭据或表情指纹）。 */
  key: string;
  /** 消息发送时间（毫秒），用于先查本地 `nt_data` 缓存目录。 */
  sendTimeMs: number;
  /** 图片文件名。 */
  fileName: string;
  /** CDN 下载凭据。 */
  fileToken: string;
  /** 原始路径 / offpic 路径。 */
  originalUrl?: string;
  /** 消息自带的官方小图地址（198 / 720）。 */
  thumbnailUrl?: string;
  /** 图片 MD5，用于本地缓存、外部 chatpic 兜底与表情去重。 */
  md5?: string;
  /** 会话场景，决定优先尝试群 rkey 还是私聊 rkey。 */
  scene?: 'group' | 'c2c';
  /** 是否为收到的动画表情（`subType === 1`）。 */
  isEmoji?: boolean;
  /** 队列优先级，数值越小越先下载（沿滚动方向越近优先级越高）。 */
  priority?: number;
}

export interface ChatImagePredownloadPolicyContext {
  clientRestricted?: boolean;
  clientId?: string;
}

export interface ChatImagePredownloadScheduleInput {
  ownerId: string;
  scope: string;
  generation: number;
  items: readonly ChatImagePredownloadItem[];
  policy?: ChatImagePredownloadPolicyContext;
}

export interface ChatImagePredownloadFileSearch {
  findFile(
    sendTimeMs: number,
    fileName: string,
    kind: 'pic' | 'emoji',
    md5?: string,
  ): Promise<{ source: string | null; thumb: string | null }>;
}

export interface ChatImagePredownloadSchedulerOptions {
  mediaDownload: MediaDownloadService;
  fileSearch?: ChatImagePredownloadFileSearch;
  resolveExternalChatpic?: (md5: string) => string | null;
  /** 返回当前宿主/客户端是否处于省流量模式（桌面主进程接入 `hostDataSaver`）。 */
  isDataSaverRestricted?: (
    context: ChatImagePredownloadPolicyContext,
  ) => boolean | Promise<boolean>;
  getBehavior?: () => DataSaverBehavior;
  watchPolicy?: (listener: () => void) => () => void;
  /** 后台预下载最大并发槽位数，默认 2（上限 4）。 */
  maxConcurrent?: number;
  /** 单个失败条目的退避冷却时间，避免反复滚动抖动反复重试失效图片。 */
  failedCooldownMs?: number;
  /** 单个 owner 单次最多保留的候选条目数。 */
  maxQueuePerOwner?: number;
  now?: () => number;
}

export interface ChatImagePredownloadStats {
  active: number;
  queued: number;
  owners: number;
}

interface RankedPredownloadEntry {
  item: ChatImagePredownloadItem;
  priority: number;
  order: number;
  policy: ChatImagePredownloadPolicyContext;
}

interface OwnerQueueState {
  scope: string;
  generation: number;
  updatedAt: number;
  policy: ChatImagePredownloadPolicyContext;
  desired: Map<string, RankedPredownloadEntry>;
}

interface ActivePredownloadJob {
  key: string;
  item: ChatImagePredownloadItem;
  policy: ChatImagePredownloadPolicyContext;
  controller: AbortController;
  phase: 'local' | 'thumbnail' | 'original';
  done: Promise<void>;
}

const DEFAULT_MAX_CONCURRENT = 2;
const MAX_ALLOWED_CONCURRENT = 4;
const DEFAULT_FAILED_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_QUEUE_PER_OWNER = 64;
const MAX_OWNERS = 64;
const MAX_FAILED_CACHE = 512;

function extractStickerMd5(md5?: string, fileName?: string): string | undefined {
  const hash =
    md5 && /^[a-f0-9]{32}$/i.test(md5)
      ? md5
      : /^([a-f0-9]{32})(?:\.[a-z0-9]+)?$/i.exec(fileName ?? '')?.[1];
  return hash?.toLowerCase();
}

function hasDistinctSmallThumbnail(item: ChatImagePredownloadItem): boolean {
  return Boolean(
    !item.isEmoji && item.thumbnailUrl && item.thumbnailUrl !== (item.originalUrl ?? ''),
  );
}

/**
 * 聊天图片后台低优先级预下载调度器。
 *
 * 设计要点：
 * 1. 独立低并发槽位（默认 2），绝不阻塞前台媒体请求；前台有活跃下载时暂停派发新预下载。
 * 2. 与 `MediaDownloadService` 共享在途下载，前台命中正在预下载的文件直接复用同一传输；
 *    预下载取消只移除自身消费者，不影响前台消费者，也不会删除已落盘文件。
 * 3. 严格执行 `allowOnline`、`hostDataSaver`、`dataSaverPrefetch` 与 `dataSaverImageLoading` /
 *    `dataSaverEmoji` 隔离；策略切换为受限时立即中止在途受限任务。
 * 4. 按 `ownerId` + `scope` + 单调递增 `generation` 追踪会话与大跳转，切换会话或跳转时
 *    丢弃旧队列并中止不再需要的 `.part` 下载。
 */
export class ChatImagePredownloadScheduler {
  private readonly mediaDownload: MediaDownloadService;
  private readonly fileSearch?: ChatImagePredownloadFileSearch;
  private readonly resolveExternalChatpic?: (md5: string) => string | null;
  private readonly isDataSaverRestricted: (
    context: ChatImagePredownloadPolicyContext,
  ) => boolean | Promise<boolean>;
  private readonly getBehavior: () => DataSaverBehavior;
  private readonly maxConcurrent: number;
  private readonly failedCooldownMs: number;
  private readonly maxQueuePerOwner: number;
  private readonly now: () => number;

  private readonly owners = new Map<string, OwnerQueueState>();
  private readonly active = new Map<string, ActivePredownloadJob>();
  private readonly failedAt = new Map<string, number>();
  private readonly unsubscribers: Array<() => void> = [];
  private disposed = false;
  private policyRevision = 0;

  constructor(options: ChatImagePredownloadSchedulerOptions) {
    this.mediaDownload = options.mediaDownload;
    this.fileSearch = options.fileSearch;
    this.resolveExternalChatpic = options.resolveExternalChatpic;
    this.isDataSaverRestricted =
      options.isDataSaverRestricted ??
      ((context) => Boolean(context.clientRestricted) || transferRestricted(context.clientId));
    this.getBehavior = options.getBehavior ?? transferBehavior;
    this.maxConcurrent = Math.max(
      1,
      Math.min(MAX_ALLOWED_CONCURRENT, Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)),
    );
    this.failedCooldownMs = Math.max(0, options.failedCooldownMs ?? DEFAULT_FAILED_COOLDOWN_MS);
    this.maxQueuePerOwner = Math.max(1, options.maxQueuePerOwner ?? DEFAULT_MAX_QUEUE_PER_OWNER);
    this.now = options.now ?? Date.now;

    const watchPolicy = options.watchPolicy ?? watchTransferPolicy;
    this.unsubscribers.push(
      watchPolicy(() => {
        void this.enforcePolicy();
      }),
    );
    this.unsubscribers.push(
      this.mediaDownload.subscribeForeground(() => {
        if (this.mediaDownload.activeForegroundCount === 0) this.pump();
      }),
    );
  }

  stats(): ChatImagePredownloadStats {
    const queuedKeys = new Set<string>();
    for (const owner of this.owners.values()) {
      for (const key of owner.desired.keys()) {
        if (!this.active.has(key)) queuedKeys.add(key);
      }
    }
    return {
      active: this.active.size,
      queued: queuedKeys.size,
      owners: this.owners.size,
    };
  }

  /** 提交某会话/面板当前窗口的预下载候选，按优先级替换旧批次并取消不再需要的在途下载。 */
  schedule(input: ChatImagePredownloadScheduleInput): { accepted: boolean; queued: number } {
    if (this.disposed) return { accepted: false, queued: 0 };
    const existing = this.owners.get(input.ownerId);
    if (existing && input.generation < existing.generation) {
      return { accepted: false, queued: 0 };
    }
    const policy: ChatImagePredownloadPolicyContext = {
      clientRestricted: input.policy?.clientRestricted,
      clientId: input.policy?.clientId,
    };
    const desired = new Map<string, RankedPredownloadEntry>();
    let order = 0;
    for (const raw of input.items) {
      if (desired.size >= this.maxQueuePerOwner) break;
      if (!raw.key || (!raw.fileToken && !raw.thumbnailUrl && !raw.originalUrl)) continue;
      const priority =
        typeof raw.priority === 'number' && Number.isFinite(raw.priority) && raw.priority >= 0
          ? raw.priority
          : order;
      const previous = desired.get(raw.key);
      if (!previous || priority < previous.priority) {
        desired.set(raw.key, { item: raw, priority, order: order++, policy });
      }
    }
    const owner: OwnerQueueState = {
      scope: input.scope,
      generation: input.generation,
      updatedAt: this.now(),
      policy,
      desired,
    };
    this.owners.delete(input.ownerId);
    this.owners.set(input.ownerId, owner);
    this.pruneOwners();
    this.reconcileActiveJobs();
    this.pump();
    return { accepted: true, queued: desired.size };
  }

  /** 取消单个面板/会话的预下载任务（切换会话、大跳转或面板隐藏时调用）。 */
  cancel(ownerId: string, generation?: number): void {
    const existing = this.owners.get(ownerId);
    if (existing && generation !== undefined && generation < existing.generation) return;
    if (generation !== undefined) {
      this.owners.delete(ownerId);
      this.owners.set(ownerId, {
        scope: '',
        generation,
        updatedAt: this.now(),
        policy: existing?.policy ?? {},
        desired: new Map(),
      });
      this.pruneOwners();
    } else {
      this.owners.delete(ownerId);
    }
    this.reconcileActiveJobs();
    this.pump();
  }

  /** 清空全部队列并中止全部后台预下载（账号关闭/切换时调用）。 */
  cancelAll(): void {
    for (const owner of this.owners.values()) owner.desired.clear();
    this.owners.clear();
    for (const job of this.active.values()) job.controller.abort();
  }

  /** 等待当前已启动的后台预下载任务收尾（主要供测试与关闭收口使用）。 */
  async drain(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled([...this.active.values()].map((job) => job.done));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch {
        /* 忽略注销异常。 */
      }
    }
    this.cancelAll();
  }

  private pruneOwners(): void {
    while (this.owners.size > MAX_OWNERS) {
      const oldest = this.owners.keys().next().value;
      if (oldest === undefined) break;
      this.owners.delete(oldest);
    }
  }

  private reconcileActiveJobs(): void {
    for (const [key, job] of this.active) {
      let retainedPolicy: ChatImagePredownloadPolicyContext | undefined;
      for (const owner of this.owners.values()) {
        const entry = owner.desired.get(key);
        if (entry) {
          retainedPolicy = entry.policy;
          break;
        }
      }
      if (!retainedPolicy) {
        job.controller.abort();
      } else {
        job.policy = retainedPolicy;
      }
    }
  }

  private async enforcePolicy(): Promise<void> {
    if (this.disposed) return;
    const rev = ++this.policyRevision;
    if (!this.mediaDownload.isOnlineAllowed()) {
      for (const job of this.active.values()) job.controller.abort();
      return;
    }
    const behavior = this.getBehavior();
    for (const job of [...this.active.values()]) {
      if (job.controller.signal.aborted) continue;
      const mode = await this.resolvePolicyMode(job.item, job.policy, behavior);
      if (this.disposed || rev !== this.policyRevision) return;
      if (mode === 'none' || (mode === 'thumbnail-only' && job.phase === 'original')) {
        job.controller.abort();
      }
    }
    if (!this.disposed && rev === this.policyRevision) this.pump();
  }

  private async resolvePolicyMode(
    item: ChatImagePredownloadItem,
    policy: ChatImagePredownloadPolicyContext,
    behavior = this.getBehavior(),
  ): Promise<ChatImagePredownloadMode> {
    if (this.disposed || !this.mediaDownload.isOnlineAllowed()) return 'none';
    let restricted: boolean;
    try {
      restricted = await this.isDataSaverRestricted(policy);
    } catch {
      restricted = true;
    }
    if (this.disposed || !this.mediaDownload.isOnlineAllowed()) return 'none';
    return allowChatImagePredownload(
      restricted,
      item.isEmoji ? 'emoji' : 'pic',
      hasDistinctSmallThumbnail(item),
      behavior,
    );
  }

  private isInFailureCooldown(key: string): boolean {
    if (this.failedCooldownMs <= 0) return false;
    const at = this.failedAt.get(key);
    if (at === undefined) return false;
    if (this.now() - at < this.failedCooldownMs) return true;
    this.failedAt.delete(key);
    return false;
  }

  private recordFailure(key: string): void {
    if (this.failedCooldownMs <= 0) return;
    this.failedAt.delete(key);
    this.failedAt.set(key, this.now());
    while (this.failedAt.size > MAX_FAILED_CACHE) {
      const oldest = this.failedAt.keys().next().value;
      if (oldest === undefined) break;
      this.failedAt.delete(oldest);
    }
  }

  private removeKeyFromDesired(key: string): void {
    for (const owner of this.owners.values()) {
      owner.desired.delete(key);
    }
  }

  private pickNextCandidate(): RankedPredownloadEntry | null {
    let best: { entry: RankedPredownloadEntry; ownerUpdatedAt: number } | null = null;
    for (const owner of this.owners.values()) {
      for (const entry of owner.desired.values()) {
        if (this.active.has(entry.item.key)) continue;
        if (this.isInFailureCooldown(entry.item.key)) continue;
        if (
          !best ||
          entry.priority < best.entry.priority ||
          (entry.priority === best.entry.priority &&
            (owner.updatedAt > best.ownerUpdatedAt ||
              (owner.updatedAt === best.ownerUpdatedAt && entry.order < best.entry.order)))
        ) {
          best = { entry, ownerUpdatedAt: owner.updatedAt };
        }
      }
    }
    return best?.entry ?? null;
  }

  private pump(): void {
    if (this.disposed) return;
    if (!this.mediaDownload.isOnlineAllowed()) {
      for (const job of this.active.values()) job.controller.abort();
      return;
    }
    if (this.mediaDownload.activeForegroundCount > 0) return;

    while (this.active.size < this.maxConcurrent) {
      if (this.disposed || !this.mediaDownload.isOnlineAllowed()) break;
      if (this.mediaDownload.activeForegroundCount > 0) break;
      const next = this.pickNextCandidate();
      if (!next) break;
      const controller = new AbortController();
      const job: ActivePredownloadJob = {
        key: next.item.key,
        item: next.item,
        policy: next.policy,
        controller,
        phase: 'local',
        done: Promise.resolve(),
      };
      this.active.set(job.key, job);
      job.done = this.runJob(job).finally(() => {
        if (this.active.get(job.key) === job) this.active.delete(job.key);
        if (!this.disposed) this.pump();
      });
    }
  }

  private async runJob(job: ActivePredownloadJob): Promise<void> {
    const { item, controller } = job;
    const { signal } = controller;
    try {
      if (signal.aborted || this.disposed || !this.mediaDownload.isOnlineAllowed()) return;

      const stickerMd5 = item.isEmoji ? extractStickerMd5(item.md5, item.fileName) : undefined;
      const hasSmall = hasDistinctSmallThumbnail(item);

      // 1. 先执行省流量与离线策略门禁（不继承调用方 tRPC mutation 的 interactive 范围），
      //    被策略禁止时直接短路，既零网络也零磁盘 fileSearch I/O。
      const restricted = await this.checkRestricted(job.policy);
      if (signal.aborted || this.disposed || !this.mediaDownload.isOnlineAllowed()) return;
      const behavior = this.getBehavior();
      const mode = allowChatImagePredownload(
        restricted,
        item.isEmoji ? 'emoji' : 'pic',
        hasSmall,
        behavior,
      );
      if (mode === 'none') {
        this.removeKeyFromDesired(item.key);
        return;
      }

      // 2. 策略放行后再检查本地与已落盘缓存，命中则零流量结束。
      if (this.hasSyncLocalCache(item, stickerMd5, hasSmall)) {
        this.failedAt.delete(item.key);
        this.removeKeyFromDesired(item.key);
        return;
      }
      if (this.fileSearch) {
        const local = await this.fileSearch
          .findFile(
            item.sendTimeMs,
            item.fileName,
            item.isEmoji ? 'emoji' : 'pic',
            stickerMd5 ?? item.md5,
          )
          .catch(() => ({ source: null, thumb: null }));
        if (signal.aborted || this.disposed) return;
        if (local.thumb || local.source) {
          this.failedAt.delete(item.key);
          this.removeKeyFromDesired(item.key);
          return;
        }
      }

      if (signal.aborted || this.disposed || !this.mediaDownload.isOnlineAllowed()) return;

      // 3. 在显式 prefetch networkScope 内委托 MediaDownloadService 共享在途传输。
      const rkeyTypes =
        item.scene === 'group'
          ? [GROUP_IMAGE_RKEY_TYPE, PRIVATE_IMAGE_RKEY_TYPE]
          : item.scene === 'c2c'
            ? [PRIVATE_IMAGE_RKEY_TYPE, GROUP_IMAGE_RKEY_TYPE]
            : undefined;

      const downloaded = await networkScope.run(
        {
          restricted,
          intent: 'prefetch',
          clientId: job.policy.clientId,
          resource: item.isEmoji ? 'emoji' : 'image',
        },
        async (): Promise<string | null> => {
          if (item.isEmoji) {
            if (!item.fileToken) return null;
            job.phase = 'original';
            const path = await this.mediaDownload.download(item.fileToken, {
              originalUrl: item.originalUrl,
              rkeyTypes,
              signal,
              priority: 'prefetch',
            });
            if (path && stickerMd5 && !signal.aborted) {
              await this.mediaDownload.rememberChatSticker(stickerMd5, path, signal);
            }
            return path;
          }

          if (hasSmall && item.thumbnailUrl) {
            job.phase = 'thumbnail';
            const thumb = await this.mediaDownload.thumbnail(item.thumbnailUrl, false, signal, {
              priority: 'prefetch',
            });
            if (thumb || signal.aborted || mode === 'thumbnail-only') return thumb;
          }

          if (!item.fileToken || signal.aborted || !this.mediaDownload.isOnlineAllowed()) {
            return null;
          }
          // 若在缩略图尝试期间切换成了省流量，禁止回退到原图下载。
          const currentMode = await this.resolvePolicyMode(item, job.policy);
          if (currentMode !== 'full' || signal.aborted) return null;

          job.phase = 'original';
          return this.mediaDownload.download(item.fileToken, {
            originalUrl: item.originalUrl,
            rkeyTypes,
            signal,
            priority: 'prefetch',
          });
        },
      );

      if (signal.aborted || this.disposed) return;
      this.removeKeyFromDesired(item.key);
      if (downloaded) {
        this.failedAt.delete(item.key);
      } else {
        this.recordFailure(item.key);
      }
    } catch {
      // 单张图片预下载异常完全隔离，不影响队列继续推进。
      if (!signal.aborted && !this.disposed) {
        this.removeKeyFromDesired(item.key);
        this.recordFailure(item.key);
      }
    }
  }

  private async checkRestricted(policy: ChatImagePredownloadPolicyContext): Promise<boolean> {
    try {
      return await this.isDataSaverRestricted(policy);
    } catch {
      return true;
    }
  }

  private hasSyncLocalCache(
    item: ChatImagePredownloadItem,
    stickerMd5: string | undefined,
    hasSmall: boolean,
  ): boolean {
    if (stickerMd5 && this.mediaDownload.cachedChatSticker(stickerMd5)) return true;
    if (hasSmall && item.thumbnailUrl && this.mediaDownload.cachedThumbnail(item.thumbnailUrl)) {
      return true;
    }
    if (item.fileToken && this.mediaDownload.cachedFile(item.fileToken)) return true;
    if (this.mediaDownload.sentMedia?.find('pic', item.fileToken, item.md5 ?? '')) return true;
    if (item.md5 && this.resolveExternalChatpic?.(item.md5)) return true;
    return false;
  }
}
