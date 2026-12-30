/**
 * `@weq/service` 侧主计算线程处理器集合（ZIP + 聊天/归档导出）。
 *
 * 严格保持纯计算与普通文件 I/O，绝不导入 `nt_helper.node`、`@weq/native` 或 `sharp`。
 */

import type { TransferListItem } from 'node:worker_threads';
import { buildZip, readZipEntries, type ZipReadLimits } from './zip';
import { toTransferableBytes, withTransfer, type ComputeHandler } from './compute_worker_runtime';
import {
  createArchiveWriteSession,
  type ArchiveEntry,
  type ArchiveHeader,
  type ArchiveWriteSession,
} from '../account/export/archive';
import type { ArchiveFormat } from '../account/export/archive_compression';
import {
  attachNativeMessageBatchLocal,
  type NativeMessageBatchItem,
} from '../account/export/archive_native';
import {
  createHtmlWriteSession,
  type HtmlRenderItem,
  type HtmlWriteSession,
  type HtmlWriteSessionInit,
} from '../account/export/html_render';
import {
  createChatlabWriteSession,
  type ChatlabRenderItem,
  type ChatlabWriteSession,
  type ChatlabWriteSessionInit,
} from '../account/export/chatlab_render';
import { writeTableMatrixLocal, type TableMatrixPayload } from '../account/export/table_matrix';

