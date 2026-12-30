/**
 * 本地 OCR 引擎 —— 主进程这一侧。
 *
 * `fork` 出 `ocrWorker.mjs`（electron-vite 的独立入口），把裸 RGB + 模型路径发过去，
 * 拿回逐行结果，再整成与**在线那条线同构**的 `OcrBlock`（`text` / `quad` / `rect` /
 * `parag` / `field2`，见 `@weqbot/protocol` 的 `OcrImage`）—— 于是前端（灯箱覆盖层、
 * `OcrTextPanel`）不用区分结果是从哪来的。
 *
 * 子进程在单次识别完成后保留有限空闲保活（{@link OCR_WORKER_IDLE_MS}），避免连续
 * 识别时每张图反复 fork 和重新加载 ONNX 模型；空闲超时、应用退出、切换账号或升级
 * 增强包运行时通过 {@link shutdownOcrEngine} 统一回收。
 *
 * 与语音那条线同构的分工：模型的**下载 / 存储 / 选择**在 `@weq/service`（零原生），
 * 这里只负责跑引擎。
 */

import { fork, type ChildProcess } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OcrBlock } from '@weqbot/protocol';
import { localOcrBlocker } from '@weq/service';
import { resolveChildWorkerPath } from '../worker_path';
import {
  enhancementEngineAvailable,
  enhancementEngineEnvironment,
  isEnhancementEngineCandidate,
  withEnhancementEngine,
} from '../enhancements/engine_environment';
// 只引**类型**：管线本体（`pipeline.ts`）由 worker 独享，主进程这边带上它的运行时
// 会让 rollup 把两端共用的模块抽成一个独立 chunk，而 worker 是 fork 出去单独运行的
// 文件（打包时被拷出 asar）—— 多一个相对 import 就多一处「打包后找不到模块」的坑。
import type { DetOptions, OcrRect, RgbImage } from './pipeline';
import type { OcrWorkerLine, OcrWorkerMessage, OcrWorkerParams } from './worker';

const moduleDir = dirname(fileURLToPath(import.meta.url));

/** 单次识别的硬超时。 */
export const OCR_REQUEST_TIMEOUT_MS = 60_000;
/** 空闲保活时长：45 秒内无后续 OCR 请求则自动回收子进程。 */
export const OCR_WORKER_IDLE_MS = 45_000;

/**
 * 定位打好的 `ocrWorker.mjs` —— 交给共用的 {@link resolveChildWorkerPath}：
 * 打包态用 `extraResources` 拷到 `<resources>/out/main/` 的真文件（**asar 里的文件 fork
 * 不了**，子进程读不到 asar），开发态在 main 产物旁边（可能在 out/main/chunks/）。
 */
function resolveWorkerPath(): string {
  return resolveChildWorkerPath('ocrWorker.mjs', moduleDir);
}

export interface OcrEnginePaths {
  /** 检测模型（必给）。 */
  det: string;
  /** 识别模型（`mode: 'ocr'` 时必给）。 */
  rec?: string;
  /** 方向分类模型（可选）。 */
  cls?: string;
  /** 识别字典（`mode: 'ocr'` 时必给）。 */
  dict?: string;
}

export interface OcrEngineRequest {
  image: RgbImage;
  paths: OcrEnginePaths;
  /** `ocr` = 出文字；`detect` = 只出框（筛图用）。 */
  mode?: 'ocr' | 'detect';
  detOptions?: Partial<DetOptions>;
  /**
   * 推理线程数（缺省 = min(8, 核数)）。批量跑多个 worker 时调小，别把核数吃满 ——
   * 筛图那条路一次并发好几个进程，每个都开 8 线程只会互相抢。
   */
  threads?: number;
  signal?: AbortSignal;
}

