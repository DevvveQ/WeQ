// @ts-nocheck
import { z } from 'zod/v3';
import { usePageState } from '../../components/PageSnapshots.shared';
import { directPokePeerId, ProfileChatShortcutContext } from '../../lib/chatNavigation';
import { activateProfile } from '../../lib/profileClick';
import { runForceClick } from '../../lib/forceClick';
import { NumericText } from '../../components/NumericText';
import { TimeLabel } from '../../components/TimeLabel';
import { ReminderCount, ReminderDot } from '../../components/ReminderBadge';
import { ConversationRowContent } from '../../components/sidebar/ConversationRowContent';
import { useUnreadMarkers } from '../../lib/unreadMarkers';
import { occupationText } from '@weqbot/protocol/profile-values';
import {
  Bell,
  BellOff,
  Bot,
  PenLine,
  Pin,
  Mail,
  Eye,
  EyeOff,
  List,
  MessageSquare,
  UsersRound,
  UserRound,
  Circle,
  Smile,
  Clock,
  Minus,
  Ban,
  MinusCircle,
  ChevronRight,
  Trash2,
  RefreshCw,
  Plus,
  Smartphone,
  FolderInput,
  CalendarDays,
  ArrowLeft,
  Newspaper,
  LogOut,
  UserMinus,
  UserRoundX,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  startTransition,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type { ContactMetricRows } from '@weq/service';
import { conversationPinned } from '@weq/service/conversation-order';
import {
  updateConversationOrder,
  reconcileConversationRows,
  type ConversationOrder,
} from '../../lib/conversationListOrder';
import { useEventContextValue } from '../../hooks/useEventContextValue';
import {
  groupFriends,
  groupExtendedGroups,
  directoryTimeSeeds,
  sortFriends,
  sortGroups,
  type FriendSort,
} from '../../lib/contactListOrder';
import {
  friendDirectoryTitle,
  friendSortDetail,
  groupDirectoryTitle,
  groupSortDetail,
} from '../../lib/contactDirectoryPresentation';
import { useContactDirectoryOrder, useFrozenDirectory } from '../../hooks/useContactDirectoryOrder';
import { isNonPersonalContact } from '../../../../shared/contact_metric_policy';
import { ContactDirectoryOrder } from '../../components/ContactDirectoryOrder';
import { QQLevel } from '../../components/QQLevel';
import { SegmentedControl } from '../../components/SegmentedControl';
import { useContactOnlineStatuses } from '../../hooks/useContactOnlineStatuses';
import { createConversationListMatcher } from '../../lib/conversationListSearchText';
import { compilePinyinText, createPinyinMatcher } from '@weq/codec/pinyin-search';
import { formatConversationTime } from '../../lib/conversationTime';
import { useConversationClickTarget } from '../../hooks/useConversationClickTarget';
import { useConversationHoverOrder } from '../../hooks/useConversationHoverOrder';
import { useMobileBack } from '../../hooks/useMobileNavigation';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import { subscribeResponsiveLayout } from '../../lib/responsiveLayout';
import { usePreferenceValue } from '../../lib/clientPreferences';
import { useViewState } from '../../state/view';
import {
  ConversationDirectoryContext,
  ContactDirectoryContext,
} from '../../lib/conversationDirectory';
import { VirtualConversationAvatar } from '../../components/VirtualConversationAvatar';
import { mosaicAvatarMembers } from '../../components/GroupMosaicAvatar.shared';
import { qqAvatarUrl } from '../../components/QqAvatar.shared';
import { WebAvatarScope } from '../../hooks/useAvatarImage';
import { cachedAvatarUrl } from '../../lib/avatarCache';
import { dataSaverActive } from '../../lib/dataSaver';
import { isRemoteClient } from '../../lib/remoteClient';
import { webAvatarCache, webAvatarKey } from '../../lib/webAvatarCache';
import {
  groupRelationship,
  personRelationship,
  RelationshipDirectoryContext,
} from '../../lib/contactRelationship';
import { OnlineStatus } from '../../components/OnlineStatus';
import { SourceGroup } from '../../components/qq-actions/FriendClue';
import { useQQAction } from '../../components/qq-actions/shared.shared';
import {
  useDeleteFriend,
  useGroupExitActions,
} from '../../components/qq-actions/relationshipActions.shared';
import {
  useContentMultiSelect,
  useRequestContentExport,
} from '../../state/contentSelection.shared';
import {
  conversationAnalysisTarget,
  conversationRoamingTarget,
} from '../../lib/conversationActions';
import { ConversationActionsMenu } from '../../components/ConversationActionsMenu';
import { ConversationMenuTarget } from '../../components/ConversationMenuTarget';
import {
  CONVERSATION_VIEWS,
  CONVERSATION_VIEW_LABELS,
  aggregateView,
  conversationSupportsAction,
  conversationViewActions,
  type ConversationView,
} from '../../lib/conversationViews';
import { DirectoryToolbar } from '../../components/DirectoryToolbar';
import { ConversationBatchToolbar } from '../../components/ConversationBatchToolbar';
import { useConversationBatchActions } from '../../components/useConversationBatchActions';
import { useMultiSelection } from '../../hooks/useMultiSelection';
import { FriendConversationActionsMenu } from '../../components/FriendConversationActionsMenu';
import { useFriendDirectory } from '../../components/FriendDirectoryControls.shared';
import { QQExactLookup, type QQExactLookupKind } from '../../components/QQExactLookup';
import {
  allSelectionIdsSelected,
  toggleAllSelectionIds,
  invertSelectionIds,
} from '../../lib/multiSelection';
import { WindowedList } from '../../components/WindowedList';
import { useToastApi } from '../../components/Toast.shared';
import { useThemeStore } from '../../state/theme';
import '../../styles/conversation-directory.css';
import { cn } from './classNames';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import { Avatar, EmptyState, ListSkeleton } from './primitives';
import { isBotConversation } from './conversationDisplay';
import { messageMentionsUser } from './mentions';
import { SUB_ICONS } from '../../lib/onlineStatusIcons';
import { resourceUrl } from '../../lib/resourceUrl';
import { FaceEmoji } from '../../components/FaceEmoji';
import type { PreviewNode } from '../../lib/conversationPreview';
import type {
  Contact,
  ContactSection,
  Conversation,
  ConversationDrafts,
  ContactTab,
  ConversationPreferences,
  OnlineStatusInfo,
  User,
} from './types';
import { GROUP_NOTIFICATION_SECTIONS, groupNotificationMode } from '../../lib/groupNotifications';
import { displayGroupName, displayUserName } from './user';
import { intimateRelationOf } from '../../lib/profileRelations';
import '../../styles/contact-relations.css';
import '../../styles/phone-backup.css';

const VIEW_ICONS = {
  regular: FEATURE_ICONS.messages,
  all: List,
  groupAssistant: UsersRound,
  official: Newspaper,
  service: Mail,
  phoneBackup: Smartphone,
  guild: FEATURE_ICONS.guildDirect,
  hidden: EyeOff,
  deleted: Trash2,
  clone: FEATURE_ICONS.clone,
  assistant: FEATURE_ICONS.assistant,
};

function mergedConversationIcon(mergedKind: Conversation['mergedKind']) {
  if (mergedKind === 'hidden') return VIEW_ICONS.hidden;
  if (mergedKind === 'deleted') return VIEW_ICONS.deleted;
  if (mergedKind === 'guildDirect') return VIEW_ICONS.guild;
  if (mergedKind === 'clone') return VIEW_ICONS.clone;
  if (mergedKind === 'assistant') return VIEW_ICONS.assistant;
  if (mergedKind === 'service') return VIEW_ICONS.service;
  if (mergedKind === 'official') return VIEW_ICONS.official;
  if (mergedKind === 'groupAssistant') return VIEW_ICONS.groupAssistant;
  return UserRound;
}
const VIEW_OPTIONS = CONVERSATION_VIEWS.map((id) => ({ id, Icon: VIEW_ICONS[id] }));

/**
 * Progressive rendering for large lists:
 * render only the first INITIAL_PROGRESSIVE_ROWS rows on the first frame,
 * then append the rest in small batches over following frames, so mounting
 * a list with thousands of rows never blocks the main thread for long.
 * Resets to the first batch whenever the total row count changes.
 */
const INITIAL_PROGRESSIVE_ROWS = 50;
const PROGRESSIVE_BATCH_ROWS = 80;
const PROGRESSIVE_BATCH_MS = 20;

function useProgressiveRowCount(total: number): number {
  const [count, setCount] = useState(() => Math.min(total, INITIAL_PROGRESSIVE_ROWS));

  useEffect(() => {
    setCount(Math.min(total, INITIAL_PROGRESSIVE_ROWS));
  }, [total]);

  // 上一批提交后再安排下一批，主线程繁忙时避免计时器积压成一次大提交。
  useEffect(() => {
    if (count >= total) return;
    const timer = window.setTimeout(() => {
      startTransition(() => setCount(Math.min(count + PROGRESSIVE_BATCH_ROWS, total)));
    }, PROGRESSIVE_BATCH_MS);
    return () => window.clearTimeout(timer);
  }, [count, total]);

  return count;
}

/**
 * 通讯录展开分组可能一次挂上千行：复用 useProgressiveRowCount，首帧只挂首批，
 * 随后按小批量补齐，展开交互与行样式不变。折叠卸载后重新展开会重新渐进挂载。
 */
function ProgressiveContactRows<T>({
  items,
  renderRow,
}: {
  items: readonly T[];
  renderRow: (item: T) => ReactNode;
}) {
  const visibleCount = useProgressiveRowCount(items.length);
  // 追加批次时只创建新行，目录数据或交互状态变化时由父级传入新的 renderRow。
  const rows = useMemo<ReactNode[]>(() => [], [items, renderRow]);
  const end = Math.min(visibleCount, items.length);
  for (let index = rows.length; index < end; index++) rows.push(renderRow(items[index]!));
  return <>{rows.slice(0, end)}</>;
}

/**
 * 会话列表底部的「加载更多」哨兵：滚到可见区域自动拉下一页，同时给出手动按钮兜底。
 */
function ConversationListLoadMore({
  loading,
  onLoadMore,
}: {
  loading?: boolean;
  onLoadMore?: () => void;
}) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !onLoadMore) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((entry) => entry.isIntersecting);
        if (hit && !loading) onLoadMore();
      },
      { rootMargin: '240px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [onLoadMore, loading]);

  return <div ref={sentinelRef} className="conversation-list-load-more" aria-hidden="true" />;
}

const conversationItemKey = (item: Conversation) => item.id;

