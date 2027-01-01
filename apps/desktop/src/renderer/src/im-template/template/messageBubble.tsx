import { isOfficialBotTitleDisplay, resolveGroupBotPresentation } from '@weq/codec';
import { clockFormatter, timeDate } from '@weq/time';
import { formatGroupBotTooltip } from '../../lib/groupTitleDisplay';
import {
  shouldShowBubbleAvatar,
  useBubbleLayoutPreference,
  useBubbleLayoutPreferences,
} from '../../lib/bubbleLayoutPreferences';
import { resolveSenderColorIndex } from '../../lib/senderColor';
import { MOBILE_EDGE_SWIPE_INSET } from '../../lib/mobileNavigation';
import {
  ChatAvatarMenuContext,
  directPokePeerId,
  ProfileChatShortcutContext,
} from '../../lib/chatNavigation';
import { activateProfile, type ProfileShortcut } from '../../lib/profileClick';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IS_WEB } from '../../lib/target.shared';
import {
  preferenceValue,
  useClientPreferences,
  usePreferenceValue,
} from '../../lib/clientPreferences';
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Bot,
  Captions,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Forward,
  MoreHorizontal,
  RefreshCw,
  Reply,
  RotateCcw,
  SendHorizontal,
  SmilePlus,
  TriangleAlert,
  Undo2,
  X,
} from 'lucide-react';
import {
  forwardSupplementStatusLabel,
  forwardSupplementStatusTitle,
  isForwardSupplementSenderProtected,
} from '../../lib/forwardSupplementUi';
import { MessageSelectionMark } from '../../components/MessageSelectionMark';
import { OutgoingSendProgress } from '../../components/OutgoingSendProgress';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import {
  BubbleInsideSlotsContext,
  type BubbleInsideSlots,
  type BubbleInsideTimeSlot,
} from './messageBubbleSlots.shared';
import {
  defaultMessageRenderers,
  renderDefaultMessageContent,
  type MessageRenderer,
} from './messageRenderers.shared';
import { TimeLabel } from '../../components/TimeLabel';
import { SenderAvatar } from '../../components/SenderAvatar';
import { ProfileAvatar } from '../../components/ProfileAvatar';
import type { ProfileTarget } from '../../lib/profileNavigation';
import type { Conversation, GroupMember, Message, MessageAction, User } from './types';
import { cn } from './classNames';
import { SetEmojiReactions, type ReactionInteraction } from '../../components/SetEmojiReactions';
import { useMessageIntentSense } from '../../components/intentSense/useMessageIntentSense';
import { useSelfBubble, useSelfPendant } from '../../hooks/useSelfPendant';
import { useMessageRowDress } from '../../hooks/useMessageRowDress';
import { isFileCardMessage } from '../../lib/plainBubble';
import { MessageProvenance, MessageSideSlot } from '../../components/MessageProvenance';
import {
  MESSAGE_META_SURFACE_POLICY,
  MessageSideVoiceActionContext,
  ShowMessageTimeContext,
  ShowMessageTimeSecondsContext,
  resolveEffectiveMetaMode,
  type MessageDisplaySurface,
  type MessageSideVoiceAction,
} from '../../components/MessageProvenance.shared';
import { MessageExpansion, MessageLayoutChange } from '../../components/MessageExpansion';
import { OutgoingMessageName } from './outgoingMessageName';
import '../../styles/message-deletion.css';
import '../../styles/message-hover-actions.css';
import { useToastApi } from '../../components/Toast.shared';
import {
  NotificationSourceContext,
  messageNotificationSource,
} from '../../lib/notificationNavigation.shared';
import { NotificationSourceProvider } from '../../lib/notificationNavigation';
import { GroupMessageBadge } from '../../components/GroupMessageBadge';
import { messageHasIntentText } from '../../lib/intentTimeline';
import type { MessageGroupPosition } from './chatTimelineModel';
import '../../styles/chat-interactions.css';
import '../../styles/message-repeat.css';
import '../../styles/composer-reedit.css';
import '../../styles/unsent-message.css';
import '../../styles/bubble-layout.css';

import {
  COLLAPSE_LONG_MESSAGE_HEIGHT_PX,
  COLLAPSE_LONG_MESSAGE_THRESHOLD_PX,
  classifyBubbleContentKind,
  mayExceedLongMessageThreshold,
  observeLongMessageElement,
  resolveBubbleLayoutState,
} from './messageBubble.shared';

const swipeReplySlop = 10;
const swipeReplyDistance = 59;
const swipeReplyMaxOffset = 89;

export const MessageStickyAvatar = memo(function MessageStickyAvatar({
  message,
  conversation,
  sender,
  mine,
  senderName,
  senderAvatarUrl,
  senderSeed,
  avatarBadge,
  onAvatarClick,
  getAvatarChatShortcut,
  onAvatarContextMenu,
}: {
  message: Message;
  conversation: Conversation;
  sender: User & Partial<GroupMember>;
  mine: boolean;
  senderName: string;
  senderAvatarUrl: string | null;
  senderSeed: string;
  avatarBadge?: import('react').ReactNode;
  onAvatarClick?: (sender: User, anchor: { x: number; y: number }) => void;
  getAvatarChatShortcut?: (sender: User) => ProfileShortcut | undefined;
  onAvatarContextMenu?: (event: ReactMouseEvent, sender: User) => void;
}) {
  const bubbleAvatarScope = useBubbleLayoutPreference('bubbleAvatarScope');
  const pendantUrl = useSelfPendant();
  const avatarRef = useRef<HTMLElement | null>(null);
  const outgoingMetadata = Boolean(message.optimistic || message.outgoingId);
  const widgetId = message.decoration?.widgetId ?? 0;
  const decoration = useMemo(
    () => (widgetId ? { bubbleId: 0, fontId: 0, widgetId } : undefined),
    [widgetId],
  );
  const dress = useMessageRowDress(decoration, avatarRef, {
    mine,
    pending: outgoingMetadata,
    fallbackPendant: pendantUrl,
  });
  const chatShortcut = useContext(ProfileChatShortcutContext);
  function handleAvatarClick(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const anchor =
      event.detail === 0
        ? { x: rect.left, y: rect.bottom, trigger: event.currentTarget }
        : { x: event.clientX, y: event.clientY, trigger: event.currentTarget };
    activateProfile(
      event,
      () => onAvatarClick?.(sender, anchor),
      getAvatarChatShortcut
        ? getAvatarChatShortcut(sender)
        : !conversation.generated
          ? chatShortcut?.({
              kind: 'direct',
              user: sender,
              ...(conversation.type === 'group'
                ? {
                    pokeGroupCode: conversation.group.identityValue,
                    tempSourceGroupCode: conversation.group.identityValue,
                    tempSourceGroupName: conversation.group.name,
                  }
                : conversation.type === 'direct'
                  ? { pokePeerId: directPokePeerId(conversation) }
                  : {}),
            })
          : undefined,
    );
  }
  const senderProtected = isForwardSupplementSenderProtected(message);
  const disableQqShow = senderProtected || Boolean(message.forwardSupplement);
  const effectiveOnAvatarClick = senderProtected ? undefined : onAvatarClick;
  const effectiveOnAvatarContextMenu = senderProtected ? undefined : onAvatarContextMenu;
  const avatarContent = (
    <>
      {!mine && conversation.generated?.kind === 'assistant' ? (
        <span className="avatar weq-asst-avatar" aria-hidden>
          <FEATURE_ICONS.assistant />
        </span>
      ) : (
        <SenderAvatar
          name={senderName}
          uin={senderProtected ? undefined : sender.identityValue}
          avatarUrl={senderAvatarUrl}
          seed={senderSeed}
          widget={dress.widget}
          fallbackUrl={dress.fallbackPendant}
          enableQqShow={disableQqShow ? false : undefined}
        />
      )}
      {!mine ? avatarBadge : null}
    </>
  );
  const AvatarContainer = effectiveOnAvatarClick ? 'button' : 'span';
  if (
    !shouldShowBubbleAvatar({
      scope: bubbleAvatarScope,
      mine,
      conversationType: conversation.type,
    })
  ) {
    return null;
  }
  return (
    <AvatarContainer
      ref={(node: HTMLElement | null) => {
        avatarRef.current = node;
      }}
      className={cn(
        'weq-sticky-avatar-host',
        effectiveOnAvatarClick ? 'message-avatar-button' : 'message-avatar-wrap',
        mine && 'is-self mine',
      )}
      data-record-widget={dress.attributes['data-record-widget']}
      data-widget={dress.attributes['data-widget']}
      {...(effectiveOnAvatarClick
        ? {
            type: 'button',
            'data-weq-force-click': 'profile',
            'aria-label': `查看 ${senderName} 的资料`,
            onClick: handleAvatarClick,
          }
        : {})}
      onContextMenu={
        effectiveOnAvatarContextMenu
          ? (event) => effectiveOnAvatarContextMenu(event, sender)
          : undefined
      }
    >
      {avatarContent}
    </AvatarContainer>
  );
});

