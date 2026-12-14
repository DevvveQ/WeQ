import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
import {
  networkFetch,
  bounded,
  downloadSources,
  orderSources,
  recordSourceHealth,
} from '@weq/network';
import {
  FEED_TAG,
  FEED_ASSET,
  RESOURCE_FEED_TAG,
  verifyReleaseIndex,
  type ReleaseIndex,
  type ReleaseDescriptor,
} from '@weq/network/release-metadata';
import releaseKeys from '@weq/network/release-keys';
import { writeFileAtomic } from '@weq/service/atomic-write';

const SOURCE_BATCH_SIZE = 3;
const STALE_MIRROR_GRACE_MS = 1500;

function isNewerIndex(candidate: ReleaseIndex, baseline: ReleaseIndex): boolean {
  for (const entry of candidate.releases) {
    const previous = baseline.releases.find(
      (item) => item.prerelease === entry.prerelease && item.track === entry.track,
    );
    if (!previous) return true;
    if (
      entry.version && previous.version
        ? semver.gt(entry.version, previous.version)
        : Date.parse(entry.publishedAt) > Date.parse(previous.publishedAt)
    )
      return true;
  }
  return Date.parse(candidate.generatedAt) > Date.parse(baseline.generatedAt);
}

let root: string | undefined;
const feeds = new Map<string, ReleaseFeed>();
export function configureReleaseFeeds(directory: string) {
  root = directory;
}
export function getReleaseFeed(repository: string, feedTag = FEED_TAG) {
  const key = `${root ?? ''}:${repository}:${feedTag}`;
  let feed = feeds.get(key);
  if (!feed) {
    feed = new ReleaseFeed(repository, root, releaseKeys, feedTag);
    feeds.set(key, feed);
  }
  return feed;
}

