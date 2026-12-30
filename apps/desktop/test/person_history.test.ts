// @vitest-environment node
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, afterEach, vi } from 'vitest';
import {
  bundledQqClientBuildCatalog,
  type QqClientBuildCatalog,
} from '@weq/codec/qq-client-builds';
import { PersonHistoryStore, type Observation } from '../src/main/person_history_store';
import type { HistoryTarget } from '../src/shared/person_history';
import {
  scanHistoryBatch,
  historySummary,
  refreshHistoryDeviceOverride,
} from '../src/main/person_history';
import { emitAccountClosing } from '../src/main/context/account_runtime';
import type { AccountSession } from '@weq/account';
import type { AccountServices } from '../src/main/context/app_context';

const fixture = vi.hoisted(() => ({
  root: '',
  catalog: undefined as QqClientBuildCatalog | undefined,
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
vi.mock('../src/main/qq_client_builds', () => ({
  getQqClientBuildCatalogCached: () => fixture.catalog,
}));
vi.mock('../src/main/message_device_sources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/message_device_sources')>();
  return {
    ...actual,
    getClientBuildOverrideStore: () => ({ listOverrides: () => fixture.overrides }),
  };
});
const target: HistoryTarget = { uid: 'u_me', name: '本人', tab: 'names', scope: 'all' };
const db = new PersonHistoryStore(':memory:');
afterEach(async () => {
  db.close();
  fixture.catalog = undefined;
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
  expect(summary.rows.find((r) => r.value === 'Windows')?.count).toBe(63);
  const selected = {
    target: devices,
    filter: {
      field: 'version' as const,
      platform: 'Windows',
      device: '电脑',
      value: '9.9',
      confirmed: true,
    },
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
    '桌面端',
    'macOS',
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
      expect.objectContaining({
        value: '桌面端',
        children: [
          expect.objectContaining({ value: '本机 QQ', icon: 'desktop', count: 2, inferred: 0 }),
        ],
      }),
    ]);
    const checkDb = new DatabaseSync(path);
    try {
      const cols = (
        checkDb.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols).not.toContain('stamp');
      expect(
        (checkDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
      ).toBe(2);
    } finally {
      checkDb.close();
    }
  } finally {
    migrated.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('紧凑整数结构精确保留 64 位正负 msgId 排序且只读查询不污染字典表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-history-int64-'));
  const path = join(dir, 'compact.sqlite');
  const store = new PersonHistoryStore(path);
  try {
    const minId = '-9223372036854775808';
    const highId = '7680572303912054325';
    await store.call('write', target, [
      {
        kind: 'group',
        rows: [
          row(1, { msgId: minId, seq: '10', time: 2000 }),
          row(2, { msgId: '-1', seq: '11', time: 2000 }),
          row(3, { msgId: '0', seq: '12', time: 2000 }),
          row(4, { msgId: highId, seq: '9007199254740993', time: 2000 }),
        ],
      },
    ]);
    const selected = { target, filter: { field: 'nickname' as const, value: '小明' } };
    expect((await store.call('messages', selected, 'group', '10003', 0)).map((r) => r.id)).toEqual([
      highId,
      '0',
      '-1',
      minId,
    ]);
    expect((await store.call('periods', selected, 0)).rows[0]).toMatchObject({
      first: { id: minId, seq: '10' },
      last: { id: highId, seq: '9007199254740993' },
      count: 4,
    });
    expect(
      (await store.call('messages', { target, hidden: [highId, minId] }, 'group', '10003', 0)).map(
        (r) => r.id,
      ),
    ).toEqual(['0', '-1']);
    await store.call('write', target, [
      {
        kind: 'group',
        rows: [
          row(5, { msgId: '50', seq: '50', time: -2 }),
          row(6, { msgId: '60', seq: '60', time: -1 }),
        ],
      },
    ]);
    expect((await store.call('periods', selected, 0)).rows[0]).toMatchObject({
      first: { id: '50', time: -2 },
      last: { id: highId, time: 2000 },
      count: 6,
    });
    expect((await store.call('summary', { ...target, uid: 'u_absent' }, false)).count).toBe(0);
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const checkDb = new DatabaseSync(path);
    try {
      expect(checkDb.prepare("SELECT 1 FROM dict_str WHERE val='u_absent'").get()).toBeUndefined();
      expect(
        (checkDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
      ).toBe(2);
    } finally {
      checkDb.close();
    }
  } finally {
    store.close();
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
  const candidates = await historySummary(fixture.services, request, true, false);
  expect(candidates.hints).toEqual([]);
  expect(candidates.rows.find((row) => row.value === '其他客户端')?.children).toMatchObject([
    { value: '机器人候选', count: 4, inferred: 4 },
  ]);
  const confirmed = await historySummary(fixture.services, request, true, true);
  expect(confirmed.rows.some((row) => row.value === '其他客户端')).toBe(false);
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

it('名片仅看已确认时保留鸿蒙手机和平板及已核验的 Mac App Store，排除推断', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-harmony-'));
  fixture.account.msgDbPath = fixture.root;
  const ids = [537405211, 537405222, 537405563, 537405574, 537390542, 537404831, 537410833];
  const rows = ids.map((_, i) =>
    row(i + 1, { time: 1797948142 + i, isSelf: false, card: undefined }),
  );
  const bySeq = new Map(
    ids.map((fromInstId, i) => [String(i + 1), { fromAppId: 1001, fromInstId }]),
  );
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryRecent: async () => rows, hiddenNativeMessageIds: () => [] },
    deviceSources: { lookupBatch: () => bySeq, recentGroupSources: () => [] },
  } as unknown as AccountServices;
  const req = { ...target, uid: 'u_peer', tab: 'devices' as const, scope: 'group' as const };
  const summary = await historySummary(fixture.services, req, true, false);
  expect(summary.rows.find((r) => r.value === 'HarmonyOS')).toMatchObject({
    count: 5,
    inferred: 2,
  });
  expect(summary.rows.find((r) => r.value === 'macOS')).toMatchObject({
    count: 2,
    inferred: 1,
  });
  const confirmed = await historySummary(fixture.services, req, false, true);
  const mac = confirmed.rows.find((r) => r.value === 'macOS');
  expect(mac).toMatchObject({ count: 1, inferred: 0 });
  expect(mac?.children?.flatMap((device) => device.children?.map((v) => v.value) ?? [])).toEqual([
    '7.0.6-55723',
  ]);
  const harmony = confirmed.rows.find((r) => r.value === 'HarmonyOS');
  expect(harmony).toMatchObject({ count: 3, inferred: 0 });
  expect(
    harmony?.children?.flatMap((device) => device.children?.map((v) => v.value) ?? []).sort(),
  ).toEqual(['9.2.71', '9.2.90', '9.2.90.7735']);
});

it('保留手机/平板形态与分发渠道，24 小时内回跳的 L1/L2 小米手机版本输出两台并存线索', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-xiaomi-'));
  fixture.account.msgDbPath = fixture.root;
  // 构建表已收录 537413092（L1 小米），此处剔除以固定验证 L1/L2 并存线索。
  fixture.catalog = {
    ...bundledQqClientBuildCatalog,
    entries: Object.fromEntries(
      Object.entries(bundledQqClientBuildCatalog.entries).filter(([k]) => k !== '537413092'),
    ),
  };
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
  expect(summary.rows).toMatchObject([{ value: 'Android', count: 7, inferred: 3 }]);
  const children = summary.rows[0]!.children!;
  expect(children).toMatchObject([
    { value: '小米平板', form: 'pad', channel: '小米', count: 1, inferred: 0 },
    {
      value: '小米手机 1',
      form: 'phone',
      channel: '小米',
      count: 2,
      inferred: 2,
      children: [{ value: '9.5.0.44475', count: 2, inferred: 2 }],
    },
    {
      value: '小米手机 2',
      form: 'phone',
      channel: '小米',
      count: 3,
      inferred: 0,
      children: [{ value: '9.3.95.44050', count: 3, inferred: 0 }],
    },
    { value: '未识别设备', count: 1, inferred: 1 },
  ]);
  expect(children.at(-1)?.children).toBeUndefined();
  const confirmed = await historySummary(fixture.services, req, false, true);
  expect(confirmed.count).toBe(4);
  expect(confirmed.rows[0]?.children).toMatchObject([
    { value: '小米平板', count: 1 },
    { value: '小米手机', count: 3, inferred: 0, children: [{ value: '9.3.95.44050', count: 3 }] },
  ]);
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
  expect(summary.rows[0]?.children).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        value: '手机 TIM',
        form: 'phone',
        channel: undefined,
        inferred: 0,
      }),
      expect.objectContaining({
        value: '手机 QQ HD',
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
  expect(summary.rows[0]?.children).toMatchObject([
    { value: '无来源信息', count: 1 },
    { value: '未知端 900000001', icon: 'unknown', count: 2, first: { id: '1' }, last: { id: '3' } },
    { value: '未知端 900000002', count: 1 },
  ]);
  expect(summary.hints).toEqual([]);
  expect((await historySummary(fixture.services, req, false, true)).rows).toEqual([]);
});

