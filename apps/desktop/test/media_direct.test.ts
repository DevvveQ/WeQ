// @vitest-environment node
import type { IncomingMessage } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withHost, type HostBridge } from '@weq/service';
import { withNetworkTransport } from '@weq/network';
import { handleMediaRequest, resolveDirectMedia } from '../src/main/media_protocol';
import { toProtocolRequest } from '../src/main/web/protocol_adapter';

const state = vi.hoisted(() => ({
  root: '',
  enabled: true,
  services: {
    accountConfig: { getRecord: () => ({ configId: 'account' }) },
    fileSearch: { findFile: vi.fn() },
    mediaDownload: { directImageUrl: vi.fn(), download: vi.fn(), cachedFile: vi.fn() },
    msgs: {
      getRawElements: async () => ({
        kind: 'group',
        elements: [{ kind: 'video', fileToken: 'movie', videoToken: 'poster' }],
      }),
    },
    mediaUrl: { resolveVideoUrl: vi.fn(), resolveVideoCoverUrl: vi.fn() },
  },
}));
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    account: { context: { uin: 1 } },
    services: state.services,
    bootstrap: {
      userConfig: {
        cacheDir: () => state.root,
        getSettings: () => ({ preferRemoteCdn: state.enabled }),
      },
    },
  }),
}));
vi.mock('../src/main/data_saver', () => ({
  hostDataSaver: async (restricted: boolean) => restricted,
}));
const remote = { remoteClient: true } as HostBridge;
const photo = 'pic?token=photo&v=original&scene=group';
function request(path: string, direct = true) {
  return toProtocolRequest(
    {
      url: '/_media/' + path,
      method: 'GET',
      headers: direct ? { 'x-weq-direct': '1', range: 'bytes=0-3' } : {},
    } as IncomingMessage,
    'weq-media',
    '/_media',
  )!;
}
const image =
  'https://multimedia.nt.qq.com.cn/download?appid=1407&spec=0&fileid=photo&rkey=fixture';
beforeEach(async () => {
  vi.resetAllMocks();
  state.enabled = true;
  state.root = await mkdtemp(join(tmpdir(), 'weq-direct-'));
  state.services.fileSearch.findFile.mockResolvedValue({ source: null, thumb: null });
  state.services.mediaDownload.directImageUrl.mockReturnValue(image);
  state.services.mediaDownload.download.mockResolvedValue(null);
});
afterEach(async () => {
  await rm(state.root, { recursive: true, force: true });
});

it('仅授权的新版 Remote 在启用直连且缺原图时获取短期地址，去头重试恢复原下载', async () => {
  const media = state.services.mediaDownload;
  expect((await handleMediaRequest(request(photo))).status).toBe(404);
  await withHost(remote, async () => {
    state.enabled = false;
    expect((await handleMediaRequest(request(photo))).status).toBe(404);
    state.enabled = true;
    expect((await handleMediaRequest(request(photo + '&ds=1'))).status).toBe(409);
    expect((await handleMediaRequest(request(photo + '&localOnly=1'))).status).toBe(404);
    expect(media.directImageUrl).not.toHaveBeenCalled();
    const response = await handleMediaRequest(request(photo));
    expect(response.headers.get('content-type')).toBe('application/x-weq-direct+json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ kind: 'image', url: image });
    expect(media.directImageUrl).toHaveBeenCalledWith('photo', [20, 10]);
    media.download.mockClear();
    expect((await handleMediaRequest(request(photo, false))).status).toBe(404);
    expect(media.download).toHaveBeenCalledOnce();
  });
});

it('保存探测优先使用现有原件，缺少凭据时不启动宿主正文下载', async () => {
  const media = state.services.mediaDownload;
  const local = join(state.root, 'photo.jpg');
  await writeFile(local, 'cached');
  await withHost(remote, async () => {
    const probe = () => resolveDirectMedia(request(photo, false), () => {});
    media.cachedFile.mockReturnValueOnce(local);
    expect(await probe()).toBeNull();
    expect(media.directImageUrl).not.toHaveBeenCalled();
    media.directImageUrl.mockReturnValueOnce(null);
    expect(await probe()).toBeNull();
    expect(await probe()).toEqual({ kind: 'image', url: image });
    expect(media.download).not.toHaveBeenCalled();
  });
});

it('原片 Range 和封面分别换链，宿主不取正文，命中本地原片时直接返回文件', async () => {
  const movie = 'video?token=movie&msgId=41&conv=123';
  const poster = 'video?token=poster&msgId=41&conv=123&v=thumb';
  const services = state.services;
  services.mediaUrl.resolveVideoUrl.mockResolvedValue('https://fixture.invalid/movie');
  services.mediaUrl.resolveVideoCoverUrl.mockResolvedValue('https://fixture.invalid/cover');
  const fetcher = vi.fn<typeof fetch>();
  await withHost(remote, () =>
    withNetworkTransport(fetcher, async () => {
      expect(await (await handleMediaRequest(request(movie))).json()).toEqual({
        kind: 'video',
        url: 'https://fixture.invalid/movie',
      });
      expect(await (await handleMediaRequest(request(poster))).json()).toEqual({
        kind: 'image',
        url: 'https://fixture.invalid/cover',
      });
      const local = join(state.root, 'movie.mp4');
      await writeFile(local, 'local movie');
      services.fileSearch.findFile.mockResolvedValueOnce({ source: local });
      const response = await handleMediaRequest(request(movie));
      expect(response.status).toBe(206);
      expect(await response.text()).toBe('loca');
      expect(fetcher).not.toHaveBeenCalled();
    }),
  );
});
