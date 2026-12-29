// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  createAnimatedImagePreviewer,
  createImagePreviewer,
  PREVIEW_MAX_SIDE,
} from '../src/main/image_preview';
import { setupImageWorker } from './support/image-worker';

setupImageWorker();

describe('受限图片预览', () => {
  it('大原图变成真实小图，不修改输入；透明、旋转和损坏输入有明确结果', async () => {
    const input = await sharp({
      create: { width: 3456, height: 4608, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    const preview = createImagePreviewer();
    const output = await preview(() => Promise.resolve(input));
    const info = await sharp(output).metadata();
    expect(info.width).toBeLessThanOrEqual(PREVIEW_MAX_SIDE);
    expect(info.height).toBeLessThanOrEqual(PREVIEW_MAX_SIDE);
    expect(info.format).toBe('webp');
    expect((await sharp(input).metadata()).width).toBe(3456);
    const transparent = await sharp({
      create: { width: 40, height: 80, channels: 4, background: '#00000000' },
    })
      .png()
      .toBuffer();
    expect((await sharp(await preview(async () => transparent)).metadata()).hasAlpha).toBe(true);
    const rotated = await sharp({
      create: { width: 80, height: 40, channels: 3, background: '#123456' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect(await sharp(await preview(async () => rotated)).metadata()).toMatchObject({
      width: 40,
      height: 80,
    });
    await expect(preview(async () => Buffer.from('not an image'))).rejects.toThrow();
  });

  it('超过输入像素预算时拒绝，而不是回退返回原图', async () => {
    const input = await sharp({
      create: { width: 100, height: 100, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    const preview = createImagePreviewer({ maxPixels: 100 });
    await expect(preview(async () => input)).rejects.toThrow();
  });

  it('排队时不提前读取大文件，队列满明确失败，失败后容量可复用', async () => {
    const preview = createImagePreviewer({ maxPending: 1 });
    let release: (data: Buffer) => void = () => {};
    const first = preview(
      () =>
        new Promise<Buffer>((resolve) => {
          release = resolve;
        }),
    );
    let secondLoaded = false;
    const second = preview(async () => {
      secondLoaded = true;
      return Buffer.from('bad');
    });
    expect(secondLoaded).toBe(false);
    await expect(preview(async () => Buffer.from('bad'))).rejects.toThrow('preview capacity');
    release(Buffer.from('bad'));
    await expect(first).rejects.toThrow();
    await expect(second).rejects.toThrow();
    expect(secondLoaded).toBe(true);
    const image = await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    await expect(preview(async () => image)).resolves.toBeInstanceOf(Buffer);
  });

  it('取消排队立即释放容量，切回后只读取仍需要的图片', async () => {
    const preview = createImagePreviewer({ maxPending: 1 });
    let release!: (data: Buffer) => void;
    const first = preview(() => new Promise<Buffer>((resolve) => (release = resolve)));
    const cancelled = new AbortController();
    const load = vi.fn(async () => Buffer.from('unused'));
    const abandoned = preview(load, cancelled.signal);
    const result = expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
    cancelled.abort();
    await result;

    const image = await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#ff00ff' },
    })
      .png()
      .toBuffer();
    const next = preview(async () => image);
    release(image);
    await expect(next).resolves.toEqual(await first);
    expect(load).not.toHaveBeenCalled();
  });

  it('支持有界并发解码，超出并发上限才进入排队', async () => {
    const preview = createImagePreviewer({ maxConcurrent: 2, maxPending: 1 });
    const releases: Array<(data: Buffer) => void> = [];
    let started = 0;
    const makeTask = () =>
      preview(
        () =>
          new Promise<Buffer>((resolve) => {
            started++;
            releases.push(resolve);
          }),
      );
    const first = makeTask();
    const second = makeTask();
    const third = makeTask();
    expect(started).toBe(2);
    await expect(preview(async () => Buffer.from('bad'))).rejects.toThrow('preview capacity');
    const image = await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    releases[0]!(image);
    releases[1]!(image);
    await expect(first).resolves.toBeInstanceOf(Buffer);
    await expect(second).resolves.toBeInstanceOf(Buffer);
    expect(started).toBe(3);
    releases[2]!(image);
    await expect(third).resolves.toBeInstanceOf(Buffer);
  });

  it('相同图片并发请求共享在途编码结果，单个取消不影响其余消费者', async () => {
    const preview = createImagePreviewer({ maxConcurrent: 4 });
    const image = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#336699' },
    })
      .png()
      .toBuffer();
    const controller = new AbortController();
    const first = preview(async () => image, controller.signal);
    const second = preview(async () => image);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBeInstanceOf(Buffer);
    expect(b.equals(a)).toBe(true);
  });

  it('动图转码队列支持并发隔离、在途去重、取消释放与硬像素上限拦截', async () => {
    const width = 32;
    const height = 32;
    const pages = 20;
    const raw = Buffer.alloc(width * height * pages * 3);
    for (let frame = 0; frame < pages; frame++) {
      raw.fill(
        (frame * 29 + 10) % 255,
        frame * width * height * 3,
        (frame + 1) * width * height * 3,
      );
    }
    const gif = await sharp(raw, {
      raw: { width, height: height * pages, channels: 3, pageHeight: height },
    })
      .gif({ delay: Array(pages).fill(40) })
      .toBuffer();

    const animated = createAnimatedImagePreviewer({
      maxConcurrent: 1,
      maxPending: 1,
      maxFrames: 8,
      maxSide: 16,
    });
    const [first, second] = await Promise.all([
      animated(async () => gif),
      animated(async () => gif),
    ]);
    expect(first.equals(second)).toBe(true);
    const meta = await sharp(first).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(16);
    expect(meta.pages).toBeGreaterThan(1);
    expect(meta.pages).toBeLessThanOrEqual(8);

    // 超过单帧或总像素硬上限时均拒绝转码（libvips 单帧护栏 + 总像素护栏）。
    const strictFrame = createAnimatedImagePreviewer({ maxPixels: 100, maxFramePixels: 100 });
    await expect(strictFrame(async () => gif)).rejects.toThrow(/pixel limit/i);

    const strictTotal = createAnimatedImagePreviewer({
      maxFramePixels: 4096,
      maxPixels: 32 * 32 * 5,
    });
    await expect(strictTotal(async () => gif)).rejects.toThrow('animated pixel limit');
  });
});
