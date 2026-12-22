// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { HistoryScanProgress, HistoryTarget } from '../src/shared/person_history';
import { backgroundTasks } from '../src/main/background_tasks';
import type { AccountServices } from '../src/main/context/app_context';
import { emitAccountClosing } from '../src/main/context/account_runtime';
import { watchTaskPage } from '../src/main/task_page';
import { manageHistoryTask } from '../src/main/person_history_tasks';

const fixture = vi.hoisted(() => ({
  root: '',
  account: { context: { uin: '12345' }, msgDbPath: '/fixture/msg.db' },
  services: {} as AccountServices,
  scan: vi.fn<
    (
      services: AccountServices,
      target: HistoryTarget,
      restart: boolean,
      skipKinds?: ReadonlySet<'c2c' | 'group'>,
    ) => Promise<{ done: boolean; count: number; scanned?: HistoryScanProgress[] }>
  >(),
}));
vi.mock('../src/main/context/app_context', () => ({
  accountRuntimeCacheRoot: () => fixture.root,
  getAppContext: () => fixture,
}));
vi.mock('../src/main/person_history', () => ({ scanHistoryBatch: fixture.scan }));

const target: HistoryTarget = { uid: 'u_fixture', name: '测试联系人', scope: 'all', tab: 'names' };
const scope = { uin: '12345', configId: 'original' };
function control(
  action: Parameters<typeof manageHistoryTask>[2],
  patch: Partial<HistoryTarget> = {},
) {
  return manageHistoryTask(fixture.services, { ...target, ...patch }, action);
}
function closeAccount() {
  emitAccountClosing(fixture.account as AccountSession);
  fixture.account = { ...fixture.account };
}
function tasks() {
  return backgroundTasks.snapshot().filter((item) => item.kind === 'person-history');
}
beforeEach(async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-person-history-'));
  fixture.services = { accountConfig: { getRecord: () => scope } } as AccountServices;
  fixture.scan.mockReset();
});
afterEach(async () => {
  closeAccount();
  for (const task of tasks()) {
    backgroundTasks.finish(task.id, 'cancelled');
    backgroundTasks.remove(task.id);
  }
  await rm(fixture.root, { recursive: true, force: true });
});

it('两个页签共用同一批扫描，前台关闭后暂停，快速继续不重复提交在途批次', async () => {
  const batch = Promise.withResolvers<{ done: boolean; count: number }>();
  fixture.scan.mockReturnValueOnce(batch.promise).mockResolvedValueOnce({ done: true, count: 7 });
  expect(control('status')).toMatchObject({ status: 'idle' });
  expect(fixture.scan).not.toHaveBeenCalled();
  control('start');
  control('start', { tab: 'devices', groupCode: '333' });
  expect(control('status', { scope: 'current', groupCode: '333' }).status).toBe('idle');
  expect(control('close').status).toBe('paused');
  control('start');
  expect(fixture.scan).toHaveBeenCalledTimes(1);
  batch.resolve({ done: false, count: 3 });
  await vi.waitFor(() => expect(control('status').status).toBe('completed'));
  expect(fixture.scan).toHaveBeenCalledTimes(2);
  expect(tasks()).toHaveLength(0);
});

it('转入后台时保留当前页签和群，支持暂停、重启恢复、重试并拒绝跨数据源执行', async () => {
  const batch = Promise.withResolvers<{ done: boolean; count: number }>();
  const group = { scope: 'current', groupCode: '333', groupName: '测试群' } as const;
  const handoff = { ...group, tab: 'devices' } as const;
  fixture.scan
    .mockReturnValueOnce(batch.promise)
    .mockRejectedValueOnce(new Error('读取失败'))
    .mockResolvedValueOnce({ done: true, count: 9 });
  control('start', group);
  expect(control('background', handoff)).toMatchObject({ status: 'running', background: true });
  expect(control('close', group).status).toBe('running');
  expect(control('status', { ...group, groupCode: '444' }).status).toBe('idle');
  expect(tasks()).toHaveLength(1);
  const id = tasks()[0]!.id;
  expect(tasks()[0]?.personHistory).toEqual({ ...target, ...handoff });
  await backgroundTasks.act(id, 'pause');
  expect(control('close', group)).toMatchObject({ status: 'paused', background: true });
  closeAccount();
  expect(tasks()).toHaveLength(0);
  batch.resolve({ done: true, count: 4 });
  expect(control('status', group)).toMatchObject({ status: 'paused', background: true });
  expect(tasks()[0]).toMatchObject({
    id,
    personHistory: { ...target, ...handoff },
    actions: [{ id: 'resume' }],
  });
  expect(fixture.scan).toHaveBeenCalledTimes(1);
  const services = fixture.services;
  fixture.services = { ...services };
  await expect(backgroundTasks.act(id, 'resume')).rejects.toThrow('数据源');
  fixture.services = services;
  await backgroundTasks.act(id, 'resume');
  await vi.waitFor(() =>
    expect(control('status', group)).toMatchObject({ status: 'failed', error: '读取失败' }),
  );
  await backgroundTasks.act(id, 'retry');
  await vi.waitFor(() =>
    expect(tasks()[0]).toMatchObject({
      id,
      status: 'completed',
      actions: [],
      note: expect.stringContaining('9'),
    }),
  );
  expect(fixture.scan).toHaveBeenCalledTimes(3);
  expect(fixture.scan).toHaveBeenLastCalledWith(
    fixture.services,
    { ...target, ...handoff },
    false,
    expect.any(Set),
  );
});

