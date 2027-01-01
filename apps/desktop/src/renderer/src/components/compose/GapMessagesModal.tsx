/**
 * GapMessagesModal — 「缺失消息」弹窗：聊天时间线里 QQ 从未同步到本机的消息。
 *
 * 占位条（MessageGapDivider）点击后由宿主通过
 * `account.fetchGapMessages` 按 seq 窗口从 QQ 服务端拉取，再像普通消息一样
 * 完整渲染（头像 / 昵称 / 装扮 / 消息体）。渲染管线与撤回列表一致：直接复用
 * 主时间线的 MessageRow（灰条分流 / 气泡）与 renderers。
 *
 * 状态机：
 *   - loading     拉取中（首屏）
 *   - error       拉取失败（漫游未开 / 消息过期 / 其它），整窗显示错误文案
 *   - messages    拉取成功，逐条渲染。缺口超过 30 条时分页：首屏拿最旧一段
 *                 垫底，列表按 seq 升序（旧在上、新在下）；滚动到底（底部哨
 *                 兵进入视口）触发 onLoadMore 拉更新的一段 append 到尾部，
 *                 直到 hasMore 为 false。
 *
 * 群成员身份由宿主按需回填。引用先定位已加载的原消息，再按宿主提供的会话入口定位。
 */

import { GAP_MESSAGES_WIDTH, GROUP_SPEECH_PREVIEW_WIDTH } from './GapMessagesModal.shared';
import { NumericText } from '../NumericText';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import '../../styles/private-preview.css';
import { ArrowLeft, CloudOff, RefreshCw, X } from 'lucide-react';
import { Modal } from '../Dialog';
import { MemberProfileCard } from '../MemberProfileCard';
import { ChatMediaGallery } from '../ChatMediaGallery';
import { ChatNavigationContext } from '../../lib/chatNavigation';
import { ConvContext, ForwardKindContext, ReplyJumpContext } from '../../state/messageContext';
import { cn } from '../../im-template/template/classNames';
import { MessageRow } from '../../im-template/template/messageRow';
import { MessageTimeDivider } from '../../im-template/template/messageTime';
import { shouldShowMessageTime } from '../../im-template/template/messageTime.shared';
import {
  messageGroups,
  messageTimelineSpacing,
} from '../../im-template/template/chatTimelineModel';
import { messageGapCount } from '../../im-template/template/messageGap.shared';
import { grayTipOf, isAntiRecallInterceptTip } from '../../im-template/template/messageRow.shared';
import { resolveMessageSender } from '../../im-template/template/conversationDisplay';
import type { MessageRenderer } from '../../im-template/template/messageRenderers';
import type { Conversation, Message, User } from '../../im-template/template/types';
import type { ReplyJumpTarget } from '../../state/messageContext';
import { useReadonlyMessageMenu } from '../../hooks/useReadonlyMessageMenu';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import { readonlyConversationKind } from '../../lib/conversationActions';
import { deletionIdentity, hiddenDeletionLookup } from '../../lib/messageDeletion';
import { preferenceValue, useClientPreferences } from '../../lib/clientPreferences';
import { findReplySource } from '../../lib/replyPreview';
import {
  messageElement,
  revealTimelineMessage,
  TIMELINE_MESSAGE_SELECTOR,
} from '../../lib/timelineViewport';
import { loadHiddenMessageIds } from '../../im-template/template/hiddenMessages';
import { selectMessageIds, type SelectionModifiers } from '../../lib/messageSelection';
import { IntentSenseContext } from '../intentSense/context.shared';
import { MessageSelectionMark } from '../MessageSelectionMark';
import { MessageTranslationResult } from '../MessageTextResult';
import { RecordMessageMenu } from '../search/RecordMessageMenu';
import { RecordSelectionBar } from '../search/RecordSelectionBar';
import { useRecordTransforms } from '../search/useRecordTransforms';
import type { RecordMessageActions } from '../search/recordMessageActions';

function captureReadingAnchor(scroll: HTMLElement, first?: string, followBottom = false) {
  const top = scroll.getBoundingClientRect().top;
  const row = [...scroll.querySelectorAll<HTMLElement>(TIMELINE_MESSAGE_SELECTOR)].find(
    (row) => row.getBoundingClientRect().bottom > top,
  );
  return {
    height: scroll.scrollHeight,
    first,
    id: row?.dataset.messageId,
    top: row?.getBoundingClientRect().top,
    followBottom,
  };
}

