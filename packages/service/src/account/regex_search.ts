import { Worker } from 'node:worker_threads';
import { assertMessageRegexPattern, MESSAGE_REGEX_FLAGS } from '../common/regex_search_pattern';

const source = `
const { parentPort } = require('node:worker_threads');
let cachedPattern = null;
let cachedExpression = null;
parentPort.on('message', ({ pattern, rows }) => {
  if (cachedPattern !== pattern || !cachedExpression) {
    cachedPattern = pattern;
    cachedExpression = new RegExp(pattern, '${MESSAGE_REGEX_FLAGS}');
  }
  parentPort.postMessage(rows.map(text => {
    const found = cachedExpression.exec(text);
    return found ? [found.index, found[0].length] : null;
  }));
});
`;

type Matches = Array<[number, number] | null>;
type Matcher = (rows: string[]) => Promise<Matches>;

const MAX_CONCURRENT_WORKERS = 4;
const IDLE_WORKER_TTL_MS = 15_000;
const BATCH_TIMEOUT_MS = 600;

interface IdleWorker {
  worker: Worker;
  timer: ReturnType<typeof setTimeout>;
  onIdleExit: () => void;
}

const idleWorkers: IdleWorker[] = [];
let running = 0;

function acquireWorker(): Worker {
  const recycled = idleWorkers.pop();
  if (recycled) {
    clearTimeout(recycled.timer);
    recycled.worker.off('exit', recycled.onIdleExit);
    return recycled.worker;
  }
  const worker = new Worker(source, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: 64 },
  });
  worker.unref();
  return worker;
}

function releaseWorker(worker: Worker, healthy: boolean) {
  if (!healthy || idleWorkers.length >= MAX_CONCURRENT_WORKERS) {
    void worker.terminate();
    return;
  }
  const remove = () => {
    const idx = idleWorkers.indexOf(entry);
    if (idx >= 0) idleWorkers.splice(idx, 1);
  };
  const onIdleExit = () => {
    clearTimeout(entry.timer);
    remove();
  };
  const entry: IdleWorker = {
    worker,
    onIdleExit,
    timer: setTimeout(() => {
      worker.off('exit', onIdleExit);
      remove();
      void worker.terminate();
    }, IDLE_WORKER_TTL_MS),
  };
  entry.timer.unref();
  worker.once('exit', onIdleExit);
  idleWorkers.push(entry);
}

/** 正则只在隔离线程执行。正常结束后复用空闲线程，超时、取消或出错时立即终止销毁，表达式不会拼入源码。 */
export async function withMessageRegex<T>(
  pattern: string,
  run: (match: Matcher) => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  assertMessageRegexPattern(pattern);
  if (running >= MAX_CONCURRENT_WORKERS) {
    throw new Error('正在处理其他正则查询，请稍后重试');
  }
  const worker = acquireWorker();
  running++;
  let healthy = true;
  let failure: Error | undefined;
  let pending: ((error: Error) => void) | undefined;
  const fail = (error: Error) => {
    healthy = false;
    failure = error;
    pending?.(error);
  };
  const onError = (error: Error) => fail(error);
  const onExit = () => fail(new Error('正则匹配线程已结束'));
  const onAbort = () => fail(new Error('搜索已取消'));
  worker.on('error', onError);
  worker.once('exit', onExit);
  signal?.addEventListener('abort', onAbort, { once: true });

  const match: Matcher = async (rows) => {
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (!rows.length) return [];
    return new Promise<Matches>((resolve, reject) => {
      const timer = setTimeout(
        () => fail(new Error('正则匹配超时，请简化表达式')),
        BATCH_TIMEOUT_MS,
      );
      function clean() {
        clearTimeout(timer);
        worker.off('message', done);
        pending = undefined;
      }
      function done(result: Matches) {
        clean();
        resolve(result);
      }
      pending = (error) => {
        clean();
        reject(error);
      };
      worker.once('message', done);
      worker.postMessage({ pattern, rows });
    });
  };
  try {
    return await run(match);
  } catch (error) {
    if (signal?.aborted) healthy = false;
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    worker.off('error', onError);
    worker.off('exit', onExit);
    if (pending) healthy = false;
    if (!healthy) {
      await worker.terminate();
    } else {
      releaseWorker(worker, true);
    }
    running--;
  }
}