function phone(id: number, version: string, extra: Partial<Observation> = {}) {
  return row(id, {
    platform: 'Android 小米手机',
    icon: 'android',
    form: 'phone',
    channel: '小米',
    version,
    verifiedVersion: true,
    ...extra,
  });
}

it('两台设备各自升级，保留旧版本和所有预览，无法分配的记录单列。增量写入与重扫一致', async () => {
  const t = { ...target, tab: 'devices' as const };
  const rows = ['old', 'A', 'B', 'A', 'C', 'B', 'C', 'D', 'C', '?'].map((v, i) => phone(i + 1, v));
  rows.push(
    row(11, { platform: 'Android QQ', icon: 'android', version: '版本未知', inferred: true }),
    row(12),
  );
  await db.call('write', t, [{ kind: 'group', rows: rows.slice(0, 4) }]);
  expect((await db.call('summary', t, false)).rows[0]?.children).toHaveLength(2);
  await db.call('write', t, [{ kind: 'group', rows: rows.slice(4) }]);
  const result = await db.call('summary', t, false);
  expect(result.rows).toMatchObject([
    {
      value: 'Android',
      count: 11,
      children: [
        {
          value: '小米手机 1',
          count: 6,
          children: [{ value: 'C' }, { value: 'A' }, { value: 'old' }],
        },
        { value: '小米手机 2', count: 3, children: [{ value: 'D' }, { value: 'B' }] },
        { value: '未识别设备', count: 2, children: [{ value: '版本未知' }, { value: '?' }] },
      ],
    },
    { value: '未识别客户端', count: 1 },
  ]);
  for (const platform of result.rows) {
    for (const filter of [
      platform,
      ...(platform.children ?? []).flatMap((r) => [r, ...(r.children ?? [])]),
    ]) {
      const selection = { target: t, filter };
      expect(await db.call('conversations', selection)).toEqual([
        { count: filter.count, last: filter.last },
      ]);
      const page = await db.call('messages', selection, 'group', '10003', 0);
      expect(page).toHaveLength(filter.count);
      expect(page[0]).toEqual(filter.last);
      expect(page.at(-1)).toEqual(filter.first);
    }
  }
  await db.call('write', t, [{ kind: 'group', rows: rows.reverse(), restart: true }]);
  expect(await db.call('summary', t, false)).toEqual(result);
});

