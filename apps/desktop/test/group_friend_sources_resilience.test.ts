import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { DbWatchService } from '@weq/service';
import type { AccountServices } from '../src/main/context/app_context';
import { ContactDirectoryRuntime } from '../src/main/context/contact_metrics';
import { createContactMetricsRouter } from '../src/main/ipc/routers/contact_metrics';

const hookState = vi.hoisted(() => ({
  binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg' } as {
    expectedAccountUin: string;
    expectedAccountConfigId: string;
  } | null,
  available: true,
  queryEnabled: false,
  summary: {
    data: undefined as
      | {
          friendUids: string[];
          nonFriendCount: number;
          rosterComplete: boolean;
          addedUids: string[];
          pendingUids: string[];
          unknown: number;
        }
      | undefined,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
}));

vi.mock('../src/renderer/src/components/RetainedTabs.shared', () => ({
  useTabActive: () => true,
}));
vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({ binding: hookState.binding, available: hookState.available }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: { account: { qqWrite: { friendClue: { query: vi.fn() } } } },
  trpc: {
    account: {
      contactMetrics: {
        groupFriendSources: {
          useQuery: (_input: unknown, opts?: { enabled?: boolean }) => {
            hookState.queryEnabled = Boolean(opts?.enabled);
            return hookState.summary;
          },
        },
      },
    },
  },
}));

import { useGroupFriendSources } from '../src/renderer/src/hooks/useGroupFriendSources';

