/**
 * `forwardSupplement.*` —— 合并转发手动补全独立层的 IPC 路由。
 *
 * 所有补全记录仅落盘在 WeQ 自有辅助库（`ForwardSupplementStore`），绝不写入 QQ 原库
 * `nt_msg.db`，绝不污染年度报告、发言统计或搜索索引。
 *
 * 暴露给渲染层（含 Wave 2 `ui-q4`）：
 * - `forwardSupplement.list`：按目标会话或来源转发消息 ID 查询已补全项
 * - `forwardSupplement.applySupplements`：校验来源已验证 + 本地缺口核验 + 写入 WeQ 独立补全库（支持 `dryRun` 预览与漫游窗口前置分流提示；避开 tRPC v10 保留字 `apply`）
 * - `forwardSupplement.remove`：单条撤销或按来源转发一键撤销
 * - `forwardSupplement.checkRoamingHint`：前置检查目标消息是否靠近最新水位，提示优先走在线历史补拉
 */

import { isPlaceholderForwardPeer } from '@weq/codec';
import {
  loadHiddenConversationMatcher,
  OperationError,
  type ForwardSupplementInput,
  type ForwardSupplementRecord,
  type ForwardSupplementRoamingHint,
  type ForwardSupplementUpsertResult,
  type HiddenConversationMatcher,
  type RenderElement,
} from '@weq/service';
import { z } from 'zod/v3';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';
import { requireExpectedAccount } from './account_shared';

const convKindSchema = z.enum(['group', 'c2c']);
const sanitizationLevelSchema = z.enum(['none', 'identity', 'full']);

const accountBindingSchema = z.object({
  expectedAccountUin: z.string().min(1).optional(),
  expectedAccountConfigId: z.string().min(1).optional(),
});

const decorationSchema = z
  .object({
    bubbleId: z.number().int().nonnegative(),
    fontId: z.number().int().nonnegative(),
    widgetId: z.number().int().nonnegative(),
    fontId1Raw: z.number().int().nonnegative().optional(),
    fontId2Raw: z.number().int().nonnegative().optional(),
    fontSizeRaw: z.number().int().nonnegative().optional(),
  })
  .optional();

const snapshotSchema = z.object({
  elements: z.array(z.unknown()),
  origMsgId: z.string().optional(),
  msgRandom: z.string().optional(),
  avatarEncryptedUin: z.string().optional(),
  avatarUrl: z.string().optional(),
  sanitizationNote: z.string().optional(),
  rawElements: z.array(z.unknown()).optional(),
  decoration: decorationSchema,
});

const applyItemSchema = z.object({
  msgSeq: z.union([z.string(), z.number().int().nonnegative()]).optional(),
  clientSeq: z.union([z.string(), z.number().int().nonnegative()]).optional(),
  sendTime: z.union([z.string(), z.number().int().nonnegative()]),
  sanitizationLevel: sanitizationLevelSchema,
  senderUid: z.string().optional(),
  senderUin: z.string().optional(),
  sendNick: z.string().optional(),
  sendMemberName: z.string().optional(),
  msgType: z.number().int().nonnegative().optional(),
  record: snapshotSchema,
});

const listInputSchema = accountBindingSchema
  .extend({
    kind: convKindSchema.optional(),
    convId: z.string().min(1).optional(),
    sourceForwardMsgId: z.string().min(1).optional(),
    allowHiddenSession: z.boolean().optional(),
  })
  .refine(
    (input) => Boolean(input.sourceForwardMsgId || (input.kind && input.convId)),
    '需要指定目标会话 (kind + convId) 或来源转发消息 ID (sourceForwardMsgId)。',
  );

const applyInputSchema = accountBindingSchema.extend({
  /** 必须显式确认该合并转发的来源会话已经过本地锚点核验，防止未验证/外源转发误写入补全层。 */
  sourceVerified: z.literal(true, {
    errorMap: () => ({ message: '仅允许对已完成来源会话核验的合并转发执行补全。' }),
  }),
  targetKind: convKindSchema,
  targetConvId: z.string().min(1),
  sourceForwardKind: convKindSchema,
  sourceForwardMsgId: z.string().min(1),
  sourceForwardConvId: z.string().min(1),
  /** 是否允许对隐藏会话执行补全（默认 false，服务端兜底鉴权）。 */
  allowHiddenSession: z.boolean().optional(),
  /** 可选仅演练：执行本地已有消息核验与漫游水位检查，不落盘。 */
  dryRun: z.boolean().optional(),
  items: z.array(applyItemSchema).min(1).max(500),
});