it('在最近 4096 条之前的来回切换仍能拆分，切换范围或隐藏证据后重新判定', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: [
        phone(1, 'A'),
        phone(2, 'B', { conv: '10004' }),
        phone(3, 'A'),
        ...Array.from({ length: 4100 }, (_, i) =>
          row(i + 4, { icon: 'ios', platform: 'iOS / iPad', version: '版本未知' }),
        ),
      ],
    },
  ]);
  const result = await db.call('summary', t, false);
  expect(result.rows[1]?.children).toHaveLength(2);
  const local = { ...t, scope: 'current' as const, groupCode: '10003' };
  const hidden = await db.call('summary', t, false, ['2']);
  expect(hidden.rows).toEqual((await db.call('summary', local, false)).rows);
  expect(hidden.rows[1]?.children).toMatchObject([{ value: '小米手机', count: 2 }]);
  const filter = hidden.rows[1]!.children![0]!;
  expect(
    (await db.call('messages', { target: t, filter, hidden: ['2'] }, 'group', '10003', 0)).map(
      (r) => r.id,
    ),
  ).toEqual(['3', '1']);
  expect(await db.call('summary', t, false)).toEqual(result);
});

it('相同版本不串手机、平板和平台，长间隔回退不拆分，三台交替能分别定位', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: [
        ...['A', 'B', 'C', 'A', 'B', 'C'].map((v, i) => phone(i + 1, v)),
        phone(7, 'A', { platform: 'Android 小米平板', form: 'pad' }),
        phone(8, 'A', { platform: 'iPhone QQ', icon: 'ios', channel: undefined }),
        phone(9, 'B', { platform: 'iPhone QQ', icon: 'ios', channel: undefined }),
        phone(10, 'A', { platform: 'iPhone QQ', icon: 'ios', channel: undefined, time: 90000 }),
      ],
    },
  ]);
  const result = await db.call('summary', t, false);
  expect(result.rows[0]?.children).toMatchObject([{ value: 'iPhone', count: 3 }]);
  const children = result.rows[1]!.children!;
  expect(children.map((d) => d.value)).toEqual([
    '小米平板',
    '小米手机 3',
    '小米手机 2',
    '小米手机 1',
  ]);
  const filter = children[3]!.children![0]!;
  expect(
    (await db.call('messages', { target: t, filter }, 'group', '10003', 0)).map((r) => r.id),
  ).toEqual(['4', '1']);
});

