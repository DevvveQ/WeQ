import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { GroupMsgDb, type GroupMember } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { GroupInfoService } from '../src/account/group_info';
import {
  GroupInvitationIndexStore,
  resolveGroupInvitationIndexPath,
} from '../src/account/group_invitation_store';
import {
  GroupInvitationScanner,
  type GroupNotifyApprovedJoinRow,
  type GroupNotifyApprovedJoinsPage,
  type GroupNotifyApprovedJoinsPageOptions,
} from '../src/account/group_invitation_scanner';
import { mayContainGroupInvitationGrayTip } from '../src/account/group_invitation_search';

const msgBody = new ProtoMsg(MsgBody);
const inviteXml = (from: string, to: string) =>
  `<gtip><qq uin="${from}"/><nor txt="邀请"/><qq uin="${to}"/><nor txt="加入了群聊。"/></gtip>`;

const dirs: string[] = [];
const stores: GroupInvitationIndexStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  closeAllFixtureDbs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture(options?: { withPaginatedNotifies?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'weq-group-invite-index-'));
  dirs.push(dir);
  const msgDbPath = join(dir, 'nt_msg.db');
  const notifyDbPath = join(dir, 'group_notify.db');
  writeFileSync(notifyDbPath, 'notify-stub');
  const db = fixtureDb(msgDbPath);
  db.exec(`
    CREATE TABLE group_msg_table (
      "40001" INTEGER,"40002" INTEGER,"40003" INTEGER,"40011" INTEGER,"40012" INTEGER,
      "40020" TEXT,"40027" TEXT,"40033" INTEGER,"40050" INTEGER,"40062" BLOB,"40800" BLOB,"40801" BLOB
    );
    CREATE INDEX by_date ON group_msg_table("40027","40050");
  `);
  const insertMsg = db.prepare(
    'INSERT INTO group_msg_table (rowid,"40001","40003","40011","40027","40050","40800") VALUES (?,?,?,?,?,?,?)',
  );
  insertMsg.setReadBigInts(true);

  const members: GroupMember[] = [
    {
      groupCode: 42n,
      uid: 'u_alice',
      uin: 10001n,
      card: '甲',
      nick: '甲',
      joinTime: 1000,
      lastSpeakTime: 0,
      muteUntil: 0,
      adminFlag: 0,
      memberFlag: 0,
      titleDisplay: null,
      customTitle: '',
      memberLevel: 1,
    },
    {
      groupCode: 42n,
      uid: 'u_bob',
      uin: 10002n,
      card: '乙',
      nick: '乙',
      joinTime: 1500,
      lastSpeakTime: 0,
      muteUntil: 0,
      adminFlag: 0,
      memberFlag: 0,
      titleDisplay: null,
      customTitle: '',
      memberLevel: 1,
    },
    {
      groupCode: 42n,
      uid: 'u_carol',
      uin: 10003n,
      card: '丙',
      nick: '丙',
      joinTime: 2500,
      lastSpeakTime: 0,
      muteUntil: 0,
      adminFlag: 0,
      memberFlag: 0,
      titleDisplay: null,
      customTitle: '',
      memberLevel: 1,
    },
    {
      groupCode: 42n,
      uid: 'u_admin',
      uin: 10099n,
      card: '管',
      nick: '管',
      joinTime: 900,
      lastSpeakTime: 0,
      muteUntil: 0,
      adminFlag: 1,
      memberFlag: 0,
      titleDisplay: null,
      customTitle: '',
      memberLevel: 1,
    },
  ];

  const notifyRows: GroupNotifyApprovedJoinRow[] = [];
  const addNotify = (
    rowId: number,
    uid: string,
    opTime: number,
    operatorUid = 'u_admin',
    sourceTable: 'group_notify_list' | 'doubt_group_notify_list' = 'group_notify_list',
  ) => {
    notifyRows.push({
      rowId: String(rowId),
      msgTime: opTime,
      opTime,
      status: 1,
      verifyStatus: 2,
      groupInfo: { groupUin: 42n, groupName: '测试群' },
      operatedUser: { uid, nick: uid },
      operatorUser: { uid: operatorUid, nick: operatorUid },
      remark: '',
      systemRemark: '',
      sourceTable,
    });
  };

  const listApprovedJoinsPage = vi.fn(
    async (
      opts: GroupNotifyApprovedJoinsPageOptions = {},
    ): Promise<GroupNotifyApprovedJoinsPage> => {
      const limit = opts.limit ?? 128;
      const direction = opts.direction ?? 'older';
      const tables = opts.table
        ? [opts.table]
        : (['group_notify_list', 'doubt_group_notify_list'] as const);
      let pool = notifyRows.filter((row) => {
        if (opts.groupCode !== undefined && row.groupInfo?.groupUin !== opts.groupCode)
          return false;
        if (!tables.includes(row.sourceTable)) return false;
        if (opts.startTime !== undefined && row.opTime < opts.startTime) return false;
        if (opts.endTime !== undefined && row.opTime > opts.endTime) return false;
        if (direction === 'older' && opts.cursor) {
          if (row.sourceTable === opts.cursor.table) {
            return BigInt(row.rowId) < BigInt(opts.cursor.rowId);
          }
          return (
            opts.cursor.table === 'group_notify_list' &&
            row.sourceTable === 'doubt_group_notify_list'
          );
        }
        if (direction === 'newer' && opts.afterRowId !== undefined) {
          return BigInt(row.rowId) > BigInt(opts.afterRowId);
        }
        return true;
      });
      pool = pool.sort((a, b) => {
        if (a.sourceTable !== b.sourceTable) {
          return a.sourceTable === 'group_notify_list' ? -1 : 1;
        }
        const diff = BigInt(a.rowId) - BigInt(b.rowId);
        if (diff === 0n) return 0;
        return direction === 'older' ? (diff > 0n ? -1 : 1) : diff < 0n ? -1 : 1;
      });
      const slice = pool.slice(0, limit);
      const hasMore = pool.length > limit;
      const last = slice.at(-1);
      const maxRowIds: Partial<Record<'group_notify_list' | 'doubt_group_notify_list', string>> =
        {};
      for (const row of slice) {
        const prev = maxRowIds[row.sourceTable];
        if (!prev || BigInt(row.rowId) > BigInt(prev)) maxRowIds[row.sourceTable] = row.rowId;
      }
      return {
        rows: slice,
        hasMore,
        nextCursor: hasMore && last ? { table: last.sourceTable, rowId: last.rowId } : null,
        maxRowIds,
        scannedRows: slice.length,
      };
    },
  );

  const addGrayTip = (
    id: number,
    at: number,
    element:
      | { kind: 'xml'; xml: string }
      | { kind: 'groupAdd'; memberUid: string; operatorUid?: string }
      | { kind: 'noise'; text: string },
  ) => {
    const encoded =
      element.kind === 'xml'
        ? msgBody.encode({
            elements: [{ elementType: 8, subType: 12, grayTipXmlContent: element.xml }],
          })
        : element.kind === 'groupAdd'
          ? msgBody.encode({
              elements: [
                {
                  elementType: 8,
                  subType: 4,
                  groupTipType: 1,
                  user1Uid: element.memberUid,
                  ...(element.operatorUid ? { user2Uid: element.operatorUid } : {}),
                },
              ],
            })
          : msgBody.encode({
              elements: [{ elementType: 8, subType: 12, grayTipPlainText: element.text }],
            });
    const rowId = 7_600_000_000_000_000_000n + BigInt(id);
    insertMsg.run(rowId, rowId, id, 5, '42', at, Buffer.from(encoded));
  };

  const binding = createSqliteStub();
  const groupMsgs = new GroupMsgDb(binding, { dbPath: msgDbPath });
  const session = {
    selfUid: 'u_self',
    context: { uin: '10000' },
    msgDbPath,
    groupMsgs,
    groupNotifies: {
      approvedJoinTime: async () => undefined,
      listApprovedJoinsForGroup: async () => [...notifyRows],
      ...(options?.withPaginatedNotifies !== false ? { listApprovedJoinsPage } : {}),
    },
    groupMembers: {
      listInvitationMembers: async () => members,
      getMembersByUids: async (_group: bigint, ids: string[]) =>
        members.filter((m) => ids.includes(m.uid)),
      getMembersByUins: async (_group: bigint, ids: bigint[]) =>
        members.filter((m) => ids.includes(m.uin)),
    },
    profileInfo: {
      profilesByUids: async () => [],
    },
  } as unknown as AccountSession;

  return {
    dir,
    msgDbPath,
    notifyDbPath,
    session,
    members,
    addGrayTip,
    addNotify,
    listApprovedJoinsPage,
  };
}

