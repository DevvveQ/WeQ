import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import type { Platform } from '@weq/platform';
import {
  AntiRecallDb,
  QqDb,
  configureQqDatabaseReadOnly,
  maintainDatabases,
  scheduleDatabase,
  withDatabasePriority,
  databasePerformance,
  databaseRequestPriority,
  type RecallBaseline,
  type RecallLogRow,
} from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { AntiRecallService } from '../src/account/anti_recall';
import type { DbChange, DbWatchTask } from '../src/account/db_watch';

const state = vi.hoisted(() => ({ tasks: [] as DbWatchTask[] }));
vi.mock('../src/account/db_watch', () => ({
  DbWatchService: class {
    mount(task: DbWatchTask) {
      state.tasks.push(task);
      return { unmount: vi.fn() };
    }
  },
}));
const roots: string[] = [];
const services: AntiRecallService[] = [];
const change: DbChange = {
  dbPath: '/fixture/msg.db',
  prevTotal: 0,
  total: 1,
  delta: 1,
  files: [],
  at: 1,
};
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const baselineAt = (recallTs: number): RecallBaseline => ({ recallTs, seen: new Set() });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function fixture(
  notificationsEnabled?: () => boolean,
  withArchive = false,
  enabled = true,
  withPreferences = false,
  configPatch: Record<string, unknown> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'weq-recall-monitor-'));
  roots.push(root);
  const path = join(root, 'msg.db');
  fixtureDb(path).exec(`CREATE TABLE weq_recall_log (
    msgid INTEGER PRIMARY KEY, conv TEXT, table_kind TEXT, sender_uid TEXT, revoke_uid TEXT,
    orig_seq INTEGER, recall_ts INTEGER, orig_body BLOB);`);
  const config = join(root, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      enabled,
      mode: 'all',
      targets: [],
      notifyEnabled: !notificationsEnabled,
      notifyTargets: notificationsEnabled ? [] : ['group:123456'],
      ...configPatch,
    }),
  );
  const nt = createSqliteStub();
  const close = vi.spyOn(nt, 'closeDb');
  const watermarks = vi.fn(async () => []);
  const notify = vi.fn();
  const observed = vi.fn();
  const resolveQqPid = vi.fn<() => number | null>(() => null);
  const service = new AntiRecallService(
    {
      msgDbPath: path,
      context: { dbKey: '', algos: {}, uin: '10001' },
      recentContacts: { listSeqWatermarks: watermarks },
    } as unknown as AccountSession,
    {
      native: { ntHelper: nt },
      resolveQqPid,
    } as unknown as Platform,
    config,
    {
      onRecall: notify,
      onObservedRecall: observed,
      notificationsEnabled,
      preferences: withPreferences
        ? {
            read: () => JSON.parse(readFileSync(config, 'utf8')),
            write: (value) => writeFileSync(config, JSON.stringify(value)),
          }
        : undefined,
      archivePath: withArchive ? join(root, 'retained.db') : undefined,
    },
  );
  services.push(service);
  return { service, nt, path, close, notify, observed, resolveQqPid, watermarks };
}
function rows(count: number, start = 1): RecallLogRow[] {
  return Array.from({ length: count }, (_, index) => ({
    msgid: String(start + index),
    kind: 'group',
    conv: '123456',
    senderUid: 'u_sender',
    revokeUid: 'u_revoker',
    origSeq: String(index + 1),
    recallTs: 1,
  }));
}
const poll = async () => {
  await state.tasks.at(-1)!.onDbFileChangeHook(change);
  await turn();
};
afterEach(() => {
  configureQqDatabaseReadOnly(() => false);
  for (const service of services.splice(0)) service.stopMonitor();
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  state.tasks.length = 0;
});

it('缺少灰条与本人自撤开关的配置默认开启，明确保存的关闭保持不变', () => {
  expect(fixture().service.statusSnapshot()).toMatchObject({
    recallTip: true,
    exemptSelfRecall: true,
  });
  expect(fixture(undefined, false, true, true).service.statusSnapshot()).toMatchObject({
    recallTip: true,
    exemptSelfRecall: true,
  });
  const explicitOff = fixture(undefined, false, true, true, {
    recallTip: false,
    exemptSelfRecall: false,
  });
  expect(explicitOff.service.statusSnapshot()).toMatchObject({
    recallTip: false,
    exemptSelfRecall: false,
  });
});

