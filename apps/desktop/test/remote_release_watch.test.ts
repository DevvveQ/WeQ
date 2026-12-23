import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { notifyRemoteReload, watchRemoteRelease } from '../src/renderer/src/lib/remoteWebStartup';
import { setRemoteWorkspaceCheckPending } from '../src/renderer/src/lib/remoteWorkspaceCheck';
import { useViewState } from '../src/renderer/src/state/view';
import { useToast } from '../src/renderer/src/components/Toast.shared';

vi.mock('../src/renderer/src/lib/remoteClient', () => ({ isRemoteClient: () => true }));
vi.mock('../src/renderer/src/trpc/client', () => ({ trpc: {} }));

const current = 'a'.repeat(64);
const next = 'b'.repeat(64);
let hidden: boolean;
let versionMeta: HTMLMetaElement;
let close: (() => void) | undefined;
const reload = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal('location', { hostname: '127.0.0.1', reload });
  vi.stubGlobal('requestIdleCallback', undefined);
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  hidden = false;
  reload.mockClear();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  versionMeta = document.createElement('meta');
  versionMeta.name = 'weq-local-web-release';
  versionMeta.content = current;
  document.head.append(versionMeta);
  useViewState.setState({ view: 'main' });
  setRemoteWorkspaceCheckPending(false);
});

afterEach(() => {
  close?.();
  close = undefined;
  versionMeta.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function reply(version: string, waiting = true) {
  return new Response(version, {
    headers: {
      'X-WeQ-Local-Release': '1',
      ...(waiting ? { 'X-WeQ-Local-Release-Wait': '1' } : {}),
    },
  });
}

it.each([
  [false, 180],
  [true, 61],
])('15 分钟稳态只发实际所需的本地请求，支持等待=%s', async (waiting, expected) => {
  const starts: number[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    starts.push(Date.now());
    if (new URL(url, 'http://127.0.0.1').searchParams.has('since'))
      await new Promise<void>((done) => window.setTimeout(done, 15_000));
    return reply(current, waiting);
  });
  close = watchRemoteRelease();
  await vi.advanceTimersByTimeAsync(900_000);
  expect(starts.filter((at) => at < 900_000)).toHaveLength(expected);
  expect(reload).not.toHaveBeenCalled();
});

it('隐藏页面中止版本等待，新版就绪只通知，不重载当前页面', async () => {
  const waiting: AbortSignal[] = [];
  let deliver: ((res: Response) => void) | undefined;
  const fetchVersion = vi.fn(async (url: string, { signal }: { signal: AbortSignal }) => {
    expect(new URL(url, 'http://127.0.0.1').searchParams.get('notice')).toBe('1');
    if (!url.includes('since=')) return reply(current);
    waiting.push(signal);
    return new Promise<Response>((resolve, reject) => {
      deliver = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  vi.stubGlobal('fetch', fetchVersion);
  close = watchRemoteRelease();
  await vi.advanceTimersByTimeAsync(1);
  expect(waiting).toHaveLength(1);
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  expect(waiting[0]!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetchVersion).toHaveBeenCalledTimes(2);
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  expect(waiting).toHaveLength(2);
  deliver?.(reply(next));
  await vi.advanceTimersByTimeAsync(4_000);
  expect(reload).not.toHaveBeenCalled();
  const [notice] = useToast.getState().toasts;
  expect(notice?.action?.label).toBe('连接菜单');
  const openMenu = vi.fn();
  window.weqRemoteShell = { openMenu };
  try {
    notice?.action?.run();
    expect(openMenu).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    delete window.weqRemoteShell;
  }
});

it('直连在线页无本地版本标记时，兼容旧网关不将旧缓存误报为更新，新网关仍可接收后续升级', async () => {
  versionMeta.remove();
  const upgraded = 'c'.repeat(64);
  const oldFetch = vi.fn(async () => reply(current));
  vi.stubGlobal('fetch', oldFetch);
  close = watchRemoteRelease();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(oldFetch).toHaveBeenCalledTimes(1);
  expect(useToast.getState().toasts).toHaveLength(0);
  close();

  let calls = 0;
  const newFetch = vi.fn(async () => {
    calls += 1;
    if (calls === 1) return reply('');
    if (calls === 2) return reply(current);
    if (calls === 3) return reply(upgraded);
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal('fetch', newFetch);
  close = watchRemoteRelease();
  await vi.advanceTimersByTimeAsync(50);
  expect(calls).toBe(4);
  expect(useToast.getState().toasts).toHaveLength(1);
  expect(useToast.getState().toasts[0]?.title).toBe('WeQ 界面更新已就绪');
});

it('新版手机壳在横幅直接提供立即更新，失败后可重试；开发重载直接刷新当前页面', () => {
  const openMenu = vi.fn();
  const reloadRelease = vi.fn();
  window.weqRemoteShell = { openMenu, reloadRelease };
  try {
    notifyRemoteReload('d'.repeat(64), 'release');
    const [releaseToast] = useToast.getState().toasts;
    expect(releaseToast?.action?.label).toBe('立即更新');
    expect(releaseToast?.summary).toContain('不断开当前连接');
    releaseToast?.action?.run();
    releaseToast?.action?.run();
    expect(reloadRelease).toHaveBeenCalledTimes(1);
    expect(openMenu).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('weq-remote-reload-failed'));
    expect(useToast.getState().toasts[0]?.summary).toContain('暂时无法更新界面');
    useToast.getState().toasts[0]?.action?.run();
    expect(reloadRelease).toHaveBeenCalledTimes(2);

    notifyRemoteReload('hmr-test', 'reload');
    const [hmrToast] = useToast.getState().toasts;
    expect(hmrToast?.action?.label).toBe('立即更新');
    hmrToast?.action?.run();
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    delete window.weqRemoteShell;
  }
});
