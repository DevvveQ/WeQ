import type { NotificationEvents } from '@weq/service/notification-settings';
import { messageChannels } from '../shared/notification_channels';
import { getMainWindow } from './main_window';
import { getNotificationForeground, isNotificationAppLocked } from './notification_state';

function isMainWindowActive(): boolean {
  if (isNotificationAppLocked()) return false;
  const win = getMainWindow();
  return Boolean(win && !win.isDestroyed() && win.isFocused() && !win.isMinimized());
}

export function shouldSendSystemNotice(channels: NotificationEvents['mail'] | undefined): boolean {
  return !channels || messageChannels(channels, isMainWindowActive()).system;
}

/** 仅当主窗口处于聚焦且可见状态并正在查看该会话时，抑制对应主进程系统通知。 */
export function isViewingConversationInFocusedMainWindow(
  kind: 'c2c' | 'group' | 'dataline',
  conv: string,
): boolean {
  return isMainWindowActive() && getNotificationForeground().conversationKey === `${kind}:${conv}`;
}

/** 仅当主窗口处于聚焦且可见状态并正在查看邮箱页时，抑制邮箱系统通知。 */
export function isViewingMailInFocusedMainWindow(): boolean {
  return isMainWindowActive() && getNotificationForeground().view === 'mail';
}
