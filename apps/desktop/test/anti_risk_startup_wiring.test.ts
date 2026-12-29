// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NtHelperBinding } from '@weq/native';
import { encode, GetContactOnlineStatusList } from '@weqbot/protocol';
import {
  AutoOnlineCircuitBreaker,
  AutoOnlineCircuitOpenError,
  AutoOnlineCooldownStore,
  DEFAULT_STARTUP_STABILITY_WINDOW_MS,
  OnlineStatusService,
  StabilityWindowScheduler,
  runWithOnlineRequestOrigin,
  unwrapAutoCircuitBreakerNative,
  wrapNativeWithAutoCircuitBreaker,
} from '@weq/service';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ssoWorkState } from '../../../packages/service/src/account/sso_lifecycle';
import {
  readCachedContactSpecialCare,
  registerContactSpecialCareCachePath,
} from '../src/main/ipc/routers/contact_special_care';
import {
  readCachedDoubtFriendInbox,
  registerDoubtFriendCachePath,
} from '../src/main/ipc/routers/doubt_friend_cache';
import { resolveStartupQqSyncProxyAction } from '../src/main/context/startup_qq_file_policy';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-anti-risk-wiring-'));
  tempDirs.push(dir);
  return dir;
}

const SECRET_KEYS = [
  'skey',
  'pskey',
  'p_skey',
  'cookie',
  'a2',
  'd2',
  'd2Key',
  'clientKey',
  'secToken',
  'sid',
];