export function createServiceComputeHandlers(): Record<string, ComputeHandler> {
  const archiveSessions = new Map<number, ArchiveWriteSession>();
  const htmlSessions = new Map<number, HtmlWriteSession>();
  const chatlabSessions = new Map<number, ChatlabWriteSession>();
  /** 同一 sessionId 的 start/batch/finish/abort 严格按 FIFO 串行执行，避免并发批次写盘乱序或 abort 抢跑。 */
  const sessionQueues = new Map<number, Promise<unknown>>();

  const hasActiveSession = (sessionId: number): boolean =>
    archiveSessions.has(sessionId) || htmlSessions.has(sessionId) || chatlabSessions.has(sessionId);

  const runInSession = <T>(
    sessionId: number,
    fn: () => Promise<T>,
    releaseAfter = false,
  ): Promise<T> => {
    const prev = sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    const tracked = tail.then(() => {
      if (
        (releaseAfter || !hasActiveSession(sessionId)) &&
        sessionQueues.get(sessionId) === tracked
      ) {
        sessionQueues.delete(sessionId);
      }
    });
    sessionQueues.set(sessionId, tracked);
    return next;
  };

  return {
    'zip:build': (rawPayload, { signal }) => {
      signal.throwIfAborted();
      const payload = rawPayload as {
        entries: Array<{ name: string; data: Uint8Array }>;
        compress?: boolean;
      };
      const zipEntries = payload.entries.map((entry) => ({
        name: entry.name,
        data: Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength),
      }));
      const out = buildZip(zipEntries, { compress: payload.compress });
      signal.throwIfAborted();
      const { bytes, transfer } = toTransferableBytes(out);
      return withTransfer(bytes, [transfer]);
    },

    'zip:readEntries': (rawPayload, { signal }) => {
      signal.throwIfAborted();
      const payload = rawPayload as { zip: Uint8Array; limits?: ZipReadLimits };
      const buf = Buffer.from(payload.zip.buffer, payload.zip.byteOffset, payload.zip.byteLength);
      const entries = readZipEntries(buf, payload.limits);
      signal.throwIfAborted();
      const transferList: TransferListItem[] = [];
      const wire = entries.map((entry) => {
        const { bytes, transfer } = toTransferableBytes(entry.data);
        transferList.push(transfer);
        return { name: entry.name, data: bytes };
      });
      return withTransfer(wire, transferList);
    },

    'export:archive:attachNativeBatch': (rawPayload, { signal }) => {
      signal.throwIfAborted();
      const payload = rawPayload as { items: NativeMessageBatchItem[] };
      return attachNativeMessageBatchLocal(payload.items);
    },

    'export:archive:start': (rawPayload) => {
      const payload = rawPayload as {
        sessionId: number;
        path: string;
        format: ArchiveFormat;
        header: ArchiveHeader;
        retainInterrupted?: boolean;
      };
      return runInSession(payload.sessionId, async () => {
        const session = await createArchiveWriteSession(
          payload.path,
          payload.format,
          payload.header,
          { retainInterrupted: payload.retainInterrupted },
        );
        archiveSessions.set(payload.sessionId, session);
        return true;
      });
    },

    'export:archive:batch': (rawPayload) => {
      const payload = rawPayload as { sessionId: number; entries: ArchiveEntry[] };
      return runInSession(payload.sessionId, async () => {
        const session = archiveSessions.get(payload.sessionId);
        if (!session) throw new Error(`归档导出会话 ${payload.sessionId} 不存在`);
        await session.append(payload.entries);
        return true;
      });
    },

    'export:archive:finish': (rawPayload) => {
      const payload = rawPayload as { sessionId: number; interrupted?: boolean };
      return runInSession(
        payload.sessionId,
        async () => {
          const session = archiveSessions.get(payload.sessionId);
          archiveSessions.delete(payload.sessionId);
          if (!session) throw new Error(`归档导出会话 ${payload.sessionId} 不存在`);
          await session.finish(Boolean(payload.interrupted));
          return true;
        },
        true,
      );
    },

    'export:archive:abort': (rawPayload) => {
      const payload = rawPayload as { sessionId: number };
      return runInSession(
        payload.sessionId,
        async () => {
          const session = archiveSessions.get(payload.sessionId);
          archiveSessions.delete(payload.sessionId);
          if (session) await session.abort();
          return true;
        },
        true,
      );
    },

    'export:html:start': (rawPayload) => {
      const payload = rawPayload as { sessionId: number; init: HtmlWriteSessionInit };
      return runInSession(payload.sessionId, async () => {
        const session = await createHtmlWriteSession(payload.init);
        htmlSessions.set(payload.sessionId, session);
        return true;
      });
    },

    'export:html:batch': (rawPayload) => {
      const payload = rawPayload as { sessionId: number; items: HtmlRenderItem[] };
      return runInSession(payload.sessionId, async () => {
        const session = htmlSessions.get(payload.sessionId);
        if (!session) throw new Error(`HTML 导出会话 ${payload.sessionId} 不存在`);
        await session.append(payload.items);
        return true;
      });
    },

    'export:html:finish': (rawPayload) => {
      const payload = rawPayload as { sessionId: number };
      return runInSession(
        payload.sessionId,
        async () => {
          const session = htmlSessions.get(payload.sessionId);
          htmlSessions.delete(payload.sessionId);
          if (!session) throw new Error(`HTML 导出会话 ${payload.sessionId} 不存在`);
          return session.finish();
        },
        true,
      );
    },

    'export:html:abort': (rawPayload) => {
      const payload = rawPayload as { sessionId: number };
      return runInSession(
        payload.sessionId,
        async () => {
          const session = htmlSessions.get(payload.sessionId);
          htmlSessions.delete(payload.sessionId);
          if (session) await session.abort();
          return true;
        },
        true,
      );
    },

    'export:chatlab:start': (rawPayload) => {
      const payload = rawPayload as { sessionId: number; init: ChatlabWriteSessionInit };
      return runInSession(payload.sessionId, async () => {
        const session = await createChatlabWriteSession(payload.init);
        chatlabSessions.set(payload.sessionId, session);
        return true;
      });
    },

    'export:chatlab:batch': (rawPayload) => {
      const payload = rawPayload as { sessionId: number; items: ChatlabRenderItem[] };
      return runInSession(payload.sessionId, async () => {
        const session = chatlabSessions.get(payload.sessionId);
        if (!session) throw new Error(`ChatLab 导出会话 ${payload.sessionId} 不存在`);
        await session.append(payload.items);
        return true;
      });
    },

    'export:chatlab:finish': (rawPayload) => {
      const payload = rawPayload as { sessionId: number };
      return runInSession(
        payload.sessionId,
        async () => {
          const session = chatlabSessions.get(payload.sessionId);
          chatlabSessions.delete(payload.sessionId);
          if (!session) throw new Error(`ChatLab 导出会话 ${payload.sessionId} 不存在`);
          return session.finish();
        },
        true,
      );
    },

    'export:chatlab:abort': (rawPayload) => {
      const payload = rawPayload as { sessionId: number };
      return runInSession(
        payload.sessionId,
        async () => {
          const session = chatlabSessions.get(payload.sessionId);
          chatlabSessions.delete(payload.sessionId);
          if (session) await session.abort();
          return true;
        },
        true,
      );
    },

    'export:table:write': async (rawPayload, { signal }) => {
      signal.throwIfAborted();
      await writeTableMatrixLocal(rawPayload as TableMatrixPayload);
      return true;
    },
  };
}
