// @vitest-environment node
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, afterEach, vi } from 'vitest';
import { PersonHistoryStore, type Observation } from '../src/main/person_history_store';
import type { HistoryTarget } from '../src/shared/person_history';
import { scanHistoryBatch, historySummary } from '../src/main/person_history';
import { emitAccountClosing } from '../src/main/context/account_runtime';
import type { AccountSession } from '@weq/account';
import type { AccountServices } from '../src/main/context/app_context';

const fixture = vi.hoisted(() => ({
  root: '',
  overrides: {} as Record<string, unknown>,
  account: {
    selfUid: 'u_me',
    msgDbPath: '',
    context: { uin: '10001' },
    uidMap: { uinByUid: () => undefined },
  },
  services: {} as AccountServices,
}));
vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => fixture,
  requirePlatform: () => ({ appDataRoot: () => fixture.root }),
  accountRuntimeCacheRoot: () => fixture.root,
}));
vi.mock('../src/main/qq_client_builds', () => ({ getQqClientBuildCatalogCached: () => undefined }));
vi.mock('../src/main/message_device_sources', () => ({
  getClientBuildOverrideStore: () => ({ listOverrides: () => fixture.overrides }),
}));
const target: HistoryTarget = { uid: 'u_me', name: '本人', tab: 'names', scope: 'all' };
const db = new PersonHistoryStore(':memory:');
afterEach(async () => {
  db.close();
  fixture.overrides = {};
  emitAccountClosing(fixture.account as unknown as AccountSession);
  if (fixture.root) await rm(fixture.root, { recursive: true, force: true });
  fixture.root = '';
});
function row(id: number, patch: Partial<Observation> = {}): Observation {
  return {
    kind: 'group',
    conv: '10003',
    msgId: String(id),
    seq: String(id),
    time: 1000 + id,
    clientSeq: 0,
    card: '甲',
    nickname: '小明',
    isSelf: true,
    ...patch,
  };
}
it('按人和范围共享索引，重复扫描不增加计数，改回原称呼保留两段及精确首末消息', async () => {
  const group = {
    kind: 'group' as const,
    rows: [row(1), row(2), row(3, { card: '乙' }), row(4), row(5, { conv: '10004' })],
  };
  await db.call('write', target, [group]);
  const count = await db.call('write', target, [
    group,
    { kind: 'c2c', rows: [row(6, { conv: 'u_friend', kind: 'c2c', card: undefined })] },
  ]);
  expect(count).toBe(6);
  const all = await db.call('summary', target, false);
  expect(all.rows[0]).toMatchObject({
    field: 'nickname',
    count: 6,
    first: { id: '1' },
    last: { id: '6', conv: 'u_friend' },
  });
  expect(
    (await db.call('summary', { ...target, scope: 'current', groupCode: '10003' }, false)).count,
  ).toBe(4);
  expect((await db.call('summary', { ...target, uid: 'u_other' }, false)).count).toBe(0);
  const selected = { target, filter: { field: 'card' as const, value: '甲', groupCode: '10003' } };
  expect((await db.call('periods', selected, 0)).rows).toMatchObject([
    { first: { id: '4' }, last: { id: '4' } },
    { first: { id: '1' }, last: { id: '2' } },
  ]);
  expect(await db.call('conversations', selected)).toMatchObject([{ count: 3, last: { id: '4' } }]);
  expect((await db.call('messages', selected, 'group', '10003', 0)).map((r) => r.id)).toEqual([
    '4',
    '2',
    '1',
  ]);
});
it('版本和平台筛选复用同一批来源，推测记录可排除，分页不混入同名版本', async () => {
  const data = Array.from({ length: 65 }, (_, i) =>
    row(i + 1, {
      platform: i === 0 ? 'Android QQ' : 'Windows QQ',
      version: '9.9',
      inferred: i === 1,
    }),
  );
  await db.call('write', target, [{ kind: 'group', rows: data }]);
  const devices = { ...target, tab: 'devices' as const };
  const summary = await db.call('summary', devices, true);
  expect(summary.rows.find((r) => r.value === 'Windows QQ')?.count).toBe(63);
  const selected = {
    target: devices,
    filter: { field: 'version' as const, platform: 'Windows QQ', value: '9.9', confirmed: true },
  };
  expect(await db.call('messages', selected, 'group', '10003', 0)).toHaveLength(51);
  expect((await db.call('messages', selected, 'group', '10003', 50)).at(-1)?.id).toBe('3');
});
it('重启后接续未完批次，再从整轮高位增量读取，自己的 WeQ 宿主记录与推测分开', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-'));
  fixture.account.msgDbPath = fixture.root;
  const page = vi
    .fn()
    .mockResolvedValueOnce({
      rows: [row(3)],
      highWater: '9',
      nextCursor: '5',
      scanned: 1024,
      scannedTime: 1700000000,
    })
    .mockResolvedValueOnce({
      rows: [row(2, { cluster: 'android-main' })],
      highWater: '4',
      scanned: 2,
    })
    .mockResolvedValueOnce({ rows: [row(5, { sendType: 1 })], highWater: '10', scanned: 1 });
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryPage: page, hiddenNativeMessageIds: () => [] },
    deviceSources: {
      lookupBatch: () => new Map([['3', { sentFromWeq: true, hostPlatform: 'macos' }]]),
    },
  } as unknown as AccountServices;
  const current = {
    ...target,
    scope: 'current' as const,
    groupCode: '10003',
    tab: 'devices' as const,
  };
  expect(await scanHistoryBatch(fixture.services, current)).toEqual({
    done: false,
    count: 1,
    scanned: [{ kind: 'group', scanned: 1024, scannedTime: 1700000000, done: false }],
  });
  emitAccountClosing(fixture.account as unknown as AccountSession);
  expect(await scanHistoryBatch(fixture.services, current)).toEqual({
    done: true,
    count: 2,
    scanned: [{ kind: 'group', scanned: 2, done: true }],
  });
  expect(page.mock.calls[1]?.[0]).toMatchObject({ cursor: '5', self: true, groupCode: '10003' });
  expect(await scanHistoryBatch(fixture.services, current)).toEqual({
    done: true,
    count: 3,
    scanned: [{ kind: 'group', scanned: 1, done: true }],
  });
  expect(page.mock.calls[2]?.[0]).toMatchObject({ after: '9' });
  const summary = await historySummary(fixture.services, current, false, true);
  expect(summary.complete).toBe(true);
  expect(summary.rows.filter((r) => r.field === 'platform').map((r) => r.value)).toEqual([
    '本机 QQ',
    'macOS QQ',
  ]);
});