describe('mayContainGroupInvitationGrayTip 预过滤修复', () => {
  it('不再把任意含单字节 0x04 的无关灰条误判为入群通知，同时保留真实 KMEMBERADD 与关键词/转义灰条', () => {
    const noiseWithByte0x04 = Uint8Array.from([0x08, 0x04, 0x12, 0x04, 0x61, 0x62, 0x63, 0x64]);
    expect(mayContainGroupInvitationGrayTip(noiseWithByte0x04)).toBe(false);

    const kMemberAddBody = msgBody.encode({
      elements: [{ elementType: 8, subType: 4, groupTipType: 1, user1Uid: 'u_bob' }],
    });
    expect(mayContainGroupInvitationGrayTip(kMemberAddBody)).toBe(true);
    expect(
      mayContainGroupInvitationGrayTip(kMemberAddBody, { includeStructuredGroupTip: false }),
    ).toBe(false);

    const otherGroupTipBody = msgBody.encode({
      elements: [{ elementType: 8, subType: 4, groupTipType: 5, user1Uid: 'u_bob' }],
    });
    expect(mayContainGroupInvitationGrayTip(otherGroupTipBody)).toBe(false);

    const xmlJoinBody = msgBody.encode({
      elements: [{ elementType: 8, subType: 12, grayTipXmlContent: inviteXml('u_alice', 'u_bob') }],
    });
    expect(mayContainGroupInvitationGrayTip(xmlJoinBody)).toBe(true);
  });
});

