import { afterEach, expect, it, vi } from 'vitest';
import {
  clearOptionalReadCooldown,
  markOptionalReadAuthRefused,
  OptionalOnlineRead,
  OptionalReadCooldown,
  stopOptionalOnlineRead,
  optionalReadFailure,
} from '../src/account/optional_online_read';
import { WebAuthError } from '../src/account/web/credential';
import { GetUserDressUsing } from '@weqbot/protocol';
import { PeerDressService } from '../src/account/peer_dress';

afterEach(() => {
  clearOptionalReadCooldown();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('按账号和读取目标合并在途与短期结果，进程重用不命中旧缓存', async () => {
  vi.useFakeTimers();
  let generation = 1;
  const get = vi
    .spyOn(GetUserDressUsing, 'invoke')
    .mockResolvedValue({ targetUin: 10001, items: [] });
  const make = () =>
    new PeerDressService(
      { sendPacket: vi.fn() },
      () => 42,
      () => generation,
    );
  const a = make();
  const b = make();
  await Promise.all([a.getUsingDress('10001'), a.getUsingDress('10001')]);
  await a.getUsingDress('10001');
  expect(get).toHaveBeenCalledTimes(1);
  await b.getUsingDress('10001');
  generation++;
  await a.getUsingDress('10001');
  vi.advanceTimersByTime(60_000);
  await a.getUsingDress('10001');
  expect(get).toHaveBeenCalledTimes(4);
  const stale = a.getUsingDress('10002');
  generation++;
  await expect(stale).rejects.toThrow('切换');
});

it('限流后同类读取停止，遵守较长的 Retry-After，其他账号不受影响', async () => {
  vi.useFakeTimers();
  const a = new OptionalOnlineRead<string>(0);
  const b = new OptionalOnlineRead<string>(0);
  const load = vi
    .fn(async () => 'ok')
    .mockRejectedValueOnce({ kind: 'rate-limit', retryAfterMs: 120_000 });
  await expect(a.read('1', load)).rejects.toMatchObject({ kind: 'rate-limit' });
  await expect(b.read('1', load)).resolves.toBe('ok');
  vi.advanceTimersByTime(119_999);
  expect(stopOptionalOnlineRead(await a.read('2', load).catch((error) => error))).toBe(true);
  expect(load).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  await expect(a.read('2', load)).resolves.toBe('ok');
  expect(load).toHaveBeenCalledTimes(3);
});

it('取消、无结果和普通网络失败不缓存，也不锁住其他查询；并发有上限', async () => {
  const reads = new OptionalOnlineRead<string | null>(30_000);
  const load = vi
    .fn(async (): Promise<string | null> => 'ok')
    .mockRejectedValueOnce({ name: 'AbortError' })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(null);
  await expect(reads.read('1', load)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(reads.read('1', load)).rejects.toThrow('offline');
  await expect(reads.read('1', load)).resolves.toBeNull();
  await expect(reads.read('1', load)).resolves.toBe('ok');
  const gate = Promise.withResolvers<string>();
  const active = Array.from({ length: 8 }, (_, i) => reads.read('x' + i, () => gate.promise));
  await expect(reads.read('overflow', load)).rejects.toThrow('已暂停');
  gate.resolve('ok');
  await Promise.all(active);
  await expect(reads.read('overflow', load)).resolves.toBe('ok');
});

it('同目标不同前导零合并，失效的请求失败也不得触发回退', async () => {
  const gate = Promise.withResolvers<never>();
  let generation = 1;
  const request = vi.spyOn(GetUserDressUsing, 'invoke').mockImplementation(() => gate.promise);
  const service = new PeerDressService(
    { sendPacket: vi.fn() },
    () => 1,
    () => generation,
  );
  const queued = ['010001', '10001'].map((uin) =>
    service.getUsingDress(uin).catch((error) => error),
  );
  expect(request).toHaveBeenCalledTimes(1);
  generation++;
  gate.reject(new Error('timeout'));
  for (const error of await Promise.all(queued)) {
    expect(error).toMatchObject({ diagnostic: 'cancelled' });
    expect(stopOptionalOnlineRead(error)).toBe(true);
  }
  for (const uin of ['', '0', 'abc', '9007199254740993'])
    await expect(service.getUsingDress(uin)).rejects.toThrow('无效');
  expect(request).toHaveBeenCalledTimes(1);
});

it('失效的读取不会启动工作、污染近期缓存或误用上一轮的未完成结果', async () => {
  const reads = new OptionalOnlineRead<string>(60_000);
  const load = vi.fn(async () => 'new');
  await expect(reads.read('target', load, () => false)).rejects.toMatchObject({
    diagnostic: 'cancelled',
  });
  expect(load).not.toHaveBeenCalled();
  let current = true;
  const gate = Promise.withResolvers<string>();
  const first = reads.read(
    'target',
    () => gate.promise,
    () => current,
  );
  current = false;
  gate.resolve('stale');
  await expect(first).rejects.toMatchObject({ diagnostic: 'cancelled' });
  await expect(reads.read('target', load)).resolves.toBe('new');
  expect(load).toHaveBeenCalledOnce();
});

it.each([
  { kind: 'rate-limit', retryAfterMs: 120_000 },
  { status: 429, retryAfterMs: 120_000 },
  { status: 403, retryAfterMs: 120_000 },
])('切换期间仍遵守明确的服务端限制 %o', async (error) => {
  vi.useFakeTimers();
  let generation = 1;
  const reads = new OptionalOnlineRead<string>(
    0,
    new OptionalReadCooldown('74003', 'vip', () => generation),
  );
  const load = vi.fn(async () => 'after');
  const pending = reads.read(
    '1',
    async () => {
      generation++;
      throw error;
    },
    () => generation === 1,
  );
  await expect(pending).rejects.toMatchObject({ diagnostic: 'cancelled' });
  generation++;
  vi.advanceTimersByTime(119_999);
  await expect(reads.read('2', load)).rejects.toThrow('暂停');
  expect(load).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  await expect(reads.read('2', load)).resolves.toBe('after');
});

it('账号同用途只共享明确等待，迟来的较短等待不会覆盖更长时限，剩余时间向上取整', async () => {
  vi.useFakeTimers();
  const gate = new OptionalReadCooldown('74001', 'peer-dress');
  const reopened = () => new OptionalReadCooldown('74001', 'peer-dress');
  gate.record({ status: 429, retryAfterMs: 120_100, message: '进程已切换' }, false);
  vi.advanceTimersByTime(10_000);
  reopened().record({ status: 403 });
  expect(() => new OptionalReadCooldown('74002', 'peer-dress').requireReady()).not.toThrow();
  expect(() => new OptionalReadCooldown('74001', 'own-dress').requireReady()).not.toThrow();
  const load = vi.fn(async () => 'new');
  const blocked = await new OptionalOnlineRead(0, reopened()).read('new', load).catch((e) => e);
  expect(optionalReadFailure('装扮', blocked).message).toContain('111 秒');
  expect(reopened().record(blocked)).toBe(0);
  expect(load).not.toHaveBeenCalled();
  vi.advanceTimersByTime(110_099);
  expect(() => reopened().requireReady()).toThrow('1 秒');
  vi.advanceTimersByTime(1);
  expect(() => gate.requireReady()).not.toThrow();
  await expect(new OptionalOnlineRead(0, reopened()).read('new', load)).resolves.toBe('new');
  expect(load).toHaveBeenCalledOnce();
});

it('普通单次 WebAuthError 不触发 60 秒全局冷却，换票仍被拒标记才触发，且 PID 变更与显式清理可清空冷却', () => {
  vi.useFakeTimers();
  let pid = 100;
  const gate = new OptionalReadCooldown('74010', 'peer-dress', () => pid);

  const plainAuth = new WebAuthError('ticket expired', -3000);
  expect(stopOptionalOnlineRead(plainAuth)).toBe(false);
  expect(gate.record(plainAuth)).toBe(0);
  expect(() => gate.requireReady()).not.toThrow();

  const refusedAuth = markOptionalReadAuthRefused(new WebAuthError('still refused', -3000));
  expect(stopOptionalOnlineRead(refusedAuth)).toBe(true);
  expect(gate.record(refusedAuth)).toBe(60_000);
  expect(() => gate.requireReady()).toThrow('暂停');

  // QQ 重连换 PID 后旧冷却自动失效。
  pid = 200;
  expect(() => gate.requireReady()).not.toThrow();

  // 换 PID 后尚未读取 active() 即记录同刻或更短鉴权冷却时，新 PID 冷却不能被旧 PID 误清。
  gate.record(refusedAuth);
  pid = 300;
  expect(gate.record(refusedAuth)).toBe(60_000);
  expect(() => gate.requireReady()).toThrow('暂停');
  clearOptionalReadCooldown('74010');

  // 显式清理仅影响指定账号。
  const other = new OptionalReadCooldown('74011', 'peer-dress', () => 300);
  gate.record({ status: 429, retryAfterMs: 90_000 });
  other.record({ status: 429, retryAfterMs: 90_000 });
  clearOptionalReadCooldown('74010');
  expect(() => gate.requireReady()).not.toThrow();
  expect(() => other.requireReady()).toThrow('暂停');
});
