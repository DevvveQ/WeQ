import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NtHelperBinding } from '@weq/native';
import { CookieJar } from 'tough-cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MailAuth } from '../src/account/mail/auth';
import { WebCredentialProvider, type WebNative } from '../src/account/web/credential';
import {
  AutoOnlineCircuitBreaker,
  AutoOnlineCircuitOpenError,
  currentOnlineRequestOrigin,
  runWithBypassedNativeBreaker,
  runWithOnlineRequestOrigin,
  wrapNativeWithAutoCircuitBreaker,
} from '../src/common/auto_online_circuit_breaker';
import {
  AutoOnlineCooldownStore,
  DEFAULT_STARTUP_STABILITY_WINDOW_MS,
  StabilityWindowScheduler,
} from '../src/common/auto_online_cooldown';
import { getLogger } from '../src/common/logger';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-auto-online-guard-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createWebNative(overrides: Partial<WebNative> = {}): WebNative {
  return {
    ptFetchOidbPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: '',
      pskey: 'oidb-pskey',
      cookie: '',
    })),
    ptFetchWebSkey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'global-skey',
      cookie: 'uin=o10001; p_uin=o10001; skey=global-skey',
    })),
    ptFetchClientKey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      clientKey: 'ck',
      keyIndex: '1',
      ttlSeconds: 1800,
    })),
    probePtLoginPort: vi.fn(() => ({ success: true, msg: 'ok', port: 4301 })),
    ptFetchSkey: vi.fn(async () => ({ success: true, msg: 'ok', skey: 'pt-skey' })),
    ptFetchPskey: vi.fn(async () => ({
      success: true,
      msg: 'ok',
      skey: 'pt-skey',
      pskey: 'pt-pskey',
      cookie: 'uin=o10001; p_uin=o10001; skey=pt-skey; p_skey=pt-pskey',
    })),
    ...overrides,
  };
}

describe('AutoOnlineCooldownStore', () => {
  it('同 pid 冷却期内生效，超时后恢复，并支持 clear 与 resetForPid', () => {
    let now = 1_000_000;
    const store = new AutoOnlineCooldownStore({ uin: '10001', now: () => now });

    expect(store.isCoolingDown(42, 'rkey', 60_000)).toBe(false);
    expect(store.remainingCooldownMs(42, 'rkey', 60_000)).toBe(0);

    store.record(42, 'rkey');
    expect(store.isCoolingDown(42, 'rkey', 60_000)).toBe(true);
    expect(store.remainingCooldownMs(42, 'rkey', 60_000)).toBe(60_000);

    now += 25_000;
    expect(store.isCoolingDown(42, 'rkey', 60_000)).toBe(true);
    expect(store.remainingCooldownMs(42, 'rkey', 60_000)).toBe(35_000);

    now += 35_000;
    expect(store.isCoolingDown(42, 'rkey', 60_000)).toBe(false);
    expect(store.remainingCooldownMs(42, 'rkey', 60_000)).toBe(0);

    store.record(42, 'rkey');
    store.record(42, 'skey');
    store.clear('rkey');
    expect(store.isCoolingDown(42, 'rkey', 60_000)).toBe(false);
    expect(store.isCoolingDown(42, 'skey', 60_000)).toBe(true);

    store.clear();
    expect(store.isCoolingDown(42, 'skey', 60_000)).toBe(false);

    store.record(42, 'skey');
    store.resetForPid(99);
    expect(store.isCoolingDown(99, 'skey', 60_000)).toBe(false);
  });

  it('跨重启落盘复用冷却且仅保存最小元数据，换 pid 后自动清空重置', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'cooldown.json');
    let now = 5_000_000;

    const first = new AutoOnlineCooldownStore({ filePath, uin: '10001', now: () => now });
    first.record(100, 'vip');

    const persisted = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    expect(Object.keys(persisted).sort()).toEqual(['pid', 'tasks', 'uin', 'version']);
    expect(persisted).toEqual({
      version: 1,
      uin: '10001',
      pid: 100,
      tasks: { vip: 5_000_000 },
    });

    now += 10_000;
    const restarted = new AutoOnlineCooldownStore({ filePath, uin: '10001', now: () => now });
    expect(restarted.isCoolingDown(100, 'vip', 60_000)).toBe(true);
    expect(restarted.remainingCooldownMs(100, 'vip', 60_000)).toBe(50_000);

    // 换 pid 后自动清空旧 tasks 并重置
    expect(restarted.isCoolingDown(200, 'vip', 60_000)).toBe(false);
    const afterPidChange = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    expect(afterPidChange).toEqual({
      version: 1,
      uin: '10001',
      pid: 200,
      tasks: {},
    });
  });

  it('容错损坏 JSON、uin 不匹配和写盘失败，不阻塞业务', () => {
    const dir = makeTempDir();
    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{broken json', 'utf-8');

    let now = 10_000;
    const fromCorrupt = new AutoOnlineCooldownStore({
      filePath: corruptPath,
      uin: '10001',
      now: () => now,
    });
    expect(fromCorrupt.isCoolingDown(42, 'task', 60_000)).toBe(false);
    fromCorrupt.record(42, 'task');
    expect(fromCorrupt.isCoolingDown(42, 'task', 60_000)).toBe(true);

    const otherUinPath = join(dir, 'other-uin.json');
    writeFileSync(
      otherUinPath,
      JSON.stringify({ version: 1, uin: '20002', pid: 42, tasks: { task: now } }),
      'utf-8',
    );
    const mismatched = new AutoOnlineCooldownStore({
      filePath: otherUinPath,
      uin: '10001',
      now: () => now,
    });
    expect(mismatched.isCoolingDown(42, 'task', 60_000)).toBe(false);

    // filePath 指向已存在的目录，写盘失败时不得抛错
    const dirAsFile = join(dir, 'blocked-dir');
    mkdirSync(dirAsFile);
    const resilient = new AutoOnlineCooldownStore({
      filePath: dirAsFile,
      uin: '10001',
      now: () => now,
    });
    expect(() => resilient.record(42, 'task')).not.toThrow();
    expect(resilient.isCoolingDown(42, 'task', 60_000)).toBe(true);
    now += 1_000;
    expect(resilient.remainingCooldownMs(42, 'task', 60_000)).toBe(59_000);
  });
});