describe('GroupInvitationIndexStore 文件身份绑定、持久化索引与查询', () => {
  it('按 schemaVersion/uin/configId/db 文件身份生成缓存路径，支持落盘重开与单成员/全群查询', () => {
    const f = createFixture();
    const pathA = resolveGroupInvitationIndexPath({
      uin: '10000',
      configId: 'cfg-1',
      msgDbPath: f.msgDbPath,
      groupNotifyDbPath: f.notifyDbPath,
      cacheRoot: f.dir,
    });
    const pathB = resolveGroupInvitationIndexPath({
      uin: '10000',
      configId: 'cfg-2',
      msgDbPath: f.msgDbPath,
      groupNotifyDbPath: f.notifyDbPath,
      cacheRoot: f.dir,
    });
    expect(pathA).toContain(join('group-invitations', ''));
    expect(pathA).not.toBe(pathB);
    expect(
      resolveGroupInvitationIndexPath({ uin: '10000', msgDbPath: f.msgDbPath, cacheRoot: null }),
    ).toBe(':memory:');

    const store = new GroupInvitationIndexStore(pathA);
    stores.push(store);
    store.upsertEvents(
      '42',
      [
        {
          member: { uid: 'u_bob', uin: '10002' },
          inviter: { uid: 'u_alice', uin: '10001' },
          joinedAt: 1500,
          method: 'invite',
          source: 'grayTipXml',
          msgId: '101',
          msgSeq: '11',
        },
        {
          member: { uid: 'u_carol', uin: '10003' },
          approver: { uid: 'u_admin', uin: '10099' },
          joinedAt: 2500,
          method: 'approve',
          source: 'groupNotify',
        },
      ],
      { grayHighTime: 2500, grayHighRowId: '999', grayComplete: true },
    );
    // 幂等重复 upsert 不产生重复行
    store.upsertEvents('42', [
      {
        member: { uid: 'u_bob', uin: '10002' },
        inviter: { uid: 'u_alice', uin: '10001' },
        joinedAt: 1500,
        method: 'invite',
        source: 'grayTipXml',
        msgId: '101',
        msgSeq: '11',
      },
    ]);
    expect(store.countGroupEvents('42')).toBe(2);
    store.close();

    const reopened = new GroupInvitationIndexStore(pathA);
    stores.push(reopened);
    expect(reopened.getCursor('42')).toMatchObject({
      grayHighTime: 2500,
      grayHighRowId: '999',
      grayComplete: true,
    });
    expect(reopened.queryGroupEvents('42')).toHaveLength(2);
    expect(reopened.queryMemberEvents('42', { uid: 'u_alice' })).toHaveLength(1);
    expect(reopened.queryMemberEvents('42', { uid: 'u_bob' })).toHaveLength(1);
    expect(reopened.queryMemberEvents('42', { uid: 'u_carol' })).toHaveLength(1);

    reopened.clearGroup('42');
    expect(reopened.countGroupEvents('42')).toBe(0);
    expect(reopened.getCursor('42').grayComplete).toBe(false);
  });
});

