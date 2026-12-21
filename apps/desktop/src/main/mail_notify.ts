import { currentAccountRuntime } from './context/account_runtime';
import type { MailNotice } from '@weq/service/mail';
import { getAppContext } from './context/app_context';
import { getMainWindow } from './main_window';
import {
  shouldSendSystemNotice,
  isViewingMailInFocusedMainWindow,
} from './notification_window_state';
import { MAIL_NOTICE, mailNotificationKey } from '../shared/notification_copy';
import { systemNotifications } from './system_notifications';

/** 系统层只给通用提醒，避免锁屏、录屏或隐私模式泄露邮件主题。 */
export function handleMailNotification(uin: string, notice: MailNotice): void {
  const context = getAppContext();
  const mail = context.services?.mail;
  if (
    !mail ||
    String(context.account?.context.uin) !== uin ||
    !mail.status().notifications ||
    !shouldSendSystemNotice(context.bootstrap?.userConfig.getSettings().notificationEvents?.mail) ||
    !systemNotifications.isSupported()
  )
    return;
  if (isViewingMailInFocusedMainWindow()) return;
  const configId = context.services?.accountConfig?.getRecord()?.configId ?? '';
  systemNotifications.show(
    { ...MAIL_NOTICE, silent: false },
    currentAccountRuntime().bind(() => {
      const current = getAppContext();
      if (String(current.account?.context.uin) !== uin || current.services?.mail !== mail) return;
      const target = getMainWindow();
      if (target && !target.isDestroyed()) {
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
      }
      mail.events.emit('change', { type: 'open', notice });
    }),
    {
      key: mailNotificationKey(uin, configId, notice.id),
      account: { expectedAccountUin: uin, expectedAccountConfigId: configId },
      mailId: notice.id,
      containsPrivateContent: false,
    },
  );
}
