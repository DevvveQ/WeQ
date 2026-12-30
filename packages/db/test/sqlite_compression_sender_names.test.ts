import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';
import { getAuxSqliteWorkerClient } from '../src/aux_sqlite/client';
import { GroupMsgDb } from '../src/msg/group';

const requireHere = createRequire(import.meta.url);
const { DatabaseSync } = requireHere('node:sqlite') as typeof import('node:sqlite');

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function sqliteBytes(path: string): number {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += statSync(path + suffix).size;
    } catch {
      /* ignore */
    }
  }
  return total;
}

afterEach(() => {
  closeAllFixtureDbs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('cache/group-sender-names/*.sqlite 无损压缩、迁移与 rebuilding 卡死根因修复', () => {
  it('旧 names 宽表无损迁移至整数+字典化 WITHOUT ROWID，并修复 rebuilding=true / completedAt=0 卡死', async () => {
    const dir = tempDir('weq-sender-names-migrate-');
    const sourcePath = join(dir, 'qq.db');
    const indexPath = join(dir, 'sender-names.sqlite');
    const nt = createSqliteStub();

    // 1) 构造源群消息表（包含超 53 位 msgId）
    const qq = fixtureDb(sourcePath);
    qq.exec(`
      CREATE TABLE group_msg_table (
        "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
        "40020" TEXT, "40027" INTEGER, "40033" INTEGER, "40050" INTEGER,
        "40090" TEXT, "40093" TEXT
      );
      INSERT INTO group_msg_table VALUES
        (9007199254740993, 10, 2, 'u_alice', 777001, 10001, 1766000010, '爱丽丝群名片', '爱丽丝昵称'),
        (9007199254740994, 11, 2, 'u_alice', 777001, 10001, 1766000020, '爱丽丝新名片', '爱丽丝昵称'),
        (9007199254740995, 12, 2, 'u_bob', 777002, 10002, 1766000030, '鲍勃', '老鲍');
    `);

    // 2) 构造旧版 group-sender-names 库（定长 62B first/last 串 + 历史遗留 rebuilding=true/completedAt>0）
    const sourceStat = statSync(sourcePath);
    const sourceId = JSON.stringify([1, sourceStat.dev, sourceStat.ino, sourceStat.birthtimeMs]);
    const legacy = new DatabaseSync(indexPath);
    legacy.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE state (id INTEGER PRIMARY KEY, checkpoint TEXT);
      CREATE TABLE names (
        groupCode TEXT, uid TEXT, uin TEXT, name TEXT, kind TEXT,
        first TEXT, last TEXT, generation INTEGER,
        PRIMARY KEY (uid,groupCode,kind,name)
      );
    `);
    const ins = legacy.prepare('INSERT INTO names VALUES (?,?,?,?,?,?,?,1)');
    legacy.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= 2500; i++) {
      const grp = String(777000 + (i % 15));
      const uid = `u_legacy_${i % 100}`;
      const uin = String(100000 + (i % 100));
      const pad = (n: number) => String(n).padStart(20, '0');
      const first = `${pad(1760000000 + i)}:${pad(100000 + i)}:${pad(i)}`;
      const last = `${pad(1760005000 + i)}:${pad(200000 + i)}:${pad(i + 500)}`;
      ins.run(grp, uid, uin, `历史称呼_${i}`, i % 2 === 0 ? 'display' : 'nickname', first, last);
    }
    // 写入一条模拟旧版本收尾漏设 rebuilding=false 且已完结的 checkpoint
    legacy.prepare('INSERT INTO state VALUES (1, ?)').run(
      JSON.stringify({
        source: sourceId,
        generation: 1,
        floor: null,
        next: null,
        high: '9007199254740995',
        completedAt: Date.now(),
        rebuilding: true,
      }),
    );
    legacy.exec('COMMIT');
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    legacy.close();

    const beforeBytes = sqliteBytes(indexPath);

    // 3) 打开 GroupMsgDb 触发旧 names 迁移与历史 rebuilding 标志修复
    const db = new GroupMsgDb(nt, { dbPath: sourcePath, senderNameIndexPath: indexPath });
    try {
      const hit = await db.senderNames({ keyword: '历史称呼_2500', limit: 10 });
      expect(hit).toHaveLength(1);
      expect(hit[0]).toMatchObject({
        senderUid: 'u_legacy_0',
        name: '历史称呼_2500',
        first: { sendTime: 1760002500, msgId: '102500', msgSeq: '2500' },
        last: { sendTime: 1760007500, msgId: '202500', msgSeq: '3000' },
      });
    } finally {
      db.close();
      await getAuxSqliteWorkerClient().flush();
    }

    const afterCheck = new DatabaseSync(indexPath);
    expect(
      afterCheck.prepare("SELECT 1 FROM sqlite_master WHERE name='names'").get(),
    ).toBeUndefined();
    const repairedCp = JSON.parse(
      String(
        (
          afterCheck.prepare('SELECT checkpoint FROM state WHERE id=1').get() as {
            checkpoint: string;
          }
        ).checkpoint,
      ),
    );
    expect(repairedCp.rebuilding).toBe(false);
    expect(repairedCp.completedAt).toBeGreaterThan(0);
    expect(
      (afterCheck.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
    ).toBe(2);
    afterCheck.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    afterCheck.close();

    const afterBytes = sqliteBytes(indexPath);
    console.info(
      `[bench] group-sender-names(names): ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.55);

    // 4) 验证全新扫描收尾（< BATCH 单页即刻收尾，且中断后立刻可续扫，不卡在 rebuilding=true/completedAt=0）
    const freshIndex = join(dir, 'fresh-names.sqlite');
    const freshDb = new GroupMsgDb(nt, { dbPath: sourcePath, senderNameIndexPath: freshIndex });
    try {
      const abort = new AbortController();
      const p = freshDb.senderNames({ keyword: '爱丽丝', limit: 10, signal: abort.signal });
      abort.abort();
      await p;
      await expect.poll(() => freshDb.senderNamesPending).toBe(false);

      // 不应被 checkAfter 节流阻塞 10 秒：下次 search 立刻启动并完整收尾
      await freshDb.senderNames({ keyword: '爱丽丝', limit: 10 });
      await expect.poll(() => freshDb.senderNamesPending).toBe(false);
      const rows = await freshDb.senderNames({ senderUid: 'u_alice', limit: 10 });
      expect(rows).toMatchObject([
        { name: '爱丽丝新名片', last: { msgId: '9007199254740994', msgSeq: '11' } },
        {
          name: '爱丽丝昵称',
          first: { msgId: '9007199254740993' },
          last: { msgId: '9007199254740994' },
        },
        { name: '爱丽丝群名片', first: { msgId: '9007199254740993', msgSeq: '10' } },
      ]);
    } finally {
      freshDb.close();
      await getAuxSqliteWorkerClient().flush();
    }

    const cpCheck = new DatabaseSync(freshIndex);
    const cp = JSON.parse(
      String(
        (cpCheck.prepare('SELECT checkpoint FROM state WHERE id=1').get() as { checkpoint: string })
          .checkpoint,
      ),
    );
    expect(cp.rebuilding).toBe(false);
    expect(cp.completedAt).toBeGreaterThan(0);
    expect(cp.next).toBeNull();
    cpCheck.close();
  });

  it('旧 sender_history_* 文本锚点表无损迁移至整数+字典化+32B有序点并验证体积压缩', async () => {
    const dir = tempDir('weq-sender-periods-migrate-');
    const sourcePath = join(dir, 'qq.db');
    const indexPath = join(dir, 'periods.sqlite');
    const nt = createSqliteStub();

    const qq = fixtureDb(sourcePath);
    qq.exec(`
      CREATE TABLE group_msg_table (
        "40001" INTEGER PRIMARY KEY, "40003" INTEGER, "40011" INTEGER,
        "40020" TEXT, "40027" INTEGER, "40033" INTEGER, "40050" INTEGER,
        "40090" TEXT, "40093" TEXT
      );
      WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id<1500)
      INSERT INTO group_msg_table SELECT id, id, 2, 'u_speaker', 777001, 10001, 1766000000 + id,
        CASE WHEN id<=1000 THEN '旧群名片' ELSE '新群名片' END, '统一昵称' FROM seq;
    `);
    const st = statSync(sourcePath);
    const identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
    const revision = JSON.stringify([
      st.size,
      st.mtimeMs,
      st.ctimeMs,
      undefined,
      undefined,
      undefined,
    ]);

    // 1) 构造旧版 sender_history_* 表（定长字符串 point / message / target / scope / name）
    const legacy = new DatabaseSync(indexPath);
    legacy.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE sender_history_targets (
        target TEXT PRIMARY KEY, uid TEXT NOT NULL, grp TEXT NOT NULL,
        identity TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL, cursor TEXT,
        generation INTEGER NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL, accessed INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE sender_history_blocks (
        id INTEGER PRIMARY KEY, target TEXT NOT NULL, scope TEXT NOT NULL, fence TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(target,scope,fence)
      );
      CREATE TABLE sender_history_observations (
        target TEXT NOT NULL, message TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL, point TEXT NOT NULL,
        uin TEXT NOT NULL, block INTEGER NOT NULL, generation INTEGER NOT NULL,
        PRIMARY KEY(target,message,scope)
      ) WITHOUT ROWID;
      CREATE INDEX sender_history_observations_block ON sender_history_observations(block,point);
      CREATE INDEX sender_history_observations_generation ON sender_history_observations(target,generation);
      CREATE INDEX sender_history_observations_message ON sender_history_observations(message,target);
      CREATE TABLE sender_history_runs (
        block INTEGER NOT NULL, target TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL,
        first TEXT NOT NULL, last TEXT NOT NULL, uin TEXT NOT NULL,
        PRIMARY KEY(target,scope,first)
      ) WITHOUT ROWID;
      CREATE INDEX sender_history_runs_block ON sender_history_runs(block);
      CREATE TABLE sender_history_names (
        target TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL,
        first TEXT NOT NULL, last TEXT NOT NULL, uin TEXT NOT NULL,
        PRIMARY KEY(target,scope,name)
      ) WITHOUT ROWID;
    `);
    const target = 'u_speaker:';
    const now = Date.now();
    const SIGNED_OFFSET = 1n << 63n;
    const mkPoint = (id: number) =>
      `${String(1766000000 + id).padStart(20, '0')}:${String(BigInt(id) + SIGNED_OFFSET).padStart(20, '0')}:${String(777001).padStart(20, '0')}:${id}`;
    legacy.exec('BEGIN IMMEDIATE');
    legacy
      .prepare('INSERT INTO sender_history_targets VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(target, 'u_speaker', '', identity, revision, 'ready', null, 1, 1, now, now);
    legacy
      .prepare('INSERT INTO sender_history_blocks VALUES (1, ?, ?, ?, 1500)')
      .run(target, '777001', '');
    legacy
      .prepare('INSERT INTO sender_history_blocks VALUES (2, ?, ?, ?, 1500)')
      .run(target, '', '');
    const insObs = legacy.prepare(
      'INSERT INTO sender_history_observations VALUES (?,?,?,?,?,?,?,1)',
    );
    for (let id = 1; id <= 1500; id++) {
      const pt = mkPoint(id);
      insObs.run(
        target,
        `777001:${id}`,
        '777001',
        id <= 1000 ? '旧群名片' : '新群名片',
        pt,
        '10001',
        1,
      );
      insObs.run(target, `777001:${id}`, '', '统一昵称', pt, '10001', 2);
    }
    legacy
      .prepare('INSERT INTO sender_history_runs VALUES (1,?,?,?,?,?,?)')
      .run(target, '777001', '旧群名片', mkPoint(1), mkPoint(1000), '10001');
    legacy
      .prepare('INSERT INTO sender_history_runs VALUES (1,?,?,?,?,?,?)')
      .run(target, '777001', '新群名片', mkPoint(1001), mkPoint(1500), '10001');
    legacy
      .prepare('INSERT INTO sender_history_runs VALUES (2,?,?,?,?,?,?)')
      .run(target, '', '统一昵称', mkPoint(1), mkPoint(1500), '10001');
    legacy
      .prepare('INSERT INTO sender_history_names VALUES (?,?,?,?,?,?)')
      .run(target, '777001', '旧群名片', mkPoint(1), mkPoint(1000), '10001');
    legacy
      .prepare('INSERT INTO sender_history_names VALUES (?,?,?,?,?,?)')
      .run(target, '777001', '新群名片', mkPoint(1001), mkPoint(1500), '10001');
    legacy
      .prepare('INSERT INTO sender_history_names VALUES (?,?,?,?,?,?)')
      .run(target, '', '统一昵称', mkPoint(1), mkPoint(1500), '10001');
    legacy.exec('COMMIT');
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    legacy.close();

    const beforeBytes = sqliteBytes(indexPath);

    // 2) 打开 GroupMsgDb 自动迁移并回读验证
    const db = new GroupMsgDb(nt, { dbPath: sourcePath, senderNameIndexPath: indexPath });
    try {
      const summary = await db.senderNamePeriods({
        senderUid: 'u_speaker',
        summary: true,
        limit: 10,
      });
      expect(summary.indexPending).toBe(false);
      expect(summary.rows).toMatchObject([
        {
          groupCode: null,
          name: '统一昵称',
          kind: 'nickname',
          first: { msgId: '1' },
          last: { msgId: '1500' },
        },
        {
          groupCode: '777001',
          name: '新群名片',
          kind: 'display',
          first: { msgId: '1001' },
          last: { msgId: '1500' },
        },
        {
          groupCode: '777001',
          name: '旧群名片',
          kind: 'display',
          first: { msgId: '1' },
          last: { msgId: '1000' },
        },
      ]);
    } finally {
      db.close();
      await getAuxSqliteWorkerClient().flush();
    }

    const check = new DatabaseSync(indexPath);
    expect(
      check.prepare("SELECT 1 FROM sqlite_master WHERE name='sender_history_observations'").get(),
    ).toBeUndefined();
    expect(
      (
        check.prepare('SELECT COUNT(*) c FROM sender_history_observations_v2').get() as {
          c: number;
        }
      ).c,
    ).toBe(3000);
    expect((check.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(
      2,
    );
    check.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    check.close();

    const afterBytes = sqliteBytes(indexPath);
    console.info(
      `[bench] group-sender-names(periods): ${beforeBytes} -> ${afterBytes} bytes (${((afterBytes / beforeBytes) * 100).toFixed(1)}%)`,
    );
    expect(afterBytes).toBeLessThan(beforeBytes * 0.45);
  });
});
