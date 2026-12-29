// @vitest-environment node
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  ANIMATED_HEADER,
  ANIMATED_LIMITS,
  ANIMATED_TIER_HEADER,
  chatImageResponse,
  isAnimatedWebpBuffer,
  planAnimatedDelivery,
  pruneDiskThumbCache,
} from '../src/main/chat_image_response';
import { imageProcessor, imageThumbnail } from '../src/main/image_processor';
import {
  ANIMATED_PREVIEW_MAX_SIDE,
  ANIMATED_TARGET_MAX_FRAMES,
  PREVIEW_MAX_SIDE,
} from '../src/main/image_preview';
import { setupImageWorker } from './support/image-worker';

setupImageWorker();

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function makeBmp(width: number, height: number, pixelBytes: 3 | 4, topDown: boolean) {
  const rowBytes = Math.ceil((width * pixelBytes) / 4) * 4;
  const bmp = Buffer.alloc(54 + rowBytes * height);
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(topDown ? -height : height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(pixelBytes * 8, 28);
  bmp.writeUInt32LE(rowBytes * height, 34);
  for (let row = 0; row < height; row++) {
    const red = topDown ? row < height / 2 : row >= height / 2;
    const channel = red ? 2 : 0;
    for (let col = 0; col < width; col++)
      bmp[54 + row * rowBytes + col * pixelBytes + channel] = 255;
  }
  return bmp;
}

it.each([
  { bitDepth: 24, pixelBytes: 3, topDown: false },
  { bitDepth: 32, pixelBytes: 4, topDown: true },
] as const)(
  '为 $bitDepth 位 BMP 生成方向和颜色正确的气泡缩略图',
  async ({ pixelBytes, topDown }) => {
    const root = await mkdtemp(join(tmpdir(), 'weq-chat-bmp-'));
    roots.push(root);
    const path = join(root, 'chatpic.bmp');
    const width = 289;
    const height = 600;
    await writeFile(path, makeBmp(width, height, pixelBytes, topDown));

    const response = await chatImageResponse(path);
    expect(response.headers.get('Content-Type')).toBe('image/webp');
    const { data, info } = await sharp(Buffer.from(await response.arrayBuffer()))
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.height).toBe(PREVIEW_MAX_SIDE);
    expect(info.width).toBe(Math.round((width * PREVIEW_MAX_SIDE) / height));
    expect(info.channels).toBe(3);
    const top = (Math.floor(info.height / 4) * info.width + 2) * info.channels;
    const bottom = (Math.floor((info.height * 3) / 4) * info.width + 2) * info.channels;
    expect(data[top]).toBeGreaterThan(240);
    expect(data[top + 2]).toBeLessThan(15);
    expect(data[bottom]).toBeLessThan(15);
    expect(data[bottom + 2]).toBeGreaterThan(240);
  },
);

it('BMP 同样限制像素数，像素数据截断时保留占位图', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-bmp-invalid-'));
  roots.push(root);
  const path = join(root, 'truncated.bmp');
  const bmp = makeBmp(9, 8, 3, false);
  await expect(imageThumbnail(bmp, 71, true)).rejects.toThrow('BMP pixel limit');

  await writeFile(path, bmp.subarray(0, -1));
  const response = await chatImageResponse(path);
  expect(response.headers.get('Content-Type')).toContain('image/svg+xml');
});

it('本地大图的气泡响应是真实小图，原文件不改写，来源失效拒绝响应', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-preview-'));
  roots.push(root);
  const path = join(root, 'image.png');
  const input = await sharp({
    create: { width: 2000, height: 1000, channels: 3, background: '#ff0000' },
  })
    .png()
    .toBuffer();
  await writeFile(path, input);
  const response = await chatImageResponse(path);
  expect(response.headers.get('Content-Type')).toBe('image/webp');
  const metadata = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
  expect(metadata.width).toBe(PREVIEW_MAX_SIDE);
  expect(metadata.height).toBe(PREVIEW_MAX_SIDE / 2);
  expect((await sharp(path).metadata()).width).toBe(2000);
  await expect(
    chatImageResponse(path, undefined, () => {
      throw new Error('来源已切换');
    }),
  ).rejects.toThrow('来源已切换');
});

