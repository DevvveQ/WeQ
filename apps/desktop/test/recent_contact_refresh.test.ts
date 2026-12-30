import { act, createElement as h, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useRecentContactHeadRefresh } from '../src/renderer/src/hooks/useRecentContactHeadRefresh';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture(options?: Parameters<typeof useRecentContactHeadRefresh>[2]) {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const load = vi.fn(async () => ({ isError: false }));
  let request!: ReturnType<typeof useRecentContactHeadRefresh>;
  function Probe({ scope }: { scope: string }) {
    request = useRecentContactHeadRefresh(load, scope, options);
    return null;
  }
  const render = (scope = 'source-a') => {
    act(() => root.render(h(StrictMode, null, h(Probe, { scope }))));
  };
  const unmount = () => act(() => root.unmount());
  cleanups.push(unmount);
  render();
  return {
    load,
    render,
    request: () => request(),
    known: () => request('known'),
    runNow: () => request.runNow(),
    callback: () => request,
    unmount,
  };
}

it('隐藏时合并已有会话的连续变更，保留首轮、定期校准和最后一轮，空闲不轮询', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const f = fixture();
  for (let i = 0; i < 60; i++) {
    f.known();
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(f.load).toHaveBeenCalledTimes(12);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(13);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.load).toHaveBeenCalledTimes(13);
});

it('新会话和切回前台都提前执行待刷新项，前台事件维持原有延迟', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const f = fixture();
  f.known();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledOnce();
  f.known();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.load).toHaveBeenCalledOnce();
  f.request();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(2);
  f.known();
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(3);
  f.known();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.load).toHaveBeenCalledTimes(4);
});

it('调用方自管前台恢复时不抢跑，runNow 清掉挂起校准，未执行就再隐藏仍补查', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const f = fixture({ resumeOnVisible: false });
  f.known();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledOnce();
  f.known();
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledOnce();
  await f.runNow();
  expect(f.load).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.load).toHaveBeenCalledTimes(2);

  visibility.mockReturnValue('hidden');
  f.known();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(3);
  f.known();
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  visibility.mockReturnValue('hidden');
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.load).toHaveBeenCalledTimes(4);
});

it('切换账号丢弃等待中的后台校准，新账号首轮正常刷新', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const f = fixture();
  f.known();
  await vi.advanceTimersByTimeAsync(100);
  f.known();
  f.render('source-b');
  f.known();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(6000);
  expect(f.load).toHaveBeenCalledTimes(2);
});

it('开发模式 effect 重挂载后，新消息仍触发最新会话查询，并合并同轮事件', async () => {
  const f = fixture();
  f.request();
  f.request();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledOnce();
  expect(f.load).toHaveBeenLastCalledWith({ cancelRefetch: false });
  f.request();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(2);
});

it('换来源取消旧定时任务，新来源继续刷新，卸载后不再查询', async () => {
  const f = fixture();
  f.request();
  f.render('source-b');
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).not.toHaveBeenCalled();
  f.request();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledOnce();
  f.request();
  f.unmount();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.load).toHaveBeenCalledOnce();
  cleanups.length = 0;
});

it('同来源重绘保留排队刷新，旧来源的迟到回调不会刷新新账号', async () => {
  const f = fixture();
  f.request();
  f.render();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledOnce();
  const oldRequest = f.callback();
  f.render('source-b');
  oldRequest();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledOnce();
  f.request();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.load).toHaveBeenCalledTimes(2);
});
