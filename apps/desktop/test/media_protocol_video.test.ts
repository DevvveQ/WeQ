// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withNetworkTransport } from '@weq/network';
import { LARGE_TRANSFER_BYTES } from '@weq/service/data-saver';
import { transferActivity } from '@weq/service/managed-download';
import { findMediaElement, handleMediaRequest } from '../src/main/media_protocol';

const state = vi.hoisted(() => ({
  root: '',
  source: null as string | null,
  cover: null as string | null,
  sentVideo: null as string | null,
  localAttachment: null as string | null,
  sign: vi.fn(),
  signFile: vi.fn(),
  signCover: vi.fn(),
  coverElement: null as Record<string, unknown> | null,
}));
vi.mock('../src/main/context/app_context', () => {
  const makeServices = () => ({
    fileSearch: {
      findFile: async (_time: number, name: string) => ({
        source: state.source,
        thumb: name === 'standalone.jpg' || name === 'ab'.repeat(16) ? state.cover : null,
      }),
    },
    mediaDownload: {
      sentMedia: {
        find: (kind: string, token: string) =>
          kind === 'video' && token === 'synthetic-video' ? state.sentVideo : null,
      },
    },
    msgs: {
      getRawElements: async () => ({
        kind: 'group',
        elements: [
          {
            kind: 'video',
            fileToken: 'synthetic-video',
            videoToken: 'synthetic-cover',
            ...(state.coverElement ?? {}),
          },
          {
            kind: 'bubbleVideo',
            fileName: 'bubble.mp4',
            fileToken: 'bubble-main',
            videoToken: 'bubble-cover',
            coverFileName: 'bubble.jpg',
          },
          { kind: 'file', fileName: 'other.mov', fileToken: 'other-file' },
          { kind: 'file', fileName: 'clip.MOV', fileToken: 'synthetic-file' },
        ],
      }),
    },
    fileResource: { resolveSentFile: async () => state.localAttachment },
    mediaUrl: {
      resolveVideoUrl: state.sign,
      resolveFileUrl: state.signFile,
      resolveVideoCoverUrl: state.signCover,
      resolveVideoCoverUrlUnknownScene: state.signCover,
    },
  });
  let root = '';
  let services = makeServices();
  return {
    getAppContext: () => {
      if (root !== state.root) {
        root = state.root;
        services = makeServices();
      }
      return {
        bootstrap: {
          userConfig: { cacheDir: () => state.root, getSharedPreference: () => ({}) },
        },
        services,
      };
    },
  };
});

const bytes = Buffer.alloc(LARGE_TRANSFER_BYTES);
bytes.write('ftyp', 4);
bytes.write('isom', 8);
const activity = vi.fn();
const url = 'weq-media://video?t=1&name=video.mp4&token=synthetic-video&msgId=41&conv=123';
const movUrl = 'weq-media://file?name=clip.MOV&token=synthetic-file&msgId=41&conv=123';
beforeEach(async () => {
  state.root = await mkdtemp(join(tmpdir(), 'weq-video-preview-'));
  state.source = null;
  state.cover = null;
  state.sentVideo = null;
  state.localAttachment = null;
  state.sign.mockReset().mockResolvedValue('https://fixture.invalid/video.mp4');
  state.signFile.mockReset().mockResolvedValue('https://fixture.invalid/attachment');
  state.signCover.mockReset().mockResolvedValue('https://fixture.invalid/cover');
  state.coverElement = null;
  activity.mockClear();
  transferActivity.on('state', activity);
});
afterEach(async () => {
  transferActivity.off('state', activity);
  await rm(state.root, { recursive: true, force: true });
});

it('未缓存视频的预览补全不登记下载任务，重播仍复用完整缓存', async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response(bytes, {
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) },
      }),
  );
  await withNetworkTransport(fetcher, async () => {
    const response = await handleMediaRequest(new Request(url));
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    const replay = await handleMediaRequest(new Request(url, { headers: { Range: 'bytes=5-9' } }));
    expect(replay.status).toBe(206);
    expect(Buffer.from(await replay.arrayBuffer())).toEqual(bytes.subarray(5, 10));
  });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(activity).not.toHaveBeenCalled();
});

it('Web／Remote 传送已缓存视频也不登记下载任务', async () => {
  state.source = join(state.root, 'video.mp4');
  await writeFile(state.source, bytes);
  const response = await handleMediaRequest(new Request(url, { headers: { 'x-weq-web': '1' } }));
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  expect(activity).not.toHaveBeenCalled();
});

