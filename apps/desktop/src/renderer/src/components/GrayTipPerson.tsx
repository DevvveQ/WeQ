import type { Conversation, Message, User } from '../im-template/template/types';
import { grayTipProfileTarget } from '../lib/grayTipProfile';
import { ProfileAvatar } from './ProfileAvatar';
import '../styles/gray-tip-profile.css';

export function GrayTipPerson({
  identities,
  name,
  label,
  conversation,
  message,
  user,
}: {
  identities: readonly unknown[];
  name: string;
  /** 按钮展示文案，缺省时直接展示 name（用于「添加对方为好友」等动作文案）。 */
  label?: string;
  conversation?: Conversation;
  message?: Message;
  user?: User;
}) {
  const visible = label ?? name;
  if (!visible) return null;
  return (
    <span className="weq-graytip-person weq-graytip-accent">
      <ProfileAvatar target={grayTipProfileTarget(identities, name, conversation, message, user)}>
        {visible}
      </ProfileAvatar>
    </span>
  );
}
