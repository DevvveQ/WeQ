// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginStartupRecovery, isStartupSafeMode } from '../src/main/startup_recovery';
import { assertFullModeSource, fullModeAllowed } from '../src/main/context/full_mode';
import { manualRestartArgs } from '../src/main/startup_window';

let root: string;
const warn = vi.fn();
const launch = (args: string[] = []) => beginStartupRecovery(root, args, warn);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'weq-startup-'));
  warn.mockReset();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

it('连续两次启动中断后进入安全模式，正常退出即清除，不覆写在线偏好', () => {
  const settings = { autoAttachQq: true };
  const host = { account: {}, bootstrap: { userConfig: { getSettings: () => settings } } };
  launch();
  expect(fullModeAllowed(host)).toBe(true);
  launch();
  expect(isStartupSafeMode()).toBe(false);
  const recovery = launch();
  expect(recovery.manual).toBe(false);
  expect(isStartupSafeMode()).toBe(true);
  expect(fullModeAllowed(host)).toBe(false);
  expect(() => assertFullModeSource(host, host.account)).toThrow('安全模式');
  expect(settings.autoAttachQq).toBe(true);
  recovery.finish();
  expect(isStartupSafeMode()).toBe(true);
  launch();
  expect(fullModeAllowed(host)).toBe(true);
  expect(warn).not.toHaveBeenCalled();
});

it('首屏与启动任务结束后稳定运行一分钟才清除，主动退出不会留下定时器', () => {
  launch();
  const pending = launch();
  vi.advanceTimersByTime(120_000);
  pending.settled();
  pending.settled();
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(60_000);
  const next = launch();
  expect(isStartupSafeMode()).toBe(false);
  next.settled();
  next.finish();
  next.settled();
  expect(vi.getTimerCount()).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

it('旧标记与损坏的标记均不会让用户陷入安全模式', () => {
  launch();
  launch();
  vi.advanceTimersByTime(24 * 60 * 60 * 1000);
  launch();
  expect(isStartupSafeMode()).toBe(false);
  writeFileSync(join(root, 'startup-pending.json'), '{');
  launch();
  expect(isStartupSafeMode()).toBe(false);
});

it('启动参数只作用于这一次进程，手动重启不再携带', () => {
  const argv = ['WeQ', '--safe-mode', '--other'];
  const startup = launch(argv);
  expect(startup.manual).toBe(true);
  expect(isStartupSafeMode()).toBe(true);
  startup.finish();
  expect(manualRestartArgs(argv)).toEqual(['--other', '--weq-manual-restart']);
  launch(['--safe-mode=false']);
  expect(isStartupSafeMode()).toBe(false);
});

it('标记不可写时仍能手动进入安全模式', () => {
  const file = join(root, 'file');
  writeFileSync(file, '');
  beginStartupRecovery(file, ['--safe-mode'], warn);
  expect(warn).toHaveBeenCalledOnce();
  expect(isStartupSafeMode()).toBe(true);
});

it('安全模式下首屏和后续重载都不会重新打开默认账号，设置仍可读取原偏好', async () => {
  vi.useRealTimers();
  const config = {
    getAutoEnter: vi.fn(() => ({ configId: 'existing', uin: '10001' })),
    getStartupAutoEnter: vi.fn(() => ({ configId: 'existing', uin: '10001' })),
    getStartupPage: () => 'messages',
    listAccountConfigs: vi.fn(() => []),
  };
  const resolveWrapper = vi.fn();
  const getAppContext = vi.fn(() => {
    throw new Error('安全模式诊断不应读取或打开账号上下文');
  });
  const scanSignList = vi.fn(async () => {
    throw new Error('安全模式诊断不应触发扫描');
  });
  const signListScannerVersion = vi.fn(() => '1');
  vi.doMock('../src/main/context/app_context', () => ({
    requireBootstrap: () => ({ userConfig: config }),
    getAppContext,
    requirePlatform: () => ({
      kind: 'win32',
      qqWrapperNodePath: resolveWrapper,
      appDataRoot: () => root,
      native: { ntHelper: { scanSignList, signListScannerVersion } },
    }),
    awaitSignerWarmup: async () => null,
  }));
  const { bootstrapRouter } = await import('../src/main/ipc/routers/bootstrap');
  const { createWebHost } = await import('../src/main/web/host');
  const caller = bootstrapRouter.createCaller({
    host: createWebHost({ exportDir: root, version: 'test' }),
  });
  launch(['--safe-mode']);
  expect(await caller.getAutoEnter({ startup: true })).toBeNull();
  expect(await caller.getAutoEnter()).toEqual({ configId: 'existing', uin: '10001' });
  expect(await caller.desktopStartup()).toMatchObject({ opened: false, error: null });
  expect(await caller.desktopStartup()).toEqual({ opened: false, error: null, page: null });
  expect(config.getStartupAutoEnter).not.toHaveBeenCalled();
  expect(config.listAccountConfigs).not.toHaveBeenCalled();
  expect(await caller.signerStatus()).toMatchObject({
    safeMode: true,
    warmup: null,
    signListScanSupported: true,
  });
  expect(resolveWrapper).not.toHaveBeenCalled();
  expect(getAppContext).not.toHaveBeenCalled();
  expect(scanSignList).not.toHaveBeenCalled();
}, 30000);

it('运行中 QQ 热更新删旧模块时 signerStatus 返回结构化状态，不抛 INTERNAL_SERVER_ERROR', async () => {
  vi.useRealTimers();
  vi.resetModules();
  launch([]);
  const { QqRuntimeModulesMissingError } = await import('@weq/platform');
  const rootQq = join(root, 'qq');
  const oldWrapper = join(
    rootQq,
    'versions',
    '7.0.5-55173',
    'QQUpdate.app',
    'Contents',
    'Resources',
    'app',
    'wrapper.node',
  );
  mkdirSync(join(rootQq, 'versions'), { recursive: true });
  writeFileSync(
    join(rootQq, 'versions', 'config.json'),
    JSON.stringify({ prevVersion: '7.0.5-55173', curVersion: '7.0.6-55723' }),
  );
  vi.doMock('../src/main/context/app_context', () => ({
    requireBootstrap: () => ({ userConfig: {} }),
    getAppContext: () => ({ account: { context: { uin: '10001' } } }),
    requirePlatform: () => ({
      kind: 'darwin',
      appDataRoot: () => root,
      resolveQqPidAsync: async () => 42,
      prepareQqRuntimeModules: async () => {
        throw new QqRuntimeModulesMissingError(oldWrapper, { qqDataRoot: rootQq });
      },
      qqWrapperNodePath: () => oldWrapper,
      native: { ntHelper: {} },
    }),
    awaitSignerWarmup: async () => null,
  }));
  vi.doMock('../src/main/startup_recovery', async () => {
    const actual = await vi.importActual<typeof import('../src/main/startup_recovery')>(
      '../src/main/startup_recovery',
    );
    return { ...actual, isStartupSafeMode: () => false };
  });
  const { bootstrapRouter } = await import('../src/main/ipc/routers/bootstrap');
  const { createWebHost } = await import('../src/main/web/host');
  const caller = bootstrapRouter.createCaller({
    host: createWebHost({ exportDir: root, version: 'test' }),
  });
  await expect(caller.signerStatus()).resolves.toMatchObject({
    safeMode: false,
    state: 'missing',
    warmup: null,
    runtimeIssue: {
      kind: 'hot-update-restart-required',
      mappedPath: oldWrapper,
      runningVersion: '7.0.5-55173',
      installedVersion: '7.0.6-55723',
    },
  });
  vi.doUnmock('../src/main/startup_recovery');
}, 30000);
