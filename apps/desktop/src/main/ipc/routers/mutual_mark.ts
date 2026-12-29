/**
 * `account.mutualMark.*` —— 好友/群友互动标识（任务 / 惊喜 / 限定 / 幸运字符）。
 *
 * 15 分钟 TTL 缓存与并发单飞已下沉至账号级 `WebQueryService` 实例（MCP 与桌面共用，
 * 随账号会话自动隔离与释放）；本路由仅负责账号绑定校验与错误语义映射。
 */
import { OperationError, optionalReadFailure } from '@weq/service';
import { z } from 'zod/v3';
import {
  getAppContext,
  requireAttachEnabled,
  type AccountServices,
} from '../../context/app_context';
import { procedure, router } from '../trpc';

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

export const mutualMarkRouter = router({
  /** 查 `uin` 与你之间的互动标识（任务 / 惊喜 / 限定 / 幸运字符）。 */
  get: procedure
    .input(
      z.object({
        uin: z.string().regex(/^\d{5,}$/),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
      requireAttachEnabled();
      const services = requireServices();
      const check = () => {
        const ctx = getAppContext();
        if (
          ctx.services !== services ||
          (input.expectedAccountUin &&
            String(ctx.account?.context.uin) !== input.expectedAccountUin) ||
          (input.expectedAccountConfigId &&
            services.accountConfig.getRecord()?.configId !== input.expectedAccountConfigId)
        )
          throw new Error('账号已切换，请重新打开互动标识。');
      };
      check();

      const result = await services.webQuery
        .getFriendMutualMark(input.uin)
        .catch((error: unknown) => {
          check();
          throw optionalReadFailure('互动标识', error);
        });
      check();
      return result;
    }),
});
