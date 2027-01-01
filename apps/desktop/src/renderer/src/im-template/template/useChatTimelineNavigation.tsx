import { TIMELINE_VIRTUAL_THRESHOLD } from '../../hooks/useVirtualTimeline';
import { conversationInteractionId } from '../../../../shared/conversation_interaction';
import { isReplyToSelf } from '../../../../shared/message_notifications';
import { revealTimelineMessage, timelineViewport } from '../../lib/timelineViewport';
import { findUnreadMessage } from '../../lib/unreadNavigation';
import { isRemoteClient } from '../../lib/remoteClient';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReplyJump, ReplyJumpTarget } from '../../state/messageContext';
import { restoreReadingPosition } from '../../lib/conversationReadingPosition';
import type { Conversation, Message, UnreadDockStop } from './types';
import type { ChatPaneProps } from './chatPane';
import type { TimelineVisibility } from './chatTimeline';
import { countAppendedMessages, unreadTimelineBoundary } from './chatTimelineModel';
import { unreadDockKind, type UnreadDockKind } from './unreadDock';

type ViewportReadRow = { seq: string; bottom: number };
type ObservedTimelineRow = {
  id: string;
  report: boolean;
  seq?: string;
  readable: boolean;
  reply: boolean;
};
const READ_GESTURE_MS = 1000;
const DOCK_VISIBLE_MS = 180;

export interface BottomJumpStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): boolean;
  set(next: boolean): void;
}

