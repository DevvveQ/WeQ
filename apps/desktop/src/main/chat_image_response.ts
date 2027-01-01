import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { bounded } from '@weq/network';
import { sniffImageExt } from '@weq/service';
import { imageMetadata, imageProcessor } from './image_processor';
import { createAnimatedImagePreviewer, createImagePreviewer } from './image_preview';
import { fileResponse, mimeOf } from './file_response';
import { matchesIfNoneMatch } from './protocol_response';
import { MEDIA_STATE_HEADER } from '../shared/media_placeholder';

export const ANIMATED_HEADER = 'X-WeQ-Animated';
export const ANIMATED_TIER_HEADER = 'X-WeQ-Animated-Tier';
export type AnimatedResponseTier = 'direct' | 'transcoded' | 'stream';

export const ANIMATED_LIMITS = {
  /** 轻量动图直接原样回传的上限，不回归普通 GIF 流畅度与延迟。 */
  directMaxBytes: 8 * 1024 * 1024,
  directMaxFramePixels: 4 * 1024 * 1024,
  directMaxTotalPixels: 32 * 1024 * 1024,
  directMaxFrames: 256,
  /** 高耗 GIF/WebP 轻量转码为缩放/抽帧动图 WebP 的硬安全护栏（防解压炸弹与 OOM）。 */
  hardMaxFramePixels: 16 * 1024 * 1024,
  hardMaxFrames: 2048,
  hardMaxInputPixels: 512 * 1024 * 1024,
  maxTranscodedBytes: 8 * 1024 * 1024,
  /** sharp 不支持多帧 APNG 写回；安全边界内的 APNG 直接流式交付，配合视口播放治理。 */
  apngStreamMaxBytes: 12 * 1024 * 1024,
  apngStreamMaxTotalPixels: 64 * 1024 * 1024,
} as const;

export type AnimatedDeliveryPlan =
  | { kind: 'direct' }
  | { kind: 'transcode' }
  | { kind: 'stream' }
  | { kind: 'static' };

const preview = createImagePreviewer({
  preserveAnimation: true,
  maxConcurrent: 4,
  maxCacheEntries: 256,
  maxCacheBytes: 32 * 1024 * 1024,
});
const reducedPreview = createImagePreviewer({
  maxConcurrent: 4,
  maxCacheEntries: 128,
  maxCacheBytes: 16 * 1024 * 1024,
});
const animatedPreview = createAnimatedImagePreviewer({
  maxConcurrent: 2,
  maxPending: 32,
  maxCacheEntries: 32,
  maxCacheBytes: 16 * 1024 * 1024,
  maxPixels: ANIMATED_LIMITS.hardMaxInputPixels,
  maxFramePixels: ANIMATED_LIMITS.hardMaxFramePixels,
});
const MAX_FALLBACK_BYTES = 32 * 1024 * 1024;
const MAX_FALLBACK_ANIMATED_BYTES = 8 * 1024 * 1024;
const DISK_CACHE_MAX_ENTRIES = 2000;
const DISK_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const DISK_CACHE_MAX_ITEM_BYTES = 8 * 1024 * 1024;
const DISK_CACHE_PRUNE_INTERVAL = 64;
const PREVIEW_REVISION = 3;
let diskCacheWrites = 0;
let diskCacheSeq = 0;
let diskCachePruning = false;
let diskCacheDirReady: string | undefined;

/** 检验 WebP 二进制头是否带 VP8X 动画标志位，用于磁盘缓存命中时还原动画响应头。 */
export function isAnimatedWebpBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 21) return false;
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50 &&
    bytes[12] === 0x56 &&
    bytes[13] === 0x50 &&
    bytes[14] === 0x38 &&
    bytes[15] === 0x58 &&
    ((bytes[20] ?? 0) & 0x02) !== 0
  );
}

/**
 * 为多帧动图选择安全交付策略：
 * - direct：轻量动图直接原样流式返回；
 * - transcode：超出直接预算但在硬安全护栏内的 GIF/WebP，缩放与抽帧转为轻量动图 WebP；
 * - stream：安全边界内的多帧 APNG 直接流式交付；
 * - static：触发硬安全护栏（解压炸弹 / 异常帧数或像素）时降级静态首帧。
 */
