import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { AnnualReportIndexDb, withDatabasePriority } from '@weq/db';
import { createSqliteStub, fixtureDb, closeAllFixtureDbs } from '@weq/testkit';

let root: string;
afterEach(() => {
  closeAllFixtureDbs();
  if (root) rmSync(root, { recursive: true, force: true });
});
it('索引已存在不重建；每个缺失索引在授权空闲后才建，取消不继续触库', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-annual-idle-'));
  const dbPath = join(root, 'msg.db'),
    sql = fixtureDb(dbPath);
  for (const table of ['c2c_msg_table', 'group_msg_table'])
    sql.exec(`CREATE TABLE ${table} ("40050" INTEGER, "40040" INTEGER, "40013" INTEGER)`);
  const nt = createSqliteStub(),
    write = vi.spyOn(nt, 'executeSqlWrite');
  const db = new AnnualReportIndexDb(nt, { dbPath });
  const beforeCreate = vi.fn(async () => false);
  expect(await db.ensure({ beforeCreate })).toEqual([]);
  expect(write).not.toHaveBeenCalled();
  beforeCreate.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await db.ensure({ beforeCreate })).toHaveLength(1);
  expect(write).toHaveBeenCalledOnce();
  beforeCreate.mockResolvedValue(true);
  expect(await db.ensure({ beforeCreate })).toHaveLength(2);
  expect(write).toHaveBeenCalledTimes(2);
  beforeCreate.mockClear();
  expect(await db.ensure({ beforeCreate })).toHaveLength(2);
  expect(beforeCreate).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(2);
});

it('空闲检查通过后才切号，也不会发出排队的旧来源写入', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-annual-cancel-'));
  const dbPath = join(root, 'msg.db'),
    sql = fixtureDb(dbPath);
  for (const table of ['c2c_msg_table', 'group_msg_table'])
    sql.exec(`CREATE TABLE ${table} ("40050" INTEGER, "40040" INTEGER, "40013" INTEGER)`);
  const nt = createSqliteStub(),
    write = vi.spyOn(nt, 'executeSqlWrite');
  const controller = new AbortController();
  const db = new AnnualReportIndexDb(nt, { dbPath });
  await expect(
    withDatabasePriority(
      'background',
      () =>
        db.ensure({
          beforeCreate: async () => {
            controller.abort();
            return true;
          },
        }),
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(write).not.toHaveBeenCalled();
});

it('先建新 (40050,40013) 索引，确认成功后才删除旧 (40050,40040) 索引', async () => {
  root = mkdtempSync(join(tmpdir(), 'weq-annual-migrate-'));
  const dbPath = join(root, 'msg.db'),
    sql = fixtureDb(dbPath);
  sql.exec(`
    CREATE TABLE group_msg_table ("40050" INTEGER, "40040" INTEGER, "40013" INTEGER);
    CREATE TABLE c2c_msg_table ("40050" INTEGER, "40040" INTEGER, "40013" INTEGER);
    CREATE INDEX weq_annual_sendtime_dir_group ON group_msg_table("40050","40040");
    CREATE INDEX weq_annual_sendtime_dir_c2c ON c2c_msg_table("40050","40040");
  `);
  const nt = createSqliteStub();
  const ops: string[] = [];
  const origWrite = nt.executeSqlWrite.bind(nt);
  vi.spyOn(nt, 'executeSqlWrite').mockImplementation(async (path, stmt) => {
    ops.push(stmt);
    return origWrite(path, stmt);
  });
  const db = new AnnualReportIndexDb(nt, { dbPath });
  // 建完 group 新索引后取消：不得提前删除旧索引。
  const partial = await db.ensure({
    beforeCreate: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
  });
  expect(partial.map((i) => i.name)).toEqual(['weq_annual_sendtime_src_group']);
  expect(ops).toHaveLength(1);
  expect(ops[0]).toContain('CREATE INDEX IF NOT EXISTS weq_annual_sendtime_src_group');

  // 恢复后先删 group 旧索引，再建 c2c 新索引、删 c2c 旧索引。
  const full = await db.ensure({ beforeCreate: async () => true });
  expect(full.map((i) => i.name)).toEqual([
    'weq_annual_sendtime_src_c2c',
    'weq_annual_sendtime_src_group',
  ]);
  expect(ops).toEqual([
    expect.stringContaining('CREATE INDEX IF NOT EXISTS weq_annual_sendtime_src_group'),
    'DROP INDEX IF EXISTS weq_annual_sendtime_dir_group',
    expect.stringContaining('CREATE INDEX IF NOT EXISTS weq_annual_sendtime_src_c2c'),
    'DROP INDEX IF EXISTS weq_annual_sendtime_dir_c2c',
  ]);
  expect((await db.status()).map((i) => i.name)).toEqual([
    'weq_annual_sendtime_src_c2c',
    'weq_annual_sendtime_src_group',
  ]);
  const again = vi.fn(async () => true);
  await db.ensure({ beforeCreate: again });
  expect(again).not.toHaveBeenCalled();
});
