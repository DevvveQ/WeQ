/**
 * 账号收藏子路由：收藏列表、详情同步、附件保存与打包下载。
 *
 * 展开合并至 `accountRouter`，保持对外 tRPC 路由路径 100% 兼容。
 */

import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { assertQqFileWriteAllowed, withQqFileWrite } from '@weq/db';
import { getHost } from '@weq/service';
import { z } from 'zod/v3';
import { accountRuntimeState, onAccountClosing } from '../../context/account_runtime';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { fullModeAllowed } from '../../context/full_mode';
import { collectionDetailToWire, collectionItemToWire } from '../serde';
import { procedure } from '../trpc';
import { requireServices } from './account_shared';

/** In-flight collection detail syncs, cancelled by their explicit stop endpoint. */
const activeCollectionDetailSyncs = new Map<string, AbortController>();
const COLLECTION_MEDIA_TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_COLLECTION_MEDIA_TOKENS = 512;

interface CollectionMediaRuntimeState {
  activeOps: Map<string, { controller: AbortController; services: AccountServices }>;
  savedTargets: Map<
    string,
    { path: string; isDirectory: boolean; services: AccountServices; expiresAt: number }
  >;
  batchDirs: Map<
    string,
    {
      directory: string;
      services: AccountServices;
      usedNames: Set<string>;
      revealToken: string;
      expiresAt: number;
    }
  >;
}

const collectionMediaState = accountRuntimeState<CollectionMediaRuntimeState>(() => ({
  activeOps: new Map(),
  savedTargets: new Map(),
  batchDirs: new Map(),
}));

onAccountClosing(() => {
  const state = collectionMediaState();
  for (const entry of state.activeOps.values()) {
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new DOMException('账号会话已关闭，附件下载已中止。', 'AbortError'));
    }
  }
  state.activeOps.clear();
  state.savedTargets.clear();
  state.batchDirs.clear();
});

function pruneCollectionMediaTokens(state: CollectionMediaRuntimeState, now = Date.now()): void {
  for (const [token, entry] of state.savedTargets) {
    if (entry.expiresAt <= now) state.savedTargets.delete(token);
  }
  while (state.savedTargets.size >= MAX_COLLECTION_MEDIA_TOKENS) {
    const oldest = state.savedTargets.keys().next().value;
    if (oldest !== undefined) state.savedTargets.delete(oldest);
  }
  for (const [token, entry] of state.batchDirs) {
    if (entry.expiresAt <= now) state.batchDirs.delete(token);
  }
  while (state.batchDirs.size >= MAX_COLLECTION_MEDIA_TOKENS) {
    const oldest = state.batchDirs.keys().next().value;
    if (oldest !== undefined) state.batchDirs.delete(oldest);
  }
}

function registerSavedCollectionMediaTarget(
  state: CollectionMediaRuntimeState,
  path: string,
  isDirectory: boolean,
  services: AccountServices,
): string {
  pruneCollectionMediaTokens(state);
  const token = randomUUID();
  state.savedTargets.set(token, {
    path,
    isDirectory,
    services,
    expiresAt: Date.now() + COLLECTION_MEDIA_TOKEN_TTL_MS,
  });
  return token;
}

function validSaveDialogExtension(name: string): string | undefined {
  const ext = extname(name).slice(1);
  return /^[a-z0-9]{1,8}$/i.test(ext) ? ext : undefined;
}

function safeCollectionZipName(raw: string | undefined): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 过滤文件名中的控制字符
  const cleaned = (raw ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const stem = cleaned.replace(/\.zip$/i, '').slice(0, 64) || '收藏附件';
  return `${stem}.zip`;
}