const removeInputSchema = accountBindingSchema
  .extend({
    mode: z.enum(['single', 'bySourceForward']).optional(),
    kind: convKindSchema.optional(),
    convId: z.string().min(1).optional(),
    supplementKey: z.string().min(1).optional(),
    msgSeq: z.union([z.string(), z.number().int().nonnegative()]).optional(),
    clientSeq: z.union([z.string(), z.number().int().nonnegative()]).optional(),
    sendTime: z.number().int().nonnegative().optional(),
    sourceForwardMsgId: z.string().min(1).optional(),
    allowHiddenSession: z.boolean().optional(),
  })
  .refine((input) => {
    if (input.mode === 'bySourceForward') return Boolean(input.sourceForwardMsgId);
    if (input.mode === 'single') {
      return Boolean(
        input.kind &&
          input.convId &&
          (input.supplementKey ||
            input.msgSeq !== undefined ||
            (input.clientSeq !== undefined && input.sendTime !== undefined)),
      );
    }
    return Boolean(
      input.sourceForwardMsgId ||
        (input.kind &&
          input.convId &&
          (input.supplementKey ||
            input.msgSeq !== undefined ||
            (input.clientSeq !== undefined && input.sendTime !== undefined))),
    );
  }, '请指定要撤销的单条补全键或来源转发消息 ID。');

const roamingHintInputSchema = accountBindingSchema.extend({
  kind: convKindSchema,
  convId: z.string().min(1),
  allowHiddenSession: z.boolean().optional(),
  items: z
    .array(
      z.object({
        msgSeq: z.union([z.string(), z.number().int().nonnegative()]).optional(),
        clientSeq: z.union([z.string(), z.number().int().nonnegative()]).optional(),
        sendTime: z.union([z.string(), z.number().int().nonnegative()]),
      }),
    )
    .min(1)
    .max(500),
});

async function loadHiddenMatcherForCurrentAccount(
  services: AccountServices,
): Promise<HiddenConversationMatcher | null> {
  const account = getAppContext().account;
  const hiddenSessions = account?.hiddenSessions ?? services.hiddenSessions;
  if (!hiddenSessions) return null;
  return loadHiddenConversationMatcher({
    hiddenSessions,
    uidMap: account?.uidMap,
  } as Parameters<typeof loadHiddenConversationMatcher>[0]);
}

async function assertTargetConvAllowedForHiddenSessions(
  services: AccountServices,
  kind: 'group' | 'c2c',
  convId: string,
  allowHiddenSession: boolean | undefined,
  actionLabel: string,
): Promise<void> {
  if (allowHiddenSession === true) return;
  const matcher = await loadHiddenMatcherForCurrentAccount(services);
  if (matcher?.isHidden(kind, convId)) {
    throw new OperationError(`目标会话为隐藏会话，未授权时无法${actionLabel}。`, 'expected');
  }
}

function assertValidTargetConv(kind: 'group' | 'c2c', convId: string): string {
  const trimmed = convId.trim();
  if (!trimmed) throw new OperationError('目标会话 ID 不能为空。', 'expected');
  if (kind === 'group') {
    if (isPlaceholderForwardPeer(trimmed, trimmed) || !/^[1-9]\d*$/.test(trimmed)) {
      throw new OperationError('目标群号无效或为脱敏占位值，无法执行补全。', 'expected');
    }
  } else if (isPlaceholderForwardPeer(trimmed, trimmed)) {
    throw new OperationError('目标私聊会话为脱敏占位值，无法执行补全。', 'expected');
  }
  return trimmed;
}

export interface ForwardSupplementListResult {
  items: ForwardSupplementRecord[];
}

export interface ForwardSupplementApplyResult extends ForwardSupplementUpsertResult {
  dryRun: boolean;
}

export interface ForwardSupplementRemoveResult {
  removed: number;
}