describe('StabilityWindowScheduler', () => {
  it('支持默认稳定窗常量、延迟触发、取消、覆盖同 key 与 cancelAll', async () => {
    expect(DEFAULT_STARTUP_STABILITY_WINDOW_MS).toBe(25_000);
    vi.useFakeTimers();

    const scheduler = new StabilityWindowScheduler();
    const first = vi.fn();
    const replacement = vi.fn();
    const cancelled = vi.fn();
    const batchCancelled = vi.fn();

    scheduler.schedule('warmup', 25_000, first);
    expect(scheduler.has('warmup')).toBe(true);

    // 覆盖同 key 旧定时器
    vi.advanceTimersByTime(10_000);
    scheduler.schedule('warmup', 25_000, replacement);
    expect(scheduler.has('warmup')).toBe(true);

    scheduler.schedule('to-cancel', 5_000, cancelled);
    scheduler.cancel('to-cancel');
    expect(scheduler.has('to-cancel')).toBe(false);

    scheduler.schedule('batch', 40_000, batchCancelled);

    // 再过 15s（总计 25s），旧定时器应已被覆盖不会触发
    vi.advanceTimersByTime(15_000);
    expect(first).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(cancelled).not.toHaveBeenCalled();

    // 再过 10s（距覆盖后满 25s），新回调触发
    vi.advanceTimersByTime(10_000);
    expect(first).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledOnce();
    expect(scheduler.has('warmup')).toBe(false);

    // cancelAll 取消剩余任务
    expect(scheduler.has('batch')).toBe(true);
    scheduler.cancelAll();
    expect(scheduler.has('batch')).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(batchCancelled).not.toHaveBeenCalled();
  });
});

