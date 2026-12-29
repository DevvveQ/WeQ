/**
 * 年度报告「QQ 空间回忆」页的在线读能力 —— 把 main 进程手里的 WebQueryService
 * （qzone web cgi）和账号在线状态包成 @weq/service 的 {@link ReportQzoneCapability}。
 *
 * 与好友空间导出共用同一条 `emotion_cgi_msglist_v6` 分页通路，但在年度报告侧收紧
 * 风控边界：
 * - 按账号做跨年份、可落盘的时间线快照与单帖点赞缓存，切换年份、导出或重启后直接复用；
 * - 翻页上限收紧到 {@link REPORT_QZONE_MAX_PAGES}，触顶时保留已拉到的说说并落盘，
 *   不再抛错清缓存触发百页重刷；
 * - 透传 `AbortSignal` 并以引用计数隔离共享在途任务，单个页面取消不会误杀并发请求；
 * - 串行协调同账号分页与单帖赞数节流，避免并发连刷空间接口。
 */

import { readFile } from 'node:fs/promises';
import {
  fetchQzoneEmotionRange,
  QzonePaginationError,
  type ReportQzoneCapability,
  type ReportQzonePost,
  type WebQueryService,
} from '@weq/service';
import { writeFileAtomic } from '@weq/service/atomic-write';

/** 本模块只依赖 webQuery 的两个读方法，接口收窄方便测试与静态账号路径注入。 */
type QzoneReportWebQuery = Pick<WebQueryService, 'getQzoneMsgList' | 'getQzoneLikes'>;

export const REPORT_QZONE_MAX_PAGES = 25;
const POSTS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CLOSED_YEAR_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LIKES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_LIKE_DELAY_MS = 350;
const CACHE_VERSION = 1;

interface QzonePostsSnapshot {
  fetchedAt: number;
  /** 本次快照可保证覆盖的最早时间起点（unix 秒；0 表示已覆盖到时间线尽头）。 */
  coveredFromSec: number;
  complete: boolean;
  pageLimitReached: boolean;
  posts: ReportQzonePost[];
}

interface QzoneReportCacheFile {
  version: typeof CACHE_VERSION;
  uin: string;
  postsSnapshot: QzonePostsSnapshot | null;
  /** 当新拉取仅覆盖较窄窗口（如当年 6h 过期重拉）时，保留更深的历史快照供往年 7 天复用。 */
  archiveSnapshot: QzonePostsSnapshot | null;
  likes: Record<string, { count: number; fetchedAt: number }>;
}

export interface ReportQzoneCapabilityOptions {
  cacheFilePath?: string;
  maxPages?: number;
  likeDelayMs?: number;
  now?: () => number;
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === 'string' && reason ? reason : '空间读取已取消。');
  error.name = 'AbortError';
  return error;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function filterPostsByRange(
  posts: readonly ReportQzonePost[],
  startSec: number,
  endSec: number,
): ReportQzonePost[] {
  return posts.filter(
    (post) => (startSec <= 0 || post.time >= startSec) && (endSec <= 0 || post.time < endSec),
  );
}

function isSnapshotUsable(
  snapshot: QzonePostsSnapshot | null,
  startSec: number,
  endSec: number,
  nowMs: number,
): snapshot is QzonePostsSnapshot {
  if (!snapshot) return false;
  const nowSec = Math.floor(nowMs / 1000);
  const fetchedSec = Math.floor(snapshot.fetchedAt / 1000);
  // 只有「窗口已结束且快照是在窗口结束之后拉取的」历史封存年份，才允许复用 7 天。
  const isSealedPastWindow = endSec > 0 && endSec <= nowSec && fetchedSec >= endSec;
  const ttl = isSealedPastWindow ? CLOSED_YEAR_CACHE_TTL_MS : POSTS_CACHE_TTL_MS;
  if (nowMs - snapshot.fetchedAt >= ttl) return false;
  if (snapshot.complete || snapshot.pageLimitReached) return true;
  return startSec > 0 && snapshot.coveredFromSec <= startSec;
}

