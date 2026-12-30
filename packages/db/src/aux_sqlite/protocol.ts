import type { StorageOptimizationEvent } from '../storage_optimization';

export interface AuxWorkerRequest {
  id: number;
  op: string;
  payload: unknown;
}

export interface AuxWorkerEventMessage {
  id: number;
  kind: 'event';
  event: StorageOptimizationEvent;
}

export interface AuxWorkerReplyMessage {
  id: number;
  kind: 'reply';
  value?: unknown;
  error?: string;
  code?: string;
  errcode?: number;
  /** 工作线程当前仍持有的打开 SQLite 句柄总数（权威值，用于崩溃重建后防误回收）。 */
  openHandles?: number;
}

export type AuxWorkerMessage = AuxWorkerEventMessage | AuxWorkerReplyMessage;

export type AuxWorkerEmit = (event: StorageOptimizationEvent) => void;

export type AuxWorkerHandler = (payload: unknown, emit: AuxWorkerEmit) => unknown;

export interface AuxSqliteSerializedError {
  message: string;
  code?: string;
  errcode?: number;
}

export function serializeWorkerError(error: unknown): AuxSqliteSerializedError {
  if (error instanceof Error) {
    const ext = error as Error & { code?: unknown; errcode?: unknown };
    return {
      message: error.message,
      ...(typeof ext.code === 'string' ? { code: ext.code } : {}),
      ...(typeof ext.errcode === 'number' ? { errcode: ext.errcode } : {}),
    };
  }
  return { message: String(error) };
}

export function deserializeWorkerError(reply: {
  error?: string;
  code?: string;
  errcode?: number;
}): Error {
  const err = new Error(reply.error ?? '辅助 SQLite 工作线程调用失败') as Error & {
    code?: string;
    errcode?: number;
  };
  if (reply.code !== undefined) err.code = reply.code;
  if (reply.errcode !== undefined) err.errcode = reply.errcode;
  return err;
}
