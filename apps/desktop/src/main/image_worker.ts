import { existsSync } from 'node:fs';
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

async function run(request: ImageRequest & { id: number }): Promise<void> {
  let reply: ImageReply;
  try {
    const input = typeof request.input === 'string' ? request.input : Buffer.from(request.input);
    const options = {
      limitInputPixels: request.maxPixels,
      sequentialRead: true,
      animated: false,
    };
    const bmp =
      request.operation !== 'metadata' &&
      Buffer.isBuffer(input) &&
      input[0] === 0x42 &&
      input[1] === 0x4d
        ? decodeBmpPreview(input, request.maxPixels)
        : undefined;
    const image = bmp ? sharp(bmp.pixels, { ...options, raw: bmp.raw }) : sharp(input, options);
    if (request.operation === 'metadata') {
      const { width, height, pageHeight, pages } = await image.metadata();
      reply = { id: request.id, result: { width, height, pageHeight, pages } };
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
    } else {
      // JPEG 与已解码 BMP 不可能是多页动画，跳过额外的 metadata 解析。
      const isJpeg =
        Buffer.isBuffer(input) && input.byteLength >= 2 && input[0] === 0xff && input[1] === 0xd8;
      if (request.preserveAnimation && !bmp && !isJpeg && ((await image.metadata()).pages ?? 1) > 1)
        throw new Error('animated preview');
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
