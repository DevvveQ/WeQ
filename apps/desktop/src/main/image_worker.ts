import { existsSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Sharp from 'sharp';
import { decodeBmpPreview } from './bmp_preview';
import type { ImageReply, ImageRequest } from './image_worker_protocol';
import { PREVIEW_MAX_SIDE, QR_DECODE_MAX_SIDE } from './image_worker_protocol';

// Node 子进程不解析 asar，复用现有解包依赖，不另复制 sharp / @img。
const resources = join(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(
  existsSync(join(resources, 'app.asar'))
    ? join(resources, 'app.asar.unpacked/node_modules/sharp/package.json')
    : import.meta.url,
);
const sharp: typeof Sharp = require('sharp');
sharp.concurrency(1);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const APNG_HEADER_SCAN_BYTES = 64 * 1024;

function parseApngChunkInfo(bytes: Buffer): { pages: number; loop: number } | null {
  if (bytes.byteLength < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    if (type === 'acTL') {
      if (length < 8 || offset + 16 > bytes.byteLength) return null;
      const pages = bytes.readUInt32BE(offset + 8);
      const loop = bytes.readUInt32BE(offset + 12);
      return pages > 1 ? { pages, loop } : null;
    }
    if (type === 'IDAT' || type === 'IEND') return null;
    const next = offset + 12 + length;
    if (next <= offset || next > bytes.byteLength) return null;
    offset = next;
  }
  return null;
}

async function readApngInfo(
  input: Buffer | string,
): Promise<{ pages: number; loop: number } | null> {
  if (Buffer.isBuffer(input)) return parseApngChunkInfo(input);
  const handle = await open(input, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const head = Buffer.alloc(APNG_HEADER_SCAN_BYTES);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return parseApngChunkInfo(head.subarray(0, bytesRead));
  } finally {
    await handle.close().catch(() => {});
  }
}

async function transcodeAnimatedPreview(
  input: Buffer,
  request: Extract<ImageRequest, { operation: 'animatedPreview' }>,
): Promise<Buffer> {
  const meta = await sharp(input, {
    limitInputPixels: request.maxFramePixels,
    sequentialRead: true,
    animated: false,
  }).metadata();
  const width = meta.width ?? 0;
  const frameHeight = meta.pageHeight || meta.height || 0;
  const pages = meta.pages ?? 1;
  if (width <= 0 || frameHeight <= 0 || pages <= 1) {
    throw new Error('not animated input');
  }
  if (meta.format !== 'gif' && meta.format !== 'webp') {
    throw new Error(`unsupported animated format: ${meta.format ?? 'unknown'}`);
  }
  const framePixels = width * frameHeight;
  if (framePixels > request.maxFramePixels || framePixels * pages > request.maxPixels) {
    throw new Error('animated pixel limit');
  }

  const maxFrames = Math.max(2, Math.floor(request.maxFrames));
  const needsSubsample = pages > maxFrames;
  const keptIndices: number[] = [];
  if (needsSubsample) {
    for (let k = 0; k < maxFrames; k++) {
      const idx = Math.min(pages - 1, Math.floor((k * pages) / maxFrames));
      if (keptIndices.length === 0 || keptIndices[keptIndices.length - 1] !== idx) {
        keptIndices.push(idx);
      }
    }
  }
  const keptCount = needsSubsample ? keptIndices.length : pages;

  let scale = Math.min(1, request.maxSide / Math.max(width, frameHeight));
  if (framePixels * keptCount > request.maxOutputPixels) {
    scale = Math.min(scale, Math.sqrt(request.maxOutputPixels / (framePixels * keptCount)));
  }
  if (needsSubsample && framePixels * pages > request.maxIntermediatePixels) {
    scale = Math.min(scale, Math.sqrt(request.maxIntermediatePixels / (framePixels * pages)));
  }
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(frameHeight * scale));
  const quality = request.quality ?? 72;
  const effort = request.effort ?? 1;
  const loop = meta.loop ?? 0;

  let pipeline = sharp(input, {
    animated: true,
    sequentialRead: true,
    limitInputPixels: request.maxPixels,
  });
  if (targetWidth < width || targetHeight < frameHeight) {
    pipeline = pipeline.resize({
      width: targetWidth,
      height: targetHeight,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  if (!needsSubsample) {
    return pipeline
      .webp({
        quality,
        effort,
        loop,
      })
      .toBuffer();
  }

  // 解码缩放后的紧凑帧带并原地压紧抽帧，避免双份 RGBA 缓冲翻倍峰值内存。
  const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const actualFrameHeight = Math.floor(info.height / pages);
  if (actualFrameHeight <= 0 || actualFrameHeight * pages !== info.height) {
    throw new Error('animated frame geometry mismatch');
  }
  const frameStrideBytes = info.width * actualFrameHeight * info.channels;
  const delays = meta.delay;
  const outDelays: number[] = [];
  for (let dstIndex = 0; dstIndex < keptIndices.length; dstIndex++) {
    const srcIndex = keptIndices[dstIndex]!;
    if (dstIndex !== srcIndex) {
      data.copyWithin(
        dstIndex * frameStrideBytes,
        srcIndex * frameStrideBytes,
        (srcIndex + 1) * frameStrideBytes,
      );
    }
    const end = dstIndex + 1 < keptIndices.length ? keptIndices[dstIndex + 1]! : pages;
    let delaySum = 0;
    for (let j = srcIndex; j < end; j++) {
      const rawDelay = delays?.[j];
      delaySum += typeof rawDelay === 'number' && rawDelay > 0 ? rawDelay : 100;
    }
    outDelays.push(Math.max(20, Math.min(65535, Math.round(delaySum))));
  }
  const compact = data.subarray(0, keptCount * frameStrideBytes);
  return sharp(compact, {
    raw: {
      width: info.width,
      height: actualFrameHeight * keptCount,
      channels: info.channels,
      pageHeight: actualFrameHeight,
    },
  })
    .webp({
      quality,
      effort,
      delay: outDelays,
      loop,
    })
    .toBuffer();
}

async function stitchBgraToPng(
  request: Extract<ImageRequest, { operation: 'stitchBgraToPng' }>,
): Promise<Buffer> {
  const { slices, maxPixels } = request;
  if (slices.length === 0) throw new Error('没有可拼接的页面');
  const width = slices[0]!.width;
  if (!Number.isInteger(width) || width <= 0) throw new Error('截图位图尺寸异常');
  const rowBytes = width * 4;
  let totalHeight = 0;
  for (const slice of slices) {
    if (slice.width !== width || !Number.isInteger(slice.height) || slice.height <= 0) {
      throw new Error('各页截图尺寸不一致，无法拼成长图');
    }
    if (slice.data.byteLength !== rowBytes * slice.height) {
      throw new Error('截图位图尺寸异常，无法拼成长图');
    }
    totalHeight += slice.height;
    if (width * totalHeight > maxPixels) throw new Error('拼接图片超过像素上限');
  }

  const rgba = Buffer.allocUnsafe(rowBytes * totalHeight);
  let dst = 0;
  for (const slice of slices) {
    const src = slice.data;
    const bytes = rowBytes * slice.height;
    for (let i = 0; i < bytes; i += 4) {
      rgba[dst] = src[i + 2]!;
      rgba[dst + 1] = src[i + 1]!;
      rgba[dst + 2] = src[i]!;
      rgba[dst + 3] = src[i + 3]!;
      dst += 4;
    }
  }
  return sharp(rgba, {
    raw: {
      width,
      height: totalHeight,
      channels: 4,
      premultiplied: request.premultiplied ?? true,
    },
  })
    .png()
    .toBuffer();
}

async function stitchPngTiles(
  request: Extract<ImageRequest, { operation: 'stitchPngTiles' }>,
): Promise<Buffer> {
  const { tiles, width, height, maxPixels } = request;
  if (tiles.length === 0) throw new Error('聊天长图没有可复制的内容');
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error('聊天长图的截图尺寸不一致');
  }
  if (width * height > maxPixels) throw new Error('拼接图片超过像素上限');
  let totalRows = 0;
  for (const tile of tiles) {
    if (!Number.isInteger(tile.rows) || tile.rows <= 0) {
      throw new Error('聊天长图的截图尺寸不一致');
    }
    totalRows += tile.rows;
  }
  if (totalRows !== height) throw new Error('聊天长图的截图尺寸不一致');

  if (tiles.length === 1) {
    const single = Buffer.from(tiles[0]!.png);
    const meta = await sharp(single, {
      limitInputPixels: maxPixels,
      sequentialRead: true,
      animated: false,
    }).metadata();
    if (meta.width !== width || (meta.height ?? 0) < height) {
      throw new Error('聊天长图的截图尺寸不一致');
    }
    if (meta.height === height) return single;
    return sharp(single, {
      limitInputPixels: maxPixels,
      sequentialRead: true,
      animated: false,
    })
      .extract({ left: 0, top: 0, width, height })
      .png()
      .toBuffer();
  }

  const rowBytes = width * 4;
  const output = Buffer.allocUnsafe(rowBytes * height);
  let offset = 0;
  for (const tile of tiles) {
    const { data, info } = await sharp(Buffer.from(tile.png), {
      limitInputPixels: maxPixels,
      sequentialRead: true,
      animated: false,
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const length = tile.rows * rowBytes;
    if (info.width !== width || info.height < tile.rows || data.length < length) {
      throw new Error('聊天长图的截图尺寸不一致');
    }
    data.copy(output, offset, 0, length);
    offset += length;
  }
  return sharp(output, {
    raw: {
      width,
      height,
      channels: 4,
    },
  })
    .png()
    .toBuffer();
}

async function decodeBmpIfPresent(
  input: Buffer | string,
  maxPixels: number,
): Promise<ReturnType<typeof decodeBmpPreview> | undefined> {
  if (Buffer.isBuffer(input)) {
    return input[0] === 0x42 && input[1] === 0x4d ? decodeBmpPreview(input, maxPixels) : undefined;
  }
  const handle = await open(input, 'r').catch(() => null);
  if (!handle) return undefined;
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    if (bytesRead < 2 || head[0] !== 0x42 || head[1] !== 0x4d) return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
  const bytes = await readFile(input);
  return decodeBmpPreview(bytes, maxPixels);
}

async function run(request: ImageRequest & { id: number }): Promise<void> {
  let reply: ImageReply;
  try {
    if (request.operation === 'stitchBgraToPng') {
      const result = await stitchBgraToPng(request);
      reply = { id: request.id, result };
    } else if (request.operation === 'stitchPngTiles') {
      const result = await stitchPngTiles(request);
      reply = { id: request.id, result };
    } else {
      const input = typeof request.input === 'string' ? request.input : Buffer.from(request.input);
      const options = {
        limitInputPixels: request.maxPixels,
        sequentialRead: true,
        animated: false,
      };
      const bmp =
        request.operation !== 'metadata' && request.operation !== 'animatedPreview'
          ? await decodeBmpIfPresent(input, request.maxPixels)
          : undefined;
      const image = bmp ? sharp(bmp.pixels, { ...options, raw: bmp.raw }) : sharp(input, options);
      if (request.operation === 'metadata') {
        const { width, height, pageHeight, pages, format, delay, loop, orientation } =
          await image.metadata();
        const apng = format === 'png' ? await readApngInfo(input) : null;
        reply = {
          id: request.id,
          result: apng
            ? {
                width,
                height,
                pageHeight: pageHeight || height,
                pages: apng.pages,
                format: 'apng',
                loop: apng.loop,
                orientation,
              }
            : { width, height, pageHeight, pages, format, delay, loop, orientation },
        };
      } else if (request.operation === 'animatedPreview') {
        if (!Buffer.isBuffer(input)) throw new Error('animated preview requires buffer input');
        const result = await transcodeAnimatedPreview(input, request);
        reply = { id: request.id, result };
      } else if (request.operation === 'flashCover') {
        // JPEG 是详情图的格式。文件集封面统一发 PNG，限制尺寸以免超过 1 MB。
        const result = await image
          .rotate()
          .resize({ width: 640, height: 360, fit: 'inside', withoutEnlargement: true })
          .png()
          .toBuffer();
        reply = { id: request.id, result };
      } else if (request.operation === 'rgba') {
        const side = request.maxSide ?? QR_DECODE_MAX_SIDE;
        const { data, info } = await image
          .rotate()
          .flatten({ background: '#ffffff' })
          .resize({
            width: side,
            height: side,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        reply = {
          id: request.id,
          result: { width: info.width, height: info.height, data },
        };
      } else if (request.operation === 'rgb') {
        const { data, info } = await image
          .rotate()
          .flatten({ background: '#ffffff' })
          .toColorspace('srgb')
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        reply = {
          id: request.id,
          result: { width: info.width, height: info.height, data },
        };
      } else if (request.operation === 'resizeFormat') {
        const source =
          !bmp && request.animated
            ? sharp(input, {
                limitInputPixels: request.maxPixels,
                sequentialRead: true,
                animated: true,
              })
            : image;
        const result = await source
          .rotate()
          .resize({
            width: request.maxLongEdge,
            height: request.maxLongEdge,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .toFormat(request.format)
          .toBuffer();
        reply = { id: request.id, result };
      } else if (request.operation === 'videoCover') {
        const result = await image
          .flatten({ background: '#000000' })
          .resize({
            width: request.maxEdge,
            height: request.maxEdge,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .jpeg({ quality: request.quality ?? 80 })
          .toBuffer();
        reply = { id: request.id, result };
      } else if (request.operation === 'squareIconPng') {
        const meta = await image.metadata();
        const rawW = meta.width ?? 0;
        const rawH = meta.pageHeight || meta.height || 0;
        if (rawW <= 0 || rawH <= 0) throw new Error('invalid image dimensions');
        const target = Math.min(rawW, rawH, request.maxSize);
        const result = await image
          .rotate()
          .resize({
            width: target,
            height: target,
            fit: 'cover',
            position: 'centre',
          })
          .png()
          .toBuffer();
        reply = { id: request.id, result };
      } else {
        // JPEG 与已解码 BMP 不可能是多页动画，跳过额外的 metadata 解析。
        const isJpeg =
          Buffer.isBuffer(input) && input.byteLength >= 2 && input[0] === 0xff && input[1] === 0xd8;
        if (request.preserveAnimation && !bmp && !isJpeg) {
          const meta = await image.metadata();
          if ((meta.pages ?? 1) > 1) throw new Error('animated preview');
          if (meta.format === 'png' && Buffer.isBuffer(input) && parseApngChunkInfo(input)) {
            throw new Error('animated preview');
          }
        }
        const result = await image
          .rotate()
          .resize({
            width: PREVIEW_MAX_SIDE,
            height: PREVIEW_MAX_SIDE,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .webp({ quality: 80 })
          .toBuffer();
        reply = { id: request.id, result };
      }
    }
  } catch (error) {
    reply = { id: request.id, error: error instanceof Error ? error.message : String(error) };
  }
  if (process.connected)
    process.send?.(reply, (error) => {
      if (error) process.exit(1);
    });
}

// 允许有限并发，在 libuv 线程池中并行解码与重编码；主进程断开时不遗留后台进程。
const MAX_CONCURRENT = 4;
let active = 0;
const pending: Array<ImageRequest & { id: number }> = [];
function drain(): void {
  while (active < MAX_CONCURRENT && pending.length > 0) {
    const next = pending.shift()!;
    active++;
    void run(next).finally(() => {
      active--;
      drain();
    });
  }
}
process.on('message', (request: ImageRequest & { id: number }) => {
  pending.push(request);
  drain();
});
process.once('disconnect', () => process.exit(0));