it('不同渠道交错和仅知平台的记录不会触发回跳，也不会借用唯一手机的渠道', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: [
        phone(1, 'A'),
        phone(2, 'B', { platform: 'Android 华为手机', channel: '华为' }),
        phone(3, 'C', { platform: 'Android QQ', channel: undefined, form: undefined }),
        phone(4, 'A'),
        phone(5, 'A', { platform: 'Android 华为手机', channel: '华为' }),
      ],
    },
  ]);
  const data = await db.call('summary', t, false);
  expect(data.rows[0]?.children).toMatchObject([
    { value: '华为手机', count: 2 },
    { value: '小米手机', count: 2 },
    { value: '未识别设备', count: 1, children: [{ value: 'C' }] },
  ]);
  const filter = data.rows[0]!.children![1]!.children![0]!;
  expect(
    (await db.call('messages', { target: t, filter }, 'group', '10003', 0)).map((p) => p.id),
  ).toEqual(['4', '1']);
});

it('三台并存后，新版本只与一台交替时无法确定另外两台中谁升级', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: ['A', 'B', 'C', 'A', 'B', 'C', 'D', 'C'].map((v, i) => phone(i + 1, v)),
    },
  ]);
  const data = await db.call('summary', t, false);
  expect(data.rows[0]?.children).toMatchObject([
    { value: '小米手机 3', count: 3 },
    { value: '小米手机 2', count: 2 },
    { value: '小米手机 1', count: 2 },
    { value: '未识别设备', count: 1, children: [{ value: 'D' }] },
  ]);
});

it('桌面官方渠道与仅知平台的记录合并，未知版本仍可单独预览', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: [
        row(1, { platform: 'macOS QQ', icon: 'macos', version: '版本未知' }),
        row(2, { platform: 'macOS QQ（官方）', icon: 'macos', channel: '官方', version: '7.0.6' }),
      ],
    },
  ]);
  const data = await db.call('summary', t, false);
  expect(data.rows).toMatchObject([
    {
      value: 'macOS',
      count: 2,
      children: [
        {
          value: '电脑',
          count: 2,
          detail: '',
          children: [{ value: '7.0.6' }, { value: '版本未知' }],
        },
      ],
    },
  ]);

  const device = data.rows[0]!.children![0]!;
  for (const filter of [device, ...device.children!]) {
    const messages = await db.call('messages', { target: t, filter }, 'group', '10003', 0);
    expect(messages).toHaveLength(filter.count);
    expect(messages[0]).toEqual(filter.last);
    expect(messages.at(-1)).toEqual(filter.first);
  }
});

it('iOS 仅有 iPhone 时合并，加入 iPad 后重新分组，保留原推测状态', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: [
        row(1, { platform: 'iOS QQ', icon: 'ios', version: '版本未知', inferred: true }),
        row(2, { platform: 'iPhone QQ', icon: 'ios', form: 'phone', version: 'A' }),
        row(3, { platform: 'iPad QQ', icon: 'ios', form: 'pad', version: 'A' }),
      ],
    },
  ]);
  expect((await db.call('summary', t, false, ['3'])).rows[0]?.children).toMatchObject([
    { value: 'iPhone', count: 2, inferred: 1 },
  ]);
  expect((await db.call('summary', t, false)).rows[0]?.children).toMatchObject([
    { value: 'iPad', count: 1 },
    { value: 'iPhone', count: 1 },
    { value: '未识别设备', count: 1 },
  ]);
  expect((await db.call('summary', t, true, ['3'])).rows[0]?.children).toMatchObject([
    { value: 'iPhone', count: 1, inferred: 0 },
  ]);
});

