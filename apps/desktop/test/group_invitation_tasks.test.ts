// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { backgroundTasks } from '../src/main/background_tasks';
import { emitAccountClosing } from '../src/main/context/account_runtime';
import { accountRouter } from '../src/main/ipc/routers/account';

const fixture = vi.hoisted(() => ({
  account: null as unknown as AccountSession,
  services: null as unknown,
  complete: false,
  indexedEvents: 0,
  updatedAt: 0,
  scannedTime: undefined as number | undefined,
  quickScan: vi.fn(),
  incremental: vi.fn(),
  cachedOverview: vi.fn(),
  scanBatch: vi.fn(),
  resetIndex: vi.fn(),
}));

vi.mock('../src/main/context/app_context', () => ({
  accountEventBus: new EventEmitter(),
  getAppContext: () => ({
    account: fixture.account,
    services: fixture.services,
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.complete = false;
  fixture.indexedEvents = 0;
  fixture.updatedAt = 0;
  fixture.scannedTime = undefined;
  fixture.account = { context: { uin: '10001' } } as unknown as AccountSession;
  fixture.quickScan.mockResolvedValue({
    relation: {
      groupCode: '88888',
      targetUid: 'u_alice',
      currentJoin: null,
      currentJoinStatus: 'unknown',
      joinHistory: [],
      invitedMembers: [],
      invitedCount: 0,
      invitedEventCount: 0,
      grayTipTableAvailable: true,
    },
    progress: {
      done: false,
      scanned: 12,
      found: 1,
      scannedTime: 1_700_000_000,
      grayTipTableAvailable: true,
    },
  });
  fixture.incremental.mockResolvedValue({ scanned: 3, found: 1, scannedTime: 1_700_000_100 });
  fixture.cachedOverview.mockResolvedValue({
    overview: {
      groupCode: '88888',
      inviters: [],
      records: [],
      stats: {
        totalMembers: 2,
        totalJoinRecords: 0,
        uniqueInviters: 0,
        inviteRecords: 0,
        approvedRecords: 0,
        unknownRecords: 0,
      },
      grayTipTableAvailable: true,
    },
    complete: false,
  });
  fixture.scanBatch.mockResolvedValue({
    done: true,
    scanned: 20,
    found: 4,
    scannedTime: 1_699_000_000,
    grayTipTableAvailable: true,
  });
  fixture.services = {
    accountConfig: { getRecord: () => ({ uin: '10001', configId: 'cfg-1' }) },
    groupInfo: {
      quickScanMemberInvitationRelation: fixture.quickScan,
      scanGroupInvitationsIncremental: fixture.incremental,
      getCachedGroupInvitationOverview: fixture.cachedOverview,
      scanGroupInvitationsBatch: fixture.scanBatch,
      resetGroupInvitationIndex: fixture.resetIndex,
      getInvitationIndexStatus: () => ({
        hasStore: true,
        complete: fixture.complete,
        indexedEvents: fixture.indexedEvents,
        updatedAt: fixture.updatedAt,
        ...(fixture.scannedTime !== undefined ? { scannedTime: fixture.scannedTime } : {}),
      }),
    },
  };
});

afterEach(() => {
  emitAccountClosing(fixture.account);
  for (const task of backgroundTasks.snapshot()) {
    backgroundTasks.remove(task.id);
  }
});

const binding = {
  expectedAccountUin: '10001',
  expectedAccountConfigId: 'cfg-1',
};

it('首屏成员邀请查询走轻量快扫并返回 scan 元数据', async () => {
  fixture.indexedEvents = 3;
  fixture.updatedAt = 1_700_000_500_000;
  const api = accountRouter.createCaller({});
  const result = await api.getGroupMemberInvitations({
    ...binding,
    groupCode: '88888',
    uid: 'u_alice',
  });
  expect(fixture.quickScan).toHaveBeenCalledWith(88888n, 'u_alice', expect.any(Object));
  expect(result.scan).toEqual({
    complete: false,
    taskStatus: 'idle',
    background: false,
    pausedByUser: false,
    scanned: 12,
    indexedEvents: 3,
    scannedTime: 1_700_000_000,
    updatedAt: 1_700_000_500_000,
  });
});

it('全群总览查询优先命中索引缓存与轻量高水位增量，不阻塞全量扫描', async () => {
  fixture.indexedEvents = 5;
  fixture.updatedAt = 1_700_000_600_000;
  const api = accountRouter.createCaller({});
  const result = await api.getGroupInvitationOverview({
    ...binding,
    groupCode: '88888',
  });
  expect(fixture.incremental).toHaveBeenCalledWith(88888n, expect.any(Object));
  expect(fixture.cachedOverview).toHaveBeenCalledWith(88888n);
  expect(result.scan).toEqual({
    complete: false,
    taskStatus: 'idle',
    background: false,
    pausedByUser: false,
    scanned: 3,
    indexedEvents: 5,
    scannedTime: 1_700_000_100,
    updatedAt: 1_700_000_600_000,
  });
});

it('controlGroupInvitationScan 支持启动、暂停、继续、转后台、重扫与切号释放', async () => {
  const firstBatch = Promise.withResolvers<{
    done: boolean;
    scanned: number;
    found: number;
    scannedTime: number;
    grayTipTableAvailable: boolean;
  }>();
  const secondBatch = Promise.withResolvers<{
    done: boolean;
    scanned: number;
    found: number;
    scannedTime: number;
    grayTipTableAvailable: boolean;
  }>();
  fixture.scanBatch
    .mockImplementationOnce(() => firstBatch.promise)
    .mockImplementationOnce(() => secondBatch.promise);

  const api = accountRouter.createCaller({});
  const started = await api.controlGroupInvitationScan({
    ...binding,
    groupCode: '88888',
    groupName: '测试群',
    action: 'start',
  });
  expect(started.taskStatus).toBe('running');
  expect(started.complete).toBe(false);

  // 转入任务中心后台运行
  const bg = await api.controlGroupInvitationScan({
    ...binding,
    groupCode: '88888',
    groupName: '测试群',
    action: 'background',
  });
  expect(bg.background).toBe(true);
  expect(backgroundTasks.snapshot().some((t) => t.display?.action === '扫描群邀请记录')).toBe(true);

  // 暂停扫描，首批返回后不再启动下一批
  const paused = await api.controlGroupInvitationScan({
    ...binding,
    groupCode: '88888',
    action: 'pause',
  });
  expect(paused.taskStatus).toBe('paused');
  expect(paused.pausedByUser).toBe(true);

  fixture.indexedEvents = 2;
  firstBatch.resolve({
    done: false,
    scanned: 50,
    found: 2,
    scannedTime: 1_700_000_000,
    grayTipTableAvailable: true,
  });
  await vi.waitFor(() => expect(fixture.scanBatch).toHaveBeenCalledTimes(1));

  // 继续扫描并完成
  const resumed = await api.controlGroupInvitationScan({
    ...binding,
    groupCode: '88888',
    action: 'resume',
  });
  expect(resumed.taskStatus).toBe('running');
  expect(resumed.pausedByUser).toBe(false);

  fixture.complete = true;
  fixture.indexedEvents = 4;
  fixture.updatedAt = 1_700_000_900_000;
  secondBatch.resolve({
    done: true,
    scanned: 30,
    found: 2,
    scannedTime: 1_699_000_000,
    grayTipTableAvailable: true,
  });
  await vi.waitFor(async () => {
    const status = await api.controlGroupInvitationScan({
      ...binding,
      groupCode: '88888',
      action: 'status',
    });
    expect(status.taskStatus).toBe('completed');
    expect(status.complete).toBe(true);
    expect(status.scanned).toBe(80);
  });

  // 重新扫描清空索引并重启
  fixture.scanBatch.mockResolvedValueOnce({
    done: true,
    scanned: 10,
    found: 1,
    scannedTime: 1_698_000_000,
    grayTipTableAvailable: true,
  });
  await api.controlGroupInvitationScan({
    ...binding,
    groupCode: '88888',
    action: 'restart',
  });
  expect(fixture.resetIndex).toHaveBeenCalledWith(88888n);
});
