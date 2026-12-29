import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { databaseRequestSignal, GroupMsgDb, GroupMemberDb, GroupNotifyDb } from '@weq/db';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '../../../packages/testkit/src';
import { GroupInfoService } from '../../../packages/service/src/account/group_info';
import { createQQWriteRouter, type QQWriteServices } from '../src/main/ipc/routers/qq_write';
import { messageWindowsFor } from '../src/main/ipc/message_reads';
import { readMemberHistory } from '@renderer/components/contactProfile/memberHistoryRead';
import { GroupMemberInvitationsRow } from '@renderer/components/contactProfile/GroupMemberInvitations';
import { accountRouter } from '../src/main/ipc/routers/account';
import { CalendarNavigationContext } from '@renderer/lib/calendarNavigation';

const scope = vi.hoisted(() => ({ configId: 'fixture', services: undefined as unknown }));
vi.mock('../src/main/context/app_context', () => ({
  accountEventBus: new EventEmitter(),
  getAppContext: () => ({ account: { context: { uin: '10001' } }, services: scope.services }),
}));
vi.mock('@renderer/hooks/useGroupProfile', () => ({
  useGroupReadScope: () => ({
    active: true,
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: scope.configId },
    key: scope.configId,
  }),
}));
vi.mock('@renderer/components/Dialog', () => ({
  Modal: ({ children }: { children: unknown }) => children,
}));
vi.mock('@renderer/components/ProfileAvatar', () => ({
  ProfileAvatar: ({ children }: { children: unknown }) => children,
}));
vi.mock('@renderer/im-template/template/primitives', () => ({ Avatar: () => null }));
const request = vi.hoisted(() => vi.fn());
const cancelRead = vi.hoisted(() => vi.fn());
vi.mock('@renderer/trpc/client', () => ({
  client: {
    account: {
      getGroupMemberInvitations: { query: request },
      cancelMessageRead: { mutate: cancelRead },
    },
  },
  trpc: {},
}));

const target = {
  expectedAccountUin: '10001',
  expectedAccountConfigId: 'fixture',
  groupId: 42,
  uid: 'u_member',
};
const timestamp = 1_790_000_000;
const body = new ProtoMsg(MsgBody);
const dispose: Array<() => void> = [];
afterEach(() => {
  for (const close of dispose.splice(0).reverse()) close();
  closeAllFixtureDbs();
  request.mockReset();
  cancelRead.mockReset();
  vi.unstubAllGlobals();
});