it('旧索引中的 WeQ 平台行打开时迁移为本机 QQ 并合并计数', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-history-migrate-'));
  const path = join(dir, 'legacy.sqlite');
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite',
  ) as typeof import('node:sqlite');
  const seed = new DatabaseSync(path);
  seed.exec(`CREATE TABLE messages(
    uid TEXT,kind TEXT,conv TEXT,id TEXT,seq TEXT,time INTEGER,stamp TEXT,
    nickname TEXT,card TEXT,platform TEXT,version TEXT,icon TEXT,form TEXT,inferred INTEGER,
    clientSeq INTEGER,cluster TEXT,verified INTEGER,
    PRIMARY KEY(uid,kind,conv,id));
  INSERT INTO messages VALUES('u_me','c2c','u_peer','1','1',1000,'00000000001000|1|c2c|u_peer|1|1',NULL,NULL,'WeQ','版本未知','weq',NULL,0,0,NULL,0);
  INSERT INTO messages VALUES('u_me','c2c','u_peer','2','2',1001,'00000000001001|2|c2c|u_peer|2|2',NULL,NULL,'本机 QQ','版本未知','desktop',NULL,0,0,NULL,0);`);
  seed.close();

  const migrated = new PersonHistoryStore(path);
  try {
    const summary = await migrated.call('summary', { ...target, tab: 'devices' }, false, []);
    expect(summary.rows.filter((r) => r.field === 'platform')).toEqual([
      expect.objectContaining({ value: '本机 QQ', icon: 'desktop', count: 2, inferred: 0 }),
    ]);
  } finally {
    migrated.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('已扫全部群后复用进度，隐藏与恢复同步影响条数、首末定位和预览', async () => {
  const group = { ...target, scope: 'group' as const };
  const current = { ...target, scope: 'current' as const, groupCode: '10003' };
  await db.call('write', group, [
    {
      kind: 'group',
      next: { after: '501' },
      rows: [row(-2, { time: 1001 }), row(-1, { time: 1001 }), row(2)],
    },
  ]);
  expect(await db.call('cursor', current, 'group')).toEqual({ after: '501' });
  const result = await db.call('summary', current, false, ['-2', '2']);
  expect(result).toMatchObject({
    complete: true,
    count: 1,
    rows: [
      { count: 1, first: { id: '-1' } },
      { count: 1, last: { id: '-1' } },
    ],
  });
  const selected = {
    target: current,
    filter: { field: 'nickname' as const, value: '小明' },
    hidden: ['-2', '2'],
  };
  expect(await db.call('messages', selected, 'group', '10003', 0)).toMatchObject([{ id: '-1' }]);
  expect(await db.call('conversations', selected)).toMatchObject([{ count: 1 }]);
  expect((await db.call('periods', selected, 0)).rows).toMatchObject([{ count: 1 }]);
  expect((await db.call('summary', current, false)).rows[0]).toMatchObject({
    count: 3,
    first: { id: '-2' },
    last: { id: '2' },
  });
});

it('机器人与实时平台冲突的发言不参与多端线索', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-'));
  fixture.account.msgDbPath = fixture.root;
  const rows = [200, 201, 9000, 9001, 203, 204, 9003, 9004].map((clientSeq, i) =>
    row(i + 1, {
      kind: 'c2c',
      conv: 'u_peer',
      cluster: 'android-main',
      card: undefined,
      isSelf: false,
      clientSeq,
    }),
  );
  const request = { ...target, uid: 'u_peer', tab: 'devices' as const, scope: 'c2c' as const };
  let mode = 'bot';
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryRecent: async () => rows, hiddenNativeMessageIds: () => [] },
    deviceSources: {
      lookupBatch: () =>
        new Map(
          rows.map((r) => [
            r.seq,
            r.clientSeq > 500
              ? mode === 'bot'
                ? { fromAppId: 3091 }
                : mode === 'conflict'
                  ? { liveCluster: 'desktop' }
                  : {}
              : {},
          ]),
        ),
    },
  } as unknown as AccountServices;
  expect((await historySummary(fixture.services, request, true, false)).hints).toEqual([]);
  mode = 'conflict';
  expect((await historySummary(fixture.services, request, true, false)).hints).toEqual([]);
  mode = 'normal';
  expect((await historySummary(fixture.services, request, true, false)).hints).toMatchObject([
    { platform: 'Android' },
  ]);
});