it('关闭时不查库，开启后优先取基线，结构核对和增量监听放入后台', async () => {
  const { service, nt } = fixture(undefined, false, false);
  const priorities: string[] = [];
  const inspect = vi.spyOn(AntiRecallDb.prototype, 'inspect');
  const execute = nt.executeSql;
  vi.spyOn(nt, 'executeSql').mockImplementation((...args) => {
    priorities.push(databaseRequestPriority());
    return execute.apply(nt, args);
  });
  service.startMonitor();
  await poll();
  expect(priorities).toEqual([]);
  await service.setScope('all');
  await turn();
  expect(inspect).toHaveBeenCalledOnce();
  expect(priorities[0]).toBe('interactive');
  expect(priorities.at(-1)).toBe('background');
  priorities.length = 0;
  await poll();
  expect(new Set(priorities)).toEqual(new Set(['background']));
  await service.listRecalls('group', '123456');
  expect(priorities.at(-1)).toBe('interactive');
});

it('监听和窗口共用一次核对，已有索引时不再定时查库', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, path, nt } = fixture();
  fixtureDb(path).exec('CREATE INDEX by_time ON weq_recall_log(recall_ts)');
  const inspect = vi.spyOn(AntiRecallDb.prototype, 'inspect');
  const create = vi.spyOn(nt, 'tryCreateIndex');
  service.startMonitor();
  await Promise.all([service.getStatus(), service.getTriggerNotice()]);
  await turn();
  expect(service.recallTimeIndexed).toBe(true);
  await vi.advanceTimersByTimeAsync(360_000);
  expect(inspect).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});

it('未打开窗口也能补索引，快速停用再启用取消旧任务并重新核对', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, nt } = fixture();
  const create = vi.spyOn(nt, 'tryCreateIndex');
  service.startMonitor();
  await turn();
  expect(service.recallTimeIndexed).toBe(false);
  await service.setEnabled(false);
  await service.setEnabled(true);
  await turn();
  await vi.advanceTimersByTimeAsync(6000);
  expect(create).toHaveBeenCalledOnce();
  expect(service.recallTimeIndexed).toBe(true);
});

it.each([true, false])(
  '批量读取占用期间，撤回监听只放行有时间索引的短读（索引 %s）',
  async (indexed) => {
    const { service, nt, path, notify } = fixture();
    nt.executeDatabaseRead = async ({ sql, params }) => ({
      rows: await nt.executeSql(path, sql, params),
      timing: { nativeQueueMs: 0, connectionWaitMs: 0, connectionOpenMs: 0, executionMs: 0 },
    });
    const db = fixtureDb(path);
    db.exec(
      indexed
        ? 'CREATE INDEX by_time ON weq_recall_log(recall_ts)'
        : 'CREATE INDEX weq_recall_by_time ON weq_recall_log(conv, recall_ts)',
    );
    const gate = deferred<void>();
    const report = withDatabasePriority('background', () =>
      scheduleDatabase(path, () => gate.promise, nt, undefined, { read: true }),
    );
    try {
      service.startMonitor();
      await turn();
      expect(service.recallTimeIndexed).toBe(indexed);
      db.exec(
        "INSERT INTO weq_recall_log VALUES (8,'123456','group','u_sender','u_revoker',1,1,NULL)",
      );
      await poll();
      expect(notify).toHaveBeenCalledTimes(indexed ? 1 : 0);
      expect(databasePerformance(path).queued).toBe(indexed ? 0 : 1);
    } finally {
      gate.resolve(undefined);
      await report;
    }
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  },
);

it('撤回查询未完成时，新文件变化仍能触发原文采集，增量查询合并到最后一次', async () => {
  const { DbWatchService } =
    await vi.importActual<typeof import('../src/account/db_watch')>('../src/account/db_watch');
  vi.useFakeTimers({ toFake: ['performance'] });
  const { service, path, watermarks } = fixture(undefined, true);
  const gate = deferred<RecallLogRow[]>();
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValue([]);
  const watch = new DbWatchService();
  service.startMonitor();
  await turn();
  watermarks.mockClear();
  watch.mount(state.tasks.at(-1)!);
  try {
    for (const n of [1, 2, 3]) {
      writeFileSync(path + '-change', 'x'.repeat(n));
      watch.pollNow();
      await turn();
    }
    expect(page).toHaveBeenCalledOnce();
    expect(watermarks).toHaveBeenCalledTimes(3);
    gate.resolve([]);
    await turn();
    expect(page).toHaveBeenCalledTimes(2);
  } finally {
    watch.dispose();
    gate.resolve([]);
    await service.dispose();
  }
});

