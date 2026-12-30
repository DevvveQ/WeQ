import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { networkFetch, recordSourceHealth } from '@weq/network';
import { z } from 'zod/v3';
import {
  MAX_EMBEDDED_BLOCKMAP_BYTES,
  extractEmbeddedBlockMapFromTail,
  hashBlockV2,
  parseGzipBlockMap,
  type BlockMap,
  type CopyOp,
  type DifferentialPlan,
  type DownloadSpan,
} from './blockmap';

export class RangeUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RangeUnsupportedError';
  }
}

export class BaselineCorruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BaselineCorruptedError';
  }
}

export class TransferPausedError extends Error {
  constructor() {
    super('更新下载已暂停');
    this.name = 'TransferPausedError';
  }
}

export interface TransferProgressEvent {
  phase: 'reusing' | 'downloading';
  mode: 'differential' | 'full';
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
  reusedBytes?: number;
}

export interface TransferGateLike {
  readonly paused: boolean;
  wait(signal?: AbortSignal): Promise<void>;
}

const resumeStateSchema = z.object({
  version: z.string(),
  sha256: z.string(),
  size: z.number().int().positive(),
  mode: z.enum(['differential', 'full']),
  copiedVerified: z.boolean(),
  reusedBytes: z.number().int().nonnegative(),
  spans: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().positive()])),
  completedSpans: z.array(z.number().int().nonnegative()),
});
type ResumeState = z.infer<typeof resumeStateSchema>;

const SPAN_IDLE_TIMEOUT_MS = 30_000;
const METADATA_TIMEOUT_MS = 15_000;
const APPIMAGE_TAIL_PROBE_BYTES = 512 * 1024;
const DIFFERENTIAL_CONCURRENCY = 2;

/** 解析并校验 HTTP `Content-Range: bytes start-end/total`。 */
export function parseContentRange(
  header: string | null,
): { start: number; end: number; total: number | null } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    (total !== null && (!Number.isSafeInteger(total) || total <= end))
  ) {
    return null;
  }
  return { start, end, total };
}

type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;

/** 从 ReadableStream 读取下一块，附带空闲超时和外部取消。 */
async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<StreamReadResult> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  return new Promise<StreamReadResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => finish(undefined, signal?.reason ?? new Error('aborted'));
    const timer = setTimeout(() => finish(undefined, new Error('下载分片读取超时')), timeoutMs);
    const finish = (value?: StreamReadResult, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error !== undefined) reject(error);
      else resolve(value!);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => finish(result),
      (error) => finish(undefined, error),
    );
  });
}

/** 拉取精确字节区间；非 206 或 Content-Range 不符立即取消响应并抛 RangeUnsupportedError。 */
export async function fetchRangeBuffer(options: {
  url: string;
  start: number;
  endInclusive: number;
  expectedTotalSize?: number;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  onChunk?: (chunk: Uint8Array) => void;
}): Promise<Buffer> {
  const fetcher = options.fetcher ?? networkFetch;
  const timeoutMs = options.timeoutMs ?? SPAN_IDLE_TIMEOUT_MS;
  const expectedLength = options.endInclusive - options.start + 1;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted');
  options.signal?.addEventListener('abort', onParentAbort, { once: true });
  const headerTimer = setTimeout(() => controller.abort(new Error('连接超时')), timeoutMs);

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetcher(options.url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        range: `bytes=${options.start}-${options.endInclusive}`,
        'accept-encoding': 'identity',
        'cache-control': 'no-cache',
      },
    });
    clearTimeout(headerTimer);
    if (response.status === 200 || response.status === 416) {
      await response.body?.cancel().catch(() => {});
      throw new RangeUnsupportedError(`镜像不支持字节范围请求（HTTP ${response.status}）`);
    }
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    const contentRange = parseContentRange(response.headers.get('content-range'));
    if (
      !contentRange ||
      contentRange.start !== options.start ||
      contentRange.end !== options.endInclusive ||
      (options.expectedTotalSize !== undefined &&
        contentRange.total !== null &&
        contentRange.total !== options.expectedTotalSize)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new RangeUnsupportedError(
        `镜像返回了不匹配的 Content-Range：${response.headers.get('content-range') ?? '缺失'}`,
      );
    }
    if (!response.body) throw new Error('响应缺少正文流');
    reader = response.body.getReader();
    const out = Buffer.allocUnsafe(expectedLength);
    let offset = 0;
    for (;;) {
      const { done, value } = await readChunkWithTimeout(reader, timeoutMs, controller.signal);
      if (done) break;
      if (offset + value.byteLength > expectedLength) {
        throw new RangeUnsupportedError('镜像返回字节数超出请求的 Range 区间');
      }
      out.set(value, offset);
      offset += value.byteLength;
      options.onChunk?.(value);
    }
    if (offset !== expectedLength) {
      throw new Error(`分片长度不足：期望 ${expectedLength}，实收 ${offset}`);
    }
    return out;
  } finally {
    clearTimeout(headerTimer);
    options.signal?.removeEventListener('abort', onParentAbort);
    await reader?.cancel().catch(() => {});
  }
}

