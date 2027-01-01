import { OperationError } from '@weq/service';
import { z } from 'zod/v3';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';

const accountIdentity = {
  expectedAccountUin: z.string().min(1).optional(),
  expectedAccountConfigId: z.string().min(1).optional(),
};

function requireServices(expected?: {
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}): AccountServices {
  const context = getAppContext();
  const services = context.services;
  if (!services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  if (
    expected?.expectedAccountUin &&
    String(context.account?.context.uin) !== expected.expectedAccountUin
  ) {
    throw new OperationError('账号已切换，已停止读取那年今日。', 'expected');
  }
  if (
    expected?.expectedAccountConfigId &&
    services.accountConfig.getRecord()?.configId !== expected.expectedAccountConfigId
  ) {
    throw new OperationError('账号数据源已切换，已停止读取那年今日。', 'expected');
  }
  return services;
}

export const onThisDayRouter = router({
  /** 极轻量当日历史回忆摘要（专供 ChatHome 底部胶囊，按北京日历日缓存，零拖慢启动）。 */
  summary: procedure
    .input(
      z
        .object({
          forceRefresh: z.boolean().optional(),
          ...accountIdentity,
        })
        .optional(),
    )
    .query(({ input }) =>
      requireServices(input).onThisDay.getSummary({ forceRefresh: input?.forceRefresh }),
    ),

  /** 按北京时间指定月-日（默认今日 MM-DD）跨全部历史年份切片。 */
  getDay: procedure
    .input(
      z
        .object({
          month: z.number().int().min(1).max(12).optional(),
          day: z.number().int().min(1).max(31).optional(),
          includeCurrentYear: z.boolean().optional(),
          maxConversations: z.number().int().min(1).max(20).optional(),
          maxPhotos: z.number().int().min(0).max(48).optional(),
          maxHighlights: z.number().int().min(0).max(16).optional(),
          ...accountIdentity,
        })
        .optional(),
    )
    .query(({ input }) =>
      requireServices(input).onThisDay.getDay({
        month: input?.month,
        day: input?.day,
        includeCurrentYear: input?.includeCurrentYear,
        maxConversations: input?.maxConversations,
        maxPhotos: input?.maxPhotos,
        maxHighlights: input?.maxHighlights,
      }),
    ),

  /** 盲盒穿越：从真实有消息的历史日期中加权随机抽取一天并返回完整时光切片。 */
  randomDay: procedure
    .input(
      z
        .object({
          excludeDateKeys: z
            .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
            .max(120)
            .optional(),
          excludeCurrentDay: z.boolean().optional(),
          includeCurrentYear: z.boolean().optional(),
          ...accountIdentity,
        })
        .optional(),
    )
    .mutation(({ input }) =>
      requireServices(input).onThisDay.randomDay({
        excludeDateKeys: input?.excludeDateKeys,
        excludeCurrentDay: input?.excludeCurrentDay,
        includeCurrentYear: input?.includeCurrentYear,
      }),
    ),

  /** 账号存在记录的北京日历年份清单。 */
  availableYears: procedure
    .input(z.object({ ...accountIdentity }).optional())
    .query(({ input }) => requireServices(input).onThisDay.getAvailableYears()),
});