export function planAnimatedDelivery(input: {
  fileBytes: number;
  width: number;
  height: number;
  pages: number;
  format?: string;
}): AnimatedDeliveryPlan {
  const { fileBytes, width, height, pages, format } = input;
  if (
    !Number.isFinite(fileBytes) ||
    fileBytes <= 0 ||
    fileBytes > MAX_FALLBACK_BYTES ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(pages) ||
    width <= 0 ||
    height <= 0 ||
    pages <= 1
  ) {
    return { kind: 'static' };
  }
  const framePixels = width * height;
  const totalPixels = framePixels * pages;
  if (
    fileBytes <= ANIMATED_LIMITS.directMaxBytes &&
    framePixels <= ANIMATED_LIMITS.directMaxFramePixels &&
    pages <= ANIMATED_LIMITS.directMaxFrames &&
    totalPixels <= ANIMATED_LIMITS.directMaxTotalPixels
  ) {
    return { kind: 'direct' };
  }
  if (format === 'apng') {
    if (
      fileBytes <= ANIMATED_LIMITS.apngStreamMaxBytes &&
      framePixels <= ANIMATED_LIMITS.directMaxFramePixels &&
      pages <= ANIMATED_LIMITS.hardMaxFrames &&
      totalPixels <= ANIMATED_LIMITS.apngStreamMaxTotalPixels
    ) {
      return { kind: 'stream' };
    }
    return { kind: 'static' };
  }
  if (
    (format === 'gif' || format === 'webp') &&
    framePixels <= ANIMATED_LIMITS.hardMaxFramePixels &&
    pages <= ANIMATED_LIMITS.hardMaxFrames &&
    totalPixels <= ANIMATED_LIMITS.hardMaxInputPixels
  ) {
    return { kind: 'transcode' };
  }
  return { kind: 'static' };
}

