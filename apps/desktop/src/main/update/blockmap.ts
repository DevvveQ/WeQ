import { blake2b } from '@noble/hashes/blake2.js';
import { open } from 'node:fs/promises';
import { gunzipSync, inflateRawSync } from 'node:zlib';

export interface BlockMapFile {
  name: string;
  offset: number;
  checksums: string[];
  sizes: number[];
}

export interface BlockMap {
  version: '2';
  files: BlockMapFile[];
}

export interface CopyOp {
  kind: 'copy';
  oldOffset: number;
  newOffset: number;
  size: number;
  checksum: string;
}

export interface DownloadSpan {
  /** 闭区间起点（字节）。 */
  start: number;
  /** 开区间终点（字节），对应 HTTP Range `bytes=${start}-${end - 1}`。 */
  end: number;
}

export interface DifferentialPlan {
  totalSize: number;
  copyOps: CopyOp[];
  downloadSpans: DownloadSpan[];
  reusedBytes: number;
  downloadBytes: number;
  /** AppImage 尾部内嵌 blockmap + 4 字节长度，拼装时原样写回文件尾。 */
  tailBytes?: Buffer;
}

/** 合并相邻下载区间的最大空隙（256 KiB：大幅压低加速站 Range 次数，额外流量极小）。 */
export const DEFAULT_MERGE_GAP_BYTES = 256 * 1024;
/** 差异占比超过 65% 时自动切回单流整包，避免升级 Electron 大版本时徒增请求开销。 */
export const DEFAULT_MAX_DIFF_RATIO = 0.65;
/** 单个内嵌 blockmap 允许的最大压缩字节数（防恶意/损坏文件导致过度分配）。 */
export const MAX_EMBEDDED_BLOCKMAP_BYTES = 16 * 1024 * 1024;
/** 解压后的 blockmap JSON 字节上限（防压缩炸弹 OOM）。 */
const MAX_DECOMPRESSED_BLOCKMAP_BYTES = 64 * 1024 * 1024;
/** 单个合并下载区间的最大字节数（8 MiB：控制内存峰值并缩小中断重传损失）。 */
export const DEFAULT_MAX_SPAN_BYTES = 8 * 1024 * 1024;

/** electron-builder v2 blockmap 使用 18 字节（144 位）BLAKE2b 的 Base64 编码。 */
export function hashBlockV2(chunk: Uint8Array): string {
  return Buffer.from(blake2b(chunk, { dkLen: 18 })).toString('base64');
}

export function parseBlockMapJson(raw: unknown): BlockMap {
  if (!raw || typeof raw !== 'object') throw new Error('blockmap 不是有效对象');
  const record = raw as { version?: unknown; files?: unknown };
  if (record.version !== '2') {
    throw new Error(`不支持的 blockmap 版本：${String(record.version)}`);
  }
  if (!Array.isArray(record.files) || record.files.length === 0) {
    throw new Error('blockmap 缺少文件清单');
  }
  const files: BlockMapFile[] = record.files.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('blockmap 文件条目无效');
    const entry = item as {
      name?: unknown;
      offset?: unknown;
      checksums?: unknown;
      sizes?: unknown;
    };
    if (
      typeof entry.name !== 'string' ||
      !entry.name ||
      typeof entry.offset !== 'number' ||
      !Number.isSafeInteger(entry.offset) ||
      entry.offset < 0 ||
      !Array.isArray(entry.checksums) ||
      !Array.isArray(entry.sizes) ||
      entry.checksums.length === 0 ||
      entry.checksums.length !== entry.sizes.length
    ) {
      throw new Error('blockmap 文件块元数据无效');
    }
    const checksums: string[] = [];
    const sizes: number[] = [];
    for (let i = 0; i < entry.checksums.length; i++) {
      const checksum = entry.checksums[i];
      const size = entry.sizes[i];
      if (
        typeof checksum !== 'string' ||
        checksum.length === 0 ||
        typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size <= 0
      ) {
        throw new Error('blockmap 块条目格式无效');
      }
      checksums.push(checksum);
      sizes.push(size);
    }
    return { name: entry.name, offset: entry.offset, checksums, sizes };
  });
  return { version: '2', files };
}

export function parseGzipBlockMap(data: Uint8Array): BlockMap {
  const json = gunzipSync(data, { maxOutputLength: MAX_DECOMPRESSED_BLOCKMAP_BYTES }).toString(
    'utf8',
  );
  return parseBlockMapJson(JSON.parse(json));
}

