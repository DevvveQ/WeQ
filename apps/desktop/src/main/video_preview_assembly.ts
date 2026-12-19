import { randomUUID } from 'node:crypto';
import { link, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { mediaSignature } from '@weq/service';

/** 仅对合理体积的预览视频做跨 Range 分片合盘，超大原片仍走单流整片落盘。 */
const MAX_ASSEMBLED_VIDEO_BYTES = 64 * 1024 * 1024;
const MAX_ASSEMBLIES = 4;
const ASSEMBLY_TTL_MS = 2 * 60_000;

type Interval = { start: number; end: number };

export interface VideoAssemblyVersion {
  total: number;
  etag: string | null;
  lastModified: string | null;
  /** 无强 ETag 且无 Last-Modified 时绑定完整 URL，防止跨源误拼。 */
  unversionedUrl: string | null;
}

interface AssemblyState {
  key: string;
  cachePath: string;
  tempPath: string;
  version: VideoAssemblyVersion;
  intervals: Interval[];
  file?: FileHandle;
  closed: boolean;
  published: boolean;
  failed: boolean;
  lastUsed: number;
  timer?: ReturnType<typeof setTimeout>;
  queue: Promise<void>;
}

export interface VideoAssemblyHandle {
  write(offset: number, chunk: Uint8Array, check: () => void): Promise<void>;
  discard(): Promise<void>;
  touch(): void;
}

const assemblies = new Map<string, AssemblyState>();

function strongTag(headers: Headers): string | null {
  const value = headers.get('etag');
  return value && /^"[^"\r\n]*"$/.test(value) ? value : null;
}

function sameVersion(a: VideoAssemblyVersion, b: VideoAssemblyVersion): boolean {
  return (
    a.total === b.total &&
    a.etag === b.etag &&
    a.lastModified === b.lastModified &&
    a.unversionedUrl === b.unversionedUrl
  );
}

function mergeIntervals(intervals: Interval[], next: Interval): Interval[] {
  const merged: Interval[] = [];
  let inserted = false;
  let start = next.start;
  let end = next.end;
  for (const current of intervals) {
    if (current.end + 1 < start) {
      merged.push(current);
    } else if (end + 1 < current.start) {
      if (!inserted) {
        merged.push({ start, end });
        inserted = true;
      }
      merged.push(current);
    } else {
      start = Math.min(start, current.start);
      end = Math.max(end, current.end);
    }
  }
  if (!inserted) merged.push({ start, end });
  return merged;
}

function clearTimer(state: AssemblyState): void {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
}

function scheduleExpiry(state: AssemblyState): void {
  clearTimer(state);
  if (state.closed || state.published) return;
  state.lastUsed = Date.now();
  state.timer = setTimeout(() => {
    void closeAndCleanup(state);
  }, ASSEMBLY_TTL_MS);
  state.timer.unref?.();
}

function removeFromMap(state: AssemblyState): void {
  if (assemblies.get(state.key) === state) assemblies.delete(state.key);
}

async function releaseFile(state: AssemblyState, failed: boolean): Promise<void> {
  if (failed) state.failed = true;
  state.closed = true;
  clearTimer(state);
  removeFromMap(state);
  const opened = state.file;
  state.file = undefined;
  await opened?.close().catch(() => {});
  await unlink(state.tempPath).catch(() => {});
}

function enqueue(state: AssemblyState, task: () => Promise<void>): Promise<void> {
  const run = state.queue.then(task, task);
  state.queue = run.catch(() => {});
  return run;
}

function closeAndCleanup(state: AssemblyState): Promise<void> {
  state.closed = true;
  clearTimer(state);
  removeFromMap(state);
  return enqueue(state, () => releaseFile(state, false));
}

async function writeAll(file: FileHandle, chunk: Uint8Array, offset: number): Promise<void> {
  let written = 0;
  while (written < chunk.byteLength) {
    const { bytesWritten } = await file.write(
      chunk,
      written,
      chunk.byteLength - written,
      offset + written,
    );
    if (bytesWritten <= 0) throw new Error('视频缓存写入中断');
    written += bytesWritten;
  }
}

function versionFor(url: string, headers: Headers, total: number): VideoAssemblyVersion {
  const etag = strongTag(headers);
  const lastModified = headers.get('last-modified')?.trim() || null;
  return {
    total,
    etag,
    lastModified,
    unversionedUrl: etag || lastModified ? null : url,
  };
}

