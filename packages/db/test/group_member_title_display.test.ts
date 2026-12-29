/**
 * `group_member3.64022` —— 成员头衔展示配置的读取约定。
 *
 * 这一列只在本地库里存在（在线 0xFE7_3 成员列表没有对应字段），所以读取层
 * 必须保证两件事：
 *
 *  - 有列时原样读出数字，用来判断「强制显示哪类头衔」；
 *  - 旧库 / 缺列时读成 `null` 而不是 `0` —— `0` 在渲染层是「什么都不显示」
 *    这类真实取值，混用会让没有该列的库把所有成员的头衔都吃掉。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GROUP_HONOR_NAMES } from '@weq/codec';
import { GroupMemberDb, decodeMemberHonorIds } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const GROUP = 777n;
let dir: string;
let db: GroupMemberDb;

afterEach(() => {
  db.close();
  closeAllFixtureDbs();
  rmSync(dir, { recursive: true, force: true });
});

function open(sql: string): GroupMemberDb {
  dir = mkdtempSync(join(tmpdir(), 'weq-member-title-display-'));
  const dbPath = join(dir, 'group_info.db');
  fixtureDb(dbPath).exec(sql);
  db = new GroupMemberDb(createSqliteStub(), { dbPath });
  return db;
}

describe('GroupMemberDb 读取 64022（头衔展示配置）', () => {
  it('原样返回每个成员的配置值，缺失行读成 null', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 ("60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64022" INTEGER, "64023" TEXT, "64035" INTEGER);
      INSERT INTO group_member3 VALUES
        (777,'u_default',101,'','默认',0,0,0,0,0,10315,'',1),
        (777,'u_owner',102,'','群主',0,0,0,0,0,300,'专属',1),
        (777,'u_admin',103,'','管理',0,0,0,0,0,301,'',1),
        (777,'u_teacher',104,'','老师',0,0,0,0,0,333,'',1),
        (777,'u_none',105,'','空值',0,0,0,0,0,NULL,'',1);
    `);

    const members = await db.listMembersInGroup(GROUP, 10, 0);
    const byUid = new Map(members.map((member) => [member.uid, member.titleDisplay]));

    expect(byUid.get('u_default')).toBe(10315);
    expect(byUid.get('u_owner')).toBe(300);
    expect(byUid.get('u_admin')).toBe(301);
    expect(byUid.get('u_teacher')).toBe(333);
    expect(byUid.has('u_none')).toBe(true);
    expect(byUid.get('u_none')).toBeNull();
  });

  it('旧库没有 64022 列时读成 null，不影响其它字段', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 ("60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64023" TEXT, "64035" INTEGER);
      INSERT INTO group_member3 VALUES
        (777,'u_old',201,'旧名片','旧昵称',0,0,0,1,0,'旧头衔',7);
    `);

    const [member] = await db.listMembersInGroup(GROUP, 10, 0);

    expect(member).toMatchObject({
      uid: 'u_old',
      card: '旧名片',
      nick: '旧昵称',
      adminFlag: 1,
      customTitle: '旧头衔',
      memberLevel: 7,
      titleDisplay: null,
    });
  });

  it('按 uid / uin 批量查成员的路径也带出 64022', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 ("60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64022" INTEGER, "64023" TEXT, "64035" INTEGER);
      INSERT INTO group_member3 VALUES
        (777,'u_a',301,'','A',0,0,0,0,0,335,'',1),
        (777,'u_b',302,'','B',0,0,0,0,0,10315,'',1);
    `);

    const byUid = await db.getMembersByUids(GROUP, ['u_a', 'u_b']);
    expect(byUid.map((member) => member.titleDisplay)).toEqual([335, 10315]);

    const byUin = await db.getMembersByUins(GROUP, [302n]);
    expect(byUin.map((member) => member.titleDisplay)).toEqual([10315]);
  });

  it('解码 64004 群荣誉 PB 并带出全局群等级/积分、到期时间、备注与特别关注/屏蔽', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 (
        "60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64022" INTEGER, "64023" TEXT, "64035" INTEGER,
        "64004" BLOB, "64017" INTEGER, "64018" INTEGER, "64031" INTEGER,
        "64020" INTEGER, "64021" INTEGER, "64024" INTEGER, "64029" TEXT, "64034" INTEGER
      );
      INSERT INTO group_member3 VALUES
        (777,'u_honor',401,'名片','昵称',100,200,0,1,0,10315,'专属',100,X'080308011064',2,2,1,8,3028,4294967295,'好友备注',99),
        (777,'u_bot',402,'','Q群管家',100,0,0,0,0,310,'',NULL,NULL,0,1,1,9,6000,0,'',NULL);
    `);

    const members = await db.listMembersInGroup(GROUP, 10, 0);
    const byUid = new Map(members.map((member) => [member.uid, member]));

    expect(byUid.get('u_honor')).toMatchObject({
      honorIds: [3, 1],
      privilege: 2,
      specialConcerned: 2,
      specialShield: 1,
      globalGroupLevel: 8,
      globalGroupPoint: 3028,
      specialTitleExpireTime: 4294967295,
      autoRemark: '好友备注',
      memberRealLevel: 99,
    });
    expect(byUid.get('u_bot')?.titleDisplay).toBe(310);
    expect(byUid.get('u_bot')?.honorIds).toBeUndefined();
    expect(byUid.get('u_bot')?.autoRemark).toBeUndefined();
    expect(GROUP_HONOR_NAMES[1]).toBe('龙王');
    expect(GROUP_HONOR_NAMES[3]).toBe('群聊炽焰');
    expect(decodeMemberHonorIds(Buffer.from('0802080e100f', 'hex'))).toEqual([2, 14]);
    expect(decodeMemberHonorIds(Buffer.from('1001', 'hex'))).toEqual([]);
    expect(decodeMemberHonorIds(null)).toEqual([]);
  });

  it('完整覆盖 64004 官方群荣誉枚举及 packed/重复/损坏载荷解码边界', () => {
    expect(GROUP_HONOR_NAMES).toEqual({
      1: '龙王',
      2: '群聊之火',
      3: '群聊炽焰',
      6: '快乐源泉',
      7: '学术新星',
      8: '顶尖学霸',
      9: '至尊学神',
      10: '一笔当先',
      13: '壕礼皇冠',
      14: '善财福禄寿',
    });
    // packed tag 1 (0x0a) 包含全部 10 个官方枚举 + 重复 1 + 无效 0 + 跳过 tag 2 (0x10 0x2a)
    const packed = Buffer.from([0x0a, 0x0c, 1, 2, 3, 6, 7, 8, 9, 10, 13, 14, 1, 0, 0x10, 0x2a]);
    expect(decodeMemberHonorIds(packed)).toEqual([1, 2, 3, 6, 7, 8, 9, 10, 13, 14]);
    // 截断 varint 与损坏 wire type 安全降级不抛异常
    expect(decodeMemberHonorIds(Buffer.from([0x08, 0x80]))).toEqual([]);
    expect(decodeMemberHonorIds(Buffer.from([0x0f, 0x01]))).toEqual([]);
    expect(decodeMemberHonorIds(Buffer.alloc(0))).toEqual([]);
    expect(decodeMemberHonorIds('not-bytes')).toEqual([]);
  });

  it('读取 64027 (mssVipType) 并支持跨群 listOfficialBotSignals / listMemberBotSignalsByUids', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 (
        "60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64003" TEXT, "20002" TEXT, "64007" INTEGER, "64008" INTEGER, "64009" INTEGER,
        "64010" INTEGER, "64016" INTEGER, "64022" INTEGER, "64023" TEXT, "64035" INTEGER,
        "64017" INTEGER, "64020" INTEGER, "64027" INTEGER
      );
      INSERT INTO group_member3 VALUES
        (777,'u_qgj',2854196310,'','Q群管家',0,0,0,0,0,310,'',NULL,2,9,1),
        (888,'u_qgj',2854196310,'','Q群管家',0,0,0,0,0,NULL,'',NULL,0,9,1),
        (777,'u_vip',1707889225,'','普通会员',0,0,0,0,0,10315,'',12,0,8,1);
    `);

    const member = await db.getMember(GROUP, 'u_qgj');
    expect(member?.mssVipType).toBe(1);

    const officialBots = await db.listOfficialBotSignals();
    expect(officialBots).toEqual([
      {
        groupCode: '777',
        uid: 'u_qgj',
        uin: '2854196310',
        titleDisplay: 310,
        mssVipType: 1,
        globalGroupLevel: 9,
        memberLevel: null,
        memberLevelNull: true,
        privilege: 2,
      },
    ]);

    const crossGroup = await db.listMemberBotSignalsByUids(['u_qgj', 'u_vip']);
    expect(crossGroup).toHaveLength(3);
    expect(
      crossGroup
        .filter((r) => r.uid === 'u_qgj')
        .map((r) => r.groupCode)
        .sort(),
    ).toEqual(['777', '888']);
    expect(crossGroup.find((r) => r.uid === 'u_vip')?.memberLevelNull).toBe(false);
    expect(crossGroup.find((r) => r.uid === 'u_vip')?.memberLevel).toBe(12);
  });

  it('listGlobalGroupCharmsByPeers 跨群聚合原群魅力与积分，验证在群优先、uid/uin 一致、过滤全零/负值与缺列旧库', async () => {
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 (
        "60001" INTEGER, "1000" TEXT, "1002" INTEGER,
        "64016" INTEGER, "64020" INTEGER, "64021" INTEGER
      );
      INSERT INTO group_member3 VALUES
        (100, 'u_active', 10001, 1, 10, 10020),
        (200, 'u_active', 10001, 0, 8, 3012),
        (100, 'u_split', 10006, 1, 6, 405),
        (200, '', 10006, 0, 9, 6008),
        (100, 'u_left', 10002, 1, 7, 1005),
        (100, 'u_zero', 10003, 0, 0, 0),
        (100, 'u_neg', 10004, 0, 11, -3),
        (100, '', 10005, 0, 9, 6008);
    `);

    const charms = await db.listGlobalGroupCharmsByPeers(
      ['u_active', 'u_split', 'u_left', 'u_zero', 'u_neg'],
      [10001n, 10002n, 10003n, 10004n, 10005n, 10006n, 99999n],
    );
    expect(charms.u_active).toEqual({ level: 8, point: 3012 });
    expect(charms['10001']).toEqual({ level: 8, point: 3012 });
    expect(charms.u_split).toEqual({ level: 9, point: 6008 });
    expect(charms['10006']).toEqual({ level: 9, point: 6008 });
    expect(charms.u_left).toEqual({ level: 7, point: 1005 });
    expect(charms.u_zero).toBeUndefined();
    expect(charms['10003']).toBeUndefined();
    expect(charms.u_neg).toEqual({ level: 11 });
    expect(charms['10005']).toEqual({ level: 9, point: 6008 });
    expect(charms['99999']).toBeUndefined();

    // 缺 64020/64021 列的旧库安全返回空对象
    db.close();
    open(`
      CREATE TABLE group_detail_info_ver1 ("60001" INTEGER, "60002" TEXT);
      CREATE TABLE group_member3 ("60001" INTEGER, "1000" TEXT, "1002" INTEGER, "64016" INTEGER);
      INSERT INTO group_member3 VALUES (100, 'u_old', 10001, 0);
    `);
    expect(await db.listGlobalGroupCharmsByPeers(['u_old'], [10001n])).toEqual({});
  });
});
