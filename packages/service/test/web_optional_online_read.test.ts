import { afterEach, expect, it, vi } from 'vitest';
import { WebQueryService } from '../src/account/web';
import {
  WebAuthError,
  WebCredentialProvider,
  type WebCredential,
} from '../src/account/web/credential';
import { getFriendDress } from '../src/account/web/friend_dress';
import { stopOptionalOnlineRead } from '../src/account/optional_online_read';

vi.mock('../src/account/web/friend_dress', () => ({ getFriendDress: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function make(generation: () => number, uin = '10001') {
  return new WebQueryService(
    {} as never,
    { context: { uin } } as never,
    () => 1,
    undefined,
    undefined,
    { onlineGeneration: generation },
  );
}

it('可选查询授权失效后停止本次读取，不会在同一个请求中重放或继续补查', async () => {
  const load = vi
    .spyOn(WebCredentialProvider.prototype, 'forDomain')
    .mockResolvedValue({} as WebCredential);
  const invalidate = vi
    .spyOn(WebCredentialProvider.prototype, 'invalidate')
    .mockImplementation(() => {});
  const error = new WebAuthError('invalid');
  vi.mocked(getFriendDress).mockRejectedValueOnce(error);
  const service = make(() => 1);
  await expect(service.getFriendDress('010002')).rejects.toBe(error);
  await expect(service.getFriendDress('10003')).rejects.toThrow('暂停');
  expect(load).toHaveBeenCalledTimes(1);
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(getFriendDress).toHaveBeenCalledTimes(1);
  expect(getFriendDress).toHaveBeenCalledWith({}, '10002');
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