function expectZeroSecrets(rawJson: string): void {
  const parsed = JSON.parse(rawJson) as unknown;
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      expect(SECRET_KEYS).not.toContain(key);
      walk(value);
    }
  };
  walk(parsed);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 1+2+3 anti-risk-control startup guard integration', () => {
  it('guardedNt 保留非网络原生方法与 ssoWorkState 归属一致性，仅熔断 auto 而放行 user', async () => {
    const dir = makeTempDir();
    const breakerPath = join(dir, 'acc-breaker.json');
    let now = 1_000_000;
    const breaker = new AutoOnlineCircuitBreaker({
      filePath: breakerPath,
      uin: '10001',
      windowMs: 600_000,
      maxEvents: 1,
      now: () => now,
    });

    let seq = 1000;
    const rawNt = {
      sendOidbPacket: vi.fn(async () =>
        Buffer.from(
          encode(GetContactOnlineStatusList.respSchema, {
            items: [{ uid: 'u_friend', status: 10, extStatus: 0, statusText: '电脑在线' }],
          }),
        ),
      ),
      sendPacket: vi.fn(async () => Buffer.from('ok')),
      getKey: vi.fn(() => 'local-db-key'),
      decrypt: vi.fn(() => true),
      resetPacketSequence: vi.fn((min?: number) => {
        seq = Math.max(seq + 1, min ?? 1000);
        return seq;
      }),
      setPacketSequence: vi.fn((next: number) => {
        seq = next;
        return seq;
      }),
      currentPacketSequence: vi.fn(() => seq),
    } satisfies Partial<NtHelperBinding>;

    const guardedNt = wrapNativeWithAutoCircuitBreaker(rawNt, breaker, () => 4242);
    const secondGuardedNt = wrapNativeWithAutoCircuitBreaker(rawNt, breaker, () => 4242);

    // 同一底层 native 在不同包装实例间共享 ssoWorkState（防重开竞态清错会话）。
    expect(unwrapAutoCircuitBreakerNative(guardedNt)).toBe(rawNt);
    expect(ssoWorkState(guardedNt, 4242)).toBe(ssoWorkState(rawNt, 4242));
    expect(ssoWorkState(secondGuardedNt, 4242)).toBe(ssoWorkState(rawNt, 4242));

    // 第 1 次 auto 放行，第 2 次 auto 触发熔断。
    await runWithOnlineRequestOrigin('auto', async () => {
      await guardedNt.sendPacket(4242, 'cmd.auto.1', Buffer.alloc(0));
      now += 1000;
      await expect(guardedNt.sendPacket(4242, 'cmd.auto.2', Buffer.alloc(0))).rejects.toThrow(
        AutoOnlineCircuitOpenError,
      );

      // 即使熔断已打开，本地非网络方法依然直透。
      expect(guardedNt.getKey()).toBe('local-db-key');
      expect(guardedNt.decrypt()).toBe(true);
      expect(guardedNt.resetPacketSequence(2000)).toBe(2000);
      expect(guardedNt.setPacketSequence(2064)).toBe(2064);
      expect(guardedNt.currentPacketSequence()).toBe(2064);
    });

    // user 来源恒放行且不消耗配额。
    await expect(guardedNt.sendPacket(4242, 'cmd.user', Buffer.alloc(0))).resolves.toEqual(
      Buffer.from('ok'),
    );
    expect(rawNt.sendPacket).toHaveBeenCalledTimes(2);
    expectZeroSecrets(readFileSync(breakerPath, 'utf-8'));
  });

  it('稳定窗延迟、下线取消、跨重启磁盘快照复用与零凭据落盘完整闭环', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const cooldownPath = join(dir, 'acc-cooldown.json');
    const breakerPath = join(dir, 'acc-breaker.json');
    const onlineStatusPath = join(dir, 'acc-online-status.json');
    const specialCarePath = join(dir, 'acc-special-care.json');
    const doubtFriendPath = join(dir, 'acc-doubt-friend.json');

    const cooldown = new AutoOnlineCooldownStore({ filePath: cooldownPath, uin: '10001' });
    const breaker = new AutoOnlineCircuitBreaker({
      filePath: breakerPath,
      uin: '10001',
      maxEvents: 1,
    });
    const rawNt = {
      sendOidbPacket: vi.fn(async () =>
        Buffer.from(
          encode(GetContactOnlineStatusList.respSchema, {
            items: [{ uid: 'u_friend', status: 10, extStatus: 0, statusText: '手机在线' }],
          }),
        ),
      ),
      sendPacket: vi.fn(async () => Buffer.alloc(0)),
    } satisfies Partial<NtHelperBinding>;
    const guardedNt = wrapNativeWithAutoCircuitBreaker(rawNt, breaker, () => 9001);

    let online = true;
    const onlineStatus = new OnlineStatusService(
      { misc: { getUserOnlineStatus: async () => null } },
      { nt: guardedNt, resolvePid: () => 9001 },
      { uid: 'u_self', uin: '10001', isOnline: () => online },
      undefined,
      { cacheFilePath: onlineStatusPath, cooldownStore: cooldown },
    );

    // 1. 稳定窗延迟触发；下线取消后不会在窗口到期时发包。
    const scheduler = new StabilityWindowScheduler();
    scheduler.schedule('online-status-prime', DEFAULT_STARTUP_STABILITY_WINDOW_MS, () =>
      onlineStatus.primeOnlineStatusList(),
    );
    vi.advanceTimersByTime(DEFAULT_STARTUP_STABILITY_WINDOW_MS - 1_000);
    expect(rawNt.sendOidbPacket).not.toHaveBeenCalled();

    online = false;
    scheduler.cancelAll();
    vi.advanceTimersByTime(10_000);
    expect(rawNt.sendOidbPacket).not.toHaveBeenCalled();

    // 2. 重新上线后走满稳定窗，完成一次 0x116D_1 并落盘快照 + 冷却 + 熔断记录。
    online = true;
    scheduler.schedule('online-status-prime', DEFAULT_STARTUP_STABILITY_WINDOW_MS, () =>
      onlineStatus.primeOnlineStatusList(),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_STARTUP_STABILITY_WINDOW_MS);
    expect(rawNt.sendOidbPacket).toHaveBeenCalledTimes(1);

    // 3. 熔断已达上限（1 次）：user 手动刷新依然放行并更新磁盘快照。
    const manualOverview = await onlineStatus.refreshOnlineStatusList();
    expect(manualOverview.source).toBe('protocol');
    expect(rawNt.sendOidbPacket).toHaveBeenCalledTimes(2);

    // 4. 模拟同 pid 重启：新 OnlineStatusService + 新 CooldownStore 复用磁盘快照，0 次发包。
    const restartedCooldown = new AutoOnlineCooldownStore({ filePath: cooldownPath, uin: '10001' });
    const restartedOnlineStatus = new OnlineStatusService(
      { misc: { getUserOnlineStatus: async () => null } },
      { nt: guardedNt, resolvePid: () => 9001 },
      { uid: 'u_self', uin: '10001', isOnline: () => true },
      undefined,
      { cacheFilePath: onlineStatusPath, cooldownStore: restartedCooldown },
    );
    await restartedOnlineStatus.primeOnlineStatusList();
    expect(rawNt.sendOidbPacket).toHaveBeenCalledTimes(2);

    // 5. 同时验证 specialCare 与 doubtFriend 落盘文件不含任何敏感凭据字段。
    const scServices = {
      accountWrite: {
        friendRoster: vi.fn(async () => ({
          friends: [
            {
              uid: 'u_care',
              uin: '10002',
              disturb: false,
              disturbPresent: false,
              specialCare: {
                enabled: true,
                zone: false,
                ring: false,
                enabledPresent: true,
                zonePresent: false,
                ringPresent: false,
              },
            },
          ],
          categories: null,
        })),
      },
      webQuery: {
        getSpecialCare: vi.fn(async () => ({ items: [], fansCount: 2 })),
      },
    };
    registerContactSpecialCareCachePath(scServices, {
      uin: '10001',
      cacheFilePath: specialCarePath,
    });
    await readCachedContactSpecialCare(scServices, { pid: 9001 });

    const dfServices = {};
    registerDoubtFriendCachePath(dfServices, { uin: '10001', cacheFilePath: doubtFriendPath });
    await readCachedDoubtFriendInbox(dfServices, { pid: 9001 }, async () => [
      {
        token: 'u_doubt',
        noticeId: 'doubt-buddy-request:u_doubt',
        uid: 'u_doubt',
        uin: '',
        groupId: '',
        name: '测试',
        message: '验证',
        groupName: '',
      },
    ]);

    for (const filePath of [
      cooldownPath,
      breakerPath,
      onlineStatusPath,
      specialCarePath,
      doubtFriendPath,
    ]) {
      expectZeroSecrets(readFileSync(filePath, 'utf-8'));
    }
  });

  it('会话能力档位覆盖绝不误拉起降级代理，也绝不把 --mode complete 写入磁盘 qq-client-sync/config.json', () => {
    // 降级覆盖：即使磁盘代理已启用也不拉起
    for (const mode of ['read-only', 'local', 'online'] as const) {
      expect(
        resolveStartupQqSyncProxyAction({
          safeMode: false,
          effectiveMode: mode,
          sessionOverride: mode,
          proxyEnabled: true,
        }),
      ).toBe('skip');
    }

    // --mode complete 但磁盘代理未启用：跳过写盘开启（绝不触发 setQqSyncProxyEnabled(root, true)）
    expect(
      resolveStartupQqSyncProxyAction({
        safeMode: false,
        effectiveMode: 'complete',
        sessionOverride: 'complete',
        proxyEnabled: false,
      }),
    ).toBe('skip');

    // --mode complete 且磁盘代理本就启用：只拉起不改配置
    expect(
      resolveStartupQqSyncProxyAction({
        safeMode: false,
        effectiveMode: 'complete',
        sessionOverride: 'complete',
        proxyEnabled: true,
      }),
    ).toBe('ensure');

    // 无会话覆盖的常规启动：保持原有行为
    expect(
      resolveStartupQqSyncProxyAction({
        safeMode: false,
        effectiveMode: 'complete',
        sessionOverride: null,
        proxyEnabled: false,
      }),
    ).toBe('enable-and-start');
    expect(
      resolveStartupQqSyncProxyAction({
        safeMode: false,
        effectiveMode: 'online',
        sessionOverride: null,
        proxyEnabled: true,
      }),
    ).toBe('ensure');
    expect(
      resolveStartupQqSyncProxyAction({
        safeMode: true,
        effectiveMode: 'complete',
        sessionOverride: null,
        proxyEnabled: true,
      }),
    ).toBe('skip');
  });
});
