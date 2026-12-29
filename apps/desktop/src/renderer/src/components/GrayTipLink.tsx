import { useContext } from 'react';
import type { Conversation, Message, User } from '../im-template/template/types';
import { GroupResourceNavigationContext } from '../lib/conversationSettingsNavigation';
import { parseGrayTipLink } from '../lib/grayTipLink';
import { GrayTipLinkNavigationContext } from '../lib/grayTipLinkNavigation';
import { createGrayTipNameResolver, GrayTipNamesContext } from '../lib/grayTipProfile';
import { GroupNoticeCardNavigationContext } from '../lib/groupNoticeNavigation';
import { openLink } from '../lib/linkify';
import { ProfileNavigationContext } from '../lib/profileNavigation';
import { SELF_LABEL, isSelfIdentity, selfIdentityValues } from '../lib/selfIdentity';
import { ReplyJumpContext } from '../state/messageContext';
import { GrayTipPerson } from './GrayTipPerson';
import '../styles/gray-tip-message.css';

export interface GrayTipLinkProps {
  text: string;
  url?: unknown;
  msgSeq?: unknown;
  conversation?: Conversation;
  message?: Message;
  user?: User;
  /** 是否在 `<url>` 指向自己时显示为「你」（与戳一戳灰条保持一致）。 */
  selfAsYou?: boolean;
}

function ExternalGrayTipAnchor({ href, text }: { href: string; text: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="weq-graytip-accent weq-graytip-message-link"
      title={href}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void openLink(href, event.currentTarget.ownerDocument);
      }}
    >
      {text}
    </a>
  );
}