function createBottomJumpStore(): BottomJumpStore {
  let value = false;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => value,
    set(next) {
      if (value === next) return;
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

export function useChatTimelineNavigation({
  atLatest,
  conversation,
  entryCalibrationRevision = 0,
  initialReadingPosition,
  jumpRequest,
  latestMessageSeq,
  loadError,
  loading,
  loadingNewer,
  timelineSettings,
  messages,
  onJumpToLatest,
  readThroughViewport,
  confirmedReadSeq,
  onReadCurrentConversation,
  onSeeReplies,
  pendingInteractions,
  onSeeInteractions,
  collapsedMessageToRowId,
  parentJumpToSeq,
  tabActive,
  unreadDock,
  unreadDockEntryPending,
  unreadDockViewportActive = true,
  onConsumeUnreadDock,
  user,
  visibleMessages,
}: {
  atLatest: NonNullable<ChatPaneProps['atLatest']>;
  conversation: ChatPaneProps['conversation'];
  entryCalibrationRevision?: ChatPaneProps['entryCalibrationRevision'];
  initialReadingPosition: ChatPaneProps['initialReadingPosition'];
  jumpRequest: ChatPaneProps['jumpRequest'];
  latestMessageSeq: ChatPaneProps['latestMessageSeq'];
  loadError: ChatPaneProps['loadError'];
  loading: ChatPaneProps['loading'];
  loadingNewer: NonNullable<ChatPaneProps['loadingNewer']>;
  timelineSettings:
    | { autoFollowLatestMessages?: boolean; jumpToLatestAfterSend?: boolean }
    | undefined;
  messages: ChatPaneProps['messages'];
  onJumpToLatest: ChatPaneProps['onJumpToLatest'];
  readThroughViewport: ChatPaneProps['readThroughViewport'];
  confirmedReadSeq: ChatPaneProps['confirmedReadSeq'];
  onReadCurrentConversation: ChatPaneProps['onReadCurrentConversation'];
  onSeeReplies?: ChatPaneProps['onSeeReplies'];
  pendingInteractions?: ChatPaneProps['pendingInteractions'];
  onSeeInteractions?: ChatPaneProps['onSeeInteractions'];
  /** 已折叠灰条／屏蔽组把成员 message.id 映射到实际挂载的折叠行 rowId（`fold:...`）。 */
  collapsedMessageToRowId?: ReadonlyMap<string, string>;
  parentJumpToSeq: ReplyJump;
  tabActive: boolean;
  unreadDock: ChatPaneProps['unreadDock'];
  unreadDockEntryPending?: boolean;
  unreadDockViewportActive?: boolean;
  onConsumeUnreadDock?: ChatPaneProps['onConsumeUnreadDock'];
  user: ChatPaneProps['user'];
  visibleMessages: Message[];
}) {
  const [jumpMissing, setJumpMissing] = useState(false);

  const locatedJump = useRef<typeof jumpRequest>(undefined);

  const [locatedSeq, setLocatedSeq] = useState<string | null>(null);
  const confirmedWatermark =
    confirmedReadSeq && /^\d{1,20}$/.test(confirmedReadSeq) ? BigInt(confirmedReadSeq) : undefined;
  const navigationKey = useMemo(
    // 跳转期间增减队列不使定位失效，但切换账号、来源或会话会。
    () => ({
      id: conversation?.id,
      type: conversation?.type,
      onConsumeUnreadDock,
      // 队列或消息刷新会重建观察器，仍在视口内的目标沿用本次连续可见的起点。
      dockSince: new Map<string, number>(),
    }),
    [conversation?.id, conversation?.type, onConsumeUnreadDock],
  );
  const entryVisibility = useMemo(
    () => ({ importantIds: new Set<string>(), unreadRows: new Map<string, string>() }),
    [navigationKey],
  );
  const replyViews = useMemo(
    () => ({ reported: new Set<string>(), pending: new Set<string>() }),
    [navigationKey],
  );
  const followRead = useRef<{ scope: typeof navigationKey; id: string } | undefined>(undefined);
  const followReadEnabled =
    !readThroughViewport &&
    Boolean(onReadCurrentConversation) &&
    (conversation?.type === 'group' ||
      (conversation?.type === 'direct' && (conversation.chatType ?? 1) === 1));
  const navigationScope = useRef(navigationKey);
  navigationScope.current = navigationKey;
  // 独立聊天预览和测试夹具可能没有上层队列。
  const [visited, setVisited] = useState<{ scope: typeof navigationKey; seqs: Set<string> }>();
  const visitedStops = visited?.scope === navigationKey ? visited.seqs : undefined;
  const visitStops = useCallback(
    (scope: typeof navigationKey, seqs: string[], kind?: UnreadDockKind) => {
      if (navigationScope.current !== scope || !seqs.length) return;
      if (scope.onConsumeUnreadDock) {
        scope.onConsumeUnreadDock(seqs, kind);
        return;
      }
      const keys = kind ? seqs.map((seq) => `${kind}:${seq}`) : seqs;
      setVisited((current) => {
        const previous = current?.scope === scope ? current.seqs : undefined;
        return keys.every((key) => previous?.has(key))
          ? current
          : { scope, seqs: new Set([...(previous ?? []), ...keys]) };
      });
    },
    [],
  );
  const isVisited = useCallback(
    (stop: UnreadDockStop) =>
      visitedStops?.has(stop.seq) || visitedStops?.has(`${unreadDockKind(stop)}:${stop.seq}`),
    [visitedStops],
  );
  const locateTask = useRef<{
    scope: typeof navigationKey;
    preserveNearbyStops: boolean;
    pending: boolean;
    target?: { id: string; seq: string };
  } | null>(null);
  const [dockJumping, setDockJumping] = useState(false);
  const dockTask = useRef<object | null>(null);

  // Count of newly-arrived (live) messages while the user is reading history.
  // Surfaces the floating "jump to bottom" pill; cleared once at the bottom.
  const [newMessagePill, setNewMessagePill] = useState(0);

  // 用外部订阅隔离底栏跳转按钮显隐，避免滚动换向触发整棵 9,900+ 行 ChatPane 重渲染和 rowCache 失效。
  const [bottomJumpStore] = useState(createBottomJumpStore);
  const setShowBottomJump = bottomJumpStore.set;

  const lastScrollTopRef = useRef(0);

  const latestSeqRef = useRef<{
    conversationId: string | undefined;
    seq: string | undefined;
    unread: number;
  }>({
    conversationId: undefined,
    seq: undefined,
    unread: 0,
  });

  const [jumpingToLatest, setJumpingToLatest] = useState(false);

  const messageScrollRef = useRef<HTMLDivElement | null>(null);

  const timelineContentRef = useRef<HTMLDivElement | null>(null);

  const endRef = useRef<HTMLDivElement | null>(null);

  // Tracks whether the view is pinned to the bottom of the message list.
  // Drives auto-scroll-on-new-message vs. "new messages" pill behaviour.
  const atBottomRef = useRef(true);
  const holdingHistoryPosition = useRef(false);

  const readingPositionApplied = useRef(false);

  const readGestureUntil = useRef(0);
  const pendingBottomReadRef = useRef(false);
  const messagesForDock = useRef(messages);
  messagesForDock.current = messages;
  const currentDock = useRef(unreadDock);
  currentDock.current = unreadDock;

  const jumpToSeq = useCallback(
    async (target: ReplyJumpTarget, dismissMissingStop?: UnreadDockStop): Promise<boolean> => {
      // 滚动事件晚于消息刷新提交；先退出贴底，避免原消息刚定位就被刷新拉回末尾。
      atBottomRef.current = false;
      holdingHistoryPosition.current = true;
      readGestureUntil.current = 0;
      const scroll = messageScrollRef.current;
      if (scroll) timelineViewport(scroll)?.cancelScroll?.();
      const started = navigationScope.current;
      const dock = currentDock.current;
      const task: NonNullable<typeof locateTask.current> = {
        scope: started,
        preserveNearbyStops: Boolean(dismissMissingStop || target.importantMessage),
        pending: true,
      };
      started.dockSince.clear();
      locateTask.current = task;
      let missing = false;
      const onMissing = () => {
        missing = true;
      };
      let found: boolean;
      try {
        found =
          (await parentJumpToSeq(dismissMissingStop ? { ...target, onMissing } : target)) !== false;
      } finally {
        task.pending = false;
        if (
          task.preserveNearbyStops &&
          locateTask.current === task &&
          navigationScope.current === started
        )
          readGestureUntil.current = 0;
      }
      if (navigationScope.current !== started || locateTask.current !== task) return false;
      if (!found) {
        if (missing && dismissMissingStop)
          visitStops(started, [dismissMissingStop.seq], 'important');
        return false;
      }
      const seq = target.seq == null ? null : String(target.seq);
      setLocatedSeq(seq);
      if (task.preserveNearbyStops && seq) {
        const row = target.msgId
          ? messagesForDock.current.find(
              (row) => row.msgSeq === seq && (row.msgId ?? row.id) === target.msgId,
            )
          : findUnreadMessage(messagesForDock.current, seq, target.importantMessage);
        if (row) task.target = { id: row.id, seq };
      }
      const stop = dock?.stops.find(
        (stop) => stop.seq === seq && (target.mode !== 'firstUnread' || stop.kind === 'unread'),
      );
      const exact =
        stop?.identity && target.msgId
          ? findUnreadMessage(messagesForDock.current, stop.seq, stop.identity)
          : undefined;
      if (
        stop &&
        (!stop.identity ||
          target.importantMessage === stop.identity ||
          (exact && (exact.msgId ?? exact.id) === target.msgId))
      )
        visitStops(started, [stop.seq]);
      return true;
    },
    [parentJumpToSeq, visitStops],
  );

  const lastReadSignal = useRef({ key: '', at: 0 });
  const viewportRead = useMemo(
    () => ({
      scrollTop: undefined as number | undefined,
      visible: new Map<string, ViewportReadRow>(),
      ready: new Set<string>(),
      watermark: undefined as bigint | undefined,
      lastReport: '',
      retryAt: 0,
      retryTimer: undefined as number | undefined,
    }),
    [conversation?.id, conversation?.type, readThroughViewport],
  );
  const viewportReadEnabled = Boolean(readThroughViewport && onReadCurrentConversation);
  const viewportReadVersion = viewportReadEnabled
    ? `${confirmedReadSeq ?? ''}:${conversation?.unreadCount}:${latestMessageSeq ?? ''}`
    : '';
  useLayoutEffect(() => {
    if (viewportReadEnabled && tabActive) return;
    viewportRead.visible.clear();
    viewportRead.scrollTop = undefined;
    viewportRead.lastReport = '';
    viewportRead.retryAt = 0;
    if (viewportRead.retryTimer !== undefined) {
      window.clearTimeout(viewportRead.retryTimer);
      viewportRead.retryTimer = undefined;
    }
  }, [viewportRead, viewportReadEnabled, tabActive]);

  const readContextRef = useRef({
    tabActive,
    atLatest,
    loading,
    conversation,
    viewportReadEnabled,
    onReadCurrentConversation,
    lastId: messages.at(-1)?.id,
  });

  readContextRef.current = {
    tabActive,
    atLatest,
    loading,
    conversation,
    viewportReadEnabled,
    onReadCurrentConversation,
    lastId: messages.at(-1)?.id,
  };

  // Last message id we auto-scrolled / accounted for, to detect new arrivals.
  const lastMessageIdRef = useRef<string | null>(null);

  // Conversation id the scroll-tracking refs above currently describe.
  const scrollConversationRef = useRef<string | null>(null);

  const bottomAfterLoadingRef = useRef(false);
  const lastEntryCalibrationRef = useRef(entryCalibrationRevision);

  const scrollAtLatestRef = useRef(atLatest);

  const bottomLayoutRef = useRef<{
    height: number;
    viewportHeight: number;
    revision: number | undefined;
  } | null>(null);

  // 换会话时取消上个会话的在途定位。
  useEffect(() => {
    setLocatedSeq(null);
    dockTask.current = null;
    setDockJumping(false);
    pendingBottomReadRef.current = false;
  }, [navigationKey]);

  const timelineEnabled = visibleMessages.length > TIMELINE_VIRTUAL_THRESHOLD;

  // 下面几个 effect 只该在会话/消息变化时跑，但正文里要调用这些每次渲染都重建的
  // 函数。用 ref 转发拿最新实现，避免把它们塞进依赖导致 effect 每次渲染重跑。
  const scrollMessagesToBottomRef = useRef<() => void>(() => {});

  const jumpToBottomAndReadRef = useRef<() => Promise<void>>(async () => {});

  const keepLatestInView = useCallback(() => {
    const scroll = messageScrollRef.current;
    const current = readContextRef.current;
    const layout = bottomLayoutRef.current;
    if (!scroll || !atBottomRef.current || !current.tabActive || !current.atLatest || !layout)
      return;
    const viewport = timelineViewport(scroll);
    // 已有贴底/定位命令在途（如 iOS 惯性杀停或底端补测收敛）时不重复重启，避免取消正在排队的杀惯性。
    if (viewport?.isProgrammaticScroll?.()) return;
    const revision = viewport?.scrollRevision?.();
    if (scroll.clientHeight <= 0) {
      bottomLayoutRef.current = { height: 0, viewportHeight: 0, revision };
      return;
    }
    const sizeChanged =
      layout.height !== scroll.scrollHeight || layout.viewportHeight !== scroll.clientHeight;
    const atNewBottom = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1;
    if (atNewBottom) {
      if (sizeChanged) {
        bottomLayoutRef.current = {
          height: scroll.scrollHeight,
          viewportHeight: scroll.clientHeight,
          revision,
        };
      }
      return;
    }
    // 零尺寸初次挂载或隐藏容器恢复可见时，只要用户未介入滚动即重新贴底。
    if (layout.height <= 0 || layout.viewportHeight <= 0) {
      if (layout.revision === revision) scrollMessagesToBottomRef.current();
      return;
    }
    // scrollTop 已明显离开旧底部（如用户或外部刚改了 scrollTop 但 onScroll 尚未到达）时不再强拉回底。
    const oldBottom = Math.max(0, layout.height - layout.viewportHeight);
    const atOrPastOldBottom = scroll.scrollTop >= oldBottom - 2;
    if (!sizeChanged || !atOrPastOldBottom) return;
    if (layout.revision !== revision && Math.abs(oldBottom - scroll.scrollTop) > 2) return;
    scrollMessagesToBottomRef.current();
  }, []);

  useLayoutEffect(() => {
    if (!tabActive) return;
    const conversationId = conversation?.id ?? null;
    const newest = visibleMessages.at(-1);
    const newestId = newest?.outgoingId ?? newest?.id ?? null;
    const wasAtLatest = scrollAtLatestRef.current;
    scrollAtLatestRef.current = atLatest;
    const entryCalibrated = entryCalibrationRevision !== lastEntryCalibrationRef.current;
    lastEntryCalibrationRef.current = entryCalibrationRevision;
    // 历史分页接到实时窗口只改变数据范围，不代表用户已滚到实际底部。
    if (!wasAtLatest && atLatest) {
      atBottomRef.current = false;
      holdingHistoryPosition.current = true;
    }
    if (loading || (loadingNewer && wasAtLatest) || entryCalibrated)
      bottomAfterLoadingRef.current = !initialReadingPosition;

    // Conversation switched (or first paint): jump to bottom, reset trackers.
    if (scrollConversationRef.current !== conversationId) {
      scrollConversationRef.current = conversationId;
      lastMessageIdRef.current = newestId;
      readingPositionApplied.current = false;
      bottomLayoutRef.current = null;
      bottomAfterLoadingRef.current = !initialReadingPosition && (loading || loadingNewer);
      atBottomRef.current = !initialReadingPosition;
      holdingHistoryPosition.current = Boolean(initialReadingPosition);
      setNewMessagePill(0);
      setShowBottomJump(false);
      lastScrollTopRef.current = 0;
      if (initialReadingPosition || (loading && visibleMessages.length === 0)) {
        if (!loading && messageScrollRef.current && initialReadingPosition) {
          restoreReadingPosition(messageScrollRef.current, initialReadingPosition);
          lastScrollTopRef.current = messageScrollRef.current.scrollTop;
          readingPositionApplied.current = true;
        }
        return;
      }
      scrollMessagesToBottomRef.current();
      return;
    }

    if (
      initialReadingPosition &&
      !readingPositionApplied.current &&
      !loading &&
      messageScrollRef.current
    ) {
      restoreReadingPosition(messageScrollRef.current, initialReadingPosition);
      lastScrollTopRef.current = messageScrollRef.current.scrollTop;
      readingPositionApplied.current = true;
      atBottomRef.current = false;
      holdingHistoryPosition.current = true;
      lastMessageIdRef.current = newestId;
      return;
    }
    if (loading || loadingNewer) {
      // 首屏分批交付时也要贴底，不能等所有来源加载结束才定位。
      if (!initialReadingPosition && atBottomRef.current && atLatest && newestId !== null)
        scrollMessagesToBottomRef.current();
      return;
    }
    const bottomAfterLoading = bottomAfterLoadingRef.current;
    bottomAfterLoadingRef.current = false;
    // 首屏或尾页缓存校准完成属于进入定位，不受后续新消息跟随偏好控制。
    // 重置尾部追踪，兼容整页替换及乐观尾部 id 不变；用户已离开底部时不动。
    if (bottomAfterLoading && !initialReadingPosition && atBottomRef.current && atLatest)
      lastMessageIdRef.current = null;

    // 尾部 id 没变，但列表内容可能变了。典型情况：打开会话时末尾挂着「数据库里还没有」
    // 的乐观消息，它先成为尾部，随后真实历史在它**上面**补全 —— 尾部 id 一直没变，
    // 早退就会停在第一页中间而不是底部。仍钉在底部（且是实时窗口）时就跟着贴底；
    // 用户在看历史（atBottom=false）或脱离实时窗口时不动。
    if (newestId === lastMessageIdRef.current) {
      if (atBottomRef.current && atLatest && timelineSettings?.autoFollowLatestMessages !== false) {
        keepLatestInView();
      }
      return;
    }

    const prevId = lastMessageIdRef.current;
    // The window was swapped wholesale (reply-jump rebuild) when the previous
    // tail is no longer present — that's not a live arrival.
    const replaced =
      prevId !== null &&
      !visibleMessages.some(({ id, outgoingId }) => (outgoingId ?? id) === prevId);
    const appended = countAppendedMessages(prevId, visibleMessages, user.id);
    lastMessageIdRef.current = newestId;

    // Detached history window (reply-jump context or downward history paging):
    // tail changes are programmatic. Don't pill, don't yank to the bottom — the
    // host positions the view itself.
    if (replaced || !atLatest) {
      return;
    }

    // 首次加载仍定位底部；后续新消息是否贴底由偏好决定。
    if (
      atBottomRef.current &&
      (prevId === null || timelineSettings?.autoFollowLatestMessages !== false)
    ) {
      if (followReadEnabled && prevId !== null && appended > 0 && newest)
        followRead.current = { scope: navigationKey, id: newest.id };
      setNewMessagePill(0);
      scrollMessagesToBottomRef.current();
      return;
    }

    // 阅读历史或关闭自动跟随时保留当前位置，仍提示他人发送的新消息。
    atBottomRef.current = false;
    setNewMessagePill((current) => current + appended);
    return;
  }, [
    tabActive,
    visibleMessages,
    conversation?.id,
    loading,
    loadingNewer,
    atLatest,
    entryCalibrationRevision,
    initialReadingPosition,
    user.id,
    timelineSettings?.autoFollowLatestMessages,
    keepLatestInView,
    followReadEnabled,
    navigationKey,
    setShowBottomJump,
  ]);

  const hasVisibleMessages = visibleMessages.length > 0;
  useLayoutEffect(() => {
    const scroll = messageScrollRef.current;
    const content = timelineContentRef.current;
    if (!tabActive || !scroll || !content) return;
    // 意图标签、图片及建议回复异步改变内容或视口高度时，延续原来的下沿位置。
    // 新消息是否跟随仍由上面的 effect 决定；阅读历史和恢复锚点时不接管。
    // 同一次绘制内跟随尺寸，避免先显示下沿脱开、下一帧才贴回。
    const observer = new ResizeObserver(keepLatestInView);
    observer.observe(scroll);
    // 虚拟行在 RO 内更新父容器高度；父层改用样式通知，避免向上反馈尺寸交付。
    const mutation = new MutationObserver(keepLatestInView);
    if (timelineEnabled)
      mutation.observe(content, { attributes: true, attributeFilter: ['style'] });
    else observer.observe(content);
    return () => {
      observer.disconnect();
      mutation.disconnect();
    };
  }, [tabActive, loading, conversation?.id, hasVisibleMessages, timelineEnabled, keepLatestInView]);

  // 历史窗口不追加实时消息；沿用服务端已排除自己的入站未读数，不用序号差猜条数。
  useEffect(() => {
    const previous = latestSeqRef.current;
    if (
      previous.conversationId === conversation?.id &&
      previous.seq &&
      latestMessageSeq &&
      /^\d+$/.test(previous.seq) &&
      /^\d+$/.test(latestMessageSeq) &&
      BigInt(latestMessageSeq) < BigInt(previous.seq)
    )
      return;
    const unread = Math.max(0, conversation?.unreadCount ?? 0);
    latestSeqRef.current = { conversationId: conversation?.id, seq: latestMessageSeq, unread };
    if (atLatest || previous.conversationId !== conversation?.id) return;
    const delta = unread - previous.unread;
    if (delta > 0) setNewMessagePill((count) => count + Math.min(delta, 100));
  }, [conversation?.id, conversation?.unreadCount, latestMessageSeq, atLatest]);

  useLayoutEffect(() => {
    if (!tabActive || !jumpRequest || loading || loadError) {
      setJumpMissing(false);
      if (!jumpRequest) locatedJump.current = undefined;
      return;
    }
    if (locatedJump.current === jumpRequest) return;
    const scroll = messageScrollRef.current;
    const found = Boolean(scroll && revealTimelineMessage(scroll, jumpRequest.messageId, true));
    setJumpMissing(!found);
    if (!found) return;
    atBottomRef.current = false;
    holdingHistoryPosition.current = true;
    readGestureUntil.current = 0;
    locatedJump.current = jumpRequest;
  }, [jumpRequest, loading, loadError, tabActive, visibleMessages]);

  function scrollMessagesToBottom() {
    const scroll = messageScrollRef.current;
    if (!scroll) {
      return;
    }
    readGestureUntil.current = 0;
    const viewport = timelineViewport(scroll);
    if (viewport) {
      viewport.bottom(() => {
        atBottomRef.current = false;
        pendingBottomReadRef.current = false;
      });
    } else scroll.scrollTop = scroll.scrollHeight;
    atBottomRef.current = true;
    holdingHistoryPosition.current = false;
    bottomLayoutRef.current = {
      height: scroll.scrollHeight,
      viewportHeight: scroll.clientHeight,
      revision: viewport?.scrollRevision?.(),
    };
    lastScrollTopRef.current = scroll.scrollTop;
    setShowBottomJump(false);
    setNewMessagePill(0);
  }

  scrollMessagesToBottomRef.current = scrollMessagesToBottom;

  async function jumpAfterSuccessfulSend(sentConversation: Conversation) {
    if (
      timelineSettings?.jumpToLatestAfterSend === false ||
      readContextRef.current.conversation?.id !== sentConversation.id ||
      !readContextRef.current.tabActive
    )
      return;
    await jumpToBottomAndReadRef.current();
  }

  async function jumpToBottomAndRead() {
    if (jumpingToLatest) return;
    readGestureUntil.current = 0;
    const settleBottomRead = () => {
      scrollMessagesToBottomRef.current();
      // 显式跳转后再按最新窗口/账号/可见性守卫发已读；若 iOS 正在杀惯性等待贴底，落地后补发。
      if (isScrolledToBottom(2)) {
        pendingBottomReadRef.current = false;
        requestReadAtBottom();
      } else {
        pendingBottomReadRef.current = true;
      }
    };
    if (!atLatest) {
      if (!onJumpToLatest) return;
      const previousLocate = locateTask.current;
      setJumpingToLatest(true);
      try {
        if (!(await onJumpToLatest()) || locateTask.current !== previousLocate) return;
        // 等最新窗口提交后再定位；失败时保留提示，供用户重试。
        window.requestAnimationFrame(() => {
          const current = readContextRef.current;
          if (
            current.conversation?.id !== conversation?.id ||
            locateTask.current !== previousLocate ||
            !current.atLatest ||
            !current.tabActive
          )
            return;
          settleBottomRead();
        });
      } finally {
        setJumpingToLatest(false);
      }
      return;
    }
    settleBottomRead();
  }

  jumpToBottomAndReadRef.current = jumpToBottomAndRead;

  function isScrolledToBottom(tolerance = 48) {
    const scroll = messageScrollRef.current;
    if (!scroll) {
      return true;
    }
    // Tolerance covers sub-pixel rounding and short content.
    return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= tolerance;
  }

  function requestReadAtBottom() {
    const current = readContextRef.current;
    if (
      !current.onReadCurrentConversation ||
      readThroughViewport ||
      !current.conversation ||
      current.conversation.id !== conversation?.id ||
      !current.tabActive ||
      !current.atLatest ||
      current.loading ||
      !messageScrollRef.current ||
      document.visibilityState === 'hidden' ||
      !isScrolledToBottom(2)
    )
      return;
    const key = `${current.conversation.id}:${current.conversation.updatedAt}:${current.conversation.unreadCount}:${current.lastId}`;
    const now = performance.now();
    if (lastReadSignal.current.key === key && now - lastReadSignal.current.at < 300) return;
    lastReadSignal.current = { key, at: now };
    current.onReadCurrentConversation(current.conversation);
  }

  function handleReadGesture(event: { target: EventTarget | null }) {
    if (!(event.target instanceof Element) || !event.target.closest('.message-scroll')) return;
    readGestureUntil.current = performance.now() + READ_GESTURE_MS;
    requestReadAtBottom();
  }

  function handleMessageScroll() {
    if (!readContextRef.current.tabActive || document.visibilityState === 'hidden') return;
    const scroll = messageScrollRef.current;
    if (!scroll) return;
    const height = scroll.scrollHeight;
    const viewportHeight = scroll.clientHeight;
    const top = scroll.scrollTop;
    const distanceFromBottom = height - viewportHeight - top;
    const bottom = distanceFromBottom <= 2;
    const layout = bottomLayoutRef.current;
    const viewport = timelineViewport(scroll);
    const revision = viewport?.scrollRevision?.();
    const programmaticScroll = viewport?.isProgrammaticScroll?.() ?? false;
    const scrollingToBottom = viewport?.isScrollingToBottom?.() ?? false;
    // 原生布局锚定也会派发 scroll；高度已变且仍在旧底部位置时，不当作用户离开底部。
    const bottomResized =
      atBottomRef.current &&
      layout !== null &&
      layout.height > 0 &&
      layout.viewportHeight > 0 &&
      (layout.height !== height || layout.viewportHeight !== viewportHeight) &&
      (layout.revision === revision ||
        Math.abs(Math.max(0, layout.height - layout.viewportHeight) - top) <= 2);
    const delta = top - lastScrollTopRef.current;
    lastScrollTopRef.current = top;
    const readGestureActive = readGestureUntil.current > performance.now();
    const locate = locateTask.current;
    if (delta !== 0 && readGestureActive && locate?.scope === navigationKey && !locate.pending)
      locate.preserveNearbyStops = false;
    const userReachedLatest = bottom && atLatest && delta > 0 && readGestureActive;
    if (userReachedLatest) holdingHistoryPosition.current = false;
    if (distanceFromBottom <= 48 && atLatest) setShowBottomJump(false);
    else if (!programmaticScroll && Math.abs(delta) > 1) setShowBottomJump(delta > 0);
    if (!atLatest || holdingHistoryPosition.current) {
      atBottomRef.current = false;
      pendingBottomReadRef.current = false;
    } else if (
      !bottomResized &&
      (!scrollingToBottom || bottom) &&
      (!bottom || !initialReadingPosition || readGestureActive || pendingBottomReadRef.current)
    ) {
      atBottomRef.current = bottom;
      if (!bottom) pendingBottomReadRef.current = false;
    }
    if (bottom && atBottomRef.current)
      bottomLayoutRef.current = {
        height,
        viewportHeight,
        revision,
      };
    if (bottom && (readGestureActive || pendingBottomReadRef.current)) {
      pendingBottomReadRef.current = false;
      requestReadAtBottom();
    }
    if (bottom && atLatest && newMessagePill > 0) {
      setNewMessagePill(0);
    }
  }

  // ── 未读跳转坞 ──────────────────────────────────────────────────────────
  // 每点一下跳一个目标（高亮按 seq 从大到小，最后是首条未读）。
  const nextDockIndex = unreadDock?.stops.findIndex((stop) => !isVisited(stop)) ?? -1;
  const dockIndex = nextDockIndex < 0 ? (unreadDock?.stops.length ?? 0) : nextDockIndex;
  const dockStop = unreadDock?.stops[dockIndex] ?? null;
  const unreadStop = unreadDock?.stops.find((stop) => stop.kind === 'unread' && !isVisited(stop));
  const importantStop = unreadDock?.stops.find(
    (stop) => stop.kind !== 'unread' && !isVisited(stop),
  );
  const dockRemaining = unreadDock?.stops.filter((stop) => !isVisited(stop)).length ?? 0;
  const dockImportantRemaining =
    unreadDock?.stops.filter((stop) => stop.kind !== 'unread' && !isVisited(stop)).length ?? 0;

  const unreadSeq = unreadStop?.seq;
  const unreadTargetId = useMemo(
    () => (unreadSeq ? unreadTimelineBoundary(visibleMessages, unreadSeq) : undefined),
    [visibleMessages, unreadSeq],
  );
  const importantTargets = useMemo(() => {
    const pending = unreadDock?.stops.filter((stop) => stop.kind !== 'unread' && !isVisited(stop));
    if (!pending?.length) return undefined;
    const pendingBySeq = new Map(pending.map((stop) => [stop.seq, stop]));
    const candidates = new Map<string, (typeof messages)[number][]>();
    for (const message of messages) {
      const stop = message.msgSeq ? pendingBySeq.get(message.msgSeq) : undefined;
      if (!stop) continue;
      const rows = candidates.get(stop.seq);
      if (rows) rows.push(message);
      else candidates.set(stop.seq, [message]);
    }
    const seqsById = new Map<string, string[]>();
    for (const [seq, rows] of candidates) {
      const row = findUnreadMessage(rows, seq, pendingBySeq.get(seq)?.identity);
      if (!row) continue;
      const seqs = seqsById.get(row.id);
      if (seqs) seqs.push(seq);
      else seqsById.set(row.id, [seq]);
    }
    return seqsById;
  }, [messages, unreadDock, isVisited]);
  const visibleMessageById = useMemo(
    () => new Map(visibleMessages.map((message) => [message.id, message])),
    [visibleMessages],
  );
  const interactionConversationId = conversation?.id;
  const interactionConversationType = conversation?.type;
  const interactionTargets = useMemo(() => {
    if (
      !pendingInteractions?.length ||
      !interactionConversationId ||
      interactionConversationType === 'merged'
    )
      return;
    const kind = interactionConversationType === 'group' ? 'group' : 'c2c';
    const pending = new Map(
      pendingInteractions
        .filter((event) => event.kind === kind && event.conv === interactionConversationId)
        .map((event) => [`${event.action}:${event.msgId}`, event]),
    );
    if (!pending.size) return;
    const targets = new Map<string, string[]>();
    const targetRowId = (messageId: string) => collapsedMessageToRowId?.get(messageId) ?? messageId;
    const addTargetIds = (messageId: string, ids: readonly string[]) => {
      if (!ids.length) return;
      const rowId = targetRowId(messageId);
      const existing = targets.get(rowId);
      if (!existing) {
        targets.set(rowId, [...new Set(ids)]);
        return;
      }
      for (const id of ids) if (!existing.includes(id)) existing.push(id);
    };
    const pendingReactions = [...pending.values()].filter((event) => event.action === 'reaction');
    const matchedReactionIds = new Set<string>();
    for (const message of visibleMessages) {
      if (!message.msgId || message.conversationId !== interactionConversationId) continue;
      const recall = pending.get(`recall:${message.msgId}`);
      const poke = pending.get(`poke:${message.msgId}`);
      const seqless = pending.get(`seqless:${message.msgId}`);
      const reaction = pending.get(`reaction:${message.msgId}`);
      const ids: string[] = [];
      if (
        recall &&
        (message.recall || message.qqElements?.some(({ type }) => type === 'grayTipRevoke'))
      )
        ids.push(conversationInteractionId(recall));
      if (
        poke &&
        message.qqElements?.some(({ type }) => type === 'grayTipPoke' || type === 'grayTipXml')
      )
        ids.push(conversationInteractionId(poke));
      if (seqless) ids.push(conversationInteractionId(seqless));
      if (reaction && message.qqElements?.some(({ type }) => type === 'reactionEvent')) {
        const id = conversationInteractionId(reaction);
        ids.push(id);
        matchedReactionIds.add(id);
      }
      if (message.msgSeq && pendingReactions.length) {
        for (const item of pendingReactions) {
          if (item.targetSeq && item.targetSeq === message.msgSeq) {
            const id = conversationInteractionId(item);
            ids.push(id);
            matchedReactionIds.add(id);
          }
        }
      }
      addTargetIds(message.id, ids);
    }
    const knownLatestSeq =
      latestMessageSeq && /^[1-9]\d*$/.test(latestMessageSeq) ? BigInt(latestMessageSeq) : 0n;
    const latest =
      atLatest && !loadError
        ? visibleMessages.findLast(
            (message) =>
              message.conversationId === interactionConversationId &&
              message.msgId &&
              !message.optimistic &&
              (!message.source || message.ntSeqVerified) &&
              (knownLatestSeq === 0n ||
                (message.msgSeq &&
                  /^\d+$/.test(message.msgSeq) &&
                  BigInt(message.msgSeq) >= knownLatestSeq)),
          )
        : undefined;
    if (latest && pendingReactions.length) {
      const remaining = pendingReactions
        .map(conversationInteractionId)
        .filter((id) => !matchedReactionIds.has(id));
      addTargetIds(latest.id, remaining);
    }
    const banners = [...pending.values()]
      .filter((event) => event.bannerPending)
      .map(conversationInteractionId);
    return {
      targets,
      latestBannerTarget:
        latest && banners.length ? { id: targetRowId(latest.id), banners } : undefined,
    };
  }, [
    atLatest,
    collapsedMessageToRowId,
    interactionConversationId,
    interactionConversationType,
    latestMessageSeq,
    loadError,
    pendingInteractions,
    visibleMessages,
  ]);

  const entryPending =
    unreadDockEntryPending ?? (unreadDock === undefined && Boolean(onReadCurrentConversation));
  const observeMessageVisibility = useCallback((): TimelineVisibility | undefined => {
    const scroll = messageScrollRef.current;
    const { dockSince } = navigationKey;
    if (
      !tabActive ||
      !scroll ||
      !visibleMessages.length ||
      (!entryPending && (loading || loadingNewer))
    ) {
      dockSince.clear();
      return;
    }
    const observeDock =
      unreadDockViewportActive &&
      (entryPending || unreadTargetId !== undefined || Boolean(importantTargets?.size));
    if (!observeDock) dockSince.clear();
    if (unreadDockViewportActive && !entryPending && unreadDock) {
      const { importantIds, unreadRows } = entryVisibility;
      if (
        unreadSeq &&
        ((unreadTargetId !== undefined && unreadRows.has(unreadTargetId)) ||
          Array.from(unreadRows.values()).includes(unreadSeq))
      )
        visitStops(navigationKey, [unreadSeq], 'unread');
      const seen = new Set<string>();
      if (importantTargets)
        for (const [id, seqs] of importantTargets)
          if (importantIds.has(id)) for (const seq of seqs) seen.add(seq);
      visitStops(navigationKey, [...seen]);
      importantIds.clear();
      unreadRows.clear();
    }
    const observeRead = viewportReadEnabled && !loading && !loadingNewer;
    const observeFollow =
      unreadDockViewportActive &&
      followReadEnabled &&
      followRead.current?.scope === navigationKey &&
      !loading &&
      !loadingNewer;
    const observeReplies =
      unreadDockViewportActive && Boolean(onSeeReplies) && conversation?.type === 'group';
    const observeViewportSample = observeRead || observeDock || observeFollow || observeReplies;
    const hasInteractionTargets = Boolean(
      interactionTargets?.targets.size || interactionTargets?.latestBannerTarget,
    );
    if (!observeViewportSample && !hasInteractionTargets) return;
    let rows = new Map<Element, ObservedTimelineRow>();
    let hasReportRows = false;
    const replySince = new Map<string, number>();
    let dockTimer: number | undefined;
    const clearVisibleRead = () => {
      viewportRead.visible.clear();
      viewportRead.scrollTop = undefined;
      dockSince.clear();
      replySince.clear();
      window.clearTimeout(dockTimer);
      dockTimer = undefined;
    };
    const sampleViewport = (sampleRead = true) => {
      window.clearTimeout(dockTimer);
      dockTimer = undefined;
      const current = readContextRef.current;
      const focused = isRemoteClient() || document.hasFocus();
      if (
        !current.tabActive ||
        !current.conversation ||
        current.conversation.id !== conversation?.id ||
        document.visibilityState === 'hidden' ||
        !focused
      ) {
        clearVisibleRead();
        return;
      }
      const bounds = scroll.getBoundingClientRect();
      if (bounds.height <= 0) {
        clearVisibleRead();
        return;
      }
      const now = performance.now();
      const locate = locateTask.current;
      // 定位带入视口的邻近消息仍可逐条跳转，等用户实际滚动后再按可见状态确认。
      const importantJump =
        locate?.scope === navigationKey && locate.preserveNearbyStops ? locate : null;
      const dockVisibleIds = new Set<string>();
      const dockSeen = new Set<string>();
      let firstUnreadSeen = false;
      const visibleReplies = new Set<string>();
      const seenReplies: string[] = [];
      let nextDockCheck = Infinity;
      const scrollTop = scroll.scrollTop;
      const forward =
        viewportRead.scrollTop !== undefined &&
        scrollTop > viewportRead.scrollTop &&
        readGestureUntil.current > performance.now();
      const atBottom =
        current.atLatest &&
        !loadError &&
        scroll.scrollHeight - scrollTop - scroll.clientHeight <= 2;
      const previous = viewportRead.visible;
      const visible = new Map<string, ViewportReadRow>();
      const { ready } = viewportRead;
      const readNow = sampleRead && observeRead && current.viewportReadEnabled;
      if (readNow && confirmedWatermark !== viewportRead.watermark) {
        if (
          viewportRead.watermark !== undefined &&
          confirmedWatermark !== undefined &&
          confirmedWatermark < viewportRead.watermark
        ) {
          ready.clear();
          previous.clear();
        } else if (confirmedWatermark !== undefined) {
          for (const seq of ready) if (BigInt(seq) <= confirmedWatermark) ready.delete(seq);
        }
        viewportRead.watermark = confirmedWatermark;
      }
      const confirm = (seq: string) => {
        if (
          confirmedWatermark === undefined ||
          BigInt(seq) > confirmedWatermark ||
          (seq === confirmedReadSeq &&
            seq === latestMessageSeq &&
            Boolean(current.conversation?.unreadCount))
        )
          ready.add(seq);
      };
      // 有 IntersectionObserver 回报时只扫描已知相交行，跳过几十条离屏预挂载／预热行的 getBoundingClientRect。
      // 刚追加消息等待跟随确认时仅补查目标行本身，避免退化扫描全部已挂载行。
      let scanTargets: Iterable<Element> =
        observer && observerDelivered ? intersecting : rows.keys();
      if (
        observer &&
        observerDelivered &&
        observeFollow &&
        followRead.current?.scope === navigationKey
      ) {
        const targetId = followRead.current.id;
        let followElement: Element | undefined;
        for (const [el, entry] of rows) {
          if (entry.id === targetId) {
            followElement = el;
            break;
          }
        }
        if (followElement && !intersecting.has(followElement)) {
          scanTargets = [...intersecting, followElement];
        }
      }
      for (const target of scanTargets) {
        const entry = rows.get(target);
        if (!entry) continue;
        const { id, seq, readable, reply } = entry;
        const trackDock = observeDock && (!importantJump || importantJump.target?.id === id);
        const trackUnread =
          trackDock &&
          id === unreadTargetId &&
          (!importantJump || importantJump.target?.seq === unreadSeq);
        const stops = trackDock ? importantTargets?.get(id) : undefined;
        const trackEntry =
          trackDock && entryPending && seq && !entryVisibility.importantIds.has(id);
        const trackReply =
          reply && seq && !replyViews.reported.has(seq) && !replyViews.pending.has(seq)
            ? seq
            : undefined;
        const follow =
          observeFollow &&
          atBottom &&
          seq &&
          readable &&
          followRead.current?.scope === navigationKey &&
          followRead.current.id === id;
        if (
          !(readNow && readable) &&
          !trackUnread &&
          !stops &&
          !trackEntry &&
          !trackReply &&
          !follow
        )
          continue;
        const rect = target.getBoundingClientRect();
        const shown = Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top);
        const readablyVisible = shown > 0 && shown >= Math.min(rect.height, bounds.height) / 2;
        if (readablyVisible) {
          if (trackUnread) firstUnreadSeen = true;
          if (trackEntry && seq && !entryVisibility.unreadRows.has(id)) {
            entryVisibility.unreadRows.set(id, seq);
            if (entryVisibility.unreadRows.size > 512)
              entryVisibility.unreadRows.delete(entryVisibility.unreadRows.keys().next().value!);
          }
        }
        if (follow && readablyVisible) {
          followRead.current = undefined;
          current.onReadCurrentConversation?.(current.conversation, undefined, seq);
        }
        if (trackReply && readablyVisible && !visibleReplies.has(trackReply)) {
          visibleReplies.add(trackReply);
          const since = replySince.get(trackReply) ?? now;
          replySince.set(trackReply, since);
          const remaining = DOCK_VISIBLE_MS - (now - since);
          if (remaining > 0) nextDockCheck = Math.min(nextDockCheck, remaining);
          else if (seenReplies.length < 64) seenReplies.push(trackReply);
          else nextDockCheck = 0;
        }
        if ((stops || trackEntry) && readablyVisible) {
          dockVisibleIds.add(id);
          const since = dockSince.get(id) ?? now;
          dockSince.set(id, since);
          const remaining = DOCK_VISIBLE_MS - (now - since);
          if (remaining > 0) nextDockCheck = Math.min(nextDockCheck, remaining);
          else {
            if (trackEntry && seq) {
              entryVisibility.importantIds.add(id);
              if (entryVisibility.importantIds.size > 512)
                entryVisibility.importantIds.delete(
                  entryVisibility.importantIds.values().next().value!,
                );
            }
            if (stops)
              for (const stop of stops)
                if (!importantJump || importantJump.target?.seq === stop) dockSeen.add(stop);
          }
        }
        if (!readNow || !seq || !readable) continue;
        const seen = previous.get(id)?.seq === seq;
        previous.delete(id);
        if (seen && forward && rect.bottom <= bounds.top) confirm(seq);
        // 看到足够内容后持续追踪，直到整条消息从视口上沿滑出。
        if (shown > 0 && (seen || readablyVisible)) {
          visible.set(id, { seq, bottom: rect.bottom - bounds.top + scrollTop });
          if (atBottom) confirm(seq);
        }
      }
      if (observeDock) {
        for (const id of dockSince.keys()) if (!dockVisibleIds.has(id)) dockSince.delete(id);
        if (firstUnreadSeen && unreadSeq) visitStops(navigationKey, [unreadSeq], 'unread');
        visitStops(navigationKey, [...dockSeen]);
      }
      for (const seq of replySince.keys()) if (!visibleReplies.has(seq)) replySince.delete(seq);
      if (nextDockCheck < Infinity)
        dockTimer = window.setTimeout(() => sampleViewport(false), nextDockCheck);
      if (seenReplies.length && onSeeReplies) {
        for (const seq of seenReplies) replyViews.pending.add(seq);
        void onSeeReplies(current.conversation.id, seenReplies)
          .then((recorded) => {
            if (!recorded) return;
            for (const seq of seenReplies) replyViews.reported.add(seq);
            while (replyViews.reported.size > 256)
              replyViews.reported.delete(replyViews.reported.values().next().value!);
          })
          .catch(() => {})
          .finally(() => {
            for (const seq of seenReplies) replyViews.pending.delete(seq);
          });
      }
      if (!readNow) return;
      if (forward) {
        // 虚拟列表可能先卸载刚滑出的行，使用上一帧实际测得的下沿。
        for (const [id, row] of previous)
          if (
            row.bottom <= scrollTop &&
            visibleMessages.some((message) => message.id === id && message.msgSeq === row.seq)
          )
            confirm(row.seq);
      }
      viewportRead.visible = visible;
      viewportRead.scrollTop = scrollTop;
      if (!ready.size) return;
      const key = `${viewportReadVersion}:${ready.size}`;
      if (viewportRead.lastReport === key && now < viewportRead.retryAt) return;
      if (viewportRead.retryTimer !== undefined) {
        window.clearTimeout(viewportRead.retryTimer);
        viewportRead.retryTimer = undefined;
      }
      viewportRead.lastReport = key;
      viewportRead.retryAt = Infinity;
      // 提交最早的已读候选，后续视口可补上跳转留下的缺口。
      const sequences = [...ready]
        .sort((a, b) => a.length - b.length || a.localeCompare(b))
        .slice(0, 512);
      const scheduleRetry = () => {
        if (viewportRead.lastReport !== key) return;
        viewportRead.retryAt = performance.now() + 1000;
        if (viewportRead.retryTimer !== undefined) window.clearTimeout(viewportRead.retryTimer);
        viewportRead.retryTimer = window.setTimeout(() => {
          viewportRead.retryTimer = undefined;
          if (viewportRead.lastReport === key) sampleViewport();
        }, 1000);
      };
      const pending = current.onReadCurrentConversation?.(current.conversation, sequences);
      if (pending && typeof (pending as Promise<unknown>).then === 'function') {
        void (pending as Promise<unknown>).then((outcome) => {
          if (outcome === 'skipped' || outcome === 'failed' || outcome === 'cancelled')
            scheduleRetry();
        }, scheduleRetry);
      }
    };
    const report = (visibleRowIds: string[]) => {
      const focused = isRemoteClient() || document.hasFocus();
      if (
        !hasInteractionTargets ||
        !interactionTargets ||
        document.visibilityState === 'hidden' ||
        !focused
      )
        return;
      const visible = visibleRowIds.flatMap((id) => interactionTargets.targets.get(id) ?? []);
      if (visible.length) onSeeInteractions?.(visible);
      const latest = interactionTargets.latestBannerTarget;
      if (latest && visibleRowIds.includes(latest.id)) {
        const banners = latest.banners.filter((id) => !visible.includes(id));
        if (banners.length) onSeeInteractions?.(banners, true);
      }
    };
    const probeInteractions = () => {
      const focused = isRemoteClient() || document.hasFocus();
      if (
        !hasInteractionTargets ||
        !hasReportRows ||
        document.visibilityState === 'hidden' ||
        !focused
      )
        return;
      const bounds = scroll.getBoundingClientRect();
      if (bounds.height <= 0) return;
      const seen: string[] = [];
      for (const [target, { id, report: shouldReport }] of rows) {
        if (!shouldReport) continue;
        const rect = target.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom) seen.push(id);
      }
      report(seen);
    };
    let readFrame: number | undefined;
    const scheduleRead = () => {
      if (
        (!observeViewportSample && !(hasInteractionTargets && hasReportRows)) ||
        readFrame !== undefined
      )
        return;
      readFrame = window.requestAnimationFrame(() => {
        readFrame = undefined;
        if (observeViewportSample) sampleViewport();
        probeInteractions();
      });
    };
    const onViewportScroll = () => {
      const now = performance.now();
      if (observeRead && readGestureUntil.current > now)
        readGestureUntil.current = now + READ_GESTURE_MS;
      scheduleRead();
    };
    const probe = () => {
      if (observeViewportSample) scheduleRead();
      probeInteractions();
    };
    const intersecting = new Set<Element>();
    let observerDelivered = false;
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver(
            (entries) => {
              observerDelivered = true;
              for (const entry of entries) {
                if (entry.isIntersecting || entry.intersectionRatio > 0)
                  intersecting.add(entry.target);
                else intersecting.delete(entry.target);
              }
              if (observeViewportSample) scheduleRead();
              report(
                entries.flatMap(({ target, isIntersecting, intersectionRatio }) => {
                  const row = rows.get(target);
                  return (isIntersecting || intersectionRatio > 0) && row?.report ? [row.id] : [];
                }),
              );
            },
            {
              root: scroll,
              threshold: observeViewportSample ? [Number.EPSILON, 0.5] : Number.EPSILON,
            },
          );
    let initialSync = true;
    const syncRows = () => {
      const next = new Map<Element, ObservedTimelineRow>();
      let nextHasReportRows = false;
      for (const target of scroll.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const existing = rows.get(target);
        if (existing && existing.id === target.dataset.messageId) {
          next.set(target, existing);
          if (existing.report) nextHasReportRows = true;
          continue;
        }
        const id = target.dataset.messageId ?? '';
        const shouldReport = Boolean(
          interactionTargets?.targets.has(id) || interactionTargets?.latestBannerTarget?.id === id,
        );
        let seq: string | undefined;
        let readable = false;
        let reply = false;
        if (entryPending || observeRead || observeFollow || observeReplies) {
          const index = target.closest<HTMLElement>('.weq-virtual-timeline-row')?.dataset.index;
          const byIndex = index === undefined ? undefined : visibleMessages[Number(index)];
          const message = byIndex?.id === id ? byIndex : visibleMessageById.get(id);
          if (
            message?.id === id &&
            message.conversationId === conversation?.id &&
            !message.optimistic &&
            (!message.source || message.ntSeqVerified) &&
            message.msgSeq &&
            /^[1-9]\d{0,19}$/.test(message.msgSeq)
          ) {
            seq = message.msgSeq;
            readable = Boolean(message.msgId) && target.classList.contains('message-line');
            reply =
              observeReplies &&
              readable &&
              !message.recall &&
              message.senderId !== user.id &&
              (confirmedWatermark === undefined || BigInt(seq) > confirmedWatermark) &&
              (Boolean(
                message.qqElements?.some((el) => isReplyToSelf(el, user.identityValue, user.uid)),
              ) ||
                Boolean(
                  conversation?.highlights?.some(
                    (hit) =>
                      hit.kind === 'replyMe' &&
                      hit.msgSeq === seq &&
                      hit.senderUid === message.senderUid,
                  ),
                ));
          }
        }
        if (
          shouldReport ||
          reply ||
          (seq &&
            (entryPending || observeRead || (observeFollow && followRead.current?.id === id))) ||
          (observeDock && (id === unreadTargetId || importantTargets?.has(id)))
        ) {
          if (shouldReport) nextHasReportRows = true;
          next.set(target, { id, report: shouldReport, seq, readable, reply });
        }
      }
      for (const target of rows.keys()) {
        if (!next.has(target)) {
          observer?.unobserve(target);
          intersecting.delete(target);
        }
      }
      for (const target of next.keys()) if (!rows.has(target)) observer?.observe(target);
      rows = next;
      hasReportRows = nextHasReportRows;
      // 预挂载不等于可见。首次及无观察器时直接检查，滚动时复用原有订阅。
      if (initialSync || !observer) probe();
      else scheduleRead();
      initialSync = false;
    };
    if (hasInteractionTargets || observeViewportSample)
      scroll.addEventListener('scroll', onViewportScroll, { passive: true });
    const remoteClient = isRemoteClient();
    if (hasInteractionTargets || observeViewportSample) {
      window.addEventListener('focus', probe);
      window.addEventListener('resize', scheduleRead);
      if (!remoteClient) window.addEventListener('blur', clearVisibleRead);
      document.addEventListener('visibilitychange', probe);
    }
    return {
      syncRows,
      dispose: () => {
        observer?.disconnect();
        observer?.takeRecords();
        scroll.removeEventListener('scroll', onViewportScroll);
        if (readFrame !== undefined) window.cancelAnimationFrame(readFrame);
        window.clearTimeout(dockTimer);
        if (viewportRead.retryTimer !== undefined) {
          window.clearTimeout(viewportRead.retryTimer);
          viewportRead.retryTimer = undefined;
        }
        window.removeEventListener('focus', probe);
        window.removeEventListener('resize', scheduleRead);
        if (!remoteClient) window.removeEventListener('blur', clearVisibleRead);
        document.removeEventListener('visibilitychange', probe);
      },
    };
  }, [
    loading,
    loadingNewer,
    navigationKey,
    conversation?.id,
    conversation?.type,
    conversation?.highlights,
    confirmedReadSeq,
    confirmedWatermark,
    entryPending,
    entryVisibility,
    latestMessageSeq,
    loadError,
    tabActive,
    unreadDock,
    unreadDockViewportActive,
    unreadSeq,
    unreadTargetId,
    viewportRead,
    viewportReadEnabled,
    viewportReadVersion,
    importantTargets,
    interactionTargets,
    onSeeInteractions,
    onSeeReplies,
    followReadEnabled,
    replyViews,
    user.id,
    user.uid,
    user.identityValue,
    visibleMessageById,
    visibleMessages,
    visitStops,
  ]);
  const dismissUnreadDock = (kind?: UnreadDockKind) =>
    visitStops(
      navigationKey,
      unreadDock?.stops
        .filter((stop) => !kind || unreadDockKind(stop) === kind)
        .map(({ seq }) => seq) ?? [],
      kind,
    );

  async function jumpDockStop(stop = dockStop): Promise<boolean> {
    if (!stop || !unreadDock || dockTask.current) return false;
    const task = {};
    dockTask.current = task;
    setDockJumping(true);
    try {
      const found =
        stop.kind === 'unread'
          ? await jumpToSeq({ seq: stop.seq, mode: 'firstUnread' })
          : await jumpToSeq({ seq: stop.seq, importantMessage: stop.identity }, stop);
      return found && dockTask.current === task;
    } catch (err) {
      console.error('[unread-dock] jump failed', err);
      return false;
    } finally {
      if (dockTask.current === task) {
        dockTask.current = null;
        setDockJumping(false);
      }
    }
  }
  return {
    pinnedToLatest: atBottomRef,
    keepLatestInView,
    leaveBottom: () => {
      atBottomRef.current = false;
      holdingHistoryPosition.current = true;
    },
    dockIndex,
    dockRemaining,
    dockImportantRemaining,
    locatedSeq,
    dockJumping,
    dockStop,
    unreadStop,
    importantStop,
    dismissUnreadDock,
    endRef,
    handleMessageScroll,
    handleReadGesture,
    isScrolledToBottom,
    jumpAfterSuccessfulSend,
    jumpDockStop,
    jumpMissing,
    jumpToBottomAndRead,
    jumpToSeq,
    jumpingToLatest,
    messageScrollRef,
    newMessagePill,
    isActiveConversation: (id: string | undefined) =>
      readContextRef.current.conversation?.id === id && readContextRef.current.tabActive,
    resetReadGesture: () => {
      readGestureUntil.current = 0;
    },
    requestReadAtBottom,
    bottomJumpStore,
    timelineEnabled,
    timelineContentRef,
    observeMessageVisibility,
  };
}
