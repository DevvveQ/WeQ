/**
 * 本地 OCR worker —— 在 **forked 子进程**里跑 onnxruntime。
 *
 * 为什么要子进程：onnxruntime 是原生库（一个巨大的 C++ 运行时 + 每张图几秒的 CPU
 * 推理），推理崩了 / 卡了只该死这一张图，不能带崩 Electron 主进程。
 * 主进程按需 `fork` 本文件并在空闲窗口内保活复用（带 `id` 的请求处理完不退出，
 * 缓存少量 ONNX Session 与字典，避免连续 OCR 反复 fork 和重载模型）；父进程断开
 * 或空闲超时关闭时立即退出，不留孤儿进程。
 *
 * 由 electron-vite 单独打成一个入口 `out/main/ocrWorker.mjs`，`onnxruntime-node`
 * 留成 external 从 node_modules 里 require（打包时 asarUnpack，见 electron-builder.yml）。
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import {
  assignParagraphs,
  parseDict,
  runOcrPipeline,
  type DetOptions,
  type OcrSession,
  type TextLine,
} from './pipeline';

const requireFn = createRequire(
  process.env.WEQ_ENHANCEMENT_RUNTIME
    ? join(process.env.WEQ_ENHANCEMENT_RUNTIME, 'package.json')
    : fileURLToPath(import.meta.url),
);

const MAX_CACHED_SESSIONS = 4;
const MAX_CACHED_DICTS = 4;

export interface OcrWorkerParams {
  /** 请求序号；存在时 worker 保持常驻以复用已加载模型，省略时走单次退出兼容模式。 */
  id?: number;
  /** `ocr` = 出文字；`detect` = 只要框（筛图模式，不加载识别模型）。 */
  mode: 'ocr' | 'detect';
  /** 图片尺寸（`data` 是裸 RGB，每像素 3 字节）。 */
  width: number;
  height: number;
  data: Buffer | Uint8Array | { type: 'Buffer'; data: number[] };
  /** 模型文件绝对路径（`det` 必给）。 */
  det: string;
  rec?: string;
  cls?: string;
  /** 识别字典（`ppocrv5_dict.txt`）。 */
  dict?: string;
  detOptions?: Partial<DetOptions>;
  /** 推理线程数（缺省见 {@link defaultThreads}）。 */
  threads?: number;
}

export type OcrWorkerMessage =
  | { id?: number; type: 'final'; lines: OcrWorkerLine[] }
  | { id?: number; type: 'error'; error: string };

/** 一行结果 + 段落号（1 起）。段落分组要按整段阅读顺序算，所以在管线跑完的地方做完。 */
export interface OcrWorkerLine extends TextLine {
  paragNo: number;
}

/**
 * 推理线程数：实测 8 线程是甜点（16 核机器上 8 → 2.4-3.4s，用默认值要 6s+，
 * 再往上加反而变慢：线程争抢）。
 */
function defaultThreads(): number {
  const cores = availableParallelism?.() ?? 4;
  return Math.max(1, Math.min(8, cores));
}

/** onnxruntime 会话的最小形状（只用到输入输出名 + run）。 */
interface OrtSessionLike {
  inputNames: string[];
  outputNames: string[];
  run(
    feeds: Record<string, unknown>,
  ): Promise<Record<string, { data: Float32Array; dims: readonly number[] }>>;
  release?: () => Promise<void>;
}

/** onnxruntime 运行时（只在真正 `require` 之后存在）。 */
interface OrtLike {
  InferenceSession: {
    create(path: string, options: Record<string, unknown>): Promise<OrtSessionLike>;
  };
  Tensor: new (type: string, data: Float32Array, dims: readonly number[]) => unknown;
}

interface CachedSession {
  session: OcrSession;
  release?: () => Promise<void>;
}

let cachedOrt: OrtLike | undefined;
const sessionCache = new Map<string, CachedSession>();
const dictCache = new Map<string, string[]>();

function loadOrt(): OrtLike {
  cachedOrt ??= requireFn('onnxruntime-node') as OrtLike;
  return cachedOrt;
}

