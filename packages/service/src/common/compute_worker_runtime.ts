import { parentPort, type TransferListItem } from 'node:worker_threads';
import { OperationError } from './operation_error';
import type { ComputeWorkerErrorPayload, ComputeWorkerReply } from './compute_worker';

export interface ComputeHandlerContext {
  signal: AbortSignal;
}

export interface ComputeTransferEnvelope<T = unknown> {
  readonly __computeTransfer: true;
  readonly value: T;
  readonly transferList: readonly TransferListItem[];
}

export type ComputeHandler = (
  payload: unknown,
  ctx: ComputeHandlerContext,
) => unknown | Promise<unknown>;

export function withTransfer<T>(
  value: T,
  transferList: readonly TransferListItem[],
): ComputeTransferEnvelope<T> {
  return {
    __computeTransfer: true,
    value,
    transferList,
  };
}

function isTransferEnvelope(value: unknown): value is ComputeTransferEnvelope {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { __computeTransfer?: unknown }).__computeTransfer === true
  );
}

function serializeError(error: unknown): ComputeWorkerErrorPayload {
  if (error instanceof OperationError) {
    return {
      message: error.message,
      name: 'OperationError',
      diagnostic: error.diagnostic,
    };
  }
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
    };
  }
  return {
    message: String(error),
  };
}

/** 将 `Uint8Array`/`Buffer` 转为独占 `ArrayBuffer` 视图，避免传输 Node 公共池切片。 */
export function toTransferableBytes(data: Uint8Array): {
  bytes: Uint8Array;
  transfer: ArrayBuffer;
} {
  if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return { bytes: new Uint8Array(data.buffer), transfer: data.buffer };
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return { bytes: copy, transfer: copy.buffer };
}

type IncomingMessage =
  | { op: 'cancel'; targetId: number }
  | { id: number; op: string; payload: unknown };

/** 启动主计算线程的消息分发循环。 */
export function startComputeWorker(handlers: Record<string, ComputeHandler>): void {
  const port = parentPort;
  if (!port) throw new Error('computeWorker must run inside worker_threads');

  const controllers = new Map<number, AbortController>();

  port.on('message', (message: IncomingMessage) => {
    if (message.op === 'cancel') {
      const targetId = (message as { targetId?: number }).targetId;
      if (typeof targetId === 'number') {
        const controller = controllers.get(targetId);
        if (controller) {
          const abortError = new Error('操作已取消');
          abortError.name = 'AbortError';
          controller.abort(abortError);
        }
      }
      return;
    }

    const { id, op, payload } = message as { id: number; op: string; payload: unknown };
    const handler = handlers[op];
    if (!handler) {
      const reply: ComputeWorkerReply = {
        id,
        ok: false,
        error: { message: `不支持的计算线程操作：${op}` },
      };
      port.postMessage(reply);
      return;
    }

    const controller = new AbortController();
    controllers.set(id, controller);

    void Promise.resolve()
      .then(() => handler(payload, { signal: controller.signal }))
      .then((result) => {
        controllers.delete(id);
        if (controller.signal.aborted) return;
        if (isTransferEnvelope(result)) {
          const reply: ComputeWorkerReply = { id, ok: true, value: result.value };
          port.postMessage(reply, result.transferList);
        } else {
          const reply: ComputeWorkerReply = { id, ok: true, value: result };
          port.postMessage(reply);
        }
      })
      .catch((error: unknown) => {
        controllers.delete(id);
        if (controller.signal.aborted) return;
        const reply: ComputeWorkerReply = {
          id,
          ok: false,
          error: serializeError(error),
        };
        port.postMessage(reply);
      });
  });
}
