// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { withDatabaseSignal } from '@weq/db';
import type { NtHelperBinding } from '@weq/native';
import { wrapBindingWithMsgDbReadBarrier } from '../src/main/context/msg_db_barrier';

it('仅拦截目标 nt_msg.db 查询，其他数据库零开销透传，并阻止递归自锁', async () => {
  const executeSql = vi.fn(async () => [['ok']]);
  const executeSqlWithKey = vi.fn(async () => [['row']]);
  const raw = { executeSql, executeSqlWithKey } as unknown as NtHelperBinding;
  const { binding, handle } = wrapBindingWithMsgDbReadBarrier(raw, '/tmp/account/nt_msg.db');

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