it('像素超限或坏图不会直接回退成原图，聊天仍有可点击占位', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-oversize-'));
  roots.push(root);
  const path = join(root, 'oversized.png');
  const oversized = await sharp({
    create: { width: 6000, height: 6000, channels: 3, background: '#ff0000' },
  })
    .png()
    .toBuffer();
  await writeFile(path, oversized);
  const response = await chatImageResponse(path);
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toContain('image/svg+xml');
  expect(await response.text()).toContain('点击查看原图');

  const broken = join(root, 'broken.png');
  await writeFile(broken, Buffer.from('not an image'));
  const invalid = await chatImageResponse(broken);
  expect(invalid.headers.get('Content-Type')).toContain('image/svg+xml');
});

it('多帧 GIF 仍返回动画，不能被小图优化变成静态首帧', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-animation-'));
  roots.push(root);
  const path = join(root, 'animation.gif');
  const pixels = Buffer.alloc(4 * 8 * 3);
  for (let index = 0; index < 32; index++) pixels[index * 3 + (index < 16 ? 0 : 2)] = 255;
  const input = await sharp(pixels, { raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } })
    .gif({ delay: [100, 100] })
    .toBuffer();
  expect((await sharp(input).metadata()).pages).toBe(2);
  await writeFile(path, input);
  const response = await chatImageResponse(path);
  const output = Buffer.from(await response.arrayBuffer());
  expect(output).toEqual(input);
  expect((await sharp(output).metadata()).pages).toBe(2);
});

async function makeGif(pages: number, width = 8, height = 8, delay = 30): Promise<Buffer> {
  const frameBytes = width * height * 3;
  const pixels = Buffer.alloc(frameBytes * pages);
  for (let frame = 0; frame < pages; frame++) {
    const start = frame * frameBytes;
    const color =
      frame === 0
        ? Buffer.from([255, 0, 0])
        : Buffer.from([(frame * 37 + 20) % 255, (frame * 71 + 40) % 255, (frame * 113 + 60) % 255]);
    pixels.fill(color, start, start + frameBytes);
  }
  return sharp(pixels, { raw: { width, height: height * pages, channels: 3, pageHeight: height } })
    .gif({ delay: Array(pages).fill(delay) })
    .toBuffer();
}

async function makeAnimatedWebp(
  pages: number,
  width = 16,
  height = 16,
  delay = 40,
): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * pages * 3);
  for (let frame = 0; frame < pages; frame++) {
    const r = (frame * 41 + 15) % 255;
    const g = (frame * 83 + 30) % 255;
    const b = (frame * 127 + 45) % 255;
    for (let pixel = 0; pixel < width * height; pixel++) {
      const offset = (frame * width * height + pixel) * 3;
      pixels[offset] = r;
      pixels[offset + 1] = g;
      pixels[offset + 2] = b;
    }
  }
  return sharp(pixels, { raw: { width, height: height * pages, channels: 3, pageHeight: height } })
    .webp({ delay: Array(pages).fill(delay), effort: 0 })
    .toBuffer();
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

async function makeSyntheticApng(width: number, height: number, pages: number): Promise<Buffer> {
  const basePng = await sharp({
    create: { width, height, channels: 3, background: '#ff2244' },
  })
    .png()
    .toBuffer();
  // 在 IHDR 之后、IDAT 之前插入合法的 acTL 块声明多帧 APNG。
  const ihdrLen = basePng.readUInt32BE(8);
  const insertAt = 8 + 12 + ihdrLen;
  const actlData = Buffer.alloc(8);
  actlData.writeUInt32BE(pages, 0);
  actlData.writeUInt32BE(0, 4);
  return Buffer.concat([
    basePng.subarray(0, insertAt),
    pngChunk('acTL', actlData),
    basePng.subarray(insertAt),
  ]);
}

