// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/src/lib/remoteClient', () => ({ isRemoteClient: () => true }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('Remote 本机缓存状态或记录读取挂起时超时退回，且状态超时后允许后续恢复', async () => {
  vi.useFakeTimers();
  const hang = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('aborted', 'AbortError')),
      );
    });
  let statusCalls = 0;
  const recordStarted = Promise.withResolvers<void>();
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/_weq-remote-local/cache') {
      statusCalls += 1;
      if (statusCalls === 1) return hang(url, init);
      return Promise.resolve(
        new Response(
          JSON.stringify({ bytes: 0, limit: 1024 * 1024, generation: 'g1', cleared: false }),
          { status: 200, headers: { 'x-weq-data-cache': '1' } },
        ),
      );
    }
    recordStarted.resolve();
    return hang(url, init);
  });
  vi.stubGlobal('fetch', fetchMock);
  const { getRemoteCacheRecord, remoteDataCacheStatus } = await import(
    '../src/renderer/src/lib/remoteDataCache'
  );

  // 首次状态探测挂起 -> 超时返回 undefined，不阻塞进入会话。
  const first = getRemoteCacheRecord('window-a');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await first).toBeUndefined();
  expect(statusCalls).toBe(1);

  // 恢复后可重新拿到状态；单条记录读取挂起时仍会在 2 秒后退回 undefined。
  expect(await remoteDataCacheStatus()).toMatchObject({ generation: 'g1' });
  expect(statusCalls).toBe(2);
  const second = getRemoteCacheRecord('window-b');
  await recordStarted.promise;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await second).toBeUndefined();
});