it('累计扫描进度与日期写入任务摘要，并跳过本轮已完成的来源', async () => {
  const gate = Promise.withResolvers<{
    done: boolean;
    count: number;
    scanned: HistoryScanProgress[];
  }>();
  fixture.scan
    .mockResolvedValueOnce({
      done: false,
      count: 2,
      scanned: [
        { kind: 'c2c', scanned: 300, scannedTime: 1725217445, done: true },
        { kind: 'group', scanned: 1024, scannedTime: 1725217445, done: false },
      ],
    })
    .mockReturnValueOnce(gate.promise);
  control('start');
  control('background');
  await vi.waitFor(() => expect(fixture.scan).toHaveBeenCalledTimes(2));
  expect([...(fixture.scan.mock.calls[1]?.[3] ?? [])]).toEqual(['c2c']);
  expect(control('status').scanned).toEqual([
    { kind: 'c2c', scanned: 300, scannedTime: 1725217445, done: true },
    { kind: 'group', scanned: 1024, scannedTime: 1725217445, done: false },
  ]);
  gate.resolve({
    done: true,
    count: 5,
    scanned: [{ kind: 'group', scanned: 512, scannedTime: 1700000000, done: true }],
  });
  await vi.waitFor(() => expect(control('status').status).toBe('completed'));
  expect(control('status').scanned).toEqual([
    { kind: 'c2c', scanned: 300, scannedTime: 1725217445, done: true },
    { kind: 'group', scanned: 1536, scannedTime: 1700000000, done: true },
  ]);
});

it('区分关闭暂停与手动暂停，并在暂停期间保留在途批次的进度', async () => {
  const gate = Promise.withResolvers<{
    done: boolean;
    count: number;
    scanned: HistoryScanProgress[];
  }>();
  fixture.scan.mockReturnValueOnce(gate.promise);
  control('start');
  expect(control('close')).toMatchObject({ status: 'paused', pausedByUser: false });
  expect(control('pause')).toMatchObject({ status: 'paused', pausedByUser: true });
  gate.resolve({
    done: false,
    count: 4,
    scanned: [{ kind: 'group', scanned: 1024, scannedTime: 1725217445, done: false }],
  });
  await vi.waitFor(() =>
    expect(control('status')).toMatchObject({
      status: 'paused',
      pausedByUser: true,
      scanned: [{ kind: 'group', scanned: 1024, scannedTime: 1725217445, done: false }],
    }),
  );
  fixture.scan.mockResolvedValueOnce({
    done: true,
    count: 6,
    scanned: [{ kind: 'group', scanned: 120, scannedTime: 1700000000, done: true }],
  });
  control('start');
  await vi.waitFor(() =>
    expect(control('status')).toMatchObject({ status: 'completed', pausedByUser: false }),
  );
  expect(control('status').scanned).toEqual([
    { kind: 'group', scanned: 1144, scannedTime: 1700000000, done: true },
  ]);
});

it('断开页面只暂停所属前台任务，交后台后仍能完成', async () => {
  const batch = Promise.withResolvers<{ done: boolean; count: number }>();
  fixture.scan.mockReturnValueOnce(batch.promise);
  let pageId: string | undefined;
  function open() {
    const page = watchTaskPage().subscribe({
      next: (value) => {
        pageId = value;
      },
    });
    manageHistoryTask(fixture.services, target, 'start', pageId);
    return page;
  }
  const first = open();
  const stale = pageId;
  first.unsubscribe();
  expect(control('status').status).toBe('paused');
  const second = open();
  expect(manageHistoryTask(fixture.services, target, 'close', stale).status).toBe('running');
  control('background');
  second.unsubscribe();
  expect(control('status').status).toBe('running');
  batch.resolve({ done: true, count: 2 });
  await vi.waitFor(() => expect(control('status').status).toBe('completed'));
  expect(fixture.scan).toHaveBeenCalledTimes(1);
});
