/**
 * `weq-asset://` — read-only bridge that lets the renderer reference files in
 * the shared `resources/` tree without bundling them into the renderer build.
 *
 * Why a protocol (not the `@resources` Vite alias): static imports get inlined
 * into the JS bundle, which would defeat the whole point of shipping the ~40MB
 * emoji set via electron-builder `extraResources`. A protocol streams the file
 * straight off disk at runtime, in both dev and packaged builds.
 *
 * URL shape (standard scheme → authority + path):
 *   weq-asset://brand/logo.png          →  resources/brand/logo.png
 *   weq-asset://emoji/358/apng/358.png  →  <QQ EmojiSystermResource>/358/apng/358.png
 * Hosts are always lowercase: Chromium lower-cases the authority of a standard
 * scheme, and the handler lower-cases it again so legacy mixed-case URLs (web
 * `/_asset/fileIcon/…`) still resolve on case-sensitive filesystems.
 * Non-emoji hosts join host+path onto the bundled resources root. The `emoji`
 * host is special-cased: it streams from the logged-in account's QQ NT emoji
 * directory (the emoji set is no longer bundled — see resolveEmojiRoots). When
 * that directory is missing or lacks the face, we fall back to our own download
 * cache and — on a miss — fetch the face from the official CDN on demand (see
 * SysEmojiDownloadService). In all cases `..` traversal outside the resolved
 * root is 403.
 *
 * `registerResourceScheme()` MUST run before app `ready`; `registerResource-
 * Protocol()` MUST run after.
 */

import { mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, normalize, sep } from 'node:path';
import { resolveResourceRoot } from './resource';
import { fileResponse } from './file_response';
import { withCors } from './protocol_response';
import { getAppContext } from './context/app_context';
import { networkFetch } from '@weq/network';
import { GROUP_HONOR_ICON_URLS } from '@weq/db/group-honor';
import { writeFileAtomic } from '@weq/service/atomic-write';
import { fallbackOnlineStatusIconUrl, isSafeIconFile } from '@weq/service';

export const RESOURCE_SCHEME = 'weq-asset';

/**
 * Privileged-scheme descriptor for `weq-asset://`. Registered together with
 * every other custom scheme in a single `registerSchemesAsPrivileged` call
 * (Electron only honors one such call before `ready`).
 */
export const RESOURCE_PRIVILEGED_SCHEME = {
  scheme: RESOURCE_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
    // dev 渲染页在 http://localhost:5173，读取 fullscreen.json 这类资源会走
    // CORS-mode fetch；没有这条特权声明，Chromium 会直接拒绝 weq-asset://。
    corsEnabled: true,
  },
} as const;

/**
 * Roots for `weq-asset://emoji/...`, in lookup order: QQ NT's own emoji
 * directory first, then our download cache (populated when QQ's copy is
 * missing). Either may be absent — an empty list means the face can't be served
 * and the renderer falls back to its placeholder glyph.
 */
function resolveEmojiRoots(): string[] {
  const ctx = getAppContext();
  const roots: string[] = [];
  const uin = ctx.account?.context.uin;
  // `resourcePlatform`, not `platform`: a static account must not resolve emoji
  // out of the local install's directory for the same uin.
  if (uin && ctx.resourcePlatform) {
    const dir = ctx.resourcePlatform.emojiResourceDir(uin);
    if (dir) roots.push(dir);
  }
  const cache = ctx.services?.sysEmojiDownload.root();
  if (cache) roots.push(cache);
  return roots;
}

/** The face id is the first path segment: `/358/apng/358.png` → `358`. */
function faceIdOf(pathname: string): string | null {
  const first = pathname.replace(/^\/+/, '').split('/')[0];
  return first ? decodeURIComponent(first) : null;
}

/** Resolve `relative` against `root`, or null when it escapes the root. */
function containedPath(root: string, relative: string): string | null {
  const target = normalize(join(root, relative));
  if (target !== root && !target.startsWith(root + sep)) return null;
  return target;
}

/**
 * Serve one `weq-asset://` request. Pure `Request`→`Response`, so the web app
 * can mount it on a plain HTTP route (see `apps/web`) without Electron.
 */
export async function handleResourceRequest(request: Request): Promise<Response> {
  try {
    return withCors(await routeResourceRequest(request));
  } catch (e) {
    // Even early startup failures must carry the CORS header in dev, otherwise
    // Chromium reports them as cross-origin failures and hides the real error.
    console.error('[resource] request failed:', e);
    return withCors(new Response('resource error', { status: 500 }));
  }
}