function assemblyKey(cachePath: string, scope?: string): string {
  return JSON.stringify([scope ?? '', cachePath]);
}

async function evictOverflow(): Promise<void> {
  const evicted: Promise<void>[] = [];
  while (assemblies.size >= MAX_ASSEMBLIES) {
    let oldest: AssemblyState | undefined;
    for (const candidate of assemblies.values()) {
      if (!oldest || candidate.lastUsed < oldest.lastUsed) oldest = candidate;
    }
    if (!oldest) break;
    evicted.push(closeAndCleanup(oldest));
  }
  if (evicted.length > 0) await Promise.all(evicted);
}

/**
 * 为可分段合并的 206 视频响应挂载磁盘合盘会话。
 *
 * 仅在收到从字节 0 开始的响应时才新建临时文件（避免单纯 Seek/探测在缓存目录留下碎文件），
 * 后续同版本 Range 请求可直接复用该会话；区间覆盖 `[0, total - 1]` 后校验魔数并原子发布。
 */
export async function attachVideoAssembly(options: {
  cachePath: string;
  url: string;
  headers: Headers;
  start: number;
  end: number;
  total: number;
  scope?: string;
}): Promise<VideoAssemblyHandle | undefined> {
  const { cachePath, url, headers, start, end, total, scope } = options;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    total > MAX_ASSEMBLED_VIDEO_BYTES ||
    start < 0 ||
    end < start ||
    end >= total
  )
    return undefined;

  const key = assemblyKey(cachePath, scope);
  const version = versionFor(url, headers, total);
  let state = assemblies.get(key);
  if (state && (state.closed || state.published || !sameVersion(state.version, version))) {
    await closeAndCleanup(state);
    state = undefined;
  }
  if (!state) {
    if (start !== 0) return undefined;
    await evictOverflow();
    state = {
      key,
      cachePath,
      tempPath: `${cachePath}.${randomUUID()}.preview.part`,
      version,
      intervals: [],
      closed: false,
      published: false,
      failed: false,
      lastUsed: Date.now(),
      queue: Promise.resolve(),
    };
    assemblies.set(key, state);
  }
  scheduleExpiry(state);
  const current = state;

  return {
    touch() {
      scheduleExpiry(current);
    },
    discard() {
      return closeAndCleanup(current);
    },
    write(offset: number, chunk: Uint8Array, check: () => void) {
      if (chunk.byteLength === 0 || current.closed || current.published || current.failed)
        return Promise.resolve();
      const copy = Buffer.from(chunk);
      return enqueue(current, async () => {
        if (current.closed || current.published || current.failed) return;
        try {
          if (!current.file) {
            await mkdir(dirname(current.cachePath), { recursive: true });
            current.file = await open(current.tempPath, 'wx+');
          }
          await writeAll(current.file, copy, offset);
          current.intervals = mergeIntervals(current.intervals, {
            start: offset,
            end: offset + copy.byteLength - 1,
          });
          scheduleExpiry(current);
        } catch {
          // 缓存不可写不影响播放；不覆盖现有缓存，也不留残缺临时文件。
          await releaseFile(current, true);
          return;
        }
        const first = current.intervals[0];
        if (
          current.intervals.length !== 1 ||
          !first ||
          first.start !== 0 ||
          first.end !== current.version.total - 1
        )
          return;
        const headLength = Math.min(32, current.version.total);
        const prefix = Buffer.alloc(headLength);
        try {
          await current.file.read(prefix, 0, headLength, 0);
        } catch {
          await releaseFile(current, true);
          return;
        }
        if (!mediaSignature(prefix, 'video')) {
          await releaseFile(current, false);
          throw new Error('视频内容不完整或格式不符');
        }
        current.published = true;
        current.closed = true;
        clearTimer(current);
        removeFromMap(current);
        const opened = current.file;
        current.file = undefined;
        await opened?.close().catch(() => {});
        try {
          check();
          await link(current.tempPath, current.cachePath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') current.failed = true;
          });
        } finally {
          await unlink(current.tempPath).catch(() => {});
        }
      });
    },
  };
}

export function discardVideoAssembly(cachePath: string, scope?: string): Promise<void> {
  const existing = assemblies.get(assemblyKey(cachePath, scope));
  return existing ? closeAndCleanup(existing) : Promise.resolve();
}

export function discardVideoAssemblies(): Promise<void> {
  return Promise.all([...assemblies.values()].map((state) => closeAndCleanup(state))).then(
    () => undefined,
  );
}
