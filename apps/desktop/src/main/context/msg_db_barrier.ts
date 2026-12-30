import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { aliasDatabaseBinding, databaseRequestSignal } from '@weq/db';
import type { NtHelperBinding } from '@weq/native';
import { OperationError } from '@weq/service';

const checkedBinding = new AsyncLocalStorage<NtHelperBinding>();

export type MsgDbReadBarrier = () => boolean | Promise<boolean>;

export interface MsgDbReadBarrierHandle {
  setBarrier(barrier?: MsgDbReadBarrier): void;
}

/**
 * 为 `nt_msg.db` 绑定统一的消息库读前刷新屏障。
 *
 * - 拦截指向目标 `msgDbPath` 的 `executeDatabaseRead` / `executeSqlBudgeted` / `executeSql` / `executeSqlWithKey`，
 *   其他数据库零开销透传；可选方法（`executeDatabaseRead` / `executeSqlBudgeted`）仅在底层存在时暴露包装；
 * - 调用 `aliasDatabaseBinding(wrapped, binding)` 与底层 `ntHelper` 共享 `query_schedule` 绑定标识；
 * - 正常监听期间 `barrier()` 同步返回 `true` 时零额外微任务开销；
 * - 先检查再入队，同一绑定在本次查询内直接调用原生方法，其他账号仍独立检查；
 * - 等待期间若请求已取消或读前屏障判定不可读，立即中断并返回可重试的 `OperationError('unavailable')`。
 */
export function wrapBindingWithMsgDbReadBarrier(
  binding: NtHelperBinding,
  msgDbPath: string,
): { binding: NtHelperBinding; handle: MsgDbReadBarrierHandle } {
  const targetPath = resolve(msgDbPath);
  let barrier: MsgDbReadBarrier | undefined;

  const guardCall = <T>(dbPath: string, run: () => Promise<T>): Promise<T> => {
    if (
      !barrier ||
      checkedBinding.getStore() === wrapped ||
      (dbPath !== targetPath && resolve(dbPath) !== targetPath)
    ) {
      return run();
    }
    const active = barrier;
    return checkedBinding.run(wrapped, () => {
      const ready = active();
      if (ready === true) return run();
      return Promise.resolve(ready).then((available) => {
        databaseRequestSignal()?.throwIfAborted();
        if (!available) throw new OperationError('消息库正在更新，请稍后重试。', 'unavailable');
        return run();
      });
    });
  };

  const wrapped: NtHelperBinding = aliasDatabaseBinding(
    new Proxy(binding, {
      get(target, prop) {
        if (prop === 'executeDatabaseRead') {
          if (typeof target.executeDatabaseRead !== 'function') return undefined;
          return (input: Parameters<NonNullable<NtHelperBinding['executeDatabaseRead']>>[0]) =>
            guardCall(input.dbPath, () => target.executeDatabaseRead!(input));
        }
        if (prop === 'executeSqlBudgeted') {
          if (typeof target.executeSqlBudgeted !== 'function') return undefined;
          return (...args: Parameters<NonNullable<NtHelperBinding['executeSqlBudgeted']>>) =>
            guardCall(args[0], () => target.executeSqlBudgeted!(...args));
        }
        if (prop === 'executeSql') {
          return (...args: Parameters<NtHelperBinding['executeSql']>) =>
            guardCall(args[0], () => target.executeSql(...args));
        }
        if (prop === 'executeSqlWithKey') {
          return (...args: Parameters<NtHelperBinding['executeSqlWithKey']>) =>
            guardCall(args[0], () => target.executeSqlWithKey(...args));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    binding,
    guardCall,
  );

  return {
    binding: wrapped,
    handle: {
      setBarrier(next?: MsgDbReadBarrier) {
        barrier = next;
      },
    },
  };
}