export const accountCollectionProcedures = {
  /**
   * List QQ 收藏 items. `source`: `db` reads only local collection.db (instant),
   * `network` only the weiyun collector (fresh but slow, and null when offline),
   * `auto` keeps the original network-first-then-db behaviour.
   */
  listCollections: procedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).optional(),
          source: z.enum(['auto', 'db', 'network']).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const svc = requireServices().collection;
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;
      // 完全离线模式（自动读取 QQ 内存 关闭）：网络同步需要 weiyun p_skey（在线实例）。
      // 显式请求 `network` 时返回 null，不再静默改写成 `db` 冒充云端刷新成功。
      const offlineMode = !fullModeAllowed(getAppContext());
      if (input?.source === 'network') {
        if (offlineMode) return null;
        const page = await svc.fetchCollectionsFromNetwork(limit, offset, ctx.signal);
        return {
          offset: page.offset,
          limit: page.limit,
          hasMore: page.hasMore,
          source: page.source,
          items: page.items.map(collectionItemToWire),
          ...(page.cacheIncomplete ? { cacheIncomplete: true } : {}),
          ...(page.cachedCount !== undefined ? { cachedCount: page.cachedCount } : {}),
        };
      }
      const source = offlineMode ? 'db' : (input?.source ?? 'auto');
      const page =
        source === 'db'
          ? await svc.listCollectionsFromDb(limit, offset)
          : await svc.listCollections(limit, offset);
      if (!page) return null;
      return {
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
        source: page.source,
        items: page.items.map(collectionItemToWire),
        ...(page.cacheIncomplete ? { cacheIncomplete: true } : {}),
        ...(page.cachedCount !== undefined ? { cachedCount: page.cachedCount } : {}),
      };
    }),

  /** Total number of collected items (0 when collection.db was never created). */
  countCollections: procedure.query(async () => {
    return requireServices().collection.countCollections();
  }),

  collectionDetail: procedure
    .input(z.object({ cid: z.string().min(1).max(512) }))
    .query(async ({ input }) => {
      const service = requireServices().collection;
      const content = await service.readCachedContent(input.cid);
      if (content) return collectionDetailToWire(input.cid, content);
      const item = await service.readCachedDetail(input.cid);
      return item ? collectionItemToWire(item) : null;
    }),

  localCollectionItem: procedure
    .input(z.object({ cid: z.string().min(1).max(512) }))
    .query(async ({ input }) => {
      const item = await requireServices().collection.readLocalItem(input.cid);
      return item ? collectionItemToWire(item) : null;
    }),

  /** Pull one bounded operation-20001 batch and persist it in the account cache. */
  syncCollectionDetails: procedure
    .input(
      z.object({
        requestId: z.string().min(1).max(128),
        cids: z.array(z.string().min(1).max(256)).min(1).max(20),
        force: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      if (activeCollectionDetailSyncs.has(input.requestId)) {
        throw new Error('收藏详情同步任务已在运行。');
      }
      const controller = new AbortController();
      activeCollectionDetailSyncs.set(input.requestId, controller);
      try {
        const details = await requireServices().collection.fetchDetails(input.cids, {
          force: input.force,
          signal: controller.signal,
        });
        return details.map((detail) => collectionDetailToWire(detail.cid, detail.content));
      } finally {
        if (activeCollectionDetailSyncs.get(input.requestId) === controller) {
          activeCollectionDetailSyncs.delete(input.requestId);
        }
      }
    }),

  cancelCollectionDetailSync: procedure
    .input(z.object({ requestId: z.string().min(1).max(128) }))
    .mutation(({ input }) => {
      const controller = activeCollectionDetailSyncs.get(input.requestId);
      controller?.abort(new Error('收藏详情同步已取消。'));
      return { cancelled: Boolean(controller) };
    }),

  listCollectionMedia: procedure
    .input(z.object({ cid: z.string().min(1).max(256) }))
    .query(async ({ input }) => {
      const onlineQqEnabled = fullModeAllowed(getAppContext());
      const items = await requireServices().collection.listDisplayMedia(input.cid);
      return items.map((item) => ({
        ...item,
        onlineQqBlocked: Boolean(item.needsOnlineQq && !item.cached && !onlineQqEnabled),
      }));
    }),

  cancelCollectionMedia: procedure
    .input(z.object({ requestId: z.string().min(1).max(128) }))
    .mutation(({ input }) => {
      const services = requireServices();
      const entry = collectionMediaState().activeOps.get(input.requestId);
      if (!entry || entry.services !== services || entry.controller.signal.aborted) {
        return { cancelled: false };
      }
      entry.controller.abort(new DOMException('收藏附件下载已取消。', 'AbortError'));
      return { cancelled: true };
    }),

  pickCollectionMediaSaveDirectory: procedure.mutation(async () => {
    const host = getHost();
    if (host.exportRoot || host.remoteClient) {
      throw new Error('当前环境不支持选择宿主机保存文件夹。');
    }
    const services = requireServices();
    const state = collectionMediaState();
    const directory = await host.pickDirectory({
      title: '选择附件保存文件夹',
      locationKey: 'collection-media-dir',
    });
    if (!directory) return null;
    if (getAppContext().services !== services) {
      throw new Error('账号或数据源已切换，请重新操作。');
    }
    assertQqFileWriteAllowed(directory);
    pruneCollectionMediaTokens(state);
    const revealToken = registerSavedCollectionMediaTarget(state, directory, true, services);
    const dirToken = randomUUID();
    state.batchDirs.set(dirToken, {
      directory,
      services,
      usedNames: new Set<string>(),
      revealToken,
      expiresAt: Date.now() + COLLECTION_MEDIA_TOKEN_TTL_MS,
    });
    return { dirToken, revealToken };
  }),

  saveCollectionMediaItem: procedure
    .input(
      z.object({
        cid: z.string().min(1).max(256),
        id: z.string().regex(/^[a-f0-9]{64}$/),
        requestId: z.string().min(1).max(128),
        fallbackName: z.string().max(256).optional(),
        dirToken: z.string().min(1).max(128).optional(),
        prepareOnly: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireServices();
      const state = collectionMediaState();
      if (state.activeOps.has(input.requestId)) {
        throw new Error('该附件正在下载中。');
      }
      const collection = services.collection;
      const host = getHost();
      const inspectImage = host.inspectCollectionImage?.bind(host);
      const assertSameSession = () => {
        if (getAppContext().services !== services) {
          throw new Error('账号或数据源已切换，请重新操作。');
        }
      };

      const controller = new AbortController();
      state.activeOps.set(input.requestId, { controller, services });
      const signal = controller.signal;
      try {
        if (input.prepareOnly) {
          const ensured = await collection.ensureMediaItem(input.cid, input.id, {
            signal,
            fallbackName: input.fallbackName,
            inspectImage,
          });
          assertSameSession();
          return {
            cancelled: false as const,
            downloadUrl: null as string | null,
            revealToken: null as string | null,
            name: ensured.name,
            bytes: ensured.receipt.bytes,
            role: ensured.receipt.role,
            integrityWarning: ensured.integrityWarning,
            integrityDetail: ensured.integrityDetail,
          };
        }

        if (host.registerDownload) {
          const ensured = await collection.ensureMediaItem(input.cid, input.id, {
            signal,
            fallbackName: input.fallbackName,
            inspectImage,
          });
          assertSameSession();
          const { url } = host.registerDownload(ensured.path, ensured.name, 'file');
          return {
            cancelled: false as const,
            downloadUrl: url,
            revealToken: null as string | null,
            name: ensured.name,
            bytes: ensured.receipt.bytes,
            role: ensured.receipt.role,
            integrityWarning: ensured.integrityWarning,
            integrityDetail: ensured.integrityDetail,
          };
        }

        if (input.dirToken) {
          const batch = state.batchDirs.get(input.dirToken);
          if (!batch || batch.expiresAt <= Date.now() || batch.services !== services) {
            throw new Error('批量保存目录已失效，请重新选择保存位置。');
          }
          assertQqFileWriteAllowed(batch.directory);
          const saved = await withQqFileWrite(batch.directory, () =>
            collection.saveMediaItemToDirectory(
              input.cid,
              input.id,
              batch.directory,
              batch.usedNames,
              {
                signal,
                fallbackName: input.fallbackName,
                inspectImage,
              },
            ),
          );
          assertSameSession();
          const revealToken = registerSavedCollectionMediaTarget(
            state,
            saved.path,
            false,
            services,
          );
          return {
            cancelled: false as const,
            downloadUrl: null as string | null,
            revealToken,
            name: saved.name,
            bytes: saved.receipt.bytes,
            role: saved.receipt.role,
            integrityWarning: saved.integrityWarning,
            integrityDetail: saved.integrityDetail,
          };
        }

        const suggestedName = await collection.suggestMediaSaveName(
          input.cid,
          input.id,
          input.fallbackName,
        );
        signal.throwIfAborted();
        const target = await host.pickSaveTarget({
          locationKey: 'collection-media',
          defaultName: suggestedName,
          extension: validSaveDialogExtension(suggestedName),
        });
        if (!target) {
          return {
            cancelled: true as const,
            downloadUrl: null as string | null,
            revealToken: null as string | null,
            name: suggestedName,
            bytes: 0,
            role: 'unverified' as const,
            integrityWarning: false,
            integrityDetail: null as string | null,
          };
        }
        assertSameSession();
        signal.throwIfAborted();
        const saved = await withQqFileWrite(target.path, () =>
          collection.saveMediaItemAs(input.cid, input.id, target.path, {
            signal,
            fallbackName: input.fallbackName,
            inspectImage,
          }),
        );
        assertSameSession();
        const revealToken = target.downloadId
          ? null
          : registerSavedCollectionMediaTarget(state, target.path, false, services);
        return {
          cancelled: false as const,
          downloadUrl: target.downloadId
            ? `/_download/${encodeURIComponent(target.downloadId)}`
            : null,
          revealToken,
          name: saved.name,
          bytes: saved.receipt.bytes,
          role: saved.receipt.role,
          integrityWarning: saved.integrityWarning,
          integrityDetail: saved.integrityDetail,
        };
      } finally {
        if (state.activeOps.get(input.requestId)?.controller === controller) {
          state.activeOps.delete(input.requestId);
        }
      }
    }),

  archiveCollectionMedia: procedure
    .input(
      z.object({
        cid: z.string().min(1).max(256),
        items: z
          .array(
            z.object({
              id: z.string().regex(/^[a-f0-9]{64}$/),
              fallbackName: z.string().max(256).optional(),
            }),
          )
          .min(1)
          .max(1000),
        archiveName: z.string().max(128).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const host = getHost();
      if (!host.registerArchiveDownload) {
        throw new Error('当前环境不支持打包下载。');
      }
      const services = requireServices();
      const files = await services.collection.resolveCachedMediaArchiveEntries(
        input.cid,
        input.items,
      );
      if (getAppContext().services !== services) {
        throw new Error('账号或数据源已切换，请重新操作。');
      }
      const name = safeCollectionZipName(input.archiveName);
      const { url } = host.registerArchiveDownload(files, name);
      return { downloadUrl: url, name };
    }),

  revealSavedCollectionMedia: procedure
    .input(z.object({ token: z.string().min(1).max(128) }))
    .mutation(async ({ input }) => {
      const host = getHost();
      if (!host.canReveal || host.remoteClient) {
        throw new Error('当前环境不支持打开宿主机文件夹。');
      }
      const services = requireServices();
      const entry = collectionMediaState().savedTargets.get(input.token);
      if (!entry || entry.expiresAt <= Date.now() || entry.services !== services) {
        throw new Error('保存位置记录已过期，请重新保存或手动打开目标文件夹。');
      }
      if (entry.isDirectory) await host.revealPath(entry.path);
      else await host.revealInFolder(entry.path);
      return { ok: true };
    }),
};
