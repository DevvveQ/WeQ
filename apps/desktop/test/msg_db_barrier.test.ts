// @vitest-environment node
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  aliasDatabaseBinding,
  DatabaseReaderRefresh,
  QqDb,
  scheduleDatabase,
  withDatabaseSignal,
} from '@weq/db';
import type { DatabaseReadRequest, NtHelperBinding } from '@weq/native';
import { wrapBindingWithMsgDbReadBarrier } from '../src/main/context/msg_db_barrier';

it('仅拦截目标 nt_msg.db 查询，其他数据库零开销透传，并阻止递归自锁', async () => {
  const executeSql = vi.fn(async () => [['ok']]);
  const executeSqlWithKey = vi.fn(async () => [['row']]);
  const raw = { executeSql, executeSqlWithKey } as unknown as NtHelperBinding;
  const { binding, handle } = wrapBindingWithMsgDbReadBarrier(raw, '/tmp/account/nt_msg.db');

  // 底层不存在可选方法时保持 undefined，不误暴露成函数
  expect(binding.executeDatabaseRead).toBeUndefined();
  expect(binding.executeSqlBudgeted).toBeUndefined();

  // 未安装屏障时透传
  await expect(
    binding.executeSqlWithKey('/tmp/account/nt_msg.db', 'k', 'SELECT 1'),
  ).resolves.toEqual([['row']]);

  // 屏障返回 false 时拒绝查询
  handle.setBarrier(() => false);
  await expect(
    binding.executeSqlWithKey('/tmp/account/nt_msg.db', 'k', 'SELECT 1'),
  ).rejects.toThrow('消息库正在更新');
  expect(executeSqlWithKey).toHaveBeenCalledTimes(1);

  // 非 msg.db 路径不受屏障影响
  await expect(
    binding.executeSqlWithKey('/tmp/account/group_info.db', 'k', 'SELECT 1'),
  ).resolves.toEqual([['row']]);
  expect(executeSqlWithKey).toHaveBeenCalledTimes(2);

  // 屏障内部触发的 msg.db 读取（如 refreshed 恢复水位）不递归自锁
  handle.setBarrier(async () => {
    await binding.executeSql('/tmp/account/nt_msg.db', 'SELECT 2');
    return true;
  });
  await expect(
    binding.executeSqlWithKey('/tmp/account/nt_msg.db', 'k', 'SELECT 3'),
  ).resolves.toEqual([['row']]);
  expect(executeSql).toHaveBeenCalledTimes(1);
  expect(executeSqlWithKey).toHaveBeenCalledTimes(3);

  // 等待屏障期间取消信号生效时不执行 SQL
  const gate = Promise.withResolvers<boolean>();
  handle.setBarrier(() => gate.promise);
  const ac = new AbortController();
  const pending = withDatabaseSignal(ac.signal, () =>
    binding.executeSqlWithKey('/tmp/account/nt_msg.db', 'k', 'SELECT 4'),
  );
  ac.abort(new Error('cancelled'));
  gate.resolve(true);
  await expect(pending).rejects.toThrow('cancelled');
  expect(executeSqlWithKey).toHaveBeenCalledTimes(3);
});

