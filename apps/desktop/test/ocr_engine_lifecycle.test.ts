// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  fork: vi.fn(),
  runtimeDir: '/synthetic/runtime-a',
  isCandidate: false,
}));
vi.mock('node:child_process', () => ({ fork: fixture.fork }));
vi.mock('@weq/service', () => ({ localOcrBlocker: () => null }));
vi.mock('../src/main/worker_path', () => ({
  resolveChildWorkerPath: () => '/synthetic/ocrWorker.mjs',
}));
vi.mock('../src/main/enhancements/engine_environment', () => ({
  enhancementEngineAvailable: () => true,
  enhancementEngineEnvironment: () => ({ WEQ_ENHANCEMENT_RUNTIME: fixture.runtimeDir }),
  isEnhancementEngineCandidate: () => fixture.isCandidate,
  withEnhancementEngine: (_kind: string, run: () => unknown) => run(),
}));

import {
  OCR_REQUEST_TIMEOUT_MS,
  OCR_WORKER_IDLE_MS,
  runOcrEngine,
  shutdownOcrEngine,
} from '../src/main/ocr/engine';

function createFakeWorker() {
  return Object.assign(new EventEmitter(), {
    connected: true,
    send: vi.fn(),
    disconnect: vi.fn(),
    kill: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
    channel: { ref: vi.fn(), unref: vi.fn() },
  });
}

afterEach(() => {
  shutdownOcrEngine();
  fixture.runtimeDir = '/synthetic/runtime-a';
  fixture.isCandidate = false;
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each(['cancel', 'timeout'] as const)('OCR %s 后立即关闭当前 worker 和定时器', async (finish) => {
  vi.useFakeTimers();
  const worker = createFakeWorker();
  fixture.fork.mockReturnValue(worker);
  const controller = new AbortController();
  const work = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
    signal: controller.signal,
  });
  if (finish === 'cancel') controller.abort();
  if (finish === 'timeout') await vi.advanceTimersByTimeAsync(OCR_REQUEST_TIMEOUT_MS + 1);
  expect((await work).ok).toBe(false);
  expect(worker.kill).toHaveBeenCalledOnce();
  expect(worker.disconnect).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('连续 OCR 复用空闲保活子进程，空闲超期后自动关闭并清空定时器', async () => {
  vi.useFakeTimers();
  const worker = createFakeWorker();
  fixture.fork.mockReturnValue(worker);

  const first = runOcrEngine({
    image: { width: 2, height: 2, data: new Uint8Array(12) },
    paths: { det: '/synthetic/det' },
  });
  const firstParams = worker.send.mock.calls[0]?.[0] as { id?: number };
  expect(typeof firstParams.id).toBe('number');
  worker.emit('message', { id: firstParams.id, type: 'final', lines: [] });
  expect((await first).ok).toBe(true);
  expect(fixture.fork).toHaveBeenCalledTimes(1);
  expect(worker.kill).not.toHaveBeenCalled();
  expect(worker.unref).toHaveBeenCalled();

  // 空闲窗口内第二次识别复用同一个子进程，不重新 fork。
  await vi.advanceTimersByTimeAsync(OCR_WORKER_IDLE_MS - 1000);
  const second = runOcrEngine({
    image: { width: 3, height: 3, data: new Uint8Array(27) },
    paths: { det: '/synthetic/det' },
  });
  const secondParams = worker.send.mock.calls[1]?.[0] as { id?: number };
  expect(secondParams.id).toBe((firstParams.id ?? 0) + 1);
  worker.emit('message', { id: secondParams.id, type: 'final', lines: [] });
  expect((await second).ok).toBe(true);
  expect(fixture.fork).toHaveBeenCalledTimes(1);
  expect(worker.kill).not.toHaveBeenCalled();

  // 空闲超过保活上限后自动回收子进程与定时器。
  await vi.advanceTimersByTimeAsync(OCR_WORKER_IDLE_MS + 1);
  expect(worker.disconnect).toHaveBeenCalledOnce();
  expect(worker.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('shutdownOcrEngine 在退出或切号时立即清理空闲保活子进程', async () => {
  vi.useFakeTimers();
  const worker = createFakeWorker();
  fixture.fork.mockReturnValue(worker);

  const work = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
  });
  const params = worker.send.mock.calls[0]?.[0] as { id?: number };
  worker.emit('message', { id: params.id, type: 'final', lines: [] });
  expect((await work).ok).toBe(true);
  expect(worker.kill).not.toHaveBeenCalled();

  shutdownOcrEngine();
  expect(worker.disconnect).toHaveBeenCalledOnce();
  expect(worker.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('取消排队中的请求不中断正在执行的保活子进程，子进程崩溃后自动重建', async () => {
  vi.useFakeTimers();
  const worker1 = createFakeWorker();
  const worker2 = createFakeWorker();
  fixture.fork.mockReturnValueOnce(worker1).mockReturnValueOnce(worker2);

  const first = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
  });
  const queuedController = new AbortController();
  const queued = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
    signal: queuedController.signal,
  });
  queuedController.abort();
  expect((await queued).ok).toBe(false);
  expect(worker1.kill).not.toHaveBeenCalled();

  // 第一个任务期间先发 disconnect 再发 SIGSEGV exit，仍需保留段错误诊断而非被断联掩盖。
  worker1.emit('disconnect');
  worker1.emit('exit', null, 'SIGSEGV');
  const crashed = await first;
  expect(crashed.ok).toBe(false);
  expect(crashed.error).toContain('段错误');

  const recovered = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
  });
  const params2 = worker2.send.mock.calls[0]?.[0] as { id?: number };
  worker2.emit('message', { id: params2.id, type: 'final', lines: [] });
  expect((await recovered).ok).toBe(true);
  expect(fixture.fork).toHaveBeenCalledTimes(2);
});

