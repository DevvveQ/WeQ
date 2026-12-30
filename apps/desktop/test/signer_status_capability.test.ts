// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'weq-signer-status-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('signerStatus 的 signListScanSupported 要求扫描函数与版本接口同时有效，且诊断不触发扫描', async () => {
  vi.useRealTimers();
  vi.resetModules();
  let ntHelper: Record<string, unknown> = {};
  const getAppContext = vi.fn(() => ({ account: null, services: undefined }));
  const requireBootstrap = vi.fn();
  vi.doMock('../src/main/context/app_context', () => ({
    getAppContext,
    requireBootstrap,
    requirePlatform: () => ({
      kind: 'win32',
      qqWrapperNodePath: () => null,
      appDataRoot: () => root,
      resolveQqPid: () => null,
      native: { ntHelper },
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

  const scanOnly = vi.fn(async () => {
    throw new Error('诊断不应扫描');
  });
  ntHelper = { scanSignList: scanOnly };
  const onlyScan = await caller.signerStatus();
  expect(onlyScan.signListScanSupported).toBe(false);
  expect(onlyScan.safeMode).toBe(false);
  expect(scanOnly).not.toHaveBeenCalled();

  const versionOnly = vi.fn(() => '1');
  ntHelper = { signListScannerVersion: versionOnly };
  const onlyVersion = await caller.signerStatus();
  expect(onlyVersion.signListScanSupported).toBe(false);
  expect(versionOnly).not.toHaveBeenCalled();

  ntHelper = { scanSignList: scanOnly, signListScannerVersion: () => '1' };
  const both = await caller.signerStatus();
  expect(both.signListScanSupported).toBe(true);
  expect(scanOnly).not.toHaveBeenCalled();

  ntHelper = {
    scanSignList: scanOnly,
    signListScannerVersion: () => {
      throw new Error('version unavailable');
    },
  };
  const failedVersion = await caller.signerStatus();
  expect(failedVersion.signListScanSupported).toBe(false);
  expect(scanOnly).not.toHaveBeenCalled();

  // 无活跃账号时诊断只读状态，不因诊断触发账号打开或扫描。
  expect(requireBootstrap).not.toHaveBeenCalled();
  expect(scanOnly).not.toHaveBeenCalled();
  vi.doUnmock('../src/main/context/app_context');
  vi.doUnmock('../src/main/startup_recovery');
}, 30000);
