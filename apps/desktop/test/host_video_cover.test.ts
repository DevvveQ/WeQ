// @vitest-environment node
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as imageProcessor from '../src/main/image_processor';
import { extractHostVideoCover } from '../src/main/video_cover';

const execFileAsync = promisify(execFile);
const FAKE_JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10);
const FAKE_PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00);

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'weq-host-cover-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('extractHostVideoCover', () => {
  it('忽略空值与 HTTP 地址', async () => {
    const execBuffer = vi.fn();
    expect(await extractHostVideoCover({ source: '' }, { execBuffer })).toBeNull();
    expect(
      await extractHostVideoCover({ source: 'https://example.com/a.mp4' }, { execBuffer }),
    ).toBeNull();
    expect(await extractHostVideoCover({ source: new Uint8Array(0) }, { execBuffer })).toBeNull();
    expect(execBuffer).not.toHaveBeenCalled();
  });

  it('macOS 上 ffmpeg 不在默认 PATH 时回退 Homebrew 路径', async () => {
    const dir = await makeTempDir();
    const video = join(dir, 'clip.mov');
    await writeFile(video, Buffer.from('fake-video'));
    const calls: string[] = [];
    const cover = await extractHostVideoCover(
      { source: video, fileName: 'clip.mov' },
      {
        platform: 'darwin',
        execBuffer: async (cmd) => {
          calls.push(cmd);
          if (cmd === 'ffmpeg') throw Object.assign(new Error('not found'), { code: 'ENOENT' });
          return FAKE_JPEG;
        },
      },
    );
    expect(cover).toEqual(FAKE_JPEG);
    expect(calls).toEqual(['ffmpeg', '/opt/homebrew/bin/ffmpeg']);
  });

  it('macOS 上无 ffmpeg 时为无扩展名文件补硬链并走 qlmanage，转码失败时保留 PNG', async () => {
    const dir = await makeTempDir();
    const raw = join(dir, 'media');
    await writeFile(raw, Buffer.from('fake-video'));
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const convertPngToJpeg = vi.fn().mockRejectedValueOnce(new Error('sharp unavailable'));
    const cover = await extractHostVideoCover(
      { source: raw, fileName: 'IMG_2048.mov' },
      {
        platform: 'darwin',
        execBuffer: async (cmd, args) => {
          calls.push({ cmd, args });
          if (cmd !== '/usr/bin/qlmanage') {
            throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          }
          const outIndex = args.indexOf('-o');
          const outDir = args[outIndex + 1]!;
          const inputPath = args[args.length - 1]!;
          expect(inputPath.endsWith('.mov')).toBe(true);
          expect(existsSync(inputPath)).toBe(true);
          await writeFile(join(outDir, `${basename(inputPath)}.png`), FAKE_PNG);
          return new Uint8Array(0);
        },
        convertPngToJpeg,
      },
    );
    expect(cover).toEqual(FAKE_PNG);
    expect(convertPngToJpeg).toHaveBeenCalledWith(FAKE_PNG);
    expect(calls.at(-1)?.cmd).toBe('/usr/bin/qlmanage');
  });

  it('macOS 上指向无扩展名目标的 .mov 软链也会解析后补硬链再交给 qlmanage', async () => {
    const dir = await makeTempDir();
    const raw = join(dir, 'blob');
    const linkPath = join(dir, 'alias.mov');
    await writeFile(raw, Buffer.from('fake-video'));
    await symlink(raw, linkPath);
    const cover = await extractHostVideoCover(
      { source: linkPath, fileName: 'alias.mov' },
      {
        platform: 'darwin',
        execBuffer: async (cmd, args) => {
          if (cmd !== '/usr/bin/qlmanage') {
            throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          }
          const outDir = args[args.indexOf('-o') + 1]!;
          const qlInput = args[args.length - 1]!;
          expect(qlInput.endsWith('.mov')).toBe(true);
          expect((await lstat(qlInput)).isSymbolicLink()).toBe(false);
          await writeFile(join(outDir, `${basename(qlInput)}.png`), FAKE_PNG);
          return new Uint8Array(0);
        },
        convertPngToJpeg: async () => FAKE_JPEG,
      },
    );
    expect(cover).toEqual(FAKE_JPEG);
  });

  it('ffmpeg 与 qlmanage 都不可用时返回 null，非 macOS 不调用 qlmanage', async () => {
    const calls: string[] = [];
    const cover = await extractHostVideoCover(
      { source: new Uint8Array([1, 2, 3]), fileName: 'clip.mp4' },
      {
        platform: 'linux',
        execBuffer: async (cmd) => {
          calls.push(cmd);
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
      },
    );
    expect(cover).toBeNull();
    expect(calls).toEqual(['ffmpeg']);
  });

  it('默认 PNG→JPEG 封面转换委托给 imageWorker，不直接加载主线程 sharp', async () => {
    const dir = await makeTempDir();
    const raw = join(dir, 'clip.mov');
    await writeFile(raw, Buffer.from('fake-video'));
    const videoCoverSpy = vi
      .spyOn(imageProcessor, 'imageVideoCover')
      .mockResolvedValueOnce(Buffer.from(FAKE_JPEG));
    try {
      const cover = await extractHostVideoCover(
        { source: raw, fileName: 'clip.mov' },
        {
          platform: 'darwin',
          execBuffer: async (cmd, args) => {
            if (cmd !== '/usr/bin/qlmanage') {
              throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            }
            const outDir = args[args.indexOf('-o') + 1]!;
            const qlInput = args[args.length - 1]!;
            await writeFile(join(outDir, `${basename(qlInput)}.png`), FAKE_PNG);
            return new Uint8Array(0);
          },
        },
      );
      expect(cover).toEqual(FAKE_JPEG);
      expect(videoCoverSpy).toHaveBeenCalledOnce();
      expect(videoCoverSpy).toHaveBeenCalledWith(
        FAKE_PNG,
        expect.objectContaining({ maxEdge: 640, quality: 80 }),
      );
    } finally {
      videoCoverSpy.mockRestore();
    }
  });

  it('真实 .mov 样本可通过宿主提取出有效 JPEG 首帧', async () => {
    const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => existsSync(p));
    if (!ffmpeg) return;
    const dir = await makeTempDir();
    const video = join(dir, 'sample.mov');
    await execFileAsync(ffmpeg, [
      '-nostdin',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=358x472:d=1',
      '-pix_fmt',
      'yuv420p',
      video,
    ]);
    const cover = await extractHostVideoCover({ source: video, fileName: 'sample.mov' });
    expect(cover).not.toBeNull();
    expect(Array.from(cover!.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  });
});
