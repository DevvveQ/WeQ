/**
 * 社交星轨延时摄影独立 tRPC 路由（桌面 Electron IPC + Web/HTTP `/trpc/account.starOrbit.*` 共用）。
 *
 * - 按需懒创建 `StarOrbitService` 并绑定至 `AccountSession`，切换或关闭账号时自动释放，零启动开销；
 * - 严格只读 `nt_msg.db`；导出文件保存经宿主原生对话框并受 `assertQqFileWriteAllowed` 保护。
 */

import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { z } from 'zod/v3';
import type { AccountSession } from '@weq/account';
import { assertQqFileWriteAllowed } from '@weq/db';
import { OperationError, getHost } from '@weq/service';
import { writeFileAtomic } from '@weq/service/atomic-write';
import { StarOrbitService, beijingMonthUnixRange } from '@weq/service/star-orbit';
import {
  accountRuntimeCacheRoot,
  getAppContext,
  type AccountServices,
} from '../../context/app_context';
import { onAccountClosing } from '../../context/account_runtime';
import { procedure, router } from '../trpc';
import { c2cMsgToWire, groupMsgToWire, type ChatMsgWire } from '../serde';
import { finalizeMessageWires } from '../message_wire_enrichment';
import { exportAccountBindingInput } from './export_save';

const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

const servicesBySession = new WeakMap<AccountSession, StarOrbitService>();

interface PendingExportStream {
  session: AccountSession;
  finalPath: string;
  tempPath: string;
  bytesWritten: number;
  handle: Awaited<ReturnType<typeof open>>;
}

const pendingExportStreams = new Map<string, PendingExportStream>();

async function cleanupExportStream(uploadId: string, removeTemp = true): Promise<void> {
  const entry = pendingExportStreams.get(uploadId);
  if (!entry) return;
  pendingExportStreams.delete(uploadId);
  await entry.handle.close().catch(() => {});
  if (removeTemp) {
    await rm(entry.tempPath, { force: true }).catch(() => {});
  }
}

onAccountClosing((session: AccountSession | null) => {
  if (!session) return;
  const service = servicesBySession.get(session);
  if (service) {
    service.dispose();
    servicesBySession.delete(session);
  }
  for (const [id, stream] of pendingExportStreams) {
    if (stream.session === session) {
      void cleanupExportStream(id, true);
    }
  }
});

function requireAccount(expected?: {
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}): { session: AccountSession; services: AccountServices; orbit: StarOrbitService } {
  const ctx = getAppContext();
  const session = ctx.account;
  const services = ctx.services;
  if (!session || !services) {
    throw new OperationError('账号尚未打开，请先打开账号后再查看社交星轨。', 'expected');
  }
  if (expected?.expectedAccountUin && String(session.context.uin) !== expected.expectedAccountUin) {
    throw new OperationError('账号已切换，已停止读取社交星轨。', 'expected');
  }
  if (
    expected?.expectedAccountConfigId &&
    services.accountConfig.getRecord()?.configId !== expected.expectedAccountConfigId
  ) {
    throw new OperationError('数据源已切换，已停止读取社交星轨。', 'expected');
  }

  let orbit = servicesBySession.get(session);
  if (!orbit) {
    orbit = new StarOrbitService(session, {
      cacheRoot: accountRuntimeCacheRoot(ctx),
      configId: services.accountConfig.getRecord()?.configId,
    });
    servicesBySession.set(session, orbit);
  }
  return { session, services, orbit };
}

function sanitizeExportFileName(raw: string, ext: 'webm' | 'png' | 'html'): string {
  const withoutControls = Array.from(raw, (ch) => (ch.charCodeAt(0) < 32 ? '_' : ch)).join('');
  const cleaned = withoutControls
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim()
    .slice(0, 96);
  const base = cleaned.replace(/\.(webm|png|html)$/i, '') || 'weq-star-orbit';
  return `${base}.${ext}`;
}