export function parseEmbeddedBlockMap(data: Uint8Array): BlockMap {
  const json = inflateRawSync(data, { maxOutputLength: MAX_DECOMPRESSED_BLOCKMAP_BYTES }).toString(
    'utf8',
  );
  return parseBlockMapJson(JSON.parse(json));
}

/** 从 AppImage 文件尾读取内嵌 blockmap（最后 4 字节大端无符号整数为压缩长度）。 */
export async function readEmbeddedBlockMapFromFile(filePath: string): Promise<{
  blockMap: BlockMap;
  fileSize: number;
  blockMapSize: number;
}> {
  const handle = await open(filePath, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    if (fileSize < 8) throw new Error('AppImage 文件过小，缺少内嵌 blockmap');
    const lengthBuf = Buffer.allocUnsafe(4);
    const lengthRead = await handle.read(lengthBuf, 0, 4, fileSize - 4);
    if (lengthRead.bytesRead !== 4) throw new Error('无法读取 AppImage 尾部 blockmap 长度');
    const blockMapSize = lengthBuf.readUInt32BE(0);
    if (
      blockMapSize <= 0 ||
      blockMapSize > MAX_EMBEDDED_BLOCKMAP_BYTES ||
      blockMapSize + 4 > fileSize
    ) {
      throw new Error(`AppImage 内嵌 blockmap 长度无效：${blockMapSize}`);
    }
    const dataBuf = Buffer.allocUnsafe(blockMapSize);
    const dataRead = await handle.read(dataBuf, 0, blockMapSize, fileSize - 4 - blockMapSize);
    if (dataRead.bytesRead !== blockMapSize) throw new Error('无法完整读取 AppImage 内嵌 blockmap');
    return {
      blockMap: parseEmbeddedBlockMap(dataBuf),
      fileSize,
      blockMapSize,
    };
  } finally {
    await handle.close();
  }
}

/**
 * 从 AppImage 尾部缓冲（至少包含 `blockMapSize + 4` 字节）解析内嵌 blockmap 与原样尾字节。
 */
export function extractEmbeddedBlockMapFromTail(tailWindow: Uint8Array): {
  blockMap: BlockMap;
  tailBytes: Buffer;
} {
  if (tailWindow.byteLength < 8) throw new Error('AppImage 尾部分片不足');
  const buf = Buffer.from(tailWindow.buffer, tailWindow.byteOffset, tailWindow.byteLength);
  const blockMapSize = buf.readUInt32BE(buf.length - 4);
  const tailTotal = blockMapSize + 4;
  if (blockMapSize <= 0 || blockMapSize > MAX_EMBEDDED_BLOCKMAP_BYTES || tailTotal > buf.length) {
    throw new Error(`远端 AppImage 内嵌 blockmap 长度无效：${blockMapSize}`);
  }
  const tailBytes = Buffer.from(buf.subarray(buf.length - tailTotal));
  const blockMap = parseEmbeddedBlockMap(tailBytes.subarray(0, blockMapSize));
  return { blockMap, tailBytes };
}

/**
 * 从旧/新 blockmap 生成严格分区 `[0, expectedTotalSize)` 的差分计划。
 * 若文件尺寸不匹配、无法复用或待下载占比超过阈值，返回 `null` 由调用方切回整包。
 */