export interface OcrEngineResult {
  ok: boolean;
  /** 与在线版同构的文字块（`mode: 'detect'` 时 `text` 为空）。 */
  blocks: OcrBlock[];
  /** 识别用的图宽 / 高（= 喂进去那张图的像素尺寸，覆盖层按它换算）。 */
  imageWidth: number;
  imageHeight: number;
  elapsedMs: number;
  /** 失败原因（给人看的中文短句）。 */
  error?: string;
}

interface OcrTask {
  id: number;
  request: OcrEngineRequest;
  started: number;
  runtimeDir: string;
  env: NodeJS.ProcessEnv;
  workerPath: string;
  resolve: (result: OcrEngineResult) => void;
  abort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
}

/** 一行结果 → 协议里的 `OcrBlock`（`field2` 与在线版同口径：置信度 ×100 取整）。 */
function toBlock(line: OcrWorkerLine): OcrBlock {
  const confidence = line.text ? line.textScore : line.score;
  return {
    text: line.text,
    rect: line.rect as OcrRect,
    quad: line.quad,
    parag: JSON.stringify({ Parag: { ParagNo: line.paragNo } }),
    field2: Math.max(0, Math.min(100, Math.round(confidence * 100))),
  };
}

function failResult(image: RgbImage, started: number, error: string): OcrEngineResult {
  return {
    ok: false,
    blocks: [],
    imageWidth: image.width,
    imageHeight: image.height,
    elapsedMs: Date.now() - started,
    error,
  };
}

function exitFailureMessage(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal === 'SIGSEGV') return '本地识别引擎崩溃（底层推理库段错误）';
  return code === 0 ? '本地识别引擎没返回结果' : `本地识别进程异常退出（code ${code ?? signal}）`;
}

function buildWorkerParams(request: OcrEngineRequest, id?: number): OcrWorkerParams {
  const { image, paths, mode = 'ocr' } = request;
  return {
    ...(id === undefined ? {} : { id }),
    mode,
    width: image.width,
    height: image.height,
    data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength),
    det: paths.det,
    rec: paths.rec,
    cls: paths.cls,
    dict: paths.dict,
    detOptions: request.detOptions,
    threads: request.threads,
  };
}

let nextTaskId = 1;
let warmWorker: ChildProcess | undefined;
let warmRuntimeDir: string | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let activeTask: OcrTask | undefined;
const pendingQueue: OcrTask[] = [];

function clearIdleTimer(): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function destroyWarmWorker(): void {
  clearIdleTimer();
  const child = warmWorker;
  warmWorker = undefined;
  warmRuntimeDir = undefined;
  if (!child) return;
  if (child.connected) child.disconnect();
  child.kill();
}

function finishTask(task: OcrTask, result: OcrEngineResult): void {
  if (task.settled) return;
  task.settled = true;
  if (task.timer !== undefined) {
    clearTimeout(task.timer);
    task.timer = undefined;
  }
  if (task.abort) {
    task.request.signal?.removeEventListener('abort', task.abort);
    task.abort = undefined;
  }
  if (activeTask === task) activeTask = undefined;
  task.resolve(result);
}

function scheduleIdleTeardown(): void {
  clearIdleTimer();
  const child = warmWorker;
  if (!child || activeTask || pendingQueue.length > 0) return;
  child.unref?.();
  child.channel?.unref?.();
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (!activeTask && pendingQueue.length === 0) destroyWarmWorker();
  }, OCR_WORKER_IDLE_MS);
  idleTimer.unref?.();
}