describe('AutoOnlineCircuitBreaker & OnlineRequestOrigin', () => {
  it('默认来源为 user，AsyncLocalStorage 在异步调用链中正确透传', async () => {
    expect(currentOnlineRequestOrigin()).toBe('user');

    const observed = await runWithOnlineRequestOrigin('auto', async () => {
      const before = currentOnlineRequestOrigin();
      await Promise.resolve();
      const after = currentOnlineRequestOrigin();
      const nestedUser = await runWithOnlineRequestOrigin('user', async () => {
        await Promise.resolve();
        return currentOnlineRequestOrigin();
      });
      const restored = currentOnlineRequestOrigin();
      return { before, after, nestedUser, restored };
    });

    expect(observed).toEqual({
      before: 'auto',
      after: 'auto',
      nestedUser: 'user',
      restored: 'auto',
    });
    expect(currentOnlineRequestOrigin()).toBe('user');
  });

  it('仅计数并熔断 auto，user 永远放行且不消耗配额；日志与 onTrip 防重刷；滑出窗口后自动恢复', () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
    vi.spyOn(getLogger(), 'child').mockReturnValue(logger);

    let now = 1_000_000;
    const trips: Array<{ count: number; limit: number; label?: string }> = [];
    const breaker = new AutoOnlineCircuitBreaker({
      uin: '10001',
      windowMs: 120_000,
      maxEvents: 3,
      now: () => now,
      onTrip: (snap) => trips.push({ count: snap.count, limit: snap.limit, label: snap.label }),
    });

    // user 不计数
    for (let i = 0; i < 10; i++) {
      expect(breaker.tryAcquire(42, 'user-op', 'user')).toEqual({ allowed: true });
    }
    expect(breaker.snapshot(42).count).toBe(0);

    // auto 消耗 3 次额度
    expect(breaker.tryAcquire(42, 'auto-1', 'auto')).toEqual({ allowed: true });
    now += 10_000;
    expect(breaker.tryAcquire(42, 'auto-2', 'auto')).toEqual({ allowed: true });
    now += 10_000;
    expect(breaker.tryAcquire(42, 'auto-3', 'auto')).toEqual({ allowed: true });
    expect(breaker.isOpen(42)).toBe(true);

    // 第 4 次触发熔断并通知一次
    const blocked1 = breaker.tryAcquire(42, 'auto-4', 'auto');
    expect(blocked1).toEqual({
      allowed: false,
      retryAfterMs: 100_000,
      count: 3,
      limit: 3,
    });
    expect(trips).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      '后台自动在线请求触发熔断',
      expect.objectContaining({
        event: 'auto-online-circuit-open',
        pid: 42,
        label: 'auto-4',
        count: 3,
        limit: 3,
      }),
    );

    // 60s 内再次触发不重刷 onTrip 与 warn
    now += 30_000;
    expect(() => breaker.assertAllowed(42, 'auto-5', 'auto')).toThrow(AutoOnlineCircuitOpenError);
    expect(trips).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // user 在熔断期间仍永远放行
    expect(breaker.tryAcquire(42, 'user-click', 'user')).toEqual({ allowed: true });
    expect(() => breaker.assertAllowed(42, 'user-click', 'user')).not.toThrow();

    // 满 60s 后再次触发允许重新回调 onTrip 与 warn
    now += 30_000;
    const blocked2 = breaker.tryAcquire(42, 'auto-6', 'auto');
    expect(blocked2.allowed).toBe(false);
    expect(trips).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledTimes(2);

    // 推进到最早事件滑出 120s 窗口后自动恢复
    now = 1_000_000 + 120_000;
    expect(breaker.isOpen(42)).toBe(false);
    expect(breaker.tryAcquire(42, 'auto-recovered', 'auto')).toEqual({ allowed: true });
    expect(breaker.snapshot(42).count).toBe(3);
  });

  it('跨重启持久化滑窗并在换 pid 或 reset 后清空', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'circuit.json');
    let now = 2_000_000;

    const first = new AutoOnlineCircuitBreaker({
      filePath,
      uin: '10001',
      windowMs: 600_000,
      maxEvents: 2,
      now: () => now,
    });
    expect(first.tryAcquire(55, 'a', 'auto')).toEqual({ allowed: true });
    now += 1_000;
    expect(first.tryAcquire(55, 'b', 'auto')).toEqual({ allowed: true });

    const persisted = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    expect(Object.keys(persisted).sort()).toEqual(['events', 'pid', 'uin', 'version']);
    expect(persisted).toEqual({
      version: 1,
      uin: '10001',
      pid: 55,
      events: [2_000_000, 2_001_000],
    });

    // 重启后新实例直接延续滑窗并保持熔断
    now += 5_000;
    const restarted = new AutoOnlineCircuitBreaker({
      filePath,
      uin: '10001',
      windowMs: 600_000,
      maxEvents: 2,
      now: () => now,
    });
    expect(restarted.isOpen(55)).toBe(true);
    expect(restarted.tryAcquire(55, 'c', 'auto').allowed).toBe(false);

    // 换 pid 后重置窗口
    expect(restarted.isOpen(66)).toBe(false);
    expect(restarted.tryAcquire(66, 'new-pid', 'auto')).toEqual({ allowed: true });
    expect(restarted.snapshot(66).count).toBe(1);

    // 手动 reset 清空
    restarted.reset(66);
    expect(restarted.snapshot(66).count).toBe(0);
  });

  it('wrapNativeWithAutoCircuitBreaker 仅在 auto 上下文拦截受保护方法，user 与非受保护方法直透', async () => {
    let now = 3_000_000;
    const breaker = new AutoOnlineCircuitBreaker({
      uin: '10001',
      windowMs: 600_000,
      maxEvents: 2,
      now: () => now,
    });

    const rawNt = {
      sendOidbPacket: vi.fn(async () => Buffer.from('oidb')),
      sendPacket: vi.fn(async () => Buffer.from('sso')),
      ptFetchOidbPskey: vi.fn(async () => ({
        success: true,
        msg: 'ok',
        skey: '',
        pskey: 'p',
        cookie: '',
      })),
      probePtLoginPort: vi.fn(() => ({ success: true, msg: 'ok', port: 4301 })),
    } satisfies Partial<NtHelperBinding>;

    let activePid: number | null = 77;
    const wrapped = wrapNativeWithAutoCircuitBreaker(rawNt, breaker, () => activePid);

    await runWithOnlineRequestOrigin('auto', async () => {
      await wrapped.sendOidbPacket(77, 0x102a, 0, Buffer.alloc(0), false);
      now += 1_000;
      await wrapped.sendPacket(77, 'cmd.test', Buffer.alloc(0));
      now += 1_000;
      await expect(wrapped.ptFetchOidbPskey(77, 'vip.qq.com')).rejects.toThrow(
        AutoOnlineCircuitOpenError,
      );
      // 非在线发包方法不受熔断拦截
      expect(wrapped.probePtLoginPort(77)).toEqual({ success: true, msg: 'ok', port: 4301 });
    });

    expect(rawNt.sendOidbPacket).toHaveBeenCalledOnce();
    expect(rawNt.sendPacket).toHaveBeenCalledOnce();
    expect(rawNt.ptFetchOidbPskey).not.toHaveBeenCalled();

    // user 上下文直接穿透，即使已熔断
    await expect(wrapped.ptFetchOidbPskey(77, 'vip.qq.com')).resolves.toMatchObject({
      success: true,
      pskey: 'p',
    });
    expect(rawNt.ptFetchOidbPskey).toHaveBeenCalledOnce();

    // pid 无效时不拦截也不计数
    activePid = 0;
    await runWithOnlineRequestOrigin('auto', async () => {
      await expect(wrapped.sendPacket(0, 'cmd.noop', Buffer.alloc(0))).resolves.toEqual(
        Buffer.from('sso'),
      );
    });
  });

  it('WebCredentialProvider 缓存命中不消耗配额，未命中受熔断，且不与 wrapped native 重复计数', async () => {
    const now = 4_000_000;
    const breaker = new AutoOnlineCircuitBreaker({
      uin: '10001',
      windowMs: 600_000,
      maxEvents: 2,
      now: () => now,
    });
    const rawNt = createWebNative();
    const wrappedNt = wrapNativeWithAutoCircuitBreaker(rawNt, breaker, () => 42);
    const provider = new WebCredentialProvider(wrappedNt, '10001', () => 42, undefined, {
      circuitBreaker: breaker,
      resolveClientKey: () => ({
        clientKey: 'ck',
        keyIndex: '1',
        ttlSeconds: 1800,
        fetchedAt: now,
      }),
    });

    // 预置缓存命中不消耗配额
    provider.seedPskey({ 'seeded.qq.com': 'seed-p' });
    await runWithOnlineRequestOrigin('auto', async () => {
      await expect(provider.forDomain('seeded.qq.com')).resolves.toMatchObject({
        pskey: 'seed-p',
      });
    });
    expect(breaker.snapshot(42).count).toBe(0);

    await runWithOnlineRequestOrigin('auto', async () => {
      // 第 1 次未命中：读 vip.qq.com（计数 +1，且不因 wrappedNt 重复记成 2）
      await provider.forDomain('vip.qq.com');
      expect(breaker.snapshot(42).count).toBe(1);

      // 同域缓存命中：不消耗配额
      await provider.forDomain('vip.qq.com');
      await provider.forDomain('vip.qq.com');
      expect(breaker.snapshot(42).count).toBe(1);

      // 第 2 次未命中：primeSkey（计数 +1 → 达到上限 2）
      await provider.primeSkey(42);
      expect(breaker.snapshot(42).count).toBe(2);

      // 已缓存 skey 再读不消耗配额、不被熔断
      await expect(provider.waitForSkey()).resolves.toBe('global-skey');

      // 第 3 次未命中（新域）：触发熔断，不调用 native
      await expect(provider.forDomain('pd.qq.com')).rejects.toThrow(AutoOnlineCircuitOpenError);
    });

    expect(rawNt.ptFetchOidbPskey).toHaveBeenCalledTimes(1);
    expect(rawNt.ptFetchWebSkey).toHaveBeenCalledTimes(1);

    // user 主动发起请求不受熔断影响
    await expect(provider.forDomain('pd.qq.com')).resolves.toMatchObject({
      pskey: 'oidb-pskey',
    });
    expect(rawNt.ptFetchOidbPskey).toHaveBeenCalledTimes(2);
  });

  it('MailAuth 在 auto 登录时受熔断保护，已登录缓存与 user 登录不受影响', async () => {
    const breaker = new AutoOnlineCircuitBreaker({
      uin: '10001',
      windowMs: 600_000,
      maxEvents: 1,
      now: () => 5_000_000,
    });
    const ptFetchMailDelegateCode = vi.fn(async () => ({
      success: true,
      msg: '',
      code: 'mail-delegate-code-1',
      errorKind: '',
    }));
    const transport = {
      jar: new CookieJar(),
      request: vi.fn(async (raw: string | URL) => {
        const path = new URL(raw).pathname;
        if (path === '/list/readtemplate') return { status: 200, body: '<html></html>' };
        if (path === '/login/login') {
          return {
            status: 200,
            body: JSON.stringify({ head: { ret: 0 }, body: { sid: 'mail-sid-1' } }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({ head: { ret: 0 }, body: {} }),
        };
      }),
      dispose: vi.fn(),
    };
    const auth = new MailAuth({ ptFetchMailDelegateCode }, '10001', () => 42, transport, breaker);

    try {
      await runWithOnlineRequestOrigin('auto', async () => {
        await auth.connect();
        // 已建立会话后再次 connect 不触发 login，也不消耗配额
        await auth.connect();
      });
      expect(breaker.snapshot(42).count).toBe(1);
      expect(ptFetchMailDelegateCode).toHaveBeenCalledOnce();

      // 第二个 MailAuth 实例在 auto 上下文尝试登录，触发熔断且不调用 native
      const secondAuth = new MailAuth(
        { ptFetchMailDelegateCode },
        '10001',
        () => 42,
        transport,
        breaker,
      );
      try {
        await runWithOnlineRequestOrigin('auto', async () => {
          await expect(secondAuth.connect()).rejects.toThrow(AutoOnlineCircuitOpenError);
        });
        expect(ptFetchMailDelegateCode).toHaveBeenCalledOnce();

        // user 上下文登录照常放行
        await expect(secondAuth.connect()).resolves.toBeUndefined();
        expect(ptFetchMailDelegateCode).toHaveBeenCalledTimes(2);
      } finally {
        secondAuth.dispose();
      }
    } finally {
      auth.dispose();
    }
  });

  it('runWithBypassedNativeBreaker 内同一熔断器的嵌套 tryAcquire/assertAllowed 不重复计次，不同熔断器仍独立计次', async () => {
    const breakerA = new AutoOnlineCircuitBreaker({
      uin: '10001',
      windowMs: 600_000,
      maxEvents: 2,
      now: () => 5_000_000,
    });
    const breakerB = new AutoOnlineCircuitBreaker({
      uin: '10002',
      windowMs: 600_000,
      maxEvents: 2,
      now: () => 5_000_000,
    });

    await runWithOnlineRequestOrigin('auto', async () => {
      breakerA.assertAllowed(42, 'outer-task');
      expect(breakerA.snapshot(42).count).toBe(1);

      await runWithBypassedNativeBreaker(breakerA, async () => {
        expect(breakerA.tryAcquire(42, 'nested-pskey')).toEqual({ allowed: true });
        breakerA.assertAllowed(42, 'nested-skey');
        // 不同实例不受影响，照常计次
        breakerB.assertAllowed(42, 'other-breaker');
      });
    });

    expect(breakerA.snapshot(42).count).toBe(1);
    expect(breakerB.snapshot(42).count).toBe(1);
  });
});