function isSnapshotDeeper(older: QzonePostsSnapshot, newer: QzonePostsSnapshot): boolean {
  if (newer.complete) return false;
  if (older.complete || older.pageLimitReached) return true;
  if (newer.pageLimitReached) return false;
  return older.coveredFromSec < newer.coveredFromSec;
}

function parseSnapshot(value: unknown): QzonePostsSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const snap = value as Partial<QzonePostsSnapshot>;
  if (
    typeof snap.fetchedAt === 'number' &&
    Number.isFinite(snap.fetchedAt) &&
    typeof snap.coveredFromSec === 'number' &&
    Number.isFinite(snap.coveredFromSec) &&
    typeof snap.complete === 'boolean' &&
    typeof snap.pageLimitReached === 'boolean' &&
    Array.isArray(snap.posts)
  ) {
    return snap as QzonePostsSnapshot;
  }
  return null;
}

function parseCacheFile(raw: string, expectedUin: string): QzoneReportCacheFile | null {
  try {
    const parsed = JSON.parse(raw) as Partial<QzoneReportCacheFile>;
    if (parsed.version !== CACHE_VERSION || parsed.uin !== expectedUin) return null;
    const likes: QzoneReportCacheFile['likes'] = {};
    if (parsed.likes && typeof parsed.likes === 'object') {
      for (const [tid, entry] of Object.entries(parsed.likes)) {
        if (
          entry &&
          typeof entry.count === 'number' &&
          Number.isFinite(entry.count) &&
          typeof entry.fetchedAt === 'number' &&
          Number.isFinite(entry.fetchedAt)
        ) {
          likes[tid] = { count: entry.count, fetchedAt: entry.fetchedAt };
        }
      }
    }
    return {
      version: CACHE_VERSION,
      uin: expectedUin,
      postsSnapshot: parseSnapshot(parsed.postsSnapshot),
      archiveSnapshot: parseSnapshot(parsed.archiveSnapshot),
      likes,
    };
  } catch {
    return null;
  }
}

