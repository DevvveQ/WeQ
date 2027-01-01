import { useInfiniteQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useMemo } from 'react';
import { LocateFixed, X } from 'lucide-react';
import {
  CALENDAR_SOURCE_LABELS,
  calendarSenderFilterKey,
  calendarTargetKey,
  type CalendarAnchor,
  type CalendarTarget,
} from '@weq/service/conversation-calendar';
import { timelineRowKey } from '@weq/service/roaming-timeline';
import { conversationDisplayKey } from '@weq/service/client-preferences';
import { isDatalineUid } from '@weq/codec';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { useRecordedSenderNameProjection } from '../hooks/useRecordedSenderNames';
import { useShowHistoricalNames } from '../lib/clientPreferences';
import type { CalendarLocated } from '../lib/calendarNavigation';
import { deletionIdentity } from '../lib/messageDeletion';
import { createMemberUinLookup } from '../lib/messageSender';
import { readonlyConversationMessages, type ReadonlyWire } from '../lib/readonlyConversation';
import { userErrorMessage } from '../lib/formatUserError';
import { createReplyPreviewIndex } from '../lib/replyPreview';
import type { MessageRenderer } from '../im-template/template/messageRenderers';
import type { DirectConversation, Message } from '../im-template/template/types';
import type { ReplyJumpTarget } from '../state/messageContext';
import { client, trpc } from '../trpc/client';
import { AssistantReplyContent } from '../views/agentlab/AssistantReplyContent';
import { persistedAssistantTurn } from '../views/agentlab/assistantTranscript';
import { AgentMessageContent } from '../views/agentlab/ChatBubble';
import { cloneChatMessages, cloneChatUser } from '../views/agentlab/cloneChatAdapter';
import { withWindowDevices } from '../views/workspace/deviceWindow';
import {
  extractGrayTipUids,
  messageToTemplate,
  toMessageWire,
} from '../views/workspace/messageProjection';
import type { ChatMsgWire } from '../../../main/ipc/serde';
import { AiImageGallery } from './AiImageComposer';
import type { RenderElement } from './QqMessageContent.shared';
import { SegmentedControl } from './SegmentedControl';
import { GapMessagesModal } from './compose/GapMessagesModal';
import {
  conversationForCalendarTarget,
  type CalendarPreviewContext,
} from './CalendarDayPreview.shared';

type DayPreviewResult = Awaited<
  ReturnType<typeof client.account.calendarOverview.dayPreview.query>
>;
type DayPreviewCursor = NonNullable<DayPreviewResult['nextCursor']>;
type PersonaRow = Extract<DayPreviewResult, { mode: 'persona' }>['items'][number];
type CloneGroupRow = Extract<DayPreviewResult, { mode: 'cloneGroup' }>['items'][number];
type AssistantRow = Extract<DayPreviewResult, { mode: 'assistant' }>['items'][number];

const PAGE_SIZE = 50;
const groupPreviewScopeOptions = [
  { value: 'sender', label: '仅 TA 发言' },
  { value: 'all', label: '群全部消息' },
] as const;

