import { useContext } from 'react';
import type { Conversation, Message, User } from '../im-template/template/types';
import { GroupResourceNavigationContext } from '../lib/conversationSettingsNavigation';
import { parseGrayTipLink } from '../lib/grayTipLink';
import { GrayTipLinkNavigationContext } from '../lib/grayTipLinkNavigation';
import { createGrayTipNameResolver, GrayTipNamesContext } from '../lib/grayTipProfile';
import { openLink } from '../lib/linkify';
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
  const grayTipNav = useContext(GrayTipLinkNavigationContext);
  const fallbackNames = useContext(GrayTipNamesContext);

  if (!text) return null;

  const target = parseGrayTipLink({ url, msgSeq });
  if (!target) {
    return <span className="weq-graytip-accent">{text}</span>;
  }

  if (target.kind === 'person') {
    const self = selfAsYou ? new Set(selfIdentityValues(user)) : null;
    const personName = createGrayTipNameResolver(conversation, message, user, fallbackNames);
    const name =
      self && isSelfIdentity(self, target.uin)
        ? SELF_LABEL
        : personName([target.uin], [text, target.uin]);
    return (
      <GrayTipPerson
        identities={[target.uin]}
        name={name}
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
