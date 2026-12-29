import { createHash } from 'node:crypto';
import type { CacheSubdir, MediaBlob, MediaCacheService } from '@weq/service';
import type { NetworkIntent, NetworkResource } from '@weq/service/data-saver';
import { networkScope } from '@weq/service/network-scope';
import { hostDataSaver } from './data_saver';
import { matchesIfNoneMatch } from './protocol_response';

// 仅复用同一份字节缓冲的哈希，避免并发换图时元数据与字节错位。
const etagByBuffer = new WeakMap<Uint8Array, string>();

export function contentEtag(data: Uint8Array): string {
  const hit = etagByBuffer.get(data);
  if (hit !== undefined) return hit;
  const etag = `"${createHash('sha256').update(data).digest('base64url')}"`;
  etagByBuffer.set(data, etag);
  return etag;
}

export interface CachedMediaResponseOptions {
  cacheControl?: string;
  fallbackContentType?: string;
  ignoreIfNoneMatch?: boolean;
}

/**
 * 统一的远端缓存资源响应构建：
 * 始终使用 `Cache-Control: private`、内容 ETag、`If-None-Match` → 304 及 `HEAD` 空正文。
 */
export function cachedMediaResponse(
  blob: { data: Uint8Array; contentType?: string },
  request?: Request,
  options?: CachedMediaResponseOptions,
): Response {
  const etag = contentEtag(blob.data);
  const headers: Record<string, string> = {
    'Content-Type': blob.contentType || options?.fallbackContentType || 'application/octet-stream',
    'Cache-Control': options?.cacheControl ?? 'private, max-age=86400',
    ETag: etag,
  };
  const matches = matchesIfNoneMatch(request?.headers.get('if-none-match') ?? null, etag);
  if (!options?.ignoreIfNoneMatch && matches) {
    return new Response(null, { status: 304, headers });
  }
  if (request?.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: { ...headers, 'Content-Length': String(blob.data.byteLength) },
    });
  }
  return new Response(new Uint8Array(blob.data), { status: 200, headers });
}

export type RemoteMediaCache = Pick<MediaCacheService, 'get'> &
  Partial<Pick<MediaCacheService, 'getLocal' | 'cachedAt'>>;

export interface ServeCachedRemoteMediaOptions {
  cache: RemoteMediaCache;
  url: string;
  subdir: CacheSubdir;
  resource: NetworkResource;
  fallbackContentType?: string;
  cacheControl?: string;
  /** 动态 TTL（毫秒）。配合 `staleWhileOffline` 时，有效期内只读本地缓存，过期后强制刷新并在离线时回退旧图。 */
  ttl?: number;
  staleWhileOffline?: boolean;
}

/**
 * 所有走 `MediaCacheService` 的远端 CDN 资源统一处理管道：
 * `hostDataSaver` + `networkScope.run` + `MediaCacheService.get/getLocal` + `ETag`/`304`/`HEAD`/`Cache-Control: private`。
 *
 * 未命中或拉取失败时返回 `null`，由调用方决定回退下一候选或返回 404。
 */
export async function serveCachedRemoteMedia(
  request: Request,
  options: ServeCachedRemoteMediaOptions,
): Promise<Response | null> {
  const existing = networkScope.getStore();
  let scope = existing;
  if (!scope) {
    const query = new URL(request.url).searchParams;
    const clientId = query.get('cid') ?? undefined;
    const restricted = await hostDataSaver(query.get('ds') === '1', clientId);
    const intent: NetworkIntent =
      query.get('intent') === 'interactive' ? 'interactive' : 'prefetch';
    scope = { restricted, intent, clientId, resource: options.resource };
  } else if (scope.resource !== options.resource) {
    scope = { ...scope, resource: options.resource };
  }

  const blob = await networkScope.run(scope, () => fetchMediaBlob(options));
  if (!blob || blob.data.length === 0) return null;
  return cachedMediaResponse(blob, request, {
    cacheControl: options.cacheControl,
    fallbackContentType: options.fallbackContentType,
  });
}

async function fetchMediaBlob(options: ServeCachedRemoteMediaOptions): Promise<MediaBlob | null> {
  const { cache, url, subdir, ttl, staleWhileOffline } = options;

  if (ttl !== undefined && staleWhileOffline) {
    const stale = (await cache.getLocal?.(url, subdir).catch(() => null)) ?? null;
    const cachedAt = (await cache.cachedAt?.(url, subdir).catch(() => null)) ?? null;
    if (stale && stale.data.length > 0 && cachedAt !== null && Date.now() - cachedAt < ttl) {
      return stale;
    }
    try {
      const fresh = await cache.get(url, subdir, 0);
      if (fresh && fresh.data.length > 0) return fresh;
    } catch {
      /* 刷新失败时回退已有旧图 */
    }
    return stale && stale.data.length > 0 ? stale : null;
  }

  try {
    const fresh =
      ttl === undefined ? await cache.get(url, subdir) : await cache.get(url, subdir, ttl);
    if (fresh && fresh.data.length > 0) return fresh;
  } catch {
    /* 联网拉取失败或省流量暂缓时尝试回退磁盘旧图 */
  }
  try {
    const local = (await cache.getLocal?.(url, subdir)) ?? null;
    return local && local.data.length > 0 ? local : null;
  } catch {
    return null;
  }
}