it('已发视频可从本地缓存续播，不请求 QQ 的签名地址', async () => {
  state.sentVideo = join(state.root, 'sent.mp4');
  await writeFile(state.sentVideo, bytes.subarray(0, 64));
  const response = await handleMediaRequest(new Request(url, { headers: { Range: 'bytes=5-9' } }));
  expect(response.status).toBe(206);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(5, 10));
  expect(state.sign).not.toHaveBeenCalled();
});

it('同一播放来源连续寻址只签一次，缓存签名被拒时重新签发', async () => {
  state.sign.mockResolvedValueOnce('https://fixture.invalid/expired.mp4');
  const fetcher = vi.fn<typeof fetch>(async (source, init) => {
    const range = new Headers(init?.headers).get('range');
    if (source.toString().endsWith('/expired.mp4') && range === 'bytes=8-15')
      return new Response('expired', { status: 403 });
    const start = range === 'bytes=8-15' ? 8 : 0;
    return new Response(bytes.subarray(start, start + 8), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${start + 7}/${bytes.length}`,
        'Content-Length': '8',
        'Content-Type': 'video/mp4',
        ETag: '"fixture"',
      },
    });
  });
  await withNetworkTransport(fetcher, async () => {
    for (const range of ['bytes=0-7', 'bytes=0-7', 'bytes=8-15']) {
      const out = await handleMediaRequest(new Request(url, { headers: { Range: range } }));
      expect(out.status).toBe(206);
      expect((await out.arrayBuffer()).byteLength).toBe(8);
    }
  });
  expect(state.sign).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('MOV 附件核对消息中的文件身份，再透传 QQ 字节范围和原片内容', async () => {
  const mov = Buffer.from('0000ftypqt  0000synthetic-video-data');
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    expect(new Headers(init?.headers).get('range')).toBe('bytes=4-11');
    return new Response(mov.subarray(4, 12), {
      status: 206,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes 4-11/${mov.length}`,
        'Content-Length': '8',
        'Accept-Ranges': 'bytes',
      },
    });
  });
  await withNetworkTransport(fetcher, async () => {
    for (const invalid of [
      movUrl.replace('clip.MOV', 'clip.pdf'),
      movUrl.replace('clip.MOV', 'other.mov'),
      movUrl.replace('synthetic-file', 'unknown-file'),
    ]) {
      expect((await handleMediaRequest(new Request(invalid))).status).toBe(404);
    }
    const response = await handleMediaRequest(
      new Request(movUrl, { headers: { Range: 'bytes=4-11', 'x-weq-web': '1' } }),
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Type')).toBe('video/quicktime');
    expect(response.headers.get('Content-Range')).toBe(`bytes 4-11/${mov.length}`);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(mov.subarray(4, 12));
  });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(state.signFile).toHaveBeenCalledOnce();
  expect(state.signFile).toHaveBeenCalledWith(
    'group',
    123,
    expect.objectContaining({ fileToken: 'synthetic-file' }),
    'clip.MOV',
  );
  expect(state.sign).not.toHaveBeenCalled();
});

it('MOV 附件优先从对应的本地文件分段播放', async () => {
  const path = join(state.root, 'cached-without-extension');
  await writeFile(path, 'fixture-mov');
  state.localAttachment = path;
  const response = await handleMediaRequest(
    new Request(movUrl, { headers: { Range: 'bytes=8-10' } }),
  );
  expect(response.status).toBe(206);
  expect(response.headers.get('Content-Type')).toBe('video/quicktime');
  expect(await response.text()).toBe('mov');
  expect(state.signFile).not.toHaveBeenCalled();
});

it('手机转发的封面与原片不同名时按独立封面名查找本地缩略图', async () => {
  state.cover = join(state.root, 'standalone.jpg');
  const jpeg = Buffer.from([255, 216, 255, 224]);
  await writeFile(state.cover, jpeg);
  const response = await handleMediaRequest(
    new Request('weq-media://video?v=thumb&t=1&name=video.mp4&cover=standalone.jpg'),
  );
  expect(Buffer.from(await response.arrayBuffer())).toEqual(jpeg);
  expect(state.sign).not.toHaveBeenCalled();
});

