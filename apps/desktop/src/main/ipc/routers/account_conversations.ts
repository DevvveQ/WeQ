/**
 * 账号会话列表子路由：最近会话、置顶、隐藏/删除会话、草稿、官方号/服务号/小Q 助手与导出会话目录。
 *
 * 展开合并至 `accountRouter`，保持对外 tRPC 路由路径 100% 兼容。
 */

import { classifyChatType } from '@weq/codec';
import { measureDatabaseStartup, withDatabasePriority } from '@weq/db';
import { plainContentText } from '@weq/service/message-plain-text';
import { z } from 'zod/v3';
import { dbEventBus, getAppContext } from '../../context/app_context';
import type { MessageDbNotice } from '../../../shared/message_read';
import { withMessageBubbles } from '../message_bubbles';
import {
  aiAssistantMessageToWire,
  aiAssistantSessionToWire,
  c2cMsgToWire,
  deletedSessionToWire,
  elementsFromEditable,
  elementsToEditable,
  guildDirectMsgToWire,
  hiddenSessionToWire,
  officialAccountSummaryToWire,
  recentContactTopToWire,
  recentContactToWire,
  serviceAccountSummaryToWire,
} from '../serde';
import { procedure } from '../trpc';
import {
  currentDraftState,
  directoryProcedure,
  directoryReadPositions,
  directoryUnread,
  exportAccountBindingInput,
  requireExpectedAccount,
  requireServices,
  withAccountRead,
} from './account_shared';
import { trustSharedDraftMedia } from './client_state';

function conversationCountKind(chatType: string | number): 'group' | 'dataline' | 'c2c' {
  const kind = classifyChatType(chatType);
  if (kind === 'group') return 'group';
  if (kind === 'dataline') return 'dataline';
  return 'c2c';
}

async function countConversationMessages(
  contacts: ReadonlyArray<{ chatType: string | number; targetUid: string }>,
): Promise<Record<string, number>> {
  const groupCodes = contacts
    .filter((c) => conversationCountKind(c.chatType) === 'group')
    .map((c) => c.targetUid);
  const c2cUids = contacts
    .filter((c) => conversationCountKind(c.chatType) === 'c2c')
    .map((c) => c.targetUid);
  const datalineUids = contacts
    .filter((c) => conversationCountKind(c.chatType) === 'dataline')
    .map((c) => c.targetUid);

  const account = getAppContext().account;
  async function countBatches(
    ids: string[],
    fetch: (batch: string[]) => Promise<Record<string, number>>,
  ) {
    const counts: Record<string, number> = {};
    for (let offset = 0; offset < ids.length; offset += 500) {
      Object.assign(counts, await fetch(ids.slice(offset, offset + 500)));
    }
    return counts;
  }
  const [groupCounts, c2cCounts, datalineCounts] = await Promise.all([
    countBatches(
      groupCodes,
      (batch) => account?.groupMsgs.countByGroups(batch) ?? Promise.resolve({}),
    ),
    countBatches(c2cUids, (batch) => account?.c2cMsgs.countByUids(batch) ?? Promise.resolve({})),
    countBatches(
      datalineUids,
      (batch) => account?.datalineMsgs.countByUids(batch) ?? Promise.resolve({}),
    ),
  ]);

  const result: Record<string, number> = {};
  for (const c of contacts) {
    const kind = conversationCountKind(c.chatType);
    const count =
      kind === 'group'
        ? (groupCounts[c.targetUid] ?? 0)
        : kind === 'dataline'
          ? (datalineCounts[c.targetUid] ?? 0)
          : (c2cCounts[c.targetUid] ?? 0);
    result[`${kind}:${c.targetUid}`] = count;
  }
  return result;
}

