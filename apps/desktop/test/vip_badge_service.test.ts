// @vitest-environment node
import {
  AutoOnlineCircuitOpenError,
  AutoOnlineCooldownStore,
  currentOnlineRequestOrigin,
  markOptionalReadAuthRefused,
  type AccountConfigService,
  type WebNative,
  WebAuthError,
} from '@weq/service';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VipBadgeService, type VipBadgeServiceOptions } from '../src/main/vip_badge';

const { loggerWarn, loggerInfo, mockedFetchVip } = vi.hoisted(() => ({
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  mockedFetchVip: vi.fn(),
}));

vi.mock('../../../packages/service/src/account/vip', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../packages/service/src/account/vip')>();
  return {
    ...actual,
    fetchAccountVipInfo: mockedFetchVip,
  };
});

vi.mock('../../../packages/service/src/common/logger', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../packages/service/src/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({ child: () => ({ info: loggerInfo, warn: loggerWarn, debug: vi.fn() }) }),
    logErrorContext: () => ({}),
  };
});

const fetchVip = mockedFetchVip;
const vip = { tier: 'svip', year: false, level: 5, fetchedAt: 1 } as const;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 5 * 60 * 1000;

interface FixtureRecord {
  qqOnline: boolean;
  qqPid: number;
  loginPskey?: Record<string, string>;
  vip?: typeof vip;
  vipCheckedAt?: number;
  vipCheckedPid?: number;
}

