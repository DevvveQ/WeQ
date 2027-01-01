/**
 * `account.memeMuseum.*` — 表情包博物馆 & 梗起源考古后端路由（桌面 IPC 与 Web HTTP 自动共用）。
 *
 * 严格约束：
 * - 按需初始化，不增加默认启动开销；
 * - 绝不写入 `nt_msg.db`；
 * - 一键收藏复用 `services.emoji` 在线收藏写入链路，本地缺图或离线时返回明确状态提示，不静默失败；
 * - 高清原图打包导出复用 `MemeMuseumService.exportPack` + `HostBridge` 文件/目录选择器 + `assertQqFileWriteAllowed`。
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertQqFileWriteAllowed } from '@weq/db';
import {
  OperationError,
  getHost,
  sanitizeSegment,
  type MemeFavoriteResult,
  type MemeScanProgress,
} from '@weq/service';
import { parseCustomFaceId } from '@weqbot/protocol';
import { observable } from '@trpc/server/observable';
import { z } from 'zod/v3';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { fullModeAllowed } from '../../context/full_mode';
import { procedure, router } from '../trpc';

const WEB_INLINE_ZIP_LIMIT_BYTES = 48 * 1024 * 1024;

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

const filterSchema = z.enum(['all', 'explicit', 'reused', 'market']).optional();
const sortSchema = z.enum(['hot', 'earliest', 'spread']).optional();

export const memeMuseumRouter = router({
  /** 查询当前扫描状态与馆藏统计（按需打开本地派生 SQLite 缓存）。 */
  status: procedure.query(() => requireServices().memeMuseum.getStatus()),

  /** 实时订阅后台扫描进度推送。 */
  onProgress: procedure.subscription(() =>
    observable<MemeScanProgress>((emit) => {
      const services = requireServices();
      emit.next(services.memeMuseum.getStatus());
      return services.memeMuseum.subscribeProgress((progress) => {
        emit.next(progress);
      });
    }),
  ),

  /** 启动 / 续扫 / 增量更新 / 重建索引。 */
  startScan: procedure
    .input(
      z
        .object({
          mode: z.enum(['resume', 'incremental', 'rebuild']).default('resume'),
        })
        .optional(),
    )
    .mutation(({ input }) => requireServices().memeMuseum.startScan(input?.mode ?? 'resume')),

  /** 暂停后台扫描（当前已完成批次游标已持久化，可随时续扫）。 */
  pauseScan: procedure.mutation(() => requireServices().memeMuseum.pauseScan()),

  /** 分页查询馆藏瀑布流（自动过滤仅出现 1 次的普通生活照/截图）。 */
  list: procedure
    .input(
      z
        .object({
          filter: filterSchema,
          sort: sortSchema,
          search: z.string().max(128).optional(),
          limit: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).max(500_000).optional(),
        })
        .optional(),
    )
    .query(({ input }) => requireServices().memeMuseum.listItems(input ?? {})),

  /** 查询单张藏品的「梗起源考古卡」详情（含跨群扩散链与高频使用者）。 */
  detail: procedure
    .input(z.object({ memeKey: z.string().min(1).max(256) }))
    .query(({ input }) => requireServices().memeMuseum.getItemDetail(input.memeKey)),

  /** 查询「头号供货商榜」与「头号偷图/二传榜」。 */
  leaderboards: procedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).optional(),
        })
        .optional(),
    )
    .query(({ input }) => requireServices().memeMuseum.getLeaderboards(input?.limit ?? 20)),

  /**
   * 一键收藏到现有 QQ 收藏表情（复用 `services.emoji`）：
   * 本地图片缺失、离线或不支持的类型均返回清晰状态提示，绝不静默失败。
   */
  favoriteItem: procedure
    .input(z.object({ memeKey: z.string().min(1).max(256) }))
    .mutation(async ({ input }): Promise<MemeFavoriteResult> => {
      const ctx = getAppContext();
      const services = requireServices();
      const detail = await services.memeMuseum.getItemDetail(input.memeKey);
      if (!detail) {
        return {
          ok: false,
          status: 'error',
          message: '未找到对应的馆藏条目，请刷新博物馆后重试。',
        };
      }
      const { item } = detail;
      if (item.kind === 'superface') {
        return {
          ok: false,
          status: 'unsupported',
          message: 'QQ 超级表情为内置动态贴纸，不支持加入自定义图片收藏。',
        };
      }
      const record = services.accountConfig.getRecord();
      const onlineReady = Boolean(
        ctx.account &&
          !ctx.accountIsStatic &&
          fullModeAllowed(ctx, ctx.account) &&
          record?.qqOnline &&
          record.qqPid,
      );
      if (!onlineReady) {
        return {
          ok: false,
          status: 'offline',
          message: '当前账号处于离线或静态备份模式，需要在线 QQ 才能同步添加到收藏表情。',
        };
      }
      const local = await services.memeMuseum.readLocalImageBytes(item);
      if (!local) {
        return {
          ok: false,
          status: 'missing_local_file',
          message:
            '本地缓存未找到该表情原图或缩略图文件，可能已被清理或尚未下载，请先在原聊天查看后再收藏。',
        };
      }
      try {
        const md5 = createHash('md5').update(local.bytes).digest('hex').toUpperCase();
        const ids = await services.emoji.fetchOnlineFavoriteIds();
        const existingId = ids.find((id) => parseCustomFaceId(id).md5.toUpperCase() === md5);
        if (existingId) {
          await services.emoji.rememberFavorite(local.bytes).catch(() => undefined);
          return {
            ok: true,
            status: 'already_exists',
            emojiId: existingId,
            message: '该表情已经在你的 QQ 收藏列表中啦。',
          };
        }
        const emojiId = await services.emoji.addFavorite(local.bytes);
        if (!emojiId) {
          return {
            ok: false,
            status: 'error',
            message: '收藏接口未返回表情标识，请刷新表情收藏列表核对结果。',
          };
        }
        await services.emoji.rememberFavorite(local.bytes).catch(() => undefined);
        return {
          ok: true,
          status: 'added',
          emojiId,
          message: '已成功添加到 QQ 收藏表情！',
        };
      } catch (error) {
        return {
          ok: false,
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }),

  /**
   * 高清原图打包导出（ZIP 或目录；支持指定多选或当前筛选 Top N）。
   * 桌面端弹出原生保存对话框，Web 端直接生成 ZIP 返回浏览器下载。
   */
  exportPack: procedure
    .input(
      z.object({
        memeKeys: z.array(z.string().min(1).max(256)).max(500).optional(),
        topN: z.number().int().min(1).max(200).optional(),
        filter: filterSchema,
        sort: sortSchema,
        search: z.string().max(128).optional(),
        format: z.enum(['zip', 'directory']).default('zip'),
        webDownload: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const ctx = getAppContext();
      const services = requireServices();
      const host = getHost();
      const uin = ctx.account?.context.uin ?? 'account';
      const stamp = new Date().toISOString().slice(0, 10);
      const baseName = sanitizeSegment(`表情包博物馆_${uin}_${stamp}`, `meme-museum-${stamp}`, {
        maxLen: 80,
      });

      // Web 浏览器直连下载模式：打包到临时 ZIP 后以 base64 回传浏览器保存
      if (input.webDownload || host.remoteClient) {
        const tempZip = join(tmpdir(), `weq-meme-museum-${randomUUID()}.zip`);
        try {
          const result = await services.memeMuseum.exportPack({
            memeKeys: input.memeKeys,
            topN: input.topN,
            filter: input.filter,
            sort: input.sort,
            search: input.search,
            format: 'zip',
            destPath: tempZip,
          });
          if (result.exportedCount === 0) {
            return {
              ...result,
              saved: false,
              error: '所选藏品在本地均无可用原图或缩略图文件，未能打包。',
            };
          }
          const bytes = await readFile(tempZip);
          if (bytes.byteLength > WEB_INLINE_ZIP_LIMIT_BYTES) {
            return {
              ...result,
              saved: false,
              error: '导出包体积超过 48 MB，请减少单次选择数量或在桌面端导出。',
            };
          }
          return {
            ...result,
            saved: true,
            fileName: `${baseName}.zip`,
            downloadBase64: bytes.toString('base64'),
          };
        } finally {
          await rm(tempZip, { force: true }).catch(() => undefined);
        }
      }

      const defaultDir = ctx.bootstrap?.userConfig.getSettings().defaultExportDir ?? undefined;
      let destPath: string | null = null;
      if (input.format === 'directory') {
        const picked = await host.pickDirectory({
          title: '选择表情包高清原图导出文件夹',
          locationKey: 'meme-museum:export-dir',
          defaultDirectory: defaultDir,
        });
        if (!picked) {
          return {
            saved: false,
            canceled: true,
            exportedCount: 0,
            missingCount: 0,
            skippedUnsupportedCount: 0,
            failures: [],
          };
        }
        destPath = join(picked, baseName);
      } else {
        const picked = await host.pickSaveTarget({
          locationKey: 'meme-museum:export-zip',
          defaultDirectory: defaultDir,
          defaultName: `${baseName}.zip`,
          extension: 'zip',
        });
        if (!picked) {
          return {
            saved: false,
            canceled: true,
            exportedCount: 0,
            missingCount: 0,
            skippedUnsupportedCount: 0,
            failures: [],
          };
        }
        destPath = picked.path;
      }

      assertQqFileWriteAllowed(destPath);
      const result = await services.memeMuseum.exportPack({
        memeKeys: input.memeKeys,
        topN: input.topN,
        filter: input.filter,
        sort: input.sort,
        search: input.search,
        format: input.format,
        destPath,
      });
      return result;
    }),
});
