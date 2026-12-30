// @vitest-environment node
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createImageProcessor } from '../src/main/image_processor';
import { resolveCapturedBitmapSize } from '../src/main/captured_bitmap_size';
import type { ImageMetadata, ImageRgb } from '../src/main/image_worker_protocol';
import { buildImageWorker } from './support/image-worker';

const sharpForFixture = createRequire(import.meta.url)('sharp') as typeof import('sharp');

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'weq-image-isolation-'));
});
afterAll(async () => rm(root, { recursive: true, force: true }));

it('主进程图片入口的依赖闭包不加载 sharp 或 QQ 原生模块', async () => {
  const isolated = await build({
    entryPoints: [
      resolve(__dirname, '../src/main/image_preview.ts'),
      resolve(__dirname, '../src/main/chat_image_response.ts'),
    ],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outdir: join(root, 'main-isolated'),
    write: false,
    metafile: true,
  });
  const isolatedImports = Object.values(isolated.metafile!.outputs).flatMap((output) =>
    output.imports.map((entry) => entry.path),
  );
  expect(isolatedImports).not.toContain('sharp');
  expect(isolatedImports).not.toContain('@weq/native');

  const mediaCallers = await build({
    entryPoints: [
      resolve(__dirname, '../src/main/ai_images.ts'),
      resolve(__dirname, '../src/main/video_cover.ts'),
      resolve(__dirname, '../src/main/ocr/image.ts'),
      resolve(__dirname, '../src/main/message_image.ts'),
      resolve(__dirname, '../src/main/html_shot.ts'),
      resolve(__dirname, '../src/main/analytics_export.ts'),
      resolve(__dirname, '../src/main/host.ts'),
      resolve(__dirname, '../src/main/conversation_notification_icon.ts'),
    ],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outdir: join(root, 'main-callers'),
    write: false,
    metafile: true,
  });
  const callerImports = Object.values(mediaCallers.metafile!.outputs).flatMap((output) =>
    output.imports.map((entry) => entry.path),
  );
  expect(callerImports).not.toContain('sharp');
});

it('实体 worker 从 asar 解包目录加载 sharp 并返回真实图片结果', async () => {
  const resources = join(root, 'Resources');
  const main = join(resources, 'out/main');
  await mkdir(main, { recursive: true });
  const path = await buildImageWorker(main);
  // 移除通用 node_modules 回退，强制走安装包的实体解包路径。
  await rm(join(main, 'node_modules'));
  await writeFile(join(resources, 'app.asar'), 'fixture');
  await mkdir(join(resources, 'app.asar.unpacked/node_modules'), { recursive: true });
  await symlink(
    resolve(__dirname, '../node_modules/sharp'),
    join(resources, 'app.asar.unpacked/node_modules/sharp'),
    'dir',
  );
  const processor = createImageProcessor({ workerPath: path });
  const input = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  try {
    await expect(
      processor.run({ operation: 'metadata', input: Buffer.from('broken image'), maxPixels: 100 }),
    ).rejects.toThrow();
    expect(await processor.run({ operation: 'metadata', input, maxPixels: 100 })).toMatchObject({
      width: 1,
      height: 1,
    });
    expect(
      await processor.run({ operation: 'preview', input, maxPixels: 100, preserveAnimation: true }),
    ).toBeInstanceOf(Buffer);
  } finally {
    processor.close();
  }
});