async function waitForCachedWebp(dir: string): Promise<string[]> {
  for (let i = 0; i < 60; i++) {
    try {
      const files = (await readdir(dir)).filter((name) => name.endsWith('.webp'));
      if (files.length > 0) return files;
    } catch {
      // 目录或后台落盘可能尚未完成。
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return [];
}

it('120 帧小 GIF 按总像素预算保留动画并标记直通头，省流量仍只解首帧', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-animation-budget-'));
  roots.push(root);
  const path = join(root, '0123456789abcdef0123456789abcdef01234567');
  const input = await makeGif(120, 32, 32);
  await writeFile(path, input);
  const full = await chatImageResponse(path);
  expect(full.headers.get('Content-Type')).toBe('image/gif');
  expect(full.headers.get(ANIMATED_HEADER)).toBe('1');
  expect(full.headers.get(ANIMATED_TIER_HEADER)).toBe('direct');
  expect(Buffer.from(await full.arrayBuffer())).toEqual(input);

  const reduced = await chatImageResponse(path, undefined, undefined, true);
  expect(reduced.headers.get('Content-Type')).toBe('image/webp');
  expect(reduced.headers.get(ANIMATED_HEADER)).toBeNull();
  const output = await sharp(Buffer.from(await reduced.arrayBuffer())).metadata();
  expect(output.pages ?? 1).toBe(1);
});

it('超过 256 帧的长 GIF 转码为抽帧动图 WebP 并持久化，不再一刀切冻成首帧', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-animation-long-'));
  roots.push(root);
  const path = join(root, 'long-animation.gif');
  const cacheDir = join(root, 'thumbs');
  const input = await makeGif(300, 16, 16, 30);
  await writeFile(path, input);

  const first = await chatImageResponse(
    path,
    undefined,
    undefined,
    false,
    'account',
    false,
    cacheDir,
  );
  expect(first.headers.get('Content-Type')).toBe('image/webp');
  expect(first.headers.get(ANIMATED_HEADER)).toBe('1');
  expect(first.headers.get(ANIMATED_TIER_HEADER)).toBe('transcoded');
  const bytes = Buffer.from(await first.arrayBuffer());
  expect(isAnimatedWebpBuffer(bytes)).toBe(true);
  const metadata = await sharp(bytes).metadata();
  expect(metadata.pages).toBeGreaterThan(1);
  expect(metadata.pages).toBeLessThanOrEqual(ANIMATED_TARGET_MAX_FRAMES);
  expect(metadata.width).toBe(16);
  const totalDelay = (metadata.delay ?? []).reduce((acc, value) => acc + value, 0);
  expect(totalDelay).toBeGreaterThanOrEqual(300 * 30 - 300);
  expect(totalDelay).toBeLessThanOrEqual(300 * 30 + 300);

  // 磁盘缓存命中二次请求时，直接复用字节且保留动画响应头。
  expect(await waitForCachedWebp(cacheDir)).toHaveLength(1);
  const second = await chatImageResponse(
    path,
    undefined,
    undefined,
    false,
    'account',
    false,
    cacheDir,
  );
  expect(second.headers.get(ANIMATED_HEADER)).toBe('1');
  expect(second.headers.get(ANIMATED_TIER_HEADER)).toBe('transcoded');
  expect(Buffer.from(await second.arrayBuffer())).toEqual(bytes);

  // 省流量 / 静态首帧模式（reduced=true）仍独立返回静态首帧并分键落盘。
  const poster = await chatImageResponse(
    path,
    undefined,
    undefined,
    true,
    'account',
    false,
    cacheDir,
  );
  expect(poster.headers.get('Content-Type')).toBe('image/webp');
  expect(poster.headers.get(ANIMATED_HEADER)).toBeNull();
  const posterMeta = await sharp(Buffer.from(await poster.arrayBuffer())).metadata();
  expect(posterMeta.pages ?? 1).toBe(1);
});

