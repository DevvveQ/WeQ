// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindDefaultAndroidIdentity,
  getDefaultAndroidIdentity,
  setDefaultAndroidIdentity,
} from '@weq/service';
import { AccountRuntime } from '../src/main/context/account_runtime';
import {
  clearClosedAccountMutualMarkCache,
  disposeAppContext,
  initAppContext,
  releaseClosedAccountAndroidIdentity,
  syncDefaultAndroidIdentity,
} from '../src/main/context/app_context';
import { clearMutualMarkCache, mutualMarkRouter } from '../src/main/ipc/routers/mutual_mark';

// CI test-suites 不拉取原生二进制；提供最小桩让 initAppContext 走完整初始化并注册多窗口 runtime。
vi.mock('@weq/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weq/native')>()),
  loadNativeSafe: () => ({
    ok: true,
    bundle: { ntHelper: {} },
  }),
}));

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-android-identity-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setDefaultAndroidIdentity(null);
  clearMutualMarkCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function snapshotOf(profile: ReturnType<typeof getDefaultAndroidIdentity>) {
  return {
    seed: profile.seed,
    model: profile.model,
    manufacturer: profile.manufacturer,
    androidVersion: profile.androidVersion,
    buildId: profile.buildId,
    qqVersion: profile.qqVersion,
    qqFullVersion: profile.qqFullVersion,
    qqQua: profile.qqQua,
    dalvikUa: profile.dalvikUa,
    webviewUa: profile.webviewUa,
    deviceInfo: profile.deviceInfo('dev-1'),
  };
}

