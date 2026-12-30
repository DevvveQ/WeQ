/**
 * `forwardSource.*` —— Q4 合并转发来源会话识别、省略上下文与本地差异比对的独立只读 IPC 路由。
 *
 * 严格约束：
 * - 100% 只读离线查询，零写入 QQ 数据库，零联网查未知群号。
 * - 不侵入同步 `account.getForwardMessages` 路径；所有 Q4 能力通过本路由按需异步调用。
 * - 透传 tRPC `ctx.signal` (`AbortSignal`)，关窗/切号即时取消。
 * - 暴露四个只读 query 过程：
 *   - `forwardSource.resolve`
 *   - `forwardSource.omittedSummary`
 *   - `forwardSource.omittedPage`
 *   - `forwardSource.compareLocal`
 */

import type {
  CompareForwardWithLocalResult,
  FetchedForwardRecord,
  ForwardSourceResolution,
  OmittedContextPageResult,
  OmittedContextSummaryResult,
} from '@weq/service';
import { z } from 'zod/v3';
import { procedure, router } from '../trpc';
import { withAccountRead } from './account_shared';

const convKindSchema = z.enum(['group', 'c2c']);
const forwardCacheKindSchema = z.enum(['group', 'c2c', 'aiAssistant']);

const accountBindingSchema = z.object({
  expectedAccountUin: z.string().min(1).optional(),
  expectedAccountConfigId: z.string().min(1).optional(),
});

const subPathSchema = z.array(z.number().int().nonnegative()).max(16).optional();

const resolveInputSchema = accountBindingSchema
  .extend({
    /** 本地 40900 消息表种类（与 `msgId` 搭配；若为在线转发可传 `resId` 读内存快照）。 */
    kind: forwardCacheKindSchema.optional(),
    /** 本地合并转发外层消息 ID（`40001`）。 */
    msgId: z.string().min(1).optional(),
    /** 嵌套合并转发下钻路径（可选）。 */
    subPath: subPathSchema,
    /** 在线转发的 resId（仅读取已在内存中的快照，绝不触发网络请求）。 */
    resId: z.string().min(1).optional(),
    /** 外层所在会话 ID（群号或私聊 uid，用于判定 `isSameConversation`）。 */
    outerConvId: z.string().min(1).optional(),
    /** 是否允许将已删消息作为可跳转锚点（默认 false）。 */
    showDeletedMessages: z.boolean().optional(),
    /** 是否允许暴露/跳转隐藏会话（默认 false）。 */
    allowHiddenSession: z.boolean().optional(),
  })
  .refine(
    (input) => Boolean((input.kind && input.msgId) || input.resId),
    '需要指定本地合并转发消息 (kind + msgId) 或已缓存的 resId。',
  );

const omittedSummaryInputSchema = accountBindingSchema
  .extend({
    sourceKind: convKindSchema,
    sourceConvId: z.string().min(1),
    forwardKind: forwardCacheKindSchema.optional(),
    forwardMsgId: z.string().min(1).optional(),
    subPath: subPathSchema,
    resId: z.string().min(1).optional(),
    showDeletedMessages: z.boolean().optional(),
    allowHiddenSession: z.boolean().optional(),
    includeBoundaries: z.boolean().optional(),
  })
  .refine(
    (input) => Boolean((input.forwardKind && input.forwardMsgId) || input.resId),
    '需要指定合并转发定位 (forwardKind + forwardMsgId) 或已缓存的 resId。',
  );

const omittedRangeSchema = z.object({
  afterSeq: z.string().regex(/^\d+$/).optional(),
  beforeSeq: z.string().regex(/^\d+$/).optional(),
  minSendTime: z.string().regex(/^\d+$/).optional(),
  minMsgId: z
    .string()
    .regex(/^-?\d+$/)
    .optional(),
  maxSendTime: z.string().regex(/^\d+$/).optional(),
  maxMsgId: z
    .string()
    .regex(/^-?\d+$/)
    .optional(),
});

const omittedCursorSchema = z.object({
  msgSeq: z.string().regex(/^\d+$/).optional(),
  sendTime: z.string().regex(/^\d+$/),
  msgId: z.string().regex(/^-?\d+$/),
});

const omittedPageInputSchema = accountBindingSchema.extend({
  sourceKind: convKindSchema,
  sourceConvId: z.string().min(1),
  position: z.enum(['before-head', 'between', 'after-tail']),
  range: omittedRangeSchema,
  excludeMsgIds: z
    .array(z.string().regex(/^-?\d+$/))
    .max(2000)
    .optional(),
  cursor: omittedCursorSchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
  showDeletedMessages: z.boolean().optional(),
  allowHiddenSession: z.boolean().optional(),
});

const compareLocalInputSchema = accountBindingSchema
  .extend({
    sourceKind: convKindSchema.optional(),
    sourceConvId: z.string().min(1).optional(),
    forwardKind: forwardCacheKindSchema.optional(),
    forwardMsgId: z.string().min(1).optional(),
    subPath: subPathSchema,
    resId: z.string().min(1).optional(),
    showDeletedMessages: z.boolean().optional(),
    allowHiddenSession: z.boolean().optional(),
  })
  .refine(
    (input) => Boolean((input.forwardKind && input.forwardMsgId) || input.resId),
    '需要指定合并转发定位 (forwardKind + forwardMsgId) 或已缓存的 resId。',
  );

function resolveCachedRemoteRecords(
  forwardMsgs: { getCachedSnapshot(resId: string): FetchedForwardRecord[] | undefined },
  resId?: string,
): FetchedForwardRecord[] | undefined {
  if (!resId) return undefined;
  return forwardMsgs.getCachedSnapshot(resId);
}