it.each([
  [350, 3500],
  [700, 5000],
])('耗时 %i ms 的监听合并变化，停用后取消补查', async (duration, cooldown) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, observed } = fixture();
  const first = deferred<RecallLogRow[]>();
  const second = deferred<RecallLogRow[]>();
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValue([]);
  service.startMonitor();
  await turn();
  const initial = poll();
  await vi.advanceTimersByTimeAsync(duration);
  await poll();
  first.resolve([]);
  await initial;
  await poll();
  await poll();
  await vi.advanceTimersByTimeAsync(cooldown - 1);
  expect(page).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(page).toHaveBeenCalledTimes(2);
  await poll();
  await vi.advanceTimersByTimeAsync(duration);
  second.resolve(rows(1));
  await turn();
  expect(observed).toHaveBeenCalledOnce();
  await service.setScope('off');
  await vi.advanceTimersByTimeAsync(5000);
  expect(page).toHaveBeenCalledTimes(2);
});

it('缺时间索引不提示重装，空闲时只补索引，缺列仍由手动安装补齐', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, path, nt, resolveQqPid } = fixture(undefined, false, true, false, {
    recallTip: false,
  });
  for (const kind of ['group', 'c2c', 'dataline']) {
    fixtureDb(path).exec(`CREATE TABLE ${kind}_msg_table(
      [40001],[40002],[40003],[40011],[40012],[40020],[40021],[40027],[40800])`);
  }
  await service.applyTriggers('install');
  fixtureDb(path).exec(`
    DROP INDEX weq_recall_by_time;
    ALTER TABLE weq_recall_log DROP COLUMN graytip_done;
    INSERT INTO weq_recall_log (msgid, recall_ts, orig_body) VALUES (7,1,X'FE');`);
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  const create = vi.spyOn(nt, 'tryCreateIndex');
  resolveQqPid.mockReturnValue(123);
  const triggers = () =>
    fixtureDb(path)
      .prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name")
      .all();
  const before = triggers();
  await vi.advanceTimersByTimeAsync(61_000);
  service.startMonitor();
  await turn();
  const [status, notice] = await Promise.all([service.getStatus(), service.getTriggerNotice()]);
  expect(status).toMatchObject({ databaseRules: { state: 'installed' }, triggerNotice: null });
  expect(notice).toBeNull();
  await turn();
  await vi.advanceTimersByTimeAsync(4000);
  await service.listRecalls('group', '123456');
  await vi.advanceTimersByTimeAsync(4900);
  expect(create).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(create).toHaveBeenCalledOnce();
  expect(writes).not.toHaveBeenCalled();
  expect(triggers()).toEqual(before);
  expect(
    fixtureDb(path)
      .prepare("SELECT name FROM pragma_table_info('weq_recall_log') WHERE name='graytip_done'")
      .get(),
  ).toBeUndefined();
  expect(
    fixtureDb(path).prepare("SELECT name FROM sqlite_master WHERE name='weq_recall_by_time'").get(),
  ).toBeDefined();
  await vi.advanceTimersByTimeAsync(310_000);
  expect(await service.getTriggerNotice()).toBeNull();
  await vi.advanceTimersByTimeAsync(6000);
  expect(create).toHaveBeenCalledOnce();
  expect(await service.applyTriggers('install')).toMatchObject({
    databaseRules: { state: 'installed' },
    triggerNotice: null,
    restartSuggested: false,
  });
  const db = fixtureDb(path);
  expect(
    db.prepare('SELECT hex(orig_body) AS body FROM weq_recall_log WHERE msgid=7').get(),
  ).toMatchObject({ body: 'FE' });
  expect(
    db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT msgid, conv FROM weq_recall_log WHERE recall_ts >= 1 ORDER BY recall_ts, msgid LIMIT 200',
      )
      .all(),
  ).toContainEqual(
    expect.objectContaining({ detail: expect.stringContaining('weq_recall_by_time') }),
  );
});

it.each(['只读', '维护', '停用', '切号', '旧组件'] as const)(
  '等待空闲期间遇到%s不发起索引写入',
  async (reason) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { service, nt, path } = fixture();
    const writes = vi.spyOn(nt, 'executeSqlWrite');
    if (reason === '旧组件') delete nt.tryCreateIndex;
    service.startMonitor();
    await turn();
    await service.getStatus();
    await turn();
    const release = reason === '维护' ? maintainDatabases([path]) : undefined;
    try {
      if (reason === '只读') configureQqDatabaseReadOnly(() => true);
      if (reason === '停用') await service.setEnabled(false);
      if (reason === '切号') service.stopMonitor();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).not.toHaveBeenCalled();
      expect(
        fixtureDb(path).prepare("SELECT name FROM sqlite_master WHERE type='index'").all(),
      ).toEqual([]);
    } finally {
      release?.();
    }
  },
);