export const starOrbitRouter = router({
  /** 获取全历史「月 × 会话」星盘数据（支持本地派生 SQLite 缓存复用、增量更新与强制重建）。 */
  overview: procedure
    .input(
      exportAccountBindingInput
        .extend({
          forceRefresh: z.boolean().optional(),
          maxNodes: z.number().int().min(12).max(300).optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      const { orbit } = requireAccount(input);
      return orbit.getOverview({
        forceRefresh: input?.forceRefresh,
        maxNodes: input?.maxNodes,
      });
    }),

  /** 获取单个星体（好友/群聊）在指定北京自然月的统计、0 外部依赖高频词与代表性消息。 */
  nodeMonthDetail: procedure
    .input(
      exportAccountBindingInput.extend({
        kind: z.enum(['c2c', 'group']),
        targetId: z.string().min(1).max(160),
        month: z.string().regex(MONTH_REGEX),
        keywordLimit: z.number().int().min(4).max(32).optional(),
        sampleLimit: z.number().int().min(1).max(16).optional(),
      }),
    )
    .query(async ({ input }) => {
      const { orbit } = requireAccount(input);
      return orbit.getNodeMonthDetail({
        kind: input.kind,
        targetId: input.targetId,
        month: input.month,
        keywordLimit: input.keywordLimit,
        sampleLimit: input.sampleLimit,
      });
    }),

  /** 拉取指定会话在指定月份的只读消息预览列表（经 `finalizeMessageWires` 补全，直接供 `GapMessagesModal` 渲染）。 */
  monthPreview: procedure
    .input(
      exportAccountBindingInput.extend({
        kind: z.enum(['c2c', 'group']),
        targetId: z.string().min(1).max(160),
        month: z.string().regex(MONTH_REGEX),
        limit: z.number().int().min(1).max(200).default(80),
      }),
    )
    .query(async ({ input }) => {
      const { session, services, orbit } = requireAccount(input);
      const { startTime, endTime } = beijingMonthUnixRange(input.month);
      const raw = await orbit.readMonthRawMessages(input.kind, input.targetId, {
        startTime,
        endTime,
        limit: input.limit,
      });
      const hiddenIds = services.msgs.getHiddenDeletedMsgIds(input.kind, input.targetId);
      const hiddenSet = new Set(hiddenIds);
      const chronological = [...raw].reverse();
      const ids = chronological.map((row) => row.msgId);
      const renderedRows =
        ids.length > 0
          ? await services.msgs.readHistoryRecordBodies(input.kind, input.targetId, ids)
          : [];
      const byId = new Map<string, ChatMsgWire>();
      for (const row of renderedRows) {
        if ('targetGroupCode' in row) {
          if (input.kind === 'group' && row.targetGroupCode === input.targetId) {
            byId.set(String(row.msgId), groupMsgToWire(row));
          }
        } else if (input.kind === 'c2c' && row.targetUid === input.targetId) {
          byId.set(String(row.msgId), c2cMsgToWire(row));
        }
      }
      const wires: ChatMsgWire[] = [];
      for (const id of ids) {
        const wire = byId.get(String(id));
        if (wire && !hiddenSet.has(wire.msgId)) wires.push(wire);
      }
      const items = await finalizeMessageWires(services, input.kind, input.targetId, wires);
      return {
        items,
        deletedIds: services.msgs.getDeletedMsgIds(input.kind, input.targetId),
        hiddenIds,
        selfUid: session.selfUid ?? '',
        selfUin: String(session.context.uin ?? ''),
      };
    }),

  /** 一次性保存导出文件（PNG / HTML / 小体积 WebM）；非桌面环境返回 `fallbackToBrowser: true`。 */
  saveExport: procedure
    .input(
      exportAccountBindingInput.extend({
        kind: z.enum(['webm', 'png', 'html']),
        fileName: z.string().min(1).max(160),
        dataBase64: z
          .string()
          .min(1)
          .max(16 * 1024 * 1024),
      }),
    )
    .mutation(async ({ input }) => {
      requireAccount(input);
      const host = getHost();
      if (host.remoteClient || typeof host.pickSaveTarget !== 'function') {
        return { saved: false as const, fallbackToBrowser: true as const };
      }
      const settings = getAppContext().bootstrap?.userConfig.getSettings();
      const safeName = sanitizeExportFileName(input.fileName, input.kind);
      const picked = await host.pickSaveTarget({
        locationKey: `star-orbit:${input.kind}`,
        defaultDirectory: settings?.defaultExportDir ?? undefined,
        defaultName: safeName,
        extension: input.kind,
      });
      if (!picked?.path) {
        return { saved: false as const, cancelled: true as const };
      }
      assertQqFileWriteAllowed(picked.path);
      const bytes = Buffer.from(input.dataBase64, 'base64');
      await writeFileAtomic(picked.path, bytes);
      return { saved: true as const, path: picked.path };
    }),

  /** 大体积 WebM 延时视频分片保存（先选保存路径，再流式落盘，不受单次 RPC 载荷上限限制）。 */
  beginExportFile: procedure
    .input(
      exportAccountBindingInput.extend({
        kind: z.enum(['webm', 'png', 'html']),
        fileName: z.string().min(1).max(160),
      }),
    )
    .mutation(async ({ input }) => {
      const { session } = requireAccount(input);
      const host = getHost();
      if (host.remoteClient || typeof host.pickSaveTarget !== 'function') {
        return { ready: false as const, fallbackToBrowser: true as const };
      }
      const settings = getAppContext().bootstrap?.userConfig.getSettings();
      const safeName = sanitizeExportFileName(input.fileName, input.kind);
      const picked = await host.pickSaveTarget({
        locationKey: `star-orbit:${input.kind}`,
        defaultDirectory: settings?.defaultExportDir ?? undefined,
        defaultName: safeName,
        extension: input.kind,
      });
      if (!picked?.path) {
        return { ready: false as const, cancelled: true as const };
      }
      assertQqFileWriteAllowed(picked.path);
      const uploadId = randomUUID();
      const tempPath = `${picked.path}.${uploadId.slice(0, 8)}.part`;
      const handle = await open(tempPath, 'w');
      pendingExportStreams.set(uploadId, {
        session,
        finalPath: picked.path,
        tempPath,
        bytesWritten: 0,
        handle,
      });
      return { ready: true as const, uploadId, path: picked.path };
    }),

  appendExportChunk: procedure
    .input(
      z.object({
        uploadId: z.string().uuid(),
        chunkBase64: z
          .string()
          .min(1)
          .max(8 * 1024 * 1024),
      }),
    )
    .mutation(async ({ input }) => {
      const entry = pendingExportStreams.get(input.uploadId);
      if (!entry) throw new OperationError('导出会话已过期或已取消。', 'expected');
      const chunk = Buffer.from(input.chunkBase64, 'base64');
      await entry.handle.write(chunk);
      entry.bytesWritten += chunk.byteLength;
      return { bytesWritten: entry.bytesWritten };
    }),

  finishExportFile: procedure
    .input(
      z.object({
        uploadId: z.string().uuid(),
        abort: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const entry = pendingExportStreams.get(input.uploadId);
      if (!entry) return { saved: false as const };
      if (input.abort) {
        await cleanupExportStream(input.uploadId, true);
        return { saved: false as const, cancelled: true as const };
      }
      pendingExportStreams.delete(input.uploadId);
      await entry.handle.close();
      await rename(entry.tempPath, entry.finalPath);
      return { saved: true as const, path: entry.finalPath, bytesWritten: entry.bytesWritten };
    }),
});
