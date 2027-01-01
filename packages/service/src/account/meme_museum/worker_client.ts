/**
 * 表情包博物馆后台 Worker 懒加载客户端（按需拉起、空闲 30 秒自动退出，零启动开销）。
 */

import { Worker } from 'node:worker_threads';
import type { RawMediaScanRow } from '@weq/db';
import { extractMemeOccurrencesFromBatch } from './extractor';
import type { ExtractedMemeOccurrence } from './types';
import type { MemeMuseumWorkerReply } from './worker_handler';

const IDLE_TERMINATE_MS = 30_000;

export class MemeMuseumWorkerClient {
  private worker: Worker | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private nextId = 1;
  private disposed = false;
  private pending = new Map<
    number,
    { resolve(value: ExtractedMemeOccurrence[]): void; reject(error: Error): void }
  >();

  constructor(private readonly workerPath?: string | URL) {}

  private ensureWorker(): Worker | null {
    if (this.disposed || !this.workerPath) return null;
    this.clearIdleTimer();
    if (this.worker) return this.worker;
    try {
      const worker = new Worker(this.workerPath, { execArgv: [] });
      worker.unref();
      worker.on('message', (reply: MemeMuseumWorkerReply) => {
        const req = this.pending.get(reply.id);
        if (!req) return;
        this.pending.delete(reply.id);
        if (reply.error) req.reject(new Error(reply.error));
        else req.resolve(reply.value ?? []);
        this.scheduleIdle();
      });
      const failAll = (error: Error) => {
        if (this.worker === worker) this.worker = null;
        this.clearIdleTimer();
        for (const req of this.pending.values()) req.reject(error);
        this.pending.clear();
      };
      worker.on('error', failAll);
      worker.on('exit', (code) => {
        if (this.worker === worker) {
          failAll(new Error(`表情包博物馆扫描线程已退出（code=${code}）`));
        }
      });
      this.worker = worker;
      return worker;
    } catch {
      return null;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdle(): void {
    if (this.pending.size > 0 || !this.worker) return;
    this.worker.unref();
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.worker) {
        const target = this.worker;
        this.worker = null;
        void target.terminate();
      }
    }, IDLE_TERMINATE_MS);
    this.idleTimer.unref();
  }

  async extractBatch(
    rows: readonly RawMediaScanRow[],
    signal?: AbortSignal,
  ): Promise<ExtractedMemeOccurrence[]> {
    signal?.throwIfAborted();
    if (!rows.length) return [];
    const worker = this.ensureWorker();
    if (!worker) {
      return extractMemeOccurrencesFromBatch(rows);
    }
    const id = this.nextId++;
    worker.ref();
    const pending = new Promise<ExtractedMemeOccurrence[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, kind: 'extract:batch', rows });
    });
    if (!signal) return pending;
    return new Promise<ExtractedMemeOccurrence[]>((resolve, reject) => {
      const done = (fn: () => void) => {
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => done(() => reject(signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (value) => done(() => resolve(value)),
        (error: unknown) => done(() => reject(error)),
      );
    });
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = null;
    for (const req of this.pending.values()) req.reject(new Error('表情包博物馆扫描线程已关闭'));
    this.pending.clear();
    if (worker) void worker.terminate();
  }
}
