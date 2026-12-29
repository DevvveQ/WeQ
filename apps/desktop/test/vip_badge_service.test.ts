// @vitest-environment node
import {
  AutoOnlineCircuitOpenError,
  AutoOnlineCooldownStore,
  currentOnlineRequestOrigin,
  type AccountConfigService,
  type WebNative,
  fetchAccountVipInfo,
  WebAuthError,
} from '@weq/service';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VipBadgeService, type VipBadgeServiceOptions } from '../src/main/vip_badge';

const loggerWarn = vi.fn();
const loggerInfo = vi.fn();

vi.mock('@weq/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@weq/service')>();
  return {
    ...actual,
    fetchAccountVipInfo: vi.fn(),
    getLogger: () => ({ child: () => ({ info: loggerInfo, warn: loggerWarn, debug: vi.fn() }) }),
    logErrorContext: () => ({}),
  };
});

const fetchVip = vi.mocked(fetchAccountVipInfo);
const vip = { tier: 'svip', year: false, level: 5, fetchedAt: 1 } as const;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 5 * 60 * 1000;

interface FixtureRecord {
  qqOnline: boolean;
  qqPid: number;
  loginPskey?: Record<string, string>;
  vip?: typeof vip;
  vipCheckedAt?: number;
  vipCheckedPid?: number;
}

function fixture(
  seed?: string,
  extra?: {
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
    '10001',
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
    extra?.options,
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

describe('会员徽章后台刷新', () => {
  it('启动时跳过保存的旧进程，当前凭据就绪后立即刷新', async () => {
    const f = fixture();
    f.service.start();
    expect(fetchVip).not.toHaveBeenCalled();

    f.credentialsReady(43);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVip.mock.calls).toEqual([[expect.objectContaining({ pid: 43 })]]);
    expect(f.config.setVipInfo.mock.calls).toEqual([[vip, expect.any(Number), 43]]);
  });

  it.each([false, true])('离线请求期间收到就绪事件，按票据结果补刷：有效=%s', async (valid) => {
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
    else offline.reject(new WebAuthError('expired'));
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchVip).toHaveBeenCalledTimes(valid ? 1 : 2);
    if (!valid) {
      expect(f.config.clearLoginPskey.mock.calls).toEqual([['vip.qq.com']]);
      expect(fetchVip).toHaveBeenLastCalledWith(
        expect.objectContaining({ pid: 43, seedPskey: undefined }),
      );
    }
    expect(f.config.setVipInfo.mock.calls).toEqual([[vip, expect.any(Number), valid ? 0 : 43]]);
  });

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

  it('同 pid 6 小时内已有 vipCheckedAt 时重启跳过网络请求，仅按剩余时间定时刷新', async () => {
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

    // 距离 6 小时还差 4 小时：提前 1 秒不触发，到点后自动补刷。
    await vi.advanceTimersByTimeAsync(SIX_HOURS_MS - elapsedMs - 1000);
    expect(fetchVip).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchVip).toHaveBeenCalledTimes(1);
    expect(fetchVip).toHaveBeenLastCalledWith(expect.objectContaining({ pid: 43 }));
  });

  it('换 pid 或 vipCheckedAt 超期后立即刷新，并同步记录冷却表', async () => {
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

      // 2) QQ 重启换 pid（43 -> 44），即便 6 小时内有旧 pid 的 vipCheckedAt 也会刷新。
      const switchedPid = fixture(undefined, {
        record: { vip, vipCheckedAt: now, vipCheckedPid: 43 },
        options: { cooldownStore: restartedStore },
      });
      switchedPid.service.start();
      switchedPid.credentialsReady(44);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchVip).toHaveBeenCalledTimes(2);
      expect(fetchVip).toHaveBeenLastCalledWith(expect.objectContaining({ pid: 44 }));

      // 3) vipCheckedAt 超过 6 小时后刷新。
      const expired = fixture(undefined, {
        record: { vip, vipCheckedAt: now - SIX_HOURS_MS - 1000, vipCheckedPid: 45 },
      });
      expired.service.start();
      expired.credentialsReady(45);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchVip).toHaveBeenCalledTimes(3);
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
