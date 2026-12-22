import { afterEach, expect, it, vi } from 'vitest';
import { readVideoMeta } from '../src/renderer/src/im-template/template/composerMedia';
import {
  buildComposerSendPlan,
  buildOptimisticRender,
} from '../src/renderer/src/im-template/template/composerSend';
import {
  elementToToken,
  toIpcElements,
} from '../src/renderer/src/im-template/template/draftElements';
import { repeatImageSources, repeatSendPlan } from '../src/renderer/src/lib/messageRepeat';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mockFrame() {
  const video = document.createElement('video');
  Object.defineProperties(video, {
    videoWidth: { value: 1080 },
    videoHeight: { value: 1920 },
    duration: { value: 2.8 },
    src: { writable: true, value: '' },
  });
  const load = vi.spyOn(video, 'load').mockImplementation(() => {});
  const canvas = document.createElement('canvas');
  const drawImage = vi.fn();
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  const jpeg = vi.spyOn(canvas, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/');
  vi.spyOn(document, 'createElement').mockImplementation((tag) =>
    tag === 'video' ? video : canvas,
  );
  return { video, load, drawImage, jpeg };
}

it('首帧等比缩到 640，乐观气泡和 IPC 使用同一份 JPEG，原视频按路径发送', async () => {
  const { video, load, drawImage } = mockFrame();
  const pending = readVideoMeta('blob:clip');
  video.dispatchEvent(new Event('loadeddata'));
  const meta = await pending;
  expect(meta).toMatchObject({ width: 1080, height: 1920, duration: 2.8 });
  expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 360, 640);
  expect(load).toHaveBeenCalledOnce();
  const input = {
    body: elementToToken({ kind: 'video', localPreviewUrl: 'blob:clip', fileName: 'clip.mp4' }),
    locals: [
      {
        key: 'blob:clip',
        path: '/fixture/clip.mp4',
        name: 'clip.mp4',
        previewUrl: 'blob:clip',
        coverDataUrl: meta.coverDataUrl,
      },
    ],
    superStickers: new Map(),
  };
  const plan = buildComposerSendPlan(input);
  if (plan.kind !== 'elements') throw Error('缺少视频');
  expect(toIpcElements(plan.elements)).toMatchObject([
    {
      kind: 'video',
      source: '/fixture/clip.mp4',
      thumb: { type: 'Buffer', data: [255, 216, 255] },
    },
  ]);
  expect(buildOptimisticRender(input).elements).toMatchObject([
    {
      type: 'video',
      data: { localPreviewUrl: 'blob:clip', localCoverUrl: 'data:image/jpeg;base64,/9j/' },
    },
  ]);
});

it.each(['超时', '解码失败', '画布异常'])('%s 时保留可用的元信息并释放解码器', async (reason) => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { video, load, jpeg } = mockFrame();
  const pending = readVideoMeta('blob:clip');
  if (reason === '超时') vi.advanceTimersByTime(5000);
  else {
    jpeg.mockImplementation(() => {
      throw Error('unavailable');
    });
    video.dispatchEvent(new Event(reason === '解码失败' ? 'error' : 'loadeddata'));
  }
  expect(await pending).toEqual({ width: 1080, height: 1920, duration: 2.8 });
  expect(load).toHaveBeenCalledOnce();
  expect(video.onloadeddata).toBeNull();
  expect(video.isConnected).toBe(false);
  if (reason === '解码失败') expect(warn).not.toHaveBeenCalled();
  else expect(warn).toHaveBeenCalledOnce();
});

it('loadedmetadata 后若未触发 loadeddata，会轻推定位并从 seeked 捕获首帧', async () => {
  vi.useFakeTimers();
  const { video, load, drawImage } = mockFrame();
  Object.defineProperty(video, 'readyState', { value: 1 });
  let seekTarget: number | undefined;
  Object.defineProperty(video, 'currentTime', {
    get: () => seekTarget ?? 0,
    set: (value: number) => {
      seekTarget = value;
      video.dispatchEvent(new Event('seeked'));
    },
  });
  const pending = readVideoMeta('blob:clip');
  video.dispatchEvent(new Event('loadedmetadata'));
  expect(video.isConnected).toBe(true);
  vi.advanceTimersByTime(250);
  const meta = await pending;
  expect(seekTarget).toBeCloseTo(0.01);
  expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 360, 640);
  expect(meta).toMatchObject({
    width: 1080,
    height: 1920,
    duration: 2.8,
    coverDataUrl: 'data:image/jpeg;base64,/9j/',
  });
  expect(load).toHaveBeenCalledOnce();
  expect(video.isConnected).toBe(false);
});