let nextAccount = 74000;
function fixture(
  seed?: string,
  extra?: {
    account?: string;
    record?: Partial<FixtureRecord>;
    options?: VipBadgeServiceOptions;
    initialReadyPid?: number | null;
  },
) {
  let readyPid: number | null = extra?.initialReadyPid ?? null;
  let notifyReady: (() => void) | undefined;
  let currentSeed = seed;
  const recordState: FixtureRecord = {
    qqOnline: true,
    qqPid: 42,
    ...(extra?.record ?? {}),
  };
  const config = {
    onlineGeneration: 1,
    getRecord: () => ({
      ...recordState,
      loginPskey: currentSeed ? { 'vip.qq.com': currentSeed } : undefined,
    }),
    clearLoginPskey: vi.fn(() => {
      currentSeed = undefined;
    }),
    setVipInfo: vi.fn((nextVip: typeof vip | null, checkedAt?: number, checkedPid?: number) => {
      recordState.vip = nextVip ?? undefined;
      if (checkedAt !== undefined) recordState.vipCheckedAt = checkedAt;
      if (checkedPid !== undefined) recordState.vipCheckedPid = checkedPid;
    }),
  };
  const service = new VipBadgeService(
    extra?.account ?? String(++nextAccount),
    {} as unknown as WebNative,
    config as unknown as AccountConfigService,
    () => readyPid,
    (handler) => {
      notifyReady = handler;
      return () => {
        notifyReady = undefined;
      };
    },
    vi.fn(),
    () => true,
    undefined,
    { autoRefresh: true, ...(extra?.options ?? {}) },
  );
  return {
    service,
    config,
    recordState,
    credentialsReady(pid: number) {
      readyPid = pid;
      notifyReady?.();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
  fetchVip.mockReset().mockResolvedValue(vip);
  loggerInfo.mockReset();
  loggerWarn.mockReset();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('会员徽章防风控默认策略与按需刷新', () => {
  it('默认关闭开机自动齐射（start / onlineCredentialsReady / webCredentialsReady 均不打 club.vip），支持 refreshNow 按 user 触发', async () => {
    let observedOrigin: string | null = null;
    fetchVip.mockImplementationOnce(async () => {
      observedOrigin = currentOnlineRequestOrigin();
      return vip;
    });
    const f = fixture('saved-seed', { options: { autoRefresh: false } });
    f.service.start();
    f.credentialsReady(43);
    f.service.webCredentialsReady();
    await vi.advanceTimersByTimeAsync(SEVEN_DAYS_MS);
    expect(fetchVip).not.toHaveBeenCalled();

    await expect(f.service.refreshNow()).resolves.toBe(true);
    expect(fetchVip).toHaveBeenCalledTimes(1);
    expect(observedOrigin).toBe('user');
    expect(f.config.setVipInfo).toHaveBeenCalledWith(vip, expect.any(Number), 43);
  });
});

describe('会员徽章后台刷新（显式开启 autoRefresh）', () => {
  it('启动时跳过保存的旧进程，当前凭据就绪后立即刷新', async () => {
    const f = fixture();
    f.service.start();
    expect(fetchVip).not.toHaveBeenCalled();

    f.credentialsReady(43);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVip.mock.calls).toEqual([[expect.objectContaining({ pid: 43 })]]);
    expect(f.config.setVipInfo.mock.calls).toEqual([[vip, expect.any(Number), 43]]);
  });

  it.each([false, true])(
    '离线请求期间收到就绪事件，成功复用、明确拒绝不自动补刷：有效=%s',
    async (valid) => {
      const f = fixture('saved-seed');
      const offline = Promise.withResolvers<typeof vip>();
      fetchVip.mockReturnValueOnce(offline.promise);
      f.service.start();
      expect(fetchVip).toHaveBeenCalledWith(
        expect.objectContaining({ pid: 0, seedPskey: { 'vip.qq.com': 'saved-seed' } }),
      );

      f.credentialsReady(43);
      expect(fetchVip).toHaveBeenCalledTimes(1);
      if (valid) offline.resolve(vip);
      else offline.reject(markOptionalReadAuthRefused(new WebAuthError('expired')));
      await vi.advanceTimersByTimeAsync(0);

      expect(fetchVip).toHaveBeenCalledTimes(1);
      if (!valid) {
        expect(f.config.clearLoginPskey.mock.calls).toEqual([['vip.qq.com']]);
        expect(f.config.setVipInfo).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
        expect(fetchVip).toHaveBeenCalledTimes(1);
      } else {
        expect(f.config.setVipInfo.mock.calls).toEqual([[vip, expect.any(Number), 0]]);
      }
    },
  );

  it('在线刷新期间 QQ 更换进程，只接受新会话的结果', async () => {
    const f = fixture();
    const first = Promise.withResolvers<Awaited<ReturnType<typeof fetchAccountVipInfo>>>();
    fetchVip.mockReturnValueOnce(first.promise);
    f.service.start();
    f.credentialsReady(43);
    f.credentialsReady(44);
    first.resolve({ ...vip, level: 4 });
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchVip.mock.calls.map(([options]) => options.pid)).toEqual([43, 44]);
    expect(f.config.setVipInfo.mock.calls).toEqual([[vip, expect.any(Number), 44]]);
  });

  it('7 天长周期内已有 vipCheckedAt 时重启跳过网络请求，仅按剩余时间定时刷新', async () => {
    const now = Date.now();
    const elapsedMs = 2 * 60 * 60 * 1000;
    const f = fixture('saved-seed', {
      record: {
        vip,
        vipCheckedAt: now - elapsedMs,
        vipCheckedPid: 43,
      },
    });
    f.service.start();
    f.credentialsReady(43);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVip).not.toHaveBeenCalled();

    // 距离 7 天还差剩余时间：提前 1 秒不触发，到点后自动补刷。
    await vi.advanceTimersByTimeAsync(SEVEN_DAYS_MS - elapsedMs - 1000);
    expect(fetchVip).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchVip).toHaveBeenCalledTimes(1);
    expect(fetchVip).toHaveBeenLastCalledWith(expect.objectContaining({ pid: 43 }));
  });

  it('7 天内换 pid 仍复用长周期缓存不重复齐射，仅在超期后刷新并记录冷却表', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-vip-cooldown-'));
    try {
      const filePath = join(dir, 'cooldown.json');
      const now = Date.now();
      const firstStore = new AutoOnlineCooldownStore({ filePath, uin: '10001' });

      // 1) 同 pid 首次刷新写入冷却表；新实例同 pid 跳过。
      const first = fixture(undefined, { options: { cooldownStore: firstStore } });
      first.service.start();
      first.credentialsReady(43);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchVip).toHaveBeenCalledTimes(1);

      const restartedStore = new AutoOnlineCooldownStore({ filePath, uin: '10001' });
      const samePid = fixture(undefined, { options: { cooldownStore: restartedStore } });
      samePid.service.start();
      samePid.credentialsReady(43);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchVip).toHaveBeenCalledTimes(1);

      // 2) QQ 重启换 pid（43 -> 44），7 天内有有效 vipCheckedAt 时继续复用缓存不重复齐射。
      const switchedPid = fixture(undefined, {
        record: { vip, vipCheckedAt: now, vipCheckedPid: 43 },
        options: { cooldownStore: restartedStore },
      });
      switchedPid.service.start();
      switchedPid.credentialsReady(44);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchVip).toHaveBeenCalledTimes(1);

      // 3) vipCheckedAt 超过 7 天后刷新。
      const expired = fixture(undefined, {
        record: { vip, vipCheckedAt: now - SEVEN_DAYS_MS - 1000, vipCheckedPid: 45 },
      });
      expired.service.start();
      expired.credentialsReady(45);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchVip).toHaveBeenCalledTimes(2);
      expect(fetchVip).toHaveBeenLastCalledWith(expect.objectContaining({ pid: 45 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('配置稳定窗延迟后在窗口期满再请求，stop() 会取消未触发的延迟任务', async () => {
    const delayed = fixture(undefined, { options: { stabilityWindowMs: 25_000 } });
    delayed.service.start();
    delayed.credentialsReady(43);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(fetchVip).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchVip).toHaveBeenCalledTimes(1);

    // 另一实例在稳定窗内调用 stop()，彻底取消请求。
    const cancelled = fixture(undefined, { options: { stabilityWindowMs: 25_000 } });
    cancelled.service.start();
    cancelled.credentialsReady(44);
    await vi.advanceTimersByTimeAsync(10_000);
    cancelled.service.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchVip).toHaveBeenCalledTimes(1);
  });

  it('自动刷新在 auto 请求来源上下文内执行，遇熔断静默延后重试不告警', async () => {
    let observedOrigin: string | null = null;
    fetchVip.mockImplementationOnce(async () => {
      observedOrigin = currentOnlineRequestOrigin();
      throw new AutoOnlineCircuitOpenError('ptFetchPskey', 18, 18, 60_000);
    });
    const f = fixture();
    f.service.start();
    f.credentialsReady(43);
    await vi.advanceTimersByTimeAsync(0);

    expect(observedOrigin).toBe('auto');
    expect(loggerWarn).not.toHaveBeenCalled();
    expect(f.config.setVipInfo).not.toHaveBeenCalled();

    // 到达 RETRY_DELAY_MS（5 分钟）后重试成功。
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
    expect(fetchVip).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchVip).toHaveBeenCalledTimes(2);
    expect(f.config.setVipInfo).toHaveBeenCalledWith(vip, expect.any(Number), 43);
  });

  it('熔断返回的 retryAfterMs 长于默认重试间隔时按 retryAfterMs 延后重试', async () => {
    const retryAfterMs = 8 * 60 * 1000;
    fetchVip.mockRejectedValueOnce(
      new AutoOnlineCircuitOpenError('ptFetchPskey', 18, 18, retryAfterMs),
    );
    const f = fixture();
    f.service.start();
    f.credentialsReady(43);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVip).toHaveBeenCalledTimes(1);

    // 5 分钟（默认 RETRY_DELAY_MS）和 retryAfterMs - 1 时都不应提前重试
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(fetchVip).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(retryAfterMs - RETRY_DELAY_MS - 1);
    expect(fetchVip).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchVip).toHaveBeenCalledTimes(2);
    expect(f.config.setVipInfo).toHaveBeenCalledWith(vip, expect.any(Number), 43);
  });
});