it('拦截真实原生 executeDatabaseRead 与 executeSqlBudgeted，并保持 query_schedule 绑定别名一致', async () => {
  const executeSql = vi.fn(async () => [['ok']]);
  const executeSqlWithKey = vi.fn(async () => [['row']]);
  const executeDatabaseRead = vi.fn(async (req: DatabaseReadRequest) => ({
    rows: [[req.dbPath]],
    durationMs: 1,
    timedOut: false,
  }));
  const executeSqlBudgeted = vi.fn(async (dbPath: string) => [[dbPath]]);
  const raw = {
    executeSql,
    executeSqlWithKey,
    executeDatabaseRead,
    executeSqlBudgeted,
  } as unknown as NtHelperBinding;

  const { binding, handle } = wrapBindingWithMsgDbReadBarrier(raw, '/tmp/account/nt_msg.db');
  expect(typeof binding.executeDatabaseRead).toBe('function');
  expect(typeof binding.executeSqlBudgeted).toBe('function');

  // 1. 屏障拒绝时拦截目标 msg.db 的 executeDatabaseRead 与 executeSqlBudgeted
  handle.setBarrier(() => false);
  await expect(
    binding.executeDatabaseRead!({
      dbPath: '/tmp/account/nt_msg.db',
      sql: 'SELECT 1',
      params: [],
    }),
  ).rejects.toThrow('消息库正在更新');
  await expect(
    binding.executeSqlBudgeted!('/tmp/account/nt_msg.db', 'SELECT 1', [], 15, 'k', null),
  ).rejects.toThrow('消息库正在更新');
  expect(executeDatabaseRead).not.toHaveBeenCalled();
  expect(executeSqlBudgeted).not.toHaveBeenCalled();

  // 2. 其他数据库路径零阻拦透传
  await expect(
    binding.executeDatabaseRead!({
      dbPath: '/tmp/account/group_info.db',
      sql: 'SELECT 1',
      params: [],
    }),
  ).resolves.toMatchObject({ rows: [['/tmp/account/group_info.db']] });
  await expect(
    binding.executeSqlBudgeted!('/tmp/account/group_info.db', 'SELECT 1', [], 15, 'k', null),
  ).resolves.toEqual([['/tmp/account/group_info.db']]);
  expect(executeDatabaseRead).toHaveBeenCalledTimes(1);
  expect(executeSqlBudgeted).toHaveBeenCalledTimes(1);

  // 3. 屏障内部触发 executeDatabaseRead 不递归自锁，放行后原调用正常执行
  handle.setBarrier(async () => {
    await binding.executeDatabaseRead!({
      dbPath: '/tmp/account/nt_msg.db',
      sql: 'SELECT max(id)',
      params: [],
    });
    return true;
  });
  await expect(
    binding.executeDatabaseRead!({
      dbPath: '/tmp/account/nt_msg.db',
      sql: 'SELECT * FROM c2c_msg_table',
      params: [],
    }),
  ).resolves.toMatchObject({ rows: [['/tmp/account/nt_msg.db']] });
  await expect(
    binding.executeSqlBudgeted!('/tmp/account/nt_msg.db', 'SELECT 1', [], 15, 'k', null),
  ).resolves.toEqual([['/tmp/account/nt_msg.db']]);
  expect(executeDatabaseRead).toHaveBeenCalledTimes(4);
  expect(executeSqlBudgeted).toHaveBeenCalledTimes(2);

  // 4. aliasDatabaseBinding 使 wrapped 与 raw 在 scheduleDatabase 中共享写互斥队列
  const order: string[] = [];
  const hold = Promise.withResolvers<void>();
  const writeJob = scheduleDatabase(
    '/tmp/account/nt_msg.db',
    async () => {
      order.push('write-start');
      await hold.promise;
      order.push('write-end');
    },
    raw,
    'test-write',
  );
  const readJob = scheduleDatabase(
    '/tmp/account/nt_msg.db',
    async () => {
      order.push('read');
    },
    binding,
    'test-read',
    { read: true },
  );
  await vi.waitFor(() => expect(order).toEqual(['write-start']));
  hold.resolve();
  await Promise.all([writeJob, readJob]);
  expect(order).toEqual(['write-start', 'write-end', 'read']);
});

it('消息查询或文件监听发现索引换新，都能排空同库队列并先恢复水位', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weq-barrier-'));
  const dbPath = join(dir, 'nt_msg.db');
  const events: string[] = [];
  const native = {
    closeDb: () => events.push('close'),
    executeSql: async (_path: string, sql: string) => {
      events.push(sql);
      return [];
    },
  } as unknown as NtHelperBinding;
  try {
    const { binding, handle } = wrapBindingWithMsgDbReadBarrier(native, dbPath);
    const db = new QqDb(aliasDatabaseBinding(new Proxy(binding, {}), binding), { dbPath });
    writeFileSync(dbPath + '-shm', '');
    const reader = new DatabaseReaderRefresh(
      dbPath,
      native,
      () => true,
      async () => {
        await db.query('watermark');
      },
    );
    handle.setBarrier(() => reader.beforeWindowRead(false));
    for (const fromWatcher of [false, true]) {
      writeFileSync(dbPath + '.new', '');
      renameSync(dbPath + '.new', dbPath + '-shm');
      const ready = fromWatcher ? reader.check() : true;
      await Promise.all([ready, db.query('history')]);
      expect(events.splice(0)).toEqual(['close', 'watermark', 'history']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