/** 流式读取响应正文并施加硬字节上限，防止恶意镜像塞入超大响应耗尽内存。 */
async function readBoundedResponse(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`响应体超过允许上限（${declared} > ${maxBytes}）`);
  }
  if (!response.body) {
    const raw = Buffer.from(await response.arrayBuffer());
    if (raw.length > maxBytes) throw new Error('响应体超过允许上限');
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await readChunkWithTimeout(reader, timeoutMs, signal);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('响应体超过允许上限');
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** 从镜像列表中下载并校验外部 `.blockmap`（gzip）。 */
export async function fetchVerifiedBlockMap(options: {
  bases: string[];
  fileName: string;
  expected?: { sha256: string; size: number };
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<{ blockMap: BlockMap; rawBytes: Buffer; base: string }> {
  const fetcher = options.fetcher ?? networkFetch;
  const maxBytes = options.expected?.size ?? MAX_EMBEDDED_BLOCKMAP_BYTES;
  let lastError: Error | null = null;
  for (const base of options.bases) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted');
    const url = `${base}/${options.fileName}`;
    const controller = new AbortController();
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error('拉取 blockmap 超时')),
      METADATA_TIMEOUT_MS,
    );
    try {
      const response = await fetcher(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { 'cache-control': 'no-cache' },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${response.status}`);
      }
      const rawBytes = await readBoundedResponse(
        response,
        maxBytes,
        METADATA_TIMEOUT_MS,
        controller.signal,
      );
      if (options.expected) {
        if (rawBytes.length !== options.expected.size) {
          throw new Error('blockmap 大小与官方发布不一致');
        }
        const digest = createHash('sha256').update(rawBytes).digest('hex');
        if (digest !== options.expected.sha256) {
          throw new Error('blockmap 摘要与官方发布不一致');
        }
      }
      const blockMap = parseGzipBlockMap(rawBytes);
      recordSourceHealth(base, true);
      return { blockMap, rawBytes, base };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      recordSourceHealth(base, false);
      lastError = error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
  throw lastError ?? new Error('无法拉取更新差分索引');
}

/** 从远端 AppImage 文件尾 Range 拉取内嵌 blockmap 与原样尾字节。 */
export async function fetchRemoteAppImageTail(options: {
  bases: string[];
  fileName: string;
  totalSize: number;
  blockMapSizeHint?: number | null;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<{ blockMap: BlockMap; tailBytes: Buffer; base: string }> {
  let lastError: Error | null = null;
  for (const base of options.bases) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted');
    const url = `${base}/${options.fileName}`;
    try {
      const initialTailLen = options.blockMapSizeHint
        ? Math.min(options.blockMapSizeHint + 4, MAX_EMBEDDED_BLOCKMAP_BYTES + 4)
        : Math.min(APPIMAGE_TAIL_PROBE_BYTES, options.totalSize);
      const start = Math.max(0, options.totalSize - initialTailLen);
      let windowBuf = await fetchRangeBuffer({
        url,
        start,
        endInclusive: options.totalSize - 1,
        expectedTotalSize: options.totalSize,
        signal: options.signal,
        fetcher: options.fetcher,
        timeoutMs: METADATA_TIMEOUT_MS,
      });
      if (windowBuf.length < 8) {
        throw new Error('远端 AppImage 尾部分片过短');
      }
      // 若默认 512 KiB 窗口不足以容纳特大 blockmap，先做严格上限校验再精确重拉一次。
      const blockMapSize = windowBuf.readUInt32BE(windowBuf.length - 4);
      const needed = blockMapSize + 4;
      if (
        blockMapSize <= 0 ||
        blockMapSize > MAX_EMBEDDED_BLOCKMAP_BYTES ||
        needed > options.totalSize
      ) {
        throw new Error(`远端 AppImage 内嵌 blockmap 长度异常：${blockMapSize}`);
      }
      if (needed > windowBuf.length) {
        windowBuf = await fetchRangeBuffer({
          url,
          start: options.totalSize - needed,
          endInclusive: options.totalSize - 1,
          expectedTotalSize: options.totalSize,
          signal: options.signal,
          fetcher: options.fetcher,
          timeoutMs: METADATA_TIMEOUT_MS,
        });
      }
      const { blockMap, tailBytes } = extractEmbeddedBlockMapFromTail(windowBuf);
      recordSourceHealth(base, true);
      return { blockMap, tailBytes, base };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      recordSourceHealth(base, false);
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError ?? new Error('无法拉取 AppImage 内嵌差分索引');
}

/**
 * 边校验边复制本地可复用块：每一块都按 BLAKE2b-18 核对 checksum，
 * 发现本地基准损坏或版本漂移立即中止，不发任何差异下载请求。
 * 复制过程中支持 `gate` 暂停与恢复，不会把暂停误判为失败。
 */
export async function copyVerifiedBlocks(options: {
  oldFilePath: string;
  targetHandle: Awaited<ReturnType<typeof open>>;
  copyOps: CopyOp[];
  totalReusedBytes: number;
  tailBytes?: Buffer;
  totalSize: number;
  gate?: TransferGateLike;
  signal?: AbortSignal;
  onProgress?: (copiedBytes: number) => void;
}): Promise<void> {
  const oldHandle = await open(options.oldFilePath, 'r');
  let buffer = Buffer.allocUnsafe(128 * 1024);
  let copiedBytes = 0;
  let bytesSinceYield = 0;
  let lastReportAt = 0;
  try {
    const oldStat = await oldHandle.stat();
    for (const op of options.copyOps) {
      if (options.gate?.paused) await options.gate.wait(options.signal);
      if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted');
      if (op.oldOffset + op.size > oldStat.size) {
        throw new BaselineCorruptedError('本地基准包长度不足，跳过差分更新');
      }
      if (buffer.length < op.size) buffer = Buffer.allocUnsafe(op.size);
      const slice = buffer.subarray(0, op.size);
      let readTotal = 0;
      while (readTotal < op.size) {
        const { bytesRead } = await oldHandle.read(
          slice,
          readTotal,
          op.size - readTotal,
          op.oldOffset + readTotal,
        );
        if (bytesRead <= 0) {
          throw new BaselineCorruptedError('本地基准包读取提前结束，跳过差分更新');
        }
        readTotal += bytesRead;
      }
      if (hashBlockV2(slice) !== op.checksum) {
        throw new BaselineCorruptedError('本地基准包块校验不匹配，跳过差分更新');
      }
      let writtenTotal = 0;
      while (writtenTotal < op.size) {
        const { bytesWritten } = await options.targetHandle.write(
          slice,
          writtenTotal,
          op.size - writtenTotal,
          op.newOffset + writtenTotal,
        );
        if (bytesWritten <= 0) throw new Error('写入目标更新包失败');
        writtenTotal += bytesWritten;
      }
      copiedBytes += op.size;
      bytesSinceYield += op.size;
      const now = Date.now();
      if (now - lastReportAt >= 80 || copiedBytes === options.totalReusedBytes) {
        lastReportAt = now;
        options.onProgress?.(copiedBytes);
      }
      // 每处理 4 MiB 让出一次事件循环，防止主进程 UI 掉帧。
      if (bytesSinceYield >= 4 * 1024 * 1024) {
        bytesSinceYield = 0;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (options.tailBytes && options.tailBytes.length > 0) {
      if (options.gate?.paused) await options.gate.wait(options.signal);
      const tailOffset = options.totalSize - options.tailBytes.length;
      let writtenTotal = 0;
      while (writtenTotal < options.tailBytes.length) {
        const { bytesWritten } = await options.targetHandle.write(
          options.tailBytes,
          writtenTotal,
          options.tailBytes.length - writtenTotal,
          tailOffset + writtenTotal,
        );
        if (bytesWritten <= 0) throw new Error('写入 AppImage 尾元数据失败');
        writtenTotal += bytesWritten;
      }
    }
  } finally {
    await oldHandle.close();
  }
}

async function writeResumeAtomic(resumePath: string, state: ResumeState): Promise<void> {
  const tempPath = `${resumePath}.tmp`;
  await writeFile(tempPath, JSON.stringify(state), { mode: 0o600 });
  await rename(tempPath, resumePath);
}

async function loadResumeState(resumePath: string): Promise<ResumeState | null> {
  try {
    return resumeStateSchema.parse(JSON.parse(await readFile(resumePath, 'utf8')));
  } catch {
    return null;
  }
}

function spansEqual(a: DownloadSpan[], b: [number, number][]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.start !== b[i]![0] || a[i]!.end !== b[i]![1]) return false;
  }
  return true;
}

class SpeedTracker {
  private readonly samples: Array<{ at: number; bytes: number }> = [];
  private lastEmitAt = 0;

  record(bytes: number, now = Date.now()): number {
    this.samples.push({ at: now, bytes });
    const cutoff = now - 3000;
    while (this.samples.length > 1 && this.samples[0]!.at < cutoff) {
      this.samples.shift();
    }
    const oldest = this.samples[0]!;
    const dt = Math.max(0.25, (now - oldest.at) / 1000);
    let sum = 0;
    for (const s of this.samples) sum += s.bytes;
    return Math.round(sum / dt);
  }

  shouldEmit(now = Date.now(), force = false): boolean {
    if (force || now - this.lastEmitAt >= 100) {
      this.lastEmitAt = now;
      return true;
    }
    return false;
  }
}

/** 按差分计划执行本地块复制 + 合并区间单段 Range 下载（支持暂停续传与镜像故障切换）。 */
export async function executeDifferentialDownload(options: {
  bases: string[];
  fileName: string;
  version: string;
  sha256: string;
  oldFilePath: string;
  targetPath: string;
  plan: DifferentialPlan;
  gate?: TransferGateLike;
  onActiveBase?: (base: string) => void;
  onProgress?: (event: TransferProgressEvent) => void;
  onControllerChange?: (cancel: (() => void) | undefined) => void;
  fetcher?: typeof fetch;
  concurrency?: number;
}): Promise<{ base: string }> {
  const resumePath = `${options.targetPath}.resume.json`;
  await mkdir(dirname(options.targetPath), { recursive: true });
  const serializedSpans: [number, number][] = options.plan.downloadSpans.map((s) => [
    s.start,
    s.end,
  ]);

  // 检查是否可以无缝接续未完的差分任务（跳过已校验的本地块复制和已下完区间）。
  let resume = await loadResumeState(resumePath);
  let reuseExistingTarget = false;
  if (
    resume &&
    resume.version === options.version &&
    resume.sha256 === options.sha256 &&
    resume.size === options.plan.totalSize &&
    resume.mode === 'differential' &&
    resume.copiedVerified &&
    spansEqual(options.plan.downloadSpans, resume.spans)
  ) {
    try {
      const info = await stat(options.targetPath);
      reuseExistingTarget = info.isFile() && info.size === options.plan.totalSize;
    } catch {
      reuseExistingTarget = false;
    }
  }

  const completedSet = new Set<number>(reuseExistingTarget && resume ? resume.completedSpans : []);
  const targetHandle = await open(options.targetPath, reuseExistingTarget ? 'r+' : 'w+');
  try {
    if (!reuseExistingTarget) {
      await options.gate?.wait();
      await targetHandle.truncate(options.plan.totalSize);
      await copyVerifiedBlocks({
        oldFilePath: options.oldFilePath,
        targetHandle,
        copyOps: options.plan.copyOps,
        totalReusedBytes: options.plan.reusedBytes,
        tailBytes: options.plan.tailBytes,
        totalSize: options.plan.totalSize,
        gate: options.gate,
        onProgress: (copiedBytes) => {
          options.onProgress?.({
            phase: 'reusing',
            mode: 'differential',
            percent:
              options.plan.reusedBytes > 0
                ? Math.min(100, (copiedBytes / options.plan.reusedBytes) * 100)
                : 100,
            transferred: copiedBytes,
            total: options.plan.reusedBytes,
            bytesPerSecond: 0,
            reusedBytes: options.plan.reusedBytes,
          });
        },
      });
      resume = {
        version: options.version,
        sha256: options.sha256,
        size: options.plan.totalSize,
        mode: 'differential',
        copiedVerified: true,
        reusedBytes: options.plan.reusedBytes,
        spans: serializedSpans,
        completedSpans: [],
      };
      await writeResumeAtomic(resumePath, resume).catch(() => {});
    }

    const totalDownloadBytes = options.plan.downloadBytes;
    let completedBytes = 0;
    for (const idx of completedSet) {
      const span = options.plan.downloadSpans[idx];
      if (span) completedBytes += span.end - span.start;
    }

    const pendingIndices: number[] = [];
    for (let i = 0; i < options.plan.downloadSpans.length; i++) {
      if (!completedSet.has(i)) pendingIndices.push(i);
    }

    const speed = new SpeedTracker();
    const inFlightBytes = new Map<number, number>();
    const emitDownloadProgress = (force = false) => {
      if (!speed.shouldEmit(Date.now(), force)) return;
      let active = 0;
      for (const n of inFlightBytes.values()) active += n;
      const transferred = Math.min(totalDownloadBytes, completedBytes + active);
      options.onProgress?.({
        phase: 'downloading',
        mode: 'differential',
        percent: totalDownloadBytes > 0 ? (transferred / totalDownloadBytes) * 100 : 100,
        transferred,
        total: totalDownloadBytes,
        bytesPerSecond: speed.record(0),
        reusedBytes: options.plan.reusedBytes,
      });
    };

    emitDownloadProgress(true);

    const healthyBases = [...options.bases];
    const rangeBroken = new Set<string>();
    let baseCursor = 0;
    let lastWinningBase = healthyBases[0] ?? '';

    const pickBase = (): string | null => {
      for (let i = 0; i < healthyBases.length; i++) {
        const candidate = healthyBases[(baseCursor + i) % healthyBases.length]!;
        if (!rangeBroken.has(candidate)) return candidate;
      }
      return null;
    };
    const advanceBase = (failedBase: string, noRange: boolean) => {
      if (noRange) rangeBroken.add(failedBase);
      const idx = healthyBases.indexOf(failedBase);
      if (idx !== -1) baseCursor = (idx + 1) % healthyBases.length;
    };

    // 单一互斥队列，支持最多 2 个区间并发拉取；暂停时安全中断并等 gate 恢复。
    const fatalCtrl = new AbortController();
    const activeControllers = new Set<AbortController>();
    const cancelAllActive = () => {
      for (const ctrl of activeControllers) ctrl.abort(new TransferPausedError());
    };
    options.onControllerChange?.(cancelAllActive);

    const concurrency = Math.max(
      1,
      Math.min(options.concurrency ?? DIFFERENTIAL_CONCURRENCY, pendingIndices.length || 1),
    );
    let fatalError: Error | null = null;
    let persistChain = Promise.resolve();

    const downloadSingleSpan = async (spanIdx: number): Promise<void> => {
      const span = options.plan.downloadSpans[spanIdx]!;
      const maxAttempts = Math.max(3, healthyBases.length * 2);
      let attempts = 0;
      let lastErr: Error | null = null;

      while (attempts < maxAttempts) {
        if (fatalError) return;
        try {
          await options.gate?.wait(fatalCtrl.signal);
        } catch {
          if (fatalError) return;
          throw fatalCtrl.signal.reason ?? new Error('aborted');
        }
        if (fatalError) return;

        const base = pickBase();
        if (!base) {
          throw new RangeUnsupportedError('所有可用加速站均不支持增量范围请求');
        }
        options.onActiveBase?.(base);
        const ctrl = new AbortController();
        activeControllers.add(ctrl);
        inFlightBytes.set(spanIdx, 0);
        try {
          const data = await fetchRangeBuffer({
            url: `${base}/${options.fileName}`,
            start: span.start,
            endInclusive: span.end - 1,
            expectedTotalSize: options.plan.totalSize,
            signal: ctrl.signal,
            fetcher: options.fetcher,
            onChunk: (chunk) => {
              inFlightBytes.set(spanIdx, (inFlightBytes.get(spanIdx) ?? 0) + chunk.byteLength);
              speed.record(chunk.byteLength);
              emitDownloadProgress(false);
            },
          });
          let writtenTotal = 0;
          while (writtenTotal < data.length) {
            const { bytesWritten } = await targetHandle.write(
              data,
              writtenTotal,
              data.length - writtenTotal,
              span.start + writtenTotal,
            );
            if (bytesWritten <= 0) throw new Error('写入差异分片失败');
            writtenTotal += bytesWritten;
          }
          inFlightBytes.delete(spanIdx);
          if (!completedSet.has(spanIdx)) {
            completedSet.add(spanIdx);
            completedBytes += span.end - span.start;
          }
          lastWinningBase = base;
          recordSourceHealth(base, true);
          emitDownloadProgress(true);
          const snapshot: ResumeState = {
            version: options.version,
            sha256: options.sha256,
            size: options.plan.totalSize,
            mode: 'differential',
            copiedVerified: true,
            reusedBytes: options.plan.reusedBytes,
            spans: serializedSpans,
            completedSpans: [...completedSet].sort((a, b) => a - b),
          };
          // 续传位图持久化为尽力而为，不因短暂杀软占用污染后续区间或重复计数。
          persistChain = persistChain.then(() =>
            writeResumeAtomic(resumePath, snapshot).catch(() => {}),
          );
          await persistChain;
          return;
        } catch (error) {
          inFlightBytes.delete(spanIdx);
          if (fatalError) return;
          if (error instanceof TransferPausedError || options.gate?.paused) {
            continue;
          }
          attempts++;
          const err = error instanceof Error ? error : new Error(String(error));
          lastErr = err;
          recordSourceHealth(base, false);
          advanceBase(base, err instanceof RangeUnsupportedError);
          if (pickBase() === null) {
            throw new RangeUnsupportedError('所有可用加速站均不支持增量范围请求');
          }
        } finally {
          activeControllers.delete(ctrl);
        }
      }
      throw lastErr ?? new Error('增量分片下载失败');
    };

    try {
      let nextPtr = 0;
      const worker = async () => {
        for (;;) {
          if (fatalError) return;
          const slot = nextPtr++;
          if (slot >= pendingIndices.length) return;
          try {
            await downloadSingleSpan(pendingIndices[slot]!);
          } catch (error) {
            if (!fatalError) {
              fatalError = error instanceof Error ? error : new Error(String(error));
              fatalCtrl.abort(fatalError);
              cancelAllActive();
            }
            return;
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (fatalError) throw fatalError;
      await persistChain;
      await targetHandle.sync().catch(() => {});
    } finally {
      options.onControllerChange?.(undefined);
    }

    await rm(resumePath, { force: true }).catch(() => {});
    return { base: lastWinningBase };
  } finally {
    await targetHandle.close();
  }
}

/** 单流整包下载（支持 Range 断点续传与不支持 206 时的 0 偏移全量回退）。 */
export async function executeFullDownload(options: {
  bases: string[];
  fileName: string;
  version: string;
  sha256: string;
  totalSize: number;
  targetPath: string;
  gate?: TransferGateLike;
  onActiveBase?: (base: string) => void;
  onProgress?: (event: TransferProgressEvent) => void;
  onControllerChange?: (cancel: (() => void) | undefined) => void;
  fetcher?: typeof fetch;
}): Promise<{ base: string }> {
  const fetcher = options.fetcher ?? networkFetch;
  const resumePath = `${options.targetPath}.resume.json`;
  await mkdir(dirname(options.targetPath), { recursive: true });

  // 仅当 resume 标记表明是同版本全量下载的半成品时才续传，否则从 0 覆盖。
  let offset = 0;
  const saved = await loadResumeState(resumePath);
  if (
    saved &&
    saved.version === options.version &&
    saved.sha256 === options.sha256 &&
    saved.size === options.totalSize &&
    saved.mode === 'full'
  ) {
    try {
      const info = await stat(options.targetPath);
      if (info.isFile() && info.size > 0 && info.size < options.totalSize) {
        offset = info.size;
      }
    } catch {
      offset = 0;
    }
  }

  if (offset === 0) {
    await writeFile(options.targetPath, Buffer.alloc(0));
    await writeResumeAtomic(resumePath, {
      version: options.version,
      sha256: options.sha256,
      size: options.totalSize,
      mode: 'full',
      copiedVerified: false,
      reusedBytes: 0,
      spans: [],
      completedSpans: [],
    });
  }

  const speed = new SpeedTracker();
  let lastError: Error | null = null;
  const bases = options.bases.slice(0, 8);

  for (const base of bases) {
    for (;;) {
      await options.gate?.wait();
      options.onActiveBase?.(base);
      const ctrl = new AbortController();
      options.onControllerChange?.(() => ctrl.abort(new TransferPausedError()));
      const headerTimer = setTimeout(
        () => ctrl.abort(new Error('连接更新源超时')),
        SPAN_IDLE_TIMEOUT_MS,
      );
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        const headers: Record<string, string> = {
          'accept-encoding': 'identity',
          'cache-control': 'no-cache',
        };
        if (offset > 0) headers.range = `bytes=${offset}-${options.totalSize - 1}`;
        const response = await fetcher(`${base}/${options.fileName}`, {
          signal: ctrl.signal,
          redirect: 'follow',
          headers,
        });
        clearTimeout(headerTimer);
        if (!response.ok && response.status !== 206) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${response.status}`);
        }
        const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (contentType.startsWith('text/html')) {
          await response.body?.cancel().catch(() => {});
          throw new Error('更新源返回了 HTML 错误页');
        }
        let trustedResponse = false;
        if (offset > 0) {
          if (response.status === 206) {
            const range = parseContentRange(response.headers.get('content-range'));
            if (
              !range ||
              range.start !== offset ||
              range.end !== options.totalSize - 1 ||
              (range.total !== null && range.total !== options.totalSize)
            ) {
              await response.body?.cancel().catch(() => {});
              throw new RangeUnsupportedError('更新源返回了不匹配的续传范围');
            }
            trustedResponse = true;
          } else if (response.status === 200) {
            const declared = Number(response.headers.get('content-length'));
            if (Number.isFinite(declared) && declared > 0 && declared !== options.totalSize) {
              await response.body?.cancel().catch(() => {});
              throw new Error(
                `更新源返回文件大小不符：期望 ${options.totalSize}，实报 ${declared}`,
              );
            }
            // 镜像忽略 Range 返回 200 整包，从 0 重写。
            offset = 0;
            await truncate(options.targetPath, 0);
            trustedResponse = Number.isFinite(declared) && declared === options.totalSize;
          } else {
            await response.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${response.status}`);
          }
        } else {
          if (response.status !== 200) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${response.status}`);
          }
          const declared = Number(response.headers.get('content-length'));
          if (Number.isFinite(declared) && declared > 0 && declared !== options.totalSize) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`更新源返回文件大小不符：期望 ${options.totalSize}，实报 ${declared}`);
          }
          trustedResponse = Number.isFinite(declared) && declared === options.totalSize;
        }
        if (!response.body) throw new Error('响应缺少正文流');
        const startOffset = offset;
        handle = await open(options.targetPath, offset > 0 ? 'r+' : 'w');
        reader = response.body.getReader();
        for (;;) {
          const { done, value } = await readChunkWithTimeout(
            reader,
            SPAN_IDLE_TIMEOUT_MS,
            ctrl.signal,
          );
          if (done) break;
          if (offset + value.byteLength > options.totalSize) {
            throw new Error('下载内容超出官方文件大小');
          }
          let writtenTotal = 0;
          while (writtenTotal < value.byteLength) {
            const { bytesWritten } = await handle.write(
              value,
              writtenTotal,
              value.byteLength - writtenTotal,
              offset + writtenTotal,
            );
            if (bytesWritten <= 0) throw new Error('写入更新包失败');
            writtenTotal += bytesWritten;
          }
          offset += value.byteLength;
          speed.record(value.byteLength);
          if (speed.shouldEmit(Date.now(), offset === options.totalSize)) {
            options.onProgress?.({
              phase: 'downloading',
              mode: 'full',
              percent: options.totalSize > 0 ? (offset / options.totalSize) * 100 : 100,
              transferred: offset,
              total: options.totalSize,
              bytesPerSecond: speed.record(0),
            });
          }
        }
        if (offset !== options.totalSize) {
          // 未携带可靠长度头的短响应（如反代截断/伪装页）不能污染下一个镜像的续传偏移。
          if (!trustedResponse) {
            offset = startOffset;
            await truncate(options.targetPath, startOffset).catch(() => {});
          }
          throw new Error(`下载不完整：期望 ${options.totalSize}，实收 ${offset}`);
        }
        await handle.sync().catch(() => {});
        recordSourceHealth(base, true);
        await rm(resumePath, { force: true }).catch(() => {});
        return { base };
      } catch (error) {
        if (error instanceof TransferPausedError || options.gate?.paused) {
          // 保留当前已落盘的 offset，恢复后继续同一镜像续传。
          continue;
        }
        recordSourceHealth(base, false);
        lastError = error instanceof Error ? error : new Error(String(error));
        break;
      } finally {
        clearTimeout(headerTimer);
        options.onControllerChange?.(undefined);
        await reader?.cancel().catch(() => {});
        await handle?.close().catch(() => {});
      }
    }
  }
  throw lastError ?? new Error('更新下载失败');
}