export function GapMessagesModal({
  conversation,
  user,
  detailsBinding,
  messages,
  renderers,
  loading,
  loadingMore,
  error,
  hasMore,
  hasNewer = false,
  moreFailed,
  cancelled = false,
  moreCancelled = false,
  totalCount,
  notice,
  onLoadMore,
  onJumpLatest,
  onCancel,
  onCancelMore,
  onClose,
  preview = false,
  embedded = false,
  anchor: popoverAnchor,
  onRetry,
  title,
  titleContent,
  subtitle: providedSubtitle,
  backLabel = '返回资料',
  backButtonClassName,
  headerActions,
  initialScrollTop,
  onScrollPositionChange,
  focusMessageId,
  focusRevision: _focusRevision,
  emptyText,
  messageNotice,
  onLocateMessage,
  onLocateReply,
  actions,
  showSenderProfiles = true,
  independent = !preview,
  showTimeDividers = !independent,
  deletedIds,
  hiddenIds,
}: {
  conversation: Conversation;
  user: User;
  detailsBinding?: QQWriteBinding | null;
  /** 已通过 messageToTemplate 构建好的模板消息（与主时间线同一管线）；seq 升序，旧在上、新在下。 */
  messages: Message[];
  renderers?: MessageRenderer[];
  loading: boolean;
  /** 滚动到顶后正在拉取更旧的一页。 */
  loadingMore: boolean;
  /** 拉取失败文案；非空且未在加载时整窗展示。 */
  error: string | null;
  /** 缺口还有更旧的一页可拉。 */
  hasMore: boolean;
  /** 预览定位到较早消息窗口时，下方还有更新的消息。 */
  hasNewer?: boolean;
  /** 拉取更多失败：哨兵停止自动触发，显示重试按钮。 */
  moreFailed: boolean;
  /** 首屏主动取消（无结果时显示中性提示而非错误页）。 */
  cancelled?: boolean;
  /** 加载更多被主动取消（保留已有消息并显示继续按钮）。 */
  moreCancelled?: boolean;
  /** 缺口总条数（占位条估算），用于底部进度文案。 */
  totalCount: number;
  notice?: string;
  onLoadMore: () => void;
  onJumpLatest?: () => void;
  onCancel?: () => void;
  onCancelMore?: () => void;
  onClose: () => void;
  preview?: boolean;
  /** 名片内预览复用消息列表，不创建额外浮窗。 */
  embedded?: boolean;
  /** 贴着发言入口打开紧凑预览。 */
  anchor?: HTMLElement;
  onRetry?: () => void;
  title?: string;
  titleContent?: ReactNode;
  subtitle?: string;
  backLabel?: string;
  backButtonClassName?: string;
  headerActions?: ReactNode;
  /** 切回已浏览过的预览时恢复上次滚动位置；未传入则默认定位到底部。 */
  initialScrollTop?: number;
  onScrollPositionChange?: (position: { scrollTop: number; atBottom: boolean }) => void;
  /** 在预览列表内定位并高亮指定消息。 */
  focusMessageId?: string;
  focusRevision?: number;
  emptyText?: string;
  /** 只读预览中逐条展示的附注，例如跳过发送的原因。 */
  messageNotice?: (message: Message) => string | undefined;
  onLocateMessage?: (target: ReplyJumpTarget) => void | Promise<void>;
  onLocateReply?: (target: ReplyJumpTarget) => boolean | Promise<boolean>;
  actions?: RecordMessageActions;
  showSenderProfiles?: boolean;
  /** 仅看某个成员、缺少可靠会话位置等选区逐条展示作者与时间。 */
  independent?: boolean;
  /** 按时间间隔插入居中日期／时间分割线；默认在非 independent 视图开启。 */
  showTimeDividers?: boolean;
  deletedIds?: ReadonlySet<string>;
  hiddenIds?: ReadonlySet<string>;
}): ReactElement {
  const titleId = useId();
  const [replyError, setReplyError] = useState('');
  const scope = `${user.id}:${detailsBinding?.expectedAccountConfigId}:${conversation.id}:${independent}`;
  const binding =
    detailsBinding?.expectedAccountUin === user.identityValue ? detailsBinding : undefined;
  const [menuOpenedFor, setMenuOpenedFor] = useState<string>();
  const transforms = useRecordTransforms({
    binding,
    conversation,
    active: preview && menuOpenedFor === scope,
  });
  const [selectionState, setSelection] = useState<{ scope: string; ids: Set<string> } | null>(null);
  const selection = preview && selectionState?.scope === scope ? selectionState.ids : null;
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  const selectionAnchor = useRef<string | null>(null);
  function startSelection(id: string) {
    selectionAnchor.current = id;
    setSelection((previous) => ({
      scope,
      ids: new Set([...(previous?.scope === scope ? previous.ids : []), id]),
    }));
  }

  const menu = useReadonlyMessageMenu({
    conversation,
    user,
    detailsBinding,
    scope,
    enterOpensMenu: !selection,
    onOpenMenu: preview ? () => setMenuOpenedFor(scope) : undefined,
    renderMenu: preview
      ? ({ state, mediaSave, onClose, onLocate, onDetails }) => (
          <RecordMessageMenu
            key={state.message.id}
            menu={state}
            conversation={conversation}
            binding={binding}
            mediaSave={mediaSave}
            actions={actions}
            intentAvailable={transforms.intentAvailable}
            intentPending={Boolean(transforms.pendingIntent)}
            onAnalyze={transforms.analyze}
            onTranslate={transforms.translate}
            onLocate={onLocate}
            onSelect={() => {
              onClose();
              startSelection(state.message.id);
            }}
            onDetails={onDetails}
            onClose={onClose}
          />
        )
      : undefined,
    onLocate:
      onLocateMessage &&
      ((message) =>
        onLocateMessage({
          seq: message.msgSeq,
          msgId: message.id,
        })),
  });
  const openChat = useContext(ChatNavigationContext);
  const [memberCard, setMemberCard] = useState<{
    member: User;
    anchor: { x: number; y: number };
  } | null>(null);
  const openMember = useCallback((member: User, anchor: { x: number; y: number }) => {
    setMemberCard({ member, anchor });
  }, []);
  const isGroup = conversation.type === 'group';
  const convKey =
    isGroup && !conversation.generated
      ? conversation.group.identityValue
      : conversation.type === 'direct' && readonlyConversationKind(conversation) === 'official'
        ? conversation.otherUser.id
        : '';
  const showSenderNames = independent || conversation.type !== 'direct';
  const subtitle =
    providedSubtitle ?? (isGroup ? conversation.group?.name : conversation.otherUser?.displayName);
  const groupMessages = useClientPreferences(() => preferenceValue('groupConsecutiveMessages'));
  const hidden = useMemo(
    () =>
      new Set([
        ...(hiddenIds ?? []),
        ...(preview ? [...loadHiddenMessageIds(conversation.id)].map(deletionIdentity) : []),
      ]),
    [hiddenIds, preview, conversation.id],
  );
  const visibleMessages = useMemo(
    () =>
      (hidden.size
        ? messages.filter(({ id }) => !hidden.has(deletionIdentity(id)))
        : messages
      ).filter((message) => !isAntiRecallInterceptTip(message)),
    [messages, hidden],
  );
  const pickedMessages = selection
    ? visibleMessages.filter((message) => selection.has(message.id))
    : [];
  function toggleSelection(id: string, modifiers: SelectionModifiers) {
    if (!selection) return;
    const anchor = selectionAnchor.current;
    if (!modifiers.shiftKey || !anchor) selectionAnchor.current = id;
    setSelection({
      scope,
      ids: selectMessageIds(
        selection,
        modifiers.shiftKey ? visibleMessages.map((message) => message.id) : [],
        id,
        anchor,
        modifiers,
      ),
    });
  }
  const positions = useMemo(() => {
    if (independent || !groupMessages) return undefined;
    const hiddenBetween = hiddenDeletionLookup(messages, hidden);
    return messageGroups(visibleMessages, {
      standalone: (message) => Boolean(deletedIds?.has(deletionIdentity(message.id))),
      breakBefore: (previous, current) =>
        Boolean(
          hiddenBetween(previous.msgSeq, current.msgSeq) || messageGapCount(previous, current),
        ),
    });
  }, [independent, groupMessages, hidden, deletedIds, messages, visibleMessages]);
  const galleryMessages = useMemo(
    () =>
      visibleMessages.map((message) => ({
        key: message.id,
        msgId: message.msgId || message.id,
        msgSeq: message.msgSeq,
        source: message.source,
        sourceFormat: message.sourceFormat,
        sendTime: (Date.parse(message.createdAt) || 0) / 1000,
        elements: message.qqElements ?? [],
      })),
    [visibleMessages],
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const historyRef = useRef<HTMLDivElement | null>(null);
  const initialPositioned = useRef(false);
  const focusSettled = useRef(false);
  const suppressAutoScrollUntil = useRef(0);
  const followBottom = useRef(initialScrollTop === undefined && !focusMessageId);
  const userScrolledUp = useRef(false);
  const lastScrollTop = useRef<number | null>(null);
  const earlierPending = useRef(false);
  const anchor = useRef<ReturnType<typeof captureReadingAnchor> | null>(null);
  const replyScope = useRef(conversation.id);
  replyScope.current = conversation.id;

  async function jumpToReply(target: ReplyJumpTarget) {
    const scope = conversation.id;
    setReplyError('');
    const exact = target.msgId && visibleMessages.find((row) => row.id === target.msgId);
    const matchesById = target.msgId
      ? visibleMessages.filter((row) => row.msgId === target.msgId && !grayTipOf(row))
      : [];
    const match =
      exact ||
      (matchesById.length === 1 ? matchesById[0] : undefined) ||
      findReplySource(
        isGroup ? 'group' : 'c2c',
        {
          origMsgSeq: target.seq,
          origMsgIndex: target.index,
          origClientSeq: target.clientSeq,
          origSenderUid: target.senderUid,
          origSenderUin: target.senderUin,
          origMsgTime: target.sendTime,
        },
        visibleMessages
          .filter((row) => !grayTipOf(row))
          .map((row) => ({
            id: row.id,
            msgSeq: row.msgSeq ?? '',
            clientSeq: row.clientSeq,
            senderUid: row.senderUid,
            senderUin: row.sender?.identityValue ?? '',
            sendTime: row.sendTime ?? String(Date.parse(row.createdAt) / 1000),
            elements: row.qqElements ?? [],
          })),
      );
    if (match && 'id' in match && typeof match.id === 'string' && scrollRef.current) {
      followBottom.current = false;
      if (revealTimelineMessage(scrollRef.current, match.id, true)) {
        lastScrollTop.current = scrollRef.current.scrollTop;
        return true;
      }
    }
    try {
      if (await onLocateReply?.(target)) return true;
    } catch (error) {
      if (replyScope.current === scope)
        setReplyError(error instanceof Error ? error.message : '暂时无法定位引用消息。');
      return false;
    }
    if (replyScope.current === scope) setReplyError('当前记录里找不到这条引用消息。');
    return false;
  }

  const latestScrollPositionChange = useRef(onScrollPositionChange);
  latestScrollPositionChange.current = onScrollPositionChange;
  const loadMore = useCallback(() => {
    if (!preview) {
      onLoadMore();
      return;
    }
    const element = scrollRef.current;
    if (!element || !initialPositioned.current || earlierPending.current || loadingMore || !hasMore)
      return;
    anchor.current = captureReadingAnchor(element, messages[0]?.id, followBottom.current);
    earlierPending.current = true;
    onLoadMore();
  }, [preview, onLoadMore, loadingMore, hasMore, messages]);
  const requestEarlier = useCallback(() => {
    if (visibleMessages.length > 0) {
      userScrolledUp.current = true;
      followBottom.current = false;
    }
    loadMore();
  }, [visibleMessages.length, loadMore]);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!preview || !element) return;
    if (loading) {
      initialPositioned.current = false;
      focusSettled.current = false;
      suppressAutoScrollUntil.current = 0;
      followBottom.current = initialScrollTop === undefined && !focusMessageId;
      userScrolledUp.current = false;
      lastScrollTop.current = null;
      anchor.current = null;
      earlierPending.current = false;
      return;
    }
    if (!initialPositioned.current && (messages.length || hasMore)) {
      if (focusMessageId) {
        followBottom.current = false;
        if (revealTimelineMessage(element, focusMessageId, true)) {
          focusSettled.current = true;
          suppressAutoScrollUntil.current = performance.now() + 250;
        } else {
          // 目标可能还在更早的页里。先停在这一屏，等后续分页把它带进来再定位。
          focusSettled.current = false;
          element.scrollTop = element.scrollHeight;
        }
      } else if (initialScrollTop !== undefined) {
        element.scrollTop = initialScrollTop;
        followBottom.current = false;
      } else {
        element.scrollTop = element.scrollHeight;
        followBottom.current = true;
      }
      userScrolledUp.current = false;
      lastScrollTop.current = element.scrollTop;
      initialPositioned.current = true;
    } else if (anchor.current && !loadingMore) {
      if (anchor.current.followBottom) {
        element.scrollTop = element.scrollHeight;
        followBottom.current = true;
      } else if (anchor.current.first !== messages[0]?.id) {
        const { id, top, height } = anchor.current;
        const row = id ? messageElement(element, id) : undefined;
        element.scrollTop +=
          row && top !== undefined
            ? row.getBoundingClientRect().top - top
            : element.scrollHeight - height;
      }
      lastScrollTop.current = element.scrollTop;
      anchor.current = null;
      earlierPending.current = false;
      latestScrollPositionChange.current?.({
        scrollTop: element.scrollTop,
        atBottom: element.scrollHeight - element.clientHeight - element.scrollTop < 40,
      });
    }
  }, [preview, loading, loadingMore, messages, hasMore, initialScrollTop, focusMessageId]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!preview || !element || loading || !focusMessageId || !messages.length) return;
    if (focusSettled.current) return;
    followBottom.current = false;
    if (revealTimelineMessage(element, focusMessageId, true)) {
      focusSettled.current = true;
      suppressAutoScrollUntil.current = performance.now() + 250;
      lastScrollTop.current = element.scrollTop;
    }
  }, [preview, loading, focusMessageId, messages.length]);
  useEffect(() => {
    const history = historyRef.current;
    const scroll = scrollRef.current;
    if (!preview || !history) return;
    const observer = new ResizeObserver(() => {
      const element = scrollRef.current;
      if (element && followBottom.current && !anchor.current) {
        element.scrollTop = element.scrollHeight;
        lastScrollTop.current = element.scrollTop;
      }
    });
    observer.observe(history);
    if (scroll) observer.observe(scroll);
    return () => observer.disconnect();
  }, [preview, loading, messages.length]);
  useEffect(() => {
    return () => {
      const element = scrollRef.current;
      if (!preview || !element || !initialPositioned.current) return;
      latestScrollPositionChange.current?.({
        scrollTop: element.scrollTop,
        atBottom: followBottom.current,
      });
    };
  }, [preview]);

  // 缺失消息（非预览）哨兵在底部，距底 400px 内自动拉更新一页；
  // 预览模式哨兵在顶部，仅在用户真正离开底部向上滚动后（或首屏过滤后为空批时）自动拉更早一页，
  // 避免短列表/高窗口贴底打开时误触发自动向上翻页。
  const sentinelVisible =
    !loading && !loadingMore && !error && hasMore && !moreFailed && !moreCancelled;
  useEffect(() => {
    if (!sentinelVisible) return undefined;
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (
          preview &&
          visibleMessages.length > 0 &&
          (!userScrolledUp.current || followBottom.current)
        )
          return;
        loadMore();
      },
      { root, rootMargin: preview ? '160px 0px 0px 0px' : '400px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinelVisible, loadMore, preview, visibleMessages.length]);

  const content = (
    <ReplyJumpContext.Provider value={jumpToReply}>
      <div className={cn('weq-deleted', embedded && 'weq-private-preview-inline')}>
        <header
          className="weq-compose-head"
          data-window-drag-handle={(!embedded && !popoverAnchor) || undefined}
        >
          {embedded ? (
            <button
              type="button"
              className={cn('weq-compose-x', backButtonClassName)}
              onClick={onClose}
              title={backLabel}
              aria-label={backLabel}
            >
              <ArrowLeft size={17} />
            </button>
          ) : null}
          <div className="weq-compose-titlewrap">
            <strong id={titleId} className="weq-compose-title">
              {titleContent ?? title ?? (preview ? '预览消息' : '缺失消息')}
            </strong>
            <span className="weq-compose-sub">{subtitle}</span>
          </div>
          {headerActions}
          {!embedded ? (
            <button type="button" className="weq-compose-x" onClick={onClose} title="关闭">
              <X size={17} />
            </button>
          ) : null}
        </header>
        {notice ? (
          <p role="status" style={{ color: 'var(--weq-fg-secondary)', padding: '8px 16px' }}>
            {notice}
          </p>
        ) : null}
        {replyError ? (
          <p role="alert" className="weq-preview-message-note">
            {replyError}
          </p>
        ) : null}

        <ForwardKindContext.Provider value={isGroup ? 'group' : 'c2c'}>
          <ConvContext.Provider value={convKey}>
            <div
              ref={scrollRef}
              className={cn(
                'message-scroll',
                'weq-deleted-scroll',
                preview && 'weq-private-preview-scroll',
              )}
              onWheel={(event) => {
                suppressAutoScrollUntil.current = 0;
                if (!preview || loading || moreFailed || moreCancelled || !hasMore) return;
                if (event.deltaY < 0 && event.currentTarget.scrollTop <= 0) requestEarlier();
              }}
              onTouchStart={() => {
                suppressAutoScrollUntil.current = 0;
              }}
              onPointerDown={() => {
                suppressAutoScrollUntil.current = 0;
              }}
              onScroll={(event) => {
                if (!preview || loading) return;
                const element = event.currentTarget;
                if (performance.now() < suppressAutoScrollUntil.current) {
                  lastScrollTop.current = element.scrollTop;
                  return;
                }
                const currentTop = element.scrollTop;
                const previousTop = lastScrollTop.current;
                if (previousTop !== null && Math.abs(currentTop - previousTop) <= 1) return;
                lastScrollTop.current = currentTop;
                const movedUp = previousTop !== null && currentTop < previousTop - 1;
                const distanceFromBottom = element.scrollHeight - element.clientHeight - currentTop;
                followBottom.current = !movedUp && distanceFromBottom < 40;
                if (movedUp) userScrolledUp.current = true;
                else if (followBottom.current) userScrolledUp.current = false;
                if (initialPositioned.current) {
                  latestScrollPositionChange.current?.({
                    scrollTop: currentTop,
                    atBottom: followBottom.current,
                  });
                }
                if (anchor.current?.first === messages[0]?.id && anchor.current) {
                  anchor.current = captureReadingAnchor(
                    element,
                    messages[0]?.id,
                    followBottom.current,
                  );
                }
                if (
                  userScrolledUp.current &&
                  !followBottom.current &&
                  currentTop < 160 &&
                  !moreFailed &&
                  !moreCancelled
                ) {
                  loadMore();
                }
              }}
            >
              {loading ? (
                <div className={cn('weq-deleted-empty', 'weq-gap-loading')}>
                  <RefreshCw size={26} className="weq-gap-spin" />
                  <span>{preview ? '正在读取本地消息…' : '正在从 QQ 服务端拉取…'}</span>
                  {onCancel ? (
                    <button type="button" onClick={onCancel} className="weq-retry-button">
                      <X size={14} aria-hidden />
                      取消
                    </button>
                  ) : null}
                </div>
              ) : cancelled && visibleMessages.length === 0 ? (
                <div className="weq-deleted-empty">
                  <span className="weq-gap-empty-hint">已取消加载</span>
                  {onRetry ? (
                    <button type="button" onClick={onRetry} className="weq-retry-button">
                      <RefreshCw size={14} aria-hidden />
                      重新加载
                    </button>
                  ) : null}
                </div>
              ) : error ? (
                <div className="weq-deleted-empty">
                  <CloudOff size={26} />
                  <span>{error}</span>
                  {onRetry ? (
                    <button type="button" onClick={onRetry} className="weq-retry-button">
                      <RefreshCw size={14} aria-hidden />
                      重试
                    </button>
                  ) : null}
                </div>
              ) : visibleMessages.length === 0 && !hasMore ? (
                <div className="weq-deleted-empty">
                  <CloudOff size={26} />
                  <span className="weq-gap-empty-hint">
                    {emptyText ?? (preview ? '没有本地聊天记录' : '没有可拉取的消息')}
                  </span>
                  {preview && hasNewer && onJumpLatest ? (
                    <button type="button" className="weq-retry-button" onClick={onJumpLatest}>
                      回到最新消息
                    </button>
                  ) : null}
                </div>
              ) : (
                <div ref={historyRef}>
                  {preview ? (
                    <div className="weq-gap-footer weq-gap-history-top">
                      {loadingMore ? (
                        <span role="status" className="weq-gap-footer-spin">
                          <RefreshCw size={13} className="weq-gap-spin" />
                          正在加载更早的消息…
                          {onCancelMore ? (
                            <button
                              type="button"
                              onClick={onCancelMore}
                              className="weq-gap-footer-cancel"
                            >
                              停止加载更多
                            </button>
                          ) : null}
                        </span>
                      ) : moreCancelled ? (
                        <span role="status" className="weq-gap-footer-spin">
                          已停止加载更多
                          <button
                            type="button"
                            onClick={requestEarlier}
                            className="weq-retry-button"
                          >
                            <RefreshCw size={13} aria-hidden />
                            继续加载
                          </button>
                        </span>
                      ) : moreFailed ? (
                        <button type="button" onClick={requestEarlier} className="weq-retry-button">
                          <RefreshCw size={14} aria-hidden />
                          加载失败，点击重试
                        </button>
                      ) : hasMore ? (
                        <div ref={sentinelRef}>
                          <button
                            type="button"
                            className="weq-gap-history-trigger"
                            onClick={requestEarlier}
                          >
                            向上滚动或点击加载更早消息
                          </button>
                        </div>
                      ) : (
                        <span>已到最早记录</span>
                      )}
                    </div>
                  ) : null}
                  {visibleMessages.map((message, index) => {
                    const sender = resolveMessageSender(message, conversation, user);
                    const groupPosition = positions?.[index];
                    const note = messageNotice?.(message);
                    const row = menu.rowProps<HTMLDivElement>(message);
                    const selected = selection?.has(message.id) ?? false;
                    const translation =
                      transforms.translation?.id === message.id ? transforms.translation : null;
                    return (
                      <div
                        key={message.id}
                        className={cn(
                          'weq-preview-message-row',
                          selection && 'weq-message-selectable selection-mode',
                          selected && 'is-selected',
                        )}
                        style={{
                          paddingBlockEnd: messageTimelineSpacing(
                            groupPosition,
                            index === visibleMessages.length - 1,
                          ),
                        }}
                        role={selection ? 'checkbox' : undefined}
                        aria-checked={selection ? selected : undefined}
                        tabIndex={0}
                        {...row}
                        onClickCapture={(event) => {
                          row.onClickCapture?.(event);
                          if (
                            !selection ||
                            event.defaultPrevented ||
                            !(event.target instanceof Node) ||
                            !event.currentTarget.contains(event.target)
                          )
                            return;
                          event.preventDefault();
                          event.stopPropagation();
                          toggleSelection(message.id, event);
                        }}
                        onKeyDownCapture={(event) => {
                          row.onKeyDownCapture?.(event);
                          if (
                            !selection ||
                            event.defaultPrevented ||
                            event.nativeEvent.isComposing ||
                            event.target !== event.currentTarget ||
                            (event.key !== 'Enter' && event.key !== ' ')
                          )
                            return;
                          event.preventDefault();
                          event.stopPropagation();
                          toggleSelection(message.id, event);
                        }}
                      >
                        {selection ? <MessageSelectionMark selected={selected} /> : null}
                        {showTimeDividers ? (
                          <MessageTimeDivider
                            value={message.createdAt}
                            visible={shouldShowMessageTime(
                              visibleMessages[index - 1]?.createdAt,
                              message.createdAt,
                            )}
                            precision={conversation.generated ? 'millisecond' : 'second'}
                          />
                        ) : null}
                        <MessageRow
                          message={message}
                          groupPosition={groupPosition}
                          conversation={conversation}
                          user={user}
                          sender={sender}
                          surface={independent ? 'independent' : 'preview'}
                          showSenderName={showSenderNames}
                          alwaysShowSenderName={independent}
                          alwaysShowTime={independent}
                          renderers={renderers}
                          deleted={deletedIds?.has(deletionIdentity(message.id))}
                          deletedKind={message.deletedKind}
                          recallRevokerName={message.recallRevokerName}
                          grayTipClassName="weq-preview-system-row"
                          onOpenDeviceDetails={menu.openDeviceDetails}
                          onAvatarClick={preview && showSenderProfiles ? openMember : undefined}
                          textResult={
                            translation ? (
                              <MessageTranslationResult
                                {...translation}
                                onCollapse={transforms.collapseTranslation}
                              />
                            ) : undefined
                          }
                          textResultRevision={translation}
                        />
                        {note ? <p className="weq-preview-message-note">{note}</p> : null}
                      </div>
                    );
                  })}
                  {preview && hasNewer && onJumpLatest ? (
                    <div className="weq-gap-footer">
                      <button type="button" className="weq-retry-button" onClick={onJumpLatest}>
                        回到最新消息
                      </button>
                    </div>
                  ) : null}
                  {!preview ? (
                    <div className="weq-gap-footer">
                      {loadingMore ? (
                        <span role="status" className="weq-gap-footer-spin">
                          <RefreshCw size={13} className="weq-gap-spin" />
                          {preview ? '正在加载更早的消息…' : '正在加载更新的消息…'}
                          {onCancelMore ? (
                            <button
                              type="button"
                              onClick={onCancelMore}
                              className="weq-gap-footer-cancel"
                            >
                              停止加载更多
                            </button>
                          ) : null}
                        </span>
                      ) : moreCancelled ? (
                        <span role="status" className="weq-gap-footer-spin">
                          已停止加载更多
                          <button
                            type="button"
                            onClick={loadMore}
                            className="weq-gap-footer-retry weq-retry-button"
                          >
                            <RefreshCw size={13} aria-hidden />
                            继续加载
                          </button>
                        </span>
                      ) : moreFailed ? (
                        <button
                          type="button"
                          className="weq-gap-footer-retry weq-retry-button"
                          onClick={loadMore}
                        >
                          <RefreshCw size={14} aria-hidden />
                          加载失败，点击重试
                        </button>
                      ) : hasMore ? (
                        <div ref={sentinelRef}>
                          {preview ? (
                            <NumericText>{`已加载 ${messages.length} 条，向下加载更早记录`}</NumericText>
                          ) : (
                            <NumericText>{`已加载 ${messages.length} / 共 ${totalCount} 条，向下滚动加载更多`}</NumericText>
                          )}
                        </div>
                      ) : (
                        <span>
                          已加载全部{' '}
                          <span className="weq-number weq-number-inherit">{messages.length}</span>{' '}
                          条
                        </span>
                      )}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
            {selection ? (
              <RecordSelectionBar
                count={pickedMessages.length}
                conversation={conversation}
                binding={binding}
                actions={actions}
                pick={() => pickedMessages}
                isCurrent={() => currentSelection.current === selection}
                onExit={() => {
                  selectionAnchor.current = null;
                  setSelection(null);
                }}
              />
            ) : null}
            {menu.menu}
          </ConvContext.Provider>
        </ForwardKindContext.Provider>
      </div>
      {memberCard ? (
        <MemberProfileCard
          member={memberCard.member}
          anchor={memberCard.anchor}
          groupCode={isGroup ? conversation.id : undefined}
          groupName={isGroup ? conversation.group.name : undefined}
          onClose={() => setMemberCard(null)}
          onOpenChat={
            openChat
              ? () => {
                  setMemberCard(null);
                  onClose();
                  openChat({
                    kind: 'direct',
                    user: memberCard.member,
                    tempSourceGroupCode: isGroup ? conversation.id : undefined,
                    tempSourceGroupName: isGroup ? conversation.group.name : undefined,
                  });
                }
              : undefined
          }
        />
      ) : null}
    </ReplyJumpContext.Provider>
  );
  const previewContent = preview ? (
    <IntentSenseContext.Provider value={transforms.intentContext}>
      {content}
    </IntentSenseContext.Provider>
  ) : (
    content
  );
  return (
    <ChatMediaGallery
      scopeKey={conversation.id}
      conv={conversation.id}
      kind={isGroup ? 'group' : 'c2c'}
      messages={galleryMessages}
    >
      {embedded ? (
        previewContent
      ) : (
        <Modal
          presentation={popoverAnchor ? 'popover' : 'floating'}
          anchor={popoverAnchor}
          anchorPlacement="side"
          fitAnchorHeight={Boolean(popoverAnchor)}
          onClose={onClose}
          width={popoverAnchor ? GROUP_SPEECH_PREVIEW_WIDTH : GAP_MESSAGES_WIDTH}
          className={popoverAnchor ? 'weq-profile-speech-popover' : undefined}
          labelledBy={titleId}
        >
          {previewContent}
        </Modal>
      )}
    </ChatMediaGallery>
  );
}
