import { unwrapAutoCircuitBreakerNative } from './auto_online_circuit_breaker';

/** 只合并同一原生实例的在途读取，不延长凭据有效期，也不保留完成结果。 */
export function createNativeSingleFlight<T>() {
  const owners = new WeakMap<object, Map<string, Promise<T>>>();
  return {
    run(owner: object, key: string, read: () => Promise<T>): Promise<T> {
      const target = unwrapAutoCircuitBreakerNative(owner);
      let requests = owners.get(target);
      if (!requests) {
        requests = new Map();
        owners.set(target, requests);
      }
      const existing = requests.get(key);
      if (existing) return existing;
      const active = requests;
      const task = (async () => read())().finally(() => {
        if (active.get(key) === task) active.delete(key);
      });
      active.set(key, task);
      return task;
    },
    forget(owner: object, key: string): void {
      owners.get(unwrapAutoCircuitBreakerNative(owner))?.delete(key);
    },
  };
}
