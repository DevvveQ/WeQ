import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuddyDb } from '@weq/db';
import { closeAllFixtureDbs, createSqliteStub, fixtureDb } from '@weq/testkit';

const roots: string[] = [];
afterEach(() => {
  closeAllFixtureDbs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createDb(name = 'profile.db') {
  const root = mkdtempSync(join(tmpdir(), 'weq-buddy-resilience-'));
  roots.push(root);
  const path = join(root, name);
  const sql = fixtureDb(path);
  const nt = createSqliteStub();
  return { path, sql, nt, db: new BuddyDb(nt, { dbPath: path }) };
}

describe('BuddyDb 容错与降级读取', () => {
  it('缺少 buddy_list 表时安全返回空列表与 null', async () => {
    const { db } = createDb();
    expect(await db.listBuddies()).toEqual([]);
    expect(await db.getBuddy('u_missing')).toBeNull();
  });

  it('缺列变体（缺少 1001/25007/1002）只查真实存在的列并回落默认值', async () => {
    const { sql, db } = createDb();
    sql.exec('CREATE TABLE buddy_list ("1000" TEXT, "1002" INTEGER)');
    sql.prepare('INSERT INTO buddy_list VALUES (?, ?)').run('u_a', 10001);
    sql.prepare('INSERT INTO buddy_list VALUES (?, ?)').run('u_b', 10002);

    expect(await db.listBuddies()).toEqual([
      { uid: 'u_a', qid: '', uin: 10001n, categoryId: 0 },
      { uid: 'u_b', qid: '', uin: 10002n, categoryId: 0 },
    ]);
    expect(await db.getBuddy('u_b')).toEqual({
      uid: 'u_b',
      qid: '',
      uin: 10002n,
      categoryId: 0,
    });
  });

  it('仅含 1000 列时也能读取 uid，缺少 1000 列时安全返回空', async () => {
    const first = createDb('only-uid.db');
    first.sql.exec('CREATE TABLE buddy_list ("1000" TEXT)');
    first.sql.prepare('INSERT INTO buddy_list VALUES (?)').run('u_only');
    expect(await first.db.listBuddies()).toEqual([
      { uid: 'u_only', qid: '', uin: 0n, categoryId: 0 },
    ]);
    expect(await first.db.getBuddy('u_only')).toEqual({
      uid: 'u_only',
      qid: '',
      uin: 0n,
      categoryId: 0,
    });

    const second = createDb('no-uid.db');
    second.sql.exec('CREATE TABLE buddy_list ("1002" INTEGER)');
    second.sql.prepare('INSERT INTO buddy_list VALUES (?)').run(10001);
    expect(await second.db.listBuddies()).toEqual([]);
    expect(await second.db.getBuddy('u_any')).toBeNull();
  });

  it('WITHOUT ROWID 表自动降级按主键分页读取，支持全量与 offset/limit', async () => {
    const { sql, db } = createDb('without-rowid.db');
    sql.exec(
      'CREATE TABLE buddy_list ("1000" TEXT PRIMARY KEY, "1002" INTEGER, "25007" INTEGER) WITHOUT ROWID',
    );
    const insert = sql.prepare('INSERT INTO buddy_list VALUES (?, ?, ?)');
    sql.exec('BEGIN');
    for (let i = 0; i < 310; i++) {
      insert.run(`u_${String(i).padStart(4, '0')}`, 20000 + i, i % 4);
    }
    sql.exec('COMMIT');

    const all = await db.listBuddies();
    expect(all).toHaveLength(310);
    expect(all[0]).toEqual({ uid: 'u_0000', qid: '', uin: 20000n, categoryId: 0 });
    expect(all[309]).toEqual({ uid: 'u_0309', qid: '', uin: 20309n, categoryId: 1 });
    expect(await db.listBuddies(50, 240)).toEqual(all.slice(240, 290));
  });

  it.each(['database_query_execution_timeout', 'database_query_wait_timeout'])(
    '短预算 rowidPages 遇 %s 时无缝续读不丢行',
    async (timeoutCode) => {
      const { sql, nt, path } = createDb(`timeout-${timeoutCode}.db`);
      sql.exec(
        'CREATE TABLE buddy_list ("1000" TEXT, "1001" TEXT, "1002" INTEGER, "25007" INTEGER)',
      );
      const insert = sql.prepare('INSERT INTO buddy_list VALUES (?, ?, ?, ?)');
      sql.exec('BEGIN');
      for (let i = 0; i < 300; i++) insert.run(`u_${i}`, `q_${i}`, 30000 + i, i % 3);
      sql.exec('COMMIT');

      let budgetedCalls = 0;
      const stub = Object.assign(Object.create(nt), {
        executeSqlBudgeted: vi.fn(async (dbPath: string, query: string, params: unknown) => {
          budgetedCalls++;
          // 第一页放行 256 行，第二页开始持续触发短预算超时，验证从 lastRowid 无缝续读。
          if (budgetedCalls >= 2) throw new Error(timeoutCode);
          return nt.executeSql(dbPath, query, params as never);
        }),
      });
      const db = new BuddyDb(stub, { dbPath: path });
      const all = await db.listBuddies();
      expect(all).toHaveLength(300);
      expect(all.map((b) => b.uid)).toEqual(Array.from({ length: 300 }, (_, i) => `u_${i}`));
      expect(await db.listBuddies(40, 250)).toEqual(all.slice(250, 290));
    },
  );
});