async function getOrCreateSession(path: string, threads: number): Promise<OcrSession> {
  const key = `${path}\0${threads}`;
  const hit = sessionCache.get(key);
  if (hit) {
    sessionCache.delete(key);
    sessionCache.set(key, hit);
    return hit.session;
  }
  const ort = loadOrt();
  const session = await ort.InferenceSession.create(path, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    intraOpNumThreads: threads,
  });
  const input = session.inputNames[0];
  const output = session.outputNames[0];
  if (!input || !output) {
    void session.release?.().catch(() => {});
    throw new Error(`模型 ${path} 没有可用的输入 / 输出`);
  }
  const wrapped: OcrSession = {
    async run(data, dims) {
      const out = await session.run({
        [input]: new ort.Tensor('float32', data, dims),
      });
      const tensor = out[output];
      if (!tensor) throw new Error(`模型 ${path} 没吐结果`);
      return { data: tensor.data, dims: tensor.dims };
    },
  };
  if (sessionCache.size >= MAX_CACHED_SESSIONS) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = sessionCache.get(oldestKey);
      sessionCache.delete(oldestKey);
      void oldest?.release?.().catch(() => {});
    }
  }
  sessionCache.set(key, { session: wrapped, release: session.release?.bind(session) });
  return wrapped;
}

function getOrLoadDict(path: string): string[] {
  const hit = dictCache.get(path);
  if (hit) {
    dictCache.delete(path);
    dictCache.set(path, hit);
    return hit;
  }
  const parsed = parseDict(readFileSync(path, 'utf8'));
  if (dictCache.size >= MAX_CACHED_DICTS) {
    const oldestKey = dictCache.keys().next().value;
    if (oldestKey !== undefined) dictCache.delete(oldestKey);
  }
  dictCache.set(path, parsed);
  return parsed;
}

function normalizeBuffer(data: OcrWorkerParams['data']): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (data && typeof data === 'object' && Array.isArray((data as { data?: unknown }).data)) {
    return Buffer.from((data as { data: number[] }).data);
  }
  return Buffer.alloc(0);
}

async function run(params: OcrWorkerParams): Promise<void> {
  const persistent = params.id !== undefined;
  const emit = (msg: OcrWorkerMessage): void => {
    if (typeof process.send !== 'function' || !process.connected) return;
    const payload: OcrWorkerMessage = persistent ? { ...msg, id: params.id } : msg;
    if (persistent) {
      process.send(payload, (error) => {
        if (error) process.exit(1);
      });
      return;
    }
    // 兼容单次调用：等 IPC 真正冲出去再退，别让父进程收不到这条最终消息。
    const code = msg.type === 'final' ? 0 : 1;
    process.send(payload, () => process.exit(code));
    // 兜底：IPC 回调没来（管道断了之类）也别把进程吊着。
    setTimeout(() => process.exit(code), 3000).unref();
  };
  try {
    const threads = params.threads ?? defaultThreads();
    const wantText = params.mode === 'ocr';
    if (wantText && (!params.rec || !params.dict)) {
      throw new Error(
        '识别模型文件不全（缺 rec / dict），请到「设置 → 增强功能 → 增强包」重新准备',
      );
    }

    const image = {
      width: params.width,
      height: params.height,
      data: normalizeBuffer(params.data),
    };
    if (image.data.length < image.width * image.height * 3) {
      throw new Error('图片数据不完整，无法识别');
    }

    const det = await getOrCreateSession(params.det, threads);
    const cls = params.cls ? await getOrCreateSession(params.cls, threads) : undefined;
    const rec = wantText && params.rec ? await getOrCreateSession(params.rec, threads) : undefined;
    const dict = wantText && params.dict ? getOrLoadDict(params.dict) : undefined;

    const lines = await runOcrPipeline(image, {
      det,
      cls,
      rec,
      dict,
      detOptions: params.detOptions,
    });
    const paragraphs = assignParagraphs(lines);
    emit({
      type: 'final',
      lines: lines.map((line, index) => ({ ...line, paragNo: paragraphs[index] ?? 1 })),
    });
  } catch (error) {
    emit({ type: 'error', error: error instanceof Error ? error.message : String(error) });
  }
}

// 串行处理请求，避免单进程内并发推理互相抢线程池；父进程断开就退出，别留孤儿进程。
let queue: Promise<void> = Promise.resolve();
process.on('message', (msg) => {
  const params = msg as OcrWorkerParams;
  queue = queue.then(() => run(params));
});
process.once('disconnect', () => process.exit(0));
