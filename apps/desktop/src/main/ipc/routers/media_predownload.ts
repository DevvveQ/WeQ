import { z } from 'zod/v3';
import { getAppContext } from '../../context/app_context';
import { procedure, router } from '../trpc';

const predownloadItemInput = z.object({
  key: z.string().min(1).max(1024),
  sendTimeMs: z.number().finite(),
  fileName: z.string().max(1024),
  fileToken: z.string().max(8192),
  originalUrl: z.string().max(4096).optional(),
  thumbnailUrl: z.string().max(4096).optional(),
  md5: z.string().max(64).optional(),
  scene: z.enum(['group', 'c2c']).optional(),
  isEmoji: z.boolean().optional(),
  priority: z.number().int().min(0).max(10_000).optional(),
});

const scheduleInput = z.object({
  ownerId: z.string().min(1).max(128),
  scope: z.string().min(1).max(512),
  generation: z.number().int().min(0),
  clientRestricted: z.boolean().optional(),
  items: z.array(predownloadItemInput).max(64),
});

const cancelInput = z.object({
  ownerId: z.string().min(1).max(128),
  generation: z.number().int().min(0).optional(),
});

/**
 * 聊天图片后台预下载路由。
 * 路由本身只负责登记或取消候选队列，实际下载由 `ChatImagePredownloadScheduler`
 * 在显式 `intent: 'prefetch'` 作用域内独立低并发调度，避免继承 tRPC mutation 的
 * `interactive` 语义绕过省流量隔离。
 */
export const mediaPredownloadRouter = router({
  schedule: procedure.input(scheduleInput).mutation(({ input, ctx }) => {
    const services = getAppContext().services;
    if (!services) return { accepted: false, queued: 0 };
    return services.mediaPredownload.schedule({
      ownerId: input.ownerId,
      scope: input.scope,
      generation: input.generation,
      items: input.items,
      policy: {
        clientRestricted: input.clientRestricted,
        clientId: ctx.networkClientId,
      },
    });
  }),
  cancel: procedure.input(cancelInput).mutation(({ input }) => {
    const services = getAppContext().services;
    services?.mediaPredownload.cancel(input.ownerId, input.generation);
    return { ok: true };
  }),
});