it.each(['启动前', '等待空闲时'] as const)('%s进入维护，结束后无窗口也能补索引', async (when) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, path, nt } = fixture();
  const create = vi.spyOn(nt, 'tryCreateIndex');
  let release = when === '启动前' ? maintainDatabases([path]) : undefined;
  try {
    service.startMonitor();
    await turn();
    release ??= maintainDatabases([path]);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(create).not.toHaveBeenCalled();
  } finally {
    release?.();
  }
  await vi.advanceTimersByTimeAsync(6000);
  expect(create).toHaveBeenCalledOnce();
  expect(service.recallTimeIndexed).toBe(true);
});

it('首次核对失败后自动恢复，停用时取消待重试任务', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, path } = fixture();
  fixtureDb(path).exec('CREATE INDEX by_time ON weq_recall_log(recall_ts)');
  const inspect = vi
    .spyOn(AntiRecallDb.prototype, 'inspect')
    .mockRejectedValueOnce(new Error('busy'));
  service.startMonitor();
  await turn();
  expect(service.recallTimeIndexed).toBeUndefined();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(service.recallTimeIndexed).toBe(true);
  inspect.mockRejectedValueOnce(new Error('busy'));
  service.stopMonitor();
  service.startMonitor();
  await turn();
  await service.setScope('off');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(inspect).toHaveBeenCalledTimes(3);
});

it('窗口先查失败不占用首次核对的缓存期', async () => {
  const { service, path } = fixture();
  fixtureDb(path).exec('CREATE INDEX by_time ON weq_recall_log(recall_ts)');
  const gate = deferred<RecallBaseline>();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline').mockReturnValueOnce(gate.promise);
  vi.spyOn(AntiRecallDb.prototype, 'inspect').mockRejectedValueOnce(new Error('busy'));
  service.startMonitor();
  await expect(service.getStatus()).rejects.toThrow('busy');
  gate.resolve(baselineAt(0));
  await turn();
  expect(service.recallTimeIndexed).toBe(true);
});

it('建索引调用失败后按五分钟退避，无窗口也能恢复', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, nt } = fixture();
  const create = vi.spyOn(nt, 'tryCreateIndex').mockRejectedValueOnce(new Error('fixture failure'));
  service.startMonitor();
  await turn();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(create).toHaveBeenCalledOnce();
  expect(service.recallTimeIndexed).toBe(false);
  await vi.advanceTimersByTimeAsync(6000);
  expect(create).toHaveBeenCalledTimes(2);
  expect(service.recallTimeIndexed).toBe(true);
});

it('持续水位查询时等队列空档建索引，不抢占在途查询', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, nt, path } = fixture();
  const create = vi.spyOn(nt, 'tryCreateIndex');
  service.startMonitor();
  await turn();
  await service.getStatus();
  await turn();
  const db = new QqDb(nt, { dbPath: path });
  for (let i = 0; i < 29; i++) {
    await vi.advanceTimersByTimeAsync(1000);
    await db.query('SELECT 1');
  }
  const gate = deferred<void>();
  const blocking = scheduleDatabase(path, () => gate.promise, nt, undefined, { read: true });
  await vi.advanceTimersByTimeAsync(3000);
  expect(create).not.toHaveBeenCalled();
  gate.resolve(undefined);
  await blocking;
  await vi.advanceTimersByTimeAsync(200);
  expect(create).toHaveBeenCalledOnce();
});

it('持续收到消息时即使读取队列排空也暂缓建索引，空闲后再次核对可补建', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, nt } = fixture();
  const create = vi.spyOn(nt, 'tryCreateIndex');
  service.startMonitor();
  await turn();
  expect(service.recallTimeIndexed).toBe(false);
  for (let i = 0; i < 35; i++) {
    await poll();
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(create).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(36_000);
  expect(create).toHaveBeenCalledOnce();
  expect(service.recallTimeIndexed).toBe(true);
});

it('索引遇锁后退避，状态核对不反复争锁，恢复后保留触发器原有提示', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service, nt } = fixture();
  const create = vi.spyOn(nt, 'tryCreateIndex').mockResolvedValueOnce(false);
  service.startMonitor();
  await turn();
  await service.getStatus();
  await turn();
  await vi.advanceTimersByTimeAsync(61000);
  expect(create).toHaveBeenCalledOnce();
  expect(await service.getTriggerNotice()).toEqual({ state: 'missing', action: 'install' });
  await vi.advanceTimersByTimeAsync(6000);
  expect(create).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(service.recallTimeIndexed).toBe(true);
  expect(await service.getTriggerNotice()).toEqual({ state: 'missing', action: 'install' });
  await vi.advanceTimersByTimeAsync(500);
  expect(create).toHaveBeenCalledTimes(2);
  expect(service.statusSnapshot()).toMatchObject({ error: '', restartSuggested: false });
});