function local(configId = target.expectedAccountConfigId) {
  const dir = mkdtempSync(join(tmpdir(), 'weq-invitation-components-'));
  const path = join(dir, 'fixture.db');
  const db = fixtureDb(path);
  dispose.push(() => {
    closeAllFixtureDbs();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE group_member3 ("60001" INTEGER,"1000" TEXT,"1002" INTEGER,
      "64003" TEXT,"20002" TEXT,"64007" INTEGER,"64008" INTEGER,"64009" INTEGER,
      "64010" INTEGER,"64016" INTEGER,"64023" TEXT,"64035" INTEGER,"64029" TEXT);
    INSERT INTO group_member3 VALUES
      (42,'u_member',10002,'活动组','晴川',${timestamp},0,0,0,0,'',7,'晴川'),
      (42,'u_from',10003,'北山','甲',100,0,0,0,0,'',5,'私密备注甲'),
      (42,'u_to',10004,'','阿沐',200,0,0,0,0,'',4,'私密备注乙'),
      (43,'u_from',10003,'别群不可见','甲',100,0,0,0,0,'',5,'');
    CREATE TABLE group_msg_table (
      "40001" INTEGER,"40002" INTEGER,"40003" INTEGER,"40011" INTEGER,"40012" INTEGER,
      "40020" TEXT,"40027" TEXT,"40033" INTEGER,"40050" INTEGER,"40062" BLOB,"40800" BLOB,"40801" BLOB);
    CREATE INDEX message_time ON group_msg_table ("40027","40050");
  `);
  const insert = db.prepare(
    'INSERT INTO group_msg_table (rowid,"40001","40003","40011","40027","40050","40800") VALUES(?,?,?,5,?,?,?)',
  );
  insert.setReadBigInts(true);
  const add = (id: number, seq: number, group: string, tip: Record<string, unknown>) => {
    const row = 7_600_000_000_000_000_000n + BigInt(id);
    insert.run(
      row,
      row,
      seq,
      group,
      timestamp,
      Buffer.from(body.encode({ elements: [{ elementType: 8, ...tip }] })),
    );
  };
  const xml =
    '<gtip><qq uid="u_from" uin="10003"/><nor txt="邀请"/><qq uin="10002"/><nor txt="加入了群聊。"/></gtip>';
  const json = JSON.stringify({
    items: [
      { type: 'qq', uid: 'u_member' },
      { type: 'nor', txt: '邀请了' },
      { type: 'url', jp: '5', param: ['10004'] },
      { type: 'nor', txt: '加入群聊' },
    ],
  });
  add(1, 0, '42', { subType: 12, grayTipXmlContent: xml });
  add(2, 12, '42', { subType: 17, tipJson: json });
  add(3, 13, '43', { subType: 12, grayTipXmlContent: xml });
  add(4, 14, '42', { subType: 12, grayTipXmlContent: xml });
  db.exec('BEGIN');
  for (let i = 5; i <= 1028; i++)
    add(i, i + 10, '42', {
      subType: 4,
      groupTipType: 1,
      user1Uid: 'u_unrelated',
      user2Uid: 'u_approval',
    });
  db.exec('COMMIT');
  const binding = createSqliteStub();
  const groupMembers = new GroupMemberDb(binding, { dbPath: path });
  const groupMsgs = new GroupMsgDb(binding, { dbPath: path });
  const groupNotifies = new GroupNotifyDb(binding, { dbPath: path });
  const groupInfo = new GroupInfoService({
    groupMembers,
    groupMsgs,
    groupNotifies,
    profileInfo: { profilesByUids: async () => [] },
  } as never);
  const services = { groupInfo, accountConfig: { getRecord: () => ({ configId }) } };
  scope.services = services;
  scope.configId = configId;
  const api = accountRouter.createCaller({});
  const source = {
    expectedAccountUin: target.expectedAccountUin,
    expectedAccountConfigId: configId,
    groupCode: '42',
  };
  const relation = (uid = target.uid, readWindow?: { owner: string; generation: number }) =>
    api.getGroupMemberInvitations({ ...source, uid, readWindow });
  const write = vi.fn(() => {
    throw new Error('本地查证不允许调用在线写接口');
  });
  const caller = createQQWriteRouter(write, (input) => {
    if (
      input.expectedAccountConfigId !== configId ||
      input.expectedAccountUin !== target.expectedAccountUin
    )
      throw new Error('数据源不匹配');
    return services as unknown as QQWriteServices;
  }).createCaller({});
  request.mockImplementation((input) => api.getGroupMemberInvitations(input));
  cancelRead.mockImplementation(async (input) => {
    expect(input.expectedAccountConfigId).toBe(configId);
    expect(input.expectedAccountUin).toBe(target.expectedAccountUin);
    messageWindowsFor(services).cancel(input.readWindow);
    return true;
  });
  dispose.push(() => {
    groupMembers.close();
    groupMsgs.close();
    groupNotifies.close();
  });
  return { caller, write, groupMsgs, db, relation, api, services, source };
}

function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const navigate = vi.fn();
  const onNavigate = vi.fn();
  const render = (nextTarget = target) => {
    scope.configId = nextTarget.expectedAccountConfigId;
    act(() =>
      root.render(
        h(
          QueryClientProvider,
          { client: query },
          h(
            CalendarNavigationContext.Provider,
            { value: navigate },
            h(GroupMemberInvitationsRow, {
              key: JSON.stringify([nextTarget, timestamp]),
              uid: nextTarget.uid,
              groupCode: String(nextTarget.groupId),
              memberName: nextTarget.uid,
              groupName: '周末摄影社',
              onNavigate,
            }),
          ),
        ),
      ),
    );
  };
  render();
  dispose.push(() => {
    act(() => root.unmount());
    query.clear();
    element.remove();
  });
  async function click(text: string) {
    const button = [...element.querySelectorAll('button')].find(
      (btn) => btn.title === text || btn.textContent?.startsWith(text + '（'),
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
  }
  async function until(text: string) {
    for (let i = 0; i < 150 && !element.textContent?.includes(text); i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(element.textContent).toContain(text);
  }
  return {
    element,
    click,
    until,
    navigate,
    onNavigate,
    render,
    hide: () => act(() => root.render(null)),
  };
}

it('名册先存旧档时读回本次入群，存在两个在群身份时资料、进群方式与邀请记录都不猜', async () => {
  const { caller, write, db, relation } = local();
  db.exec(`DELETE FROM group_msg_table WHERE "40003">14;
    INSERT INTO group_member3(rowid,"60001","1000","1002","64003","64007","64016")
    VALUES(0,42,'u_member',10002,'旧群名片',100,1)`);
  const lookup = () => caller.memberJoinMethod({ ...target, joinTime: timestamp });
  await expect(caller.memberDetails(target)).resolves.toMatchObject({
    uin: '10002',
    memberFlag: 0,
    joinTime: timestamp,
    card: '活动组',
  });
  await expect(lookup()).resolves.toBe('invite');
  db.exec(`INSERT INTO group_member3(rowid,"60001","1000","1002","64003","64007","64016")
    VALUES(-1,42,'u_member',19999,'同 UID 异号码',200,0)`);
  await expect(caller.memberDetails(target)).resolves.toBeNull();
  await expect(lookup()).resolves.toBeNull();
  await expect(relation()).resolves.toMatchObject({
    joinHistory: [],
    invitedMembers: [],
    currentJoinStatus: 'unknown',
  });
  // UID 和号码均一致时历史证据仍成立，但两份当前档案不能任选一份群名片与入群时间。
  db.exec(`DELETE FROM group_member3 WHERE rowid=-1;
    INSERT INTO group_member3("60001","1000","1002","64003","64007","64016")
    VALUES(42,'u_member',10002,'同号新档',200,0)`);
  await expect(caller.memberDetails(target)).resolves.toBeNull();
  const duplicate = await relation();
  expect(duplicate.joinHistory.length).toBeGreaterThan(0);
  expect(duplicate.target.card).toBeUndefined();
  expect(duplicate.currentJoinStatus).toBe('unknown');
  expect(write).not.toHaveBeenCalled();
});

it('按纯号码反查同 UID 异号旧档不受相邻记录影响，双向唯一后才接受混合载荷', async () => {
  const { caller, write, db, relation } = local();
  db.exec(`DELETE FROM group_msg_table;
    INSERT INTO group_member3("60001","1000","1002","64003","64007","64016")
    VALUES(42,'u_from',11003,'旧群名片',50,1)`);
  const insert =
    db.prepare(`INSERT INTO group_msg_table("40001","40003","40011","40027","40050","40800")
    VALUES(?,?,5,'42',?,?)`);
  const add = (id: number, at: number, from: string, tipJson?: string) =>
    insert.run(
      id,
      id,
      at,
      Buffer.from(
        body.encode({
          elements: [
            {
              elementType: 8,
              subType: 12,
              grayTipXmlContent: `<gtip><qq ${from}/><nor txt="邀请"/><qq uid="u_member"/><nor txt="加入了群聊。"/></gtip>`,
              tipJson,
            },
          ],
        }),
      ),
    );
  const lookup = () => caller.memberJoinMethod({ ...target, joinTime: timestamp });
  add(1, timestamp, 'uin="10003"');
  await expect(relation()).resolves.toMatchObject({ joinHistory: [] });
  await expect(lookup()).resolves.toBeNull();
  add(2, timestamp - 40, 'uid="u_from"');
  add(
    3,
    timestamp,
    'uid="u_from"',
    JSON.stringify({
      items: [
        { type: 'qq', uin: 10003 },
        { type: 'nor', txt: '邀请' },
        { type: 'qq', uin: 10002 },
        { type: 'nor', txt: '加入了群聊。' },
      ],
    }),
  );
  await expect(relation()).resolves.toMatchObject({ joinHistory: [] });
  await expect(lookup()).resolves.toBeNull();
  db.exec(`DELETE FROM group_member3 WHERE "1002"=11003`);
  const resolved = await relation();
  expect(resolved.joinHistory.map((r) => r.msgSeq).sort()).toEqual(['1', '2', '3']);
  expect(resolved.joinHistory.every((row) => row.inviter?.displayName === '北山')).toBe(true);
  await expect(lookup()).resolves.toBe('invite');
  expect(write).not.toHaveBeenCalled();
});

/** 在 SQLite 一页返回后暂停，检查渲染进程发出的取消能否到达实际读库上下文。 */
function pauseFirstPage(groupMsgs: GroupMsgDb) {
  let begin!: (signal: AbortSignal | undefined) => void;
  let resume!: () => void;
  const started = new Promise<AbortSignal | undefined>((resolve) => {
    begin = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const browse = groupMsgs.browseRows.bind(groupMsgs);
  const read = vi.spyOn(groupMsgs, 'browseRows').mockImplementationOnce(async (...args) => {
    const rows = await browse(...args);
    begin(databaseRequestSignal());
    await paused;
    return rows;
  });
  dispose.push(resume);
  return { started, read, resume };
}

it('本地 SQLite → 服务 → 账号绑定路由 → 资料弹窗，跨过 1024 条灰条，同秒仍按原消息定位', async () => {
  const { write, groupMsgs, relation, api, source } = local();
  const scan = vi.spyOn(groupMsgs, 'browseRows');
  const { element, click, until, navigate, onNavigate } = mount();
  await until('由 北山 邀请');
  expect(element.textContent).toContain('邀请过 1 人');
  expect(request).toHaveBeenCalledOnce();
  expect(scan.mock.calls.length).toBeGreaterThan(8);
  const relationResult = await relation();
  expect(relationResult.joinHistory).toHaveLength(2);
  expect(relationResult.invitedMembers[0]?.member.displayName).toBe('阿沐');
  const overview = await api.getGroupInvitationOverview(source);
  expect(overview.records.filter((row) => row.method === 'invite')).toHaveLength(3);
  await click('查看双向邀请与入群记录');
  expect(element.textContent).not.toMatch(/私密备注|别群不可见|u_approval/);
  const links = element.querySelectorAll<HTMLButtonElement>('button[title="定位到入群消息"]');
  expect(links).toHaveLength(1);
  expect(links[0]?.textContent).toMatch(/\d{2}:\d{2}:\d{2}/);
  act(() => links[0]!.click());
  expect(onNavigate).toHaveBeenCalledOnce();
  const [destination, anchor] = navigate.mock.calls[0]!;
  expect(destination).toMatchObject({ kind: 'group', conv: '42', name: '周末摄影社' });
  expect(anchor).toEqual({ id: '7600000000000000004', seq: '14', time: timestamp });
  const [located] = await groupMsgs.listBySeqsInPartition(destination.conv, [BigInt(anchor.seq)]);
  expect(String(located!.msgId)).toBe(anchor.id);
  expect(write).not.toHaveBeenCalled();
});

it.each([
  ['u_member', false, '北山', 14, 4],
  ['u_from', true, '活动组', 14, 4],
  ['u_member', true, '阿沐', 12, 2],
  ['u_to', false, '活动组', 12, 2],
] as const)('从邀请双方弹窗精确定位 %s → %s → %s', async (uid, outgoing, name, seq, id) => {
  const { db, groupMsgs, write } = local();
  db.exec('DELETE FROM group_msg_table WHERE "40003" NOT IN (12,14)');
  const { element, render, click, until, navigate } = mount();
  if (uid !== target.uid) render({ ...target, uid });
  await until('邀请关系');
  for (let i = 0; i < 100 && !element.querySelector('button[title="查看双向邀请与入群记录"]'); i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  await click('查看双向邀请与入群记录');
  await click(outgoing ? 'TA 邀请过' : '入群来源');
  const links = element.querySelectorAll<HTMLButtonElement>('button[title="定位到入群消息"]');
  const hit = [...links].find((el) => el.closest('article')?.textContent?.includes(name));
  expect(hit).toBeDefined();
  act(() => hit!.click());
  const [destination, anchor] = navigate.mock.calls[0]!;
  expect(anchor).toEqual({
    id: String(7600000000000000000n + BigInt(id)),
    seq: String(seq),
    time: timestamp,
  });
  const [located] = await groupMsgs.listBySeqsInPartition(destination.conv, [BigInt(seq)]);
  expect(String(located?.msgId)).toBe(anchor.id);
  expect(write).not.toHaveBeenCalled();
});

it('两个窗口并发读取，关闭一个只终止该窗口的 SQLite 翻页，另一个仍能查到邀请', async () => {
  const { groupMsgs, write } = local();
  const { read, started, resume } = pauseFirstPage(groupMsgs);
  const a = mount();
  const signal = await started;
  const b = mount();
  const first = request.mock.calls[0]![0].readWindow;
  expect(request.mock.calls[1]![0].readWindow.owner).not.toBe(first.owner);
  a.hide();
  expect(signal?.aborted).toBe(true);
  expect(cancelRead).toHaveBeenCalledWith({
    expectedAccountUin: '10001',
    expectedAccountConfigId: 'fixture',
    readWindow: first,
  });
  resume();
  await expect(request.mock.results[0]!.value).rejects.toThrow();
  await b.until('由 北山 邀请');
  expect(read).toHaveBeenCalledTimes(10);
  expect(a.element.textContent).toBe('');
  expect(write).not.toHaveBeenCalled();
});
it('进群方式查询中途取消后停止翻页，其他成员可并发读取，新一轮查询仍能找到第 1025 条', async () => {
  const { groupMsgs, caller, write, relation } = local();
  const { read, started, resume } = pauseFirstPage(groupMsgs);
  const abort = new AbortController();
  const lookup = () =>
    readMemberHistory(target, undefined, (readWindow) =>
      caller.memberJoinMethod({ ...target, joinTime: timestamp, readWindow }),
    );
  const pending = readMemberHistory(target, abort.signal, (readWindow) =>
    caller.memberJoinMethod({ ...target, joinTime: timestamp, readWindow }),
  );
  const signal = await started;
  expect(signal?.aborted).toBe(false);
  const other = readMemberHistory(target, undefined, (readWindow) => relation('u_to', readWindow));
  abort.abort();
  expect(signal?.aborted).toBe(true);
  resume();
  await expect(pending).rejects.toThrow();
  await expect(other).resolves.toMatchObject({ joinHistory: [{ msgSeq: '12' }] });
  expect(read).toHaveBeenCalledTimes(10);
  expect(cancelRead).toHaveBeenCalledOnce();
  await expect(lookup()).resolves.toBe('invite');
  expect(write).not.toHaveBeenCalled();
});

it('同账号切换来源后丢弃旧结果，负的 64 位编号可定位，缺失或负序号不可跳转', async () => {
  const a = local();
  const { started, resume } = pauseFirstPage(a.groupMsgs);
  const pending = a.relation();
  await started;
  const b = local('other');
  b.db.exec(`DELETE FROM group_msg_table WHERE "40003">14;
    UPDATE group_member3 SET "64003"='南林' WHERE "60001"=42 AND "1000"='u_from';
    UPDATE group_msg_table SET "40001"=-9223372036854775808 WHERE "40003"=14;
    UPDATE group_msg_table SET "40001"=0 WHERE "40003"=12;
    UPDATE group_msg_table SET "40003"=-1 WHERE "40003"=0;`);
  resume();
  await expect(pending).rejects.toThrow(/账号|数据源/);
  await expect(a.api.getGroupInvitationOverview(a.source)).rejects.toThrow(/账号|数据源/);
  const old = await b.relation();
  let finish!: (result: typeof old) => void;
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  cancelRead.mockResolvedValue(true);
  const { render, click, until, element, navigate } = mount();
  render({ ...target, expectedAccountConfigId: 'other' });
  expect(request.mock.calls[0]![1].signal.aborted).toBe(true);
  await until('由 南林 邀请');
  await act(async () => finish({ ...old, currentJoin: null, currentJoinStatus: 'unknown' }));
  expect(element.textContent).toContain('南林');
  await click('查看双向邀请与入群记录');
  const links = element.querySelectorAll<HTMLButtonElement>('button[title="定位到入群消息"]');
  expect(links).toHaveLength(1);
  act(() => links[0]!.click());
  expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ conv: '42' }), {
    id: '-9223372036854775808',
    seq: '14',
    time: timestamp,
  });
  const [located] = await b.groupMsgs.listBySeqsInPartition('42', [14n]);
  expect(located?.msgId).toBe(-9223372036854775808n);
  expect(a.write).not.toHaveBeenCalled();
  expect(b.write).not.toHaveBeenCalled();
});
it('连续查询超过主进程的窗口上限，已完成的窗口可复用，迟到的旧取消不影响新一轮', async () => {
  const { groupMsgs, relation, api, source } = local();
  const windows: Array<{ owner: string; generation: number }> = [];
  const lookup = (uid: string) =>
    readMemberHistory(target, undefined, (readWindow) => {
      windows.push(readWindow);
      return uid === target.uid
        ? relation(uid, readWindow)
        : api.getGroupMemberInvitations({ ...source, groupCode: '43', uid, readWindow });
    });
  for (let index = 0; index < 270; index++) await lookup('u_missing');
  expect(new Set(windows.map((item) => item.owner)).size).toBe(1);
  expect(windows.at(-1)!.generation - windows[0]!.generation).toBe(269);
  const { started, resume } = pauseFirstPage(groupMsgs);
  const pending = lookup(target.uid);
  const signal = await started;
  await cancelRead({ ...target, readWindow: windows[0] });
  expect(signal?.aborted).toBe(false);
  resume();
  await expect(pending).resolves.toMatchObject({ invitedCount: 1 });
});

it('缺少消息时间时资料摘要、双向弹窗与总览都保留部分提示，不把缺少记录说成未邀请', async () => {
  const { db, write, api, source } = local();
  db.exec('DROP INDEX message_time; ALTER TABLE group_msg_table DROP COLUMN "40050"');
  const { element, click, until } = mount();
  await until('只查到部分记录');
  expect(element.textContent).not.toContain('未查到邀请他人');
  const overview = await api.getGroupInvitationOverview(source);
  expect(overview.grayTipsPartial).toBe(true);
  expect(overview.records).toEqual([]);
  await click('查看双向邀请与入群记录');
  await until('已查范围内没有入群记录');
  expect(element.textContent).toContain('未查到的邀请仍可能存在');
  await click('TA 邀请过');
  await until('已查范围内没有邀请记录');
  expect(element.textContent).toContain('未查到的邀请仍可能存在');
  expect(write).not.toHaveBeenCalled();
});