it('重新扫描只替换所选范围，保留其他群的观察记录和进度', async () => {
  const all = { ...target, scope: 'group' as const };
  const current = { ...target, scope: 'current' as const, groupCode: '10003' };
  await db.call('write', all, [
    { kind: 'group', next: { after: '9' }, rows: [row(1), row(2, { conv: '10004' })] },
  ]);
  await db.call('write', current, [
    {
      kind: 'group',
      previous: { after: '9' },
      restart: true,
      next: { cursor: '2', high: '9' },
      rows: [row(3, { card: '新称呼' })],
    },
  ]);
  expect(await db.call('cursor', current, 'group')).toEqual({ cursor: '2', high: '9' });
  expect(
    (await db.call('summary', current, false)).rows.find((r) => r.field === 'card')?.value,
  ).toBe('新称呼');
  expect((await db.call('summary', all, false)).count).toBe(2);
  expect(await db.call('cursor', { ...current, groupCode: '10004' }, 'group')).toEqual({
    after: '9',
  });
});

it('单群索引游标不继承全群 rowid 游标，并支持跳过已完成来源', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-idx-'));
  fixture.account.msgDbPath = fixture.root;
  const page = vi.fn().mockResolvedValueOnce({
    rows: [row(1, { kind: 'group', conv: '10003' })],
    highWater: '50:10',
    indexed: true,
    scanned: 1,
    scannedTime: 1700000000,
  });
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryPage: page, hiddenNativeMessageIds: () => [] },
    deviceSources: { lookupBatch: () => new Map() },
  } as unknown as AccountServices;
  const current = { ...target, scope: 'current' as const, groupCode: '10003' };
  const store = (await import('../src/main/person_history')).historyStore(fixture.services);
  await store.call('write', { ...target, scope: 'group' }, [
    { kind: 'group', next: { after: '99' }, rows: [] },
  ]);
  await store.call('write', current, [
    { kind: 'group', next: { after: '10:2', indexed: true }, rows: [] },
  ]);
  expect(await store.call('cursor', current, 'group')).toEqual({ after: '10:2', indexed: true });
  const batch = await scanHistoryBatch(fixture.services, target, false, new Set(['c2c']));
  expect(batch.scanned).toEqual([
    { kind: 'group', scanned: 1, scannedTime: 1700000000, done: true },
  ]);
  expect(page).toHaveBeenCalledTimes(1);
  page.mockResolvedValueOnce({
    rows: [row(2, { kind: 'group', conv: '10003' })],
    highWater: '88',
    indexed: false,
    scanned: 1,
    scannedTime: 1700000100,
  });
  await scanHistoryBatch(fixture.services, current);
  expect(await store.call('cursor', current, 'group')).toEqual({ after: '88' });
});