export const forwardSourceRouter = router({
  /** Q4 来源会话识别（直接元数据 + 合成短路 + 三级索引只读匹配 + LRU + AbortSignal）。 */
  resolve: procedure.input(resolveInputSchema).query(
    ({ input, ctx }): Promise<ForwardSourceResolution> =>
      withAccountRead(input, async (services) => {
        if (input.kind && input.msgId && /^\d+$/.test(input.msgId)) {
          const resolution = await services.forwardSource.resolveByMessage({
            kind: input.kind,
            msgId: input.msgId,
            subPath: input.subPath,
            outerConvId: input.outerConvId,
            showDeletedMessages: input.showDeletedMessages,
            allowHiddenSession: input.allowHiddenSession,
            signal: ctx.signal,
          });
          if (resolution.status !== 'unmatched' || resolution.syntheticReason || !input.resId) {
            return resolution;
          }
        }
        const remoteRecords = resolveCachedRemoteRecords(services.forwardMsgs, input.resId);
        if (!remoteRecords || remoteRecords.length === 0) {
          return { status: 'unmatched' };
        }
        return services.forwardSource.resolveRecords({
          records: remoteRecords,
          outerKind: input.kind,
          outerConvId: input.outerConvId,
          cacheKey: `remote:${input.resId}:outer=${input.outerConvId ?? ''}:del=${input.showDeletedMessages ? 1 : 0}:hid=${input.allowHiddenSession ? 1 : 0}`,
          showDeletedMessages: input.showDeletedMessages,
          allowHiddenSession: input.allowHiddenSession,
          signal: ctx.signal,
        });
      }),
  ),

  /** Q4 延伸能力 #1：汇总转发相邻消息间（及段首/段尾）的省略本地正文条数与本地缺失消息列表。 */
  omittedSummary: procedure.input(omittedSummaryInputSchema).query(
    ({ input, ctx }): Promise<OmittedContextSummaryResult> =>
      withAccountRead(input, async (services) => {
        const hasLocal = Boolean(
          input.forwardKind && input.forwardMsgId && /^\d+$/.test(input.forwardMsgId),
        );
        if (hasLocal) {
          const summary = await services.forwardContext.getOmittedContextSummary({
            sourceKind: input.sourceKind,
            sourceConvId: input.sourceConvId,
            forwardKind: input.forwardKind,
            forwardMsgId: input.forwardMsgId,
            subPath: input.subPath,
            showDeletedMessages: input.showDeletedMessages,
            allowHiddenSession: input.allowHiddenSession,
            includeBoundaries: input.includeBoundaries,
            signal: ctx.signal,
          });
          if (
            summary.hiddenBlocked ||
            summary.alignedNodes.length > 0 ||
            summary.missingLocalNodes.length > 0 ||
            !input.resId
          ) {
            return summary;
          }
        }
        const remoteRecords = resolveCachedRemoteRecords(services.forwardMsgs, input.resId);
        return services.forwardContext.getOmittedContextSummary({
          sourceKind: input.sourceKind,
          sourceConvId: input.sourceConvId,
          records: remoteRecords ?? [],
          showDeletedMessages: input.showDeletedMessages,
          allowHiddenSession: input.allowHiddenSession,
          includeBoundaries: input.includeBoundaries,
          signal: ctx.signal,
        });
      }),
  ),

  /** Q4 延伸能力 #1：按 LIMIT 20 增量拉取并渲染本地省略上下文消息（明确标 `isOmittedContext: true`）。 */
  omittedPage: procedure.input(omittedPageInputSchema).query(
    ({ input, ctx }): Promise<OmittedContextPageResult> =>
      withAccountRead(input, (services) =>
        services.forwardContext.fetchOmittedContextPage({
          sourceKind: input.sourceKind,
          sourceConvId: input.sourceConvId,
          position: input.position,
          range: input.range,
          excludeMsgIds: input.excludeMsgIds,
          cursor: input.cursor,
          limit: input.limit,
          showDeletedMessages: input.showDeletedMessages,
          allowHiddenSession: input.allowHiddenSession,
          signal: ctx.signal,
        }),
      ),
  ),

  /** Q4 延伸能力 #2：将合并转发与已验来源会话本地记录（及防撤回原稿）做客观差异比对。 */
  compareLocal: procedure.input(compareLocalInputSchema).query(
    ({ input, ctx }): Promise<CompareForwardWithLocalResult> =>
      withAccountRead(input, async (services) => {
        const hasLocal = Boolean(
          input.forwardKind && input.forwardMsgId && /^\d+$/.test(input.forwardMsgId),
        );
        if (hasLocal) {
          const result = await services.forwardDiff.compareWithLocal({
            sourceKind: input.sourceKind,
            sourceConvId: input.sourceConvId,
            forwardKind: input.forwardKind,
            forwardMsgId: input.forwardMsgId,
            subPath: input.subPath,
            showDeletedMessages: input.showDeletedMessages,
            allowHiddenSession: input.allowHiddenSession,
            signal: ctx.signal,
          });
          if (result.hiddenBlocked || result.totalNodes > 0 || !input.resId) {
            return result;
          }
        }
        const remoteRecords = resolveCachedRemoteRecords(services.forwardMsgs, input.resId);
        return services.forwardDiff.compareWithLocal({
          sourceKind: input.sourceKind,
          sourceConvId: input.sourceConvId,
          records: remoteRecords ?? [],
          showDeletedMessages: input.showDeletedMessages,
          allowHiddenSession: input.allowHiddenSession,
          signal: ctx.signal,
        });
      }),
  ),
});

export type ForwardSourceRouter = typeof forwardSourceRouter;
