import { afterEach, expect, it, vi } from 'vitest';
import { MUTUAL_MARK_CACHE_TTL_MS, WebQueryService } from '../src/account/web';
import {
  WebAuthError,
  WebCredentialProvider,
  type WebCredential,
} from '../src/account/web/credential';
import { getFriendDress } from '../src/account/web/friend_dress';
import { getFriendMutualMark } from '../src/account/web/friend_mutualmark';
import {
  clearOptionalReadCooldown,
  stopOptionalOnlineRead,
} from '../src/account/optional_online_read';

vi.mock('../src/account/web/friend_dress', () => ({ getFriendDress: vi.fn() }));
vi.mock('../src/account/web/friend_mutualmark', () => ({ getFriendMutualMark: vi.fn() }));
afterEach(() => {
  clearOptionalReadCooldown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function make(generation: () => number, uin = '10001', resolvePid = () => 1) {
  return new WebQueryService(
    {} as never,
    { context: { uin } } as never,
    resolvePid,
    undefined,
    undefined,
    { onlineGeneration: generation },
  );
}

it('单次常规 WebAuthError 只驱逐旧票重取且不触发 60 秒冷却；换票仍被拒才进入冷却', async () => {
  const load = vi
    .spyOn(WebCredentialProvider.prototype, 'forDomain')
    .mockResolvedValue({} as WebCredential);
  const invalidate = vi
    .spyOn(WebCredentialProvider.prototype, 'invalidate')
    .mockImplementation(() => {});
  const expired = new WebAuthError('expired');
  // 1) 单次票据过期：驱逐旧票重取后恢复，不触发全局冷却。
  vi.mocked(getFriendDress).mockRejectedValueOnce(expired).mockResolvedValueOnce(null);
  const service = make(() => 1);
  await expect(service.getFriendDress('010002')).resolves.toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(getFriendDress).toHaveBeenCalledTimes(2);
  expect(getFriendDress).toHaveBeenCalledWith({}, '10002');

  // 2) 换票重取后仍然被拒：认定为真实拒绝并触发冷却，阻止后续读取。
  const refused = new WebAuthError('still-refused');
  vi.mocked(getFriendDress).mockRejectedValueOnce(expired).mockRejectedValueOnce(refused);
  await expect(service.getFriendDress('10003')).rejects.toBe(refused);
  await expect(service.getFriendDress('10004')).rejects.toThrow('暂停');
  expect(load).toHaveBeenCalledTimes(4);
  expect(invalidate).toHaveBeenCalledTimes(3);
  expect(getFriendDress).toHaveBeenCalledTimes(4);
});

it('等待期间重新上线不继续发送，旧回复也不会使新一轮失效', async () => {
  let generation = 1;
  const service = make(() => generation, '10004');
  const gate = Promise.withResolvers<WebCredential>();
  const load = vi
    .spyOn(WebCredentialProvider.prototype, 'forDomain')
    .mockImplementationOnce(() => gate.promise)
    .mockResolvedValue({} as WebCredential);
  const invalidate = vi
    .spyOn(WebCredentialProvider.prototype, 'invalidate')
    .mockImplementation(() => {});
  const pending = service.getFriendDress('10002');
  generation++;
  gate.resolve({} as WebCredential);
  expect(stopOptionalOnlineRead(await pending.catch((error) => error))).toBe(true);
  expect(getFriendDress).not.toHaveBeenCalled();
  vi.mocked(getFriendDress).mockImplementationOnce(async () => {
    generation++;
    throw new WebAuthError('old');
  });
  await expect(service.getFriendDress('10002')).rejects.toMatchObject({ diagnostic: 'cancelled' });
  expect(invalidate).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(2);
  vi.mocked(getFriendDress).mockResolvedValueOnce(null);
  await expect(service.getFriendDress('10002')).resolves.toBeNull();
  expect(load).toHaveBeenCalledTimes(3);
});

it('同账号装扮等待生效后，正在准备的读取与重建服务不得继续发出请求', async () => {
  const pending = Promise.withResolvers<WebCredential>();
  const load = vi
    .spyOn(WebCredentialProvider.prototype, 'forDomain')
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue({} as WebCredential);
  const seed = '74102';
  const first = make(() => 1, seed);
  const ready = first.getFriendDress('10002');
  vi.mocked(getFriendDress).mockRejectedValueOnce({ status: 429, retryAfterMs: 120_000 });
  await expect(make(() => 2, seed).getFriendDress('10003')).rejects.toMatchObject({ status: 429 });
  pending.resolve({} as WebCredential);
  await expect(ready).rejects.toThrow('暂停');
  await expect(make(() => 3, seed).getFriendDress('10004')).rejects.toThrow('暂停');
  expect(load).toHaveBeenCalledTimes(2);
  expect(getFriendDress).toHaveBeenCalledOnce();
});

it('WebQueryService 实例级 mutualMark 15 分钟 TTL 缓存、并发单飞与 clearMutualMarkCache 隔离', async () => {
  vi.useFakeTimers();
  vi.spyOn(WebCredentialProvider.prototype, 'forDomain').mockResolvedValue({
    uin: '10001',
    skey: '',
    pskey: 'ti-p',
  });
  const gate = Promise.withResolvers<{ targetUin: string; categories: never[] }>();
  vi.mocked(getFriendMutualMark)
    .mockImplementationOnce(() => gate.promise)
    .mockResolvedValue({ targetUin: '20002', categories: [] });

  const service = make(() => 1, '74200');
  const first = service.getFriendMutualMark('20002');
  const second = service.getFriendMutualMark('20002');
  gate.resolve({ targetUin: '20002', categories: [] });
  expect(await Promise.all([first, second])).toEqual([
    { targetUin: '20002', categories: [] },
    { targetUin: '20002', categories: [] },
  ]);
  expect(getFriendMutualMark).toHaveBeenCalledTimes(1);

  // 15 分钟 TTL 内直接命中缓存。
  vi.advanceTimersByTime(MUTUAL_MARK_CACHE_TTL_MS - 1);
  await service.getFriendMutualMark('20002');
  expect(getFriendMutualMark).toHaveBeenCalledTimes(1);

  // 超期后重新请求。
  vi.advanceTimersByTime(1);
  await service.getFriendMutualMark('20002');
  expect(getFriendMutualMark).toHaveBeenCalledTimes(2);

  // clearMutualMarkCache 立即失效缓存。
  service.clearMutualMarkCache();
  await service.getFriendMutualMark('20002');
  expect(getFriendMutualMark).toHaveBeenCalledTimes(3);
});

it('WebQueryService 支持 pid === 0 离线消费 seeded p_skey，过期时只驱逐 seed 不触发冷却', async () => {
  const dropped: string[] = [];
  const service = new WebQueryService(
    {} as never,
    { context: { uin: '74201' } } as never,
    () => 0,
    { 'vip.qq.com': 'seed-p' },
    (domain) => dropped.push(domain),
  );
  vi.mocked(getFriendDress).mockRejectedValueOnce(new WebAuthError('expired'));
  await expect(service.getFriendDress('20002')).rejects.toBeInstanceOf(WebAuthError);
  expect(dropped).toEqual(['vip.qq.com']);
  // 未进入冷却，再次读取直接报缺在线票据而非“已暂停”。
  await expect(service.getFriendDress('20003')).rejects.toThrow('QQ 未在线');
});
