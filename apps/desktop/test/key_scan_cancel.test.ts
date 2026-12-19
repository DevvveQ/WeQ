// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wonderfulToolsRouter } from '../src/main/ipc/routers/wonderful_tools';

const f = vi.hoisted(() => ({
  progress: vi.fn(),
  direct: vi.fn(),
  directWithProgress: vi.fn(),
  elevated: vi.fn(),
  dbPath: vi.fn(),
  pid: vi.fn(),
}));

vi.mock('../src/main/ipc/trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  return initTRPC.create();
});
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({}),
  rememberAccountUid: vi.fn(),
  requireBootstrap: () => ({}),
  requirePlatform: () => ({
    ntMsgDbPath: f.dbPath,
    resolveQqPid: f.pid,
    native: {
      ntHelper: {
        scanKeyFromDatabase: f.direct,
        scanKeyFromDatabaseWithProgress: f.directWithProgress,
      },
    },
  }),
}));
vi.mock('../src/main/ipc/routers/bootstrap', () => ({
  ensureUidForUin: vi.fn(async () => 'synthetic-uid'),
}));
vi.mock('../src/main/key_scan_elevation', () => ({ scanKeyElevated: f.elevated }));
vi.mock('../src/main/capture_session', () => ({
  probeCaptureBackend: vi.fn(),
  resolveAccountRows: vi.fn(async () => []),
  resolveOnlineInstances: vi.fn(async () => []),
  startAccountCapture: vi.fn(),
  stopAccountCapture: vi.fn(),
  takeAccountFrames: vi.fn(),
}));
vi.mock('@weq/service', () => ({
  fetchOtherDeviceDatabaseKey: vi.fn(),
  getHost: vi.fn(),
  getLogger: () => ({ child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }),
  LoginAccountToolService: class {},
  loginDbPaths: [],
  resolveLoginAccountDir: vi.fn(),
}));
vi.mock('@weq/db', () => ({ withQqFileWrite: vi.fn() }));
vi.mock('@weq/codec/raw', () => ({ rvNodesToJson: vi.fn(), tryDecodeAuto: vi.fn() }));

beforeEach(() => {
  f.progress.mockReset();
  f.direct.mockReset();
  f.directWithProgress.mockReset();
  f.elevated.mockReset();
  f.dbPath.mockReset().mockReturnValue('/synthetic/nt_msg.db');
  f.pid.mockReset().mockReturnValue(42);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function subscribe(caller: ReturnType<typeof wonderfulToolsRouter.createCaller>) {
  const seen: unknown[] = [];
  const subscription = (await caller.onKeyScanProgress()).subscribe({
    next: (value) => seen.push(value),
    error: () => {},
    complete: () => {},
  });
  await Promise.resolve();
  return { seen, subscription };
}

describe('密钥扫描取消', () => {
  it('同进程原生扫描不可被打断时立即返回取消，并屏蔽后续进度与迟到结果', async () => {
    const pending = Promise.withResolvers<{ success: boolean; key: string }>();
    let notify: ((error: Error | null, progress: unknown) => void) | undefined;
    f.directWithProgress.mockImplementation(
      (_db: string, _pid: number, callback?: typeof notify) => {
        notify = callback;
        return pending.promise;
      },
    );

    const caller = wonderfulToolsRouter.createCaller({});
    const progress = await subscribe(caller);
    const scan = caller.scanKey({ uin: '10001', requestId: 'request-cancel-1' });
    await vi.waitFor(() => expect(notify).toBeDefined());
    notify?.(null, { phase: 'anchor', percent: 10, message: '锚点扫描' });
    await vi.waitFor(() => expect(progress.seen).toHaveLength(1));

    await expect(caller.cancelKeyScan({ requestId: 'request-cancel-1' })).resolves.toEqual({
      cancelled: true,
    });
    await expect(scan).resolves.toEqual({
      success: false,
      cancelled: true,
      pid: 42,
      key: undefined,
    });

    notify?.(null, { phase: 'strong', percent: 90, message: '迟到进度' });
    pending.resolve({ success: true, key: 'synthetic-late-secret' });
    await Promise.resolve();
    expect(progress.seen).toHaveLength(1);
    progress.subscription.unsubscribe();
    await expect(caller.cancelKeyScan({ requestId: 'request-cancel-1' })).resolves.toEqual({
      cancelled: false,
    });
  });

  it('直接扫描完成后、提权重试前取消，不再进入提权', async () => {
    const direct = Promise.withResolvers<{ success: boolean; error: string }>();
    f.direct.mockReturnValue(direct.promise);
    f.directWithProgress.mockImplementation((db: string, pid: number) => f.direct(db, pid));
    const caller = wonderfulToolsRouter.createCaller({});
    const scan = caller.scanKey({ uin: '10001', requestId: 'request-cancel-2' });
    await vi.waitFor(() => expect(f.direct).toHaveBeenCalled());
    await caller.cancelKeyScan({ requestId: 'request-cancel-2' });
    direct.resolve({ success: false, error: 'permission denied' });
    await expect(scan).resolves.toEqual({
      success: false,
      cancelled: true,
      pid: 42,
      key: undefined,
    });
    expect(f.elevated).not.toHaveBeenCalled();
  });

  it('提权路径把取消信号传给 scanKeyElevated 并返回取消结果', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.spyOn(process, 'geteuid').mockReturnValue(1000);
    f.direct.mockResolvedValue({ success: false, error: 'permission denied' });
    f.directWithProgress.mockImplementation((db: string, pid: number) => f.direct(db, pid));
    let started: (() => void) | undefined;
    f.elevated.mockImplementation(
      (options: {
        signal: AbortSignal;
        onProgress: (progress: { phase: string; percent: number; message: string }) => void;
      }) => {
        started = () => {
          options.onProgress({ phase: 'strong', percent: 50, message: '提权扫描' });
        };
        return new Promise((resolve) => {
          options.signal.addEventListener('abort', () =>
            resolve({ success: false, error: '已取消扫描' }),
          );
        });
      },
    );

    const caller = wonderfulToolsRouter.createCaller({});
    const progress = await subscribe(caller);
    const scan = caller.scanKey({ uin: '10001', requestId: 'request-cancel-3' });
    await vi.waitFor(() => expect(started).toBeDefined());
    started?.();
    await vi.waitFor(() => expect(progress.seen).toHaveLength(1));
    await caller.cancelKeyScan({ requestId: 'request-cancel-3' });
    await expect(scan).resolves.toMatchObject({ cancelled: true, pid: 42 });
    expect(f.elevated.mock.calls[0]?.[0]).toMatchObject({ signal: expect.any(AbortSignal) });
    progress.subscription.unsubscribe();
    if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
  });
});
