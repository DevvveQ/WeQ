/**
 * 主聊天、会话预览和聊天记录结果共用的单条消息渲染。
 * 宿主提供会话和操作，消息行分流灰条和普通气泡。
 */

import type { ReactElement, ReactNode, MouseEvent as ReactMouseEvent } from 'react';
import { memo, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, EyeOff } from 'lucide-react';
import '../../styles/gray-tip-message.css';
import '../../styles/group-member-notices.css';
import { recordMessageCounter } from '../../lib/messagePerformance';
import type { ProfileShortcut } from '../../lib/profileClick';
import { MessageSelectionMark } from '../../components/MessageSelectionMark';
import type { Conversation, Message, MessageAction, User } from './types';
import { MessageBubble } from './messageBubble';
import { resolveMessageSender } from './conversationDisplay';
import type { MessageRenderer } from './messageRenderers';
import { GrayTipPokeMessage } from '../../components/GrayTipPokeMessage';
import { GrayTipRevokeMessage } from '../../components/GrayTipRevokeMessage';
import { GrayTipGroupMessage } from '../../components/GrayTipGroupMessage';
import { GrayTipXmlMessage } from '../../components/GrayTipXmlMessage';
import { GrayTipFileRecvMessage } from '../../components/GrayTipFileRecvMessage';
import { GrayTipTempSessionMessage } from '../../components/GrayTipTempSessionMessage';
import { GroupCallEndedMessage } from '../../components/GroupCallEndedMessage';
import { EmptyMessageTip } from '../../components/EmptyMessageTip';
import { shouldShowEmptyMessageDevice } from '../../components/EmptyMessageTip.shared';
import { ReactionEventTip, type ReactionEventTipData } from '../../components/ReactionEventTip';
import {
  InputStatusEventTip,
  type InputStatusEventTipData,
} from '../../components/InputStatusEventTip';
import type { EmptyMessageKind } from '@weq/service';
import { QqDynamic } from '../../components/QqDynamic';
import {
  qqDynamicContextFromConversation,
  qqDynamicElementProps,
} from '../../components/QqDynamic.shared';
import { SystemMessageContent } from '../../components/MessageProvenance';
import type { ReactionInteraction } from '../../components/SetEmojiReactions';
import { isSelfIdentity, selfIdentityValues } from '../../lib/selfIdentity';
import { VirtualConversationBadge } from '../../components/VirtualConversationAvatar';
import { type GrayTipMatch, grayTipOf, isAntiRecallInterceptTip } from './messageRow.shared';
import type { MessageDisplaySurface } from '../../components/MessageProvenance.shared';
import type { ProfileTarget } from '../../lib/profileNavigation';
import {
  forwardSupplementSenderDisplayName,
  isForwardSupplementSenderProtected,
} from '../../lib/forwardSupplementUi';
import type { MessageGroupPosition } from './chatTimelineModel';

/**
 * 一条灰条的**内容**（不含外层容器）。宿主自己决定外面包什么 —— 聊天区包一层带
 * `data-message-id` 的 div（为了右键菜单定位），转发窗口直接放进行里。
 */