it('多段视频中明确标识不匹配时不回退首条，旧数据没传标识时仍可用', async () => {
  expect(await findMediaElement('41', 'video', 'unknown')).toBeNull();
  expect(await findMediaElement('41', 'file', 'unknown')).toBeNull();
  expect(await findMediaElement('41', 'video', '')).toMatchObject({
    element: { fileToken: 'synthetic-video' },
  });
  expect(await findMediaElement('41', 'video', 'bubble-main')).toMatchObject({
    element: { kind: 'bubbleVideo' },
  });
  expect(await findMediaElement('41', 'video', 'bubble-cover')).toMatchObject({
    element: { fileToken: 'bubble-main' },
  });
  state.coverElement = { videoToken: 'bubble-main' };
  expect(
    await findMediaElement(
      '41',
      'video',
      'bubble-main',
      '',
      undefined,
      undefined,
      undefined,
      'original',
    ),
  ).toMatchObject({
    element: { kind: 'bubbleVideo', fileToken: 'bubble-main' },
  });
});

it('旧版视频的本地缩略图按已匹配元素里的十六字节摘要查找，不采信地址栏里的文件名', async () => {
  state.cover = join(state.root, 'legacy.jpg');
  const jpeg = Buffer.from([255, 216, 255, 224]);
  await writeFile(state.cover, jpeg);
  state.coverElement = { fileName: 'old.mp4', channelParams: Buffer.alloc(16, 0xab) };
  state.signCover.mockResolvedValue(null);
  const request = () =>
    new Request(
      'weq-media://video?v=thumb&t=1&name=old.mp4&cover=standalone.jpg&msgId=41&conv=123&token=synthetic-cover',
    );
  const local = await handleMediaRequest(request());
  expect(Buffer.from(await local.arrayBuffer())).toEqual(jpeg);
  expect(state.signCover).not.toHaveBeenCalled();
  state.coverElement = { fileName: 'old.mp4', channelParams: Buffer.alloc(15, 0xab) };
  expect((await handleMediaRequest(request())).status).toBe(404);
  expect(state.signCover).toHaveBeenCalledOnce();
});

it('有消息定位的封面请求不能借用同名缩略图或把本片标识当封面', async () => {
  state.cover = join(state.root, 'standalone.jpg');
  await writeFile(state.cover, Buffer.from([255, 216, 255, 224]));
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw Error('禁止下载');
  });
  await withNetworkTransport(fetcher, async () => {
    for (const token of ['foreign', 'synthetic-video', 'bubble-main']) {
      const response = await handleMediaRequest(
        new Request(
          'weq-media://video?v=thumb&t=1&name=video.mp4&cover=standalone.jpg&msgId=41&conv=123&token=' +
            token,
        ),
      );
      expect(response.status).toBe(404);
    }
  });
  expect(state.signCover).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it('优先按封面标识定位泡泡视频，即便前一段的原片标识相同', async () => {
  state.coverElement = { fileToken: 'bubble-cover' };
  const jpeg = Buffer.from([255, 216, 255, 224]);
  const fetcher = vi.fn<typeof fetch>(async () => new Response(jpeg));
  await withNetworkTransport(fetcher, async () => {
    const response = await handleMediaRequest(
      new Request(
        'weq-media://video?v=thumb&t=1&name=bubble.mp4&token=bubble-cover&msgId=41&conv=123',
      ),
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(jpeg);
  });
  expect(state.signCover).toHaveBeenCalledWith(
    'group',
    123,
    expect.objectContaining({
      kind: 'bubbleVideo',
      fileToken: 'bubble-main',
      videoToken: 'bubble-cover',
    }),
    undefined,
  );
  expect(fetcher).toHaveBeenCalledOnce();
});

it('视频封面本地缺失时按元素 videoToken 走封面 OIDB 现签并缓存', async () => {
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
  const fetcher = vi.fn<typeof fetch>(async () => new Response(jpeg));
  await withNetworkTransport(fetcher, async () => {
    const response = await handleMediaRequest(
      new Request(
        'weq-media://video?v=thumb&t=1&name=video.mp4&token=synthetic-cover&msgId=41&conv=123',
      ),
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(jpeg);
    const cached = await handleMediaRequest(
      new Request(
        'weq-media://video?v=thumb&t=1&name=video.mp4&token=synthetic-cover&msgId=41&conv=123',
      ),
    );
    expect(cached.status).toBe(200);
  });
  expect(state.signCover).toHaveBeenCalledOnce();
  expect(state.signCover).toHaveBeenCalledWith(
    'group',
    123,
    expect.objectContaining({
      kind: 'video',
      fileToken: 'synthetic-video',
      videoToken: 'synthetic-cover',
    }),
    undefined,
  );
  expect(fetcher).toHaveBeenCalledOnce();
});