it('保留手机/平板形态与分发渠道，24 小时内回跳的 L1/L2 小米手机版本输出两台并存线索', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-xiaomi-'));
  fixture.account.msgDbPath = fixture.root;
  const rows = [
    row(1, { time: 1797948142, isSelf: false, card: undefined }),
    row(2, { time: 1797949393, isSelf: false, card: undefined }),
    row(3, { time: 1797949400, isSelf: false, card: undefined }),
    row(4, { time: 1797949779, isSelf: false, card: undefined }),
    row(5, { time: 1797954950, isSelf: false, card: undefined }),
    row(6, { time: 1797955000, isSelf: false, card: undefined }),
    row(7, { time: 1797955010, isSelf: false, card: undefined, cluster: 'android-main' }),
  ];
  const bySeq = new Map([
    ['1', { fromAppId: 1001, fromInstId: 537413092 }],
    ['2', { fromAppId: 1001, fromInstId: 537409641 }],
    ['3', { fromAppId: 1001, fromInstId: 537409641 }],
    ['4', { fromAppId: 1001, fromInstId: 537409641 }],
    ['5', { fromAppId: 1001, fromInstId: 537413092 }],
    ['6', { fromAppId: 1001, fromInstId: 537409680 }],
  ]);
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryRecent: async () => rows, hiddenNativeMessageIds: () => [] },
    deviceSources: { lookupBatch: () => bySeq, recentGroupSources: () => [] },
  } as unknown as AccountServices;
  const req = { ...target, uid: 'u_peer', tab: 'devices' as const, scope: 'group' as const };
  const summary = await historySummary(fixture.services, req, true, false);
  expect(summary.rows.filter((r) => r.field === 'platform')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        value: 'Android 小米手机',
        form: 'phone',
        channel: '小米',
        count: 5,
        inferred: 2,
      }),
      expect.objectContaining({
        value: 'Android 小米平板',
        form: 'pad',
        channel: '小米',
        count: 1,
        inferred: 0,
      }),
      expect.objectContaining({
        value: 'Android QQ',
        form: undefined,
        channel: undefined,
        count: 1,
        inferred: 1,
      }),
    ]),
  );
  expect(
    summary.rows.filter((r) => r.field === 'version' && r.platform === 'Android 小米手机'),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        value: '9.5.0.44475',
        count: 2,
        inferred: 2,
        form: 'phone',
        channel: '小米',
      }),
      expect.objectContaining({
        value: '9.3.95.44050',
        count: 3,
        inferred: 0,
        form: 'phone',
        channel: '小米',
      }),
    ]),
  );
  expect(summary.hints).toEqual([
    {
      platform: 'Android 小米手机',
      start: 1797948142,
      end: 1797954950,
      groupCount: 2,
      labels: ['9.5.0.44475', '9.3.95.44050'],
    },
  ]);
  const confirmed = await historySummary(fixture.services, req, false, true);
  expect(confirmed.hints).toEqual([]);
  expect(
    confirmed.rows.filter((r) => r.field === 'version' && r.platform === 'Android 小米手机'),
  ).toEqual([expect.objectContaining({ value: '9.3.95.44050', count: 3, inferred: 0 })]);
});

