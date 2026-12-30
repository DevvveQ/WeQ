// @vitest-environment node
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeImageBytes, decodeImageDataUrl, decodeImageFile } from '../src/main/ocr/image';
import { setupImageWorker } from './support/image-worker';

const sharp = createRequire(import.meta.url)('sharp') as typeof import('sharp');

setupImageWorker();

describe('本地 OCR 子进程图片解码（无主线程 nativeImage / BGRA→RGB 循环）', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'weq-ocr-decode-'));
  });
  afterAll(async () => rm(root, { recursive: true, force: true }));

  it('从字节、文件路径与 data URL 解出白底 3 通道 RGB，非法数据返回 null', async () => {
    const png = await sharp(Buffer.from([0, 0, 255, 128]), {
      raw: { width: 1, height: 1, channels: 4 },
    })
      .png()
      .toBuffer();

    const fromBytes = await decodeImageBytes(png);
    expect(fromBytes).not.toBeNull();
    expect(fromBytes!.width).toBe(1);
    expect(fromBytes!.height).toBe(1);
    expect(fromBytes!.data.byteLength).toBe(3);
    expect(fromBytes!.data[2]).toBe(255);
    expect(fromBytes!.data[0]).toBeGreaterThanOrEqual(126);

    const filePath = join(root, 'sample.png');
    await writeFile(filePath, png);
    const fromFile = await decodeImageFile(filePath);
    expect(fromFile).not.toBeNull();
    expect(Array.from(fromFile!.data)).toEqual(Array.from(fromBytes!.data));

    const fromDataUrl = await decodeImageDataUrl(`data:image/png;base64,${png.toString('base64')}`);
    expect(fromDataUrl).not.toBeNull();
    expect(Array.from(fromDataUrl!.data)).toEqual(Array.from(fromBytes!.data));

    expect(await decodeImageBytes(Buffer.from('not an image'))).toBeNull();
    expect(await decodeImageDataUrl('https://example.invalid/a.png')).toBeNull();
  });
});
