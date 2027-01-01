import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import { ProtoMsg } from '@weq/codec';
import { MsgBody } from '@weq/codec/proto/msg/40800';
import { C2cMsgDb, GroupMsgDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import {
  StarOrbitService,
  beijingMonthUnixRange,
  extractTopKeywords,
} from '../src/account/star_orbit';

const msgBody = new ProtoMsg(MsgBody);

function textBody(content: string): Uint8Array {
  return msgBody.encode({
    elements: [{ elementType: 1, textContent: content }],
  });
}

function unixBj(iso: string): number {
  return Math.floor(Date.parse(`${iso}+08:00`) / 1000);
}

const tempDirs: string[] = [];
const servicesToDispose: StarOrbitService[] = [];

afterEach(() => {
  for (const svc of servicesToDispose.splice(0)) svc.dispose();
  closeAllFixtureDbs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createPlainMsgDbFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'weq-star-orbit-'));
  tempDirs.push(dir);
  const msgDbPath = join(dir, 'nt_msg.db');
  const cacheRoot = join(dir, 'cache');
  const db = fixtureDb(msgDbPath);
  db.exec(`
    CREATE TABLE c2c_msg_table (
      "40001" INTEGER,
      "40002" INTEGER,
      "40003" INTEGER,
      "40005" INTEGER,
      "40010" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40021" TEXT,
      "40027" INTEGER,
      "40030" INTEGER,
      "40033" INTEGER,
      "40040" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40800" BLOB,
      "40801" BLOB
    );
    CREATE TABLE group_msg_table (
      "40001" INTEGER,
      "40002" INTEGER,
      "40003" INTEGER,
      "40011" INTEGER,
      "40012" INTEGER,
      "40013" INTEGER,
      "40020" TEXT,
      "40027" TEXT,
      "40033" INTEGER,
      "40040" INTEGER,
      "40050" INTEGER,
      "40058" INTEGER,
      "40062" BLOB,
      "40800" BLOB,
      "40801" BLOB
    );
    CREATE INDEX weq_annual_sendtime_src_c2c ON c2c_msg_table("40050", "40013");
    CREATE INDEX weq_annual_sendtime_src_group ON group_msg_table("40050", "40013");
  `);

  const insertC2c = db.prepare(`
    INSERT INTO c2c_msg_table
      ("40001","40002","40003","40005","40010","40011","40012","40013","40020","40021","40027","40030","40033","40040","40050","40058","40800")
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertGroup = db.prepare(`
    INSERT INTO group_msg_table
      ("40001","40002","40003","40011","40012","40013","40020","40027","40033","40040","40050","40058","40800")
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  const nt = createSqliteStub();
  const c2cMsgs = new C2cMsgDb(nt, { dbPath: msgDbPath });
  const groupMsgs = new GroupMsgDb(nt, { dbPath: msgDbPath });

  const session = {
    context: { uin: '10000', dbKey: '', algos: {} },
    selfUid: 'u_self',
    msgDbPath,
    c2cMsgs,
    groupMsgs,
    uidMap: {
      sortNoByUid: (uid: string) => (uid === 'u_alice' ? 1n : uid === 'u_bob' ? 2n : undefined),
      uinByUid: (uid: string) =>
        uid === 'u_alice' ? 20001n : uid === 'u_bob' ? 20002n : undefined,
    },
    buddies: {
      listBuddies: async () => [
        { uid: 'u_alice', uin: 20001n, qid: '', categoryId: 0 },
        { uid: 'u_bob', uin: 20002n, qid: '', categoryId: 0 },
      ],
    },
    profileInfo: {
      profilesByUids: async (uids: string[]) =>
        uids.map((uid) => ({
          uid,
          uin:
            uid === 'u_self' ? 10000n : uid === 'u_alice' ? 20001n : uid === 'u_bob' ? 20002n : 0n,
          nick:
            uid === 'u_self'
              ? '星舰船长'
              : uid === 'u_alice'
                ? 'Alice'
                : uid === 'u_bob'
                  ? '阿博'
                  : '',
          remark: uid === 'u_alice' ? '小爱同学' : '',
        })),
    },
    groupDetail: {
      detailsByGroupCodes: async (codes: bigint[]) =>
        codes.map((code) => ({
          groupCode: code,
          groupName: code === 88001n ? '极客天文台' : `群 ${code}`,
          memberCount: 42,
        })),
    },
    groupMembers: {
      getMembersByUids: async (_code: bigint, uids: string[]) =>
        uids.map((uid) => ({
          uid,
          uin: uid === 'u_alice' ? 20001n : 20002n,
          card: uid === 'u_alice' ? '观测员甲' : '观测员乙',
          nick: uid,
        })),
    },
  } as unknown as AccountSession;

  return { dir, msgDbPath, cacheRoot, db, insertC2c, insertGroup, session };
}

describe('社交星轨后端服务与派生 SQLite 缓存', () => {
  it('时间切片严格走列 40050（忽略错误 40058），过滤公众号与群同步占位空壳', async () => {
    const fx = createPlainMsgDbFixture();

    // 1. 好友小爱：40050 在 2025-01，刻意把 40058 写成错误的 2023-05，验证不会被 40058 误导。
    const wrongDay40058 = unixBj('2023-05-10T00:00:00');
    fx.insertC2c.run(
      101,
      1,
      1,
      1,
      1,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      1,
      20001,
      10000,
      1,
      unixBj('2025-01-05T10:00:00'),
      wrongDay40058,
      textBody('周末去天文馆看星空摄影展吗'),
    );
    fx.insertC2c.run(
      102,
      2,
      2,
      2,
      1,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      1,
      20001,
      20001,
      0,
      unixBj('2025-01-06T20:00:00'),
      wrongDay40058,
      textBody('太好了星空摄影展顺便吃火锅'),
    );
    // 跨北京零点边界：2025-01-31 23:55 UTC+8 仍属于 2025-01；2025-02-01 00:05 UTC+8 属于 2025-02
    fx.insertC2c.run(
      103,
      3,
      3,
      3,
      1,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      1,
      20001,
      10000,
      1,
      unixBj('2025-01-31T23:55:00'),
      0,
      textBody('星空摄影展门票买好啦'),
    );
    fx.insertC2c.run(
      104,
      4,
      4,
      4,
      1,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      1,
      20001,
      20001,
      0,
      unixBj('2025-02-01T00:05:00'),
      0,
      textBody('二月第一条消息早安'),
    );

    // 2. 公众号 (40010=103) 与数据线 (40010=8) 必须被排除出私聊星体
    fx.insertC2c.run(
      199,
      9,
      9,
      9,
      103,
      2,
      1,
      0,
      'u_official',
      'u_official',
      9,
      99999,
      99999,
      0,
      unixBj('2025-01-12T12:00:00'),
      0,
      textBody('公众号推送不应上星盘'),
    );
    fx.insertC2c.run(
      200,
      10,
      10,
      10,
      8,
      2,
      1,
      1,
      'u_self',
      'u_dataline',
      10,
      0,
      10000,
      1,
      unixBj('2025-01-12T12:01:00'),
      0,
      textBody('我的手机同步文件'),
    );

    // 3. 群聊 88001：正常消息 3 条 + 群同步占位空壳（40011=1, 40012=1, 40800=NULL）2 条（必须排除！）
    fx.insertGroup.run(
      301,
      1,
      1,
      2,
      1,
      1,
      'u_self',
      '88001',
      10000,
      1,
      unixBj('2025-01-10T18:00:00'),
      wrongDay40058,
      textBody('TypeScript 星轨渲染调优完成'),
    );
    fx.insertGroup.run(
      302,
      2,
      2,
      2,
      1,
      0,
      'u_alice',
      '88001',
      20001,
      0,
      unixBj('2025-01-10T18:05:00'),
      wrongDay40058,
      textBody('TypeScript 画布性能提升太明显了'),
    );
    fx.insertGroup.run(
      303,
      3,
      3,
      2,
      1,
      0,
      'u_bob',
      '88001',
      20002,
      0,
      unixBj('2025-01-11T09:00:00'),
      wrongDay40058,
      textBody('星轨渲染太丝滑了 TypeScript 厉害'),
    );
    // 同步占位空壳：即使 40050 合法，也必须被 NOT_GROUP_SYNC_PLACEHOLDER_SQL 排除
    fx.insertGroup.run(
      304,
      4,
      4,
      1,
      1,
      0,
      '88001',
      '88001',
      0,
      0,
      unixBj('2025-01-11T09:05:00'),
      0,
      null,
    );
    fx.insertGroup.run(
      305,
      5,
      5,
      1,
      1,
      1,
      '88001',
      '88001',
      0,
      0,
      unixBj('2025-02-05T09:05:00'),
      0,
      null,
    );
    // 脏分区 40027='0' 必须被排除
    fx.insertGroup.run(
      306,
      6,
      6,
      2,
      1,
      0,
      'u_bob',
      '0',
      20002,
      0,
      unixBj('2025-01-11T10:00:00'),
      0,
      textBody('脏分区'),
    );

    const beforeStat = statSync(fx.msgDbPath);
    const service = new StarOrbitService(fx.session, {
      cacheRoot: fx.cacheRoot,
      configId: 'cfg-test-1',
    });
    servicesToDispose.push(service);

    // 构造阶段按需懒打开，尚未创建缓存文件
    expect(existsSync(service.getCacheDbPath())).toBe(false);

    const data = await service.getOverview();
    expect(data.cacheStatus).toBe('rebuilt');
    expect(data.self.name).toBe('星舰船长');
    expect(data.months).toEqual(['2025-01', '2025-02']); // 绝不包含错误的 2023-05
    expect(data.nodes.map((n) => n.id).sort()).toEqual(['c2c:u_alice', 'group:88001']);

    const alice = data.nodes.find((n) => n.id === 'c2c:u_alice')!;
    expect(alice.name).toBe('小爱同学');
    expect(alice.uin).toBe('20001');
    expect(alice.months['2025-01']?.total).toBe(3);
    expect(alice.months['2025-01']?.sent).toBe(2);
    expect(alice.months['2025-01']?.received).toBe(1);
    expect(alice.months['2025-01']?.reciprocity).toBeCloseTo(2 / 3, 2);
    expect(alice.months['2025-02']?.total).toBe(1);

    const group = data.nodes.find((n) => n.id === 'group:88001')!;
    expect(group.name).toBe('极客天文台');
    // 2 条同步占位被严格排除：2025-01 为 3 条，2025-02 无有效消息
    expect(group.months['2025-01']?.total).toBe(3);
    expect(group.months['2025-01']?.sent).toBe(1);
    expect(group.months['2025-01']?.received).toBe(2);
    expect(group.months['2025-02']).toBeUndefined();

    // 验证只读红线：nt_msg.db 文件大小与内容未被改动
    const afterStat = statSync(fx.msgDbPath);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(existsSync(service.getCacheDbPath())).toBe(true);
  });

  it('派生 SQLite 缓存支持静态备份直接命中、活库增量刷新与强制重建', async () => {
    const fx = createPlainMsgDbFixture();
    fx.insertC2c.run(
      1,
      1,
      1,
      1,
      1,
      2,
      1,
      1,
      'u_self',
      'u_alice',
      1,
      20001,
      10000,
      1,
      unixBj('2024-11-10T10:00:00'),
      0,
      textBody('十一月记录'),
    );
    fx.insertC2c.run(
      2,
      2,
      2,
      2,
      1,
      2,
      1,
      0,
      'u_alice',
      'u_alice',
      1,
      20001,
      20001,
      0,
      unixBj('2024-12-15T10:00:00'),
      0,
      textBody('十二月第一条'),
    );

    const c2cSpy = vi.spyOn(fx.session.c2cMsgs, 'monthlyPeerTallies');
    const groupSpy = vi.spyOn(fx.session.groupMsgs, 'monthlyGroupTallies');

    const svc1 = new StarOrbitService(fx.session, {
      cacheRoot: fx.cacheRoot,
      configId: 'cfg-cache',
    });
    servicesToDispose.push(svc1);

    const first = await svc1.getOverview();
    expect(first.cacheStatus).toBe('rebuilt');
    expect(c2cSpy).toHaveBeenCalledTimes(1);
    expect(groupSpy).toHaveBeenCalledTimes(1);
    svc1.dispose();

    // 1. 静态备份模式（nt_msg.db 无变化）：跨新实例零回源命中 SQLite 缓存
    const svc2 = new StarOrbitService(fx.session, {
      cacheRoot: fx.cacheRoot,
      configId: 'cfg-cache',
    });
    servicesToDispose.push(svc2);

    const second = await svc2.getOverview();
    expect(second.cacheStatus).toBe('hit');
    expect(c2cSpy).toHaveBeenCalledTimes(1);
    expect(groupSpy).toHaveBeenCalledTimes(1);
    expect(second.totalMessages).toBe(2);

    // 2. 活库模式：收到 2025-01 新消息并改变 -wal 指纹 -> 仅从 2024-12 起始增量扫描
    fx.insertC2c.run(
      3,
      3,
      3,
      3,
      1,
      2,
      1,
      1,
      'u_self',
      'u_bob',
      2,
      20002,
      10000,
      1,
      unixBj('2025-01-03T12:00:00'),
      0,
      textBody('新年快乐'),
    );
    writeFileSync(`${fx.msgDbPath}-wal`, 'wal-live-update-v2');

    const third = await svc2.getOverview();
    expect(third.cacheStatus).toBe('incremental');
    expect(c2cSpy).toHaveBeenCalledTimes(2);
    const incCallArg = c2cSpy.mock.calls[1]?.[0];
    expect(incCallArg?.startTime).toBe(beijingMonthUnixRange('2024-12').startTime);
    expect(third.months).toEqual(['2024-11', '2024-12', '2025-01']);
    expect(third.totalMessages).toBe(3);

    // 3. 强制刷新：全量无 startTime 重建
    const fourth = await svc2.getOverview({ forceRefresh: true });
    expect(fourth.cacheStatus).toBe('rebuilt');
    expect(c2cSpy).toHaveBeenCalledTimes(3);
    expect(c2cSpy.mock.calls[2]?.[0]).toEqual({});
    expect(fourth.totalMessages).toBe(3);
  });

  it('当月高频词提取（0 外部依赖）与代表性消息定位信息准确无噪声', async () => {
    const fx = createPlainMsgDbFixture();

    const samples = [
      '今天下午去咖啡馆调试星轨渲染效果',
      '咖啡馆那家拿铁很好喝，顺便继续调星轨渲染',
      '星轨渲染在浅色主题下也很清晰，TypeScript 写起来很稳',
      '哈哈哈哈什么都可以没有但是 TypeScript 和咖啡馆不能少',
      'https://example.com/test @小爱 [图片] 咖啡馆集合看星轨渲染',
    ];
    samples.forEach((text, i) => {
      fx.insertC2c.run(
        500 + i,
        i + 1,
        10 + i,
        i + 1,
        1,
        2,
        1,
        i % 2 === 0 ? 1 : 0,
        i % 2 === 0 ? 'u_self' : 'u_alice',
        'u_alice',
        1,
        20001,
        i % 2 === 0 ? 10000 : 20001,
        i % 2 === 0 ? 1 : 0,
        unixBj(`2025-03-0${i + 1}T15:00:00`),
        0,
        textBody(text),
      );
    });

    const service = new StarOrbitService(fx.session, { cacheRoot: fx.cacheRoot });
    servicesToDispose.push(service);
    await service.getOverview();

    const detail = await service.getNodeMonthDetail({
      kind: 'c2c',
      targetId: 'u_alice',
      month: '2025-03',
    });

    expect(detail.name).toBe('小爱同学');
    expect(detail.stats.total).toBe(5);
    expect(detail.stats.sent).toBe(3);
    expect(detail.stats.received).toBe(2);

    const words = detail.keywords.map((k) => k.word);
    expect(words).toContain('咖啡馆');
    expect(words).toContain('星轨渲染');
    expect(words).toContain('typescript');
    // 停用词、URL、占位标签必须被过滤
    expect(words).not.toContain('哈哈');
    expect(words).not.toContain('https');
    expect(words).not.toContain('图片');

    expect(detail.samples.length).toBeGreaterThanOrEqual(4);
    expect(detail.samples[0]).toMatchObject({
      msgId: '500',
      msgSeq: '10',
      isMine: true,
    });
  });

  it('独立高频词分词器过滤停用词并合并中文子串碎片', () => {
    const result = extractTopKeywords([
      '我们今天讨论了机器学习的课程作业',
      '机器学习真的很有趣，作业准备用 Python 实现',
      '机器学习项目里 Python 和数据处理都很关键',
      '数据处理和机器学习的实验报告明天交',
    ]);
    const words = result.map((r) => r.word);
    expect(words[0]).toBe('机器学习');
    expect(words).toContain('python');
    expect(words).toContain('数据处理');
    // 被「机器学习」完全覆盖的碎片不应重复挤占词云
    expect(words).not.toContain('机器');
    expect(words).not.toContain('学习');
    expect(words).not.toContain('我们');
  });
});
