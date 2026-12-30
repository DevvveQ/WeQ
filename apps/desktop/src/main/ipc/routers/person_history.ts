import { z } from 'zod/v3';
import { historyFilterInput, historyTargetInput } from '../../../shared/person_history';
import { historyStore, historySummary } from '../../person_history';
import { manageHistoryTask } from '../../person_history_tasks';
import type { AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';
import { c2cMsgToWire, groupMsgToWire } from '../serde';
import { finalizeMessageWires } from '../message_wire_enrichment';
import { exportAccountBindingInput } from './export_save';

const base = exportAccountBindingInput.required().extend({ target: historyTargetInput });
const selected = base.extend({ filter: historyFilterInput });
const offset = z.number().int().nonnegative().default(0);
export function personHistoryRouter(
  requireExpectedAccount: (uin: string, config: string) => AccountServices,
) {
  function current(input: z.infer<typeof base>) {
    return requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  }
  function selection(input: z.infer<typeof selected>) {
    return {
      target: input.target,
      filter: input.filter,
      hidden: current(input).msgs.hiddenNativeMessageIds(),
    };
  }
  return router({
    control: procedure
      .input(
        base.extend({
          action: z.enum(['start', 'restart', 'pause', 'background', 'close']),
          pageId: z.string().uuid().optional(),
        }),
      )
      .mutation(({ input }) =>
        manageHistoryTask(current(input), input.target, input.action, input.pageId),
      ),
    summary: procedure
      .input(base.extend({ recent: z.boolean(), confirmed: z.boolean() }))
      .query(async ({ input }) => {
        // 先读任务状态，扫描在汇总途中完成时，下一次轮询会取到最后一批。
        const task = manageHistoryTask(current(input), input.target, 'status');
        const data = await historySummary(
          current(input),
          input.target,
          input.recent,
          input.confirmed,
        );
        current(input);
        return { ...data, task };
      }),
    periods: procedure
      .input(selected.extend({ offset }))
      .query(({ input }) =>
        historyStore(current(input)).call('periods', selection(input), input.offset),
      ),
    conversations: procedure
      .input(selected)
      .query(({ input }) => historyStore(current(input)).call('conversations', selection(input))),
    preview: procedure
      .input(
        selected.extend({
          kind: z.enum(['group', 'c2c']),
          conv: z.string().min(1).max(128),
          offset: z.number().int().nonnegative().optional(),
          anchor: z
            .object({
              time: z.number().int(),
              id: z.string().min(1).max(32),
            })
            .optional(),
        }),
      )
      .query(async ({ input }) => {
        const { kind, conv } = input;
        const services = current(input);
        const sel = selection(input);
        const store = historyStore(services);
        const { rows: points, offset: pageOffset } = await store.call(
          'messageWindow',
          sel,
          kind,
          conv,
          input.offset ?? 0,
          input.offset === undefined ? input.anchor : undefined,
        );
        const ids = points
          .slice(0, 50)
          .reverse()
          .map((p) => BigInt(p.id));
        const rows = await services.msgs.readHistoryRecordBodies(kind, conv, ids);
        current(input);
        const hiddenIds = services.msgs.getHiddenDeletedMsgIds(kind, conv);
        const hidden = new Set(hiddenIds);
        const byId = new Map(
          rows.flatMap((row) => {
            if ('targetGroupCode' in row)
              return kind === 'group' && row.targetGroupCode === conv
                ? [[String(row.msgId), groupMsgToWire(row)] as const]
                : [];
            return kind === 'c2c' && row.targetUid === conv
              ? [[String(row.msgId), c2cMsgToWire(row)] as const]
              : [];
          }),
        );
        const items = ids.flatMap((id) => {
          const wire = byId.get(String(id));
          return wire && !hidden.has(wire.msgId) && wire.senderUid === input.target.uid
            ? [wire]
            : [];
        });
        return {
          mode: 'qq' as const,
          items: await finalizeMessageWires(services, kind, conv, items),
          deletedIds: services.msgs.getDeletedMsgIds(kind, conv),
          hiddenIds,
          hasMore: points.length > 50,
          hasNewer: pageOffset > 0,
          nextCursor: points.length > 50 ? { offset: pageOffset + 50 } : null,
        };
      }),
  });
}