function attachWarmWorkerListeners(child: ChildProcess): void {
  child.on('message', (msg: OcrWorkerMessage) => {
    if (warmWorker !== child) return;
    const task = activeTask;
    if (!task) return;
    if (msg?.id !== undefined && msg.id !== task.id) return;
    if (msg?.type === 'final') {
      const lines = msg.lines ?? [];
      finishTask(task, {
        ok: true,
        blocks: lines.map(toBlock),
        imageWidth: task.request.image.width,
        imageHeight: task.request.image.height,
        elapsedMs: Date.now() - task.started,
      });
      pumpQueue();
    } else if (msg?.type === 'error') {
      finishTask(task, failResult(task.request.image, task.started, msg.error ?? '本地识别失败'));
      pumpQueue();
    }
  });

  child.on('error', (error) => {
    if (warmWorker !== child) return;
    const task = activeTask;
    destroyWarmWorker();
    if (task) finishTask(task, failResult(task.request.image, task.started, String(error)));
    pumpQueue();
  });

  child.on('exit', (code, signal) => {
    if (warmWorker !== child) return;
    const task = activeTask;
    clearIdleTimer();
    warmWorker = undefined;
    warmRuntimeDir = undefined;
    if (task) {
      finishTask(
        task,
        failResult(task.request.image, task.started, exitFailureMessage(code, signal)),
      );
    }
    pumpQueue();
  });

  child.on('disconnect', () => {
    if (warmWorker !== child) return;
    // 有在途任务时不抢先结算：崩溃场景下 Node 常先发 disconnect 再发 exit，
    // 让 exit 事件保留真实的 SIGSEGV / 退出码诊断；仅在空闲时清理断联的保活进程。
    if (!activeTask) {
      destroyWarmWorker();
      pumpQueue();
    }
  });
}

function pumpQueue(): void {
  if (activeTask) return;

  while (pendingQueue.length > 0) {
    const task = pendingQueue.shift()!;
    if (task.settled) continue;

    clearIdleTimer();
    if (warmWorker && warmRuntimeDir !== task.runtimeDir) {
      destroyWarmWorker();
    }

    if (!warmWorker) {
      try {
        const child = fork(task.workerPath, [], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          serialization: 'advanced',
          env: task.env,
        });
        warmWorker = child;
        warmRuntimeDir = task.runtimeDir;
        attachWarmWorkerListeners(child);
      } catch (error) {
        finishTask(
          task,
          failResult(task.request.image, task.started, `本地识别引擎启动失败：${String(error)}`),
        );
        continue;
      }
    }

    const child = warmWorker;
    child.ref?.();
    child.channel?.ref?.();
    activeTask = task;
    task.timer = setTimeout(() => {
      if (activeTask !== task || task.settled) return;
      finishTask(task, failResult(task.request.image, task.started, '本地识别超时，请稍后重试'));
      destroyWarmWorker();
      pumpQueue();
    }, OCR_REQUEST_TIMEOUT_MS);

    try {
      child.send(buildWorkerParams(task.request, task.id));
    } catch (error) {
      finishTask(
        task,
        failResult(task.request.image, task.started, `本地识别引擎通信失败：${String(error)}`),
      );
      destroyWarmWorker();
      continue;
    }
    return;
  }

  scheduleIdleTeardown();
}

/** 候选增强包校验等隔离运行时走一次性子进程，不复用也不干扰主保活槽。 */
function runEphemeralOcr(
  request: OcrEngineRequest,
  workerPath: string,
  env: NodeJS.ProcessEnv,
  started: number,
): Promise<OcrEngineResult> {
  return new Promise((resolve) => {
    let settled = false;
    let worker: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (error: string) => failResult(request.image, started, error);
    const done = (result: OcrEngineResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abort);
      if (worker?.connected) worker.disconnect();
      worker?.kill();
      resolve(result);
    };
    const abort = () => done(fail('本地识别已取消'));

    try {
      worker = fork(workerPath, [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
        env,
      });
    } catch (error) {
      done(fail(`本地识别引擎启动失败：${String(error)}`));
      return;
    }

    timer = setTimeout(() => done(fail('本地识别超时，请稍后重试')), OCR_REQUEST_TIMEOUT_MS);
    request.signal?.addEventListener('abort', abort, { once: true });

    worker.on('message', (msg: OcrWorkerMessage) => {
      if (msg?.type === 'final') {
        const lines = msg.lines ?? [];
        done({
          ok: true,
          blocks: lines.map(toBlock),
          imageWidth: request.image.width,
          imageHeight: request.image.height,
          elapsedMs: Date.now() - started,
        });
      } else if (msg?.type === 'error') {
        done(fail(msg.error ?? '本地识别失败'));
      }
    });
    worker.on('error', (error) => done(fail(String(error))));
    worker.on('exit', (code, signal) => done(fail(exitFailureMessage(code, signal))));

    try {
      worker.send(buildWorkerParams(request));
    } catch (error) {
      done(fail(`本地识别引擎通信失败：${String(error)}`));
    }
  });
}