export function GrayTipLink({
  text,
  url,
  msgSeq,
  conversation,
  message,
  user,
  selfAsYou = false,
}: GrayTipLinkProps) {
  const jumpToMessage = useContext(ReplyJumpContext);
  const openGroupResource = useContext(GroupResourceNavigationContext);
  const openGroupNotice = useContext(GroupNoticeCardNavigationContext);
  const openProfile = useContext(ProfileNavigationContext);
  const grayTipNav = useContext(GrayTipLinkNavigationContext);
  const fallbackNames = useContext(GrayTipNamesContext);

  if (!text) return null;

  const target = parseGrayTipLink({ url, msgSeq });
  if (!target) {
    return <span className="weq-graytip-accent">{text}</span>;
  }

  if (target.kind === 'person') {
    if (!openProfile && target.fallbackHref) {
      return <ExternalGrayTipAnchor href={target.fallbackHref} text={text} />;
    }
    const identities = target.uid ? [target.uid, target.uin] : [target.uin];
    const self = selfAsYou ? new Set(selfIdentityValues(user)) : null;
    const personName = createGrayTipNameResolver(conversation, message, user, fallbackNames);
    const resolvedName =
      !target.keepLabel && self && identities.some((id) => isSelfIdentity(self, id))
        ? SELF_LABEL
        : personName(identities, target.keepLabel ? [target.uin] : [text, target.uin]);
    return (
      <GrayTipPerson
        identities={identities}
        name={resolvedName}
        label={target.keepLabel ? text : undefined}
        conversation={conversation}
        message={message}
        user={user}
      />
    );
  }

  if (target.kind === 'message') {
    if (
      target.groupCode &&
      conversation?.type === 'group' &&
      conversation.id !== target.groupCode
    ) {
      return <span className="weq-graytip-accent">{text}</span>;
    }
    return (
      <button
        type="button"
        className="weq-graytip-accent weq-graytip-message-link"
        title="跳转到原消息"
        onClick={(event) => {
          event.stopPropagation();
          jumpToMessage({ seq: target.seq });
        }}
      >
        {text}
      </button>
    );
  }

  if (target.kind === 'group-essence') {
    const canOpenLocal =
      Boolean(grayTipNav?.openGroupEssence) &&
      (!conversation || (conversation.type === 'group' && conversation.id === target.groupCode));
    if (canOpenLocal) {
      return (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="查看群精华"
          onClick={(event) => {
            event.stopPropagation();
            const opened = grayTipNav!.openGroupEssence!(
              { groupCode: target.groupCode, seq: target.seq },
              event.currentTarget,
            );
            if (!opened) void openLink(target.fallbackHref, event.currentTarget.ownerDocument);
          }}
        >
          {text}
        </button>
      );
    }
    return <ExternalGrayTipAnchor href={target.fallbackHref} text={text} />;
  }

  if (target.kind === 'group-notice') {
    if (openGroupNotice) {
      return (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="查看群公告"
          onClick={(event) => {
            event.stopPropagation();
            openGroupNotice(
              { groupCode: target.groupCode, noticeId: target.noticeId },
              event.currentTarget,
            );
          }}
        >
          {text}
        </button>
      );
    }
    return <ExternalGrayTipAnchor href={target.fallbackHref} text={text} />;
  }

  if (target.kind === 'group-sign') {
    if (
      grayTipNav?.openGroupSign &&
      conversation?.type === 'group' &&
      /^[1-9]\d{4,19}$/.test(conversation.id)
    ) {
      return (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="打开群打卡"
          onClick={(event) => {
            event.stopPropagation();
            grayTipNav.openGroupSign!(conversation.id, event.currentTarget);
          }}
        >
          {text}
        </button>
      );
    }
    return <span className="weq-graytip-accent">{text}</span>;
  }

  if (target.kind === 'group-notifications') {
    if (grayTipNav?.openGroupNotifications) {
      return (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="查看群通知"
          onClick={(event) => {
            event.stopPropagation();
            grayTipNav.openGroupNotifications!();
          }}
        >
          {text}
        </button>
      );
    }
    return <span className="weq-graytip-accent">{text}</span>;
  }

  if (target.kind === 'mutual-mark') {
    if (grayTipNav?.openMutualMark) {
      const personName = createGrayTipNameResolver(conversation, message, user, fallbackNames);
      const name = personName([target.uin], []);
      return (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="查看互动标识"
          onClick={(event) => {
            event.stopPropagation();
            const opened = grayTipNav.openMutualMark!({
              uin: target.uin,
              name,
              markId: target.markId,
            });
            if (!opened) void openLink(target.fallbackHref, event.currentTarget.ownerDocument);
          }}
        >
          {text}
        </button>
      );
    }
    return <ExternalGrayTipAnchor href={target.fallbackHref} text={text} />;
  }

  if (target.kind === 'friend-lucky-word') {
    if (openGroupResource) {
      const personName = createGrayTipNameResolver(conversation, message, user, fallbackNames);
      const name = personName([target.uin], [target.uin]);
      return (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="查看私聊幸运字符"
          onClick={(event) => {
            event.stopPropagation();
            const opened = openGroupResource({
              kind: 'friend-lucky-word',
              groupCode: target.uin,
              groupName: name || target.uin,
            });
            if (!opened) void openLink(target.fallbackHref, event.currentTarget.ownerDocument);
          }}
        >
          {text}
        </button>
      );
    }
    return <ExternalGrayTipAnchor href={target.fallbackHref} text={text} />;
  }

  if (target.kind === 'group-lucky-word') {
    if (openGroupResource) {
      const groupName =
        conversation?.type === 'group' && conversation.id === target.groupCode
          ? conversation.group.name || target.groupCode
          : target.groupCode;
      return (
        <button
          type="button"
          className="weq-graytip-accent weq-graytip-message-link"
          title="查看群幸运字符"
          onClick={(event) => {
            event.stopPropagation();
            const opened = openGroupResource({
              kind: 'lucky-word',
              groupCode: target.groupCode,
              groupName,
            });
            if (!opened) void openLink(target.fallbackHref, event.currentTarget.ownerDocument);
          }}
        >
          {text}
        </button>
      );
    }
    return <ExternalGrayTipAnchor href={target.fallbackHref} text={text} />;
  }

  return <ExternalGrayTipAnchor href={target.href} text={text} />;
}