export function CalendarDayPreview({
  target,
  day,
  history,
  conversationTitle,
  senderFilter,
  groupMode = 'sender',
  onGroupModeChange,
  binding,
  context,
  locating,
  highlightMsgId,
  highlightRevision,
  initialScrollTop,
  onScrollPositionChange,
  onClose,
  onJumpToConversation,
  onLocateMessage,
}: {
  target: CalendarTarget;
  conversationTitle?: ReactNode;
  senderFilter?: { uid?: string; uin?: string };
  groupMode?: 'sender' | 'all';
  onGroupModeChange?: (mode: 'sender' | 'all') => void;
  binding: QQWriteBinding;
  context: CalendarPreviewContext;
  locating: boolean;
  /** 从记忆片段、照片或会话胶囊打开预览时，滚动并轻高亮目标消息。 */
  highlightMsgId?: string;
  /** 重复点击同一消息时用于重触发定位高亮。 */
  highlightRevision?: number;
  initialScrollTop?: number;
  onScrollPositionChange?: (position: { scrollTop: number; atBottom: boolean }) => void;
  onClose: () => void;
  onJumpToConversation: () => void;
  onLocateMessage: (
    target: CalendarTarget,
    anchor: CalendarAnchor,
    record?: CalendarLocated['record'],
  ) => void;
} & (
  | { day: string; history?: never }
  | {
      day?: never;
      history: Pick<
        Parameters<typeof client.account.personHistory.preview.query>[0],
        'target' | 'filter'
      > & {
        count: number;
        anchor?: { id: string; time: number; seq: number };
        onJumpLatest?: () => void;
      };
    }
)) {
  const isGroup = target.kind === 'group';
  const canToggleGroupScope =
    isGroup && Boolean(calendarSenderFilterKey(senderFilter)) && Boolean(onGroupModeChange);
  const effectiveSender = isGroup && groupMode === 'sender' ? senderFilter : undefined;
  const senderKey = calendarSenderFilterKey(effectiveSender);
  const targetKey = calendarTargetKey(target);
  const isQqChat = target.kind === 'c2c' || target.kind === 'group' || target.kind === 'dataline';

  const query = useInfiniteQuery({
    queryKey: history
      ? [
          'person-history-preview',
          binding,
          targetKey,
          history.target,
          history.filter,
          history.anchor ? [history.anchor.time, history.anchor.id] : null,
        ]
      : ['calendar-day-preview', binding, day, targetKey, senderKey],
    queryFn: ({
      pageParam,
    }: {
      pageParam?: DayPreviewCursor;
    }): Promise<
      DayPreviewResult | Awaited<ReturnType<typeof client.account.personHistory.preview.query>>
    > =>
      history
        ? client.account.personHistory.preview.query({
            ...binding,
            target: history.target,
            filter: history.filter,
            kind: isGroup ? 'group' : 'c2c',
            conv: target.conv,
            ...(pageParam
              ? { offset: pageParam.offset }
              : history.anchor
                ? { anchor: { time: history.anchor.time, id: history.anchor.id } }
                : {}),
          })
        : client.account.calendarOverview.dayPreview.query({
            ...binding,
            target: {
              kind: target.kind,
              conv: target.conv,
              name: target.name,
              ...(target.hiddenIds ? { hiddenIds: target.hiddenIds } : {}),
            },
            day,
            ...(effectiveSender ? { senderFilter: effectiveSender } : {}),
            ...(pageParam ? { cursor: pageParam } : {}),
            limit: PAGE_SIZE,
          }),
    getNextPageParam: (last) => (last.hasMore ? (last.nextCursor ?? undefined) : undefined),
    retry: false,
    cacheTime: history ? 60000 : 5 * 60_000,
    staleTime: 60_000,
    refetchOnMount: history ? 'always' : false,
    refetchOnWindowFocus: false,
  });

  const essence = trpc.account.listGroupEssenceSeqs.useQuery(
    { groupCode: target.conv, ...binding },
    {
      enabled: isGroup,
      staleTime: 5 * 60 * 1000,
      refetchOnWindowFocus: false,
    },
  );

  const memberMap = useMemo(
    () => (isGroup ? context.groupMembers(target.conv) : undefined),
    [isGroup, context, target.conv],
  );
  const conversation = useMemo(
    () =>
      conversationForCalendarTarget(
        target,
        context.conversations,
        context.virtual,
        memberMap,
        context.profileByUid,
        essence.data,
      ),
    [target, context.conversations, context.virtual, memberMap, context.profileByUid, essence.data],
  );

  const pages = query.data?.pages ?? [];
  const hasNewer = Boolean(
    history && pages[0]?.mode === 'qq' && 'hasNewer' in pages[0] && pages[0].hasNewer,
  );
  const chronologicalPages = useMemo(() => [...pages].reverse(), [pages]);
  const qqWires = useMemo(() => {
    const out: ChatMsgWire[] = [];
    for (const page of chronologicalPages) {
      if (page.mode === 'qq') out.push(...page.items);
    }
    return out;
  }, [chronologicalPages]);
  const qqRows = useMemo(() => qqWires.map(toMessageWire), [qqWires]);
  const qqWireById = useMemo(
    () => new Map(qqWires.map((wire) => [timelineRowKey(wire), wire])),
    [qqWires],
  );
  const qqDeletedIds = useMemo(() => {
    const set = new Set<string>();
    for (const page of pages) {
      if (page.mode === 'qq') {
        for (const id of page.deletedIds) set.add(deletionIdentity(id));
      }
    }
    return set.size ? set : undefined;
  }, [pages]);
  const qqHiddenIds = useMemo(() => {
    const set = new Set<string>();
    for (const page of pages) {
      if (page.mode === 'qq') {
        for (const id of page.hiddenIds) set.add(deletionIdentity(id));
      }
    }
    return set.size ? set : undefined;
  }, [pages]);

  useEffect(() => {
    if (!isQqChat || !qqRows.length) return;
    const profileUids = new Set<string>();
    const groupUids = new Set<string>();
    if (target.kind === 'c2c') profileUids.add(target.conv);
    for (const row of qqRows) {
      if (row.senderUid) {
        profileUids.add(row.senderUid);
        if (isGroup) groupUids.add(row.senderUid);
      } else if (isGroup && row.senderUin && row.senderUin !== '0') {
        groupUids.add(row.senderUin);
      }
      if (row.recall?.revokeUid) {
        profileUids.add(row.recall.revokeUid);
        if (isGroup) groupUids.add(row.recall.revokeUid);
      }
      for (const uid of extractGrayTipUids(row.elements)) {
        profileUids.add(uid);
        if (isGroup) groupUids.add(uid);
      }
      for (const element of row.elements as RenderElement[]) {
        const uid = element?.type === 'reply' ? element.data?.origSenderUid : undefined;
        if (typeof uid === 'string' && uid) {
          profileUids.add(uid);
          if (isGroup) groupUids.add(uid);
        }
      }
    }
    if (profileUids.size) context.resolveProfiles([...profileUids]);
    if (isGroup && groupUids.size) context.resolveGroupMembers(target.conv, [...groupUids]);
  }, [isQqChat, isGroup, target.kind, target.conv, qqRows, context]);

  const qqTarget = useMemo(
    () =>
      isQqChat
        ? { kind: isGroup ? ('group' as const) : ('c2c' as const), conv: target.conv }
        : null,
    [isQqChat, isGroup, target.conv],
  );
  const showHistoricalNames = useShowHistoricalNames(
    qqTarget && !isDatalineUid(qqTarget.conv)
      ? conversationDisplayKey(qqTarget.kind, qqTarget.conv)
      : undefined,
  );
  const withRecordedSenderName = useRecordedSenderNameProjection(
    showHistoricalNames ? qqTarget : null,
    binding,
    qqRows,
  );

  const presentation = useMemo(() => {
    if (isQqChat) {
      const baseRows =
        target.kind === 'c2c' && target.conv.startsWith('u_')
          ? withWindowDevices(qqRows, target.conv)
          : qqRows;
      const projected = withRecordedSenderName ? baseRows.map(withRecordedSenderName) : baseRows;
      const replyIndex = createReplyPreviewIndex(projected);
      const groupMap = isGroup
        ? new Map(conversation.members.map((member) => [member.id, member]))
        : undefined;
      const lookupByUin = groupMap ? createMemberUinLookup(groupMap) : undefined;
      const messages = projected.map((row) =>
        messageToTemplate(
          row,
          conversation,
          context.user,
          groupMap,
          context.botUids,
          replyIndex,
          context.profileByUid,
          lookupByUin,
          showHistoricalNames,
        ),
      );
      return {
        messages,
        renderers: context.renderers,
        sessionByMessageId: undefined as Map<string, string | null> | undefined,
      };
    }

    if (target.kind === 'official' || target.kind === 'service' || target.kind === 'guild') {
      const readonlyRows: ReadonlyWire[] = [];
      for (const page of chronologicalPages) {
        if (page.mode === 'readonly') readonlyRows.push(...(page.items as ReadonlyWire[]));
      }
      const messages =
        conversation.type === 'direct'
          ? readonlyConversationMessages(
              readonlyRows,
              target.kind,
              conversation as DirectConversation,
              context.user,
            )
          : [];
      return {
        messages,
        renderers: context.renderers,
        sessionByMessageId: undefined as Map<string, string | null> | undefined,
      };
    }

    const personas = new Map(
      context.virtual.filter((row) => row.kind === 'persona').map((row) => [row.ownerId, row]),
    );
    if (target.kind === 'assistant') {
      const rows: AssistantRow[] = [];
      for (const page of chronologicalPages) {
        if (page.mode === 'assistant') rows.push(...page.items);
      }
      const peer =
        conversation.type === 'direct'
          ? conversation.otherUser
          : { ...cloneChatUser('assistant', 'WeQ 助手'), kind: 'bot' as const };
      const messages = cloneChatMessages(rows, conversation.id, (index) =>
        rows[index]?.role === 'user' ? context.user : peer,
      );
      const byId = new Map(messages.map((message, index) => [message.id, rows[index]!]));
      const renderers: MessageRenderer[] = [
        {
          id: 'calendar-assistant-preview',
          match: () => true,
          render: ({ message }) => {
            const turn = byId.get(message.id);
            return turn ? <AssistantReplyContent turn={persistedAssistantTurn(turn)} /> : null;
          },
        },
      ];
      return {
        messages,
        renderers,
        sessionByMessageId: undefined as Map<string, string | null> | undefined,
      };
    }

    if (target.kind === 'persona') {
      const rows: PersonaRow[] = [];
      for (const page of chronologicalPages) {
        if (page.mode === 'persona') rows.push(...page.items);
      }
      const peer =
        conversation.type === 'direct'
          ? conversation.otherUser
          : cloneChatUser(
              target.conv,
              target.name || target.conv,
              personas.get(target.conv)?.uin,
              true,
            );
      const messages = cloneChatMessages(rows, conversation.id, (index) =>
        rows[index]?.role === 'user' ? context.user : peer,
      );
      const byId = new Map(messages.map((message, index) => [message.id, rows[index]!]));
      const sessionByMessageId = new Map(
        messages.map((message, index) => [message.id, rows[index]?.sessionId ?? null]),
      );
      const renderers: MessageRenderer[] = [
        {
          id: 'calendar-persona-preview',
          match: () => true,
          render: ({ message, mine }) => {
            const turn = byId.get(message.id);
            return turn ? (
              <>
                <AiImageGallery images={turn.images} outcomes={turn.imageOutcomes} />
                {turn.text ? (
                  <AgentMessageContent
                    text={turn.text}
                    personaId={mine ? undefined : target.conv}
                    sourceSession={{
                      id: turn.sourceSessionId,
                      title: turn.sourceSessionTitle,
                      messageId: turn.sourceMessageId,
                    }}
                  />
                ) : null}
              </>
            ) : null;
          },
        },
      ];
      return { messages, renderers, sessionByMessageId };
    }

    const rows: CloneGroupRow[] = [];
    for (const page of chronologicalPages) {
      if (page.mode === 'cloneGroup') rows.push(...page.items);
    }
    const messages = cloneChatMessages(rows, conversation.id, (index) => {
      const row = rows[index]!;
      if (row.senderKind === 'user') return context.user;
      const persona = personas.get(row.senderId);
      return cloneChatUser(row.senderId, persona?.name ?? '克隆体', persona?.uin, true);
    });
    const byId = new Map(messages.map((message, index) => [message.id, rows[index]!]));
    const sessionByMessageId = new Map(
      messages.map((message, index) => [message.id, rows[index]?.sessionId ?? null]),
    );
    const renderers: MessageRenderer[] = [
      {
        id: 'calendar-clone-group-preview',
        match: () => true,
        render: ({ message, mine }) => {
          const turn = byId.get(message.id);
          return turn ? (
            <>
              <AiImageGallery images={turn.images} outcomes={turn.imageOutcomes} />
              {turn.text ? (
                <AgentMessageContent
                  text={turn.text}
                  personaId={mine ? undefined : turn.senderId}
                  sourceSession={{
                    id: turn.sourceSessionId,
                    title: turn.sourceSessionTitle,
                    messageId: turn.sourceMessageId,
                  }}
                />
              ) : null}
            </>
          ) : null;
        },
      },
    ];
    return { messages, renderers, sessionByMessageId };
  }, [
    isQqChat,
    isGroup,
    target,
    chronologicalPages,
    qqRows,
    conversation,
    context.user,
    context.botUids,
    context.profileByUid,
    context.renderers,
    context.virtual,
    withRecordedSenderName,
    showHistoricalNames,
  ]);

  const messageById = useMemo(
    () => new Map(presentation.messages.map((message) => [message.id, message])),
    [presentation.messages],
  );

  const resolvedHighlightId = useMemo(() => {
    const raw = highlightMsgId?.trim();
    if (!raw) return undefined;
    const direct = messageById.get(raw);
    if (direct) return direct.id;
    const byMsgId = presentation.messages.find((message) => message.msgId === raw);
    return byMsgId?.id;
  }, [highlightMsgId, messageById, presentation.messages]);

  // 活跃群一天可能有上千条消息：目标未出现且服务端还有更早的页时继续翻，直到找到或真正到顶。
  const highlightSearchExhausted = Boolean(highlightMsgId?.trim()) && !query.hasNextPage;
  const highlightMissing =
    Boolean(highlightMsgId?.trim()) &&
    !resolvedHighlightId &&
    !query.isLoading &&
    !query.isFetchingNextPage &&
    !query.isError &&
    highlightSearchExhausted;
  useEffect(() => {
    if (!highlightMsgId?.trim() || resolvedHighlightId) return;
    if (query.isLoading || query.isFetchingNextPage || query.isError || !query.hasNextPage) return;
    void query.fetchNextPage();
  }, [
    highlightMsgId,
    resolvedHighlightId,
    query.isLoading,
    query.isFetchingNextPage,
    query.isError,
    query.hasNextPage,
    query.fetchNextPage,
    pages.length,
  ]);

  const locateMessage = useCallback(
    (jump: ReplyJumpTarget) => {
      const matched: Message | undefined = jump.msgId ? messageById.get(jump.msgId) : undefined;
      const id = matched?.id || jump.msgId || '';
      const seq = String(matched?.msgSeq ?? jump.seq ?? '');
      if (!id && !seq) return;
      const timeMs = matched?.createdAt ? Date.parse(matched.createdAt) : 0;
      const time = Number.isFinite(timeMs) && timeMs > 0 ? Math.floor(timeMs / 1000) : 0;
      const sessionId = matched ? presentation.sessionByMessageId?.get(matched.id) : undefined;
      const record = matched ? qqWireById.get(matched.id) : undefined;
      onLocateMessage(
        target,
        { id, seq, time, ...(sessionId !== undefined ? { sessionId } : {}) },
        record,
      );
    },
    [messageById, presentation.sessionByMessageId, qqWireById, onLocateMessage, target],
  );

  const locateReply = useCallback(
    async (jump: ReplyJumpTarget) => {
      if (!isQqChat) {
        if (jump.msgId || jump.seq) {
          locateMessage(jump);
          return true;
        }
        return false;
      }
      const positive = (value: unknown) =>
        /^[1-9]\d*$/.test(String(value)) ? String(value) : undefined;
      const index = positive(jump.index);
      const clientSeq = positive(jump.clientSeq);
      let seq: string | null | undefined = isGroup ? (positive(jump.seq) ?? index) : index;
      if (!isGroup && !seq) {
        if (clientSeq && !jump.msgId) {
          try {
            seq = await client.account.resolveReplySeq.query({
              conv: target.conv,
              clientSeq,
              senderUid: jump.senderUid?.trim() || undefined,
              senderUin: positive(jump.senderUin),
              sendTime: positive(jump.sendTime),
            });
          } catch {
            seq = undefined;
          }
        } else if (!clientSeq) {
          seq = positive(jump.seq);
        }
      }
      if (!seq && !jump.msgId) return false;
      onLocateMessage(target, {
        id: jump.msgId ?? '',
        seq: seq ?? '',
        time: Number(jump.sendTime) || 0,
      });
      return true;
    },
    [isQqChat, isGroup, locateMessage, onLocateMessage, target],
  );

  const subtitle = history
    ? `${history.filter.value}（${history.count} 条消息）`
    : `${day} ${CALENDAR_SOURCE_LABELS[target.kind]}${
        canToggleGroupScope ? (effectiveSender ? '（仅 TA 发言）' : '（群全部消息）') : ''
      }`;
  const errorText = query.isError ? userErrorMessage(query.error, '读取消息失败') : null;

  return (
    <section
      className="weq-overview-calendar-preview"
      aria-label={history ? '匹配消息预览' : '当天消息预览'}
    >
      <GapMessagesModal
        key={`${day ?? 'history'}:${targetKey}:${senderKey ?? ''}:${history?.anchor ? `${history.anchor.time}:${history.anchor.id}:${history.anchor.seq}` : highlightMsgId ? `hl:${highlightMsgId}:${highlightRevision ?? 0}` : 'latest'}`}
        preview
        embedded
        independent={Boolean(history || effectiveSender)}
        showTimeDividers={!effectiveSender}
        initialScrollTop={initialScrollTop}
        onScrollPositionChange={onScrollPositionChange}
        focusMessageId={resolvedHighlightId ?? history?.anchor?.id}
        focusRevision={highlightRevision ?? history?.anchor?.seq}
        title={target.name || target.conv}
        titleContent={conversationTitle}
        subtitle={subtitle}
        notice={
          highlightMissing ? '当天记录里没找到这条目标消息，可能已被撤回或不在本地。' : undefined
        }
        backLabel={history ? '返回统计' : '返回当天会话列表'}
        backButtonClassName="weq-calendar-preview-back"
        emptyText={
          history
            ? '未找到可预览的本地消息'
            : effectiveSender
              ? '当天没有 TA 的发言'
              : '当天没有可显示的消息'
        }
        headerActions={
          <div className="weq-calendar-preview-actions">
            {canToggleGroupScope ? (
              <SegmentedControl
                label="群消息范围"
                options={groupPreviewScopeOptions}
                value={groupMode}
                onChange={onGroupModeChange!}
              />
            ) : null}
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft weq-calendar-preview-jump"
              title={history ? '定位到最后一条匹配消息' : '在主窗口打开并定位到该会话当天消息'}
              disabled={locating}
              onClick={onJumpToConversation}
            >
              <LocateFixed size={14} aria-hidden />
              定位会话
            </button>
            <button
              type="button"
              className="weq-compose-x weq-calendar-preview-close"
              title="收起预览"
              aria-label="收起预览"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        }
        conversation={conversation}
        user={context.user}
        detailsBinding={isQqChat ? binding : undefined}
        messages={presentation.messages}
        deletedIds={qqDeletedIds}
        hiddenIds={qqHiddenIds}
        renderers={presentation.renderers}
        loading={query.isLoading}
        loadingMore={query.isFetchingNextPage}
        error={presentation.messages.length ? null : errorText}
        hasMore={Boolean(query.hasNextPage)}
        hasNewer={hasNewer}
        moreFailed={Boolean(errorText)}
        totalCount={presentation.messages.length}
        showSenderProfiles={isQqChat}
        actions={isQqChat ? context.actionsFor?.(conversation) : undefined}
        onLoadMore={() => void query.fetchNextPage()}
        onJumpLatest={history?.onJumpLatest}
        onRetry={() => void query.refetch()}
        onClose={onClose}
        onLocateMessage={locateMessage}
        onLocateReply={locateReply}
      />
    </section>
  );
}