export function MessageBubble(props: Parameters<typeof MessageBubbleBody>[0]) {
  const inherited = useContext(NotificationSourceContext);
  const uin = inherited?.binding?.expectedAccountUin;
  const configId = inherited?.binding?.expectedAccountConfigId;
  const conv = props.conversation.id;
  const kind = props.conversation.type === 'group' ? 'group' : 'c2c';
  const { id, msgSeq, sourceFormat, ntSeqVerified } = props.message;
  const source = useMemo(
    () =>
      messageNotificationSource(
        { id: conv, type: kind },
        { id, msgSeq, sourceFormat, ntSeqVerified },
        uin && configId ? { expectedAccountUin: uin, expectedAccountConfigId: configId } : null,
      ),
    [uin, configId, kind, conv, id, msgSeq, sourceFormat, ntSeqVerified],
  );
  return (
    <NotificationSourceProvider source={source}>
      <MessageBubbleBody {...props} />
    </NotificationSourceProvider>
  );
}

function MessageBubbleBody({
  message,
  groupPosition,
  conversation,
  sender,
  mine,
  senderName,
  senderAvatarUrl,
  senderSeed,
  senderKind,
  showSenderName,
  alwaysShowSenderName,
  alwaysShowTime,
  alwaysShowDate,
  surface,
  align = 'auto',
  variant = 'timeline',
  embeddedInItem = false,
  profileTarget,
  avatarOverride,
  headingExtra,
  rowClassName,
  intentEnabled,
  intentAnalyzable,
  active,
  renderers,
  deleted,
  deletedKind,
  hideDeletedBadge,
  recallRevokerName,
  hideRecallTag,
  onRestore,
  onContextMenu,
  onLongPress,
  onSwipeReply,
  onQuickReply,
  onQuickReact,
  onQuickCopy,
  onQuickMore,
  onAction,
  onReedit,
  onDismissUnsent,
  onRemoveForwardSupplement,
  onStartOutgoing,
  onOpenDeviceDetails,
  onAvatarClick,
  getAvatarChatShortcut,
  onAvatarContextMenu,
  selected,
  selectionMode,
  onToggleSelect,
  reactionInteraction,
  repeatAction,
  pendingAction,
  textResult,
  textResultRevision,
  avatarBadge,
}: {
  message: Message;
  groupPosition?: MessageGroupPosition;
  conversation: Conversation;
  sender: User & Partial<GroupMember>;
  mine: boolean;
  senderName: string;
  senderAvatarUrl: string | null;
  senderSeed: string;
  senderKind?: 'human' | 'bot';
  showSenderName: boolean;
  alwaysShowSenderName?: boolean;
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  surface?: MessageDisplaySurface;
  /** `'start'` 强制左对齐（用于转发窗口/合成转发预览），仍保留 `data-weq-dress-mine` 供我方装扮匹配。 */
  align?: 'auto' | 'start';
  /** `'compact'` 缩小头像与间距；`'plain'` 去除气泡底框（用于纯文本检索降级行）。 */
  variant?: 'timeline' | 'compact' | 'plain';
  /** 外层列表项已持有 `data-message-id` / 焦点 / 多选标记时跳过重复输出。 */
  embeddedInItem?: boolean;
  profileTarget?: ProfileTarget;
  avatarOverride?: import('react').ReactNode;
  headingExtra?: import('react').ReactNode;
  rowClassName?: string;
  intentEnabled?: boolean;
  intentAnalyzable?: boolean;
  active: boolean;
  renderers?: MessageRenderer[];
  /** WeQ-deleted: rendered in place under a translucent overlay + restore-on-hover. */
  deleted?: boolean;
  /**
   * Deleted origin: `'weq'` (WeQ deleted, restorable) or `'qq'` (QQ-native
   * recall / delete elsewhere, NOT restorable → "QQ删除" veil, no restore
   * button). Preferred over the legacy boolean `deleted`.
   */
  deletedKind?: 'weq' | 'qq';
  /**
   * 宿主自绘「已删除 / QQ删除」标识时置位：只保留气泡本身那种半透明已删除观感
   * （见 `.message-line.is-deleted .message-bubble`），不再在气泡右下角叠那枚小标签。
   * 「删除列表」面板用它 —— 列表本身就在讲已删除，徽标是重复信息。
   */
  hideDeletedBadge?: boolean;
  /**
   * Recall reviser's display name — shown in the 撤回 tag when an admin recalled
   * someone else's message with a known revoker. Resolved by the
   * parent from `message.recall.revokeUid`.
   */
  recallRevokerName?: string;
  /**
   * 宿主已在气泡上方自绘撤回信息（撤回者 + 时间）时置位：不再在气泡下方渲染
   * `.weq-msg-recall-tag`，避免同一件事在一行里出现两遍 / 互相重叠。
   */
  hideRecallTag?: boolean;
  /** Restore a WeQ-deleted message (only used when `deleted`). */
  onRestore?: (msgId: string) => Promise<void>;
  onContextMenu: (event: ReactMouseEvent, message: Message) => void;
  onLongPress: (
    point: { x: number; y: number },
    message: Message,
    target?: EventTarget | null,
  ) => void;
  onAction?: (message: Message, action: MessageAction) => void | Promise<void>;
  onSwipeReply?: (message: Message) => void;
  onQuickReply?: (message: Message) => void;
  onQuickReact?: (event: ReactMouseEvent<HTMLButtonElement>, message: Message) => void;
  onQuickCopy?: (event: ReactMouseEvent<HTMLButtonElement>, message: Message) => void;
  onQuickMore?: (event: ReactMouseEvent<HTMLButtonElement>, message: Message) => void;
  onReedit?: (message: Message) => Promise<boolean>;
  /**
   * 「可能未送达」（回执 seq=0）占位的移除出口。这类占位没有可信序号，只能一直挂在
   * 时间线末尾，所以给一个一次点击的移除按钮；内容不进原库，不需要二次确认。
   */
  onDismissUnsent?: (message: Message) => void;
  /** 从 WeQ 独立补全层移除单条合并转发补全消息（零修改 QQ 原库）。 */
  onRemoveForwardSupplement?: (message: Message) => void | Promise<void>;
  onStartOutgoing?: (message: Message) => void;
  onOpenDeviceDetails?: (message: Message) => void;
  onAvatarClick?: (sender: User, anchor: { x: number; y: number }) => void;
  getAvatarChatShortcut?: (sender: User) => ProfileShortcut | undefined;
  /** 右键头像：弹出「@他 / 戳一戳」轻互动菜单。 */
  onAvatarContextMenu?: (event: ReactMouseEvent, sender: User) => void;
  /** 多选：这一行被选中（整行高亮 + 勾选标）。 */
  selected?: boolean;
  /** 多选模式：点击整行切换选中（而不是触发右键菜单）。 */
  selectionMode?: boolean;
  onToggleSelect?: (message: Message, event?: ReactMouseEvent) => void;
  reactionInteraction?: ReactionInteraction;
  repeatAction?: import('react').ReactNode;
  pendingAction?: import('react').ReactNode;
  textResult?: import('react').ReactNode;
  textResultRevision?: unknown;
  /** 本地克隆等展示标识，不改变发送者或 QQ 消息能力。 */
  avatarBadge?: import('react').ReactNode;
}) {
  const bubbleLayout = useBubbleLayoutPreferences();
  const timeModeContext = useContext(ShowMessageTimeContext);
  const showTimeSeconds = useContext(ShowMessageTimeSecondsContext);
  const notificationToast = useToastApi();
  // 只订阅名称、等级与头衔的组合，其他共享偏好变化不重绘消息。
  const groupDisplay = useClientPreferences(() =>
    conversation.type === 'group'
      ? Number(preferenceValue('showGroupMemberName')) |
        (Number(preferenceValue('showGroupMemberLevel')) << 1) |
        (Number(preferenceValue('showGroupMemberTitle')) << 2)
      : 0,
  );
  const groupContinuation = groupPosition === 'middle' || groupPosition === 'last';
  const senderNameVisible =
    alwaysShowSenderName ||
    (showSenderName && (conversation.type !== 'group' || Boolean(groupDisplay & 1)));
  const longPressTimerRef = useRef<number | null>(null);
  const longPressPointRef = useRef<{ x: number; y: number } | null>(null);
  const longPressAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const swipeReply = useRef<{
    id: number;
    x: number;
    y: number;
    moving: boolean;
    timeline?: HTMLElement | null;
    unlockScroll?: () => void;
  } | null>(null);
  const lineRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const collapsibleContentRef = useRef<HTMLDivElement | null>(null);
  const effectiveSurface: MessageDisplaySurface =
    surface ?? (alwaysShowTime || alwaysShowDate ? 'independent' : 'timeline');
  const collapseLongMessages = usePreferenceValue('collapseLongMessages');
  const [longMessageOverflow, setLongMessageOverflow] = useState(false);
  const [longMessageExpanded, setLongMessageExpanded] = useState(false);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [removingSupplement, setRemovingSupplement] = useState(false);
  const [reeditArmed, setReeditArmed] = useState(false);
  const [reeditBusy, setReeditBusy] = useState(false);
  const reeditPending = useRef(false);
  // 自己账号的静态挂件，仅在消息与本地装扮都没有挂件时回退。
  const pendantUrl = useSelfPendant();
  const selfBubbleId = useSelfBubble();
  const outgoingMetadata = Boolean(message.optimistic || message.outgoingId);
  // 文件卡保留普通气泡，但不套个性气泡：整条消息只有一个文件卡时，装扮一律不参与
  // （连 `data-bubble` 也不挂，否则分组圆角和 retro 方框会跳过这条消息）。
  const visualMine = align === 'start' ? false : mine;
  const plainBubble = variant === 'plain' || isFileCardMessage(message.qqElements);
  const decoration =
    variant === 'plain' || plainBubble
      ? undefined
      : (message.decoration ??
        (mine && message.optimistic
          ? { bubbleId: selfBubbleId, fontId: 0, widgetId: 0 }
          : undefined));
  const dress = useMessageRowDress(decoration, bubbleRef, {
    mine,
    pending: outgoingMetadata,
    fallbackPendant: pendantUrl,
  });
  const renderContext = { message, conversation, sender, mine, fontSize: dress.fontSize };
  const renderer = (renderers ?? defaultMessageRenderers).find((item) => item.match(renderContext));
  const isCustomRenderer = Boolean(
    renderer && renderer.id !== 'plain-text' && renderer.id !== 'qq-elements',
  );
  const collapseEligible =
    collapseLongMessages &&
    variant !== 'plain' &&
    (effectiveSurface === 'timeline' || effectiveSurface === 'forward') &&
    (isCustomRenderer || Boolean(dress.fontSize) || mayExceedLongMessageThreshold(message));
  useLayoutEffect(() => {
    setLongMessageExpanded(false);
  }, [message.id, collapseEligible]);
  useLayoutEffect(() => {
    if (!collapseEligible) {
      setLongMessageOverflow(false);
      return;
    }
    const el = collapsibleContentRef.current;
    if (!el) return;
    let handle: ReturnType<typeof observeLongMessageElement> | null = null;
    const measure = () => {
      handle?.syncChild();
      const next = el.scrollHeight > COLLAPSE_LONG_MESSAGE_THRESHOLD_PX;
      setLongMessageOverflow((prev) => (prev === next ? prev : next));
    };
    handle = observeLongMessageElement(el, measure);
    measure();
    return () => handle?.disconnect();
  }, [collapseEligible, message.id, message.body, message.qqElements]);
  const isLongMessageCollapsed = collapseEligible && longMessageOverflow && !longMessageExpanded;
  // Deleted origin — prefer the explicit kind; fall back to the legacy boolean
  // (which always meant a WeQ delete). `qq` = QQ-native recall, not restorable.
  const resolvedKind: 'weq' | 'qq' | null = deletedKind ?? (deleted ? 'weq' : null);
  const isDeleted = resolvedKind !== null;
  const isQqDeleted = resolvedKind === 'qq';

  // Recall marker — the anti-recall trigger caught a QQ recall of this message;
  // 原文保持可读、可交互，轻微淡化气泡内容，由独立标签说明是谁撤回。
  // 未同步入库的发送消息：发送中仅显示旁侧圈圈，正常回执后隐藏，失败才显示下方提示。
  const optimistic = message.optimistic;
  const optimisticRejected = message.optimisticRejected;
  const optimisticText =
    optimistic === 'failed'
      ? '发送失败'
      : optimistic === 'sent' && optimisticRejected
        ? '可能未送达'
        : null;
  const recall = (
    message as { recall?: { revokeUid: string; sameSender: boolean; recallTs: number } }
  ).recall;
  const recallText = !recall
    ? null
    : !recall.revokeUid
      ? '这条消息已被撤回'
      : recall.sameSender
        ? mine
          ? '你撤回了这条消息'
          : '对方撤回了这条消息'
        : `${recallRevokerName?.trim() || '管理员'} 撤回了这条消息`;
  useEffect(
    () => setReeditArmed(false),
    [message.id, optimistic, optimisticRejected, recall?.recallTs],
  );
  const dismissable = Boolean(
    onDismissUnsent && mine && !selectionMode && optimistic === 'sent' && optimisticRejected,
  );
  const StatusTag = mine && onReedit && !selectionMode && (recall || isDeleted) ? 'button' : 'div';
  const reeditClass = StatusTag === 'button' ? 'weq-msg-reedit-trigger' : undefined;
  async function activateReedit(event: ReactMouseEvent) {
    event.stopPropagation();
    if (reeditPending.current) return;
    reeditPending.current = true;
    setReeditBusy(true);
    try {
      await onReedit?.(message);
    } finally {
      reeditPending.current = false;
      setReeditBusy(false);
    }
  }
  const statusProps =
    StatusTag === 'button'
      ? {
          type: 'button' as const,
          'aria-label': '重新编辑',
          onClick: activateReedit,
          disabled: reeditBusy,
          'aria-busy': reeditBusy,
        }
      : {};

  // 群精华角标：消息 seq 命中本地 group_essence 表（仅数据库，不联网）时，
  // 在气泡下方标记行打「星形 精华」标，与群精华入口共用图形。
  const isEssence =
    conversation.type === 'group' &&
    message.msgSeq != null &&
    (conversation.group.essenceSeqs ?? []).includes(String(message.msgSeq));
  // 群待办角标：与「精华」并排放在同一行，区分进行中与已完成的待办。
  const todoState =
    conversation.type === 'group' && message.msgSeq != null
      ? conversation.group.todoStates?.[String(message.msgSeq)]
      : undefined;

  function clearLongPress() {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    const target = event.target;
    if (event.pointerType === 'touch') {
      resetSwipeReply();
      const pane = event.currentTarget.closest<HTMLElement>('.chat-pane');
      const paneRect = pane?.getBoundingClientRect();
      // 竖屏群聊右边缘留给群聊侧栏拉出手势，与消息左滑引用区分。
      const insideRightGroupEdge =
        Boolean(pane?.classList.contains('with-group-info')) &&
        Boolean(pane?.classList.contains('has-compact-header')) &&
        paneRect !== undefined &&
        paneRect.width > 0 &&
        paneRect.right - event.clientX <= MOBILE_EDGE_SWIPE_INSET;
      if (
        onSwipeReply &&
        event.isPrimary &&
        event.button === 0 &&
        event.clientX > MOBILE_EDGE_SWIPE_INSET &&
        !insideRightGroupEdge &&
        target instanceof Element &&
        // 引用预览可轻点跳转，也可从这里开始滑动整条消息。
        !target.closest(
          'a, button:not(.qq-media-action, .message-avatar-button, .weq-message-name-profile), input, textarea, select, video, audio, pre, [contenteditable], [role="button"]:not(.qq-reply-quote), [role="slider"]',
        ) &&
        !event.currentTarget.querySelector('pre') &&
        event.currentTarget.ownerDocument.getSelection()?.isCollapsed !== false
      ) {
        swipeReply.current = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          moving: false,
        };
      }
    }
    if (IS_WEB || selectionMode || event.pointerType === 'mouse' || event.button !== 0) {
      return;
    }
    const bubble = bubbleRef.current;
    if (!bubble || !(target instanceof Node) || !bubble.contains(target)) return;
    const startPoint = { x: event.clientX, y: event.clientY };
    const rect = (
      bubble.querySelector<HTMLElement>(
        ':scope > .weq-repeat-content > :is(.message-content, .weq-collapsible-wrap)',
      ) ?? bubble
    ).getBoundingClientRect();
    longPressPointRef.current = startPoint;
    longPressAnchorRef.current = {
      x: rect.left + rect.width / 2,
      y: rect.bottom,
    };
    clearLongPress();
    longPressTimerRef.current = window.setTimeout(() => {
      resetSwipeReply();
      const anchorPoint = longPressAnchorRef.current ?? startPoint;
      selectMessageContent();
      onLongPress(anchorPoint, message, target);
      clearLongPress();
    }, 460);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const swipe = swipeReply.current;
    if (swipe?.id === event.pointerId) {
      const line = event.currentTarget;
      const dx = swipe.x - event.clientX;
      const dy = Math.abs(event.clientY - swipe.y);
      if (!swipe.moving && (dx < -swipeReplySlop || (dy > swipeReplySlop && dy >= dx))) {
        resetSwipeReply();
      } else if (!swipe.moving && dx > swipeReplySlop) {
        swipe.moving = true;
        // 锁定横滑后在本次触摸期间拦截纵向滚动，避免手势稍有上下偏移触发 pointercancel 弹回。
        const view = line.ownerDocument.defaultView;
        if (view) {
          const preventVerticalScroll = (touchEvent: TouchEvent) => {
            if (touchEvent.cancelable) touchEvent.preventDefault();
          };
          view.addEventListener('touchmove', preventVerticalScroll, { passive: false });
          swipe.unlockScroll = () => {
            view.removeEventListener('touchmove', preventVerticalScroll);
          };
        }
        // 用未移动的外层定位箭头，快速连续滑动时也不会受上一轮回弹影响。
        const viewport = line.closest('.message-scroll');
        const timelineEl = line.closest<HTMLElement>('.weq-virtual-timeline');
        swipe.timeline = timelineEl;
        timelineEl?.setAttribute('data-swipe-dragging', '');
        const row = line.parentElement;
        const edge =
          viewport && row
            ? viewport.getBoundingClientRect().right - row.getBoundingClientRect().right
            : 0;
        line.style.setProperty('--swipe-reply-edge', `${edge}px`);
        line.setPointerCapture(event.pointerId);
      }
      if (swipe.moving) {
        const distance = Math.max(0, dx);
        const offset = Math.min(
          swipeReplyMaxOffset,
          distance <= swipeReplyDistance
            ? distance
            : swipeReplyDistance + (distance - swipeReplyDistance) / 3,
        );
        // 只移动当前消息行，不触发 React 重绘或移动同组消息。
        line.setAttribute('data-swipe-dragging', '');
        line.toggleAttribute('data-swipe-ready', dx >= swipeReplyDistance);
        line.style.setProperty('--swipe-reply-x', `${-offset}px`);
      }
    }
    const point = longPressPointRef.current;
    if (!point) {
      return;
    }
    if (Math.hypot(event.clientX - point.x, event.clientY - point.y) > 10) {
      clearLongPress();
    }
  }

  function resetSwipeReply() {
    swipeReply.current?.unlockScroll?.();
    if (swipeReply.current?.moving) {
      swipeReply.current.timeline?.removeAttribute('data-swipe-dragging');
      const line = lineRef.current;
      line?.removeAttribute('data-swipe-dragging');
      line?.removeAttribute('data-swipe-ready');
      line?.style.removeProperty('--swipe-reply-x');
    }
    swipeReply.current = null;
  }

  function cancelTouch() {
    resetSwipeReply();
    clearLongPress();
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const swipe = swipeReply.current;
    cancelTouch();
    if (!swipe?.moving || swipe.id !== event.pointerId) return;
    const dx = swipe.x - event.clientX;
    if (
      dx >= swipeReplyDistance &&
      event.currentTarget.ownerDocument.getSelection()?.isCollapsed !== false
    )
      onSwipeReply?.(message);
  }

  function selectMessageContent() {
    const content = bubbleRef.current?.querySelector('.message-content');
    if (!content || (!content.textContent?.trim() && !content.querySelector('img, [role="img"]'))) {
      return;
    }

    const range = document.createRange();
    range.selectNodeContents(content);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  async function handleActionClick(
    event: ReactMouseEvent<HTMLButtonElement>,
    action: MessageAction,
  ) {
    event.stopPropagation();
    if (!onAction || pendingActionId) {
      return;
    }

    setPendingActionId(action.id);
    try {
      await onAction(message, action);
    } finally {
      setPendingActionId((current) => (current === action.id ? null : current));
    }
  }

  // 卸载时清掉未触发的长按计时器。直接操作 ref，免得把每次渲染新建的
  // clearLongPress 当依赖。
  useEffect(
    () => () => {
      swipeReply.current?.unlockScroll?.();
      swipeReply.current?.timeline?.removeAttribute('data-swipe-dragging');
      swipeReply.current = null;
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    },
    [],
  );

  async function handleRestoreClick(event: ReactMouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!onRestore || restoring) {
      return;
    }
    setRestoring(true);
    try {
      await onRestore(message.id);
    } catch (error) {
      notificationToast.push({
        tone: 'error',
        title: '恢复消息失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRestoring(false);
    }
  }

  async function handleRemoveForwardSupplementClick(event: ReactMouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!onRemoveForwardSupplement || removingSupplement) {
      return;
    }
    setRemovingSupplement(true);
    try {
      await onRemoveForwardSupplement(message);
    } catch (error) {
      notificationToast.push({
        tone: 'error',
        title: '移除合并转发补全失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRemovingSupplement(false);
    }
  }

  const senderProtected = isForwardSupplementSenderProtected(message);
  const disableQqShow = senderProtected || Boolean(message.forwardSupplement);
  const effectiveOnAvatarClick = senderProtected ? undefined : onAvatarClick;
  const effectiveProfileTarget = senderProtected ? undefined : profileTarget;
  const effectiveOnAvatarContextMenu = senderProtected ? undefined : onAvatarContextMenu;

  const chatShortcut = useContext(ProfileChatShortcutContext);
  const openAvatarMenu = useContext(ChatAvatarMenuContext);
  function handleAvatarClick(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const anchor =
      event.detail === 0
        ? { x: rect.left, y: rect.bottom, trigger: event.currentTarget }
        : { x: event.clientX, y: event.clientY, trigger: event.currentTarget };
    activateProfile(
      event,
      () => effectiveOnAvatarClick?.(sender, anchor),
      getAvatarChatShortcut
        ? getAvatarChatShortcut(sender)
        : !conversation.generated
          ? chatShortcut?.({
              kind: 'direct',
              user: sender,
              ...(conversation.type === 'group'
                ? {
                    pokeGroupCode: conversation.group.identityValue,
                    tempSourceGroupCode: conversation.group.identityValue,
                    tempSourceGroupName: conversation.group.name,
                  }
                : conversation.type === 'direct'
                  ? { pokePeerId: directPokePeerId(conversation) }
                  : {}),
            })
          : undefined,
    );
  }

  const avatarContent = (
    <>
      {!mine && conversation.generated?.kind === 'assistant' ? (
        <span className="avatar weq-asst-avatar" aria-hidden>
          <FEATURE_ICONS.assistant />
        </span>
      ) : (
        <SenderAvatar
          name={senderName}
          uin={senderProtected ? undefined : sender.identityValue}
          avatarUrl={senderAvatarUrl}
          seed={senderSeed}
          widget={dress.widget}
          fallbackUrl={dress.fallbackPendant}
          enableQqShow={disableQqShow ? false : undefined}
        />
      )}
      {!mine ? avatarBadge : null}
    </>
  );
  const senderUin =
    sender.uin ?? (sender.identityLabel === 'QQ' ? sender.identityValue : undefined);
  const botPresentation =
    conversation.type === 'group' &&
    (senderKind === 'bot' || isOfficialBotTitleDisplay(sender.titleDisplay))
      ? resolveGroupBotPresentation({
          profileType: sender.botProfileType,
          titleDisplay: sender.titleDisplay,
          markedBot: senderKind === 'bot',
          ...(senderUin ? { uin: senderUin } : {}),
        })
      : undefined;
  const botLabel = botPresentation?.source ? formatGroupBotTooltip(botPresentation) : '机器人';
  const badgeMember =
    senderUin && sender.uin !== senderUin ? { ...sender, uin: senderUin } : sender;
  const content =
    renderer?.render(renderContext) ?? renderDefaultMessageContent(message, dress.fontSize);
  const metaPlacement =
    variant === 'plain' ? 'heading' : MESSAGE_META_SURFACE_POLICY[effectiveSurface].placement;
  const provenancePrecision =
    conversation.generated || message.optimistic ? 'millisecond' : 'second';
  const intentSense = useMessageIntentSense({
    msgId: String(message.id),
    bubbleRef,
    enabled: intentEnabled ?? variant !== 'plain',
    analyzable: intentAnalyzable ?? messageHasIntentText(message),
    inlineChip: true,
  });
  const hasReactions = Boolean(
    message.setEmojiList?.length ||
      reactionInteraction?.pending?.isSet ||
      reactionInteraction?.pending?.snapshot?.length,
  );
  const contentKind = useMemo(() => classifyBubbleContentKind(message), [message]);
  const layoutState = resolveBubbleLayoutState({
    preferences: bubbleLayout,
    conversationType: conversation.type,
    mine,
    visualMine,
    align,
    variant,
    metaPlacement,
    dressed: dress.dressed,
    isCustomRenderer,
    contentKind,
    groupPosition,
    senderNameVisible,
    hasGroupBadge: conversation.type === 'group' && Boolean(groupDisplay & 6),
    alwaysShowSenderName,
    isLongMessageCollapsed,
    hasReactions,
  });
  const senderColorIndex =
    bubbleLayout.coloredGroupSenderName && conversation.type === 'group'
      ? resolveSenderColorIndex({
          uid: senderProtected ? undefined : (message.senderUid ?? sender.uid),
          uin: senderProtected ? undefined : senderUin,
          senderId: senderProtected ? undefined : message.senderId || sender.id,
          name: senderName,
        })
      : null;
  const AvatarContainer = effectiveOnAvatarClick ? 'button' : 'span';
  const avatar = !layoutState.renderAvatarOnRow ? null : avatarOverride ? (
    avatarOverride
  ) : effectiveProfileTarget && !effectiveOnAvatarClick ? (
    <ProfileAvatar
      target={effectiveProfileTarget}
      className={cn('message-avatar-button', visualMine && 'is-self')}
    >
      {avatarContent}
    </ProfileAvatar>
  ) : (
    <AvatarContainer
      className={cn(
        effectiveOnAvatarClick ? 'message-avatar-button' : 'message-avatar-wrap',
        visualMine && 'is-self',
      )}
      {...(effectiveOnAvatarClick
        ? {
            type: 'button',
            'data-weq-force-click': 'profile',
            title: '查看资料',
            'aria-label': `查看 ${senderName} 的资料`,
            onClick: handleAvatarClick,
          }
        : {})}
      onContextMenu={
        effectiveOnAvatarContextMenu
          ? (event) => effectiveOnAvatarContextMenu(event, sender)
          : undefined
      }
    >
      {avatarContent}
    </AvatarContainer>
  );
  const avatarSlot = !layoutState.showAvatar ? null : groupPosition ? (
    <span className="message-avatar-slot" aria-hidden={!layoutState.renderAvatarOnRow || undefined}>
      {avatar}
    </span>
  ) : (
    avatar
  );
  const senderNameNode =
    senderNameVisible &&
    effectiveOnAvatarClick &&
    (conversation.generated || message.historicalSenderName) ? (
      <button
        type="button"
        className={cn(
          'weq-message-name-profile',
          senderColorIndex !== null && 'weq-sender-name-colored',
        )}
        data-sender-color={senderColorIndex !== null ? String(senderColorIndex) : undefined}
        data-weq-force-click="profile"
        aria-label={`查看 ${senderName} 的名片`}
        onClick={(event) => {
          event.stopPropagation();
          handleAvatarClick(event);
        }}
        onContextMenu={openAvatarMenu ? (event) => openAvatarMenu(event, sender) : undefined}
      >
        <span data-privacy-sensitive>{senderName}</span>
      </button>
    ) : senderNameVisible ? (
      <span
        className={senderColorIndex !== null ? 'weq-sender-name-colored' : undefined}
        data-sender-color={senderColorIndex !== null ? String(senderColorIndex) : undefined}
        data-privacy-sensitive
      >
        {senderName}
      </span>
    ) : null;
  const botIconNode =
    senderKind === 'bot' &&
    (!botPresentation || (!botPresentation.isOfficialBotTitle && !botPresentation.conflict)) ? (
      <small className="bot-badge" aria-label={botLabel} title={botLabel}>
        <Bot size={12} strokeWidth={2.4} />
      </small>
    ) : null;
  const senderHeading =
    !groupContinuation &&
    (senderNameVisible || (conversation.type === 'group' && Boolean(groupDisplay & 6))) ? (
      <>
        {conversation.type === 'group' ? (
          <GroupMessageBadge
            member={badgeMember}
            botPresentation={botPresentation}
            showLevel={Boolean(groupDisplay & 2)}
            showTitle={Boolean(groupDisplay & 4)}
          />
        ) : null}
        {senderNameNode}
        {botIconNode}
      </>
    ) : null;
  const insideHeaderNode = layoutState.senderNameInside ? (
    <div className="weq-bubble-inside-header">
      <span
        className={cn(
          'weq-bubble-inside-sender',
          senderColorIndex !== null && 'weq-sender-name-colored',
        )}
        data-sender-color={senderColorIndex !== null ? String(senderColorIndex) : undefined}
      >
        {senderNameNode}
        {botIconNode}
      </span>
      {groupDisplay & 6 ? (
        <span className="weq-bubble-inside-badge">
          <GroupMessageBadge
            member={badgeMember}
            botPresentation={botPresentation}
            showLevel={Boolean(groupDisplay & 2)}
            showTitle={Boolean(groupDisplay & 4)}
          />
        </span>
      ) : null}
    </div>
  ) : null;
  const hasOutsideReactions = hasReactions && !layoutState.reactionsInside;
  const hasAttributeRow = Boolean(
    isEssence || todoState || intentSense.showChips || hasOutsideReactions,
  );
  const forwardSupplement = message.forwardSupplement;
  const showForwardSupplementTag = Boolean(forwardSupplement);
  const showRecallTag = Boolean(recallText && !hideRecallTag);
  const showDeletedTag = Boolean(isDeleted && !hideDeletedBadge);
  const showQueuedTag = Boolean(
    outgoingMetadata && mine && !selectionMode && optimistic === 'queued',
  );
  const showOptimisticTag = Boolean(outgoingMetadata && !showQueuedTag && optimisticText);
  const hasLifecycleRow = Boolean(
    pendingAction ||
      showForwardSupplementTag ||
      showRecallTag ||
      showDeletedTag ||
      showQueuedTag ||
      showOptimisticTag,
  );
  const hasSideMetadata = metaPlacement === 'side';
  const headingProvenance =
    metaPlacement === 'heading' ? (
      <MessageProvenance
        message={message}
        conversation={conversation}
        surface={effectiveSurface}
        placement="heading"
        precision={provenancePrecision}
        animate={outgoingMetadata}
        alwaysShowTime={alwaysShowTime}
        alwaysShowDate={alwaysShowDate}
        onOpenDeviceDetails={
          onOpenDeviceDetails && !selectionMode ? () => onOpenDeviceDetails(message) : undefined
        }
      />
    ) : null;
  const sendingState =
    optimistic === 'sending'
      ? {
          transferId: message.transferId,
          outgoingToHost: message.outgoingToHost,
        }
      : null;
  const insideTimeSlot: BubbleInsideTimeSlot | null = (() => {
    if (!layoutState.timeInside) return null;
    const policy = MESSAGE_META_SURFACE_POLICY[effectiveSurface];
    const effectiveTimeMode = resolveEffectiveMetaMode(
      policy.time,
      timeModeContext,
      Boolean(alwaysShowTime),
      true,
    );
    const date = effectiveTimeMode !== 'off' ? timeDate(message.createdAt) : null;
    const clock = date ? clockFormatter.format(date, showTimeSeconds ? 'second' : 'minute') : null;
    const statusNode = sendingState ? (
      <OutgoingSendProgress
        transferId={sendingState.transferId}
        outgoingToHost={sendingState.outgoingToHost}
        inline
      />
    ) : optimistic === 'failed' ? (
      <TriangleAlert
        size={11}
        className="weq-bubble-time-status is-failed"
        aria-label={message.optimisticError || '发送失败'}
      />
    ) : optimistic === 'queued' ? (
      <Clock size={11} className="weq-bubble-time-status is-queued" aria-label="排队中" />
    ) : null;
    if (!clock && !statusNode) return null;
    const timeHoverOnly = effectiveTimeMode === 'hover';
    const wholeHoverOnly = timeHoverOnly && !statusNode;
    const timeNode = clock ? (
      timeHoverOnly && statusNode ? (
        <span className="weq-bubble-time-hover-part">
          <TimeLabel value={message.createdAt} precision={provenancePrecision} tabbable={false}>
            {clock}
          </TimeLabel>
        </span>
      ) : (
        <TimeLabel value={message.createdAt} precision={provenancePrecision} tabbable={false}>
          {clock}
        </TimeLabel>
      )
    ) : null;
    return {
      node: (
        <>
          {timeNode}
          {statusNode}
        </>
      ),
      spacerText: clock ?? '',
      hasStatusIcon: Boolean(statusNode),
      hoverOnly: wholeHoverOnly,
    };
  })();
  const insideReactionsNode = layoutState.reactionsInside ? (
    <SetEmojiReactions
      list={message.setEmojiList}
      groupId={conversation.type === 'group' ? conversation.group.identityValue : null}
      sequence={Number((message as { msgSeq?: unknown }).msgSeq) || 0}
      interaction={selectionMode ? undefined : reactionInteraction}
      placement="inside"
    />
  ) : null;
  const bubbleTimeSlot = layoutState.timeInsideMode === 'bubble' ? insideTimeSlot : null;
  const mediaTimeOverlayNode =
    layoutState.timeInsideMode === 'media' && insideTimeSlot ? (
      <span className={cn('weq-bubble-time-media', insideTimeSlot.hoverOnly && 'is-hover-only')}>
        <span className="weq-bubble-inside-time">{insideTimeSlot.node}</span>
      </span>
    ) : null;
  const insideSlots: BubbleInsideSlots | null =
    insideHeaderNode || bubbleTimeSlot || mediaTimeOverlayNode || insideReactionsNode
      ? {
          header: insideHeaderNode,
          time: bubbleTimeSlot,
          mediaTimeOverlay: mediaTimeOverlayNode,
          reactions: insideReactionsNode,
        }
      : null;
  const [voiceSideAction, setVoiceSideAction] = useState<MessageSideVoiceAction | null>(null);
  const sideAction = sendingState && !layoutState.timeInside ? null : repeatAction;
  const baseHoverActionCount =
    effectiveSurface === 'timeline' &&
    !selectionMode &&
    !isDeleted &&
    !recall &&
    !message.generatedPending
      ? Number(Boolean(onQuickReply)) +
        Number(Boolean(onQuickReact)) +
        Number(Boolean(onQuickCopy)) +
        Number(Boolean(onQuickMore))
      : 0;
  const toolbarVoiceAction = baseHoverActionCount > 0 && !sendingState ? voiceSideAction : null;
  const renderedContent = (
    <MessageSideVoiceActionContext.Provider
      value={baseHoverActionCount > 0 ? setVoiceSideAction : null}
    >
      <BubbleInsideSlotsContext.Provider value={insideSlots}>
        {content}
      </BubbleInsideSlotsContext.Provider>
    </MessageSideVoiceActionContext.Provider>
  );
  const hoverActionCount = baseHoverActionCount + Number(Boolean(toolbarVoiceAction));
  const hasHoverActions = hoverActionCount > 0;
  const hoverBarRef = useRef<HTMLDivElement | null>(null);
  const syncHoverBarEdge = useCallback(() => {
    const bar = hoverBarRef.current;
    const side = bar?.parentElement;
    if (!bar || !side) return;
    const scroller = side.closest<HTMLElement>('.message-scroll, .chat-messages, .chat-body');
    if (!scroller) {
      delete bar.dataset.hoverBarEdge;
      return;
    }
    const sideRect = side.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    if (scrollerRect.width <= 0) {
      delete bar.dataset.hoverBarEdge;
      return;
    }
    const needed = (bar.offsetWidth || hoverActionCount * 26 + 4) + 10;
    const availableOuter = visualMine
      ? sideRect.left - scrollerRect.left
      : scrollerRect.right - sideRect.right;
    if (availableOuter < needed) bar.dataset.hoverBarEdge = 'above';
    else delete bar.dataset.hoverBarEdge;
  }, [hoverActionCount, visualMine]);
  useLayoutEffect(() => {
    if (!hasHoverActions) return;
    syncHoverBarEdge();
  }, [hasHoverActions, syncHoverBarEdge]);
  const hoverActionsNode = hasHoverActions ? (
    <div
      ref={hoverBarRef}
      className="weq-msg-hover-bar"
      role="toolbar"
      aria-label="消息快捷操作"
      style={{ '--weq-hover-bar-w': `${hoverActionCount * 26 + 4}px` } as CSSProperties}
      onFocus={syncHoverBarEdge}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {onQuickReply ? (
        <button
          type="button"
          className="weq-msg-hover-btn"
          aria-label="引用回复"
          title="引用"
          onClick={() => onQuickReply(message)}
        >
          <Reply size={14} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
      {onQuickReact ? (
        <button
          type="button"
          className="weq-msg-hover-btn"
          aria-label="贴表情"
          title="贴表情"
          onClick={(event) => onQuickReact(event, message)}
        >
          <SmilePlus size={14} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
      {onQuickCopy ? (
        <button
          type="button"
          className="weq-msg-hover-btn"
          aria-label="复制消息"
          title="复制"
          onClick={(event) => onQuickCopy(event, message)}
        >
          <Copy size={14} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
      {toolbarVoiceAction ? (
        <button
          type="button"
          className="weq-msg-hover-btn"
          aria-label={toolbarVoiceAction.title}
          title={toolbarVoiceAction.title}
          onClick={() => toolbarVoiceAction.onActivate()}
        >
          <Captions size={14} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
      {onQuickMore ? (
        <button
          type="button"
          className="weq-msg-hover-btn"
          aria-label="更多操作"
          title="更多"
          onClick={(event) => onQuickMore(event, message)}
        >
          <MoreHorizontal size={14} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
    </div>
  ) : null;
  return (
    <div
      ref={lineRef}
      className={cn(
        'message-line',
        !embeddedInItem && 'weq-message-selectable',
        visualMine ? 'mine' : 'theirs',
        recall && 'is-recalled',
        isDeleted && 'is-deleted',
        isQqDeleted && 'is-qq-deleted',
        !embeddedInItem && selectionMode && 'selection-mode',
        !embeddedInItem && selected && 'is-selected',
        rowClassName,
      )}
      data-message-id={embeddedInItem ? undefined : message.id}
      data-message-variant={variant !== 'timeline' ? variant : undefined}
      data-weq-dress-mine={align === 'start' && mine ? true : undefined}
      data-swipe-reply={Boolean(onSwipeReply) || undefined}
      data-hover-actions={hasHoverActions ? '' : undefined}
      data-message-group={dress.dressed ? undefined : groupPosition}
      data-grouped-dress-bubble={dress.dressed ? groupPosition : undefined}
      data-avatar-align={layoutState.avatarAlign === 'bottom' ? 'bottom' : undefined}
      data-avatar-hidden={!layoutState.showAvatar ? 'true' : undefined}
      data-sender-name-inside={layoutState.senderNameInside ? 'true' : undefined}
      data-time-inside={layoutState.timeInside ? 'true' : undefined}
      data-generated-message-id={
        conversation.generated && !message.generatedPending ? message.id : undefined
      }
      data-weq-select-id={!embeddedInItem && selectionMode ? message.id : undefined}
      data-weq-selection-id={!embeddedInItem && selectionMode ? message.id : undefined}
      // 普通模式给 -1：不进 Tab 顺序，但允许聊天区用方向键把焦点落到消息上。
      tabIndex={embeddedInItem ? undefined : selectionMode ? 0 : -1}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={cancelTouch}
      onPointerLeave={(event) => {
        if (swipeReply.current?.moving && swipeReply.current.id === event.pointerId) return;
        cancelTouch();
      }}
      onLostPointerCapture={(event) => {
        if (event.target === event.currentTarget) cancelTouch();
      }}
      onClickCapture={
        selectionMode && onToggleSelect
          ? (event) => {
              event.stopPropagation();
              event.preventDefault();
              onToggleSelect(message, event);
            }
          : undefined
      }
      {...dress.attributes}
    >
      <MessageLayoutChange
        anchor={lineRef}
        details={[
          ['.message-bubble > .weq-message-expansion .qq-message-text-result', textResultRevision],
          ['.msg-reactions', message.setEmojiList, reactionInteraction?.pending],
          ['.weq-msg-meta-chips', isEssence, todoState, intentSense.showChips],
          [
            '.weq-msg-lifecycle-row',
            Boolean(pendingAction),
            showForwardSupplementTag,
            showRecallTag,
            showDeletedTag,
            showQueuedTag,
            optimisticText,
          ],
          ['.message-actions', message.actions],
          ['.weq-collapsible-body', isLongMessageCollapsed],
          [
            '.message-content, .weq-message-heading',
            dress.bubbleId,
            dress.fontId,
            dress.fontSize,
            sender.memberLevel,
            sender.customTitle,
            sender.levelName,
            sender.titleDisplay,
            sender.role,
            layoutState.senderNameInside,
            layoutState.hideOutsideOwnGroupName,
            layoutState.timeInsideMode,
            layoutState.reactionsInside,
            layoutState.showAvatar,
            layoutState.avatarAlign,
          ],
        ]}
      />
      {!embeddedInItem && selectionMode ? (
        <MessageSelectionMark selected={selected ?? false} />
      ) : null}
      {!visualMine ? avatarSlot : null}
      <div
        ref={bubbleRef}
        className={cn('message-bubble', active && 'context-active')}
        onContextMenu={(event) => {
          cancelTouch();
          onContextMenu(event, message);
        }}
        onDragStart={(event) => event.preventDefault()}
      >
        {groupContinuation ? (
          <>
            <span className="sr-only" data-privacy-sensitive>
              {senderName}
            </span>
            {headingProvenance ? (
              <div className="weq-message-heading is-continuation">{headingProvenance}</div>
            ) : null}
          </>
        ) : (
          <>
            {layoutState.hideOutsideOwnGroupName ? (
              <span className="sr-only" data-privacy-sensitive>
                {senderName}
              </span>
            ) : null}
            {(!layoutState.senderNameInside &&
              !layoutState.hideOutsideOwnGroupName &&
              senderHeading) ||
            headingProvenance ||
            headingExtra ? (
              <div className="weq-message-heading">
                {!layoutState.senderNameInside &&
                !layoutState.hideOutsideOwnGroupName &&
                senderHeading ? (
                  mine && conversation.type === 'group' && outgoingMetadata ? (
                    <OutgoingMessageName sequence={message.msgSeq}>
                      {senderHeading}
                    </OutgoingMessageName>
                  ) : (
                    <span className="message-name">{senderHeading}</span>
                  )
                ) : null}
                {headingProvenance}
                {headingExtra}
              </div>
            ) : null}
          </>
        )}
        <div
          className="weq-repeat-content"
          onPointerEnter={hasHoverActions ? syncHoverBarEdge : undefined}
        >
          {collapseEligible ? (
            <div
              className={cn(
                'weq-collapsible-wrap',
                isLongMessageCollapsed && 'is-collapsed',
                longMessageOverflow && !isLongMessageCollapsed && 'is-expanded',
              )}
            >
              <div
                ref={collapsibleContentRef}
                className={cn('weq-collapsible-body', isLongMessageCollapsed && 'is-collapsed')}
                style={
                  isLongMessageCollapsed
                    ? { maxHeight: `${COLLAPSE_LONG_MESSAGE_HEIGHT_PX}px` }
                    : undefined
                }
              >
                {renderedContent}
              </div>
              {longMessageOverflow ? (
                isLongMessageCollapsed ? (
                  <button
                    type="button"
                    className="weq-message-fold-fade"
                    aria-expanded={false}
                    aria-label="展开超长消息"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      setLongMessageExpanded(true);
                    }}
                  >
                    <span className="weq-message-fold-cue">
                      <span>展开</span>
                      <ChevronDown size={14} strokeWidth={2.1} aria-hidden />
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="weq-message-fold-collapse"
                    aria-expanded={true}
                    aria-label="收起超长消息"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      setLongMessageExpanded(false);
                    }}
                  >
                    <span>收起</span>
                    <ChevronUp size={13} strokeWidth={2.1} aria-hidden />
                  </button>
                )
              ) : null}
              {layoutState.timeInsideMode === 'collapsed' && insideTimeSlot ? (
                <div
                  className={cn(
                    'weq-collapsible-inside-time',
                    contentKind === 'borderless-media' && 'is-media',
                    insideTimeSlot.hoverOnly && 'is-hover-only',
                  )}
                >
                  {contentKind === 'borderless-media' ? (
                    <span className="weq-bubble-time-media">
                      <span className="weq-bubble-inside-time">{insideTimeSlot.node}</span>
                    </span>
                  ) : (
                    <span className="weq-bubble-inside-time">{insideTimeSlot.node}</span>
                  )}
                </div>
              ) : null}
            </div>
          ) : (
            renderedContent
          )}
          {hasSideMetadata ? (
            <MessageSideSlot
              action={sideAction}
              hoverActions={hoverActionsNode}
              sendingState={sendingState}
              message={message}
              conversation={conversation}
              surface={effectiveSurface}
              precision={provenancePrecision}
              animate={outgoingMetadata}
              hideTime={layoutState.timeInside}
              hideSending={layoutState.timeInside}
              onOpenDeviceDetails={
                onOpenDeviceDetails && !selectionMode
                  ? () => onOpenDeviceDetails(message)
                  : undefined
              }
            />
          ) : sendingState ? (
            <div className="weq-message-side">
              <OutgoingSendProgress
                transferId={sendingState.transferId}
                outgoingToHost={sendingState.outgoingToHost}
              />
              {hoverActionsNode}
            </div>
          ) : sideAction ? (
            <div className="weq-message-side">
              {sideAction}
              {hoverActionsNode}
            </div>
          ) : hoverActionsNode ? (
            <div className="weq-message-side is-hover-bar-only">{hoverActionsNode}</div>
          ) : null}
        </div>
        <MessageExpansion>{textResult}</MessageExpansion>
        {/* 属性与互动行：群精华、群待办、意图感知（固定宽度，排在贴表情前）与贴表情统一并排。 */}
        {hasAttributeRow ? (
          <div className="weq-message-followup weq-message-chip-row weq-msg-meta-chips">
            {isEssence ? (
              <span className="weq-msg-meta-pill weq-msg-essence-badge" title="该消息为群精华">
                <FEATURE_ICONS.groupEssence size={12} strokeWidth={2.2} aria-hidden />
                <span>精华</span>
              </span>
            ) : null}
            {todoState ? (
              <span
                className={cn(
                  'weq-msg-meta-pill weq-msg-todo-badge',
                  todoState === 'completed' && 'is-completed',
                )}
                title={todoState === 'completed' ? '该群待办已完成' : '该消息为群待办'}
              >
                {todoState === 'completed' ? (
                  <CheckCircle2 size={12} strokeWidth={2.2} aria-hidden />
                ) : (
                  <FEATURE_ICONS.groupTodo size={12} strokeWidth={2.2} aria-hidden />
                )}
                <span>{todoState === 'completed' ? '已完成的待办' : '待办'}</span>
              </span>
            ) : null}
            {intentSense.chipsNode}
            {hasOutsideReactions ? (
              <SetEmojiReactions
                list={message.setEmojiList}
                groupId={conversation.type === 'group' ? conversation.group.identityValue : null}
                sequence={Number((message as { msgSeq?: unknown }).msgSeq) || 0}
                interaction={selectionMode ? undefined : reactionInteraction}
              />
            ) : null}
          </div>
        ) : null}
        {/* 状态与生命周期行：撤回中、合并转发补全及「移除」、防撤回、已删除／QQ删除及「恢复」、排队／失败／静默丢弃及「移除」并排。 */}
        {hasLifecycleRow ? (
          <div className="weq-message-followup weq-msg-lifecycle-row">
            {pendingAction}
            {forwardSupplement ? (
              <>
                <span
                  className="weq-msg-status-tag weq-msg-forward-supplement-tag"
                  title={forwardSupplementStatusTitle(forwardSupplement)}
                  data-sanitization-level={forwardSupplement.sanitizationLevel}
                >
                  <Forward size={12} aria-hidden />
                  <span>{forwardSupplementStatusLabel()}</span>
                </span>
                {!selectionMode && onRemoveForwardSupplement ? (
                  <button
                    type="button"
                    className="weq-msg-status-action weq-msg-remove-supplement"
                    title="从 WeQ 独立补全层移除这条补全记录（不修改 QQ 原库）"
                    aria-label="移除这条合并转发补全消息"
                    disabled={removingSupplement}
                    aria-busy={removingSupplement || undefined}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      void handleRemoveForwardSupplementClick(event);
                    }}
                  >
                    <X size={12} aria-hidden />
                    <span>{removingSupplement ? '移除中…' : '移除'}</span>
                  </button>
                ) : null}
              </>
            ) : null}
            {showRecallTag ? (
              <StatusTag
                {...statusProps}
                className={cn('weq-msg-status-tag weq-msg-recall-tag', reeditClass)}
                title="防撤回已保留原消息"
              >
                <Undo2 size={12} />
                {reeditClass ? (
                  <span className="weq-msg-recall-labels" aria-hidden="true">
                    <span className="weq-msg-recall-label">{recallText}</span>
                    <span className="weq-msg-recall-action">重新编辑</span>
                  </span>
                ) : (
                  <span>{recallText}</span>
                )}
              </StatusTag>
            ) : null}
            {showDeletedTag ? (
              <div
                className={cn('weq-msg-deleted-veil')}
                aria-label={isQqDeleted ? 'QQ删除的消息' : '已删除的消息'}
              >
                <StatusTag
                  {...statusProps}
                  className={cn(
                    'weq-msg-status-tag weq-msg-deleted-badge',
                    reeditClass,
                    reeditClass && reeditArmed && 'is-armed',
                  )}
                  onMouseEnter={reeditClass ? () => setReeditArmed(true) : undefined}
                  onMouseLeave={reeditClass ? () => setReeditArmed(false) : undefined}
                  onFocus={reeditClass ? () => setReeditArmed(true) : undefined}
                  onBlur={reeditClass ? () => setReeditArmed(false) : undefined}
                >
                  {reeditArmed && reeditClass ? '重新编辑' : isQqDeleted ? 'QQ删除' : '已删除'}
                </StatusTag>
                {!isQqDeleted && !selectionMode && onRestore ? (
                  <button
                    type="button"
                    className={cn('weq-msg-status-action weq-msg-restore')}
                    title="恢复这条消息"
                    disabled={restoring}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      void handleRestoreClick(event);
                    }}
                  >
                    <RotateCcw size={12} aria-hidden />
                    <span>{restoring ? '恢复中…' : '恢复'}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
            {showQueuedTag ? (
              <button
                type="button"
                className={cn(
                  'weq-msg-status-tag weq-msg-optimistic-tag weq-msg-reedit-trigger is-queued',
                  reeditArmed && 'is-armed',
                )}
                title="立即发送这条消息"
                aria-label="立即发送"
                disabled={!onStartOutgoing}
                onMouseEnter={() => setReeditArmed(true)}
                onMouseLeave={() => setReeditArmed(false)}
                onFocus={() => setReeditArmed(true)}
                onBlur={() => setReeditArmed(false)}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onStartOutgoing?.(message);
                }}
              >
                {reeditArmed ? (
                  <SendHorizontal size={12} aria-hidden />
                ) : (
                  <Clock size={12} aria-hidden />
                )}
                <span>{reeditArmed ? '立即发送' : '排队中'}</span>
              </button>
            ) : null}
            {showOptimisticTag ? (
              <>
                {optimistic === 'failed' ? (
                  <button
                    type="button"
                    className="weq-msg-status-tag weq-msg-optimistic-tag weq-msg-reedit-trigger is-failed"
                    aria-label="重试发送"
                    title={message.optimisticError || '重试发送'}
                    disabled={!onStartOutgoing || selectionMode || !mine}
                    onMouseEnter={() => setReeditArmed(true)}
                    onMouseLeave={() => setReeditArmed(false)}
                    onFocus={() => setReeditArmed(true)}
                    onBlur={() => setReeditArmed(false)}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onStartOutgoing?.(message);
                    }}
                  >
                    <RefreshCw size={12} aria-hidden />
                    <span>{reeditArmed ? '重试发送' : '发送失败'}</span>
                  </button>
                ) : (
                  <div
                    className={cn(
                      'weq-msg-status-tag weq-msg-optimistic-tag',
                      `is-${optimistic}`,
                      optimisticRejected && 'is-rejected',
                    )}
                    title={'服务端未分配消息序号，这条消息可能未被送达，请与对方确认。'}
                  >
                    <TriangleAlert size={12} />
                    <span>{optimisticText}</span>
                  </div>
                )}
                {dismissable ? (
                  <button
                    data-danger="outline"
                    type="button"
                    className={cn('weq-msg-status-action weq-msg-dismiss-unsent')}
                    title="从本机列表移除这条（对方是否收到不受影响）"
                    aria-label="移除这条未送达的消息"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onDismissUnsent?.(message);
                    }}
                  >
                    <X size={12} />
                    <span>移除</span>
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
        {intentSense.overlaysNode}
        {message.actions?.length ? (
          <div className={cn('message-actions')}>
            {message.actions.map((action) => {
              const pending = pendingActionId === action.id;
              return (
                <button
                  key={action.id}
                  type="button"
                  className={cn(
                    'message-action-button',
                    action.style === 'primary' && 'primary',
                    action.style === 'danger' && 'danger',
                    pending && 'pending',
                  )}
                  aria-busy={pending || undefined}
                  disabled={Boolean(pendingActionId)}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    void handleActionClick(event, action);
                  }}
                >
                  {action.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      {selectionMode ? null : renderer?.renderTrailing?.(renderContext)}
      {visualMine ? avatarSlot : null}
      {onSwipeReply ? (
        <span className="weq-swipe-reply-icon" aria-hidden="true">
          <Reply size={22} />
        </span>
      ) : null}
    </div>
  );
}