function unchangedImage(a: Awaited<ReturnType<typeof stat>>, b: Awaited<ReturnType<typeof stat>>) {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function mergeExposedHeaders(existing: string | null, names: string[]): string {
  const seen = new Set(
    (existing ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
  for (const name of names) seen.add(name);
  return [...seen].join(', ');
}

function withAnimatedHeaders(response: Response, tier: AnimatedResponseTier): Response {
  const headers = new Headers(response.headers);
  headers.set(ANIMATED_HEADER, '1');
  headers.set(ANIMATED_TIER_HEADER, tier);
  headers.set(
    'Access-Control-Expose-Headers',
    mergeExposedHeaders(headers.get('Access-Control-Expose-Headers'), [
      ANIMATED_HEADER,
      ANIMATED_TIER_HEADER,
    ]),
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function thumbnailResponse(
  output: Uint8Array,
  headers: Record<string, string>,
  animatedTier?: AnimatedResponseTier,
): Response {
  const responseHeaders: Record<string, string> = {
    ...headers,
    'Content-Type': 'image/webp',
    'Content-Length': String(output.byteLength),
  };
  if (animatedTier) {
    responseHeaders[ANIMATED_HEADER] = '1';
    responseHeaders[ANIMATED_TIER_HEADER] = animatedTier;
    responseHeaders['Access-Control-Expose-Headers'] = mergeExposedHeaders(
      responseHeaders['Access-Control-Expose-Headers'] ?? null,
      [ANIMATED_HEADER, ANIMATED_TIER_HEADER],
    );
  }
  return new Response(new Uint8Array(output), { headers: responseHeaders });
}

async function sniffFormatFromFile(path: string, pages: number): Promise<string | undefined> {
  try {
    const handle = await open(path, 'r');
    try {
      const head = Buffer.alloc(16);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const ext = sniffImageExt(head.subarray(0, bytesRead));
      if (ext === '.gif') return 'gif';
      if (ext === '.webp') return 'webp';
      if (ext === '.png') return pages > 1 ? 'apng' : 'png';
      return undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

export async function pruneDiskThumbCache(
  dir: string,
  limits: { maxEntries?: number; maxBytes?: number } = {},
): Promise<void> {
  if (diskCachePruning) return;
  diskCachePruning = true;
  const maxEntries = limits.maxEntries ?? DISK_CACHE_MAX_ENTRIES;
  const maxBytes = limits.maxBytes ?? DISK_CACHE_MAX_BYTES;
  try {
    const names = await readdir(dir);
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    for (const name of names) {
      if (!name.endsWith('.webp')) continue;
      const full = join(dir, name);
      try {
        const st = await stat(full);
        if (!st.isFile()) continue;
        files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch {
        // 并发删除的文件忽略。
      }
    }
    if (files.length <= maxEntries && totalBytes <= maxBytes) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let count = files.length;
    for (const file of files) {
      if (count <= maxEntries && totalBytes <= maxBytes) break;
      try {
        await unlink(file.path);
        count--;
        totalBytes -= file.size;
      } catch {
        // 忽略并发清理冲突。
      }
    }
  } catch {
    // 清理失败不影响主流程。
  } finally {
    diskCachePruning = false;
  }
}

function writeDiskThumbCache(dir: string, file: string, data: Uint8Array): void {
  if (data.byteLength === 0 || data.byteLength > DISK_CACHE_MAX_ITEM_BYTES) return;
  void (async () => {
    const tmp = `${file}.${process.pid}.${++diskCacheSeq}.tmp`;
    try {
      if (diskCacheDirReady !== dir) {
        await mkdir(dir, { recursive: true });
        diskCacheDirReady = dir;
      }
      await writeFile(tmp, data);
      await rename(tmp, file);
      if (++diskCacheWrites % DISK_CACHE_PRUNE_INTERVAL === 0) void pruneDiskThumbCache(dir);
    } catch {
      if (diskCacheDirReady === dir) diskCacheDirReady = undefined;
      await unlink(tmp).catch(() => {});
    }
  })();
}
// 外层跟随图片框尺寸，内层按比例容纳文案，竖图使用 cover 时也不会裁字。
// 主聊区托管缩图会识别 X-WeQ-Media-State: unsafe-preview 并改由同源前端占位组件渲染；
// 非托管 <img> 或导出视图支持显式 `?theme=light|dark` 锁定主题，缺省时采用柔和中性
// 高对比自包含微卡，并在系统/Electron 暗色下自动切暗，避免 App 切主题错位时刺眼或字糊。
function previewUnavailableSvg(theme?: 'light' | 'dark'): string {
  const lightRules = `
      .card { fill: url(#bg-light); stroke: rgba(100, 116, 139, 0.32); }
      .badge { fill: url(#badge-light); stroke: rgba(100, 116, 139, 0.22); }
      .shield { fill: #ffffff; fill-opacity: 0.82; stroke: #475d78; }
      .mark { stroke: #475d78; }
      .dot { fill: #475d78; }
      .title { fill: #243244; }
      .action { fill: #1d64c8; }
      .arrow { stroke: #1d64c8; }`;
  const darkRules = `
      .card { fill: url(#bg-dark); stroke: rgba(148, 163, 184, 0.28); }
      .badge { fill: url(#badge-dark); stroke: rgba(148, 163, 184, 0.2); }
      .shield { fill: #0f172a; fill-opacity: 0.48; stroke: #9fb7d8; }
      .mark { stroke: #9fb7d8; }
      .dot { fill: #9fb7d8; }
      .title { fill: #e2e8f0; }
      .action { fill: #6cb4ff; }
      .arrow { stroke: #6cb4ff; }`;
  const styleBlock =
    theme === 'dark'
      ? darkRules
      : theme === 'light'
        ? lightRules
        : `${lightRules}
      @media (prefers-color-scheme: dark) {${darkRules}
      }`;
  return `<svg xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg-light" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f1f4f9"/>
      <stop offset="100%" stop-color="#e8edf5"/>
    </linearGradient>
    <linearGradient id="badge-light" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#e4ebf5"/>
      <stop offset="100%" stop-color="#d7e1ef"/>
    </linearGradient>
    <linearGradient id="bg-dark" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#252d3a"/>
      <stop offset="100%" stop-color="#1e2531"/>
    </linearGradient>
    <linearGradient id="badge-dark" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#2e3b4e"/>
      <stop offset="100%" stop-color="#253143"/>
    </linearGradient>
    <style>${styleBlock}
    </style>
  </defs>
  <rect class="card" width="100%" height="100%" stroke-width="2"/>
  <svg width="100%" height="100%" viewBox="0 0 160 72">
    <rect class="badge" x="14.5" y="21" width="30" height="30" rx="9" stroke-width="1"/>
    <path class="shield" d="M29.5 27.6l6.5 2.4v4.7c0 4.1-2.7 7.5-6.5 9-3.8-1.5-6.5-4.9-6.5-9V30z" stroke-width="1.5" stroke-linejoin="round"/>
    <path class="mark" d="M29.5 32.1v4.1" stroke-width="1.6" stroke-linecap="round"/>
    <circle class="dot" cx="29.5" cy="39.1" r="1"/>
    <g font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif">
      <text class="title" x="53.5" y="33.5" font-size="11.5" font-weight="600">图片无法安全预览</text>
      <text class="action" x="53.5" y="48.5" font-size="9.5" font-weight="500">点击查看原图</text>
      <path class="arrow" d="M115.2 42.8l2.3 2.3-2.3 2.3" fill="none" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
  </svg>
</svg>`;
}

function previewThemeFromRequest(request?: Request): 'light' | 'dark' | undefined {
  if (!request?.url) return undefined;
  try {
    const theme = new URL(request.url).searchParams.get('theme');
    if (theme === 'light' || theme === 'dark') return theme;
  } catch {
    // 忽略非标准 URL。
  }
  return undefined;
}

/**
 * 原生解码整体不可用时的最后兜底：直接把磁盘上已有的文件（QQ 缩略图或原图）
 * 交给渲染端。sharp 正常时不要让大图走这里 —— 这里只按体积和文件头把关，
 * 不重新编码；32 MiB 与解码器的输入上限一致，GIF/WebP 再按动画上限收紧。
 *
 * 返回 null 表示这个文件连直接展示都不安全（非图片、空文件、超限），调用方
 * 仍应回退到占位图。
 */
async function imageFallbackResponse(path: string, request?: Request): Promise<Response | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0 || info.size > MAX_FALLBACK_BYTES) return null;
    const handle = await open(path, 'r');
    let extension: string | null;
    try {
      const head = Buffer.alloc(16);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      extension = sniffImageExt(head.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
    if (!extension) return null;
    if ((extension === '.gif' || extension === '.webp') && info.size > MAX_FALLBACK_ANIMATED_BYTES)
      return null;
    const response = await fileResponse(path, request);
    if (!response.ok) return null;
    const headers = new Headers(response.headers);
    headers.set('Content-Type', mimeOf(`image${extension}`));
    headers.set('Cache-Control', 'no-cache');
    return new Response(response.body, { status: response.status, headers });
  } catch {
    return null;
  }
}

/** 气泡缩图复用受限解码器；动画保留播放，原图仍由灯箱独立请求。 */
export async function chatImageResponse(
  path: string,
  request?: Request,
  check?: () => void,
  reduced = false,
  scope?: string,
  scopedUrl = false,
  cacheDir?: string | null,
): Promise<Response> {
  const signal = request?.signal;
  let initial: Awaited<ReturnType<typeof stat>> | undefined;
  let headers: Record<string, string> = { 'Cache-Control': 'no-cache' };
  let cacheFile: string | null = null;
  const currentRequest = () => {
    signal?.throwIfAborted();
    check?.();
  };
  try {
    currentRequest();
    const info = await stat(path);
    initial = info;
    if (!info.isFile() || info.size === 0 || info.size > MAX_FALLBACK_BYTES)
      throw new Error('preview input size');
    const etag = scope
      ? `W/"${createHash('sha256')
          .update(
            JSON.stringify([
              PREVIEW_REVISION,
              scope,
              path,
              reduced,
              info.ino,
              info.size,
              info.mtimeMs,
              info.ctimeMs,
            ]),
          )
          .digest('base64url')}"`
      : undefined;
    headers = etag
      ? { 'Cache-Control': scopedUrl ? 'private, max-age=300' : 'private, no-cache', ETag: etag }
      : { 'Cache-Control': 'no-cache' };
    currentRequest();
    if (etag && matchesIfNoneMatch(request?.headers.get('if-none-match') ?? null, etag))
      return new Response(null, { status: 304, headers });
    const resolvedCacheDir = cacheDir || null;
    cacheFile = resolvedCacheDir
      ? join(
          resolvedCacheDir,
          `${createHash('sha256')
            .update(
              JSON.stringify([
                PREVIEW_REVISION,
                path,
                reduced,
                info.ino,
                info.size,
                info.mtimeMs,
                info.ctimeMs,
              ]),
            )
            .digest('hex')
            .slice(0, 32)}.webp`,
        )
      : null;
    if (cacheFile) {
      try {
        const cached = await readFile(cacheFile, { signal });
        currentRequest();
        if (cached.byteLength > 0) {
          const animatedTier: AnimatedResponseTier | undefined =
            !reduced && isAnimatedWebpBuffer(cached) ? 'transcoded' : undefined;
          return thumbnailResponse(cached, headers, animatedTier);
        }
      } catch (cacheError) {
        if (signal?.aborted) throw cacheError;
      }
    }
    const pending = (reduced ? reducedPreview : preview)(async () => {
      currentRequest();
      // 解码队列等待期间，QQ 可能用更大的原图替换同一路径。
      const current = await stat(path);
      if (!current.isFile() || current.size === 0 || current.size > MAX_FALLBACK_BYTES)
        throw new Error('preview input size');
      return readFile(path, { signal });
    }, signal);
    const output = await (signal ? bounded(pending, signal) : pending);
    currentRequest();
    // 缩略图生成期间文件可能被 QQ 替换；不能把新内容标为旧版本。
    const current = etag || cacheFile ? await stat(path) : info;
    currentRequest();
    const unchanged = unchangedImage(current, info);
    if (unchanged && resolvedCacheDir && cacheFile && output.byteLength > 0)
      writeDiskThumbCache(resolvedCacheDir, cacheFile, output);
    return thumbnailResponse(output, unchanged ? headers : { 'Cache-Control': 'no-store' });
  } catch (error) {
    currentRequest();
    // sharp 在这个环境里整体起不来（典型是 Linux/Electron 的 glib 符号冲突）：
    // 继续每张图都返回占位图等于聊天里完全看不到图片，改为按体积/文件头直接
    // 展示本机已有文件；单张坏图或超限仍走下面的占位图。
    if (imageProcessor.isUnavailable()) {
      const fallback = await imageFallbackResponse(path, request);
      currentRequest();
      if (fallback) return fallback;
    }
    // 动图分级交付：轻量动图原样流回；超出预算但在硬安全护栏内的 GIF/WebP 转码为
    // 缩放/抽帧的轻量动图 WebP 并落盘缓存；APNG 在安全流式边界内原样流回；仅在触发
    // 解压炸弹护栏或转码失败时退回静态首帧。
    if (!reduced && error instanceof Error && error.message === 'animated preview') {
      let plan: AnimatedDeliveryPlan = { kind: 'static' };
      try {
        const info = await stat(path);
        const metadata = await imageMetadata(path, ANIMATED_LIMITS.hardMaxFramePixels);
        const width = metadata.width ?? 0;
        const height = metadata.pageHeight || metadata.height || 0;
        const pages = metadata.pages ?? 0;
        const format = metadata.format ?? (await sniffFormatFromFile(path, pages));
        plan = planAnimatedDelivery({
          fileBytes: info.size,
          width,
          height,
          pages,
          format,
        });
      } catch {
        // 元数据不可读或单帧超出硬安全护栏时退回首帧，灯箱仍可独立查看原图。
      }
      if (plan.kind === 'direct' || plan.kind === 'stream') {
        currentRequest();
        const streamed = await fileResponse(path, request, { sniffImageType: true });
        currentRequest();
        return streamed.ok ? withAnimatedHeaders(streamed, plan.kind) : streamed;
      }
      if (plan.kind === 'transcode') {
        try {
          const pending = animatedPreview(async () => {
            currentRequest();
            const current = await stat(path);
            if (!current.isFile() || current.size === 0 || current.size > MAX_FALLBACK_BYTES)
              throw new Error('preview input size');
            return readFile(path, { signal });
          }, signal);
          const output = await (signal ? bounded(pending, signal) : pending);
          currentRequest();
          if (output.byteLength > 0 && output.byteLength <= ANIMATED_LIMITS.maxTranscodedBytes) {
            const current = initial && cacheFile ? await stat(path) : initial;
            currentRequest();
            const unchanged = Boolean(current && initial && unchangedImage(current, initial));
            if (unchanged && cacheFile) writeDiskThumbCache(dirname(cacheFile), cacheFile, output);
            const animatedTier: AnimatedResponseTier | undefined = isAnimatedWebpBuffer(output)
              ? 'transcoded'
              : undefined;
            return thumbnailResponse(
              output,
              unchanged ? headers : { 'Cache-Control': 'no-store' },
              animatedTier,
            );
          }
        } catch {
          currentRequest();
        }
      }
      try {
        const pending = reducedPreview(async () => {
          currentRequest();
          const current = await stat(path);
          if (!current.isFile() || current.size === 0 || current.size > MAX_FALLBACK_BYTES)
            throw new Error('preview input size');
          return readFile(path, { signal });
        }, signal);
        const output = await (signal ? bounded(pending, signal) : pending);
        currentRequest();
        const current = initial && cacheFile ? await stat(path) : initial;
        currentRequest();
        const unchanged = Boolean(current && initial && unchangedImage(current, initial));
        if (unchanged && cacheFile && output.byteLength > 0)
          writeDiskThumbCache(dirname(cacheFile), cacheFile, output);
        return thumbnailResponse(output, unchanged ? headers : { 'Cache-Control': 'no-store' });
      } catch {
        currentRequest();
      }
    }
    currentRequest();
    return new Response(previewUnavailableSvg(previewThemeFromRequest(request)), {
      headers: {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-store',
        [MEDIA_STATE_HEADER]: 'unsafe-preview',
        'Access-Control-Expose-Headers': MEDIA_STATE_HEADER,
      },
    });
  }
}
