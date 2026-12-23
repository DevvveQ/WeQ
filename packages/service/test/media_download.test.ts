import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadUrlToFile } from '../src/account/media_url';
import {
  GROUP_IMAGE_RKEY_TYPE,
  MediaDownloadService,
  PRIVATE_IMAGE_RKEY_TYPE,
} from '../src/account/media_download';
import type { AccountConfigService } from '../src/account/user_config';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'weq-media-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});
const response = (bytes: Uint8Array | string, type = 'image/png') =>
  new Response(bytes, { headers: { 'content-type': type } });

describe('verified media publication', () => {
  it('首字节后持续收到数据的媒体不被连接期限截断', async () => {
    const fetcher = vi.fn(
      async (_url: string, options: { signal: AbortSignal }) =>
        new Response(
          new ReadableStream({
            start(controller) {
              let at = 0;
              const timer = setInterval(() => {
                controller.enqueue(png.subarray(at, ++at));
                if (at === png.length) {
                  clearInterval(timer);
                  controller.close();
                }
              }, 2);
              options.signal.addEventListener(
                'abort',
                () => {
                  clearInterval(timer);
                  controller.error(options.signal.reason);
                },
                { once: true },
              );
            },
          }),
          { headers: { 'Content-Type': 'image/png' } },
        ),
    );
    expect(
      await downloadUrlToFile('https://fixture.invalid/image', join(directory, 'image.png'), {
        fetcher,
        timeoutMs: 20,
        idleTimeoutMs: 30,
        attempts: 1,
        expectedKind: 'image',
      }),
    ).toMatchObject({ ok: true, bytes: png.length });
  });
  it('uses the host network stack and reports verified-stream progress', async () => {
    const fetcher = vi.fn(async () => response(png));
    const progress = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('must use host fetch');
      }),
    );
    expect(
      await downloadUrlToFile('https://fixture.invalid/index', join(directory, 'index.dat'), {
        fetcher,
        onProgress: progress,
        expectedSize: png.length,
        attempts: 1,
      }),
    ).toMatchObject({ ok: true, bytes: png.length });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(progress).toHaveBeenLastCalledWith(png.length, png.length);
  });
  it('only explicit static-artifact downloads allow HTML while ordinary media keeps rejecting it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response('<!doctype html><html>dependency</html>', 'text/html')),
    );
    expect(
      await downloadUrlToFile('https://fixture.invalid/page', join(directory, 'media')),
    ).toMatchObject({ ok: false });
    expect(
      await downloadUrlToFile('https://fixture.invalid/page', join(directory, 'page.html'), {
        allowText: true,
      }),
    ).toMatchObject({ ok: true });
    expect(await readFile(join(directory, 'page.html'), 'utf8')).toContain('dependency');
  });
  it('allows OOXML document responses while keeping XML and JSON error responses rejected', async () => {
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const allowedTypes = [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; charset=binary',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ];
    for (const [index, type] of allowedTypes.entries()) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => response(zipBytes, type)),
      );
      const dest = join(directory, `doc-${index}.bin`);
      expect(await downloadUrlToFile('https://fixture.invalid/doc', dest)).toMatchObject({
        ok: true,
        bytes: zipBytes.length,
      });
      expect(await readFile(dest)).toEqual(zipBytes);
    }

    const rejectedTypes = [
      'application/xml; charset=utf-8',
      'text/xml',
      'application/soap+xml',
      'application/json',
      'application/problem+json',
    ];
    for (const [index, type] of rejectedTypes.entries()) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => response('<error/>', type)),
      );
      expect(
        await downloadUrlToFile(
          'https://fixture.invalid/error',
          join(directory, `rejected-${index}.bin`),
        ),
      ).toMatchObject({ ok: false });
    }
  });
  it('streams a valid image and records byte count and hash', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(png)),
    );
    const result = await downloadUrlToFile(
      'https://fixture.invalid/image',
      join(directory, 'image.png'),
      { expectedKind: 'image' },
    );
    expect(result).toMatchObject({ ok: true, bytes: png.length });
    expect(await readFile(join(directory, 'image.png'))).toEqual(png);
    expect(await readdir(directory)).toEqual(['image.png']);
  });
  it('rejects an HTML error page disguised as binary', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response('<html>expired</html>', 'application/octet-stream')),
    );
    expect(
      await downloadUrlToFile('https://fixture.invalid/image', join(directory, 'image.png'), {
        expectedKind: 'image',
      }),
    ).toMatchObject({ ok: false });
    expect(await readdir(directory)).toEqual([]);
  });
  it('rejects the wrong media kind and a mismatched expected size', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(png)),
    );
    expect(
      await downloadUrlToFile('https://fixture.invalid/video', join(directory, 'video.mp4'), {
        expectedKind: 'video',
      }),
    ).toMatchObject({ ok: false });
    expect(
      await downloadUrlToFile('https://fixture.invalid/image', join(directory, 'image.png'), {
        expectedSize: 1,
      }),
    ).toMatchObject({ ok: false });
    expect(await readdir(directory)).toEqual([]);
  });
  it('preserves a different existing file', async () => {
    const dest = join(directory, 'image.png');
    await writeFile(dest, 'existing-original');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(png)),
    );
    expect(
      await downloadUrlToFile('https://fixture.invalid/image', dest, { expectedKind: 'image' }),
    ).toMatchObject({ ok: false });
    expect(await readFile(dest, 'utf8')).toBe('existing-original');
    expect(await readdir(directory)).toEqual(['image.png']);
  });
  it('accepts an identical existing file without replacement', async () => {
    const dest = join(directory, 'image.png');
    await writeFile(dest, png);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(png)),
    );
    expect(
      await downloadUrlToFile('https://fixture.invalid/image', dest, { expectedKind: 'image' }),
    ).toMatchObject({ ok: true });
    expect(await readdir(directory)).toEqual(['image.png']);
  });
  it('does not issue a request after cancellation', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const controller = new AbortController();
    controller.abort();
    expect(
      await downloadUrlToFile('https://fixture.invalid/image', join(directory, 'image.png'), {
        signal: controller.signal,
      }),
    ).toMatchObject({ ok: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('按 rkeyTypes 优先顺序尝试且遇到文本错误响应不重试直接切换候选', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const config = {
      getRecord: () => ({
        rkeys: [
          {
            type: PRIVATE_IMAGE_RKEY_TYPE,
            rkey: '&rkey=priv',
            createTime: nowSec,
            ttlSeconds: 3600,
          },
          { type: GROUP_IMAGE_RKEY_TYPE, rkey: '&rkey=grp', createTime: nowSec, ttlSeconds: 3600 },
        ],
      }),
    } as unknown as AccountConfigService;
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.includes('rkey=grp')) return response('wrong scene', 'text/plain');
        return response(png, 'image/png');
      }),
    );
    const service = new MediaDownloadService(config, directory);
    expect(service.directImageUrl('tok-scene', [GROUP_IMAGE_RKEY_TYPE])).toBe(
      'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=tok-scene&spec=0&rkey=grp',
    );
    expect(service.directImageUrl('123')).toBeNull();
    expect(
      new MediaDownloadService(config, directory, undefined, () => false).directImageUrl(
        'tok-scene',
      ),
    ).toBeNull();
    expect(requested).toHaveLength(0);
    const saved = await service.download('tok-scene', {
      rkeyTypes: [GROUP_IMAGE_RKEY_TYPE, PRIVATE_IMAGE_RKEY_TYPE],
    });
    expect(saved).not.toBeNull();
    // 群场景 rkey 优先尝试，收到 text/plain 后零重试立刻切换到私聊 rkey 成功。
    expect(requested).toHaveLength(2);
    expect(requested[0]).toContain('appid=1407');
    expect(requested[1]).toContain('appid=1406');
  });
});
