import { afterEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { fetchHomeDress, HOME_DRESS_TTL_MS } from '../src/account/home_dress';
import { clearOptionalReadCooldown } from '../src/account/optional_online_read';
import { WebQueryService } from '../src/account/web';
import {
  WebCredentialProvider,
  type WebNative,
  type WebCredential,
} from '../src/account/web/credential';
import { getSelfDress } from '../src/account/web/self_dress';
import { networkFetch } from '@weq/network';

vi.mock('../src/account/web/self_dress', () => ({ getSelfDress: vi.fn() }));
vi.mock('@weq/network', () => ({ networkFetch: vi.fn() }));
afterEach(() => {
  clearOptionalReadCooldown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function make() {
  const nt = {} as WebNative;
  const session = {
    context: { uin: '10001' },
    profileInfo: { getProfileByUin: vi.fn(async () => null) },
  } as unknown as AccountSession;
  const invalidate = vi
    .spyOn(WebCredentialProvider.prototype, 'invalidate')
    .mockImplementation(() => {});
  const ready = vi
    .spyOn(WebCredentialProvider.prototype, 'forDomain')
    .mockResolvedValue({} as WebCredential);
  let generation = 1;
  let currentPid = 1;
  const clear = vi.fn();
  const webQuery = new WebQueryService(
    nt,
    session,
    () => currentPid,
    { 'vip.qq.com': 'sample' },
    clear,
    {
      onlineGeneration: () => generation,
    },
  );
  const read = (pid = 1) => {
    currentPid = pid;
    const n = generation;
    return fetchHomeDress(nt, session, pid, { 'vip.qq.com': 'sample' }, clear, undefined, {
      generation: n,
      current: () => generation === n,
      webQuery,
    });
  };
  return { read, clear, invalidate, ready, change: () => generation++ };
}
it('同一账号主页并发只请求一遍，空快照也有完整的查询时间', async () => {
  const f = make();
  vi.mocked(getSelfDress).mockResolvedValue({ uin: '10001', items: [] });
  const results = await Promise.all(Array.from({ length: 15 }, () => f.read()));
  expect(f.ready).toHaveBeenCalledTimes(1);
  expect(getSelfDress).toHaveBeenCalledTimes(1);
  expect(results[0]?.fetchedAt).toBeGreaterThan(0);
  expect(results).toEqual(Array(15).fill(results[0]));
});
it.each([
  { status: 429, retryAfterMs: 150000 },
  { status: 403, retryAfterMs: 150000 },
])('收到 %o 后换进程仍遵守服务端等待，到期立即恢复', async (error) => {
  vi.useFakeTimers();
  const f = make();
  vi.mocked(getSelfDress)
    .mockRejectedValueOnce(error)
    .mockResolvedValue({ uin: '10001', items: [] });
  await expect(f.read(1)).rejects.toBe(error);
  vi.advanceTimersByTime(149999);
  await expect(f.read(1)).rejects.toThrow('暂停');
  expect(f.ready).toHaveBeenCalledTimes(1);
  expect(getSelfDress).toHaveBeenCalledTimes(1);
  expect(f.invalidate).not.toHaveBeenCalled();
  expect(f.clear).not.toHaveBeenCalled();
  f.change();
  await expect(f.read(2)).rejects.toThrow('暂停');
  expect(f.ready).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  await expect(f.read(2)).resolves.toMatchObject({ tags: [] });
  expect(getSelfDress).toHaveBeenCalledTimes(2);
});
it('准备阶段和返回阶段分别失效时，不再调用后续的资料或预览请求', async () => {
  const f = make();
  const pending = f.read();
  f.change();
  await expect(pending).rejects.toMatchObject({ diagnostic: 'cancelled' });
  expect(getSelfDress).not.toHaveBeenCalled();
  vi.mocked(getSelfDress).mockImplementationOnce(async () => {
    f.change();
    return {
      uin: '10001',
      items: [
        {
          appId: 15,
          kind: '名片',
          itemId: 5,
          name: '测试',
          previewUrl: 'https://fixture.invalid/newPreview1.png',
        },
      ],
    };
  });
  await expect(f.read()).rejects.toMatchObject({ diagnostic: 'cancelled' });
  expect(networkFetch).not.toHaveBeenCalled();
  expect(f.clear).not.toHaveBeenCalled();
});
it('普通网络故障不自动重发，也不误删原来可用的设置', async () => {
  const f = make();
  vi.mocked(getSelfDress)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ uin: '10001', items: [] });
  await expect(f.read()).rejects.toThrow('offline');
  expect(f.ready).toHaveBeenCalledOnce();
  expect(getSelfDress).toHaveBeenCalledOnce();
  expect(f.clear).not.toHaveBeenCalled();
});

it('短期重开复用整份快照（统一 7 天 TTL），过期和未来时间不误用，手动更新仍可读取', async () => {
  vi.useFakeTimers();
  const nt = {} as WebNative;
  const session = {
    context: { uin: '10001' },
    profileInfo: { getProfileByUin: vi.fn(async () => null) },
  } as unknown as AccountSession;
  const ready = vi
    .spyOn(WebCredentialProvider.prototype, 'forDomain')
    .mockResolvedValue({} as WebCredential);
  vi.mocked(getSelfDress).mockResolvedValue({ uin: '10001', items: [] });
  const cached = {
    widgetUrl: '',
    cardUrl: '',
    cardVideoUrl: '',
    screenUrl: '',
    tags: [],
    fetchedAt: Date.now(),
  };
  const read = (startupCache?: typeof cached) =>
    fetchHomeDress(nt, session, 1, undefined, undefined, undefined, {
      current: () => true,
      startupCache,
    });
  await expect(read(cached)).resolves.toBe(cached);
  expect(ready).not.toHaveBeenCalled();
  // 6 小时仍在统一 7 天 TTL 内，继续复用快照。
  vi.advanceTimersByTime(6 * 3600_000);
  await expect(read(cached)).resolves.toBe(cached);
  expect(ready).not.toHaveBeenCalled();
  await read();
  expect(ready).toHaveBeenCalledOnce();
  await read({ ...cached, fetchedAt: Date.now() + 9999 });
  vi.advanceTimersByTime(HOME_DRESS_TTL_MS - 6 * 3600_000);
  await read(cached);
  expect(getSelfDress).toHaveBeenCalledTimes(3);
});
