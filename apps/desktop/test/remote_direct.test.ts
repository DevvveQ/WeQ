// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { remoteDirectMinVersion, tryRemoteDirect } from '../src/renderer/src/lib/remoteDirect';
vi.mock('../src/renderer/src/lib/remoteClient', () => ({ isRemoteClient: () => true }));
const source = {
  url: 'https://ftn.qq.com/ftn_handler/abcd/',
  kind: 'file' as const,
  name: 'fixture.zip',
};
const capability = (version?: number) =>
  new Response(null, {
    status: 204,
    headers: {
      'X-WeQ-Direct': '1',
      ...(version ? { 'X-WeQ-Direct-Version': String(version) } : {}),
    },
  });
function setup() {
  const fetcher = vi.fn<typeof fetch>();
  const saveDirectFile = vi.fn();
  vi.stubGlobal('location', { hostname: '127.0.0.1' });
  vi.stubGlobal('window', { weqRemoteLinks: { saveDirectFile } });
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, saveDirectFile };
}
afterEach(() => vi.unstubAllGlobals());
it('旧客户端不换链，下载失败只交还一次', async () => {
  const { fetcher, saveDirectFile } = setup();
  const resolve = vi.fn(async () => source);
  const { signal } = new AbortController();
  fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await tryRemoteDirect(resolve, signal)).toBe(false);
  expect(resolve).not.toHaveBeenCalled();
  fetcher
    .mockResolvedValueOnce(capability())
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  expect(await tryRemoteDirect(resolve, signal)).toBe(false);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(saveDirectFile).not.toHaveBeenCalled();
});
it('只把本机文件标识和文件名交给 Android，取消后不再下载', async () => {
  const { fetcher, saveDirectFile } = setup();
  const controller = new AbortController();
  const id = 'a'.repeat(32);
  fetcher
    .mockResolvedValueOnce(capability())
    .mockResolvedValueOnce(Response.json({ id, name: source.name }));
  expect(await tryRemoteDirect(async () => source, controller.signal)).toBe(true);
  expect(saveDirectFile).toHaveBeenCalledWith(id, source.name);
  fetcher.mockResolvedValueOnce(capability());
  await expect(
    tryRemoteDirect(async () => {
      controller.abort();
      return source;
    }, controller.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it('第二批来源要求网关版本 2，避免把新地址交给旧网关', async () => {
  expect(remoteDirectMinVersion({ kind: 'url', url: '/_media/flashpic?token=x' })).toBe(2);
  expect(remoteDirectMinVersion({ kind: 'url', url: '/_media/album?src=x' })).toBe(2);
  expect(remoteDirectMinVersion({ kind: 'url', url: '/_media/ptt?format=raw' })).toBe(2);
  expect(remoteDirectMinVersion({ kind: 'url', url: '/_media/ptt?t=1' })).toBe(1);
  const { fetcher, saveDirectFile } = setup();
  const { signal } = new AbortController();
  const resolve = vi.fn(async () => ({
    url: 'https://grouptalk.c2c.qq.com/qqdownloadftnv5?rkey=1&isthumb=0',
    kind: 'file' as const,
    name: 'doc.pdf',
  }));
  // v1 gateway stops before calling resolve when minVersion === 2.
  fetcher.mockResolvedValueOnce(capability(1));
  expect(await tryRemoteDirect(resolve, signal, 2)).toBe(false);
  expect(resolve).not.toHaveBeenCalled();
  // chat-file starts at minVersion === 1, and still skips POST on v1 if it resolves to grouptalk.
  fetcher.mockResolvedValueOnce(capability(1));
  expect(await tryRemoteDirect(resolve, signal, 1)).toBe(false);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  // v2 gateway succeeds.
  const id = 'b'.repeat(32);
  fetcher
    .mockResolvedValueOnce(capability(2))
    .mockResolvedValueOnce(Response.json({ id, name: 'doc.pdf' }));
  expect(await tryRemoteDirect(resolve, signal, 1)).toBe(true);
  expect(saveDirectFile).toHaveBeenCalledWith(id, 'doc.pdf');
});
