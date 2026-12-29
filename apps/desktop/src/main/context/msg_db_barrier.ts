import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { databaseRequestSignal } from '@weq/db';
import type { NtHelperBinding } from '@weq/native';
import { OperationError } from '@weq/service';

const inBarrierCheck = new AsyncLocalStorage<boolean>();

export type MsgDbReadBarrier = () => boolean | Promise<boolean>;

export interface MsgDbReadBarrierHandle {
  setBarrier(barrier?: MsgDbReadBarrier): void;
}

/**
 * 为 `nt_msg.db` 绑定统一的消息库读前刷新屏障。
 *
 * - 仅拦截指向目标 `msgDbPath` 的 `executeSql` / `executeSqlWithKey`，其他数据库零开销透传；
 * - 正常监听期间 `barrier()` 同步返回 `true` 时零额外微任务开销；
 * - 通过 `AsyncLocalStorage` 防重入，避免 `DatabaseReaderRefresh.refreshed()` 补齐初始水位时递归自锁；
 * - 等待期间若请求已取消或读前屏障判定不可读，立即中断并返回可重试的 `OperationError('unavailable')`。
 */
export function wrapBindingWithMsgDbReadBarrier(
  binding: NtHelperBinding,
  msgDbPath: string,
): { binding: NtHelperBinding; handle: MsgDbReadBarrierHandle } {
  const targetPath = resolve(msgDbPath);
  let barrier: MsgDbReadBarrier | undefined;

  const guardCall = <T>(dbPath: string, run: () => Promise<T>): Promise<T> => {
    if (!barrier || inBarrierCheck.getStore() || resolve(dbPath) !== targetPath) {
      return run();
    }
    const active = barrier;
    const ready = inBarrierCheck.run(true, () => active());
    if (ready === true) return run();
    return Promise.resolve(ready).then((available) => {
      databaseRequestSignal()?.throwIfAborted();
      if (!available) throw new OperationError('消息库正在更新，请稍后重试。', 'unavailable');
      return run();
    });
  };

  const wrapped: NtHelperBinding = new Proxy(binding, {
    get(target, prop) {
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
  });

  return {
    binding: wrapped,
    handle: {
      setBarrier(next?: MsgDbReadBarrier) {
        barrier = next;
      },
    },
  };
}
