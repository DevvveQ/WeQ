import { Worker } from 'node:worker_threads';

const source = `
const { parentPort, workerData } = require('node:worker_threads');
const expression = new RegExp(workerData, 'iu');
parentPort.on('message', rows => parentPort.postMessage(rows.map(text => {
  const found = expression.exec(text);
  return found ? [found.index,found[0].length] : null;
})));
`;

type Matches = Array<[number, number] | null>;
type Matcher = (rows: string[]) => Promise<Matches>;
let running = 0;

/** 正则只在隔离线程执行。单页复用一个线程，超时可直接终止，表达式不会拼入源码。 */
export async function withMessageRegex<T>(
  pattern: string,
  run: (match: Matcher) => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!pattern || pattern.length > 256) throw new Error('正则表达式长度应为 1 到 256 个字符');
  try {
    new RegExp(pattern, 'iu');
  } catch {
    throw new Error('正则表达式无效，请检查括号、转义和量词');
  }
  if (running >= 4) throw new Error('正在处理其他正则查询，请稍后重试');
  const worker = new Worker(source, {
    eval: true,
    workerData: pattern,
    resourceLimits: { maxOldGenerationSizeMb: 64 },
  });
  running++;
  let failure: Error | undefined;
  let pending: ((error: Error) => void) | undefined;
  const fail = (error: Error) => {
    failure = error;
    pending?.(error);
  };
  const abort = () => fail(new Error('搜索已取消'));
  worker.on('error', fail);
  worker.once('exit', () => fail(new Error('正则匹配线程已结束')));
  signal?.addEventListener('abort', abort, { once: true });
  const match: Matcher = async (rows) => {
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (!rows.length) return [];
    return new Promise<Matches>((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('正则匹配超时，请简化表达式')), 600);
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
      worker.postMessage(rows);
    });
  };
  try {
    return await run(match);
  } finally {
    signal?.removeEventListener('abort', abort);
    await worker.terminate();
    running--;
  }
}