it('连续落库只触发一次补查，停止监听会取消冷却期内的补查', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const { service } = fixture(undefined, true);
  const firstScan = deferred<[]>();
  const scan = vi
    .spyOn(service.archive!, 'pendingNativeIdPages')
    .mockImplementationOnce(async function* () {
      yield await firstScan.promise;
    })
    .mockImplementation(async function* () {
      yield [];
    });
  service.startMonitor();
  expect(scan).toHaveBeenCalledOnce();
  await poll();
  await poll();
  firstScan.resolve([]);
  await turn();
  await vi.advanceTimersByTimeAsync(4999);
  expect(scan).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(scan).toHaveBeenCalledTimes(2);

  await poll();
  service.stopMonitor();
  await vi.advanceTimersByTimeAsync(5000);
  expect(scan).toHaveBeenCalledTimes(2);
});

it('防撤回补查到预算后缩小同一批目标，每个待查 ID 仍处理一次', async () => {
  const { service, nt } = fixture(undefined, true);
  const wanted = Array.from({ length: 128 }, (_, index) => String(index + 1));
  vi.spyOn(service.archive!, 'pendingNativeIdPages').mockImplementation(async function* () {
    yield wanted.map((id) => ({ kind: 'group', conv: '123456', id }));
  });
  const attempted: number[] = [];
  const accepted: string[] = [];
  nt.executeSqlBudgeted = vi.fn(async (_path, _sql, params) => {
    const ids = JSON.parse(String(params?.[0])) as string[];
    attempted.push(ids.length);
    if (ids.length > 32) throw new Error('database_query_execution_timeout');
    accepted.push(...ids);
    return [];
  });
  service.startMonitor();
  await vi.waitFor(() => expect(accepted).toEqual(wanted));
  expect(attempted).toEqual([128, 64, 32, 32, 32, 32]);
  await service.dispose();
});

it('统一渠道开启但名单为空不通知；选择后以渠道为准而非旧总开关', async () => {
  let enabled = true;
  const f = fixture(() => enabled);
  f.service.startMonitor();
  await turn();
  const insert = fixtureDb(f.path).prepare(
    "INSERT INTO weq_recall_log VALUES (?, '123456', 'group', 'u_sender', 'u_revoker', ?, 1, NULL)",
  );
  expect((await f.service.getStatus()).notifyEnabled).toBe(true);
  insert.run(1, 1);
  await poll();
  expect(f.notify).not.toHaveBeenCalled();
  await f.service.setNotify({ targets: ['c2c:123456', 'group:234567'] });
  const group = { kind: 'group', id: '123456' } as const;
  expect(await f.service.setConversationNotify(group, true)).toMatchObject({
    notifyTargets: ['c2c:123456', 'group:234567', 'group:123456'],
    enabled: true,
    mode: 'all',
    targets: [],
  });
  insert.run(2, 2);
  await poll();
  expect(f.notify.mock.calls.map(([event]) => event.msgId)).toEqual(['2']);
  enabled = false;
  insert.run(3, 3);
  await poll();
  expect(f.notify).toHaveBeenCalledOnce();
  expect(f.observed.mock.calls.map(([event]) => event.msgId)).toEqual(['1', '2', '3']);
  expect(await f.service.setConversationNotify(group, false)).toMatchObject({
    notifyEnabled: false,
    notifyTargets: ['c2c:123456', 'group:234567'],
  });
  enabled = true;
  insert.run(4, 4);
  await poll();
  expect(f.notify).toHaveBeenCalledOnce();
});

