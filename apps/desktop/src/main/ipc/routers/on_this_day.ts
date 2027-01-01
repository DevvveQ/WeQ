import { OperationError } from '@weq/service';
import { z } from 'zod/v3';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';

const accountIdentity = {
  expectedAccountUin: z.string().min(1).optional(),
  expectedAccountConfigId: z.string().min(1).optional(),
};

const scopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }),
  z.object({
    kind: z.literal('person'),
    uid: z.string().min(1).optional(),
    uin: z.string().min(1).optional(),
    groupCodes: z.array(z.string().min(1)).max(200).optional(),
  }),
  z.object({
    kind: z.literal('group'),
    groupCode: z.string().min(1),
  }),
]);

const chatScopeSchema = z.enum(['all', 'c2c', 'group']);

const memorySourceSchema = z.enum([
  'chat_highlight',
  'chat_photo',
  'collection',
  'group_essence',
  'group_bulletin',
  'friend_birthday',
  'group_anniversary',
  'friend_anniversary',
  'dataline',
  'file_assistant',
  'guild_dm',
  'qzone_memory',
  'signature_history',
  'avatar_history',
  'sports_steps',
  'anti_recall',
  'meme_first_seen',
  'contact_change',
  'mail',
]);

const excludedConversationsSchema = z
  .array(
    z.object({
      kind: z.enum(['c2c', 'group']),
      conv: z.string().min(1),
    }),
  )
  .max(500);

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
  /** 极轻量当日历史回忆摘要与胶囊候选（与 getDay 同管线，按北京日历日缓存，零拖慢启动）。 */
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

  /** 按北京时间指定月-日（跨年 MM-DD）或单日（传 year 时 YYYY-MM-DD）多源切片。 */
  getDay: procedure
    .input(
      z
        .object({
          month: z.number().int().min(1).max(12).optional(),
          day: z.number().int().min(1).max(31).optional(),
          year: z.number().int().min(1970).max(9999).optional(),
          includeCurrentYear: z.boolean().optional(),
          chatScope: chatScopeSchema.optional(),
          scope: scopeSchema.optional(),
          enabledSources: z.array(memorySourceSchema).max(32).optional(),
          includeMail: z.boolean().optional(),
          excludeHidden: z.boolean().optional(),
          excludeDeleted: z.boolean().optional(),
          excludedConversations: excludedConversationsSchema.optional(),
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
        year: input?.year,
        includeCurrentYear: input?.includeCurrentYear,
        chatScope: input?.chatScope,
        scope: input?.scope,
        enabledSources: input?.enabledSources,
        includeMail: input?.includeMail,
        excludeHidden: input?.excludeHidden,
        excludeDeleted: input?.excludeDeleted,
        excludedConversations: input?.excludedConversations,
        maxConversations: input?.maxConversations,
        maxPhotos: input?.maxPhotos,
        maxHighlights: input?.maxHighlights,
      }),
    ),

  /** 盲盒穿越：从真实有消息的历史日期中加权随机抽取一天并返回完整时光切片（支持对象范围过滤）。 */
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
          chatScope: chatScopeSchema.optional(),
          scope: scopeSchema.optional(),
          excludeHidden: z.boolean().optional(),
          excludeDeleted: z.boolean().optional(),
          excludedConversations: excludedConversationsSchema.optional(),
          ...accountIdentity,
        })
        .optional(),
    )
    .mutation(({ input }) =>
      requireServices(input).onThisDay.randomDay({
        excludeDateKeys: input?.excludeDateKeys,
        excludeCurrentDay: input?.excludeCurrentDay,
        includeCurrentYear: input?.includeCurrentYear,
        chatScope: input?.chatScope,
        scope: input?.scope,
        excludeHidden: input?.excludeHidden,
        excludeDeleted: input?.excludeDeleted,
        excludedConversations: input?.excludedConversations,
      }),
    ),

  /** 时光日历月历标记：按月返回每日消息量、往年同日回忆标记及多源特殊记忆点。 */
  getMonthMarks: procedure
    .input(
      z.object({
        year: z.number().int().min(1970).max(9999),
        month: z.number().int().min(1).max(12),
        scope: scopeSchema.optional(),
        chatScope: chatScopeSchema.optional(),
        excludeHidden: z.boolean().optional(),
        excludeDeleted: z.boolean().optional(),
        excludedConversations: excludedConversationsSchema.optional(),
        ...accountIdentity,
      }),
    )
    .query(({ input }) =>
      requireServices(input).onThisDay.getMonthMarks({
        year: input.year,
        month: input.month,
        scope: input.scope,
        chatScope: input.chatScope,
        excludeHidden: input.excludeHidden,
        excludeDeleted: input.excludeDeleted,
        excludedConversations: input.excludedConversations,
      }),
    ),

  /** 在线懒加载补全（QQ 空间官方那年今日、历史签名、历史头像、QQ 运动步数、可选 QQ 邮箱）。 */
  getOnlineEnrichment: procedure
    .input(
      z
        .object({
          month: z.number().int().min(1).max(12).optional(),
          day: z.number().int().min(1).max(31).optional(),
          year: z.number().int().min(1970).max(9999).optional(),
          years: z.array(z.number().int().min(1970).max(9999)).max(30).optional(),
          scope: scopeSchema.optional(),
          forceRefresh: z.boolean().optional(),
          includeQzone: z.boolean().optional(),
          includeSignatures: z.boolean().optional(),
          includeAvatars: z.boolean().optional(),
          includeSports: z.boolean().optional(),
          includeMail: z.boolean().optional(),
          ...accountIdentity,
        })
        .optional(),
    )
    .query(({ input }) =>
      requireServices(input).onThisDay.getOnlineEnrichment({
        month: input?.month,
        day: input?.day,
        year: input?.year,
        years: input?.years,
        scope: input?.scope,
        forceRefresh: input?.forceRefresh,
        includeQzone: input?.includeQzone,
        includeSignatures: input?.includeSignatures,
        includeAvatars: input?.includeAvatars,
        includeSports: input?.includeSports,
        includeMail: input?.includeMail,
      }),
    ),

  /** 账号或指定对象存在记录的北京日历年份清单。 */
  availableYears: procedure
    .input(z.object({ ...accountIdentity, scope: scopeSchema.optional() }).optional())
    .query(({ input }) => requireServices(input).onThisDay.getAvailableYears(input?.scope)),
});