it('手动标注 TIM 和 QQ HD 的手机形态统一展示手机标识且不混入自动渠道', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-override-'));
  fixture.account.msgDbPath = fixture.root;
  fixture.overrides = {
    '537409641': {
      subAppId: '537409641',
      platform: 'android',
      product: 'tim',
      form: 'phone',
      label: 'Android TIM 测试机',
      updatedAt: 1,
    },
    '537409642': {
      subAppId: '537409642',
      platform: 'android',
      product: 'hd',
      form: 'phone',
      label: 'Android HD 测试机',
      updatedAt: 1,
    },
  };
  const rows = [
    row(1, { time: 1797948142, isSelf: false, card: undefined }),
    row(2, { time: 1797948200, isSelf: false, card: undefined }),
  ];
  const bySeq = new Map([
    ['1', { fromAppId: 1001, fromInstId: 537409641 }],
    ['2', { fromAppId: 1001, fromInstId: 537409642 }],
  ]);
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryRecent: async () => rows, hiddenNativeMessageIds: () => [] },
    deviceSources: { lookupBatch: () => bySeq, recentGroupSources: () => [] },
  } as unknown as AccountServices;
  const req = { ...target, uid: 'u_peer', tab: 'devices' as const, scope: 'group' as const };
  const summary = await historySummary(fixture.services, req, true, false);
  expect(summary.rows.filter((r) => r.field === 'platform')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        value: 'Android 手机 TIM',
        form: 'phone',
        channel: undefined,
        inferred: 0,
      }),
      expect.objectContaining({
        value: 'Android 手机 QQ HD',
        form: 'phone',
        channel: undefined,
        inferred: 0,
      }),
    ]),
  );
});

it('未识别的客户端按构建号汇总，可回到原消息，仅看已确认时隐藏', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-unknown-'));
  fixture.account.msgDbPath = fixture.root;
  const rows = [1, 2, 3, 4].map((id) => row(id, { isSelf: false }));
  const bySeq = new Map([
    ['1', { fromAppId: 1001, fromInstId: 900000001 }],
    ['2', { fromAppId: 1001, fromInstId: 900000002 }],
    ['3', { fromAppId: 1001, fromInstId: 900000001 }],
  ]);
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryRecent: async () => rows, hiddenNativeMessageIds: () => [] },
    deviceSources: { lookupBatch: () => bySeq, recentGroupSources: () => [] },
  } as unknown as AccountServices;
  const req = { ...target, uid: 'u_peer', tab: 'devices' as const, scope: 'group' as const };
  const summary = await historySummary(fixture.services, req, true, false);
  expect(summary.rows.filter((r) => r.field === 'platform')).toMatchObject([
    { value: '未知端 900000001', icon: 'unknown', count: 2, first: { id: '1' }, last: { id: '3' } },
    { value: '未知端 900000002', count: 1 },
  ]);
  expect(summary.hints).toEqual([]);
  expect((await historySummary(fixture.services, req, false, true)).rows).toEqual([]);
});
