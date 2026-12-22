import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { bounded } from '@weq/network';
import { sniffImageExt } from '@weq/service';
import { imageMetadata, imageProcessor } from './image_processor';
import { createImagePreviewer } from './image_preview';
import { fileResponse, mimeOf } from './file_response';
import { matchesIfNoneMatch } from './protocol_response';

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
const MAX_ANIMATED_BYTES = 8 * 1024 * 1024;
const MAX_ANIMATED_FRAME_PIXELS = 4 * 1024 * 1024;
const MAX_ANIMATED_TOTAL_PIXELS = 32 * 1024 * 1024;
const MAX_ANIMATED_FRAMES = 256;
const MAX_FALLBACK_BYTES = 32 * 1024 * 1024;
const MAX_FALLBACK_ANIMATED_BYTES = 8 * 1024 * 1024;
const DISK_CACHE_MAX_ENTRIES = 2000;
const DISK_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const DISK_CACHE_PRUNE_INTERVAL = 64;
const PREVIEW_REVISION = 2;
let diskCacheWrites = 0;
let diskCacheSeq = 0;
let diskCachePruning = false;
let diskCacheDirReady: string | undefined;

function unchangedImage(a: Awaited<ReturnType<typeof stat>>, b: Awaited<ReturnType<typeof stat>>) {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function thumbnailResponse(output: Uint8Array, headers: Record<string, string>): Response {
  return new Response(new Uint8Array(output), {
    headers: {
      ...headers,
      'Content-Type': 'image/webp',
      'Content-Length': String(output.byteLength),
    },
  });
}

async function pruneDiskThumbCache(dir: string): Promise<void> {
  if (diskCachePruning) return;
  diskCachePruning = true;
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
    if (files.length <= DISK_CACHE_MAX_ENTRIES && totalBytes <= DISK_CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let count = files.length;
    for (const file of files) {
      if (count <= DISK_CACHE_MAX_ENTRIES && totalBytes <= DISK_CACHE_MAX_BYTES) break;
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
const PREVIEW_UNAVAILABLE = `<svg xmlns="http://www.w3.org/2000/svg">
  <rect width="100%" height="100%" fill="#e5e7eb"/>
  <svg width="100%" height="100%" viewBox="0 0 160 72">
    <g text-anchor="middle" font-family="sans-serif">
      <text x="80" y="34" font-size="14" fill="#374151">图片无法安全预览</text>
      <text x="80" y="54" font-size="11" fill="#4b5563">点击查看原图</text>
    </g>
  </svg>
</svg>`;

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
          return new Response(new Uint8Array(cached), {
            headers: {
              ...headers,
              'Content-Type': 'image/webp',
              'Content-Length': String(cached.byteLength),
            },
          });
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
    // 原样播放须同时限制文件、单帧、总像素与帧数；超限用 worker 只解首帧，
    // 不把高解码成本的原图塞进聊天列表，也不让正常 GIF 变成空占位。
    if (!reduced && error instanceof Error && error.message === 'animated preview') {
      let safeAnimation = false;
      try {
        const info = await stat(path);
        if (info.size <= MAX_ANIMATED_BYTES) {
          const metadata = await imageMetadata(path, MAX_ANIMATED_FRAME_PIXELS);
          const framePixels = (metadata.width ?? 0) * (metadata.pageHeight || metadata.height || 0);
          const pages = metadata.pages ?? 0;
          safeAnimation =
            framePixels > 0 &&
            framePixels <= MAX_ANIMATED_FRAME_PIXELS &&
            pages > 1 &&
            pages <= MAX_ANIMATED_FRAMES &&
            framePixels * pages <= MAX_ANIMATED_TOTAL_PIXELS;
        }
      } catch {
        // 元数据不可读时仍可尝试只解首帧，灯箱独立查看原图。
      }
      if (safeAnimation) {
        currentRequest();
        return fileResponse(path, request, { sniffImageType: true });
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
    return new Response(PREVIEW_UNAVAILABLE, {
      headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
}