describe('GroupInvitationScanner 首屏轻量快扫、后台分批续扫与高水位增量', () => {
  it('空群扫完后仍能增量读到首条灰条和两张表各自的首条审批，重复打开不重计', async () => {
    const f = createFixture();
    const store = new GroupInvitationIndexStore(':memory:');
    stores.push(store);
    const scanner = new GroupInvitationScanner(f.session, store);
    expect((await scanner.scanAll(42n)).done).toBe(true);

    f.addGrayTip(1, 1500, { kind: 'xml', xml: inviteXml('u_alice', 'u_bob') });
    f.addNotify(-10, 'u_carol', 2500);
    expect((await scanner.scanIncrementalNew(42n)).found).toBe(2);
    f.addNotify(-5, 'u_alice', 1000, 'u_admin', 'doubt_group_notify_list');
    expect((await scanner.scanBatch(42n)).found).toBe(1);
    expect((await scanner.scanIncrementalNew(42n)).scanned).toBe(0);
    expect(store.countGroupEvents('42')).toBe(3);
  });

  it('历史邀请的审批线索在整群和邀请人的成员详情一致', async () => {
    const f = createFixture();
    f.addGrayTip(1, 1200, { kind: 'xml', xml: inviteXml('u_alice', '10002') });
    f.addNotify(10, 'u_bob', 1200);
    // 近邻还有另一次入群，不能将其审批人计入 alice 的这条邀请。
    f.addGrayTip(2, 1190, { kind: 'xml', xml: inviteXml('u_carol', 'u_bob') });
    f.addNotify(11, 'u_bob', 1190, 'u_other');
    const service = new GroupInfoService(f.session);
    const store = new GroupInvitationIndexStore(':memory:');
    stores.push(store);
    service.setInvitationIndexStore(store);
    const overview = await service.getGroupInvitationOverview(42n);
    const { relation } = await service.quickScanMemberInvitationRelation(42n, 'u_alice');
    expect(overview.inviters[0]?.invitees[0]?.approver?.uid).toBe('u_admin');
    expect(relation.invitedMembers).toEqual(overview.inviters[0]!.invitees);
    const full = await service.getMemberInvitationRelation(42n, 'u_alice');
    expect(full.invitedMembers).toEqual(relation.invitedMembers);
  });

  it('支持首屏按 joinTime 窄窗快扫，随后后台分批可中止/续扫并高水位增量发现新记录', async () => {
    const f = createFixture();
    // 构造多批灰条（跨 batchSize=16），bob 在 1500，carol 在 2500
    for (let i = 1; i <= 20; i++) {
      f.addGrayTip(i, 1100 + i, { kind: 'noise', text: `普通系统提示 ${i}` });
    }
    f.addGrayTip(21, 1500, { kind: 'xml', xml: inviteXml('u_alice', 'u_bob') });
    for (let i = 22; i <= 40; i++) {
      f.addGrayTip(i, 1600 + i, { kind: 'noise', text: `普通系统提示 ${i}` });
    }
    f.addGrayTip(41, 2500, { kind: 'groupAdd', memberUid: 'u_carol', operatorUid: 'u_admin' });
    f.addNotify(10, 'u_carol', 2500);

    const store = new GroupInvitationIndexStore(':memory:');
    stores.push(store);
    const scanner = new GroupInvitationScanner(f.session, store);

    // 1. 首屏轻量快扫：只扫 bob 的 joinTime 附近窗口，立即命中 alice -> bob，且不标记全群完成
    const quick = await scanner.quickScanMember(42n, {
      uid: 'u_bob',
      uin: '10002',
      joinTime: 1500,
    });
    expect(quick.done).toBe(false);
    expect(quick.found).toBe(1);
    expect(quick.scanned).toBeLessThan(10);
    expect(store.queryMemberEvents('42', { uid: 'u_bob' })).toHaveLength(1);

    // 2. 后台分批扫描：batchSize=16，第一批未完成，支持中断与恢复续扫
    const batch1 = await scanner.scanBatch(42n, { batchSize: 16 });
    expect(batch1.done).toBe(false);
    expect(batch1.scanned).toBe(16);
    expect(batch1.scannedTime).toBeTypeOf('number');

    // 支持 AbortSignal 中止
    const ac = new AbortController();
    ac.abort(new Error('用户暂停扫描'));
    await expect(scanner.scanBatch(42n, { batchSize: 16, signal: ac.signal })).rejects.toThrow(
      '用户暂停扫描',
    );

    // 继续扫描直至完成
    let progress = batch1;
    let guard = 0;
    while (!progress.done && guard++ < 10) {
      progress = await scanner.scanBatch(42n, { batchSize: 16 });
    }
    expect(progress.done).toBe(true);
    expect(f.listApprovedJoinsPage).toHaveBeenCalled();

    // 接入 GroupInfoService 读取毫秒级缓存总览
    const groupInfo = new GroupInfoService(f.session);
    groupInfo.setInvitationIndexStore(store);
    const cached = await groupInfo.getCachedGroupInvitationOverview(42n);
    expect(cached.complete).toBe(true);
    expect(cached.overview.stats.inviteRecords).toBe(1);
    expect(cached.overview.stats.approvedRecords).toBe(1);

    // 3. 群内新增一条入群灰条 + 新增一条入群通知，只走高水位增量即可捕获
    f.addGrayTip(50, 3000, { kind: 'xml', xml: inviteXml('u_bob', 'u_carol') });
    f.addNotify(20, 'u_bob', 3010);
    const inc = await scanner.scanIncrementalNew(42n);
    expect(inc.found).toBe(2);

    const updated = await groupInfo.getCachedGroupInvitationOverview(42n);
    expect(updated.overview.stats.inviteRecords).toBe(2);
    expect(updated.overview.stats.approvedRecords).toBe(2);

    // 4. 支持清空并重扫
    groupInfo.resetGroupInvitationIndex(42n);
    expect(store.countGroupEvents('42')).toBe(0);
    const rescanned = await groupInfo.quickScanMemberInvitationRelation(42n, 'u_bob');
    expect(rescanned.relation.currentJoinStatus).toBe('invited');
    expect(rescanned.relation.currentJoin?.inviter?.uid).toBe('u_alice');
  });
});