it('撤回监听交付晚到的小 ID 和同秒插入的记录，历史及重复轮询不交付', async () => {
  const f = fixture();
  const old = 9007199254740993n;
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (${old},'123456','group','u_sender','u_revoker',1,1,NULL)`);
  f.service.startMonitor();
  await turn();
  await poll();
  expect(f.notify).not.toHaveBeenCalled();
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (${old - 1n},'123456','group','u_sender','u_revoker',2,2,NULL)`);
  await poll();
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (${old - 2n},'123456','group','u_sender','u_revoker',3,2,NULL)`);
  await poll();
  await poll();
  expect(f.notify.mock.calls.map(([event]) => event.msgId)).toEqual([
    String(old - 1n),
    String(old - 2n),
  ]);
  expect(f.observed.mock.calls).toEqual(f.notify.mock.calls);
  expect(f.notify.mock.calls[0]![0]).toMatchObject({
    kind: 'group',
    msgId: String(old - 1n),
    origSeq: '2',
  });
  expect(f.close).not.toHaveBeenCalled();
});

it('停止后迟到整页不通知、不补后页，也不关闭新读者共用的连接', async () => {
  const f = fixture();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline').mockResolvedValue(baselineAt(0));
  const waiting = deferred<RecallLogRow[]>();
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockReturnValueOnce(waiting.promise);
  f.service.startMonitor();
  await turn();
  f.close.mockClear();
  const pending = poll();
  f.service.stopMonitor();
  waiting.resolve(rows(200));
  await pending;
  expect(f.notify.mock.calls.length).toBe(0);
  expect(page).toHaveBeenCalledOnce();
  expect(f.close).not.toHaveBeenCalled();
});

it('重启后旧基线迟到返回不能覆盖新游标', async () => {
  const f = fixture();
  const old = deferred<RecallBaseline>();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue(baselineAt(2000));
  const page = vi.spyOn(AntiRecallDb.prototype, 'listRecallsSince').mockResolvedValue([]);
  f.service.startMonitor();
  f.service.stopMonitor();
  f.service.startMonitor();
  await turn();
  old.resolve(baselineAt(1));
  await turn();
  await poll();
  expect(page).toHaveBeenLastCalledWith({ recallTs: 2000 });
});

it('重新启用时换代基线，旧分页不能发通知或覆盖新水位', async () => {
  const f = fixture();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockResolvedValueOnce(baselineAt(0))
    .mockResolvedValue(baselineAt(2000));
  const waiting = deferred<RecallLogRow[]>();
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockReturnValueOnce(waiting.promise)
    .mockResolvedValue([]);
  f.service.startMonitor();
  await turn();
  const pending = poll();
  await f.service.setEnabled(true);
  await turn();
  waiting.resolve(rows(200, 1000));
  await pending;
  await poll();
  expect(f.notify.mock.calls.length).toBe(0);
  expect(page).toHaveBeenLastCalledWith({ recallTs: 2000 });
});

it('基线未完成时的文件变化等待同一基线，不再重复发查询', async () => {
  const f = fixture();
  const gate = deferred<RecallBaseline>();
  const baseline = vi
    .spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockReturnValue(gate.promise);
  vi.spyOn(AntiRecallDb.prototype, 'listRecallsSince').mockResolvedValue([]);
  f.service.startMonitor();
  const pending = poll();
  expect(baseline).toHaveBeenCalledOnce();
  gate.resolve(baselineAt(1000));
  await pending;
  expect(baseline).toHaveBeenCalledOnce();
});

it('基线还排队时停止监听，会撤销尚未执行的原生查询', async () => {
  const f = fixture();
  const gate = deferred<[]>();
  const blocking = scheduleDatabase(f.path, () => gate.promise, f.nt);
  const execute = vi.spyOn(f.nt, 'executeSql');
  f.service.startMonitor();
  f.service.stopMonitor();
  gate.resolve([]);
  await blocking;
  await turn();
  await turn();
  expect(execute).not.toHaveBeenCalled();
});

it('当前监听正常补齐整页后续记录，游标推进后不重复通知', async () => {
  const f = fixture();
  vi.spyOn(AntiRecallDb.prototype, 'latestRecallBaseline').mockResolvedValue(baselineAt(0));
  const page = vi
    .spyOn(AntiRecallDb.prototype, 'listRecallsSince')
    .mockResolvedValueOnce(rows(200, 1000))
    .mockResolvedValueOnce(rows(1, 1200))
    .mockResolvedValue([]);
  f.service.startMonitor();
  await turn();
  await poll();
  expect(f.notify).toHaveBeenCalledTimes(201);
  expect(page.mock.calls).toEqual([[{ recallTs: 0 }], [{ recallTs: 1, msgId: 1199n }]]);
  await poll();
  expect(page).toHaveBeenLastCalledWith({ recallTs: 1 });
  expect(f.notify).toHaveBeenCalledTimes(201);
});

it('监听未启动时更新配置不额外读取通知基线，启动后才建立', async () => {
  const f = fixture();
  const baseline = vi
    .spyOn(AntiRecallDb.prototype, 'latestRecallBaseline')
    .mockResolvedValue(baselineAt(0));
  const status = await f.service.setEnabled(true);
  expect(status.enabled).toBe(true);
  expect(baseline).not.toHaveBeenCalled();
  f.service.startMonitor();
  await turn();
  expect(baseline).toHaveBeenCalledOnce();
});

it('撤回状态、列表和目录只借用账号连接，仍保留数据线合并与空会话过滤', async () => {
  const f = fixture();
  fixtureDb(f.path).exec(`INSERT INTO weq_recall_log VALUES
    (1,'u_peer','c2c','u_sender','u_revoker',1,10,NULL),
    (2,'u_peer','dataline','u_sender','u_revoker',2,20,NULL),
    (3,'123456','group','u_sender','u_revoker',3,30,NULL),
    (4,'','group','u_sender','u_revoker',4,40,NULL)`);
  expect((await f.service.getStatus()).installed).toEqual([]);
  expect((await f.service.listRecalls('c2c', 'u_peer')).map((row) => row.msgid)).toEqual([
    '2',
    '1',
  ]);
  expect((await f.service.listRecalls('group', '123456')).map((row) => row.msgid)).toEqual(['3']);
  expect((await f.service.listRecallConversations()).map((row) => row.conv)).toEqual([
    '123456',
    'u_peer',
    'u_peer',
  ]);
  expect([...(await f.service.getRecallMap('c2c', 'u_peer', [1n, 2n])).keys()].sort()).toEqual([
    '1',
    '2',
  ]);
  expect(f.close).not.toHaveBeenCalled();
});

it('触发器写入路径仍关闭连接释放锁，不受只读连接复用影响', async () => {
  const f = fixture();
  const reconcile = vi
    .spyOn(AntiRecallDb.prototype, 'reconcile')
    .mockResolvedValue({ changed: false, installed: [] });
  await f.service.applyTriggers('install');
  expect(reconcile).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it('只读档可保存防撤回设置，但明确操作也不能写入 QQ 数据库', async () => {
  const { service, nt, path } = fixture();
  fixtureDb(path).exec(`
    CREATE TABLE group_msg_table (id INTEGER);
    CREATE TRIGGER weq_anti_recall_group AFTER INSERT ON group_msg_table BEGIN SELECT 1; END;
  `);
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  configureQqDatabaseReadOnly(() => true);
  await expect(service.applyTriggers('install')).rejects.toThrow('只读模式');
  await service.setMethod('off');
  await expect(service.applyTriggers('remove')).rejects.toThrow('只读模式');
  const db = new QqDb(nt, { dbPath: path });
  await expect(db.write('INSERT INTO group_msg_table VALUES (1)')).rejects.toThrow('只读模式');
  expect(writes).not.toHaveBeenCalled();
  expect(await service.getStatus()).toMatchObject({
    enabled: false,
    method: 'database',
    databaseReadOnly: true,
    triggerNotice: { state: 'residual', action: 'remove' },
  });
  expect(
    fixtureDb(path).prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all(),
  ).toContainEqual({ name: 'weq_anti_recall_group' });
});

it('打开可写账号保留旧触发器，多个窗口低频共用核对结果，只有明确移除才写库', async () => {
  const { service, nt, path } = fixture(undefined, false, false, true);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  fixtureDb(path).exec(`CREATE TABLE group_msg_table (id INTEGER);
    CREATE TRIGGER weq_anti_recall_group AFTER UPDATE ON group_msg_table BEGIN SELECT 1; END;`);
  const query = vi.spyOn(nt, 'executeSql');
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  expect(await service.getStatus(false)).toMatchObject({
    enabled: false,
    databaseRules: { state: 'residual' },
  });
  expect(
    await Promise.all([
      service.getTriggerNotice(),
      service.getTriggerNotice(),
      service.getTriggerNotice(),
    ]),
  ).toEqual(Array.from({ length: 3 }, () => ({ state: 'residual', action: 'remove' })));
  expect(query).toHaveBeenCalledOnce();
  expect(writes).not.toHaveBeenCalled();
  clock.mockReturnValue(59_000);
  await service.getTriggerNotice();
  expect(query).toHaveBeenCalledOnce();
  clock.mockReturnValue(60_000);
  await service.getTriggerNotice();
  expect(query).toHaveBeenCalledTimes(2);
  expect((await service.applyTriggers('remove')).triggerNotice).toBeNull();
  expect(writes).toHaveBeenCalledOnce();
});

it('QQ 运行时确实改动触发器才提示重启，QQ 换进程后自然消除提示', async () => {
  const { service, nt, path, resolveQqPid } = fixture(undefined, false, true, true);
  fixtureDb(path).exec(`CREATE TABLE group_msg_table (id INTEGER);
    CREATE TABLE c2c_msg_table (id INTEGER);
    CREATE TABLE dataline_msg_table (id INTEGER);`);
  resolveQqPid.mockReturnValue(123);
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  expect(await service.getTriggerNotice()).toEqual({ state: 'missing', action: 'install' });
  expect(writes).not.toHaveBeenCalled();
  await service.applyTriggers('install');
  expect(service.recallTimeIndexed).toBe(true);
  expect(await service.getStatus()).toMatchObject({
    restartSuggested: true,
    databaseRules: { state: 'installed' },
  });
  resolveQqPid.mockReturnValue(456);
  expect(await service.getStatus(false)).toMatchObject({
    restartSuggested: false,
    qqRunning: true,
  });
  await service.applyTriggers('install');
  expect(await service.getStatus(false)).toMatchObject({ restartSuggested: false });

  const before = service.statusSnapshot().triggerRevision;
  writes.mockClear();
  expect(await service.setMethod('off')).toMatchObject({ triggerNotice: { action: 'remove' } });
  expect(writes).not.toHaveBeenCalled();
  await expect(service.applyTriggers('install', before)).rejects.toThrow('设置已变化');
  expect(await service.applyTriggers('remove')).toMatchObject({
    applying: false,
    restartSuggested: true,
    databaseRules: { state: 'none' },
  });
});

it('切换会重写触发器的选项时，应用期间不闪现设置不一致提醒', async () => {
  const { service, path } = fixture();
  fixtureDb(path).exec(`CREATE TABLE group_msg_table (id INTEGER);
    CREATE TABLE c2c_msg_table (id INTEGER);
    CREATE TABLE dataline_msg_table (id INTEGER);`);
  await service.applyTriggers('install');
  expect(service.statusSnapshot()).toMatchObject({
    applying: false,
    triggerNotice: null,
    databaseRules: { state: 'installed' },
  });

  const entered = deferred<void>();
  const release = deferred<void>();
  const original = AntiRecallDb.prototype.reconcile;
  const reconcile = vi
    .spyOn(AntiRecallDb.prototype, 'reconcile')
    .mockImplementation(async function (this: AntiRecallDb, ...args) {
      entered.resolve(undefined);
      await release.promise;
      return original.apply(this, args);
    });
  const pending = service.applyTriggers('install', service.statusSnapshot().triggerRevision, false);
  await entered.promise;
  expect(service.statusSnapshot()).toMatchObject({
    applying: true,
    recallTip: false,
    databaseRules: { state: 'mismatch' },
    triggerNotice: null,
  });
  expect(await service.getTriggerNotice()).toBeNull();
  release.resolve(undefined);
  await pending;
  expect(service.statusSnapshot()).toMatchObject({
    applying: false,
    recallTip: false,
    databaseRules: { state: 'installed' },
    triggerNotice: null,
  });
  reconcile.mockRestore();
});

it('恢复设置的移除确认绑定到原触发器，账号关闭后也只移除已确认的规则', async () => {
  const { service, nt, path } = fixture(undefined, false, false);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const db = fixtureDb(path);
  db.exec(`CREATE TABLE group_msg_table (id INTEGER);
    CREATE TRIGGER weq_anti_recall_group AFTER UPDATE ON group_msg_table BEGIN SELECT 1; END;
    CREATE TRIGGER unrelated AFTER UPDATE ON group_msg_table BEGIN SELECT 1; END;`);
  const writes = vi.spyOn(nt, 'executeSqlWrite');
  const offered = (await service.previewResetTriggerRemoval())!.confirmation!;
  expect(writes).not.toHaveBeenCalled();
  configureQqDatabaseReadOnly(() => true);
  expect(await service.previewResetTriggerRemoval()).toEqual({ confirmation: null });
  await expect(service.prepareResetTriggerRemoval(offered)()).rejects.toThrow('只读模式');
  configureQqDatabaseReadOnly(() => false);
  db.exec(`DROP TRIGGER weq_anti_recall_group;
    CREATE TRIGGER weq_anti_recall_group AFTER UPDATE ON group_msg_table BEGIN SELECT 2; END;`);
  await expect(service.prepareResetTriggerRemoval(offered)()).rejects.toThrow('已变化');
  expect(writes).not.toHaveBeenCalled();
  clock.mockReturnValue(3_000);
  const verified = (await service.previewResetTriggerRemoval())!.confirmation!;
  const remove = service.prepareResetTriggerRemoval(verified);
  await service.dispose();
  await remove();
  expect(writes).toHaveBeenCalledOnce();
  expect(
    fixtureDb(path).prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all(),
  ).toContainEqual({ name: 'unrelated' });
});

it('防撤回关闭或不在保护范围时不触发撤回通知', async () => {
  const f = fixture(() => true, false, false, false, {
    mode: 'selected',
    targets: [],
    notifyTargets: ['group:123456'],
  });
  f.service.startMonitor();
  await turn();
  fixtureDb(f.path).exec(
    "INSERT INTO weq_recall_log VALUES (10,'123456','group','u_sender','u_revoker',1,10,NULL)",
  );
  await poll();
  expect(f.notify).not.toHaveBeenCalled();
});
