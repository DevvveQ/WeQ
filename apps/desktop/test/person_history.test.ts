// @vitest-environment node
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
  getClientBuildOverrideStore: () => ({ listOverrides: () => ({}) }),
}));
const target: HistoryTarget = { uid: 'u_me', name: '本人', tab: 'names', scope: 'all' };
const db = new PersonHistoryStore(':memory:');
afterEach(async () => {
  db.close();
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
it('重启后接续未完批次，再从整轮高位增量读取，自己的 WeQ 记录与推测分开', async () => {
  fixture.root = await mkdtemp(join(tmpdir(), 'weq-history-'));
  fixture.account.msgDbPath = fixture.root;
  const page = vi
    .fn()
    .mockResolvedValueOnce({ rows: [row(3)], highWater: '9', nextCursor: '5' })
    .mockResolvedValueOnce({ rows: [row(2, { cluster: 'android-main' })], highWater: '4' })
    .mockResolvedValueOnce({ rows: [row(5, { sendType: 1 })], highWater: '10' });
  fixture.services = {
    accountConfig: { getRecord: () => ({ configId: 'fixture' }) },
    msgs: { personHistoryPage: page, getHiddenDeletedMsgIds: () => [] },
    deviceSources: { lookupBatch: () => new Map([['3', { sentFromWeq: true }]]) },
  } as unknown as AccountServices;
  const current = {
    ...target,
    scope: 'current' as const,
    groupCode: '10003',
    tab: 'devices' as const,
  };
  expect(await scanHistoryBatch(fixture.services, current)).toEqual({ done: false, count: 1 });
  emitAccountClosing(fixture.account as unknown as AccountSession);
  expect(await scanHistoryBatch(fixture.services, current)).toEqual({ done: true, count: 2 });
  expect(page.mock.calls[1]?.[0]).toMatchObject({ cursor: '5', self: true, groupCode: '10003' });
  expect(await scanHistoryBatch(fixture.services, current)).toEqual({ done: true, count: 3 });
  expect(page.mock.calls[2]?.[0]).toMatchObject({ after: '9' });
  const summary = await historySummary(fixture.services, current, false, true);
  expect(summary.complete).toBe(true);
  expect(summary.rows.filter((r) => r.field === 'platform').map((r) => r.value)).toEqual([
    '本机 QQ',
    'WeQ',
  ]);
});