describe('运行期间切换后台读取', () => {
  it('关闭时取消稳定窗，重新开启与多次就绪通知合用一个任务', async () => {
    let enabled = true;
    const f = fixture(undefined, {
      options: { autoRefresh: () => enabled, stabilityWindowMs: 25_000 },
      initialReadyPid: 43,
    });
    f.service.start();
    enabled = false;
    f.service.autoRefreshChanged(false);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(fetchVip).not.toHaveBeenCalled();
    enabled = true;
    f.service.autoRefreshChanged(true);
    f.credentialsReady(43);
    f.service.webCredentialsReady();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(fetchVip).toHaveBeenCalledOnce();
    expect(f.config.setVipInfo).toHaveBeenCalledOnce();
    f.service.stop();
  });

  it('关闭后快速恢复，旧请求无权写回，达到间隔前不会补发', async () => {
    let enabled = true;
    const f = fixture(undefined, { options: { autoRefresh: () => enabled }, initialReadyPid: 43 });
    const first = Promise.withResolvers<typeof vip>();
    fetchVip.mockReturnValueOnce(first.promise);
    f.service.start();
    enabled = false;
    f.service.autoRefreshChanged(false);
    enabled = true;
    f.service.autoRefreshChanged(true);
    first.resolve(vip);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(f.config.setVipInfo).not.toHaveBeenCalled();
    expect(fetchVip).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.config.setVipInfo).toHaveBeenCalledOnce();
    expect(fetchVip).toHaveBeenCalledTimes(2);
    f.service.stop();
  });

  it('明确等待指令跨账号重开生效，到期不自动补发，另一个账号独立', async () => {
    const options = { account: '78124', initialReadyPid: 44 };
    fetchVip.mockRejectedValueOnce({ status: 429, retryAfterMs: 120_000 });
    const f = fixture(undefined, options);
    f.service.start();
    await vi.advanceTimersByTimeAsync(0);
    f.service.webCredentialsReady();
    f.service.stop();
    const restarted = fixture(undefined, options);
    restarted.service.start();
    await expect(restarted.service.refreshNow()).resolves.toBe(false);
    expect(fetchVip).toHaveBeenCalledOnce();
    const other = fixture(undefined, { initialReadyPid: 45 });
    await expect(other.service.refreshNow()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchVip).toHaveBeenCalledTimes(2);
    await expect(restarted.service.refreshNow()).resolves.toBe(true);
    expect(fetchVip).toHaveBeenCalledTimes(3);
    other.service.stop();
    restarted.service.stop();
  });

  it('临时错误后反复切换不会缩短等待', async () => {
    let enabled = true;
    const f = fixture(undefined, { options: { autoRefresh: () => enabled }, initialReadyPid: 43 });
    fetchVip.mockRejectedValueOnce(new Error('temporary failure'));
    f.service.start();
    await vi.advanceTimersByTimeAsync(0);
    enabled = false;
    f.service.autoRefreshChanged(false);
    enabled = true;
    f.service.autoRefreshChanged(true);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
    expect(fetchVip).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchVip).toHaveBeenCalledTimes(2);
    f.service.stop();
  });

  it('进程号复用也不采纳旧轮结果', async () => {
    const f = fixture(undefined, { initialReadyPid: 43 });
    const first = Promise.withResolvers<typeof vip>();
    fetchVip.mockReturnValueOnce(first.promise);
    f.service.start();
    f.config.onlineGeneration++;
    f.credentialsReady(43);
    first.resolve(vip);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVip).toHaveBeenCalledTimes(2);
    expect(f.config.setVipInfo).toHaveBeenCalledOnce();
    f.service.stop();
  });
});
