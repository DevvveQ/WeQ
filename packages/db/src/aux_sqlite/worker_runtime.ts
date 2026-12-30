import { isMainThread, parentPort, threadId } from 'node:worker_threads';
import {
  serializeWorkerError,
  type AuxWorkerEmit,
  type AuxWorkerHandler,
  type AuxWorkerMessage,
  type AuxWorkerRequest,
} from './protocol';
import { registerSenderNameHandlers } from './sender_name_handlers';
import { registerZstdAndMaintenanceHandlers } from './zstd_reclaim_handlers';

export type AuxWorkerExtension = (
  handlers: Map<string, AuxWorkerHandler>,
  closers: Array<() => void>,
  openHandleCounters: Array<() => number>,
) => void;

export function startAuxSqliteWorker(registerExtra?: AuxWorkerExtension): void {
  const port = parentPort;
  if (!port) {
    throw new Error('auxSqliteWorker 必须在 worker_threads 线程中运行');
  }

  const handlers = new Map<string, AuxWorkerHandler>();
  const closers: Array<() => void> = [];
  const openHandleCounters: Array<() => number> = [];

  const countOpenHandles = (): number => {
    let total = 0;
    for (const count of openHandleCounters) {
      try {
        total += count();
      } catch {
        /* ignore */
      }
    }
    return total;
  };

  registerZstdAndMaintenanceHandlers(handlers);
  registerSenderNameHandlers(handlers, closers, openHandleCounters);
  registerExtra?.(handlers, closers, openHandleCounters);

  handlers.set('aux:ping', () => ({ ok: true, pid: process.pid, threadId, isMainThread }));
  handlers.set('aux:shutdown', () => {
    for (const close of closers) {
      try {
        close();
      } catch {
        /* ignore */
      }
    }
    return { ok: true };
  });

  port.on('message', (request: AuxWorkerRequest) => {
    const emit: AuxWorkerEmit = (event) => {
      const msg: AuxWorkerMessage = { id: request.id, kind: 'event', event };
      port.postMessage(msg);
    };
    const handler = handlers.get(request.op);
    if (!handler) {
      const reply: AuxWorkerMessage = {
        id: request.id,
        kind: 'reply',
        error: `未知的辅助 SQLite 操作：${request.op}`,
        openHandles: countOpenHandles(),
      };
      port.postMessage(reply);
      return;
    }
    try {
      const value = handler(request.payload, emit);
      const reply: AuxWorkerMessage = {
        id: request.id,
        kind: 'reply',
        value,
        openHandles: countOpenHandles(),
      };
      port.postMessage(reply);
    } catch (error) {
      const serialized = serializeWorkerError(error);
      const reply: AuxWorkerMessage = {
        id: request.id,
        kind: 'reply',
        error: serialized.message,
        ...(serialized.code !== undefined ? { code: serialized.code } : {}),
        ...(serialized.errcode !== undefined ? { errcode: serialized.errcode } : {}),
        openHandles: countOpenHandles(),
      };
      port.postMessage(reply);
    }
  });
}