it('高总像素（>32M）动图自动缩放并保留多帧动画，输出尺寸与总像素受控', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-animation-high-pixels-'));
  roots.push(root);
  const path = join(root, 'high-pixels.gif');
  // 1024×768 × 45 帧 = 35.39M 总像素，超过 32M 直通预算但在硬安全护栏内。
  const input = await makeGif(45, 1024, 768, 40);
  await writeFile(path, input);

  const response = await chatImageResponse(path);
  expect(response.headers.get('Content-Type')).toBe('image/webp');
  expect(response.headers.get(ANIMATED_HEADER)).toBe('1');
  expect(response.headers.get(ANIMATED_TIER_HEADER)).toBe('transcoded');
  const bytes = Buffer.from(await response.arrayBuffer());
  const meta = await sharp(bytes).metadata();
  expect(meta.pages).toBe(45);
  expect(meta.width).toBeLessThanOrEqual(ANIMATED_PREVIEW_MAX_SIDE);
  expect(meta.pageHeight || meta.height || 0).toBeLessThanOrEqual(ANIMATED_PREVIEW_MAX_SIDE);
  expect(
    (meta.width ?? 0) * (meta.pageHeight || meta.height || 0) * (meta.pages ?? 1),
  ).toBeLessThanOrEqual(24 * 1024 * 1024);
}, 15_000);

it('超过 256 帧的动图 WebP 同样转为抽帧轻量动图 WebP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-animated-webp-'));
  roots.push(root);
  const path = join(root, 'long-animation.webp');
  const input = await makeAnimatedWebp(280, 24, 24, 35);
  await writeFile(path, input);

  const response = await chatImageResponse(path);
  expect(response.headers.get('Content-Type')).toBe('image/webp');
  expect(response.headers.get(ANIMATED_HEADER)).toBe('1');
  expect(response.headers.get(ANIMATED_TIER_HEADER)).toBe('transcoded');
  const meta = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
  expect(meta.pages).toBeGreaterThan(1);
  expect(meta.pages).toBeLessThanOrEqual(ANIMATED_TARGET_MAX_FRAMES);
});

it('多帧 APNG 不会被静默压扁为静态图：安全边界内流式返回，超限时降级首帧', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-apng-'));
  roots.push(root);
  const safePath = join(root, 'safe-apng.png');
  // 300 帧 > 256 帧直通上限，但单帧 32×32 总像素 307K << 64M APNG 流式安全上限。
  const safeApng = await makeSyntheticApng(32, 32, 300);
  await writeFile(safePath, safeApng);

  const streamed = await chatImageResponse(safePath);
  expect(streamed.headers.get('Content-Type')).toBe('image/png');
  expect(streamed.headers.get(ANIMATED_HEADER)).toBe('1');
  expect(streamed.headers.get(ANIMATED_TIER_HEADER)).toBe('stream');
  expect(Buffer.from(await streamed.arrayBuffer())).toEqual(safeApng);

  // 超出 APNG 安全总像素上限（>64M）时，退回静态首帧 WebP 防止解压炸弹。
  const bombPath = join(root, 'oversized-apng.png');
  const bombApng = await makeSyntheticApng(512, 512, 300); // 78.6M > 64M
  await writeFile(bombPath, bombApng);
  const frozen = await chatImageResponse(bombPath);
  expect(frozen.headers.get('Content-Type')).toBe('image/webp');
  expect(frozen.headers.get(ANIMATED_HEADER)).toBeNull();
  expect((await sharp(Buffer.from(await frozen.arrayBuffer())).metadata()).pages ?? 1).toBe(1);
});