type ConversationRowListSnapshot = {
  orderedRows: readonly Conversation[];
  activeConversationId: string | null;
  preferences: ConversationPreferences;
  drafts: ConversationDrafts;
  user?: User;
  showPreview: boolean;
  markers: ReturnType<typeof useUnreadMarkers>;
  virtualById: Map<
    string,
    NonNullable<React.ContextType<typeof ConversationDirectoryContext>>['virtual'][number]
  >;
  selectionMode: boolean;
  selectedIds: ReadonlySet<string>;
  contextTargetIds: ReadonlySet<string>;
  locateHighlight: { id: string; revision: number | undefined } | null;
  typingBadges?: ReadonlyMap<string, string>;
  interactionBadges?: ReadonlySet<string>;
  hasPreviewAction: boolean;
  hasPinAction: boolean;
  multiItemProps: ReturnType<typeof useMultiSelection<string>>['itemProps'];
  onIntent: (conversation: Conversation) => void;
  onContextMenu: (conversation: Conversation, event: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown: (conversation: Conversation, event: KeyboardEvent<HTMLButtonElement>) => void;
  onClick: (conversation: Conversation, event: MouseEvent<HTMLButtonElement>) => void;
};

type ConversationRowSlice = {
  active: boolean;
  showPreview: boolean;
  importantMarkers: boolean;
  aggregateUnreadEnabled: boolean;
  draft: string | undefined;
  user: User | undefined;
  muted: boolean;
  pinned: boolean;
  startsPinGroup: boolean;
  endsPinGroup: boolean;
  typingLabel: string | undefined;
  hasInteractionBadge: boolean;
  virtualRow: ConversationRowListSnapshot['virtualById'] extends Map<string, infer V>
    ? V | undefined
    : undefined;
  selectionMode: boolean;
  selected: boolean;
  contextTarget: boolean;
  isLocateTarget: boolean;
  locateRevision: number | undefined;
  canForceClick: boolean;
  canOpenContextMenu: boolean;
  multiProps: ReturnType<ConversationRowListSnapshot['multiItemProps']> | null;
};

function readConversationRowSlice(
  s: ConversationRowListSnapshot,
  conversation: Conversation,
  index: number,
): ConversationRowSlice {
  const pinned = isPinned(conversation, s.preferences);
  const prevRow = index > 0 ? s.orderedRows[index - 1] : undefined;
  const nextRow = index < s.orderedRows.length - 1 ? s.orderedRows[index + 1] : undefined;
  const muted = conversation.generated
    ? Boolean(conversation.preference?.muted)
    : Boolean(
        {
          ...conversation.preference,
          ...s.preferences[conversation.id],
        }.muted,
      );
  return {
    active: conversation.id === s.activeConversationId,
    showPreview: s.showPreview,
    importantMarkers: s.markers.important,
    aggregateUnreadEnabled:
      conversation.type !== 'merged' || Boolean(s.markers.aggregates[conversation.mergedKind]),
    draft: s.drafts[conversation.id] ?? conversation.draftPreview,
    user: s.user,
    muted,
    pinned,
    startsPinGroup: pinned && (!prevRow || !isPinned(prevRow, s.preferences)),
    endsPinGroup: pinned && (!nextRow || !isPinned(nextRow, s.preferences)),
    typingLabel:
      conversation.type === 'direct' && !conversation.generated
        ? s.typingBadges?.get(conversation.id)
        : undefined,
    hasInteractionBadge:
      conversation.type !== 'merged' &&
      Boolean(
        s.interactionBadges?.has(
          `${conversation.type === 'group' ? 'group' : 'c2c'}:${conversation.id}`,
        ),
      ),
    virtualRow: s.virtualById.get(conversation.id),
    selectionMode: s.selectionMode,
    selected: s.selectionMode && s.selectedIds.has(conversation.id),
    contextTarget: s.contextTargetIds.has(conversation.id),
    isLocateTarget: s.locateHighlight?.id === conversation.id,
    locateRevision:
      s.locateHighlight?.id === conversation.id ? s.locateHighlight.revision : undefined,
    canForceClick: !s.selectionMode && conversation.type !== 'merged' && s.hasPreviewAction,
    canOpenContextMenu: conversation.type !== 'merged' || s.hasPinAction,
    multiProps: conversation.type === 'merged' ? null : s.multiItemProps(conversation.id),
  };
}

function conversationRowSlicesEqual(a: ConversationRowSlice, b: ConversationRowSlice): boolean {
  return (
    a.active === b.active &&
    a.showPreview === b.showPreview &&
    a.importantMarkers === b.importantMarkers &&
    a.aggregateUnreadEnabled === b.aggregateUnreadEnabled &&
    a.draft === b.draft &&
    a.user === b.user &&
    a.muted === b.muted &&
    a.pinned === b.pinned &&
    a.startsPinGroup === b.startsPinGroup &&
    a.endsPinGroup === b.endsPinGroup &&
    a.typingLabel === b.typingLabel &&
    a.hasInteractionBadge === b.hasInteractionBadge &&
    a.virtualRow === b.virtualRow &&
    a.selectionMode === b.selectionMode &&
    a.selected === b.selected &&
    a.contextTarget === b.contextTarget &&
    a.isLocateTarget === b.isLocateTarget &&
    a.locateRevision === b.locateRevision &&
    a.canForceClick === b.canForceClick &&
    a.canOpenContextMenu === b.canOpenContextMenu &&
    a.multiProps === b.multiProps
  );
}

class ConversationRowStore {
  snapshot: ConversationRowListSnapshot;
  private listeners = new Set<() => void>();

  constructor(initial: ConversationRowListSnapshot) {
    this.snapshot = initial;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  notify() {
    for (const listener of this.listeners) listener();
  }
}

const ConversationListRow = memo(function ConversationListRow({
  conversation,
  index,
  store,
}: {
  conversation: Conversation;
  index: number;
  store: ConversationRowStore;
}) {
  const sliceRef = useRef<ConversationRowSlice | null>(null);
  const getSnapshot = () => {
    const next = readConversationRowSlice(store.snapshot, conversation, index);
    if (sliceRef.current && conversationRowSlicesEqual(sliceRef.current, next)) {
      return sliceRef.current;
    }
    sliceRef.current = next;
    return next;
  };
  const slice = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
  const {
    active,
    showPreview,
    importantMarkers,
    aggregateUnreadEnabled,
    draft,
    user,
    muted,
    pinned,
    startsPinGroup,
    endsPinGroup,
    typingLabel,
    hasInteractionBadge,
    virtualRow,
    selectionMode,
    selected,
    contextTarget,
    isLocateTarget,
    locateRevision,
    canForceClick,
    canOpenContextMenu,
    multiProps,
  } = slice;
  const updatedAt = conversation.updatedAt;
  const unreadCount = conversation.unreadCount ?? 0;
  const showUnreadCount = unreadCount > 0 && aggregateUnreadEnabled;
  const hasDraft = showPreview && Boolean(draft?.trim());
  const showDraftSummary = hasDraft && !active;
  const lastMessage = conversation.lastMessage;
  const preview = showPreview && !showDraftSummary ? conversationPreviewNodes(conversation) : [];
  // 提醒高亮：来自 48902 的权威标记（特别关心 / @我 …）。
  const highlightKinds = new Set(
    (importantMarkers ? (conversation.highlights ?? []) : []).map((h) => h.kind),
  );
  // @我：优先用 48902 权威标记，回退到本地对消息正文的启发式解析。
  const showMentionAlert =
    importantMarkers &&
    unreadCount > 0 &&
    (highlightKinds.has('atMe') ||
      (conversation.type === 'group' &&
        lastMessage?.body &&
        lastMessage.senderId !== user?.id &&
        messageMentionsUser(lastMessage.body, user)));
  // @全体成员：同属「找你」红色告警类。
  const showAtAll = unreadCount > 0 && highlightKinds.has('atAll');
  // 回复我：同属「找你」红色告警类。
  const showReplyMe = unreadCount > 0 && highlightKinds.has('replyMe');
  // 特别关心：会话存在特别关心好友未读时，行首挂红色标记。
  const showSpecialCare = unreadCount > 0 && highlightKinds.has('specialCare');
  // 新文件：内容类提示（非「找你」告警），行首挂蓝色标记。
  const showNewFile = unreadCount > 0 && highlightKinds.has('newFile');
  // QQ红包：内容类提示，行首挂金色标记。
  const showRedPacket = unreadCount > 0 && highlightKinds.has('redPacket');
  // 群公告：内容类提示（群内广播），行首挂蓝色标记。
  const showGroupAnnouncement = unreadCount > 0 && highlightKinds.has('groupAnnouncement');
  // 群提醒词：命中用户设置的关注词，与「找你」同类，行首挂红色标记。
  const showGroupKeyword = unreadCount > 0 && highlightKinds.has('groupKeyword');
  const showPreviewLine =
    showPreview ||
    showSpecialCare ||
    showMentionAlert ||
    showAtAll ||
    showReplyMe ||
    showGroupKeyword ||
    showNewFile ||
    showGroupAnnouncement ||
    showRedPacket;
  // 命中的关键词（可能多个）；让「[群提醒词]」能区分是哪个词命中的。
  const groupKeywordWords =
    importantMarkers && unreadCount > 0
      ? [
          ...new Set(
            (conversation.highlights ?? [])
              .filter((h) => h.kind === 'groupKeyword' && h.text)
              .map((h) => h.text as string),
          ),
        ]
      : [];
  const reminderTone = muted ? 'muted' : 'notice';

  return (
    <button
      data-conversation-id={conversation.id}
      data-weq-force-click={canForceClick ? 'conversation' : undefined}
      className={cn(
        listRowClass(!selectionMode && (active || contextTarget), 'conversation-row'),
        pinned && 'pinned',
        startsPinGroup && 'pin-start',
        endsPinGroup && 'pin-end',
        isLocateTarget && 'is-locate-target',
        selected && 'is-multiselected',
        contextTarget && 'is-context-target',
      )}
      aria-pressed={selectionMode ? selected : undefined}
      {...(multiProps ?? {})}
      onPointerEnter={() => store.snapshot.onIntent(conversation)}
      onFocus={() => store.snapshot.onIntent(conversation)}
      onContextMenu={(event) => {
        event.preventDefault();
        if (!canOpenContextMenu) return;
        store.snapshot.onContextMenu(conversation, event);
      }}
      onKeyDown={(event) => {
        if (!canOpenContextMenu) return;
        store.snapshot.onKeyDown(conversation, event);
      }}
      onClick={(event) => store.snapshot.onClick(conversation, event)}
    >
      {isLocateTarget ? (
        <span
          key={locateRevision}
          className="weq-conversation-locate-highlight"
          aria-hidden="true"
        />
      ) : null}
      {conversation.type === 'merged' ? (
        <span className={cn('avatar', 'has-default', 'merged-avatar')}>
          {(() => {
            const MergedIcon = mergedConversationIcon(conversation.mergedKind);
            return <MergedIcon size={20} strokeWidth={2} aria-hidden />;
          })()}
        </span>
      ) : conversation.generated?.kind === 'assistant' ? (
        <span className={cn('avatar', 'has-default', 'merged-avatar')}>
          <FEATURE_ICONS.assistant size={20} aria-hidden />
        </span>
      ) : virtualRow ? (
        <VirtualConversationAvatar item={virtualRow} />
      ) : (
        <Avatar
          resolution="small"
          name={conversationTitle(conversation)}
          avatarUrl={conversationAvatarUrl(conversation)}
          seed={conversationSeed(conversation)}
        />
      )}
      <ConversationRowContent
        title={
          <>
            <span className={cn('row-title-text')}>{conversationTitle(conversation)}</span>
            {virtualRow ? (
              <small
                className={cn(
                  'weq-conversation-virtual',
                  virtualRow.kind === 'group' ? 'is-group' : 'is-persona',
                )}
                title={virtualRow.kind === 'group' ? '克隆群聊' : '克隆体'}
                aria-label="虚拟会话"
              >
                {virtualRow.kind === 'group' ? (
                  <FEATURE_ICONS.cloneGroup size={11} aria-hidden />
                ) : (
                  <FEATURE_ICONS.clone size={11} aria-hidden />
                )}
              </small>
            ) : null}
            {isBotConversation(conversation) ? (
              <small className={cn('bot-badge')} aria-label="机器人" title="机器人">
                <Bot size={12} strokeWidth={2.4} />
              </small>
            ) : null}
            {conversation.sourceTag ? (
              <small
                className={cn('weq-phone-backup-tag')}
                title={`来自手机备份：${conversation.sourceTag}`}
                aria-label={`来自手机备份：${conversation.sourceTag}`}
              >
                {conversation.sourceTag}
              </small>
            ) : null}
          </>
        }
        hasDraft={hasDraft}
        preview={
          !showPreviewLine ? null : showDraftSummary ? (
            <span className={cn('row-draft-text')}>
              {conversation.generated ? draft : formatDraftPreview(draft)}
            </span>
          ) : (
            <span className={cn('row-message-preview')}>
              {showSpecialCare ? (
                <span className={cn('row-specialcare-alert')}>[特别关心]</span>
              ) : null}
              {showMentionAlert ? <span className={cn('row-mention-alert')}>[有人@我]</span> : null}
              {showAtAll ? <span className={cn('row-mention-alert')}>[@全体]</span> : null}
              {showReplyMe ? <span className={cn('row-mention-alert')}>[有人回复我]</span> : null}
              {showGroupKeyword ? (
                <span className={cn('row-mention-alert')}>
                  {groupKeywordWords.length > 0
                    ? `[群提醒词：${groupKeywordWords.join('、')}]`
                    : '[群提醒词]'}
                </span>
              ) : null}
              {showNewFile ? <span className={cn('row-newfile-alert')}>[新文件]</span> : null}
              {showGroupAnnouncement ? (
                <span className={cn('row-newfile-alert')}>[群公告]</span>
              ) : null}
              {showRedPacket ? <span className={cn('row-redpacket-alert')}>[红包]</span> : null}
              {preview.length ? <PreviewNodes nodes={preview} /> : null}
            </span>
          )
        }
        time={
          <>
            {pinned ? (
              <Pin className={cn('row-pinned')} size={12} aria-label="置顶" title="置顶会话" />
            ) : null}
            {conversation.hidden ? (
              <EyeOff
                className={cn('row-hidden')}
                size={12}
                aria-label="隐藏会话"
                title="隐藏会话"
              />
            ) : null}
            <TimeLabel value={updatedAt} tabbable={false}>
              {formatConversationTime(updatedAt)}
            </TimeLabel>
          </>
        }
        status={
          showUnreadCount ? (
            <ReminderCount count={unreadCount} tone={reminderTone} className="row-unread" />
          ) : typingLabel ? (
            <ReminderDot
              className={cn(
                'row-unread',
                typingLabel === '对方正在输入' && 'row-unread-typing-live',
              )}
              tone={reminderTone}
              role="img"
              aria-label={typingLabel}
              title={typingLabel}
            />
          ) : hasInteractionBadge ? (
            <ReminderDot
              className="row-unread"
              tone={reminderTone}
              role="img"
              aria-label="有新互动"
              title="有新互动"
            />
          ) : !unreadCount && muted ? (
            <BellOff className="row-muted" size={12} strokeWidth={1.65} />
          ) : null
        }
      />
    </button>
  );
});

export const ConversationList = memo(function ConversationList({
  active = true,
  conversations,
  activeConversationId,
  preferences,
  drafts,
  user,
  onSelect,
  loading,
  onLoadMore,
  hasMore,
  loadingMore,
}: {
  active?: boolean;
  conversations: Conversation[];
  activeConversationId: string | null;
  preferences: ConversationPreferences;
  drafts: ConversationDrafts;
  user?: User;
  onSelect: (conversationId: string, event?: React.MouseEvent) => void;
  loading?: boolean;
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
}) {
  const directory = useContext(ConversationDirectoryContext);
  const profileShortcut = useContext(ProfileChatShortcutContext);
  const markers = useUnreadMarkers();
  const directoryRef = useRef<HTMLDivElement>(null);
  const mobile = useMobileWebLayout();
  useMobileBack(
    mobile && active && Boolean(directory?.returnToRegular),
    () => directory?.onReturnToRegular?.(),
    5,
    () => directoryRef.current,
  );
  const requestExport = useRequestContentExport();
  const batch = useConversationBatchActions(conversations);
  const [actionMenu, setActionMenu] = useState<{
    conversation: Conversation;
    ids: string[];
    anchor: HTMLElement;
    x: number;
    y: number;
  } | null>(null);
  const [localView, setLocalView] = useState<ConversationView>('regular');
  const view = directory?.view ?? localView;
  const createAssistantDirectly = view === 'assistant';
  const createLabel = createAssistantDirectly ? '新建 WeQ 助手会话' : '添加会话';
  const aiCreateBlockedReason = directory?.aiCreateBlockedReason;
  const ViewIcon = VIEW_ICONS[view];
  const searchReturnView = directory?.searchReturnView;
  const backView = searchReturnView ?? (directory?.returnToRegular ? 'regular' : undefined);
  const backLabel = backView ? `返回${CONVERSATION_VIEW_LABELS[backView]}` : undefined;
  const onBack = searchReturnView ? directory?.onReturnToSearchView : directory?.onReturnToRegular;
  const setView = directory?.onViewChange ?? setLocalView;
  const [queries, setQueries] = useState<Partial<Record<ConversationView, string>>>({});
  const keyword = queries[view] ?? '';
  useImperativeHandle(directory?.readListQuery, () => () => keyword, [keyword]);
  const setKeyword = useCallback(
    (value: string) => setQueries((current) => ({ ...current, [view]: value })),
    [view],
  );
  const scrollPositions = useRef(new Map<string, number>());
  const [scopeOpen, setScopeOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [lookupOpen, setLookupOpen] = useState<QQExactLookupKind | null>(null);
  const [selectingAll, setSelectingAll] = useState(false);
  const invertFrom = useRef<Set<string> | null>(null);
  const createMenuRef = useRef<HTMLDivElement>(null);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const {
    selectionMode,
    selectedIds,
    setSelectedIds,
    setSelectionMode,
    removeSelectedIds,
    anchorRef,
  } = useContentMultiSelect({ kind: 'conversations', container: 'main-list' });
  const viewportRef = useRef<HTMLDivElement>(null);
  const [listSize, setListSize] = useState<{ listHeight: number; rowHeight: number } | null>(null);
  const { listHeight, rowHeight } = listSize ?? { listHeight: 600, rowHeight: 62 };
  const density = useThemeStore((state) => state.density);
  const componentStyle = useThemeStore((state) => state.componentStyle);
  const menuRef = useRef<HTMLDivElement>(null);
  // 按 key 细粒度订阅：其它偏好写入或账号状态同步不再重渲染整个会话列表。
  const keepPosition = usePreferenceValue('keepConversationPositionOnHover');
  const showPreview = usePreferenceValue('showConversationPreview');
  const account = useViewState((state) => state.openedUin);
  const listKey = `${account}:${view}:${keyword}`;
  const reportVisibleConversations = directory?.onVisibleConversations;
  const onVisibleRows = useCallback(
    (rows: readonly Conversation[]) =>
      reportVisibleConversations?.(active ? rows : [], !selectionMode),
    [active, reportVisibleConversations, selectionMode],
  );
  const avatarScope = useContext(WebAvatarScope);
  const virtualRows = directory?.virtual;
  const virtualById = useMemo(() => {
    const index = new Map<string, NonNullable<typeof virtualRows>[number]>();
    for (const row of virtualRows ?? []) if (!index.has(row.id)) index.set(row.id, row);
    return index;
  }, [virtualRows]);
  const preloadFirstAvatars = useCallback(
    (rows: readonly Conversation[]) => {
      if (!avatarScope || document.visibilityState === 'hidden') return;
      const release: (() => void)[] = [];
      const small = dataSaverActive();
      const preload = (url: string | null | undefined, resolution: 'small' | 'big') => {
        const source = cachedAvatarUrl(url, resolution);
        const key = source && webAvatarKey(avatarScope, source);
        const cancel = key ? webAvatarCache.preload(key) : undefined;
        if (cancel) release.push(cancel);
      };
      for (const row of rows) {
        if (row.type === 'merged' || row.generated?.kind === 'assistant') continue;
        const virtual = virtualById.get(row.id);
        if (virtual) {
          const members =
            virtual.kind === 'group' && virtual.memberUins?.length
              ? mosaicAvatarMembers(virtual.memberUins)
              : virtual.uin
                ? [virtual.uin]
                : [];
          for (const uin of members) preload(qqAvatarUrl(uin), small ? 'small' : 'big');
        } else preload(conversationAvatarUrl(row), 'small');
      }
      return () => {
        for (const cancel of release) cancel();
      };
    },
    [avatarScope, virtualById],
  );
  const directoryError = directory?.loadingError;
  const retryDirectory = directory?.onRetry ?? onLoadMore;
  const toast = useToastApi(null);
  useEffect(() => {
    if (!active || !directoryError) return;
    const key = 'conversation-directory-read';
    toast.push({
      key,
      event: 'failure',
      tone: 'error',
      durationKind: 'long',
      title: '会话读取失败',
      summary: directoryError,
      system: false,
      action: retryDirectory
        ? { label: '重试', icon: 'reload', run: retryDirectory, keepOpen: true }
        : undefined,
    });
    return () => toast.resolve(key);
  }, [active, account, view, directoryError, retryDirectory, toast]);
  useImperativeHandle(
    directory?.captureListPosition,
    () => () => {
      const top = scrollPositions.current.get(listKey) ?? 0;
      return () => {
        scrollPositions.current.set(listKey, top);
        setKeyword(keyword);
      };
    },
    [listKey, keyword, setKeyword],
  );
  const [pointerInside, setPointerInside] = useState(false);
  useEffect(() => {
    const clear = () => setPointerInside(false);
    window.addEventListener('blur', clear);
    return () => window.removeEventListener('blur', clear);
  }, []);
  useEffect(() => setActionMenu(null), [account, view, keyword]);
  useEffect(() => {
    setCreateOpen(false);
    setSelectedIds(new Set());
    setSelectionMode(false);
    setSelectingAll(false);
    anchorRef.current = null;
  }, [view, account, setSelectedIds, setSelectionMode, anchorRef]);
  // 克隆和助手列表不分页；用完整列表核对删除结果，搜索过滤不改变选区。
  const generatedRows = view === 'clone' || view === 'assistant' ? directory?.rows : undefined;
  useEffect(() => {
    if (!generatedRows || loading || !selectedIds.size) return;
    const availableIds = new Set(generatedRows.map((row) => row.id));
    const removed = [...selectedIds].filter((id) => !availableIds.has(id));
    if (removed.length === selectedIds.size) setSelectionMode(false);
    else if (removed.length) removeSelectedIds(removed);
  }, [generatedRows, loading, selectedIds, removeSelectedIds, setSelectionMode]);
  const previousOrder = useRef<ConversationOrder<Conversation> | undefined>(undefined);
  const order = useMemo(() => {
    const rows = directory?.rows ?? conversations;
    const visible = keyword.trim() ? rows.filter(createConversationListMatcher(keyword)) : rows;
    return updateConversationOrder(visible, previousOrder.current, preferences);
  }, [conversations, preferences, directory?.rows, keyword]);
  useLayoutEffect(() => {
    previousOrder.current = order;
  }, [order]);
  const orderedRows = useConversationHoverOrder(
    order.rows,
    keepPosition && (pointerInside || Boolean(actionMenu)),
    listKey,
  );
  useEffect(() => {
    if (actionMenu && !order.rows.some((row) => row.id === actionMenu.conversation.id))
      setActionMenu(null);
  }, [actionMenu, order.rows]);
  const contextTargetIds = useMemo(
    () => new Set(actionMenu ? [actionMenu.conversation.id, ...actionMenu.ids] : []),
    [actionMenu],
  );
  const aggregateMenu = actionMenu?.conversation.type === 'merged';
  const singleMenuConversation =
    actionMenu?.ids.length === 1 && actionMenu.conversation.type !== 'merged'
      ? actionMenu.conversation
      : null;
  const selectConversation = (id: string, event: React.MouseEvent) => {
    const row = orderedRows.find((item) => item.id === id);
    if (!row) return;
    if (row.type === 'merged') {
      setView(aggregateView(row.mergedKind), true);
      return;
    }
    if (row.generated?.kind === 'assistant') {
      directory?.onAssistant?.(row.generated.sessionId);
      return;
    }
    const virtual = virtualById.get(id);
    if (virtual) directory.onVirtual(virtual);
    else onSelect(id, event);
  };
  const clickTargetProps = useConversationClickTarget({
    rows: orderedRows,
    enabled: !selectionMode,
    resetKey: `${view}:${keyword}`,
    onSelect: selectConversation,
  });
  const filteredIds = useMemo(
    () => orderedRows.filter((row) => row.type !== 'merged').map((row) => row.id),
    [orderedRows],
  );
  const filteredIdSet = useMemo(() => new Set(filteredIds), [filteredIds]);
  const rowSelectedIds = new Set(selectedIds);
  const menuIds = (conversation: Conversation) =>
    conversation.type === 'merged'
      ? [conversation.id]
      : selectionMode && rowSelectedIds.has(conversation.id)
        ? [...selectedIds]
        : [conversation.id];
  const allSelected = allSelectionIdsSelected(filteredIds, selectedIds);
  const toggleAll = () => {
    invertFrom.current = null;
    if (selectingAll) {
      setSelectingAll(false);
      return;
    }
    if (hasMore || loading) {
      setSelectionMode(true);
      setSelectingAll(true);
      onLoadMore?.();
      return;
    }
    setSelectedIds(toggleAllSelectionIds(filteredIds, selectedIds));
  };
  useEffect(() => {
    if (!selectingAll) return;
    if (!selectionMode || directory?.loadingError) {
      invertFrom.current = null;
      setSelectingAll(false);
      return;
    }
    if (!hasMore && !loadingMore && !loading) {
      const original = invertFrom.current;
      setSelectedIds((current) =>
        original
          ? invertSelectionIds(filteredIds, original)
          : new Set([...current, ...filteredIds]),
      );
      invertFrom.current = null;
      setSelectingAll(false);
    } else if (hasMore && !loadingMore) onLoadMore?.();
  }, [
    selectingAll,
    selectionMode,
    hasMore,
    loadingMore,
    loading,
    directory?.loadingError,
    filteredIds,
    onLoadMore,
    setSelectedIds,
  ]);
  const multi = useMultiSelection({
    anchorRef,
    ids: filteredIds,
    selected: rowSelectedIds,
    onChange: (ids) => {
      invertFrom.current = null;
      if ((hasMore || loading) && filteredIds.length && filteredIds.every((id) => ids.has(id))) {
        setSelectingAll(true);
        onLoadMore?.();
        return;
      }
      setSelectingAll(false);
      setSelectedIds(new Set([...ids].filter((id) => filteredIdSet.has(id))));
    },
    enabled: selectionMode,
    onStart: () => setSelectionMode(true),
    onExit: () => setSelectionMode(false),
  });

  const locateId = directory?.locate?.id;
  const locateRevision = directory?.locate?.revision;
  const focusRequest = multi.focusRequest;
  const scrollToFocus = focusRequest && focusRequest.revision > (locateRevision ?? 0);
  const handledLocate = useRef('');
  const [locateHighlight, setLocateHighlight] = useState<{
    id: string;
    revision: number | undefined;
  } | null>(null);
  const locateAvailable =
    Boolean(locateId) && !keyword && orderedRows.some((row) => row.id === locateId);
  useEffect(() => {
    if (!locateId || !locateAvailable) {
      setLocateHighlight(null);
      return;
    }
    setLocateHighlight({ id: locateId, revision: locateRevision });
    const timer = window.setTimeout(() => setLocateHighlight(null), 1500);
    return () => window.clearTimeout(timer);
  }, [locateId, locateRevision, locateAvailable]);
  useEffect(() => {
    const request = `${locateId}:${locateRevision}`;
    if (!locateId || handledLocate.current === request) return;
    handledLocate.current = request;
    setKeyword('');
  }, [locateId, locateRevision, setKeyword]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    // 行高仅在密度、外观或响应式断点切换时变化，不在逐像素缩放回调里反复 getComputedStyle。
    const readRowHeight = () => {
      const current = viewportRef.current;
      if (!current) return 62;
      const configured = Number.parseFloat(
        getComputedStyle(current).getPropertyValue('--weq-conversation-row-height'),
      );
      return Number.isFinite(configured) && configured > 0 ? configured : 62;
    };
    let resizeFrame: number | null = null;
    const measure = () => {
      if (resizeFrame !== null) {
        window.cancelAnimationFrame(resizeFrame);
        resizeFrame = null;
      }
      const current = viewportRef.current;
      if (!current) return;
      const listHeight = current.clientHeight;
      const rowHeight = readRowHeight();
      setListSize((previous) =>
        previous?.listHeight === listHeight && previous.rowHeight === rowHeight
          ? previous
          : { listHeight, rowHeight },
      );
    };
    const scheduleMeasure = () => {
      if (resizeFrame === null) resizeFrame = window.requestAnimationFrame(measure);
    };
    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(viewport);
    const unsubscribeLayout = subscribeResponsiveLayout(scheduleMeasure);
    const compactMedia = window.matchMedia?.('(max-width: 720px)');
    compactMedia?.addEventListener('change', scheduleMeasure);
    return () => {
      observer.disconnect();
      unsubscribeLayout();
      compactMedia?.removeEventListener('change', scheduleMeasure);
      if (resizeFrame !== null) window.cancelAnimationFrame(resizeFrame);
    };
  }, [density, componentStyle]);
  useEffect(() => {
    if (keyword && hasMore && !loadingMore) onLoadMore?.();
  }, [keyword, hasMore, loadingMore, onLoadMore]);
  useEffect(() => {
    if (!scopeOpen) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target))
        setScopeOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setScopeOpen(false);
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [scopeOpen]);
  useEffect(() => {
    if (!createOpen) return;
    createMenuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus();
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && !createMenuRef.current?.contains(event.target))
        setCreateOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setCreateOpen(false);
      createTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [createOpen]);

  const nextRowSnapshot: ConversationRowListSnapshot = {
    orderedRows,
    activeConversationId,
    preferences,
    drafts,
    user,
    showPreview,
    markers,
    virtualById,
    selectionMode,
    selectedIds: rowSelectedIds,
    contextTargetIds,
    locateHighlight,
    typingBadges: directory?.typingBadges,
    interactionBadges: directory?.interactionBadges,
    hasPreviewAction: Boolean(directory?.onPreview),
    hasPinAction: Boolean(directory?.onPin),
    multiItemProps: multi.itemProps,
    onIntent: (conversation) => {
      if (!selectionMode) directory?.onConversationIntent?.(conversation);
    },
    onContextMenu: (conversation, event) => {
      setActionMenu({
        conversation,
        ids: menuIds(conversation),
        anchor: event.currentTarget,
        x: event.clientX,
        y: event.clientY,
      });
    },
    onKeyDown: (conversation, event) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      setActionMenu({
        conversation,
        ids: menuIds(conversation),
        anchor: event.currentTarget,
        x: rect.left + 20,
        y: rect.top + 20,
      });
    },
    onClick: (conversation, event) => {
      if (
        runForceClick(event.nativeEvent, 'conversation', () => {
          if (selectionMode || conversation.type === 'merged' || !directory?.onPreview)
            return false;
          setActionMenu(null);
          directory.onPreview(conversation);
          return true;
        })
      )
        return;
      selectConversation(conversation.id, event);
    },
  };
  const rowStoreRef = useRef<ConversationRowStore | null>(null);
  if (!rowStoreRef.current) rowStoreRef.current = new ConversationRowStore(nextRowSnapshot);
  else rowStoreRef.current.snapshot = nextRowSnapshot;
  const rowStore = rowStoreRef.current;
  useLayoutEffect(() => {
    rowStore.snapshot = nextRowSnapshot;
    rowStore.notify();
  });
  const handleScrollTopChange = useCallback(
    (top: number) => {
      scrollPositions.current.set(listKey, top);
    },
    [listKey],
  );
  const layoutMotion = useMemo(
    () => ({ paused: Boolean(loading || loadingMore) }),
    [loading, loadingMore],
  );
  // 保持 renderItem 引用恒定，让 WindowedRow memo 生效；列表级变化按行切片定向通知。
  const renderConversationRow = useCallback(
    (conversation: Conversation, index: number) => (
      <ConversationListRow conversation={conversation} index={index} store={rowStore} />
    ),
    [rowStore],
  );

  const interruptUnreadCycle = (event: React.SyntheticEvent<HTMLElement>) => {
    // 排除从菜单、弹窗等 Portal 冒泡的交互；程序滚动不会产生此处监听的输入事件。
    if (event.currentTarget.contains(event.target as Node)) directory?.onListInteraction?.();
  };
  const stackedSubdirectory = mobile && Boolean(directory?.returnToRegular);
  const regularUnderlay = (() => {
    if (!stackedSubdirectory) return null;
    const regularRows = directory?.views?.regular ?? [];
    const regularKey = `${account}:regular:${queries.regular ?? ''}`;
    const regularScrollTop = scrollPositions.current.get(regularKey) ?? 0;
    const safeRowHeight = Math.max(rowHeight, 1);
    const startIndex = Math.max(0, Math.floor(regularScrollTop / safeRowHeight));
    const visibleCount = Math.ceil(Math.max(listHeight, 1) / safeRowHeight) + 2;
    const slice = regularRows.slice(startIndex, startIndex + visibleCount);
    const offsetY = -(regularScrollTop % safeRowHeight);
    return (
      <div
        className="weq-mobile-layer-base weq-conversation-regular-underlay"
        inert
        aria-hidden="true"
      >
        <div className="weq-conversation-regular-underlay-toolbar" />
        <div className="weq-conversation-regular-underlay-viewport">
          <div
            className="weq-conversation-regular-underlay-rows"
            style={{ transform: `translate3d(0, ${offsetY}px, 0)` }}
          >
            {slice.map((conversation) => (
              <div
                key={conversation.id}
                className={listRowClass(false, 'conversation-row')}
                style={{ height: `${safeRowHeight}px` }}
              >
                {conversation.type === 'merged' ? (
                  <span className="merged-avatar">
                    {(() => {
                      const MergedIcon = mergedConversationIcon(conversation.mergedKind);
                      return <MergedIcon size={20} strokeWidth={2} aria-hidden />;
                    })()}
                  </span>
                ) : (
                  <Avatar
                    resolution="small"
                    name={conversationTitle(conversation)}
                    avatarUrl={conversationAvatarUrl(conversation)}
                    seed={conversationSeed(conversation)}
                  />
                )}
                <ConversationRowContent
                  title={<span className="row-title-text">{conversationTitle(conversation)}</span>}
                  preview={
                    showPreview ? (
                      <PreviewNodes nodes={conversationPreviewNodes(conversation)} />
                    ) : null
                  }
                  meta={
                    conversation.updatedAt ? (
                      <TimeLabel value={conversation.updatedAt}>
                        {formatConversationTime(conversation.updatedAt)}
                      </TimeLabel>
                    ) : null
                  }
                />
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  })();
  const directoryNode = (
    <div
      className={cn(
        'list-stack weq-conversation-directory',
        stackedSubdirectory && 'weq-mobile-layer-detail',
      )}
      {...multi.rootProps}
      ref={(element) => {
        directoryRef.current = element;
        multi.rootProps.ref(element);
      }}
      onPointerDownCapture={(event) => {
        multi.rootProps.onPointerDownCapture(event);
        if (event.pointerType === 'mouse') interruptUnreadCycle(event);
      }}
      onClickCapture={interruptUnreadCycle}
      onContextMenuCapture={interruptUnreadCycle}
      onWheelCapture={interruptUnreadCycle}
      onTouchMoveCapture={interruptUnreadCycle}
      onPointerOverCapture={(event) => {
        if (event.pointerType === 'mouse')
          setPointerInside(event.currentTarget.contains(event.target));
      }}
      onPointerOutCapture={(event) => {
        if (event.pointerType === 'mouse' && !event.currentTarget.contains(event.relatedTarget))
          setPointerInside(false);
      }}
    >
      <DirectoryToolbar
        key={view}
        noun="会话"
        query={keyword}
        onQuery={setKeyword}
        selecting={selectionMode}
        onSelecting={setSelectionMode}
        count={selectedIds.size}
        allSelected={allSelected}
        onSelectAll={toggleAll}
        selectingAll={selectingAll}
        onInvert={() => {
          if (hasMore || loading) {
            invertFrom.current = new Set(selectedIds);
            setSelectingAll(true);
            onLoadMore?.();
          } else setSelectedIds(invertSelectionIds(filteredIds, selectedIds));
        }}
        endAction={(searching, closeSearch) => (
          <div className="weq-directory-scope" ref={createMenuRef}>
            <button
              ref={createTriggerRef}
              type="button"
              title={
                searching
                  ? '退出搜索会话'
                  : (createAssistantDirectly && aiCreateBlockedReason) || createLabel
              }
              aria-label={searching ? '退出搜索会话' : createLabel}
              aria-haspopup={searching || createAssistantDirectly ? undefined : 'menu'}
              aria-expanded={searching || createAssistantDirectly ? undefined : createOpen}
              disabled={
                !searching &&
                (createAssistantDirectly
                  ? Boolean(aiCreateBlockedReason) || !directory?.onCreateAssistant
                  : !directory)
              }
              onClick={() => {
                if (searching) {
                  setCreateOpen(false);
                  closeSearch();
                  return;
                }
                setScopeOpen(false);
                if (createAssistantDirectly) directory?.onCreateAssistant?.();
                else setCreateOpen(!createOpen);
              }}
              onKeyDown={(event) => {
                if (searching || createAssistantDirectly || event.key !== 'ArrowDown') return;
                event.preventDefault();
                setScopeOpen(false);
                setCreateOpen(true);
              }}
            >
              <Plus size={16} className="weq-directory-add-icon" />
            </button>
            {createOpen && !searching && !createAssistantDirectly ? (
              <div role="menu" className="weq-directory-scope-menu" aria-label="添加会话菜单">
                {view !== 'clone' && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setCreateOpen(false);
                        setLookupOpen('user');
                      }}
                    >
                      <UserRound size={16} />
                      QQ 号搜索
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setCreateOpen(false);
                        setLookupOpen('group');
                      }}
                    >
                      <UsersRound size={16} />
                      群号搜索
                    </button>
                    <div className="weq-directory-scope-divider" role="separator" />
                  </>
                )}
                <button
                  type="button"
                  role="menuitem"
                  title={aiCreateBlockedReason}
                  disabled={Boolean(aiCreateBlockedReason)}
                  onKeyDown={(event) => {
                    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key))
                      event.preventDefault();
                    if (event.key === 'Tab') setCreateOpen(false);
                  }}
                  onClick={() => {
                    setCreateOpen(false);
                    directory?.onCreate();
                  }}
                >
                  <FEATURE_ICONS.clone size={16} />
                  新建好友克隆
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onKeyDown={(event) => {
                    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key))
                      event.preventDefault();
                    if (event.key === 'Tab') setCreateOpen(false);
                  }}
                  onClick={() => {
                    setCreateOpen(false);
                    if (directory?.onCreateGroup) directory.onCreateGroup();
                  }}
                  title={aiCreateBlockedReason}
                  disabled={Boolean(aiCreateBlockedReason) || !directory?.onCreateGroup}
                >
                  <FEATURE_ICONS.cloneGroup size={16} />
                  新建克隆体群聊
                </button>
                {view !== 'clone' && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCreateOpen(false);
                      directory?.onCreateAssistant?.();
                    }}
                    title={aiCreateBlockedReason}
                    disabled={Boolean(aiCreateBlockedReason) || !directory?.onCreateAssistant}
                  >
                    <FEATURE_ICONS.assistant size={16} />
                    新建 WeQ 助手会话
                  </button>
                )}
                <div className="weq-directory-scope-divider" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateOpen(false);
                    directory?.onOpenPhoneBackup?.();
                  }}
                  disabled={!directory?.onOpenPhoneBackup}
                >
                  <Smartphone size={16} />
                  手机备份目录
                </button>
              </div>
            ) : null}
          </div>
        )}
      >
        <div className="weq-directory-scope" ref={menuRef}>
          <button
            type="button"
            title={backLabel ?? `会话视图：${CONVERSATION_VIEW_LABELS[view]}`}
            aria-label={backLabel ?? '会话视图'}
            aria-haspopup={backLabel ? undefined : 'menu'}
            aria-expanded={backLabel ? undefined : scopeOpen}
            onClick={() => {
              setCreateOpen(false);
              if (backLabel) {
                setScopeOpen(false);
                onBack?.();
                return;
              }
              setScopeOpen(!scopeOpen);
            }}
          >
            {backLabel ? <ArrowLeft size={16} /> : <ViewIcon size={16} />}
          </button>
          {scopeOpen && !backLabel ? (
            <div role="menu" className="weq-directory-scope-menu" aria-label="会话视图">
              {VIEW_OPTIONS.map(({ id: item, Icon: ItemIcon }) => (
                <button
                  key={item}
                  type="button"
                  role="menuitemradio"
                  aria-checked={view === item}
                  onClick={() => {
                    setView(item, false);
                    setScopeOpen(false);
                  }}
                >
                  <ItemIcon size={16} />
                  {CONVERSATION_VIEW_LABELS[item]}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {directory?.onCalendar ? (
          <button
            type="button"
            title="会话日历"
            aria-label="会话日历"
            onClick={() => directory.onCalendar(keyword)}
          >
            <CalendarDays size={16} />
          </button>
        ) : null}
      </DirectoryToolbar>
      {lookupOpen && (
        <QQExactLookup key={lookupOpen} kind={lookupOpen} onClose={() => setLookupOpen(null)} />
      )}
      {loading && !orderedRows.length ? <ListSkeleton rows={9} /> : null}
      {!loading && !orderedRows.length ? (
        <EmptyState
          title="暂无会话"
          body={
            view === 'phoneBackup'
              ? '在「添加会话 → 手机备份目录」里添加手机备份后，从历史记录点「打开查看」'
              : ''
          }
          icon={view === 'phoneBackup' ? <Smartphone /> : <MessageSquare />}
        />
      ) : null}
      <div className="weq-conversation-viewport" ref={viewportRef} {...clickTargetProps}>
        <WindowedList
          bufferScreens={1}
          items={orderedRows}
          onBufferedItems={active && showPreview ? directory?.onPreviewWindow : undefined}
          onVisibleItems={reportVisibleConversations ? onVisibleRows : undefined}
          onInitialVisibleItems={
            active && avatarScope && listHeight > 0 && listSize && isRemoteClient()
              ? preloadFirstAvatars
              : undefined
          }
          rowHeight={rowHeight}
          height={Math.max(1, listHeight)}
          resetKey={listKey}
          layoutMotion={layoutMotion}
          restoreScrollTop={scrollPositions.current.get(listKey) ?? 0}
          onScrollTopChange={handleScrollTopChange}
          itemKey={conversationItemKey}
          scrollToKey={scrollToFocus ? focusRequest.id : !keyword ? locateId : null}
          scrollRevision={Math.max(focusRequest?.revision ?? 0, locateRevision ?? 0)}
          scrollAlign={scrollToFocus ? undefined : directory?.locate?.align}
          onNearEnd={hasMore && !loadingMore ? onLoadMore : undefined}
          className="weq-conversation-window"
          renderItem={renderConversationRow}
        />
      </div>
      {hasMore ? <ConversationListLoadMore loading={loadingMore} onLoadMore={onLoadMore} /> : null}
      {selectionMode ? (
        <ConversationBatchToolbar
          conversations={directory?.rows ?? conversations}
          ids={[...selectedIds]}
          busy={selectingAll}
          view={view}
        />
      ) : null}
      {actionMenu ? (
        <FriendConversationActionsMenu
          friendUid={
            actionMenu.ids.length === 1 &&
            actionMenu.conversation.type === 'direct' &&
            conversationSupportsAction(actionMenu.conversation, 'read') &&
            actionMenu.conversation.otherUser.kind !== 'bot'
              ? actionMenu.conversation.otherUser.id
              : undefined
          }
          x={actionMenu.x}
          y={actionMenu.y}
          scrollAnchor={actionMenu.anchor}
          label={
            actionMenu.ids.length > 1
              ? `已选 ${actionMenu.ids.length} 个会话的操作`
              : `${conversationTitle(actionMenu.conversation)}的会话操作`
          }
          target={
            <ConversationMenuTarget
              name={conversationTitle(actionMenu.conversation)}
              avatarUrl={conversationAvatarUrl(actionMenu.conversation)}
              identity={conversationSeed(actionMenu.conversation)}
              kind={actionMenu.conversation.type}
              generated={actionMenu.conversation.generated}
              count={actionMenu.ids.length}
              onOpenProfile={
                singleMenuConversation && directory?.onOpenProfile
                  ? (anchor: HTMLElement) => {
                      directory.onOpenProfile(singleMenuConversation, anchor);
                      setActionMenu(null);
                    }
                  : undefined
              }
              onOpenChat={
                singleMenuConversation && directory?.onOpenProfile
                  ? (event) => {
                      setActionMenu(null);
                      directory.onCloseProfile?.();
                      selectConversation(singleMenuConversation.id, event);
                    }
                  : undefined
              }
              onPoke={
                singleMenuConversation?.type === 'direct' &&
                conversationSupportsAction(singleMenuConversation, 'roaming') &&
                !preferences[singleMenuConversation.id]?.blocked
                  ? profileShortcut?.({
                      kind: 'direct',
                      user: singleMenuConversation.otherUser,
                      pokePeerId: directPokePeerId(singleMenuConversation),
                    })?.poke
                  : undefined
              }
              containedCount={
                actionMenu.conversation.type === 'merged' &&
                actionMenu.conversation.mergedKind === 'groupAssistant'
                  ? (directory?.groupAssistantIds?.size ??
                    directory?.views?.groupAssistant.length ??
                    0)
                  : undefined
              }
            />
          }
          onClose={() => setActionMenu(null)}
          actions={(() => {
            return [
              ...(singleMenuConversation && directory?.onPreview
                ? [
                    {
                      label: '预览会话',
                      icon: <Eye size={16} aria-hidden />,
                      action: () => directory.onPreview(singleMenuConversation),
                    },
                  ]
                : []),
              ...(!aggregateMenu && conversationViewActions(view).includes('read')
                ? batch.readStateMenuActions(actionMenu.ids)
                : []),
              ...(directory?.onMuteGenerated &&
              actionMenu.conversation.generated &&
              actionMenu.ids.length === 1
                ? [
                    {
                      label: actionMenu.conversation.preference?.muted
                        ? '取消免打扰'
                        : '消息免打扰',
                      icon: actionMenu.conversation.preference?.muted ? (
                        <Bell size={15} strokeWidth={1.75} />
                      ) : (
                        <BellOff size={15} strokeWidth={1.75} />
                      ),
                      action: () =>
                        directory.onMuteGenerated?.(
                          actionMenu.conversation,
                          !actionMenu.conversation.preference?.muted,
                        ),
                    },
                  ]
                : []),
              ...(directory?.onPin &&
              (aggregateMenu ||
                (!actionMenu.conversation.directoryRead &&
                  conversationSupportsAction(actionMenu.conversation, 'read')) ||
                (actionMenu.conversation.generated &&
                  actionMenu.conversation.generated.kind !== 'assistant')) &&
              actionMenu.ids.length === 1
                ? [
                    {
                      label: isPinned(actionMenu.conversation, preferences) ? '取消置顶' : '置顶',
                      icon: <Pin size={16} />,
                      action: () =>
                        directory.onPin(
                          actionMenu.conversation,
                          !isPinned(actionMenu.conversation, preferences),
                        ),
                    },
                  ]
                : []),
              ...(directory?.onAnalyze &&
              actionMenu.ids.length === 1 &&
              conversationAnalysisTarget(actionMenu.conversation)
                ? [
                    {
                      label: '分析',
                      icon: <FEATURE_ICONS.analysis size={16} />,
                      action: () => directory.onAnalyze(actionMenu.conversation),
                    },
                  ]
                : []),
              ...(directory?.onEditRemark &&
              actionMenu.ids.length === 1 &&
              conversationRoamingTarget(actionMenu.conversation)
                ? [
                    {
                      label:
                        actionMenu.conversation.type === 'group' ? '修改群备注' : '修改好友备注',
                      icon: <PenLine size={16} />,
                      action: () => directory.onEditRemark(actionMenu.conversation),
                    },
                  ]
                : []),
              ...(directory?.onRenameGenerated &&
              actionMenu.ids.length === 1 &&
              actionMenu.conversation.generated &&
              actionMenu.conversation.generated.kind !== 'assistant'
                ? [
                    {
                      label: '重命名',
                      icon: <PenLine size={16} />,
                      action: () => directory.onRenameGenerated?.(actionMenu.conversation),
                    },
                  ]
                : []),
              ...(batch.exportAvailable && !aggregateMenu
                ? [
                    {
                      label: actionMenu.ids.length > 1 ? '导出所选会话' : '导出',
                      icon: <FEATURE_ICONS.export size={16} />,
                      action: () => batch.runExport(actionMenu.ids),
                    },
                  ]
                : []),
              ...(requestExport &&
              !aggregateMenu &&
              conversationViewActions(view).includes('roster') &&
              (actionMenu.ids.length > 1 ||
                conversationSupportsAction(actionMenu.conversation, 'roster'))
                ? [
                    {
                      label: '导出群成员名单',
                      icon: <FEATURE_ICONS.contacts size={16} />,
                      disabled: !batch.supportsAny(actionMenu.ids, 'roster'),
                      action: () => batch.runRoster(actionMenu.ids),
                    },
                  ]
                : []),
              ...(directory?.onRoaming &&
              !aggregateMenu &&
              conversationViewActions(view).includes('roaming') &&
              (actionMenu.ids.length > 1 ||
                conversationSupportsAction(actionMenu.conversation, 'roaming'))
                ? [
                    {
                      label: actionMenu.ids.length > 1 ? '拉取所选会话漫游消息' : '拉取漫游消息',
                      icon: <FEATURE_ICONS.backfill size={16} />,
                      disabled: !batch.supportsAny(actionMenu.ids, 'roaming'),
                      action: () => batch.runRoaming(actionMenu.ids),
                    },
                  ]
                : []),
              ...(directory?.onDelete &&
              !aggregateMenu &&
              conversationViewActions(view).includes('delete') &&
              (actionMenu.ids.length > 1 ||
                conversationSupportsAction(actionMenu.conversation, 'delete'))
                ? [
                    {
                      danger: 'solid',
                      label: '永久删除',
                      icon: <Trash2 size={16} />,
                      disabled:
                        directory.deleteBusy || !batch.supportsAny(actionMenu.ids, 'delete'),
                      reason: directory.deleteBusy ? '正在永久删除所选会话' : undefined,
                      action: () => batch.runDelete(actionMenu.ids),
                    },
                  ]
                : []),
            ];
          })()}
        />
      ) : null}
      {batch.confirmation}
    </div>
  );
  if (!stackedSubdirectory) return directoryNode;
  return (
    <div className="weq-mobile-layer-stack weq-conversation-directory-stack">
      {regularUnderlay}
      {directoryNode}
    </div>
  );
});

const NO_FILTER_MATCHES: string[] = [];

function useFilteredDirectoryIds(
  tab: 'friends' | 'groups',
  active: boolean,
  ids: string[] | undefined,
) {
  const update = useContext(ContactDirectoryContext)?.onFilteredIds;
  useLayoutEffect(() => {
    if (active) update?.(tab, ids);
  }, [active, ids, tab, update]);
  useLayoutEffect(() => {
    if (active && update) return () => update(tab, undefined);
  }, [active, tab, update]);
}

export const GroupList = memo(function GroupList({
  active = true,
  contactTab = 'groups',
  onContactTabChange,
  conversations,
  activeConversationId,
  onSelect,
  loading,
}: {
  active?: boolean;
  contactTab?: ContactTab;
  onContactTabChange?: (tab: ContactTab) => void;
  conversations: Conversation[];
  activeConversationId: string | null;
  onSelect: (conversationId: string, event?: React.MouseEvent) => void;
  loading?: boolean;
}) {
  const relationships = useContext(RelationshipDirectoryContext);
  const directory = useContext(ContactDirectoryContext);
  const conversationDirectory = useContext(ConversationDirectoryContext);
  const batch = useConversationBatchActions(conversations);
  const groupAction = useQQAction('group-directory', 'all', { passive: true });
  const groupExits = useGroupExitActions(groupAction);
  const [actionMenu, setActionMenu] = useState<{
    conversation: Conversation;
    ids: string[];
    anchor: HTMLElement;
    x: number;
    y: number;
  } | null>(null);
  const [membership, setMembership] = usePageState(
    'groups:membership',
    'all',
    z.enum(['all', 'member', 'nonmember']),
  );
  const hasFilter = membership !== 'all';
  const needle = directory?.query.trim().toLocaleLowerCase() ?? '';
  const groupSearchEntries = useMemo(
    () =>
      conversations
        .filter((item): item is Extract<Conversation, { type: 'group' }> => item.type === 'group')
        .map((item) => ({
          item,
          lowerText:
            `${conversationTitle(item)} ${conversationSeed(item)} ${item.group.name}`.toLocaleLowerCase(),
          remarkTokens: item.group.remark ? compilePinyinText(item.group.remark) : undefined,
          nameTokens: item.group.name ? compilePinyinText(item.group.name) : undefined,
        })),
    [conversations],
  );
  const searchable = useMemo(() => {
    const pinyin = createPinyinMatcher(needle);
    return groupSearchEntries
      .filter(
        ({ item, lowerText, remarkTokens, nameTokens }) =>
          (membership === 'all' || groupRelationship(item.group, relationships) === membership) &&
          (!needle ||
            lowerText.includes(needle) ||
            pinyin?.testCompiled(remarkTokens, nameTokens) === true),
      )
      .map(({ item }) => item);
  }, [groupSearchEntries, membership, needle, relationships]);
  const groupSelection = useContentMultiSelect({ kind: 'contacts', container: 'groups' });
  const menuGroup =
    !groupSelection.selectionMode &&
    actionMenu?.ids.length === 1 &&
    actionMenu.conversation.type === 'group'
      ? actionMenu.conversation.group
      : undefined;
  const menuGroupId = Number(menuGroup?.identityValue);
  const menuRole =
    menuGroup && groupRelationship(menuGroup, relationships) === 'member'
      ? (relationships?.groups.get(menuGroup.identityValue)?.role ??
        (menuGroup.roleKnown ? menuGroup.role : null))
      : null;
  const groupExit =
    Number.isInteger(menuGroupId) && menuGroupId > 0 && menuGroupId <= 0xffffffff
      ? menuRole === 'owner'
        ? groupExits.disband
        : menuRole === 'member' || menuRole === 'admin'
          ? groupExits.leave
          : null
      : null;
  const metricEntities = useMemo(
    () => conversations.filter((row) => row.type === 'group').map((row) => [`group:${row.id}`]),
    [conversations],
  );
  const timeSeeds = useCallback(
    () => directoryTimeSeeds(conversations, relationships?.selfUid),
    [conversations, relationships?.selfUid],
  );
  const order = useContactDirectoryOrder(
    'groups',
    groupSelection.selectionMode,
    metricEntities,
    timeSeeds,
  );
  const basis = order.preferences.grouping;
  const computedCategories = useMemo(() => {
    if (basis === 'none')
      return [
        {
          mode: 'none',
          label: '',
          items: sortGroups(
            searchable,
            order.preferences.sort,
            order.preferences.descending,
            order.rows,
            order.rawGroupNames,
          ),
        },
      ];
    const groups = sortGroups(
      searchable.filter(
        (conversation) => groupRelationship(conversation.group, relationships) === 'member',
      ),
      order.preferences.sort,
      order.preferences.descending,
      order.rows,
      order.rawGroupNames,
    );
    if (basis === 'identity')
      return [
        {
          mode: 'pinned',
          label: '置顶群聊',
          items: groups.filter((group) => group.preference?.pinned),
        },
        {
          mode: 'unnamed',
          label: '未命名的群聊',
          items: groups.filter((group) => group.group.unnamed),
        },
        {
          mode: 'owner',
          label: '我创建的群聊',
          items: groups.filter((group) => group.group.roleKnown && group.group.role === 'owner'),
        },
        {
          mode: 'admin',
          label: '我管理的群聊',
          items: groups.filter((group) => group.group.roleKnown && group.group.role === 'admin'),
        },
        {
          mode: 'member',
          label: '我加入的群聊',
          items: groups.filter((group) => group.group.roleKnown && group.group.role === 'member'),
        },
        ...(groups.some((group) => !group.group.roleKnown)
          ? [
              {
                mode: 'role-unknown',
                label: '身份未读取',
                items: groups.filter((group) => !group.group.roleKnown),
              },
            ]
          : []),
      ];
    if (basis === 'capacity') {
      const capacities = [
        ...new Set(groups.map((row) => row.group.maxMemberCount).filter((value) => value > 0)),
      ].sort((a, b) => a - b);
      return [
        ...capacities.map((capacity) => ({
          mode: `capacity:${capacity}`,
          label: `${capacity} 人群`,
          items: groups.filter((row) => row.group.maxMemberCount === capacity),
        })),
        ...(groups.some((group) => !(group.group.maxMemberCount > 0))
          ? [
              {
                mode: 'capacity-unknown',
                label: '群容量未知',
                items: groups.filter((group) => !(group.group.maxMemberCount > 0)),
              },
            ]
          : []),
      ];
    }
    if (basis === 'freezeState' || basis === 'grade')
      return groupExtendedGroups(groups, basis, order.rows);
    return GROUP_NOTIFICATION_SECTIONS.map((section) => ({
      ...section,
      items: groups.filter(
        (conversation) => groupNotificationMode(conversation.notifyLevel) === section.mode,
      ),
    }));
  }, [
    searchable,
    basis,
    relationships,
    order.preferences.sort,
    order.preferences.descending,
    order.rows,
    order.rawGroupNames,
  ]);
  const historicalCategory = useMemo(
    () => ({
      mode: 'historical',
      label: '历史群聊',
      items: sortGroups(
        searchable.filter(
          (conversation) => groupRelationship(conversation.group, relationships) === 'nonmember',
        ),
        order.preferences.sort,
        order.preferences.descending,
        order.rows,
        order.rawGroupNames,
      ),
    }),
    [
      searchable,
      relationships,
      order.preferences.sort,
      order.preferences.descending,
      order.rows,
      order.rawGroupNames,
    ],
  );
  const unknownCategory = useMemo(
    () => ({
      mode: 'membership-unknown',
      label: '其他群聊',
      items: sortGroups(
        searchable.filter(
          (conversation) => groupRelationship(conversation.group, relationships) === 'unknown',
        ),
        order.preferences.sort,
        order.preferences.descending,
        order.rows,
        order.rawGroupNames,
      ),
    }),
    [
      searchable,
      relationships,
      order.preferences.sort,
      order.preferences.descending,
      order.rows,
      order.rawGroupNames,
    ],
  );
  const shownCategories = useMemo(
    () =>
      basis === 'none'
        ? computedCategories
        : [...computedCategories, historicalCategory, unknownCategory],
    [basis, computedCategories, historicalCategory, unknownCategory],
  );
  const categories = useFrozenDirectory(
    shownCategories,
    groupSelection.selectionMode && !loading,
    `${order.scopeKey}:${JSON.stringify(order.preferences)}:${needle}:${membership}:${Boolean(loading)}`,
  );
  const selectionIds = useMemo(
    () => [...new Set(categories.flatMap((category) => category.items.map((row) => row.id)))],
    [categories],
  );
  useFilteredDirectoryIds(
    'groups',
    active,
    hasFilter ? (loading ? NO_FILTER_MATCHES : selectionIds) : undefined,
  );
  const multi = useMultiSelection({
    ids: selectionIds,
    selected: groupSelection.selectedIds,
    onChange: groupSelection.setSelectedIds,
    anchorRef: groupSelection.anchorRef,
    enabled: groupSelection.selectionMode,
    onStart: () => groupSelection.setSelectionMode(true),
    onExit: () => groupSelection.setSelectionMode(false),
  });

  return (
    <div className="weq-contact-directory" {...multi.rootProps}>
      <ContactDirectoryOrder
        kind="groups"
        order={order}
        contactTab={contactTab}
        onContactTabChange={onContactTabChange}
        active={active}
        filtersApplied={hasFilter}
        filters={
          <SegmentedControl
            label="群聊关系"
            value={membership}
            onChange={setMembership}
            options={[
              { value: 'all', label: '全部' },
              { value: 'member', label: '我在群内' },
              { value: 'nonmember', label: '我不在群内' },
            ]}
          />
        }
      />
      {loading ? (
        <ListSkeleton rows={9} />
      ) : (
        <div className={cn('list-stack', 'contact-cat-list', 'weq-contact-directory-scroll')}>
          {!selectionIds.length && (
            <EmptyState
              title={hasFilter ? '没有符合条件的群聊' : '暂无群聊'}
              body={hasFilter ? '可调整筛选条件。' : ''}
              icon={<UsersRound />}
            />
          )}
          {categories.map((category) => (
            <GroupNotificationSection
              key={category.mode}
              category={category}
              filtered={hasFilter}
              activeConversationId={activeConversationId}
              onSelect={onSelect}
              selection={groupSelection}
              multi={multi}
              onMenu={setActionMenu}
              order={order}
            />
          ))}
        </div>
      )}
      {groupSelection.selectionMode ? (
        <ConversationBatchToolbar
          conversations={conversations}
          ids={[...groupSelection.selectedIds]}
        />
      ) : null}
      {actionMenu ? (
        <ConversationActionsMenu
          x={actionMenu.x}
          y={actionMenu.y}
          scrollAnchor={actionMenu.anchor}
          onClose={() => setActionMenu(null)}
          actions={[
            ...batch.readStateMenuActions(actionMenu.ids),
            ...(actionMenu.ids.length === 1 && conversationDirectory?.onAnalyze
              ? [
                  {
                    label: '分析',
                    icon: <FEATURE_ICONS.analysis size={16} />,
                    action: () => conversationDirectory.onAnalyze(actionMenu.conversation),
                  },
                ]
              : []),
            ...(actionMenu.ids.length === 1 && conversationDirectory?.onEditRemark
              ? [
                  {
                    label: '修改群备注',
                    icon: <PenLine size={16} />,
                    action: () => conversationDirectory.onEditRemark(actionMenu.conversation),
                  },
                ]
              : []),
            {
              label: '拉取漫游消息',
              icon: <FEATURE_ICONS.backfill size={16} />,
              disabled: !batch.roamingAvailable,
              action: () => batch.runRoaming(actionMenu.ids),
            },
            {
              label: '导出',
              icon: <FEATURE_ICONS.export size={16} />,
              disabled: !batch.exportAvailable,
              action: () => batch.runExport(actionMenu.ids),
            },
            {
              label: '导出群成员名单',
              icon: <FEATURE_ICONS.contacts size={16} />,
              disabled: !batch.exportAvailable || !batch.rosterIds(actionMenu.ids).length,
              action: () => batch.runRoster(actionMenu.ids),
            },
            ...(groupExit && menuGroup
              ? [
                  {
                    label: groupExit.label,
                    icon: menuRole === 'owner' ? <UserRoundX size={16} /> : <LogOut size={16} />,
                    danger: 'outline',
                    separatorBefore: true,
                    disabled: groupExit.disabled,
                    action: () => void groupExit.run(menuGroupId, displayGroupName(menuGroup)),
                  },
                ]
              : []),
          ]}
        />
      ) : null}
      {batch.confirmation}
    </div>
  );
});

function GroupNotificationSection({
  category,
  filtered,
  activeConversationId,
  onSelect,
  selection,
  multi,
  onMenu,
  order,
}) {
  const directory = useContext(ContactDirectoryContext);
  const conversationDirectory = useContext(ConversationDirectoryContext);
  const containsActive = category.items.some(
    (conversation) => conversation.id === activeConversationId,
  );
  const expansion = filtered ? 'filtered' : 'all';
  const [openByMode, setOpenByMode] = usePageState(
    `groups:expanded:${category.mode}`,
    () => ({ all: containsActive, filtered: true }),
    z.object({ all: z.boolean(), filtered: z.boolean() }),
  );
  const open = openByMode[expansion];
  const previousActive = useRef(containsActive);
  useEffect(() => {
    if (containsActive && !previousActive.current) setOpenByMode({ all: true, filtered: true });
    previousActive.current = containsActive;
  }, [containsActive, setOpenByMode]);
  const expanded =
    category.mode === 'none' || open || Boolean(directory?.query) || selection.selectionMode;
  const chatShortcut = useContext(ProfileChatShortcutContext);
  if (category.items.length === 0) return null;
  return (
    <div className="contact-cat">
      <button
        type="button"
        className="contact-cat-header"
        hidden={category.mode === 'none'}
        aria-expanded={expanded}
        onClick={() => setOpenByMode((current) => ({ ...current, [expansion]: !open }))}
      >
        <ChevronRight className={cn('contact-cat-caret', open && 'is-open')} size={15} />
        <span className="contact-cat-name">{category.label}</span>
        <span className="contact-cat-count">
          {<span className="weq-number weq-number-inherit">{category.items.length}</span>}
        </span>
      </button>
      {expanded ? (
        <ProgressiveContactRows
          items={category.items}
          renderRow={(conversation) => {
            const title = groupDirectoryTitle(
              conversation.group,
              order.preferences.sort,
              order.rawGroupNames,
            );
            const detail = groupSortDetail(conversation.group, order.preferences.sort, order.rows);
            return (
              <button
                type="button"
                key={conversation.id}
                data-weq-force-click={selection.selectionMode ? undefined : 'profile'}
                className={cn(
                  listRowClass(
                    !selection.selectionMode && conversation.id === activeConversationId,
                    'contact-row',
                  ),
                  'contact-cat-row',
                  selection.selectionMode &&
                    selection.selectedIds.has(conversation.id) &&
                    'is-multiselected',
                )}
                aria-pressed={
                  selection.selectionMode ? selection.selectedIds.has(conversation.id) : undefined
                }
                {...multi.itemProps(conversation.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onMenu({
                    conversation,
                    ids:
                      selection.selectionMode && selection.selectedIds.has(conversation.id)
                        ? [...selection.selectedIds]
                        : [conversation.id],
                    anchor: event.currentTarget,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
                    return;
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  onMenu({
                    conversation,
                    ids:
                      selection.selectionMode && selection.selectedIds.has(conversation.id)
                        ? [...selection.selectedIds]
                        : [conversation.id],
                    anchor: event.currentTarget,
                    x: rect.left + 20,
                    y: rect.top + 20,
                  });
                }}
                onClick={(event) => {
                  if (selection.selectionMode) return;
                  activateProfile(
                    event,
                    () => onSelect(conversation.id),
                    chatShortcut?.({ kind: 'group', conversation }),
                  );
                }}
              >
                <Avatar
                  resolution="small"
                  name={displayGroupName(conversation.group)}
                  avatarUrl={conversation.group.avatarUrl}
                  seed={conversation.id}
                />
                <span className="row-main">
                  <strong>
                    <span className="row-title-text" title={title}>
                      {title}
                    </span>
                  </strong>
                  <span
                    className={detail ? 'weq-directory-sort-detail' : undefined}
                    title={detail?.title ? `${detail.text}\n${detail.title}` : detail?.text}
                  >
                    {detail ? (
                      detail.text
                    ) : conversation.group.memberCount > 0 ? (
                      <NumericText>{`${conversation.group.memberCount} 位成员`}</NumericText>
                    ) : (
                      '人数未读取'
                    )}
                  </span>
                </span>
                {conversationDirectory?.showContactUnreadCount &&
                (conversation.unreadCount ?? 0) > 0 ? (
                  <ReminderCount
                    count={conversation.unreadCount}
                    className="row-unread"
                    tone={
                      (conversationDirectory?.preferences?.[conversation.id]?.muted ??
                      conversation.preference?.muted)
                        ? 'muted'
                        : 'notice'
                    }
                  />
                ) : null}
              </button>
            );
          }}
        />
      ) : null}
    </div>
  );
}

const EMPTY_CONTACT_OPTIONS = [] as const;

type ContactRowEvents = {
  selection: ReturnType<typeof useMultiSelection<string>>['itemProps'];
  select: (contact: Contact, event: MouseEvent<HTMLElement>) => void;
  dragStart: (contact: Contact, event: DragEvent<HTMLElement>) => void;
  dragEnd: () => void;
  menu: (contact: Contact, event: MouseEvent<HTMLElement>) => void;
  keyDown: (contact: Contact, event: KeyboardEvent<HTMLElement>) => void;
};

const ContactDirectoryRow = memo(function ContactDirectoryRow({
  contact,
  onlineStatus = contact.onlineStatusObj,
  categoryId,
  active,
  selectionMode,
  selected,
  draggable,
  unreadCount,
  muted,
  sort,
  identityMetrics,
  uidMetrics,
  events,
}: {
  contact: Contact;
  onlineStatus?: Contact['onlineStatusObj'];
  categoryId: string | number;
  active: boolean;
  selectionMode: boolean;
  selected: boolean;
  draggable: boolean;
  unreadCount: number;
  muted: boolean;
  sort: FriendSort;
  identityMetrics: ContactMetricRows[string] | undefined;
  uidMetrics: ContactMetricRows[string] | undefined;
  events: ContactRowEvents;
}) {
  const own =
    personRelationship(contact, useContext(RelationshipDirectoryContext)) === 'self' &&
    !contact.clone;
  const relation = intimateRelationOf(contact);
  const title = friendDirectoryTitle(contact, sort);
  const detail = friendSortDetail(contact, sort, {
    [`friend:${contact.identityValue}`]: identityMetrics ?? {},
    [`friend:${contact.id}`]: uidMetrics ?? {},
  });
  // 未重画行的捕获事件也按调用时获取最新范围、选择模式和锚点。
  const selectionId = JSON.stringify([categoryId, contact.id]);
  const sourceGroup = identityMetrics?.sourceGroup?.value || uidMetrics?.sourceGroup?.value;
  // 本人行内嵌可编辑在线状态触发器；为避免 button 嵌套 button，本人行改用 role="button" 容器。
  const hasInlineSelfStatus = own && !detail;
  const rowClassName = cn(
    listRowClass(active, 'contact-row'),
    'contact-cat-row',
    selected && 'is-multiselected',
  );
  const rowProps = {
    className: rowClassName,
    'aria-pressed': selectionMode ? selected : undefined,
    'data-weq-force-click': selectionMode ? undefined : 'profile',
    ...events.selection(selectionId),
    onPointerDownCapture: (event: MouseEvent<HTMLElement>) =>
      events.selection(selectionId).onPointerDownCapture(event),
    onClickCapture: (event: MouseEvent<HTMLElement>) =>
      events.selection(selectionId).onClickCapture(event),
    onContextMenuCapture: (event: MouseEvent<HTMLElement>) =>
      events.selection(selectionId).onContextMenuCapture(event),
    draggable,
    onDragStart: (event: DragEvent<HTMLElement>) => events.dragStart(contact, event),
    onDragEnd: events.dragEnd,
    onContextMenu: (event: MouseEvent<HTMLElement>) => events.menu(contact, event),
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (
        hasInlineSelfStatus &&
        event.target === event.currentTarget &&
        !selectionMode &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.altKey &&
        (event.key === 'Enter' || event.key === ' ')
      ) {
        event.preventDefault();
        event.currentTarget.click();
        return;
      }
      events.keyDown(contact, event);
    },
    onClick: (event: MouseEvent<HTMLElement>) => events.select(contact, event),
  };
  const rowContent = (
    <>
      <span className="contact-relation-avatar">
        <Avatar
          resolution="small"
          name={displayUserName(contact)}
          avatarUrl={contact.avatarUrl}
          seed={contact.identityValue}
        />
        {relation ? (
          <span
            className="contact-relation-mark"
            role="img"
            aria-label={`亲密关系：${relation.label}`}
            title={relation.label}
          >
            <relation.Icon size={13} aria-hidden="true" />
          </span>
        ) : null}
      </span>
      <span className={cn('row-main', 'contact-card-main')}>
        <span className={cn('contact-card-nickname')}>
          <span className="row-title-text" title={title}>
            {title}
          </span>
          {contact.kind === 'bot' ? (
            <small className={cn('bot-badge')} aria-label="机器人" title="机器人">
              <Bot size={12} strokeWidth={2.4} />
            </small>
          ) : null}
        </span>
        <span className={cn('contact-card-bottom')}>
          {detail ? (
            <span
              className="contact-card-signature weq-directory-sort-detail"
              title={detail.title ? `${detail.text}\n${detail.title}` : detail.text}
            >
              {detail.qqLevel === undefined ? (
                detail.text
              ) : (
                <QQLevel level={detail.qqLevel} showLabel tooltipDetail={detail.title} />
              )}
            </span>
          ) : (
            <>
              {own ? (
                <OnlineStatus
                  uid={contact.uid || contact.id}
                  selfUin={contact.identityValue}
                  bracketed
                  className={cn('contact-card-status', 'weq-contact-self-status')}
                  fallbackStatus={onlineStatus}
                  fallbackText={
                    onlineStatus?.typeName !== '未知' ? onlineStatus?.displayStatus : null
                  }
                />
              ) : onlineStatus && onlineStatus.typeName !== '未知' ? (
                <span className={cn('contact-card-status')}>
                  <ContactOnlineStatusIcon status={onlineStatus} />
                  <span>[{onlineStatus.displayStatus}]</span>
                </span>
              ) : null}
              {contact.kind !== 'bot' &&
              contact.identityLabel !== '设备' &&
              categoryId !== 'special:devices' &&
              categoryId !== 'special:bots' ? (
                <span className={cn('contact-card-signature')}>
                  {contact.signature || '这个人很懒，什么都没留下'}
                </span>
              ) : null}
            </>
          )}
        </span>
      </span>
      {unreadCount > 0 ? (
        <ReminderCount
          count={unreadCount}
          tone={muted ? 'muted' : 'notice'}
          className="row-unread"
        />
      ) : null}
    </>
  );
  return (
    <>
      {hasInlineSelfStatus ? (
        <div role="button" {...rowProps}>
          {rowContent}
        </div>
      ) : (
        <button {...rowProps}>{rowContent}</button>
      )}
      {String(categoryId).startsWith('derived:source:') &&
      typeof sourceGroup === 'string' &&
      /^[1-9]\d*$/.test(sourceGroup) &&
      !selectionMode ? (
        <SourceGroup code={sourceGroup} source={null} directoryLink />
      ) : null}
    </>
  );
});

/** 群消息只更新群目录，不唤醒未变化的整组好友行。 */
export const ContactList = memo(function ContactList(
  props: ComponentProps<typeof ContactListContent>,
) {
  const directory = useContext(ConversationDirectoryContext);
  const previous = useRef<Conversation[]>([]);
  const real = useMemo(
    () =>
      reconcileConversationRows(
        previous.current,
        (directory?.real ?? []).filter((row) => row.type === 'direct'),
      ),
    [directory?.real],
  );
  useLayoutEffect(() => {
    previous.current = real;
  }, [real]);
  const value = useEventContextValue({ ...directory, real });
  return (
    <ConversationDirectoryContext.Provider value={directory ? value : null}>
      <ContactListContent {...props} />
    </ConversationDirectoryContext.Provider>
  );
});

type ContactRelationshipFilter = 'all' | 'friend' | 'nonfriend';
type ContactPresenceFilter = 'all' | 'online' | 'offline';

const onlineContactStatuses = new Set(['在线', 'Q我吧', '离开', '忙碌', '勿扰']);
const offlineContactStatuses = new Set(['离线', '隐身']);

const ContactListContent = memo(function ContactListContent({
  active = true,
  contactTab = 'friends',
  onContactTabChange,
  contacts,
  contactsError,
  contactsUsingFallback = false,
  onRetryContacts,
  categoryDefinitions = EMPTY_CONTACT_OPTIONS,
  specialSections = EMPTY_CONTACT_OPTIONS,
  trailingSections = EMPTY_CONTACT_OPTIONS,
  activeContactId,
  onSelect,
  loading,
}: {
  active?: boolean;
  contactTab?: ContactTab;
  onContactTabChange?: (tab: ContactTab) => void;
  contacts: Contact[];
  contactsError?: string | null;
  contactsUsingFallback?: boolean;
  onRetryContacts?: () => void;
  categoryDefinitions?: readonly {
    id: number;
    name: string;
    buddyCount: number;
    sortOrder?: number;
  }[];
  specialSections?: readonly ContactSection[];
  trailingSections?: readonly ContactSection[];
  activeContactId: string | null;
  onSelect: (contact: Contact) => void;
  loading?: boolean;
}) {
  const directory = useContext(ContactDirectoryContext);
  const [relationshipFilter, setRelationshipFilter] = usePageState<ContactRelationshipFilter>(
    'friends:relationship',
    'all',
    z.enum(['all', 'friend', 'nonfriend']),
  );
  const [presenceFilter, setPresenceFilter] = usePageState<ContactPresenceFilter>(
    'friends:presence',
    'all',
    z.enum(['all', 'online', 'offline']),
  );
  const hasPresenceFilter = presenceFilter !== 'all';
  const hasFilters = relationshipFilter !== 'all' || hasPresenceFilter;
  const contactIds = useMemo(() => new Set(contacts.map((contact) => contact.id)), [contacts]);
  const relationships = useContext(RelationshipDirectoryContext);
  const conversationDirectory = useContext(ConversationDirectoryContext);
  const friendDirectory = useFriendDirectory();
  const deleteFriend = useDeleteFriend('contact-directory', { passive: true });
  const requestExport = useRequestContentExport();
  const [actionMenu, setActionMenu] = useState<{
    anchor: HTMLElement;
    x: number;
    y: number;
    contact: Contact;
    ids: string[];
  } | null>(null);
  const [categoryMenu, setCategoryMenu] = useState<{
    anchor: HTMLElement;
    x: number;
    y: number;
    id: number;
  } | null>(null);
  const [dragTarget, setDragTarget] = useState<{
    id: number;
    position: 'before' | 'after' | 'inside';
  } | null>(null);
  const dragging = useRef<{ category?: number; uids?: string[] } | null>(null);
  const conversationRows = useMemo(() => {
    const byUserId = new Map(
      (conversationDirectory?.real ?? [])
        .filter((row) => row.type === 'direct')
        .map((row) => [row.otherUser.id, row]),
    );
    return [
      ...contacts,
      ...specialSections.flatMap((section) => section.items),
      ...trailingSections.flatMap((section) => section.items),
    ].map(
      (contact): Conversation =>
        byUserId.get(contact.id) ?? {
          id: contact.id,
          type: 'direct',
          otherUser: contact,
          group: null,
          members: [],
          updatedAt: '',
          lastMessage: null,
        },
    );
  }, [contacts, specialSections, trailingSections, conversationDirectory?.real]);
  const conversationByContact = useMemo(
    () =>
      new Map(
        conversationRows
          .filter((row) => row.type === 'direct')
          .map((row) => [row.otherUser.id, row]),
      ),
    [conversationRows],
  );
  const batch = useConversationBatchActions(conversationRows);
  const selection = useContentMultiSelect({ kind: 'contacts', container: 'friends' });
  const menuContact = actionMenu?.contact;
  const menuUid = menuContact?.uid || menuContact?.id;
  const canRemoveFriend =
    !selection.selectionMode &&
    actionMenu?.ids.length === 1 &&
    Boolean(menuUid?.startsWith('u_')) &&
    !menuContact?.clone &&
    personRelationship(menuContact, relationships) === 'friend';
  const allContacts = useMemo(
    () => [
      ...new Map(
        [
          ...contacts,
          ...specialSections.flatMap((section) => section.items),
          ...trailingSections.flatMap((section) => section.items),
        ].map((contact) => [contact.id, contact]),
      ).values(),
    ],
    [contacts, specialSections, trailingSections],
  );
  const [metricEntities, personalMetricEntities] = useMemo(() => {
    const all: string[][] = [],
      personal: string[][] = [];
    for (const contact of allContacts) {
      const aliases = [`friend:${contact.identityValue}`, `friend:${contact.id}`];
      all.push(aliases);
      if (!isNonPersonalContact(contact)) personal.push(aliases);
    }
    return [all, personal] as const;
  }, [allContacts]);
  const timeSeeds = useCallback(
    () => directoryTimeSeeds(conversationRows, relationships?.selfUid),
    [conversationRows, relationships?.selfUid],
  );
  const order = useContactDirectoryOrder(
    'friends',
    selection.selectionMode,
    metricEntities,
    timeSeeds,
    personalMetricEntities,
  );
  const needle = directory?.query.trim().toLocaleLowerCase() ?? '';
  const pinyin = useMemo(() => createPinyinMatcher(needle), [needle]);
  const contactSearchIndex = useMemo(() => {
    const index = new WeakMap<
      Contact,
      {
        lowerText: string;
        remarkTokens?: ReturnType<typeof compilePinyinText>;
        nickTokens?: ReturnType<typeof compilePinyinText>;
        displayTokens?: ReturnType<typeof compilePinyinText>;
      }
    >();
    for (const contact of allContacts) {
      const display = displayUserName(contact);
      index.set(contact, {
        lowerText:
          `${display} ${contact.nick ?? ''} ${contact.identityValue} ${occupationText(contact.extInfo?.occupation) ?? ''}`.toLocaleLowerCase(),
        remarkTokens: contact.remark ? compilePinyinText(contact.remark) : undefined,
        nickTokens: contact.nick ? compilePinyinText(contact.nick) : undefined,
        displayTokens: display ? compilePinyinText(display) : undefined,
      });
    }
    return index;
  }, [allContacts]);
  const matchesSearchAndRelationship = useCallback(
    (contact: Contact) => {
      if (
        relationshipFilter !== 'all' &&
        (contact.clone ||
          contact.identityLabel === '设备' ||
          personRelationship(contact, relationships) !== relationshipFilter)
      )
        return false;
      if (!needle) return true;
      const entry = contactSearchIndex.get(contact);
      if (entry) {
        return (
          entry.lowerText.includes(needle) ||
          pinyin?.testCompiled(entry.remarkTokens, entry.nickTokens, entry.displayTokens) === true
        );
      }
      return (
        `${displayUserName(contact)} ${contact.nick ?? ''} ${contact.identityValue} ${occupationText(contact.extInfo?.occupation) ?? ''}`
          .toLocaleLowerCase()
          .includes(needle) ||
        pinyin?.test(contact.remark, contact.nick, displayUserName(contact)) === true
      );
    },
    [contactSearchIndex, needle, pinyin, relationshipFilter, relationships],
  );
  // 同一联系人可出现在多个分组。按 UID 去重，避免分组和在线状态回填触发重复读取。
  const presenceTargetKey = useMemo(
    () =>
      JSON.stringify(
        hasPresenceFilter
          ? [
              ...new Set(
                allContacts
                  .filter(
                    (contact) =>
                      !contact.onlineStatusObj &&
                      !contact.clone &&
                      contact.identityLabel !== '设备' &&
                      matchesSearchAndRelationship(contact),
                  )
                  .map((contact) => contact.uid || contact.id),
              ),
            ]
          : [],
      ),
    [allContacts, hasPresenceFilter, matchesSearchAndRelationship],
  );
  const presenceTargets = useMemo(
    () => (JSON.parse(presenceTargetKey) as string[]).map((uid) => ({ uid })),
    [presenceTargetKey],
  );
  const { statuses: additionalStatuses, loading: presenceLoading } = useContactOnlineStatuses(
    presenceTargets,
    active && !loading && hasPresenceFilter,
    Infinity,
  );
  const matches = useCallback(
    (contact: Contact) => {
      if (!matchesSearchAndRelationship(contact)) return false;
      if (!hasPresenceFilter) return true;
      if (contact.clone || contact.identityLabel === '设备') return false;
      const status = contact.onlineStatusObj ?? additionalStatuses[contact.uid || contact.id];
      const types = presenceFilter === 'online' ? onlineContactStatuses : offlineContactStatuses;
      return Boolean(status && types.has(status.typeName));
    },
    [matchesSearchAndRelationship, hasPresenceFilter, presenceFilter, additionalStatuses],
  );
  const filtered = useMemo(() => contacts.filter(matches), [contacts, matches]);

  // 派生分组使用字符串 ID，不能触发 QQ 分组的编辑与拖拽。
  const computedCategories = useMemo(() => {
    if (['type', 'source', 'school'].includes(order.preferences.grouping))
      return groupFriends(
        allContacts.filter(matches),
        order.preferences.grouping,
        order.rows,
        order.regions,
        relationships,
      ).map((section) => ({
        ...section,
        items: sortFriends(
          section.items,
          order.preferences.sort,
          order.preferences.descending,
          order.rows,
        ),
      }));
    if (order.preferences.grouping === 'none') {
      const all = [
        ...new Map(
          [
            ...filtered,
            ...specialSections
              .filter((section) => !['special:care', 'special:intimate'].includes(section.id))
              .flatMap((section) => section.items.filter(matches)),
            ...trailingSections.flatMap((section) => section.items.filter(matches)),
          ].map((contact) => [contact.id, contact]),
        ).values(),
      ];
      return [
        {
          id: 'derived:none',
          name: '',
          items: sortFriends(all, order.preferences.sort, order.preferences.descending, order.rows),
        },
      ];
    }
    const map = new Map<number, { id: number; name: string; items: Contact[]; order: number }>();
    (friendDirectory?.categories ?? categoryDefinitions).forEach((category, index) => {
      map.set(category.id, {
        id: category.id,
        name: category.name || (category.id === 0 ? '我的好友' : '未命名分组'),
        items: [],
        order: category.sortOrder ?? index,
      });
    });
    for (const contact of filtered) {
      const id = friendDirectory?.assignments.get(contact.id) ?? contact.categoryId ?? 0;
      if (!map.has(id))
        map.set(id, {
          id,
          name: contact.categoryName || (id === 0 ? '我的好友' : '未归属联系人'),
          items: [],
          order: Infinity,
        });
      map.get(id)!.items.push(contact);
    }
    const ordinary =
      order.preferences.grouping === 'qq'
        ? [...map.values()].sort((first, second) => first.order - second.order)
        : groupFriends(filtered, order.preferences.grouping, order.rows, order.regions);
    return [
      ...specialSections
        .filter(
          (section) =>
            section.id !== 'special:intimate' &&
            (section.id !== 'special:care' ||
              ['qq', 'relation'].includes(order.preferences.grouping)),
        )
        .map((section) => ({ ...section, items: section.items.filter(matches) })),
      ...ordinary,
      ...trailingSections.map((section) => ({ ...section, items: section.items.filter(matches) })),
    ].map((section) => ({
      ...section,
      items: sortFriends(
        section.items,
        order.preferences.sort,
        order.preferences.descending,
        order.rows,
      ),
    }));
  }, [
    filtered,
    allContacts,
    relationships,
    categoryDefinitions,
    specialSections,
    trailingSections,
    matches,
    friendDirectory?.categories,
    friendDirectory?.assignments,
    order.preferences,
    order.rows,
    order.regions,
  ]);
  const filteredCategories = useMemo(
    () =>
      hasFilters
        ? computedCategories.filter((category) => category.items.length)
        : computedCategories,
    [computedCategories, hasFilters],
  );
  const categories = useFrozenDirectory(
    filteredCategories,
    selection.selectionMode && !loading && !presenceLoading,
    `${order.scopeKey}:${JSON.stringify(order.preferences)}:${needle}:${relationshipFilter}:${presenceFilter}:${Boolean(loading)}:${presenceLoading}`,
  );
  // 同一好友在特别关心、亲密关系及普通分组中各有独立的范围位置。
  const selectionRows = useMemo(
    () =>
      new Map(
        categories.flatMap((category) =>
          category.items.map((item) => [JSON.stringify([category.id, item.id]), item.id]),
        ),
      ),
    [categories],
  );
  const selectionIds = useMemo(() => [...selectionRows.keys()], [selectionRows]);
  const getSelectionId = useCallback((id: string) => selectionRows.get(id)!, [selectionRows]);
  const filteredIds = useMemo(
    () => (hasFilters ? [...new Set(loading ? [] : selectionRows.values())] : undefined),
    [hasFilters, loading, selectionRows],
  );
  useFilteredDirectoryIds('friends', active, filteredIds);

  const [expanded, setExpanded] = usePageState('friends:expanded', {}, z.record(z.boolean()));
  const multi = useMultiSelection({
    ids: selectionIds,
    getSelectionId,
    selected: selection.selectedIds,
    onChange: selection.setSelectedIds,
    anchorRef: selection.anchorRef,
    enabled: selection.selectionMode,
    onStart: () => selection.setSelectionMode(true),
    onExit: () => selection.setSelectionMode(false),
  });
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const rowEvents = useEventContextValue<ContactRowEvents>({
    selection: multi.itemProps,
    select: (contact, event) => {
      if (selection.selectionMode) return;
      activateProfile(
        event,
        () => onSelect(contact),
        chatShortcut?.({ kind: 'direct', user: contact }),
      );
    },
    dragStart: (contact, event) => {
      const ids =
        selection.selectionMode && selection.selectedIds.has(contact.id)
          ? [...selection.selectedIds]
          : [contact.id];
      const uids = ids.filter((id) => contactIds.has(id));
      if (uids.length !== ids.length || !uids.length) {
        event.preventDefault();
        return;
      }
      dragging.current = { uids };
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', uids.join(','));
    },
    dragEnd: () => {
      dragging.current = null;
      setDragTarget(null);
    },
    menu: (contact, event) => {
      event.preventDefault();
      setCategoryMenu(null);
      setActionMenu({
        anchor: event.currentTarget,
        x: event.clientX,
        y: event.clientY,
        contact,
        ids:
          selection.selectionMode && selection.selectedIds.has(contact.id)
            ? [...selection.selectedIds]
            : [contact.id],
      });
    },
    keyDown: (contact, event) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      setActionMenu({
        anchor: event.currentTarget,
        x: rect.left,
        y: rect.bottom,
        contact,
        ids: [contact.id],
      });
    },
  });

  return (
    <div className="weq-contact-directory" {...multi.rootProps}>
      <ContactDirectoryOrder
        kind="friends"
        order={order}
        contactTab={contactTab}
        onContactTabChange={onContactTabChange}
        active={active}
        filtersApplied={hasFilters}
        filters={
          <>
            <div className="weq-directory-filter-row">
              <span>好友关系</span>
              <SegmentedControl
                label="好友关系"
                value={relationshipFilter}
                onChange={setRelationshipFilter}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'friend', label: '好友' },
                  { value: 'nonfriend', label: '非好友' },
                ]}
              />
            </div>
            <div className="weq-directory-filter-row">
              <span>在线状态</span>
              <SegmentedControl
                label="在线状态"
                value={presenceFilter}
                onChange={setPresenceFilter}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'online', label: '在线' },
                  { value: 'offline', label: '离线' },
                ]}
              />
            </div>
          </>
        }
      />
      {loading ? (
        <ListSkeleton rows={9} />
      ) : (
        <div className={cn('list-stack', 'contact-cat-list', 'weq-contact-directory-scroll')}>
          {presenceLoading && (
            <small className="contact-cat-description" role="status">
              正在读取在线状态…
            </small>
          )}
          {!categories.length && !presenceLoading && !friendDirectory?.error && !contactsError && (
            <EmptyState
              title={hasFilters ? '没有符合条件的联系人' : '暂无联系人'}
              body={hasFilters ? '可调整筛选条件。' : '通过 ID 搜索或邀请链接添加联系人。'}
              icon={<UserRound />}
            />
          )}
          {contactsError && (
            <div className="contact-cat-description" role="alert">
              <small>
                {contactsUsingFallback
                  ? `本地好友列表读取失败，已临时展示在线名册：${contactsError}`
                  : `好友列表读取失败：${contactsError}`}
              </small>
              {onRetryContacts && (
                <button
                  type="button"
                  title="重新读取好友列表"
                  aria-label="重新读取好友列表"
                  onClick={onRetryContacts}
                >
                  <RefreshCw size={14} />
                </button>
              )}
            </div>
          )}
          {friendDirectory?.error && (
            <div className="contact-cat-description" role="alert">
              <small>好友分组读取失败：{friendDirectory.error}</small>
              <button
                type="button"
                title="重新读取好友分组"
                aria-label="重新读取好友分组"
                onClick={friendDirectory.retry}
              >
                <RefreshCw size={14} />
              </button>
            </div>
          )}
          {categories.map((category) => {
            const expansionKey = JSON.stringify([relationshipFilter, presenceFilter, category.id]);
            const open =
              order.preferences.grouping === 'none' ||
              Boolean(needle) ||
              (expanded[expansionKey] ?? hasFilters);
            return (
              <div
                className={cn(
                  'contact-cat',
                  dragTarget?.id === category.id &&
                    dragTarget.position === 'inside' &&
                    'is-contact-drop-target',
                )}
                key={category.id}
                data-drop-position={
                  dragTarget?.id === category.id && dragTarget.position !== 'inside'
                    ? dragTarget.position
                    : undefined
                }
                onDragOver={(event) => {
                  const source = dragging.current;
                  const id = category.id;
                  if (
                    typeof id !== 'number' ||
                    !source ||
                    !friendDirectory?.available ||
                    friendDirectory.busy ||
                    source.category === id
                  ) {
                    setDragTarget(null);
                    return;
                  }
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  let position: 'inside' | 'before' | 'after' = 'inside';
                  if (source.category !== undefined) {
                    const rect = event.currentTarget.getBoundingClientRect();
                    position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  }
                  setDragTarget((current) =>
                    current?.id === id && current.position === position
                      ? current
                      : { id, position },
                  );
                }}
                onDragLeave={(event) => {
                  if (
                    event.relatedTarget instanceof Node &&
                    event.currentTarget.contains(event.relatedTarget)
                  )
                    return;
                  setDragTarget(null);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragTarget(null);
                  const source = dragging.current;
                  dragging.current = null;
                  if (
                    typeof category.id !== 'number' ||
                    !source ||
                    !friendDirectory?.available ||
                    friendDirectory.busy
                  )
                    return;
                  if (source.category !== undefined && source.category !== category.id) {
                    const rect = event.currentTarget.getBoundingClientRect();
                    friendDirectory.sort(
                      source.category,
                      category.id,
                      event.clientY < rect.top + rect.height / 2 ? 'before' : 'after',
                    );
                  } else if (source.uids?.length) friendDirectory.move(source.uids, category.id);
                }}
              >
                <button
                  type="button"
                  className={cn('contact-cat-header')}
                  hidden={order.preferences.grouping === 'none'}
                  draggable={
                    typeof category.id === 'number' &&
                    friendDirectory?.available &&
                    !friendDirectory.busy
                  }
                  onDragStart={(event) => {
                    if (typeof category.id !== 'number') return;
                    dragging.current = { category: category.id };
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', String(category.id));
                  }}
                  onDragEnd={() => {
                    dragging.current = null;
                    setDragTarget(null);
                  }}
                  onContextMenu={(event) => {
                    if (typeof category.id !== 'number') return;
                    event.preventDefault();
                    setActionMenu(null);
                    setCategoryMenu({
                      anchor: event.currentTarget,
                      x: event.clientX,
                      y: event.clientY,
                      id: category.id,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (
                      typeof category.id !== 'number' ||
                      (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
                    )
                      return;
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    setActionMenu(null);
                    setCategoryMenu({
                      anchor: event.currentTarget,
                      x: rect.left,
                      y: rect.bottom,
                      id: category.id,
                    });
                  }}
                  aria-expanded={open}
                  onClick={() =>
                    setExpanded((current) => ({
                      ...current,
                      [expansionKey]: !open,
                    }))
                  }
                >
                  <ChevronRight className={cn('contact-cat-caret', open && 'is-open')} size={15} />
                  <span
                    className={cn('contact-cat-name')}
                    data-privacy-sensitive={
                      (typeof category.id === 'number' && category.id !== 0) || undefined
                    }
                  >
                    {category.name}
                  </span>
                  <span className={cn('contact-cat-count')}>
                    {hasFilters
                      ? category.items.length
                      : category.count === null
                        ? '-'
                        : (category.count ?? category.items.length)}
                  </span>
                </button>
                {open && category.description ? (
                  <div className={cn('contact-cat-description')} role="status">
                    <small>{category.description}</small>
                    {category.onRetry ? (
                      <button
                        type="button"
                        onClick={category.onRetry}
                        title="重新读取特别关心"
                        aria-label="重新读取特别关心"
                      >
                        <RefreshCw size={12} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {open ? (
                  <ProgressiveContactRows
                    items={category.items}
                    renderRow={(contact) => {
                      const conversation = conversationByContact.get(contact.id);
                      return (
                        <ContactDirectoryRow
                          key={contact.id}
                          contact={contact}
                          onlineStatus={
                            contact.onlineStatusObj ?? additionalStatuses[contact.uid || contact.id]
                          }
                          categoryId={category.id}
                          active={!selection.selectionMode && contact.id === activeContactId}
                          selectionMode={selection.selectionMode}
                          selected={
                            selection.selectionMode && selection.selectedIds.has(contact.id)
                          }
                          draggable={Boolean(
                            contactIds.has(contact.id) &&
                              order.preferences.grouping === 'qq' &&
                              friendDirectory?.available &&
                              !friendDirectory.busy,
                          )}
                          unreadCount={
                            conversationDirectory?.showContactUnreadCount
                              ? (conversation?.unreadCount ?? 0)
                              : 0
                          }
                          muted={Boolean(
                            conversationDirectory?.preferences?.[conversation?.id]?.muted ??
                              conversation?.preference?.muted,
                          )}
                          sort={order.preferences.sort}
                          identityMetrics={order.rows[`friend:${contact.identityValue}`]}
                          uidMetrics={order.rows[`friend:${contact.id}`]}
                          events={rowEvents}
                        />
                      );
                    }}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      {selection.selectionMode ? (
        <ConversationBatchToolbar
          conversations={conversationRows}
          ids={[...selection.selectedIds]}
        />
      ) : null}
      {actionMenu && (
        <FriendConversationActionsMenu
          x={actionMenu.x}
          y={actionMenu.y}
          scrollAnchor={actionMenu.anchor}
          onClose={() => setActionMenu(null)}
          label="联系人操作"
          removeFriend={
            canRemoveFriend
              ? {
                  label: '删除好友',
                  icon: <UserMinus size={16} />,
                  danger: 'outline',
                  separatorBefore: true,
                  disabled: deleteFriend.disabled,
                  action: () => void deleteFriend.run(menuUid, displayUserName(menuContact)),
                }
              : undefined
          }
          friendUid={
            actionMenu.ids.length === 1 && contacts.some((row) => row.id === actionMenu.contact.id)
              ? actionMenu.contact.id
              : undefined
          }
          actions={[
            ...batch.readStateMenuActions(actionMenu.ids),
            ...(actionMenu.ids.length === 1 &&
            conversationDirectory?.onAnalyze &&
            conversationAnalysisTarget(
              conversationRows.find((row) => row.id === actionMenu.contact.id),
            )
              ? [
                  {
                    label: '分析',
                    icon: <FEATURE_ICONS.analysis size={16} />,
                    action: () =>
                      conversationDirectory.onAnalyze(
                        conversationRows.find((row) => row.id === actionMenu.contact.id),
                      ),
                  },
                ]
              : []),
            ...(actionMenu.ids.length === 1 &&
            conversationDirectory?.onEditRemark &&
            contacts.some((row) => row.id === actionMenu.contact.id)
              ? [
                  {
                    label: '修改好友备注',
                    icon: <PenLine size={16} />,
                    action: () =>
                      conversationDirectory.onEditRemark(
                        conversationRows.find((row) => row.id === actionMenu.contact.id),
                      ),
                  },
                ]
              : []),
            ...(actionMenu.ids.every((id) => contacts.some((contact) => contact.id === id))
              ? [
                  {
                    label: '移动分组',
                    icon: <FolderInput size={16} />,
                    disabled:
                      order.preferences.grouping !== 'qq' ||
                      !friendDirectory?.available ||
                      friendDirectory.busy,
                    reason: friendDirectory?.error,
                    action: () => friendDirectory?.move(actionMenu.ids),
                  },
                ]
              : []),
            ...(requestExport
              ? [
                  {
                    label: actionMenu.ids.length > 1 ? '导出所选会话' : '导出',
                    icon: <FEATURE_ICONS.export size={16} />,
                    action: () => batch.runExport(actionMenu.ids),
                  },
                ]
              : []),
            ...(conversationDirectory?.onRoaming
              ? [
                  {
                    label: actionMenu.ids.length > 1 ? '拉取所选会话漫游消息' : '拉取漫游消息',
                    icon: <FEATURE_ICONS.backfill size={16} />,
                    action: () => batch.runRoaming(actionMenu.ids),
                  },
                ]
              : []),
          ]}
        />
      )}
      {categoryMenu && (
        <ConversationActionsMenu
          x={categoryMenu.x}
          y={categoryMenu.y}
          scrollAnchor={categoryMenu.anchor}
          onClose={() => setCategoryMenu(null)}
          label="分组操作"
          actions={[
            {
              label: '重命名',
              icon: <PenLine size={16} />,
              disabled: !friendDirectory?.available || friendDirectory.busy,
              action: () => friendDirectory?.edit('rename', categoryMenu.id),
            },
            {
              danger: 'outline',
              label: '删除分组',
              icon: <Trash2 size={16} />,
              disabled: !categoryMenu.id || !friendDirectory?.available || friendDirectory.busy,
              action: () => friendDirectory?.edit('delete', categoryMenu.id),
            },
            {
              label: '移到最前',
              icon: <ChevronRight size={16} />,
              disabled: !friendDirectory?.available || friendDirectory.busy,
              action: () => friendDirectory?.sort(categoryMenu.id, 'first'),
            },
            {
              label: '移到最后',
              icon: <ChevronRight size={16} />,
              disabled: !friendDirectory?.available || friendDirectory.busy,
              action: () => friendDirectory?.sort(categoryMenu.id, 'last'),
            },
          ]}
        />
      )}
      {batch.confirmation}
    </div>
  );
});

const TYPE_ICONS: Record<number, () => JSX.Element> = {
  10: () => <Circle size={10} fill="#52c41a" stroke="#52c41a" />,
  60: () => <Smile size={12} stroke="#faad14" />,
  30: () => <Clock size={12} stroke="#8c8c8c" />,
  50: () => <Minus size={12} stroke="#faad14" />,
  70: () => <Ban size={12} stroke="#ff4d4f" />,
  40: () => <MinusCircle size={12} stroke="#8c8c8c" />,
};

function ContactOnlineStatusIcon({ status }: { status: OnlineStatusInfo | undefined }) {
  if (!status) return null;
  if (status.type === 10 && status.subType === 2000 && status.customStatus?.faceType === 1) {
    return <FaceEmoji element={{ faceId: status.customStatus.faceId }} size={14} />;
  }
  const filename = status.type === 10 && (status.subTypeIcon || SUB_ICONS[status.subType]);
  if (filename) {
    return (
      <img src={resourceUrl('onlinestatus', filename)} alt="" style={{ width: 14, height: 14 }} />
    );
  }
  const TypeIcon = TYPE_ICONS[status.type];
  return TypeIcon ? <TypeIcon /> : null;
}

function conversationTitle(conversation: Conversation) {
  if (conversation.type === 'merged') return conversation.title;
  return conversation.type === 'group'
    ? displayGroupName(conversation.group)
    : displayUserName(conversation.otherUser);
}

function conversationAvatarUrl(conversation: Conversation) {
  if (conversation.type === 'merged') return conversation.avatarUrl;
  return conversation.type === 'group'
    ? conversation.group.avatarUrl
    : conversation.otherUser.avatarUrl;
}

function conversationSeed(conversation: Conversation) {
  if (conversation.type === 'merged') return conversation.id;
  return conversation.type === 'group' ? conversation.id : conversation.otherUser.identityValue;
}

function conversationPreviewNodes(conversation: Conversation): PreviewNode[] {
  // When the last message has no text body (e.g. element-only messages like
  // pure image / sticker / file with no preview text), keep the row's
  // preview line empty rather than printing a placeholder — the timestamp
  // and unread-count next to it already convey "there is activity".
  if (!conversation.lastMessage?.body) return [];

  const recalled = Boolean(conversation.lastMessage.recalled);
  const hasRichNodes = Boolean(conversation.lastMessage.previewNodes?.length);
  if (recalled && !hasRichNodes) return [{ t: 'text', text: conversation.lastMessage.body }];

  // 富节点（文本 + 表情）优先；没有就把纯文本包成单个文本节点，渲染路径统一。
  const rawBody: PreviewNode[] = hasRichNodes
    ? conversation.lastMessage.previewNodes!
    : [{ t: 'text', text: conversation.lastMessage.body }];
  const body: PreviewNode[] = recalled
    ? [{ t: 'text' as const, text: '[已撤回] ' }, ...rawBody]
    : rawBody;

  // 群聊前缀「昵称：」只用于普通成员消息；系统灰条（入群 / 退群 / 禁言 / 戳一戳
  // …）只显示内容本身，前面不加发送者昵称。
  const prefix =
    conversation.type === 'group' &&
    conversation.lastMessage.senderDisplayName &&
    !conversation.lastMessage.kind?.startsWith('grayTip')
      ? `${conversation.lastMessage.senderDisplayName}：`
      : '';

  return prefix ? [{ t: 'text' as const, text: prefix }, ...body] : body;
}

/** 预览节点 → React：文本原样输出，表情画成图（与聊天区同一个 FaceEmoji）。 */
function PreviewNodes({ nodes }: { nodes: PreviewNode[] }) {
  return nodes.map((node, index) =>
    node.t === 'face' ? (
      <FaceEmoji
        // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
        key={index}
        element={{ faceId: node.faceId, faceText: node.label }}
        size="1.15em"
        className={cn('row-preview-face')}
      />
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
      <span key={index}>{node.text}</span>
    ),
  );
}

function formatDraftPreview(value: string | undefined) {
  if (!value) {
    return '';
  }

  return value
    .replace(/\[\[chat:(?:emoji|face|mface|fav|gif):[^\]]+\]\]/g, '[表情]')
    .replace(/\[[^\]\n]{1,32}\]/g, '[表情]')
    .replace(/\s+/g, ' ')
    .trim();
}

function isPinned(conversation: Conversation, preferences: ConversationPreferences): boolean {
  return conversationPinned(conversation, preferences);
}

function listRowClass(active: boolean, semanticClass: 'conversation-row' | 'contact-row') {
  return cn(semanticClass, active && 'active');
}