describe('单源 Android 画像按账号绑定', () => {
  it('syncDefaultAndroidIdentity 按账号 UIN 确定性派生并随切号/关号切换', () => {
    const fallback = snapshotOf(getDefaultAndroidIdentity());

    syncDefaultAndroidIdentity('100001');
    const a1 = snapshotOf(getDefaultAndroidIdentity());
    expect(a1.seed).toBe('100001');
    expect(a1.dalvikUa).not.toContain('2109119BC');
    expect(a1.webviewUa).not.toContain('2109119BC');

    // 切到另一账号后 seed 与画像随之切换。
    syncDefaultAndroidIdentity('200002');
    const b1 = snapshotOf(getDefaultAndroidIdentity());
    expect(b1.seed).toBe('200002');

    // 切回原账号后得到逐字段一致的稳定画像（不漂移）。
    syncDefaultAndroidIdentity('100001');
    const a2 = snapshotOf(getDefaultAndroidIdentity());
    expect(a2).toEqual(a1);

    // 关号时无活跃账号，重置回默认画像。
    syncDefaultAndroidIdentity(null);
    const reset = snapshotOf(getDefaultAndroidIdentity());
    expect(reset).toEqual(fallback);
  });

  it('不同账号 UIN 覆盖多种真实机型且不撞死单一机型', () => {
    const models = new Set<string>();
    for (let i = 0; i < 30; i += 1) {
      const profile = bindDefaultAndroidIdentity(String(10000000 + i * 7919));
      models.add(profile.model);
      expect(profile.dalvikUa).toContain(profile.model);
      expect(profile.webviewUa).toContain(profile.model);
    }
    expect(models.size).toBeGreaterThan(1);
  });

  it('空窗口开号/关号不误清已有窗口的互动标识缓存与 Android 画像，多窗口关号回落到剩余活跃窗口', async () => {
    const fallback = snapshotOf(getDefaultAndroidIdentity());
    const rootA = makeTempDir();
    const rootB = makeTempDir();
    const runtimeA = new AccountRuntime();
    const runtimeB = new AccountRuntime();

    const ctxA = runtimeA.run(() => initAppContext(rootA, rootA));
    const ctxB = runtimeB.run(() => initAppContext(rootB, rootB));
    const attachEnabledBootstrap = {
      userConfig: { getSettings: () => ({ autoAttachQq: true }) },
    } as never;
    const origBootstrapA = ctxA.bootstrap;
    const origBootstrapB = ctxB.bootstrap;
    ctxA.bootstrap = attachEnabledBootstrap;
    ctxB.bootstrap = attachEnabledBootstrap;

    try {
      const queryA = vi.fn().mockResolvedValue({ categories: [], totalNum: 7 });
      const queryB = vi.fn().mockResolvedValue({ categories: [], totalNum: 9 });

      ctxA.account = { context: { uin: '100001' }, dispose: vi.fn() } as never;
      ctxA.services = {
        webQuery: { getFriendMutualMark: queryA },
        accountConfig: { getRecord: () => ({ configId: 'cfg-a' }) },
      } as never;
      syncDefaultAndroidIdentity('100001');
      const profileA = snapshotOf(getDefaultAndroidIdentity());

      // 在窗口 A 写入一条 100001 的互动标识缓存。
      await runtimeA.run(async () => {
        const caller = mutualMarkRouter.createCaller({});
        await expect(caller.get({ uin: '55555' })).resolves.toEqual({
          categories: [],
          totalNum: 7,
        });
      });
      expect(queryA).toHaveBeenCalledTimes(1);

      // 窗口 B 为空账号窗口：模拟首次开号前或空窗口关闭的清理路径（previousUin 为 undefined）。
      runtimeB.run(() => {
        clearClosedAccountMutualMarkCache(ctxB.account?.context.uin);
        releaseClosedAccountAndroidIdentity(ctxB.account?.context.uin);
      });

      // 窗口 A 的 Android 画像与互动标识缓存均保持不受影响。
      expect(snapshotOf(getDefaultAndroidIdentity())).toEqual(profileA);
      await runtimeA.run(async () => {
        const caller = mutualMarkRouter.createCaller({});
        await expect(caller.get({ uin: '55555' })).resolves.toEqual({
          categories: [],
          totalNum: 7,
        });
      });
      expect(queryA).toHaveBeenCalledTimes(1);

      // 窗口 B 打开账号 200002 并建立缓存，随后关闭窗口 B：仅清 200002 缓存，Android 画像回落至窗口 A 的 100001。
      ctxB.account = { context: { uin: '200002' }, dispose: vi.fn() } as never;
      ctxB.services = {
        webQuery: { getFriendMutualMark: queryB },
        accountConfig: { getRecord: () => ({ configId: 'cfg-b' }) },
      } as never;
      syncDefaultAndroidIdentity('200002');
      await runtimeB.run(async () => {
        const caller = mutualMarkRouter.createCaller({});
        await expect(caller.get({ uin: '55555' })).resolves.toEqual({
          categories: [],
          totalNum: 9,
        });
      });
      expect(queryB).toHaveBeenCalledTimes(1);

      runtimeB.run(() => {
        const closingUin = ctxB.account?.context.uin;
        clearClosedAccountMutualMarkCache(closingUin);
        ctxB.account = null;
        ctxB.services = null;
        releaseClosedAccountAndroidIdentity(closingUin);
      });
      expect(snapshotOf(getDefaultAndroidIdentity())).toEqual(profileA);

      // 窗口 A 的 100001 缓存依然命中。
      await runtimeA.run(async () => {
        const caller = mutualMarkRouter.createCaller({});
        await expect(caller.get({ uin: '55555' })).resolves.toEqual({
          categories: [],
          totalNum: 7,
        });
      });
      expect(queryA).toHaveBeenCalledTimes(1);

      // 最后一个活跃窗口 A 也关闭后，重置回默认 Android 画像。
      runtimeA.run(() => {
        const closingUin = ctxA.account?.context.uin;
        clearClosedAccountMutualMarkCache(closingUin);
        ctxA.account = null;
        ctxA.services = null;
        releaseClosedAccountAndroidIdentity(closingUin);
      });
      expect(snapshotOf(getDefaultAndroidIdentity())).toEqual(fallback);
    } finally {
      ctxA.bootstrap = origBootstrapA;
      ctxB.bootstrap = origBootstrapB;
      ctxA.account = null;
      ctxA.services = null;
      ctxB.account = null;
      ctxB.services = null;
      await runtimeA.run(() => disposeAppContext());
      await runtimeB.run(() => disposeAppContext());
    }
  });
});