async function routeResourceRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname === 'emoji') return handleEmojiRequest(request, url);
  if (url.hostname === 'onlinestatus') return handleOnlineStatusIconRequest(request, url);
  if (url.hostname === 'grouphonor') return handleGroupHonorIconRequest(url);

  const root = resolveResourceRoot();
  if (!root) return new Response('resource root not found', { status: 404 });

  // Non-emoji hosts are a path segment under the bundled resources root.
  // Chromium lower-cases the authority of a standard scheme, so normalize here
  // too — legacy/web URLs with a mixed-case host still resolve.
  const relative = decodeURIComponent(`${url.hostname.toLowerCase()}${url.pathname}`);
  const target = containedPath(root, relative);
  if (!target) return new Response('forbidden', { status: 403 });

  // 非表情的随包资源需保留按次协商（no-cache），避免桌面端开发/更新后命中旧资源；
  // Web 端由 web/http.ts 统一升级为五分钟私有复用。
  return fileResponse(target, request, { revalidate: true });
}

/**
 * Serve a built-in face. Tries QQ's own resource dir, then our download cache,
 * and on a miss asks the download service to fetch the face's CDN bundle before
 * looking one last time. That on-demand fetch is what makes faces render at all
 * on installs where QQ's emoji directory is absent.
 */
async function handleEmojiRequest(request: Request, url: URL): Promise<Response> {
  const roots = resolveEmojiRoots();
  const relative = decodeURIComponent(url.pathname);
  const faceId = faceIdOf(url.pathname);
  const isNumericFace = Boolean(faceId && /^\d+$/.test(faceId));
  const isStaticPng = isNumericFace && relative === `/${faceId}/png/${faceId}.png`;
  const isApng = isNumericFace && relative === `/${faceId}/apng/${faceId}.png`;
  // 静态轻图档位优先命中 QQ 本机 png/<id>.png（均 ~17KB），缺失时自动回退 apng/<id>.png。
  const candidates = isStaticPng ? [relative, `/${faceId}/apng/${faceId}.png`] : [relative];

  for (const candidate of candidates) {
    for (const root of roots) {
      const target = containedPath(root, candidate);
      if (!target) return new Response('forbidden', { status: 403 });
      const res = await fileResponse(target, request, { maxAge: 86400 });
      if (res.status !== 404) return res;
    }
  }

  if (isStaticPng || isApng) {
    const root = resolveResourceRoot();
    if (root) {
      const classic = join(root, 'emoji', 'classic', `${faceId}.png`);
      const response = await fileResponse(classic, request, { maxAge: 86400 });
      if (response.status !== 404) return response;
    }
  }
  const download = getAppContext().services?.sysEmojiDownload;
  if (!faceId || !download) return new Response('not found', { status: 404 });

  // Only a fresh download can turn a miss into a hit; every other outcome means
  // the file genuinely isn't available (unicode face, bad id, network failure).
  if ((await download.ensure(faceId)) !== 'downloaded') {
    return new Response('not found', { status: 404 });
  }

  for (const candidate of candidates) {
    const cachePath = containedPath(download.root(), candidate);
    if (!cachePath) return new Response('not found', { status: 404 });
    const response = await fileResponse(cachePath, request, { maxAge: 86400 });
    if (response.status !== 404) return response;
  }
  return new Response('not found', { status: 404 });
}

// ── Online status icons ──────────────────────────────────────────────────────

/** 图标文件名允许的 CDN 来源：配置里只出现这两个官方域名。 */
const ONLINE_STATUS_ICON_HOSTS = new Set(['static-res.qq.com', 'downv6.qq.com']);
/** 单个图标最大字节数（图标为 3–14KB，留足余量）。 */
const ONLINE_STATUS_ICON_MAX_BYTES = 1024 * 1024;

