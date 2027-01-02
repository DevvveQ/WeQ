// @vitest-environment node
import { expect, it, vi } from 'vitest';

vi.mock('../src/renderer/src/lib/target.shared', () => ({ IS_WEB: true }));

import {
  buildComposerSendPlan,
  resolveComposerMedia,
} from '../src/renderer/src/im-template/template/composerSend';
import { elementToToken } from '../src/renderer/src/im-template/template/draftElements';

it('浏览器选中的普通文件没有电脑路径时，仍可用原始字节建立发送计划', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const plan = buildComposerSendPlan({
    body: elementToToken({ kind: 'file', fileName: 'fixture.txt', fileSize: 3 }),
    locals: [{ key: 'fixture.txt:3', name: 'fixture.txt', bytes }],
    superStickers: new Map(),
  });
  expect(plan).toEqual({ kind: 'file', bytes, fileName: 'fixture.txt' });
});

it('桌面文件仍优先使用本地路径，不重复上传字节', () => {
  expect(
    buildComposerSendPlan({
      body: elementToToken({ kind: 'file', fileName: 'fixture.txt', fileSize: 3 }),
      locals: [
        {
          key: 'fixture.txt:3',
          name: 'fixture.txt',
          path: '/fixture.txt',
          bytes: new Uint8Array([1]),
        },
      ],
      superStickers: new Map(),
    }),
  ).toEqual({ kind: 'file', path: '/fixture.txt', fileName: 'fixture.txt' });
});

it('Web/Remote 发送视频与图片时保留 File 句柄供分段上传，语音仍读取字节', async () => {
  const video = new File(['video-bytes'], 'IMG_2060.mov', { type: 'video/quicktime' });
  const image = new File(['image-bytes'], 'photo.png', { type: 'image/png' });
  const voice = new File(['audio-bytes'], 'voice-1.silk', { type: 'audio/webm' });
  const videoRead = vi.spyOn(video, 'arrayBuffer').mockRejectedValue(new Error('不应整段读视频'));
  const imageRead = vi.spyOn(image, 'arrayBuffer').mockRejectedValue(new Error('不应整段读图片'));
  const body =
    elementToToken({ kind: 'video', fileName: 'IMG_2060.mov', localPreviewUrl: 'blob:video' }) +
    elementToToken({ kind: 'pic', fileName: 'photo.png', localPreviewUrl: 'blob:image' }) +
    elementToToken({ kind: 'ptt', fileName: 'voice-1.silk', duration: 2 });
  const locals = await resolveComposerMedia(body, [
    { key: 'blob:video', name: 'IMG_2060.mov', file: video, previewUrl: 'blob:video' },
    { key: 'blob:image', name: 'photo.png', file: image, previewUrl: 'blob:image' },
    { key: 'voice-1.silk', name: 'voice-1.silk', file: voice },
  ]);
  expect(videoRead).not.toHaveBeenCalled();
  expect(imageRead).not.toHaveBeenCalled();
  expect(locals[0]?.file).toBe(video);
  expect(locals[0]?.bytes).toBeUndefined();
  expect(locals[1]?.file).toBe(image);
  expect(locals[1]?.bytes).toBeUndefined();
  expect(locals[2]?.bytes).toEqual(new Uint8Array(await voice.arrayBuffer()));

  const plan = buildComposerSendPlan({
    body:
      elementToToken({ kind: 'video', fileName: 'IMG_2060.mov', localPreviewUrl: 'blob:video' }) +
      elementToToken({ kind: 'pic', fileName: 'photo.png', localPreviewUrl: 'blob:image' }),
    locals,
    superStickers: new Map(),
  });
  expect(plan).toEqual({
    kind: 'elements',
    elements: [
      { kind: 'video', source: video, fileName: 'IMG_2060.mov' },
      { kind: 'image', source: image, fileName: 'photo.png' },
    ],
  });
});
