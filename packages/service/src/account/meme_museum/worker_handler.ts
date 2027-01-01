/**
 * 表情包博物馆 Worker 线程消息处理器：在后台线程完成 `40800` protobuf 解码与元素分类，
 * 避免全历史扫描阻塞主进程事件循环。
 */

import type { RawMediaScanRow } from '@weq/db';
import { extractMemeOccurrencesFromBatch } from './extractor';
import type { ExtractedMemeOccurrence } from './types';

export interface MemeMuseumWorkerRequest {
  id: number;
  kind: 'extract:batch';
  rows: RawMediaScanRow[];
}

export interface MemeMuseumWorkerReply {
  id: number;
  value?: ExtractedMemeOccurrence[];
  error?: string;
}

export function createMemeMuseumWorkerHandler() {
  return (msg: MemeMuseumWorkerRequest): ExtractedMemeOccurrence[] => {
    if (msg.kind === 'extract:batch') {
      return extractMemeOccurrencesFromBatch(msg.rows);
    }
    throw new Error(
      `Unsupported memeMuseum worker request: ${String((msg as { kind?: unknown }).kind)}`,
    );
  };
}