it.each([
  {
    label: '超过硬帧数上限（解压炸弹）',
    width: 64,
    height: 64,
    pages: ANIMATED_LIMITS.hardMaxFrames + 1,
  },
  { label: '超过硬总像素上限（解压炸弹）', width: 2000, height: 2000, pages: 200 },
  { label: '超过硬单帧像素上限（解压炸弹）', width: 5000, height: 5000, pages: 4 },
])('$label 时触发硬安全护栏并退回静态首帧', async ({ width, height, pages }) => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-animation-bomb-'));
  roots.push(root);
  const path = join(root, 'bomb.gif');
  await writeFile(path, await makeGif(8, 16, 16));
  const realRun = imageProcessor.run;
  const spy = vi
    .spyOn(imageProcessor, 'run')
    .mockImplementation((request) =>
      request.operation === 'metadata'
        ? Promise.resolve({ width, height, pages, format: 'gif' })
        : realRun(request),
    );
  try {
    const response = await chatImageResponse(path);
    expect(response.headers.get('Content-Type')).toBe('image/webp');
    expect(response.headers.get(ANIMATED_HEADER)).toBeNull();
    expect((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).pages ?? 1).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

it('planAnimatedDelivery 准确区分直通、轻量转码、APNG 流式与解压炸弹降级边界', () => {
  expect(
    planAnimatedDelivery({
      fileBytes: 512_000,
      width: 200,
      height: 200,
      pages: 120,
      format: 'gif',
    }),
  ).toEqual({ kind: 'direct' });
  expect(
    planAnimatedDelivery({
      fileBytes: 512_000,
      width: 200,
      height: 200,
      pages: 300,
      format: 'gif',
    }),
  ).toEqual({ kind: 'transcode' });
  expect(
    planAnimatedDelivery({
      fileBytes: 512_000,
      width: 500,
      height: 300,
      pages: 240,
      format: 'webp',
    }),
  ).toEqual({ kind: 'transcode' });
  expect(
    planAnimatedDelivery({
      fileBytes: 512_000,
      width: 128,
      height: 128,
      pages: 400,
      format: 'apng',
    }),
  ).toEqual({ kind: 'stream' });
  expect(
    planAnimatedDelivery({ fileBytes: 512_000, width: 64, height: 64, pages: 3000, format: 'gif' }),
  ).toEqual({ kind: 'static' });
  expect(
    planAnimatedDelivery({
      fileBytes: 512_000,
      width: 4096,
      height: 4096,
      pages: 60,
      format: 'gif',
    }),
  ).toEqual({ kind: 'static' });
  expect(
    planAnimatedDelivery({ fileBytes: 512_000, width: 0, height: 100, pages: 10, format: 'gif' }),
  ).toEqual({ kind: 'static' });
});

it('磁盘缓存清理按 mtime 优先淘汰旧条目，并遵守数量与字节上限且不误删非 webp 文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-cache-prune-'));
  roots.push(root);
  const keepOther = join(root, 'README.txt');
  await writeFile(keepOther, 'keep');
  const baseTime = Date.now() / 1000 - 100;
  for (let i = 0; i < 4; i++) {
    const file = join(root, `entry-${i}.webp`);
    await writeFile(file, Buffer.alloc(1024, i));
    await utimes(file, baseTime + i * 10, baseTime + i * 10);
  }
  await pruneDiskThumbCache(root, { maxEntries: 2, maxBytes: 2048 });
  const remaining = (await readdir(root)).sort();
  expect(remaining).toEqual(['README.txt', 'entry-2.webp', 'entry-3.webp']);
});

it('传入磁盘缓存目录时持久化缩略图并在二次请求直接复用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-chat-disk-cache-'));
  roots.push(root);
  const path = join(root, 'photo.jpg');
  const cacheDir = join(root, 'thumbs');
  const input = await sharp({
    create: { width: 1200, height: 800, channels: 3, background: '#336699' },
  })
    .jpeg()
    .toBuffer();
  await writeFile(path, input);

  const first = await chatImageResponse(
    path,
    undefined,
    undefined,
    false,
    undefined,
    false,
    cacheDir,
  );
  expect(first.headers.get('Content-Type')).toBe('image/webp');
  const firstBytes = Buffer.from(await first.arrayBuffer());

  // 等待后台落盘完成。
  const { readdir } = await import('node:fs/promises');
  let cachedFiles: string[] = [];
  for (let i = 0; i < 40; i++) {
    try {
      cachedFiles = (await readdir(cacheDir)).filter((name) => name.endsWith('.webp'));
      if (cachedFiles.length > 0) break;
    } catch {
      // 目录尚未创建。
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(cachedFiles.length).toBe(1);

  const second = await chatImageResponse(
    path,
    undefined,
    undefined,
    false,
    undefined,
    false,
    cacheDir,
  );
  expect(second.headers.get('Content-Type')).toBe('image/webp');
  expect(Buffer.from(await second.arrayBuffer())).toEqual(firstBytes);
});