export function buildDifferentialPlan(
  oldBlockMap: BlockMap,
  newBlockMap: BlockMap,
  expectedTotalSize: number,
  options?: {
    mergeGapBytes?: number;
    maxDiffRatio?: number;
    maxSpanBytes?: number;
    tailBytes?: Buffer;
  },
): DifferentialPlan | null {
  if (
    oldBlockMap.version !== '2' ||
    newBlockMap.version !== '2' ||
    !Number.isSafeInteger(expectedTotalSize) ||
    expectedTotalSize <= 0
  ) {
    return null;
  }

  const mergeGapBytes = options?.mergeGapBytes ?? DEFAULT_MERGE_GAP_BYTES;
  const maxDiffRatio = options?.maxDiffRatio ?? DEFAULT_MAX_DIFF_RATIO;
  const maxSpanBytes = options?.maxSpanBytes ?? DEFAULT_MAX_SPAN_BYTES;
  const tailBytes = options?.tailBytes;
  const tailLength = tailBytes?.length ?? 0;

  const newFile = newBlockMap.files[0];
  if (!newFile) return null;
  const oldFile =
    oldBlockMap.files.find((item) => item.name === newFile.name) ?? oldBlockMap.files[0];
  if (!oldFile) return null;

  let newContentBytes = 0;
  for (const size of newFile.sizes) newContentBytes += size;
  const coveredEnd = newFile.offset + newContentBytes;
  if (coveredEnd + tailLength !== expectedTotalSize) return null;

  // 索引旧文件的每个块（同校验和保留首次出现的位置，与 electron-builder 一致）。
  const oldByChecksum = new Map<string, { offset: number; size: number }>();
  let oldCursor = oldFile.offset;
  for (let i = 0; i < oldFile.checksums.length; i++) {
    const checksum = oldFile.checksums[i]!;
    const size = oldFile.sizes[i]!;
    if (!oldByChecksum.has(checksum)) {
      oldByChecksum.set(checksum, { offset: oldCursor, size });
    }
    oldCursor += size;
  }

  const rawCopies: CopyOp[] = [];
  const rawSpans: DownloadSpan[] = [];
  const pushSpan = (start: number, end: number) => {
    if (end <= start) return;
    const prev = rawSpans[rawSpans.length - 1];
    if (prev && prev.end === start) prev.end = end;
    else rawSpans.push({ start, end });
  };

  if (newFile.offset > 0) pushSpan(0, newFile.offset);

  let newCursor = newFile.offset;
  for (let i = 0; i < newFile.checksums.length; i++) {
    const checksum = newFile.checksums[i]!;
    const size = newFile.sizes[i]!;
    const match = oldByChecksum.get(checksum);
    if (match && match.size === size) {
      rawCopies.push({
        kind: 'copy',
        oldOffset: match.offset,
        newOffset: newCursor,
        size,
        checksum,
      });
    } else {
      pushSpan(newCursor, newCursor + size);
    }
    newCursor += size;
  }

  if (rawCopies.length === 0) return null;

  // 合并间隔 <= mergeGapBytes 的下载区间，减少加速站 HTTP Range 请求数；
  // 再按 maxSpanBytes 切分超大区间，限制单次内存分配并缩小暂停/断流回退范围。
  const mergedSpans: DownloadSpan[] = [];
  for (const span of rawSpans) {
    const prev = mergedSpans[mergedSpans.length - 1];
    if (prev && span.start - prev.end <= mergeGapBytes) {
      prev.end = span.end;
    } else {
      mergedSpans.push({ start: span.start, end: span.end });
    }
  }
  const downloadSpans: DownloadSpan[] = [];
  for (const span of mergedSpans) {
    if (maxSpanBytes > 0 && span.end - span.start > maxSpanBytes) {
      for (let cursor = span.start; cursor < span.end; cursor += maxSpanBytes) {
        downloadSpans.push({ start: cursor, end: Math.min(span.end, cursor + maxSpanBytes) });
      }
    } else {
      downloadSpans.push(span);
    }
  }

  // 剔除已落入合并下载区间内的拷贝操作，确保 copyOps 与 mergedSpans 严格不重叠。
  const copyOps: CopyOp[] = [];
  let spanIndex = 0;
  for (const copy of rawCopies) {
    while (spanIndex < mergedSpans.length && mergedSpans[spanIndex]!.end <= copy.newOffset) {
      spanIndex++;
    }
    const currentSpan = mergedSpans[spanIndex];
    const coveredByDownload =
      currentSpan !== undefined &&
      copy.newOffset >= currentSpan.start &&
      copy.newOffset + copy.size <= currentSpan.end;
    if (!coveredByDownload) copyOps.push(copy);
  }

  let reusedBytes = 0;
  for (const copy of copyOps) reusedBytes += copy.size;
  let downloadBytes = 0;
  for (const span of downloadSpans) downloadBytes += span.end - span.start;

  if (reusedBytes + downloadBytes + tailLength !== expectedTotalSize) return null;
  if (reusedBytes === 0) return null;
  if (downloadBytes / expectedTotalSize > maxDiffRatio) return null;

  return {
    totalSize: expectedTotalSize,
    copyOps,
    downloadSpans,
    reusedBytes,
    downloadBytes,
    ...(tailBytes ? { tailBytes } : {}),
  };
}

/** 从 `latest-linux*.yml` 原文提取 `blockMapSize`（可选辅助）。 */
export function parseYamlBlockMapSize(yamlText: string): number | null {
  const match = /^\s*blockMapSize:\s*(\d+)\s*$/m.exec(yamlText);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_EMBEDDED_BLOCKMAP_BYTES
    ? value
    : null;
}