it('逐条转发只取封面，不下载视频原片，缺封面仍可转发', async () => {
  const element = {
    type: 'video',
    data: {
      fileName: 'clip.mp4',
      fileToken: 'original',
      videoToken: 'poster',
      coverFileName: 'cover.jpg',
      md5: 'a'.repeat(32),
      contentHash: 'b'.repeat(40),
      fileSize: 512,
    },
  };
  const jpeg = Uint8Array.of(255, 216, 255, 224);
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(jpeg))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetcher);
  const prepare = async () =>
    repeatSendPlan([element], new Map(), false, await repeatImageSources([element], 1000));
  expect(await prepare()).toMatchObject({ elements: [{ kind: 'video', thumb: jpeg, source: '' }] });
  const query = new URL(String(fetcher.mock.calls[0]![0])).searchParams;
  expect([query.get('token'), query.get('cover'), query.get('v')]).toEqual([
    'poster',
    'cover.jpg',
    'thumb',
  ]);
  expect(await prepare()).toEqual(repeatSendPlan([element], new Map(), false));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('合并转发把原片、封面分开处理，不把封面当作视频发送', async () => {
  const { codecElementToSeg, segToSendElement } = await import(
    '../src/renderer/src/components/mergeForward/model'
  );
  const coverOnly = { kind: 'video', videoCoverLocalPath: '/fixtures/from-message.jpg' };
  expect(codecElementToSeg(coverOnly)?.t).not.toBe('video');
  const video = codecElementToSeg({
    ...coverOnly,
    filePath: '/fixtures/movie.mp4',
    thumbLocalPath: '/fixtures/from-cache.jpg',
  });
  if (video?.t !== 'video') throw Error('缺少视频段');
  expect(segToSendElement(video)).toMatchObject({
    kind: 'video',
    source: '/fixtures/movie.mp4',
    thumb: '/fixtures/from-cache.jpg',
  });
});

it('旧版转发只携带缩略图 MD5 时按散列查本地封面，不挪用原片令牌', async () => {
  const { videoCoverUrl } = await import('../src/renderer/src/lib/resourceUrl');
  const params = new URL(
    videoCoverUrl({ channelParams: 'a'.repeat(32), fileToken: 'movie', fileName: 'clip.mp4' }, 1),
  ).searchParams;
  expect(params.get('cover')).toBe('a'.repeat(32));
  expect(params.get('token')).toBe('');
});

it('封面请求可带原始消息与会话上下文，主进程据此按原片场景现签', async () => {
  const { videoCoverUrl } = await import('../src/renderer/src/lib/resourceUrl');
  const url = new URL(
    videoCoverUrl(
      {
        videoToken: 'cover-tok',
        fileToken: 'video-tok',
        fileName: 'clip.mp4',
        coverFileName: 'clip_0.png',
      },
      1000,
      false,
      {
        msgId: '42',
        conv: '123456',
        scene: 'group',
        fwdMsgId: '7',
        fwdKind: 'group',
        fwdResId: 'res',
      },
    ),
  );
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    t: '1000',
    name: 'clip.mp4',
    v: 'thumb',
    token: 'cover-tok',
    cover: 'clip_0.png',
    msgId: '42',
    conv: '123456',
    scene: 'group',
    fwdMsgId: '7',
    fwdKind: 'group',
    fwdResId: 'res',
  });
});

it('无上下文时封面 URL 不带消息字段，保持旧转发链路兼容', async () => {
  const { videoCoverUrl } = await import('../src/renderer/src/lib/resourceUrl');
  const url = new URL(videoCoverUrl({ videoToken: 'cover-tok', fileName: 'clip.mp4' }, 1));
  expect(url.searchParams.get('token')).toBe('cover-tok');
  expect(url.searchParams.has('msgId')).toBe(false);
  expect(url.searchParams.has('scene')).toBe(false);
});