it('新增的 imageWorker 操作（rgb / resizeFormat / videoCover / stitchBgraToPng / stitchPngTiles / squareIconPng）全部在子进程完成', async () => {
  const dir = join(root, 'new-ops');
  await mkdir(dir, { recursive: true });
  const workerPath = await buildImageWorker(dir);
  const processor = createImageProcessor({ workerPath });
  try {
    // 1. rgb：半透明蓝色压白底 + 灰度图转 3 通道 sRGB
    const transPng = await sharpForFixture(Buffer.from([0, 0, 255, 128]), {
      raw: { width: 1, height: 1, channels: 4 },
    })
      .png()
      .toBuffer();
    const rgb = (await processor.run({
      operation: 'rgb',
      input: transPng,
      maxPixels: 1024,
    })) as ImageRgb;
    expect(rgb.width).toBe(1);
    expect(rgb.height).toBe(1);
    expect(rgb.data.byteLength).toBe(3);
    expect(rgb.data[0]).toBeGreaterThanOrEqual(126);
    expect(rgb.data[1]).toBeGreaterThanOrEqual(126);
    expect(rgb.data[2]).toBe(255);

    const grayPng = await sharpForFixture({
      create: { width: 3, height: 2, channels: 3, background: { r: 80, g: 80, b: 80 } },
    })
      .grayscale()
      .png()
      .toBuffer();
    const grayPath = join(dir, 'gray.png');
    await writeFile(grayPath, grayPng);
    const grayRgb = (await processor.run({
      operation: 'rgb',
      input: grayPath,
      maxPixels: 1024,
    })) as ImageRgb;
    expect(grayRgb.width).toBe(3);
    expect(grayRgb.height).toBe(2);
    expect(grayRgb.data.byteLength).toBe(3 * 2 * 3);

    // 2. resizeFormat：按长边等比缩放并保持目标格式
    const largePng = await sharpForFixture({
      create: {
        width: 400,
        height: 200,
        channels: 4,
        background: { r: 10, g: 20, b: 30, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const resized = (await processor.run({
      operation: 'resizeFormat',
      input: largePng,
      maxPixels: 1_000_000,
      maxLongEdge: 100,
      format: 'png',
    })) as Buffer;
    const resizedMeta = (await processor.run({
      operation: 'metadata',
      input: resized,
      maxPixels: 1_000_000,
    })) as ImageMetadata;
    expect(resizedMeta).toMatchObject({ width: 100, height: 50, format: 'png' });

    // 3. videoCover：黑底压平 + 限制最大边 + JPEG 编码
    const cover = (await processor.run({
      operation: 'videoCover',
      input: largePng,
      maxPixels: 1_000_000,
      maxEdge: 120,
      quality: 80,
    })) as Buffer;
    expect(Array.from(cover.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    const coverMeta = (await processor.run({
      operation: 'metadata',
      input: cover,
      maxPixels: 1_000_000,
    })) as ImageMetadata;
    expect(coverMeta).toMatchObject({ width: 120, height: 60, format: 'jpeg' });

    // 4. stitchBgraToPng：多段预乘 BGRA 竖向拼接为直通 RGBA PNG（保留半透明）
    // slice 1: 2x1 预乘半透明红 (B=0, G=0, R=128, A=128)
    const slice1 = Buffer.from([0, 0, 128, 128, 0, 0, 128, 128]);
    // slice 2: 2x1 不透明绿 (B=0, G=200, R=0, A=255)
    const slice2 = Buffer.from([0, 200, 0, 255, 0, 200, 0, 255]);
    const stitchedBgra = (await processor.run({
      operation: 'stitchBgraToPng',
      slices: [
        { width: 2, height: 1, data: slice1 },
        { width: 2, height: 1, data: slice2 },
      ],
      maxPixels: 1024,
    })) as Buffer;
    const stitchedBgraRaw = await sharpForFixture(stitchedBgra)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(stitchedBgraRaw.info).toMatchObject({ width: 2, height: 2, channels: 4 });
    // 第 1 行反预乘为纯红半透明 (255, 0, 0, 128)，第 2 行为纯绿 (0, 200, 0, 255)
    expect(Array.from(stitchedBgraRaw.data.subarray(0, 4))).toEqual([255, 0, 0, 128]);
    expect(Array.from(stitchedBgraRaw.data.subarray(8, 12))).toEqual([0, 200, 0, 255]);

    // byteLength 与 width*height*4 不一致时必须显式拒绝，避免斜条纹损坏图
    await expect(
      processor.run({
        operation: 'stitchBgraToPng',
        slices: [{ width: 2, height: 1, data: Buffer.alloc(12) }],
        maxPixels: 1024,
      }),
    ).rejects.toThrow('截图位图尺寸异常');

    // 5. stitchPngTiles：多段 PNG 裁行拼接
    const tile1 = await sharpForFixture({
      create: { width: 4, height: 3, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const tile2 = await sharpForFixture({
      create: { width: 4, height: 3, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const stitchedTiles = (await processor.run({
      operation: 'stitchPngTiles',
      tiles: [
        { png: tile1, rows: 2 },
        { png: tile2, rows: 2 },
      ],
      width: 4,
      height: 4,
      maxPixels: 1024,
    })) as Buffer;
    const stitchedTilesRaw = await sharpForFixture(stitchedTiles)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(stitchedTilesRaw.info).toMatchObject({ width: 4, height: 4, channels: 4 });
    expect(Array.from(stitchedTilesRaw.data.subarray(0, 4))).toEqual([255, 0, 0, 255]);
    expect(Array.from(stitchedTilesRaw.data.subarray(4 * 2 * 4, 4 * 2 * 4 + 4))).toEqual([
      0, 0, 255, 255,
    ]);

    // 6. squareIconPng：居中裁方并限制上限，小图不放大
    const bigIcon = (await processor.run({
      operation: 'squareIconPng',
      input: largePng,
      maxPixels: 1_000_000,
      maxSize: 192,
    })) as Buffer;
    expect(
      await processor.run({ operation: 'metadata', input: bigIcon, maxPixels: 1_000_000 }),
    ).toMatchObject({ width: 192, height: 192, format: 'png' });

    const smallPng = await sharpForFixture({
      create: {
        width: 100,
        height: 80,
        channels: 4,
        background: { r: 50, g: 60, b: 70, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const smallIcon = (await processor.run({
      operation: 'squareIconPng',
      input: smallPng,
      maxPixels: 1_000_000,
      maxSize: 192,
    })) as Buffer;
    expect(
      await processor.run({ operation: 'metadata', input: smallIcon, maxPixels: 1_000_000 }),
    ).toMatchObject({ width: 80, height: 80, format: 'png' });
  } finally {
    processor.close();
  }
});

it('分数 DPI 截图位图可精确反推物理尺寸，无法匹配时返回 null 避免斜条纹', () => {
  // 840×101 DIP @ 1.25x -> 物理像素 1050×126
  const fractionalBytes = 1050 * 126 * 4;
  expect(
    resolveCapturedBitmapSize(
      { getSize: () => ({ width: 840, height: 101 }), getScaleFactors: () => [1.25] },
      fractionalBytes,
    ),
  ).toEqual({ width: 1050, height: 126 });

  // 即使无 getScaleFactors 也可通过精确因子搜索命中 1050×126
  expect(
    resolveCapturedBitmapSize({ getSize: () => ({ width: 840, height: 101 }) }, fractionalBytes),
  ).toEqual({ width: 1050, height: 126 });

  // 多段长图尾段按首段 preferredWidth 一致对齐
  expect(
    resolveCapturedBitmapSize(
      { getSize: () => ({ width: 840, height: 37 }), getScaleFactors: () => [1.25] },
      1050 * 46 * 4,
      1050,
    ),
  ).toEqual({ width: 1050, height: 46 });

  // 无法精确整除时返回 null，由调用方安全回退 toPNG / 报错
  expect(
    resolveCapturedBitmapSize(
      { getSize: () => ({ width: 840, height: 101 }) },
      fractionalBytes + 4,
    ),
  ).toBeNull();
});

it('复用进程，失败不污染后续请求；崩溃、超时及空闲退出后可重新启动', async () => {
  const path = join(root, 'lifecycle.mjs');
  await writeFile(
    path,
    `
process.on('message', (request) => {
  if (request.input === 'crash') process.exit(2);
  else if (request.input !== 'hang') process.send({ id: request.id, result: { width: process.pid } });
});
process.once('disconnect', () => process.exit(0));
`,
  );
  const processor = createImageProcessor({ workerPath: path, timeoutMs: 2000, idleMs: 100 });
  const run = (input = 'ok') => processor.run({ operation: 'metadata', input, maxPixels: 100 });
  try {
    const first = await run();
    expect(await run()).toEqual(first);
    const crashed = run('crash');
    const queued = run('hang');
    await Promise.all([
      expect(crashed).rejects.toThrow('图片处理进程'),
      expect(queued).rejects.toThrow('图片处理进程'),
    ]);
    expect(await run()).not.toEqual(first);
    await expect(run('hang')).rejects.toThrow('图片处理超时');
    const restarted = await run();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await run()).not.toEqual(restarted);
  } finally {
    processor.close();
  }
}, 10_000);

it('在途请求有容量上限，关闭时全部结算', async () => {
  const path = join(root, 'capacity.mjs');
  await writeFile(
    path,
    "process.on('message', () => {}); process.once('disconnect', () => process.exit(0));",
  );
  const processor = createImageProcessor({ workerPath: path });
  const results = Array.from({ length: 128 }, () =>
    processor
      .run({ operation: 'metadata', input: 'hang', maxPixels: 100 })
      .catch((error: Error) => error.message),
  );
  try {
    await expect(
      processor.run({ operation: 'metadata', input: 'overflow', maxPixels: 100 }),
    ).rejects.toThrow('preview capacity');
  } finally {
    processor.close();
  }
  expect(await Promise.all(results)).toEqual(Array(128).fill('图片处理进程已关闭'));
});

it('父进程自然退出后图片 worker 不留在后台', async () => {
  const dir = join(root, 'parent');
  await mkdir(dir);
  await buildImageWorker(dir);
  const parent = join(dir, 'parent.mjs');
  await build({
    stdin: {
      contents: `import { imageMetadata } from ${JSON.stringify(resolve(__dirname, '../src/main/image_processor.ts'))};
await imageMetadata(Buffer.from('not an image'), 100).catch(() => {});`,
      resolveDir: __dirname,
    },
    outfile: parent,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  });
  const child = fork(parent, [], {
    execArgv: [],
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  try {
    expect(
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('父进程未自然退出')), 3000);
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      }),
    ).toBe(0);
  } finally {
    child.kill();
  }
});
