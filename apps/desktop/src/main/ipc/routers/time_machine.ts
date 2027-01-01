/**
 * 「时光机」(Time Machine) 全局只读历史模拟 tRPC 子路由。
 *
 * 挂载路径：`trpc.account.timeMachine.*`（由 `@integrator` 在 `account.ts` 注册）。
 * 全部为严格只读 `.query` 过程，绝不触发任何写库、已读同步、草稿写入或发送行为。
 */

import { OperationError } from '@weq/service';
import type { TimeMachineService } from '../../../../../../packages/service/src/account/time_machine';
import { z } from 'zod/v3';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';

const accountIdentity = {
  expectedAccountUin: z.string().min(1).optional(),
  expectedAccountConfigId: z.string().min(1).optional(),
};

const dateKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式需为 YYYY-MM-DD');
const asOfSecSchema = z.number().int().min(0).max(253_402_272_000);
const convKindSchema = z.enum(['c2c', 'group', 'dataline']);
const convListSchema = z.array(z.string().min(1).max(160)).max(2000).optional();

type ServicesWithTimeMachine = AccountServices & { timeMachine?: TimeMachineService };

function requireTimeMachine(expected?: {
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}): TimeMachineService {
  const context = getAppContext();
  const services = context.services as ServicesWithTimeMachine | null;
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
    throw new OperationError('账号已切换，已停止读取时光机。', 'expected');
  }
  if (
    expected?.expectedAccountConfigId &&
    services.accountConfig.getRecord()?.configId !== expected.expectedAccountConfigId
  ) {
    throw new OperationError('账号数据源已切换，已停止读取时光机。', 'expected');
  }
  if (!services.timeMachine) {
    throw new OperationError('当前账号会话尚未启用时光机服务。', 'expected');
  }
  return services.timeMachine;
}

export const timeMachineRouter = router({
  /** 截至指定 unix 秒（闭区间）的全局会话快照与当日消息计数。 */
  listConversationsAsOf: procedure
    .input(
      z.object({
        asOfSec: asOfSecSchema,
        limit: z.number().int().min(1).max(500).optional(),
        includeDataline: z.boolean().optional(),
        hiddenConvs: convListSchema,
        deletedConvs: convListSchema,
        ...accountIdentity,
      }),
    )
    .query(({ input }) =>
      requireTimeMachine(input).listConversationsAsOf({
        asOfSec: input.asOfSec,
        limit: input.limit,
        includeDataline: input.includeDataline,
        hiddenConvs: input.hiddenConvs,
        deletedConvs: input.deletedConvs,
      }),
    ),

  /** 某北京自然日 24 小时事件时间轴 + 00:00 前基准会话快照（支持前端零查询内存拖动与回放）。 */
  getDayTimeline: procedure
    .input(
      z.object({
        dateKey: dateKeySchema,
        baseLimit: z.number().int().min(1).max(500).optional(),
        maxEvents: z.number().int().min(1).max(10_000).optional(),
        includeDataline: z.boolean().optional(),
        hiddenConvs: convListSchema,
        deletedConvs: convListSchema,
        ...accountIdentity,
      }),
    )
    .query(({ input }) =>
      requireTimeMachine(input).getDayTimeline({
        dateKey: input.dateKey,
        baseLimit: input.baseLimit,
        maxEvents: input.maxEvents,
        includeDataline: input.includeDataline,
        hiddenConvs: input.hiddenConvs,
        deletedConvs: input.deletedConvs,
      }),
    ),

  /** 单会话严格截至 asOfSec 的只读分页聊天记录（旧 → 新，兼容 WeQ 消息渲染元素）。 */
  getMessagesAsOf: procedure
    .input(
      z.object({
        kind: convKindSchema,
        conv: z.string().min(1).max(160),
        asOfSec: asOfSecSchema,
        beforeSendTime: asOfSecSchema.optional(),
        beforeMsgId: z
          .string()
          .regex(/^-?\d{1,20}$/)
          .optional(),
        limit: z.number().int().min(1).max(200).optional(),
        ...accountIdentity,
      }),
    )
    .query(({ input }) =>
      requireTimeMachine(input).getMessagesAsOf({
        kind: input.kind,
        conv: input.conv,
        asOfSec: input.asOfSec,
        beforeSendTime: input.beforeSendTime,
        beforeMsgId: input.beforeMsgId,
        limit: input.limit,
      }),
    ),

  /** 严格截至 asOfSec 的本地收藏条目（最新优先）。 */
  getCollectionsAsOf: procedure
    .input(
      z.object({
        asOfSec: asOfSecSchema,
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).max(5000).optional(),
        ...accountIdentity,
      }),
    )
    .query(({ input }) =>
      requireTimeMachine(input).getCollectionsAsOf({
        asOfSec: input.asOfSec,
        limit: input.limit,
        offset: input.offset,
      }),
    ),

  /** 本人或联系人在 asOfSec 的历史资料快照（本地优先 + 本人时间线在线懒缓存，诚实标注保真度）。 */
  getProfileSnapshotAsOf: procedure
    .input(
      z.object({
        asOfSec: asOfSecSchema,
        targetUin: z
          .string()
          .regex(/^[1-9]\d{0,19}$/)
          .optional(),
        targetUid: z.string().min(1).max(160).optional(),
        allowOnlineCache: z.boolean().optional(),
        ...accountIdentity,
      }),
    )
    .query(({ input }) =>
      requireTimeMachine(input).getProfileSnapshotAsOf({
        asOfSec: input.asOfSec,
        targetUin: input.targetUin,
        targetUid: input.targetUid,
        allowOnlineCache: input.allowOnlineCache,
      }),
    ),

  /** 指定北京日期的 QQ 空间动态（本地缓存优先；在线时按需走那年今日或受限翻页）。 */
  getQzoneAsOf: procedure
    .input(
      z.object({
        dateKey: dateKeySchema,
        allowOnline: z.boolean().optional(),
        maxPages: z.number().int().min(1).max(20).optional(),
        ...accountIdentity,
      }),
    )
    .query(({ input }) =>
      requireTimeMachine(input).getQzoneAsOf({
        dateKey: input.dateKey,
        allowOnline: input.allowOnline,
        maxPages: input.maxPages,
      }),
    ),
});