export function GrayTipLine({
  gt,
  conversation,
  message,
  user,
  onReedit,
}: {
  gt: GrayTipMatch;
  conversation?: Conversation;
  message?: Message;
  user?: User;
  onReedit?: (message: Message) => Promise<boolean>;
}): ReactElement | null {
  switch (gt.kind) {
    case 'grayTipPoke':
      return (
        <GrayTipPokeMessage
          element={gt.el as never}
          conversation={conversation as never}
          message={message as never}
          user={user}
        />
      );
    case 'grayTipRevoke':
      return (
        <GrayTipRevokeMessage
          element={gt.el as never}
          conversation={conversation as never}
          message={message as never}
          user={user}
          onReedit={onReedit}
        />
      );
    case 'grayTipGroup':
      return (
        <GrayTipGroupMessage
          element={gt.el as never}
          conversation={conversation as never}
          message={message as never}
          user={user}
        />
      );
    case 'grayTipXml':
      return (
        <GrayTipXmlMessage
          element={gt.el as never}
          conversation={conversation}
          message={message}
          user={user}
        />
      );
    case 'grayTipFileRecv':
      return (
        <GrayTipFileRecvMessage
          element={gt.el as never}
          conversation={conversation}
          message={message}
          user={user}
        />
      );
    case 'grayTipTempSession':
      return <GrayTipTempSessionMessage element={gt.el as never} conversation={conversation} />;
    case 'groupCallEnded':
      return <GroupCallEndedMessage element={gt.el as never} />;
    case 'emptyMessage':
      return (
        <EmptyMessageTip
          emptyKind={(gt.el.data?.emptyKind as EmptyMessageKind | undefined) ?? 'unsupported'}
          message={message}
          conversation={conversation}
          user={user}
        />
      );
    case 'reactionEvent':
      return (
        <ReactionEventTip
          data={gt.el.data as unknown as ReactionEventTipData}
          message={message}
          conversation={conversation}
          user={user}
        />
      );
    case 'inputStatusEvent':
      return <InputStatusEventTip data={gt.el.data as unknown as InputStatusEventTipData} />;
    case 'qqDynamic': {
      const d = (gt.el.data ?? {}) as Record<string, unknown>;
      return (
        <div className="flex justify-center py-1">
          <QqDynamic
            {...qqDynamicElementProps(d, qqDynamicContextFromConversation(conversation, user))}
          />
        </div>
      );
    }
    default:
      return null;
  }
}

/**
 * 一条消息的完整渲染单元：命中灰条 → {@link GrayTipLine}；否则 → `MessageBubble`。
 *
 * 右键菜单、多选、删除恢复和头像操作由宿主按消息来源提供。
 */