export function createReportQzoneCapability(
  webQuery: QzoneReportWebQuery,
  ownUin: string | number,
  isOnline: () => boolean,
  options: ReportQzoneCapabilityOptions = {},
): ReportQzoneCapability {
  const uin = String(ownUin);
  const maxPages = options.maxPages ?? REPORT_QZONE_MAX_PAGES;
  const likeDelayMs = options.likeDelayMs ?? DEFAULT_LIKE_DELAY_MS;
  const now = options.now ?? Date.now;

  let cacheLoaded = false;
  let cache: QzoneReportCacheFile = {
    version: CACHE_VERSION,
    uin,
    postsSnapshot: null,
    archiveSnapshot: null,
    likes: {},
  };
  let loadPromise: Promise<void> | null = null;
  let persistChain: Promise<void> = Promise.resolve();

  const ensureLoaded = async (): Promise<void> => {
    if (cacheLoaded) return;
    if (!options.cacheFilePath) {
      cacheLoaded = true;
      return;
    }
    if (!loadPromise) {
      loadPromise = readFile(options.cacheFilePath, 'utf8')
        .then((raw) => {
          const parsed = parseCacheFile(raw, uin);
          if (parsed) cache = parsed;
        })
        .catch(() => undefined)
        .finally(() => {
          cacheLoaded = true;
          loadPromise = null;
        });
    }
    await loadPromise;
  };

  const persist = (): Promise<void> => {
    const filePath = options.cacheFilePath;
    if (!filePath) return Promise.resolve();
    const payload = JSON.stringify(cache);
    persistChain = persistChain
      .then(() => writeFileAtomic(filePath, payload))
      .catch(() => undefined);
    return persistChain;
  };

  type InFlightPosts = {
    startSec: number;
    controller: AbortController;
    waiters: number;
    settled: boolean;
    promise: Promise<QzonePostsSnapshot>;
  };
  type InFlightLike = {
    controller: AbortController;
    waiters: number;
    settled: boolean;
    promise: Promise<number | null>;
  };
  let inflightPosts: InFlightPosts | null = null;
  const inflightLikes = new Map<string, InFlightLike>();
  let nextLikeAllowedAt = 0;

  const findUsableSnapshot = (startSec: number, endSec: number): QzonePostsSnapshot | null => {
    const nowMs = now();
    if (isSnapshotUsable(cache.postsSnapshot, startSec, endSec, nowMs)) return cache.postsSnapshot;
    if (isSnapshotUsable(cache.archiveSnapshot, startSec, endSec, nowMs))
      return cache.archiveSnapshot;
    return null;
  };

  const crawlPosts = async (
    startSec: number,
    crawlSignal: AbortSignal,
  ): Promise<QzonePostsSnapshot> => {
    const fetchedAt = now();
    let emotions: Array<{
      tid: string;
      time: number;
      content: string;
      images: string[];
      videos: Array<{ coverUrl: string }>;
      commentNum: number | null;
      isPrivate: boolean;
    }>;
    let pageLimitReached = false;
    const progress = { reachedEnd: false };
    try {
      emotions = await fetchQzoneEmotionRange(
        {
          fetchMsgList: (targetUin, pos, num, reqSignal, captureRaw) =>
            webQuery.getQzoneMsgList(targetUin, pos, num, captureRaw, reqSignal),
        },
        uin,
        { start: startSec || null, end: null },
        () => {},
        crawlSignal,
        {
          maxPages,
          onPage: async (page) => {
            if (page.termination === 'empty-page' || page.termination === 'stable-tail') {
              progress.reachedEnd = true;
            }
          },
        },
      );
    } catch (error) {
      if (
        error instanceof QzonePaginationError &&
        (error.reason === 'page-limit' ||
          (error.reason === 'repeated-page' && error.partialRows.length > 0))
      ) {
        emotions = [...error.partialRows].sort((a, b) => b.time - a.time);
        pageLimitReached = true;
      } else {
        throw error;
      }
    }
    const posts = emotions.map(toReportPost);
    // 只有真正走到时间线尽头（empty-page / stable-tail）或全量跑完时才标记 complete；
    // time-range 提前停页时只能保证覆盖到 startSec，绝不能取全局最小时间戳（置顶旧帖会污染覆盖范围）。
    const reachedTimelineEnd = !pageLimitReached && (startSec <= 0 || progress.reachedEnd);
    const coveredFromSec = reachedTimelineEnd ? 0 : startSec;
    const snapshot: QzonePostsSnapshot = {
      fetchedAt,
      coveredFromSec,
      complete: reachedTimelineEnd,
      pageLimitReached,
      posts,
    };

    const previous = cache.postsSnapshot;
    if (previous && isSnapshotDeeper(previous, snapshot)) {
      const candidate =
        cache.archiveSnapshot && isSnapshotDeeper(cache.archiveSnapshot, previous)
          ? cache.archiveSnapshot
          : previous;
      cache.archiveSnapshot = candidate;
    } else if (cache.archiveSnapshot && !isSnapshotDeeper(cache.archiveSnapshot, snapshot)) {
      cache.archiveSnapshot = null;
    }
    cache.postsSnapshot = snapshot;
    await persist();
    return snapshot;
  };

  const joinInFlightPosts = async (
    entry: InFlightPosts,
    signal?: AbortSignal,
  ): Promise<QzonePostsSnapshot> => {
    entry.waiters += 1;
    let detached = false;
    const detach = (fromAbort: boolean) => {
      if (detached) return;
      detached = true;
      entry.waiters -= 1;
      if (fromAbort && !entry.settled && entry.waiters <= 0) {
        // 先摘除在途指针再中止底层任务，避免并发新请求撞进已取消条目。
        if (inflightPosts === entry) inflightPosts = null;
        entry.controller.abort(signal?.reason);
      }
    };
    const onAbort = () => detach(true);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await raceSignal(entry.promise, signal);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      detach(false);
    }
  };

  const joinInFlightLike = async (
    tid: string,
    entry: InFlightLike,
    signal?: AbortSignal,
  ): Promise<number | null> => {
    entry.waiters += 1;
    let detached = false;
    const detach = (fromAbort: boolean) => {
      if (detached) return;
      detached = true;
      entry.waiters -= 1;
      if (fromAbort && !entry.settled && entry.waiters <= 0) {
        if (inflightLikes.get(tid) === entry) inflightLikes.delete(tid);
        entry.controller.abort(signal?.reason);
      }
    };
    const onAbort = () => detach(true);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await raceSignal(entry.promise, signal);
    } catch {
      return null;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      detach(false);
    }
  };

  return {
    canQuery: () => isOnline(),
    async fetchPosts(startSec, endSec, signal) {
      if (signal?.aborted) throw createAbortError(signal);
      await ensureLoaded();
      if (signal?.aborted) throw createAbortError(signal);

      for (;;) {
        const hit = findUsableSnapshot(startSec, endSec);
        if (hit) return filterPostsByRange(hit.posts, startSec, endSec);

        const current = inflightPosts;
        if (current && !current.settled && !current.controller.signal.aborted) {
          const covers = current.startSec <= 0 || (startSec > 0 && current.startSec <= startSec);
          if (covers) {
            const snapshot = await joinInFlightPosts(current, signal);
            return filterPostsByRange(snapshot.posts, startSec, endSec);
          }
          // 已有较窄窗口在拉：先等它结束，若已触及尽头/上限可直接复用，避免并发双刷。
          try {
            await raceSignal(current.promise, signal);
          } catch {
            if (signal?.aborted) throw createAbortError(signal);
          }
          continue;
        }
        const controller = new AbortController();
        const created: InFlightPosts = {
          startSec,
          controller,
          waiters: 0,
          settled: false,
          promise: Promise.resolve() as unknown as Promise<QzonePostsSnapshot>,
        };
        created.promise = crawlPosts(startSec, controller.signal).finally(() => {
          created.settled = true;
          if (inflightPosts === created) inflightPosts = null;
        });
        void created.promise.catch(() => undefined);
        inflightPosts = created;
        const snapshot = await joinInFlightPosts(created, signal);
        return filterPostsByRange(snapshot.posts, startSec, endSec);
      }
    },
    async fetchLikeCount(tid, signal) {
      if (signal?.aborted) return null;
      await ensureLoaded();
      if (signal?.aborted) return null;

      const saved = cache.likes[tid];
      if (saved && now() - saved.fetchedAt < LIKES_CACHE_TTL_MS) return saved.count;

      const existing = inflightLikes.get(tid);
      if (existing && !existing.settled && !existing.controller.signal.aborted) {
        return joinInFlightLike(tid, existing, signal);
      }

      const controller = new AbortController();
      const created: InFlightLike = {
        controller,
        waiters: 0,
        settled: false,
        promise: Promise.resolve(null),
      };
      created.promise = (async (): Promise<number | null> => {
        try {
          if (likeDelayMs > 0) {
            const currentMs = now();
            const waitMs = Math.max(0, nextLikeAllowedAt - currentMs);
            nextLikeAllowedAt = Math.max(nextLikeAllowedAt, currentMs) + likeDelayMs;
            if (waitMs > 0) await waitAbortable(waitMs, controller.signal);
          }
          const likes = await webQuery.getQzoneLikes(uin, tid, controller.signal);
          cache.likes[tid] = { count: likes.length, fetchedAt: now() };
          void persist();
          return likes.length;
        } catch {
          // qz_opcnt2 单条失败 → 点赞数据缺这一格；页面整体退回评论口径，不因它失败。
          return null;
        } finally {
          created.settled = true;
          if (inflightLikes.get(tid) === created) inflightLikes.delete(tid);
        }
      })();
      inflightLikes.set(tid, created);
      return joinInFlightLike(tid, created, signal);
    },
  };
}

function toReportPost(emotion: {
  tid: string;
  time: number;
  content: string;
  images: string[];
  videos: Array<{ coverUrl: string }>;
  commentNum: number | null;
  isPrivate: boolean;
}): ReportQzonePost {
  return {
    tid: emotion.tid,
    time: emotion.time,
    content: emotion.content,
    images: emotion.images,
    videoCover: emotion.videos[0]?.coverUrl ?? '',
    hasVideo: emotion.videos.length > 0,
    commentCount: emotion.commentNum ?? 0,
    likeCount: null,
    isPrivate: emotion.isPrivate,
  };
}