export const forwardSupplementRouter = router({
  /** 查某目标会话或某条来源合并转发已写入的补全记录。 */
  list: procedure
    .input(listInputSchema)
    .query(async ({ input }): Promise<ForwardSupplementListResult> => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const matcher =
        input.allowHiddenSession === true
          ? null
          : await loadHiddenMatcherForCurrentAccount(services);
      const store = services.forwardSupplement;
      if (input.sourceForwardMsgId) {
        let items = await store.listBySourceForward(input.sourceForwardMsgId);
        if (input.kind) items = items.filter((item) => item.kind === input.kind);
        if (input.convId) items = items.filter((item) => item.convId === input.convId);
        if (matcher) {
          items = items.filter((item) => !matcher.isHidden(item.kind, item.convId));
        }
        return { items };
      }
      if (matcher?.isHidden(input.kind!, input.convId!)) {
        return { items: [] };
      }
      const items = await store.listForConversation(input.kind!, input.convId!);
      return { items };
    }),

  /** 校验来源已验证 + 本地缺口核验（排除同步空壳）+ 写入 WeQ 独立补全库（零写 `nt_msg.db`）。 */
  applySupplements: procedure
    .input(applyInputSchema)
    .mutation(async ({ input }): Promise<ForwardSupplementApplyResult> => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const targetConvId = assertValidTargetConv(input.targetKind, input.targetConvId);
      await assertTargetConvAllowedForHiddenSessions(
        services,
        input.targetKind,
        targetConvId,
        input.allowHiddenSession,
        '执行补全',
      );
      const normalizedItems: ForwardSupplementInput[] = input.items.map((item) => ({
        kind: input.targetKind,
        convId: targetConvId,
        msgSeq: item.msgSeq,
        clientSeq: item.clientSeq,
        sendTime: item.sendTime,
        sourceForwardKind: input.sourceForwardKind,
        sourceForwardMsgId: input.sourceForwardMsgId,
        sourceForwardConvId: input.sourceForwardConvId,
        sanitizationLevel: item.sanitizationLevel,
        senderUid: item.senderUid,
        senderUin: item.senderUin,
        sendNick: item.sendNick,
        sendMemberName: item.sendMemberName,
        msgType: item.msgType,
        record: {
          ...item.record,
          elements: item.record.elements as RenderElement[],
        },
      }));
      const result = await services.forwardSupplement.upsertSupplements(normalizedItems, {
        dryRun: input.dryRun === true,
      });
      return {
        ...result,
        dryRun: input.dryRun === true,
      };
    }),

  /** 单条撤销或按来源转发一键撤销。 */
  remove: procedure
    .input(removeInputSchema)
    .mutation(async ({ input }): Promise<ForwardSupplementRemoveResult> => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const store = services.forwardSupplement;
      const bySource =
        input.mode === 'bySourceForward' ||
        (input.mode === undefined &&
          Boolean(input.sourceForwardMsgId) &&
          !input.supplementKey &&
          input.msgSeq === undefined &&
          input.clientSeq === undefined);
      if (bySource) {
        if (input.allowHiddenSession !== true) {
          const matcher = await loadHiddenMatcherForCurrentAccount(services);
          if (matcher) {
            const existing = await store.listBySourceForward(input.sourceForwardMsgId!);
            if (existing.some((item) => matcher.isHidden(item.kind, item.convId))) {
              throw new OperationError(
                '该来源包含隐藏会话的补全记录，未授权时无法撤销。',
                'expected',
              );
            }
          }
        }
        const removed = await store.removeBySourceForward(input.sourceForwardMsgId!);
        return { removed };
      }
      await assertTargetConvAllowedForHiddenSessions(
        services,
        input.kind!,
        input.convId!,
        input.allowHiddenSession,
        '撤销补全',
      );
      const removed = await store.removeSupplement(input.kind!, input.convId!, {
        supplementKey: input.supplementKey,
        msgSeq: input.msgSeq,
        clientSeq: input.clientSeq,
        sendTime: input.sendTime,
      });
      return { removed };
    }),

  /** 前置分流检查：判断待补全消息是否靠近会话最新水位，决定是否提醒优先在线历史补拉。 */
  checkRoamingHint: procedure
    .input(roamingHintInputSchema)
    .query(async ({ input }): Promise<ForwardSupplementRoamingHint> => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const convId = assertValidTargetConv(input.kind, input.convId);
      await assertTargetConvAllowedForHiddenSessions(
        services,
        input.kind,
        convId,
        input.allowHiddenSession,
        '查询补全提示',
      );
      return services.forwardSupplement.checkRoamingHint(input.kind, convId, input.items);
    }),
});

export type ForwardSupplementRouter = typeof forwardSupplementRouter;