/**
 * 主动关闭并清理常驻的本地 OCR 子进程与空闲定时器。
 * 供应用退出、切换/关闭账号以及升级/卸载 ONNX 增强包时调用。
 */
export function shutdownOcrEngine(): void {
  clearIdleTimer();
  const current = activeTask;
  const queued = pendingQueue.splice(0, pendingQueue.length);
  destroyWarmWorker();
  if (current) {
    finishTask(current, failResult(current.request.image, current.started, '本地识别引擎已关闭'));
  }
  for (const task of queued) {
    finishTask(task, failResult(task.request.image, task.started, '本地识别引擎已关闭'));
  }
}

/**
 * 跑一次本地识别。**不抛错**：引擎崩了 / 模型坏了都从 `ok: false` 里说人话，
 * 让调用方（router）自己决定怎么回退。
 */
export function runOcrEngine(request: OcrEngineRequest): Promise<OcrEngineResult> {
  return withEnhancementEngine('onnx', () => executeOcrEngine(request));
}

function executeOcrEngine(request: OcrEngineRequest): Promise<OcrEngineResult> {
  const started = Date.now();
  const fail = (error: string) => failResult(request.image, started, error);

  if (request.signal?.aborted) {
    return Promise.resolve(fail('本地识别已取消'));
  }

  // 最后一层闸：这台机器上根本没有能跑的推理引擎（如 macOS Intel 没有 onnxruntime
  // 二进制）时不必 fork 出去再等一句 MODULE_NOT_FOUND，直接给原因 —— 调用方
  // （灯箱 / 导出 / MCP）拿到的都是同一句话。上层 `local.ts` 已经按它做了可用性
  // 判定，这里兜的是「绕过判定直接调引擎」的调用者。
  const blocker =
    localOcrBlocker() ??
    (!enhancementEngineAvailable('onnx') ? '请先在「增强包」准备本地文字识别' : null);
  if (blocker) {
    return Promise.resolve(fail(blocker));
  }

  let workerPath: string;
  try {
    workerPath = resolveWorkerPath();
  } catch (error) {
    return Promise.resolve(fail(error instanceof Error ? error.message : String(error)));
  }

  const env = enhancementEngineEnvironment('onnx');
  const runtimeDir = env.WEQ_ENHANCEMENT_RUNTIME ?? '';
  if (isEnhancementEngineCandidate('onnx') || (warmWorker && warmRuntimeDir !== runtimeDir)) {
    return runEphemeralOcr(request, workerPath, env, started);
  }

  return new Promise((resolve) => {
    const task: OcrTask = {
      id: nextTaskId++,
      request,
      started,
      runtimeDir,
      env,
      workerPath,
      resolve,
      settled: false,
    };

    const onAbort = () => {
      if (task.settled) return;
      const wasActive = activeTask === task;
      const queuedIdx = pendingQueue.indexOf(task);
      if (queuedIdx >= 0) pendingQueue.splice(queuedIdx, 1);
      finishTask(task, fail('本地识别已取消'));
      if (wasActive) {
        destroyWarmWorker();
        pumpQueue();
      }
    };
    task.abort = onAbort;
    request.signal?.addEventListener('abort', onAbort, { once: true });

    pendingQueue.push(task);
    pumpQueue();
  });
}