function onlineStatusIconNames(relative: string): string[] {
  const name = decodeURIComponent(relative).replace(/^\/+/, '');
  const candidates = [name];
  // 配置文件里的文件名可能带 query（像 `banzhuan-1` 这种无扩展名大图不是小图标），
  // 小图标统一用直接文件名；找不到时再试去掉后缀的 key（与渲染侧 basename 约定一致）。
  const base = name.replace(/[?#].*$/, '');
  if (base !== name) candidates.push(base);
  return candidates.filter(isSafeIconFile);
}

function onlineStatusIconAllowedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && ONLINE_STATUS_ICON_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Serve one online-status icon.
 *
 * Lookup order:
 *   1. the bundled `resources/onlinestatus/<file>`;
 *   2. our on-disk download cache (`<cacheBase>/onlinestatus/<sha1>.<ext>`), keyed
 *      by the icon's CDN URL — shared with `MediaCacheService` (`subdir = 'onlinestatus'`);
 *   3. on a miss, resolve the icon URL from the account's online-status catalog
 *      (local QQ UnitedConfig first, bundled catalog as fallback), fetch it from
 *      the official CDN, cache it, and stream it back.
 *
 * Any failure returns 404 so the renderer keeps its text/icon fallback.
 */
async function handleOnlineStatusIconRequest(request: Request, url: URL): Promise<Response> {
  const relative = decodeURIComponent(url.pathname);
  const names = onlineStatusIconNames(relative);
  if (names.length === 0) return new Response('forbidden', { status: 403 });

  const root = resolveResourceRoot();
  if (root) {
    for (const name of names) {
      const target = containedPath(root, join('onlinestatus', name));
      if (!target) return new Response('forbidden', { status: 403 });
      const response = await fileResponse(target, request, { maxAge: 86400 });
      if (response.status !== 404) return response;
    }
  }

  const ctx = getAppContext();
  const cache = ctx.bootstrap?.avatarCache;
  const services = ctx.services;
  if (!cache) return new Response('not found', { status: 404 });

  // URL 来自账号目录（本机 QQ 配置或随包回退）；找不到时再查随包回退的图标表。
  let iconUrl = '';
  try {
    if (services?.onlineStatus) {
      for (const name of names) {
        iconUrl = await services.onlineStatus.iconUrlFor(name);
        if (iconUrl) break;
      }
    }
  } catch {
    iconUrl = '';
  }
  if (!iconUrl) {
    for (const name of names) {
      iconUrl = fallbackOnlineStatusIconUrl(name);
      if (iconUrl) break;
    }
  }
  if (!iconUrl || !onlineStatusIconAllowedUrl(iconUrl)) {
    return new Response('not found', { status: 404 });
  }

  try {
    // 先只读缓存：省流量/离线时仍能返回之前下载过的图标。
    const local = await cache.getLocal(iconUrl, 'onlinestatus');
    if (local && local.data.length > 0) {
      return new Response(new Uint8Array(local.data), {
        status: 200,
        headers: {
          'Content-Type': local.contentType,
          'Cache-Control': 'public, max-age=86400',
        },
      });
    }
  } catch {
    /* 继续尝试下载 */
  }

  try {
    const response = await networkFetch(iconUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return new Response('not found', { status: 404 });
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > ONLINE_STATUS_ICON_MAX_BYTES) return new Response('not found', { status: 404 });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > ONLINE_STATUS_ICON_MAX_BYTES) {
      return new Response('not found', { status: 404 });
    }
    const contentType = response.headers.get('content-type') ?? '';
    const ext = contentType.includes('png')
      ? 'png'
      : contentType.includes('gif')
        ? 'gif'
        : contentType.includes('webp')
          ? 'webp'
          : 'jpg';
    const cacheDir = cache.cacheDir('onlinestatus');
    await mkdir(cacheDir, { recursive: true });
    const cachePath = join(cacheDir, `${createHash('sha1').update(iconUrl).digest('hex')}.${ext}`);
    try {
      await writeFileAtomic(cachePath, bytes);
    } catch {
      /* 缓存写失败仍返回本次字节 */
    }
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': contentType || 'image/png',
        'Cache-Control': 'public, max-age=86400',
      },
    });
  } catch {
    return new Response('not found', { status: 404 });
  }
}

// ── Group honor icons ────────────────────────────────────────────────────────

function parseGroupHonorId(pathname: string): number | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const match = /^\/([1-9]\d*)\.png$/.exec(decoded);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && Object.hasOwn(GROUP_HONOR_ICON_URLS, id) ? id : null;
}

/**
 * Serve one official group honor icon (`weq-asset://grouphonor/<id>.png`).
 *
 * Uses `MediaCacheService` (`subdir = 'grouphonor'`, 30d TTL) for in-flight
 * de-duplication, disk caching, and data-saver compliance, with an offline
 * `getLocal` fallback when a previously cached icon expires while offline.
 */
async function handleGroupHonorIconRequest(url: URL): Promise<Response> {
  const id = parseGroupHonorId(url.pathname);
  if (id === null) return new Response('not found', { status: 404 });
  const iconUrl = GROUP_HONOR_ICON_URLS[id];
  if (!iconUrl) return new Response('not found', { status: 404 });

  const cache = getAppContext().bootstrap?.avatarCache;
  if (!cache) return new Response('not found', { status: 404 });

  let blob = null;
  try {
    blob = await cache.get(iconUrl, 'grouphonor');
  } catch {
    try {
      blob = await cache.getLocal(iconUrl, 'grouphonor');
    } catch {
      blob = null;
    }
  }
  if (!blob || blob.data.length === 0) return new Response('not found', { status: 404 });

  return new Response(new Uint8Array(blob.data), {
    status: 200,
    headers: {
      'Content-Type': blob.contentType || 'image/png',
      'Cache-Control': 'public, max-age=86400',
    },
  });
}