it('手机缺渠道时只匹配同产品同形态，多个渠道不猜归属', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: [
        phone(1, 'A', { platform: 'Android 手机', channel: undefined }),
        phone(2, 'A'),
        phone(3, 'B', { platform: 'Android 小米平板', form: 'pad' }),
        phone(4, 'C', { platform: 'Android 手机 TIM', channel: undefined }),
        phone(5, 'D', { platform: 'Android 华为手机', channel: '华为' }),
      ],
    },
  ]);
  expect((await db.call('summary', t, false, ['5'])).rows[0]?.children).toMatchObject([
    { value: '手机 TIM', count: 1 },
    { value: '小米平板', count: 1 },
    { value: '小米手机', count: 2, children: [{ value: 'A', count: 2 }] },
  ]);
  expect((await db.call('summary', t, false)).rows[0]?.children?.at(-1)).toMatchObject({
    value: '未识别设备',
    count: 1,
  });
});

it('修改或清除构建号手动标注后，已扫描的名片与客户端历史原地刷新', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-override-'));
  fixture.account.msgDbPath = fixture.root;
  const groupRow = {
    kind: 'group' as const,
    conv: '10003',
    msgId: '10',
    seq: '10',
    time: 2000,
    clientSeq: 0,
    card: '甲',
    nickname: '小明',
    isSelf: false,
  };
  const deviceSource = { fromAppId: 1001, fromInstId: 537499999 };
  const services = {
    accountConfig: { getRecord: () => ({ configId: 'cfg-override' }) },
    msgs: {
      personHistoryPage: vi.fn(async () => ({
        rows: [groupRow],
        nextCursor: undefined,
        highWater: '10',
        scanned: 1,
      })),
      personHistoryRecent: vi.fn(async () => []),
      hiddenNativeMessageIds: () => [],
    },
    deviceSources: {
      lookupBatch: vi.fn(() => new Map([['10', deviceSource]])),
      recentGroupSources: () => [],
    },
    groupInfo: { listAllGroups: async () => [] },
  } as unknown as AccountServices;
  fixture.services = services;

  const t: HistoryTarget = { uid: 'u_peer', name: '好友', tab: 'devices', scope: 'group' };
  await scanHistoryBatch(services, t, true);
  const before = await historySummary(services, t, false, false);
  expect(before.rows[0]?.value).toBe('未识别客户端');

  fixture.overrides = {
    '537499999': {
      subAppId: '537499999',
      platform: 'ios',
      form: 'pad',
      label: '9.5.0 自定义',
      updatedAt: 1,
    },
  };
  expect(await refreshHistoryDeviceOverride(services, '537499999')).toBe(1);
  const afterSet = await historySummary(services, t, false, false);
  expect(afterSet.rows[0]).toMatchObject({
    value: 'iOS',
    count: 1,
    children: [{ value: 'iPad', children: [{ value: '9.5.0 自定义', count: 1 }] }],
  });

  fixture.overrides = {};
  expect(await refreshHistoryDeviceOverride(services, '537499999')).toBe(1);
  const afterClear = await historySummary(services, t, false, false);
  expect(afterClear.rows[0]?.value).toBe('未识别客户端');
});

it('不同 uid 共享相同群消息 ID 时，原地更新只命中目标 uid 且不互相覆盖', async () => {
  const peerA: HistoryTarget = { uid: 'u_a', name: '甲', tab: 'devices', scope: 'group' };
  const peerB: HistoryTarget = { uid: 'u_b', name: '乙', tab: 'devices', scope: 'group' };
  await db.call('write', peerA, [
    {
      kind: 'group',
      rows: [row(99, { platform: '未知客户端', icon: 'unknown', subAppId: '537499998' })],
    },
  ]);
  await db.call('write', peerB, [
    {
      kind: 'group',
      rows: [row(99, { platform: 'Windows QQ', icon: 'windows', version: '9.9.1' })],
    },
  ]);
  const hits = await db.call('messagesBySubAppId', '537499998');
  expect(hits).toHaveLength(1);
  expect(hits[0]?.uid).toBe('u_a');
  await db.call('updateDeviceFields', [
    {
      uid: 'u_a',
      kind: 'group',
      conv: '10003',
      id: '99',
      platform: 'iPhone QQ',
      version: '9.5.0',
      icon: 'ios',
      form: 'phone',
      inferred: false,
      verifiedVersion: false,
    },
  ]);
  expect((await db.call('summary', peerA, false)).rows[0]?.value).toBe('iOS');
  expect((await db.call('summary', peerB, false)).rows[0]?.value).toBe('Windows');
});