export const accountConversationProcedures = {
  /**
   * Recent conversations (recent_contact_v3_table), newest first, paginated.
   * Official (103) / service (118) rows are excluded before the limit.
   */
  listRecentContacts: procedure
    .input(
      z
        .object({
          limit: z.union([z.literal(-1), z.number().int().min(1).max(500)]).default(200),
          cursor: z.number().int().min(0).default(0),
          summaryOnly: z.boolean().optional(),
        })
        .merge(exportAccountBindingInput)
        .default({}),
    )
    .query(({ input }) =>
      withAccountRead(input, async (services) => {
        const svc = services.recentContacts;
        // 103 = 公众号, 118 = 服务号 (see @weq/codec chat_kind).
        const excludeChatTypes = [103, 118];
        const [items, total] = await measureDatabaseStartup('recentContacts', () =>
          withDatabasePriority(input.cursor > 0 ? 'background' : 'interactive', () =>
            Promise.all([
              svc.getRecentContact(input.limit, input.cursor, {
                excludeChatTypes,
                ...(input.summaryOnly ? { summaryOnly: true } : {}),
              }),
              svc.countRecentContact({ excludeChatTypes }),
            ]),
          ),
        );
        const next = input.cursor + items.length < total ? input.cursor + items.length : undefined;
        return {
          items: items.map((item) => {
            const wire = recentContactToWire(item);
            if (input.summaryOnly) wire.previewDeferred = true;
            return wire;
          }),
          total,
          nextCursor: next,
        };
      }),
    ),

  /** 可见旧会话与实时变更的摘要，按目标批量读取，不受最新页大小限制。 */
  listRecentContactTargets: procedure
    .input(
      z
        .object({
          targetUids: z.array(z.string().min(1).max(256)).max(256),
          includeSentPreview: z.boolean().optional(),
        })
        .merge(exportAccountBindingInput),
    )
    .query(({ input }) =>
      withAccountRead(input, async (services) => {
        const rows = await withDatabasePriority('interactive', () =>
          input.includeSentPreview
            ? services.recentContacts.readPreviewTargets(input.targetUids)
            : services.recentContacts.getByTargetUids(input.targetUids),
        );
        return rows.map(recentContactToWire);
      }),
    ),

  /** 置顶会话（recent_contact_top_table），最近置顶的在前。 */
  listTopContacts: procedure.input(exportAccountBindingInput.optional()).query(({ input }) =>
    withAccountRead(input, async (services) => {
      const tops = await services.recentContacts.getTopContacts();
      return tops.map(recentContactTopToWire);
    }),
  ),

  /** 隐藏会话（hidden_session_storage_table_v1）。 */
  listHiddenSessions: directoryProcedure.query(() =>
    withAccountRead(undefined, async (services) => {
      const hidden = await services.hiddenSessions.listHiddenSessions();
      return Promise.all(
        hidden.map(async (row) => ({
          ...hiddenSessionToWire(row),
          unreadCount: row.resolvable
            ? await services.unreadInfo.directoryUnreadCount(
                classifyChatType(row.chatType) === 'group' ? 2 : 1,
                row.targetUid,
                row.latestSeq,
              )
            : 0,
        })),
      );
    }),
  ),

  /** 会话草稿（draft_storage_table_v1）—— 整表读。 */
  listDrafts: procedure.input(exportAccountBindingInput.optional()).query(async ({ input }) => {
    const drafts = await withAccountRead(input, (services) => services.drafts.listDrafts());
    if (!drafts.length) return [];
    const state = currentDraftState();
    return drafts.map((d) => {
      const elements = elementsToEditable(d.elements);
      state.relocateDraftImages(elements);
      trustSharedDraftMedia(elements);
      return {
        storageKey: d.storageKey,
        chatType: d.chatType,
        targetUid: d.targetUid,
        sendTime: d.sendTime.toString(),
        elements,
        version: state.observeDraft(
          `chat:${d.chatType === 2 ? 'group' : 'c2c'}:${d.targetUid}`,
          elements,
        ).version,
      };
    });
  }),

  /** 有草稿的会话 → 草稿时间（`recent_contact_v3_table."41108"`，unix 秒）。 */
  listConversationDraftTimes: procedure
    .input(exportAccountBindingInput.optional())
    .query(({ input }) =>
      withAccountRead(input, async (services) => {
        const map = await services.recentContacts.listDraftTimes();
        return [...map].map(([targetUid, draftTime]) => ({
          targetUid,
          draftTime: draftTime.toString(),
        }));
      }),
    ),

  /** 写/清一份草稿（空 elements 表示清掉该会话的草稿）。 */
  saveDraft: procedure
    .input(
      z.object({
        kind: z.enum(['c2c', 'group']),
        targetUid: z.string().min(1),
        elements: z.array(z.any()),
        expectedVersion: z.string().nullable().optional(),
        expectedAccountUin: z.string().optional(),
        expectedAccountConfigId: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      let expectedBody: Uint8Array | null = null;
      let written = false;
      const write = async () => {
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
        written = await services.drafts.compareAndSave(
          {
            kind: input.kind,
            targetUid: input.targetUid,
            elements: elementsFromEditable(input.elements),
          },
          expectedBody,
        );
        return written;
      };
      const state = currentDraftState();
      const key = `chat:${input.kind}:${input.targetUid}`;
      const read = async () => {
        const snapshot = await services.drafts.snapshot(input.kind, input.targetUid);
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
        expectedBody = snapshot.body;
        const row = snapshot.draft;
        if (snapshot.exists && !row) throw new Error('QQ 草稿原行无法解析，已保留原件');
        const elements = row ? elementsToEditable(row.elements) : null;
        state.relocateDraftImages(elements);
        return elements;
      };
      const saved = await state.saveExternalDraft(
        key,
        input.elements.length ? input.elements : null,
        input.expectedVersion ?? null,
        read,
        write,
      );
      if (written && saved.ok && getAppContext().services === services)
        dbEventBus.emit('changed', {
          at: Date.now(),
          draftChanged: true,
        } satisfies MessageDbNotice);
      return saved;
    }),

  /** 删除的会话（recent_contact_delete_storage）。 */
  listDeletedSessions: directoryProcedure.query(() =>
    withAccountRead(undefined, async (services) => {
      const deleted = await services.deletedSessions.listDeletedSessions();
      return Promise.all(
        deleted.map(async (row) => ({
          ...deletedSessionToWire(row),
          unreadCount: row.resolvable
            ? await services.unreadInfo.directoryUnreadCount(
                row.chatType,
                row.targetUid,
                row.latestSeq,
              )
            : 0,
        })),
      );
    }),
  ),

  /** 官方号会话列表（chatType=103），保留全部消息类型的预览。 */
  listOfficialAccounts: procedure.query(async () => {
    const service = requireServices().officialAccount;
    const readState = currentDraftState();
    const summaries = await service.listAccounts();
    const reads = directoryReadPositions(
      readState,
      'official',
      Object.fromEntries(
        summaries.map((row) => [`official:${row.peerUid}`, row.latestReadPosition]),
      ),
    );
    return Promise.all(
      summaries.map(async (row) => ({
        ...officialAccountSummaryToWire(row),
        ...(await directoryUnread(
          reads,
          `official:${row.peerUid}`,
          row.latestReadPosition,
          (after) => service.countUnread(row.peerUid, after),
        )),
      })),
    );
  }),

  /** 服务号会话列表（chatType=118，service_assistant_contact 表）。 */
  listServiceAccounts: procedure.query(async () => {
    const service = requireServices().serviceAccount;
    const readState = currentDraftState();
    const summaries = await service.listAccounts();
    const reads = directoryReadPositions(
      readState,
      'service',
      Object.fromEntries(summaries.map((row) => [`service:${row.appId}`, row.latestReadPosition])),
    );
    return Promise.all(
      summaries.map(async (row) => ({
        ...serviceAccountSummaryToWire(row),
        ...(await directoryUnread(reads, `service:${row.appId}`, row.latestReadPosition, (after) =>
          service.countUnread(row.appId, after),
        )),
      })),
    );
  }),

  readonlyConversationPage: procedure
    .input(
      z.object({
        ...exportAccountBindingInput.shape,
        direction: z.enum(['older', 'newer']).optional(),
        target: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('official'), peerUid: z.string().min(1) }),
          z.object({ kind: z.literal('service'), appId: z.string().regex(/^\d+$/) }),
        ]),
        cursor: z
          .object({
            msgSeq: z.string().regex(/^-?\d+$/),
            sendTime: z.string().regex(/^-?\d+$/),
            msgId: z.string().regex(/^-?\d+$/),
          })
          .optional(),
        anchorId: z
          .string()
          .regex(/^-?\d+$/)
          .optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const page =
        input.target.kind === 'official'
          ? await services.officialAccount.listMessages(input.target.peerUid, input)
          : await services.serviceAccount.listMessages(input.target.appId, input);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换');
      return {
        ...page,
        items: withMessageBubbles(page.items.map(c2cMsgToWire), services.dressInstall),
      };
    }),

  searchReadonlyConversation: procedure
    .input(
      z.object({
        ...exportAccountBindingInput.shape,
        target: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('official'), peerUid: z.string().min(1) }),
          z.object({ kind: z.literal('service'), appId: z.string().regex(/^\d+$/) }),
          z.object({ kind: z.literal('guild'), nodeId: z.string().min(1) }),
        ]),
        keyword: z.string().trim().min(1),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(30),
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const needle = input.keyword.toLocaleLowerCase();
      const hits: Array<{ msgId: string; msgSeq: string; sendTime: string; elements: unknown[] }> =
        [];
      let cursor: { msgSeq: string; sendTime: string; msgId: string } | undefined;
      let guildCursor: Parameters<typeof services.guildDirect.getStablePage>[1];
      for (;;) {
        if (
          requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services
        )
          throw new Error('账号数据源已切换');
        if (input.target.kind === 'guild') {
          const page = await services.guildDirect.getStablePage(
            input.target.nodeId,
            guildCursor,
            200,
          );
          for (const row of page.items) {
            const wire = guildDirectMsgToWire(row);
            if (plainContentText(row.elements).toLocaleLowerCase().includes(needle))
              hits.push(wire);
          }
          guildCursor = page.cursor ?? undefined;
          if (!page.cursor) break;
        } else {
          const page =
            input.target.kind === 'official'
              ? await services.officialAccount.listMessages(input.target.peerUid, {
                  cursor,
                  limit: 200,
                })
              : await services.serviceAccount.listMessages(input.target.appId, {
                  cursor,
                  limit: 200,
                });
          for (const row of page.items) {
            const wire = c2cMsgToWire(row);
            if (plainContentText(row.elements).toLocaleLowerCase().includes(needle))
              hits.push(wire);
          }
          cursor = page.nextCursor ?? undefined;
          if (!page.hasMore) break;
        }
        if (hits.length > input.offset + input.limit) break;
      }
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换');
      return {
        items: hits.slice(input.offset, input.offset + input.limit),
        hasMore: hits.length > input.offset + input.limit,
      };
    }),

  /** AI 助手（小Q，chatType 45）会话列表。 */
  listAiAssistantSessions: procedure.query(async () => {
    const service = requireServices().aiAssistant;
    const sessions = await service.listSessions();
    return sessions.map(aiAssistantSessionToWire);
  }),

  /** 一个 AI 会话的完整消息。 */
  listAiAssistantMessages: procedure
    .input(
      z.object({
        sessionId: z.string().min(1),
        ...exportAccountBindingInput.shape,
      }),
    )
    .query(async ({ input }) => {
      const services = requireExpectedAccount(
        input.expectedAccountUin,
        input.expectedAccountConfigId,
      );
      const messages = await services.aiAssistant.listMessages(input.sessionId);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !== services
      )
        throw new Error('账号数据源已切换');
      return messages.map(aiAssistantMessageToWire);
    }),

  /** 轻量全量会话清单（供会话选择器与目标列表使用；跳过消息计数与 40051 预览解码）。 */
  listConversations: procedure.query(() =>
    withAccountRead(undefined, async (services) => {
      const contacts = await withDatabasePriority('interactive', () =>
        services.recentContacts.getRecentContact(-1, 0, { summaryOnly: true }),
      );
      return contacts.filter((c) => c.targetUid).map((c) => recentContactToWire(c));
    }),
  ),

  /** 后台批量统计全量会话本地消息数（供导出页与漫游补拉异步回填，不阻塞选择器首屏）。 */
  listConversationCounts: procedure.query(() =>
    withAccountRead(undefined, async (services) => {
      return withDatabasePriority('background', async () => {
        const contacts = (
          await services.recentContacts.getRecentContact(-1, 0, { summaryOnly: true })
        ).filter((c) => c.targetUid);
        return countConversationMessages(contacts);
      });
    }),
  ),

  /** List conversations with message counts (batch query). */
  listConversationsWithCount: procedure.query(() =>
    withAccountRead(undefined, async (services) => {
      const contacts = (
        await services.recentContacts.getRecentContact(-1, 0, { summaryOnly: true })
      ).filter((c) => c.targetUid);
      const counts = await countConversationMessages(contacts);

      return contacts.map((c) => {
        const key = `${conversationCountKind(c.chatType)}:${c.targetUid}`;
        const messageCount = counts[key] ?? 0;
        return { ...recentContactToWire(c), messageCount };
      });
    }),
  ),
};