export class ReleaseFeed {
  private index?: ReleaseIndex;
  private readonly snapshots = new Map<string, ReleaseDescriptor>();
  private pending?: Promise<ReleaseIndex | null>;
  private loading?: Promise<void>;
  private checkedAt = 0;
  constructor(
    private readonly repository: string,
    private readonly directory?: string,
    private readonly keys = releaseKeys,
    private readonly feedTag = FEED_TAG,
  ) {}
  private get path() {
    return (
      this.directory &&
      join(
        this.directory,
        'updates',
        `${this.repository.replace('/', '-')}${this.feedTag === FEED_TAG ? '' : `-${this.feedTag}`}-signed.json`,
      )
    );
  }
  private adopt(index: ReleaseIndex) {
    const expectedKind =
      this.feedTag === RESOURCE_FEED_TAG ? 'resource-release-index' : 'release-index';
    if (index.kind !== expectedKind) throw new Error('发布索引类型不匹配');
    if (
      index.kind === 'resource-release-index' &&
      this.index?.releases.some(
        (previous) =>
          !index.releases.some(
            (entry) => entry.track === previous.track && entry.prerelease === previous.prerelease,
          ),
      )
    )
      throw new Error('资源更新索引缺失已验证的包版本');
    for (const entry of index.releases) {
      const previous = this.index?.releases.find(
        (item) => item.prerelease === entry.prerelease && item.track === entry.track,
      );
      if (
        previous &&
        (entry.version && previous.version
          ? semver.lt(entry.version, previous.version)
          : Date.parse(entry.publishedAt) < Date.parse(previous.publishedAt))
      )
        throw new Error('发布索引倒退，保留已验证版本');
      this.snapshots.set(entry.tag, entry);
    }
    while (this.snapshots.size > 16) this.snapshots.delete(this.snapshots.keys().next().value!);
    this.index = index;
  }
  load(): Promise<void> {
    this.loading ??= this.loadCache();
    return this.loading;
  }
  private async loadCache() {
    if (this.path) {
      try {
        this.adopt(
          verifyReleaseIndex(
            JSON.parse(await readFile(this.path, 'utf8')),
            this.repository,
            this.keys,
          ),
        );
      } catch {
        /* 首次没有签名缓存，继续在线读取。 */
      }
    }
  }
  latest(includePrerelease: boolean, index = this.index) {
    return index?.releases
      .filter((item) => includePrerelease || !item.prerelease)
      .sort((a, b) =>
        a.version && b.version
          ? semver.rcompare(a.version, b.version)
          : Date.parse(b.publishedAt) - Date.parse(a.publishedAt),
      )[0];
  }
  summary(version: string): string | undefined {
    return [...this.snapshots.values()].find((item) => item.version === version)?.summary;
  }
  async archive(version: string, name: string) {
    await this.load();
    const release = [...this.snapshots.values()].find(
      (item) => item.version === version && (item.tag === `v${version}` || item.tag === version),
    );
    const asset = release?.assets.find((item) => item.name === name);
    return asset && { ...asset, prerelease: release!.prerelease };
  }
  read(
    force = false,
    signal?: AbortSignal,
    fetcher: typeof fetch = networkFetch,
  ): Promise<ReleaseIndex | null> {
    if (this.pending) return this.pending;
    this.pending = this.check(force, signal, fetcher).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async check(force: boolean, signal: AbortSignal | undefined, fetcher: typeof fetch) {
    await this.load();
    if (!force && this.checkedAt && Date.now() - this.checkedAt < 5 * 60_000)
      return this.index ?? null;
    const now = Date.now();
    const deadline = now + 20000;
    const feedUrl = `https://github.com/${this.repository}/releases/download/${this.feedTag}/${FEED_ASSET}`;
    const refreshUrl = `${feedUrl}?check=${now}`;
    const sources = orderSources(downloadSources(feedUrl));
    // 所有签名索引均在固定标签下原地替换附件；先带刷新参数绕过本地与镜像缓存，再用原地址兼容不支持查询参数的镜像。
    const refreshMirrors = orderSources(
      downloadSources(refreshUrl).filter((url) => url !== refreshUrl),
    );
    sources.unshift(refreshUrl, ...refreshMirrors.slice(0, SOURCE_BATCH_SIZE - 1));
    for (let at = 0; at < sources.length && Date.now() < deadline; at += SOURCE_BATCH_SIZE) {
      const requests: AbortController[] = [];
      let missingOrigin = false;
      type BatchCandidate = { envelope: unknown; index: ReleaseIndex; fromOrigin: boolean };
      const pending = sources
        .slice(at, at + SOURCE_BATCH_SIZE)
        .map(async (url): Promise<BatchCandidate> => {
          const request = new AbortController();
          requests.push(request);
          const requestSignal = AbortSignal.any([
            request.signal,
            AbortSignal.timeout(Math.min(8000, Math.max(1, deadline - Date.now()))),
            ...(signal ? [signal] : []),
          ]);
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          try {
            const fetched = fetcher(url, {
              signal: requestSignal,
              headers: { 'cache-control': 'no-cache' },
            });
            void fetched.then(
              (response) => {
                if (requestSignal.aborted) void response.body?.cancel().catch(() => {});
              },
              () => {},
            );
            const response = await bounded(fetched, requestSignal);
            if (!response.ok || !response.body) {
              await response.body?.cancel();
              if (response.status === 404 && url === feedUrl) missingOrigin = true;
              throw new Error(`发布索引 HTTP ${response.status}`);
            }
            reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            for (;;) {
              const chunk = await bounded(reader.read(), requestSignal);
              if (chunk.done) break;
              bytes += chunk.value.length;
              if (bytes > 8 * 1024 ** 2) throw new Error('发布索引过大');
              chunks.push(chunk.value);
            }
            const envelope: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const index = verifyReleaseIndex(envelope, this.repository, this.keys);
            recordSourceHealth(url, true);
            return { envelope, index, fromOrigin: url === refreshUrl || url === feedUrl };
          } catch (error) {
            if (!request.signal.aborted && !signal?.aborted) recordSourceHealth(url, false);
            throw error;
          } finally {
            request.abort();
            void reader?.cancel().catch(() => {});
          }
        });
      let result: BatchCandidate | undefined;
      try {
        result = await new Promise<BatchCandidate | undefined>((resolve) => {
          let best: BatchCandidate | undefined;
          let remaining = pending.length;
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (graceTimer) clearTimeout(graceTimer);
            resolve(best);
          };
          for (const work of pending) {
            void work.then(
              (candidate) => {
                if (settled) return;
                if (!best || isNewerIndex(candidate.index, best.index)) best = candidate;
                remaining--;
                const advanced = !!this.index && isNewerIndex(best.index, this.index);
                if (remaining === 0 || best.fromOrigin || advanced) {
                  finish();
                  return;
                }
                // 镜像可能返回未失效旧缓存；给同批原站与其它镜像短暂窗口，避免旧索引抢跑。
                if (!graceTimer) {
                  const waitMs = Math.min(
                    STALE_MIRROR_GRACE_MS,
                    Math.max(0, deadline - Date.now()),
                  );
                  if (waitMs <= 0) finish();
                  else graceTimer = setTimeout(finish, waitMs);
                }
              },
              () => {
                if (settled) return;
                remaining--;
                if (remaining === 0) finish();
              },
            );
          }
          if (remaining === 0) finish();
        });
      } finally {
        for (const request of requests) request.abort();
        await Promise.allSettled(pending);
      }
      signal?.throwIfAborted();
      if (result) {
        this.adopt(result.index);
        this.checkedAt = Date.now();
        if (this.path) {
          await mkdir(join(this.directory!, 'updates'), { recursive: true });
          await writeFileAtomic(this.path, JSON.stringify(result.envelope));
        }
        return result.index;
      }
      // 原站明确没有新索引时，旧发布立即使用官方 API，不等全部镜像超时。
      if (missingOrigin) return null;
    }
    return null;
  }
}