it('桌面端跨官方标签的版本交替仍拆分，未知版本不分给任一台', async () => {
  const t = { ...target, tab: 'devices' as const };
  await db.call('write', t, [
    {
      kind: 'group',
      rows: ['A', 'B', 'A', '版本未知'].map((version, i) =>
        row(i + 1, {
          platform: i === 1 ? 'Windows QQ（官方）' : 'Windows QQ',
          channel: i === 1 ? '官方' : undefined,
          icon: 'windows',
          version,
          verifiedVersion: i < 3,
        }),
      ),
    },
  ]);
  expect((await db.call('summary', t, false)).rows[0]?.children).toMatchObject([
    { value: '电脑 1', count: 2 },
    { value: '电脑 2', count: 1 },
    { value: '未识别设备', count: 1 },
  ]);
});

it('按时间与消息 id 原子计算预览定位窗口，支持同一筛选内直达任意历史消息', async () => {
  const t: HistoryTarget = { uid: 'u_offset', name: '定位测试', tab: 'names', scope: 'group' };
  const rows = Array.from({ length: 30 }, (_, i) =>
    row(i + 1, { time: 100 + i * 10, nickname: i === 25 ? '乙' : '甲' }),
  );
  await db.call('write', t, [{ kind: 'group', rows }]);
  const filter = { field: 'nickname' as const, value: '甲' };
  const nearLatest = await db.call('messageWindow', { target: t, filter }, 'group', '10003', 0, {
    time: 390,
    id: '30',
  });
  expect(nearLatest.offset).toBe(0);
  expect(nearLatest.rows[0]?.id).toBe('30');
  const nearOld = await db.call('messageWindow', { target: t, filter }, 'group', '10003', 0, {
    time: 100,
    id: '1',
  });
  expect(nearOld.offset).toBe(8);
  expect(nearOld.rows.at(-1)?.id).toBe('1');
  const invalid = await db.call('messageWindow', { target: t, filter }, 'group', '10003', 0, {
    time: 100,
    id: 'bad',
  });
  expect(invalid.offset).toBe(0);
});

it('私聊借号通话记录在人物设备历史中不串用同 seq 的本机 WeQ 设备来源', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-shared-seq-'));
  fixture.account.msgDbPath = fixture.root;
  const peerTarget: HistoryTarget = {
    uid: 'u_peer',
    name: '好友',
    tab: 'devices',
    scope: 'c2c',
  };
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: {
      personHistoryRecent: vi.fn().mockResolvedValueOnce([
        {
          kind: 'c2c',
          conv: 'u_peer',
          msgId: '7725075454640194411',
          seq: '1496',
          msgRandom: '333054844',
          msgType: 19,
          time: 1798634290,
          nickname: '好友',
          clientSeq: 0,
          isSelf: false,
          sendType: 0,
        },
        {
          kind: 'c2c',
          conv: 'u_peer',
          msgId: '7725075895571684799',
          seq: '1504',
          msgRandom: '1166567825',
          msgType: 2,
          time: 1798634393,
          nickname: '好友',
          clientSeq: 18289,
          isSelf: false,
          sendType: 0,
        },
      ]),
      hiddenNativeMessageIds: () => [],
    },
    deviceSources: {
      lookupBatch: () => new Map(),
      lookupBatchEntries: () =>
        new Map([
          [
            '1496',
            {
              source: {
                fromAppId: 1001,
                liveCluster: 'desktop',
                clientSeq: 32354,
                sentFromWeq: true,
                hostPlatform: 'macos',
              },
              msgRandom: '337555608',
              isSelf: true,
            },
          ],
          [
            '1504',
            {
              source: {
                fromAppId: 1001,
                liveCluster: 'android-main',
                clientSeq: 18289,
              },
              msgRandom: '1166567825',
            },
          ],
        ]),
      recentGroupSources: () => [],
    },
  } as unknown as AccountServices;
  const summary = await historySummary(fixture.services, peerTarget, true, false);
  expect(summary.rows.map((r) => r.value)).toEqual(['Android', '未识别客户端']);
  const confirmedOnly = await historySummary(fixture.services, peerTarget, false, true);
  expect(confirmedOnly.rows).toEqual([]);
});
