import { accountRuntimeState } from './context/account_runtime';
import { getMainWindow } from './main_window';
import { globalClientState } from './ipc/routers/client_state';

export interface NotificationForegroundState {
  view: string;
  conversationKey: string | null;
}

const runtimeNotificationState = accountRuntimeState(() => ({
  appLocked: false,
  foreground: { view: '', conversationKey: null } as NotificationForegroundState,
}));

export function setNotificationAppLocked(locked: boolean): void {
  runtimeNotificationState().appLocked = locked;
}

export function isNotificationAppLocked(): boolean {
  return runtimeNotificationState().appLocked;
}

export function setNotificationForeground(foreground: NotificationForegroundState): void {
  runtimeNotificationState().foreground = {
    view: foreground.view,
    conversationKey: foreground.conversationKey,
  };
}

export function getNotificationForeground(): NotificationForegroundState {
  return runtimeNotificationState().foreground;
}

/** 开启隐私模式或应用锁定时，主进程侧新发出的系统通知统一按脱敏文案展示。 */
export function isNotificationPrivacyHidden(): boolean {
  return isNotificationAppLocked() || globalClientState().snapshot().values.privacyMode === true;
}

function isMainWindowActive(): boolean {
  if (isNotificationAppLocked()) return false;
  const win = getMainWindow();
  return Boolean(win && !win.isDestroyed() && win.isFocused() && !win.isMinimized());
}

export function isViewingConversationInFocusedMainWindow(
  kind: 'c2c' | 'group' | 'dataline',
  conv: string,
): boolean {
  return (
    isMainWindowActive() &&
    runtimeNotificationState().foreground.conversationKey === `${kind}:${conv}`
  );
}

export function isViewingMailInFocusedMainWindow(): boolean {
  return isMainWindowActive() && runtimeNotificationState().foreground.view === 'mail';
}