const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  hookState.binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg' };
  hookState.available = true;
  hookState.queryEnabled = false;
  hookState.summary = {
    data: undefined,
    isError: false,
    isFetching: false,
    refetch: vi.fn(async () => ({ data: undefined, isError: false })),
  };
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function createRuntime(online = true) {
  const root = await mkdtemp(join(tmpdir(), 'weq-group-sources-'));
  const services = {
    recentContacts: { getRecentContact: vi.fn(async () => []) },
    deletedSessions: { listDeletedSessions: vi.fn(async () => []) },
    profile: {
      listBuddies: vi.fn(async () => [] as Array<{ uid: string; uin: bigint }>),
      profilesByUids: vi.fn(async () => [] as Array<{ uid: string; uin: bigint; isBot: boolean }>),
    },
    accountWrite: {
      friendRoster: vi.fn(async () => ({
        friends: [{ uid: 'u_online', uin: '20002', categoryId: 0 }],
        categories: null,
      })),
    },
    peerStats: {},
    profileExtras: {},
    intentSense: { cachedProfileSummaries: vi.fn(() => []) },
    groupInfo: {
      setMemberRosterCache: vi.fn(),
      setGroupProfileCache: vi.fn(),
      disposeGroupProfiles: vi.fn(),
      listGroupDirectory: vi.fn(async () => [{ groupCode: '123456789012345', memberCount: 2 }]),
      listExportMembers: vi.fn(async () => [
        { uid: 'u_online', uin: '20002' },
        { uid: 'u_stranger', uin: '30003' },
      ]),
      listAllGroupsExt: vi.fn(async () => []),
      contactMembershipSnapshot: vi.fn(async () => new Map()),
    },
  };
  const session = {
    context: { uin: '99999' },
    selfUid: 'u_self',
    c2cMsgs: { directoryTimePage: vi.fn(async () => ({ items: [], done: true })) },
    groupMsgs: {
      recentDirectoryTimes: vi.fn(async () => ({})),
      directoryTimes: vi.fn(async () => ({ time: null, mine: null })),
    },
    profileInfo: { dbPath: '/synthetic/profile.db' },
    groupMembers: { dbPath: '/synthetic/groups.db', selfJoinTimes: vi.fn(async () => ({})) },
  };
  const watcher = { mount: () => ({ unmount: vi.fn() }) };
  const runtime = new ContactDirectoryRuntime(
    services as unknown as AccountServices,
    session as unknown as AccountSession,
    root,
    watcher as unknown as DbWatchService,
    () => online,
    () => true,
    'synthetic',
    60_000,
    60_000,
  );
  cleanups.push(async () => {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return { runtime, services };
}

describe('contactMetrics 群号校验与好友来源容错', () => {
  it('IPC 群号校验支持 11–15 位长群号并拒绝超长或非法群号', async () => {
    const groupFriendSources = vi.fn(async (code: string) => ({ code }));
    const router = createContactMetricsRouter(
      () => ({ groupFriendSources }) as unknown as ContactDirectoryRuntime,
    );
    const caller = router.createCaller({});
    const binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg' };

    await expect(
      caller.groupFriendSources({ ...binding, groupCode: '123456789012345' }),
    ).resolves.toEqual({ code: '123456789012345' });
    await expect(
      caller.groupFriendSources({ ...binding, groupCode: '1234567890123456' }),
    ).rejects.toThrow();
    await expect(caller.groupFriendSources({ ...binding, groupCode: '012345' })).rejects.toThrow();
  });

  it('本地 buddy_list 抛错或为空时在线回退 friendRoster，缺 uin 列时从资料补全', async () => {
    const { runtime, services } = await createRuntime(true);
    services.profile.listBuddies.mockRejectedValueOnce(new Error('no such column: 25007'));
    await expect(runtime.groupFriendSources('123456789012345')).resolves.toMatchObject({
      friendUids: ['u_online'],
      nonFriendCount: 1,
      rosterComplete: true,
    });

    services.profile.listBuddies.mockResolvedValueOnce([]);
    await expect(runtime.groupFriendSources('123456789012345')).resolves.toMatchObject({
      friendUids: ['u_online'],
      nonFriendCount: 1,
    });

    services.profile.listBuddies.mockResolvedValueOnce([{ uid: 'u_online', uin: 0n }]);
    services.profile.profilesByUids.mockResolvedValueOnce([
      { uid: 'u_online', uin: 20002n, isBot: false },
    ]);
    await expect(runtime.groupFriendSources('123456789012345')).resolves.toMatchObject({
      friendUids: ['u_online'],
      nonFriendCount: 1,
    });
  });

  it('useGroupFriendSources 支持 15 位群号，重试期间按 isFetching 切换加载态不死锁', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    cleanups.push(() => act(() => root.unmount()));

    let latest!: ReturnType<typeof useGroupFriendSources>;
    function Probe({ groupCode }: { groupCode: string }) {
      latest = useGroupFriendSources(groupCode);
      return null;
    }

    const render = (groupCode = '123456789012345') =>
      act(() => root.render(h(Probe, { groupCode })));

    // 1. 15 位群号应启用查询
    hookState.summary.isError = true;
    hookState.summary.isFetching = false;
    render('123456789012345');
    expect(hookState.queryEnabled).toBe(true);
    expect(latest.text).toBe('读取失败，点击重试');
    expect(latest.disabled).toBe(false);

    // 2. 点击重试触发 refetch；refetch 期间 isError 仍为 true 且 isFetching=true，应展示读取中并禁用防连点
    const openList = vi.fn();
    act(() => latest.activate(openList));
    expect(hookState.summary.refetch).toHaveBeenCalledOnce();
    expect(openList).not.toHaveBeenCalled();

    hookState.summary.isError = true;
    hookState.summary.isFetching = true;
    render('123456789012345');
    expect(latest.text).toBe('读取中…');
    expect(latest.disabled).toBe(true);

    // 3. 重试完成后切回正常结果态
    hookState.summary.isError = false;
    hookState.summary.isFetching = false;
    hookState.summary.data = {
      friendUids: ['u_online'],
      nonFriendCount: 1,
      rosterComplete: true,
      addedUids: ['u_online'],
      pendingUids: [],
      unknown: 0,
    };
    render('123456789012345');
    expect(latest.text).toBe('1');
    expect(latest.settled).toBe(true);
    expect(latest.disabled).toBe(false);
    act(() => latest.activate(openList));
    expect(openList).toHaveBeenCalledOnce();
  });

  it('useGroupFriendSources 离线缺线索时不显示「点击统计」，已有命中可直接查看名单，零命中保持禁用', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    cleanups.push(() => act(() => root.unmount()));

    let latest!: ReturnType<typeof useGroupFriendSources>;
    function Probe() {
      latest = useGroupFriendSources('123456789');
      return null;
    }
    const render = () => act(() => root.render(h(Probe)));

    // 1. 离线但本地已有 2 位命中：文案仅显示 2+，允许点击查看已统计名单
    hookState.available = false;
    hookState.summary.data = {
      friendUids: ['u_1', 'u_2', 'u_3'],
      nonFriendCount: 1,
      rosterComplete: true,
      addedUids: ['u_1', 'u_2'],
      pendingUids: ['u_3'],
      unknown: 0,
    };
    render();
    expect(latest.text).toBe('2+');
    expect(latest.disabled).toBe(false);
    expect(latest.settled).toBe(false);
    expect(latest.reason).toContain('点击查看已统计名单');
    expect(latest.partialNotice).toContain('QQ 在线后可补齐其余好友线索');

    const openList = vi.fn();
    act(() => latest.activate(openList));
    expect(openList).toHaveBeenCalledOnce();

    // 2. 离线且本地 0 命中：文案显示 0+（不写「点击统计」），保持禁用
    hookState.summary.data = {
      friendUids: ['u_3'],
      nonFriendCount: 1,
      rosterComplete: true,
      addedUids: [],
      pendingUids: ['u_3'],
      unknown: 0,
    };
    render();
    expect(latest.text).toBe('0+');
    expect(latest.disabled).toBe(true);
    expect(latest.reason).toBe('QQ 在线后可补齐好友线索');

    // 3. 在线缺线索：保留「点击统计」并触发补齐而非直接打开列表
    hookState.available = true;
    hookState.summary.data = {
      friendUids: ['u_1', 'u_3'],
      nonFriendCount: 1,
      rosterComplete: true,
      addedUids: ['u_1'],
      pendingUids: ['u_3'],
      unknown: 0,
    };
    render();
    expect(latest.text).toBe('1+，点击统计');
    expect(latest.disabled).toBe(false);
    expect(latest.partialNotice).toBeUndefined();
    const openOnline = vi.fn();
    await act(async () => {
      latest.activate(openOnline);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(openOnline).not.toHaveBeenCalled();

    // 4. 名单不完整但无待补齐线索：无论在线或离线均不卡在「点击统计」，可直接查看已识别名单
    hookState.summary.data = {
      friendUids: ['u_1'],
      nonFriendCount: 1,
      rosterComplete: false,
      addedUids: ['u_1'],
      pendingUids: [],
      unknown: 0,
    };
    render();
    expect(latest.text).toBe('1+');
    expect(latest.disabled).toBe(false);
    expect(latest.partialNotice).toBe('本地群成员名单尚未完整，仅显示已识别记录。');
    const openRosterPartial = vi.fn();
    act(() => latest.activate(openRosterPartial));
    expect(openRosterPartial).toHaveBeenCalledOnce();
  });
});