export const MessageRow = memo(function MessageRow({
  message,
  memberShielded,
  memberShieldScope,
  groupPosition,
  conversation,
  user,
  sender,
  renderers,
  showSenderName = true,
  alwaysShowSenderName,
  alwaysShowTime,
  alwaysShowDate,
  surface,
  align,
  variant,
  embeddedInItem = false,
  profileTarget,
  avatarOverride,
  headingExtra,
  rowClassName,
  intentEnabled,
  intentAnalyzable,
  active = false,
  deleted = false,
  deletedKind,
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
  selectionMode = false,
  selected = false,
  onToggleSelect,
  reactionInteraction,
  onReactionChange,
  reactionBlockedReason,
  reactionBusy,
  reactionPending,
  repeatAction,
  pendingAction,
  recallingPoke,
  textResult,
  textResultRevision,
  /** 灰条外层的 class（聊天区靠它对齐，转发窗口用窄一点的边距）。 */
  grayTipClassName,
}: {
  message: Message;
  memberShielded?: boolean;
  memberShieldScope?: string;
  groupPosition?: MessageGroupPosition;
  conversation: Conversation;
  user: User;
  /** 已解析的发送者；缺省时从消息与会话资料解析。 */
  sender?: User;
  /** 消息体渲染器注册表（聊天区传 qqMessageRenderer 那份）。 */
  renderers?: MessageRenderer[];
  showSenderName?: boolean;
  alwaysShowSenderName?: boolean;
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  surface?: MessageDisplaySurface;
  align?: 'auto' | 'start';
  variant?: 'timeline' | 'compact' | 'plain';
  embeddedInItem?: boolean;
  profileTarget?: ProfileTarget;
  avatarOverride?: ReactNode;
  headingExtra?: ReactNode;
  rowClassName?: string;
  intentEnabled?: boolean;
  intentAnalyzable?: boolean;
  active?: boolean;
  deleted?: boolean;
  deletedKind?: 'weq' | 'qq';
  recallRevokerName?: string;
  hideRecallTag?: boolean;
  onRestore?: (msgId: string) => Promise<void>;
  onContextMenu?: (event: ReactMouseEvent, message: Message) => void;
  onLongPress?: (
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
  /** 「可能未送达」占位的移除（见 MessageBubble 的同名 prop）。 */
  onDismissUnsent?: (message: Message) => void;
  /** 从 WeQ 独立补全层移除单条合并转发补全消息（零修改 QQ 原库）。 */
  onRemoveForwardSupplement?: (message: Message) => void | Promise<void>;
  onStartOutgoing?: (message: Message) => void;
  onOpenDeviceDetails?: (message: Message) => void;
  onAvatarClick?: (sender: User, anchor: { x: number; y: number }) => void;
  getAvatarChatShortcut?: (sender: User) => ProfileShortcut | undefined;
  onAvatarContextMenu?: (event: ReactMouseEvent, sender: User) => void;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (message: Message, event?: ReactMouseEvent) => void;
  reactionInteraction?: ReactionInteraction;
  onReactionChange?: (message: Message, code: string, isSet: boolean) => void;
  reactionBlockedReason?: string | null;
  reactionBusy?: boolean;
  reactionPending?: ReactionInteraction['pending'];
  repeatAction?: ReactNode;
  pendingAction?: ReactNode;
  recallingPoke?: boolean;
  textResult?: ReactNode;
  textResultRevision?: unknown;
  grayTipClassName?: string;
}): ReactElement | null {
  recordMessageCounter('rowRenders');
  const reactions = useMemo(
    () =>
      onReactionChange
        ? {
            onChange: (code: string, isSet: boolean) => onReactionChange(message, code, isSet),
            blockedReason: reactionBlockedReason,
            busy: reactionBusy,
            pending: reactionPending,
          }
        : reactionInteraction,
    [
      onReactionChange,
      message,
      reactionBlockedReason,
      reactionBusy,
      reactionPending,
      reactionInteraction,
    ],
  );
  const gt = grayTipOf(message);
  // 触发器补进的「已拦截」灰条只服务本机 QQ；WeQ 原消息已有撤回标记，不再重复显示。
  if (isAntiRecallInterceptTip(message)) return null;
  if (gt) {
    return (
      // 右鍵菜单与普通消息同一入口（聊天区靠它弹「复制 / 删除 / 多选」），
      // 所以这一层必须保留 data-message-id 与 onContextMenu。
      <div
        className={[
          grayTipClassName,
          'weq-system-message-row',
          recallingPoke ? 'is-recalling-poke' : '',
          !embeddedInItem ? 'weq-message-selectable' : '',
          !embeddedInItem && selectionMode ? 'selection-mode' : '',
          !embeddedInItem && selected ? 'is-selected' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        data-message-id={embeddedInItem ? undefined : message.id}
        data-weq-select-id={!embeddedInItem && selectionMode ? message.id : undefined}
        data-weq-selection-id={!embeddedInItem && selectionMode ? message.id : undefined}
        data-weq-touch-context={!embeddedInItem && onContextMenu && !selectionMode ? '' : undefined}
        tabIndex={embeddedInItem ? undefined : selectionMode ? 0 : -1}
        onContextMenu={onContextMenu ? (event) => onContextMenu(event, message) : undefined}
        onClickCapture={
          !embeddedInItem && selectionMode && onToggleSelect
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
                onToggleSelect(message, event);
              }
            : undefined
        }
      >
        {!embeddedInItem && selectionMode ? <MessageSelectionMark selected={selected} /> : null}
        <SystemMessageContent
          message={message}
          conversation={conversation}
          alwaysShowTime={alwaysShowTime}
          alwaysShowDate={alwaysShowDate}
          showMetadata={gt.kind === 'emptyMessage'}
          showDevice={
            gt.kind !== 'emptyMessage' ||
            shouldShowEmptyMessageDevice(
              (gt.el.data?.emptyKind as EmptyMessageKind | undefined) ?? 'unsupported',
              message,
              conversation,
              user,
            )
          }
        >
          <GrayTipLine
            gt={gt}
            conversation={conversation}
            message={message}
            user={user}
            onReedit={selectionMode ? undefined : onReedit}
          />
        </SystemMessageContent>
      </div>
    );
  }
  const mine = isSelfIdentity(new Set(selfIdentityValues(user)), message.senderId);
  const renderBubble = () => {
    // 只读列表可在外层接管长按和右键。
    const noopContextMenu = onContextMenu ?? (() => {});
    const noopLongPress = onLongPress ?? (() => {});
    const author = sender ?? resolveMessageSender(message, conversation, user);
    const protectedSupplement = isForwardSupplementSenderProtected(message);
    const supplementName = message.forwardSupplement
      ? forwardSupplementSenderDisplayName(message)
      : '';
    const resolvedSenderName =
      (protectedSupplement && supplementName) ||
      message.historicalSenderName ||
      displayNameOf(author) ||
      supplementName;
    return (
      <MessageBubble
        message={message}
        groupPosition={groupPosition}
        conversation={conversation}
        sender={author}
        mine={mine}
        senderName={resolvedSenderName}
        senderAvatarUrl={author.avatarUrl}
        senderSeed={author.identityValue}
        senderKind={author.kind}
        avatarBadge={author.clone ? <VirtualConversationBadge /> : undefined}
        showSenderName={
          showSenderName || Boolean(message.historicalSenderName) || protectedSupplement
        }
        alwaysShowSenderName={alwaysShowSenderName}
        alwaysShowTime={alwaysShowTime}
        alwaysShowDate={alwaysShowDate}
        surface={surface}
        align={align}
        variant={variant}
        embeddedInItem={embeddedInItem}
        profileTarget={protectedSupplement ? undefined : profileTarget}
        avatarOverride={avatarOverride}
        headingExtra={headingExtra}
        rowClassName={rowClassName}
        intentEnabled={intentEnabled}
        intentAnalyzable={intentAnalyzable}
        active={active}
        renderers={renderers}
        deleted={deleted}
        deletedKind={deletedKind ?? message.deletedKind}
        recallRevokerName={recallRevokerName ?? message.recallRevokerName}
        hideRecallTag={hideRecallTag}
        onRestore={onRestore}
        onContextMenu={noopContextMenu}
        onLongPress={noopLongPress}
        onSwipeReply={onSwipeReply}
        onQuickReply={onQuickReply}
        onQuickReact={onQuickReact}
        onQuickCopy={onQuickCopy}
        onQuickMore={onQuickMore}
        onAction={onAction}
        onReedit={onReedit}
        onDismissUnsent={onDismissUnsent}
        onRemoveForwardSupplement={onRemoveForwardSupplement}
        onStartOutgoing={onStartOutgoing}
        onOpenDeviceDetails={onOpenDeviceDetails}
        onAvatarClick={protectedSupplement ? undefined : onAvatarClick}
        getAvatarChatShortcut={protectedSupplement ? undefined : getAvatarChatShortcut}
        onAvatarContextMenu={protectedSupplement ? undefined : onAvatarContextMenu}
        selectionMode={selectionMode}
        selected={selected}
        onToggleSelect={onToggleSelect}
        reactionInteraction={reactions}
        repeatAction={repeatAction}
        pendingAction={pendingAction}
        textResult={textResult}
        textResultRevision={textResultRevision}
      />
    );
  };
  if (!memberShielded || mine || conversation.type !== 'group' || conversation.generated)
    return renderBubble();
  // 切入多选时仍然折叠正文，选择标记对齐整行左侧选择列并保留拖选定位。
  if (selectionMode)
    return (
      <div
        className={[
          'weq-system-message-row',
          'weq-graytip-fold-row',
          'is-shielded',
          'weq-member-shielded',
          'weq-message-selectable',
          'selection-mode',
          selected ? 'is-selected' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        data-message-id={message.id}
        data-weq-select-id={message.id}
        data-weq-selection-id={message.id}
        onContextMenu={onContextMenu ? (event) => onContextMenu(event, message) : undefined}
        onClick={(event) => {
          event.stopPropagation();
          onToggleSelect?.(message, event);
        }}
      >
        <MessageSelectionMark selected={selected} />
        <button
          type="button"
          className="weq-graytip text-center text-xs weq-graytip-fold-line weq-graytip-fold-pill is-shielded"
          data-weq-select-id={message.id}
          data-weq-selection-id={message.id}
          aria-pressed={selected}
          disabled={!onToggleSelect}
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelect?.(message, event);
          }}
        >
          <EyeOff
            className="weq-graytip-fold-shield-icon"
            size={12}
            strokeWidth={1.85}
            aria-hidden
          />
          <span className="weq-graytip-fold-summary">已屏蔽成员的消息</span>
        </button>
      </div>
    );
  return (
    <ShieldedMessage
      key={`${memberShieldScope ?? ''}\0${user.id}\0${conversation.id}\0${message.senderUid ?? ''}\0${message.id}`}
      message={message}
      onContextMenu={onContextMenu}
      renderBubble={renderBubble}
    />
  );
});

/** 保留原消息的列表位置和定位锚点；独立渲染且未走时间线折叠投影时兜底逐条展开。 */
function ShieldedMessage({
  message,
  onContextMenu,
  renderBubble,
}: {
  message: Message;
  onContextMenu?: (event: ReactMouseEvent, message: Message) => void;
  renderBubble: () => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div
        className={[
          'weq-system-message-row',
          'weq-graytip-fold-row',
          'is-shielded',
          'weq-member-shielded',
          open ? 'weq-member-shielded-expanded' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        data-message-id={open ? undefined : message.id}
        data-weq-fold-kind="shielded-member"
        data-weq-fold-role={open ? 'header' : 'collapsed'}
        onContextMenu={onContextMenu ? (event) => onContextMenu(event, message) : undefined}
        onClick={
          open
            ? undefined
            : (event) => {
                if ((event.target as Element | null)?.closest?.('button')) return;
                setOpen(true);
              }
        }
      >
        {open ? (
          <div className="weq-graytip text-xs weq-graytip-fold-line weq-graytip-fold-divider is-shielded">
            <div className="weq-graytip-fold-divider-inner">
              <span className="weq-graytip-fold-divider-label">已展开已屏蔽成员的消息</span>
              <button
                type="button"
                className="weq-graytip-fold-action is-collapse"
                aria-expanded={true}
                onClick={() => setOpen(false)}
              >
                <span>收起</span>
                <ChevronUp
                  className="weq-graytip-fold-chevron"
                  size={12}
                  strokeWidth={2}
                  aria-hidden
                />
              </button>
            </div>
          </div>
        ) : (
          <div className="weq-graytip text-center text-xs weq-graytip-fold-line weq-graytip-fold-pill is-shielded">
            <EyeOff
              className="weq-graytip-fold-shield-icon"
              size={12}
              strokeWidth={1.85}
              aria-hidden
            />
            <span className="weq-graytip-fold-summary">已屏蔽成员的消息</span>
            <button
              type="button"
              className="weq-graytip-fold-action is-expand"
              aria-expanded={false}
              onClick={() => setOpen(true)}
            >
              <span>查看</span>
              <ChevronDown
                className="weq-graytip-fold-chevron"
                size={12}
                strokeWidth={2}
                aria-hidden
              />
            </button>
          </div>
        )}
      </div>
      {open ? renderBubble() : null}
    </>
  );
}

function displayNameOf(user: User): string {
  return user.displayName || user.username || '';
}
export type { GrayTipMatch } from './messageRow.shared';
