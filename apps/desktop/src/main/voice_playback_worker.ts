import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

const requireCodec = createRequire(import.meta.url);
const idleMs = 15_000;
// 复用随 Electron 或 Web 服务安装的 codec，归档里的 JS 与 WASM 仍由 Electron 读取。
const codecSource = `
const { parentPort, workerData } = require('node:worker_threads');
const { decode, encode } = require(workerData);
const toTransferable = (view) =>
  view.byteOffset === 0 && view.byteLength === view.buffer.byteLength ? view : view.slice();
parentPort.on('message', async ({ id, op, input, sampleRate }) => {
  try {
    if (op === 'encode') {
      const { data, duration } = await encode(input, sampleRate);
      const out = toTransferable(data);
      parentPort.postMessage({ id, data: out, duration }, [out.buffer]);
    } else {
      const { data } = await decode(input, sampleRate);
      const out = toTransferable(data);
      parentPort.postMessage({ id, data: out }, [out.buffer]);
    }
  } catch (error) {
    parentPort.postMessage({ id, error: String(error.message ?? error) });
  }
});
`;

export interface SilkEncodeResult {
  data: Uint8Array;
  duration: number;
}

type CodecReply = { id: number } & ({ data: Uint8Array; duration?: number } | { error: string });
type CodecTask = {
  resolve(reply: { data: Uint8Array; duration?: number }): void;
  reject(error: Error): void;
};

function createCodecWorker() {
  let worker: Worker | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  const pending = new Map<number, CodecTask>();

  function closeWorker(current: Worker, error?: Error): void {
    if (worker !== current) return;
    worker = undefined;
    clearTimeout(idleTimer);
    for (const task of pending.values()) task.reject(error ?? new Error('语音编解码线程已关闭'));
    pending.clear();
    void current.terminate().catch(() => undefined);
  }

  function startWorker(): Worker {
    const current = new Worker(codecSource, {
      eval: true,
      workerData: requireCodec.resolve('silk-wasm'),
    });
    worker = current;
    current.on('error', (error) => closeWorker(current, error));
    current.on('exit', (code) => closeWorker(current, new Error(`语音编解码线程退出（${code}）`)));
    current.on('message', (message: CodecReply) => {
      if (worker !== current) return;
      const task = pending.get(message.id);
      if (!task) return;
      pending.delete(message.id);
      if (pending.size === 0) {
        current.unref();
        idleTimer = setTimeout(() => closeWorker(current), idleMs);
        idleTimer.unref();
      }
      if ('error' in message) task.reject(new Error(message.error));
      else task.resolve({ data: message.data, duration: message.duration });
    });
    return current;
  }

  function run(
    op: 'decode' | 'encode',
    input: Uint8Array,
    sampleRate: number,
  ): Promise<{ data: Uint8Array; duration?: number }> {
    const current = worker ?? startWorker();
    clearTimeout(idleTimer);
    current.ref();
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        const bytes = new Uint8Array(input);
        current.postMessage({ id, op, input: bytes, sampleRate }, [bytes.buffer]);
      } catch (error) {
        closeWorker(current, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  return {
    decode: async (input: Uint8Array, sampleRate: number): Promise<Uint8Array> =>
      (await run('decode', input, sampleRate)).data,
    encode: async (input: Uint8Array, sampleRate: number): Promise<SilkEncodeResult> => {
      const reply = await run('encode', input, sampleRate);
      return { data: reply.data, duration: reply.duration ?? 0 };
    },
  };
}

/** 点播（及发送编码）与后台转换各有一个编解码线程，批量任务不会积压在交互操作之前。 */
const playbackCodec = createCodecWorker();
const backgroundCodec = createCodecWorker();

export const decodePlayback = playbackCodec.decode;
export const decodeBackgroundVoice = backgroundCodec.decode;
export const encodeVoice = playbackCodec.encode;
