import { ChatAvatarMenuContext, ProfileChatShortcutContext } from '../lib/chatNavigation';
import { activateProfile } from '../lib/profileClick';
import { useContext, type ReactNode } from 'react';
import {
  ProfileNavigationContext,
  profileTargetUser,
  type ProfileTarget,
} from '../lib/profileNavigation';
import '../styles/profile-avatar.css';
import '../styles/identity-links.css';

export function ProfileAvatar({
  target,
  children,
  enabled = true,
  className,
  contextMenuAnchor,
}: {
  target?: ProfileTarget;
  children: ReactNode;
  enabled?: boolean;
  className?: string;
  /** 菜单动作在入口消失后仍需定位时（如悬停名单）使用的稳定锚点。 */
  contextMenuAnchor?: HTMLElement | null;
}) {
  const open = useContext(ProfileNavigationContext);
  const chatShortcut = useContext(ProfileChatShortcutContext);
  const openAvatarMenu = useContext(ChatAvatarMenuContext);
  const user = target ? profileTargetUser(target) : null;
  if (!enabled || !open || !user)
    return className ? <span className={className}>{children}</span> : children;
  const label = `查看 ${user.displayName} 的名片`;
  return (
    <button
      type="button"
      className={`weq-profile-avatar-button${className ? ` ${className}` : ''}`}
      data-weq-force-click="profile"
      title={label}
      aria-label={label}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={
        openAvatarMenu
          ? (event) => openAvatarMenu(event, user, contextMenuAnchor ?? undefined)
          : undefined
      }
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const anchor =
          event.detail === 0
            ? { x: rect.right, y: rect.bottom, trigger: event.currentTarget }
            : { x: event.clientX, y: event.clientY, trigger: event.currentTarget };
        activateProfile(
          event,
          () => open(user, anchor, target?.group),
          chatShortcut?.({
            kind: 'direct',
            user,
            pokeGroupCode: target?.group?.code,
            pokePeerId: target?.pokePeerId,
            tempSourceGroupCode: target?.group?.code,
            tempSourceGroupName: target?.group?.name,
          }),
        );
      }}
    >
      {children}
    </button>
  );
}
