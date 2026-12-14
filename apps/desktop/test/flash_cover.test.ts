// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { FlashTransferClient } from '@weq/service';
import { networkScope } from '@weq/service/network-scope';
import { flashCoverResponse, flashUploadImages, saveFlashCover } from '../src/main/flash_cover';
import {
  flashCoverSources,
  parseFlashTransfer,
} from '../src/renderer/src/components/QqFlashTransfer.shared';
import { setupImageWorker } from './support/image-worker';

setupImageWorker();

let root: string;
let bytes: Buffer;
const client = new FlashTransferClient();
const url = 'https://multimedia.qfile.qq.com/download';
const placeholder = 'https://downv6.qq.com/fixture/default.png';
const payload = { attributes: [{ viewId: 'image', src: placeholder, failedSrc: placeholder }] };
const view = parseFlashTransfer(
  '[闪传](mqqapi://markdown/node?json=' + encodeURIComponent(JSON.stringify(payload)) + ')',
);
const file = () => ({
  name: 'fixture.jpg',
  file_size: String(bytes.length),
  physical: { id: 'opaque-id', status: 2 },
});
const listing = (files = [file()], next = false) =>
  Response.json({
    data: {
      file_lists: [{ file_list: files, is_end: !next, pagination_info: next ? 'more' : null }],
    },
  });
const link = (target = url) => Response.json({ data: { download_rsp: [{ url: target }] } });
const image = (data = bytes) => new Response(new Uint8Array(data));
const remote = vi.fn<typeof fetch>();
function read(id = 'set1', account = 'fixture', size = bytes.length) {
  return flashCoverResponse(
    client,
    root,
    account,
    new Request('weq-media://flashcover?id=' + id + '&size=' + size),
    () => {},
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'weq-flash-cover-'));
  bytes = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#123456' } })
    .jpeg()
    .toBuffer();
  vi.stubGlobal('fetch', remote.mockReset());
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { force: true, recursive: true });
});

it('同名卡片的三个地址都是默认图时，优先按文件集补图，保留真正的独立缩略图', () => {
  const info = {
    thumbnailName: 'x.jpg',
    fileBytes: bytes.length,
    thumbAlt: { urlInfo: { url: placeholder } },
  };
  const preview = vi.fn(() => 'weq-media://flashcover?id=set1');
  const local = 'weq-media://flashcover?id=set1';
  expect(flashCoverSources(view, info, preview)).toEqual([local, placeholder]);
  expect(preview).toHaveBeenCalledWith(bytes.length);
  expect(flashCoverSources(view, { ...info, thumbAlt: { urlInfo: { url } } }, preview)).toEqual([
    url,
    local,
    placeholder,
  ]);
  expect(
    flashCoverSources({ ...view!, coverImg: url }, { ...info, fileBytes: 5163926 }, preview),
  ).toEqual([url, local, placeholder]);
  expect(preview).toHaveBeenLastCalledWith(0);
  expect(
    flashCoverSources(
      { ...view!, coverImg: '', failedSrc: '' },
      { ...info, thumbAlt: {}, fileBytes: 5163926 },
      preview,
    ),
  ).toEqual([local]);
});

it('根目录只查一页，单张小图生成缩图，复看从本机读取且不串账号和文件集', async () => {
  remote
    .mockResolvedValueOnce(listing())
    .mockResolvedValueOnce(link())
    .mockResolvedValueOnce(image());
  const first = await read();
  expect(first.status).toBe(200);
  expect(first.headers.get('content-type')).toBe('image/webp');
  const cached = Buffer.from(await first.arrayBuffer());
  expect(await sharp(cached).metadata()).toMatchObject({ format: 'webp', width: 512 });
  expect(JSON.parse(String(remote.mock.calls[0]![1]?.body)).req_infos[0].count).toBe(2);
  expect(remote.mock.calls[2]![1]).toMatchObject({ redirect: 'error', credentials: 'omit' });
  expect(Buffer.from(await (await read()).arrayBuffer())).toEqual(cached);
  expect((await read('set1', 'another', 0)).status).toBe(404);
  expect((await read('set2', 'fixture', 0)).status).toBe(404);
  expect(remote).toHaveBeenCalledTimes(3);
});

it('省流量下不自动读取文件，但能复用发出去的自定义封面', async () => {
  const limited = () => networkScope.run({ restricted: true, intent: 'prefetch' }, () => read());
  expect((await limited()).status).toBe(404);
  await saveFlashCover(root, 'fixture', 'set1', bytes);
  expect((await limited()).status).toBe(200);
  expect(remote).not.toHaveBeenCalled();
});

it('拒绝超限、跨文件集、非图片、目录、多文件和未完分页', async () => {
  expect((await read('set1', 'fixture', 3 * 1024 * 1024)).status).toBe(404);
  expect(remote).not.toHaveBeenCalled();
  for (const response of [
    listing([file(), file()]),
    listing([file()], true),
    listing([{ ...file(), file_size: '1' }]),
    listing([{ ...file(), name: 'note.txt' }]),
    listing([Object.assign(file(), { is_dir: true })]),
    listing([Object.assign(file(), { fileset_id: 'other' })]),
  ]) {
    remote.mockResolvedValueOnce(response);
    expect((await read()).status).toBe(404);
  }
  expect(remote).toHaveBeenCalledTimes(6);
});

it('拒绝无关域名、伪装图片和流式超限内容，失败不污染缓存', async () => {
  remote.mockResolvedValueOnce(listing()).mockResolvedValueOnce(link('https://example.org/file'));
  expect((await read()).status).toBe(404);
  expect(remote).toHaveBeenCalledTimes(2);
  for (const bad of [Buffer.alloc(bytes.length), Buffer.concat([bytes, bytes])]) {
    remote
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(link())
      .mockResolvedValueOnce(image(bad));
    expect((await read()).status).toBe(404);
  }
  expect((await read('set1', 'fixture', 0)).status).toBe(404);
});

it('无图的普通文件不预留空封面，内嵌图片仍可用于兜底', () => {
  const preview = vi.fn(() => 'weq-media://flashcover?id=set1');
  expect(flashCoverSources(null, { thumbnailName: 'file.zip' }, preview)).toEqual([]);
  expect(preview).not.toHaveBeenCalled();
  const src = 'data:image/png;base64,AAAA';
  expect(flashCoverSources({ ...view!, coverImg: '', failedSrc: src }, {})).toEqual([src]);
});

it('手机闪传的 JPEG 封面转为独立 PNG，原图预览仍是单独的 JPEG', async () => {
  const preview = await sharp(bytes).resize(240, 160).jpeg().toBuffer();
  const { cover, previewJpeg } = await flashUploadImages({
    coverBase64: `data:image/jpeg;base64,${bytes.toString('base64')}`,
    previewBase64: preview.toString('base64'),
  });
  expect(await sharp(cover).metadata()).toMatchObject({ format: 'png', width: 540, height: 360 });
  expect(cover!.length).toBeLessThanOrEqual(1024 * 1024);
  expect(previewJpeg).toEqual(preview);
  expect(await flashUploadImages({ coverBase64: cover!.toString('base64') })).toEqual({
    cover,
    previewJpeg: undefined,
  });
  await expect(flashUploadImages({ previewBase64: cover!.toString('base64') })).rejects.toThrow(
    'JPEG',
  );
  await expect(
    flashUploadImages({ coverBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64') }),
  ).rejects.toThrow('1 MB');
});