it('候选增强包运行时（含冷启动无保活进程时）始终走临时子进程，不锁住候选目录也不误复用保活进程', async () => {
  vi.useFakeTimers();
  const coldStaged = createFakeWorker();
  const warm = createFakeWorker();
  const warmStaged = createFakeWorker();
  fixture.fork
    .mockReturnValueOnce(coldStaged)
    .mockReturnValueOnce(warm)
    .mockReturnValueOnce(warmStaged);

  // 冷启动下校验候选增强包：必须走一次性子进程并立即回收，不把候选目录钉进 warmWorker。
  fixture.isCandidate = true;
  fixture.runtimeDir = '/synthetic/runtime-candidate-cold';
  const coldValidation = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
  });
  coldStaged.emit('message', { type: 'final', lines: [] });
  expect((await coldValidation).ok).toBe(true);
  expect(coldStaged.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);

  // 随后正常请求拉起并保留活动运行时的保活进程。
  fixture.isCandidate = false;
  fixture.runtimeDir = '/synthetic/runtime-a';
  const first = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
  });
  const warmParams = warm.send.mock.calls[0]?.[0] as { id?: number };
  warm.emit('message', { id: warmParams.id, type: 'final', lines: [] });
  expect((await first).ok).toBe(true);
  expect(warm.kill).not.toHaveBeenCalled();

  // 有保活进程时再次校验候选增强包：仍走独立临时子进程，不干扰保活进程。
  fixture.isCandidate = true;
  fixture.runtimeDir = '/synthetic/runtime-candidate-warm';
  const validation = runOcrEngine({
    image: { width: 1, height: 1, data: new Uint8Array(3) },
    paths: { det: '/synthetic/det' },
  });
  warmStaged.emit('message', { type: 'final', lines: [] });
  expect((await validation).ok).toBe(true);
  expect(fixture.fork).toHaveBeenCalledTimes(3);
  expect(warmStaged.kill).toHaveBeenCalledOnce();
  expect(warm.kill).not.toHaveBeenCalled();
});
