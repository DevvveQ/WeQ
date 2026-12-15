import { create } from 'zustand';
import { preferenceValue } from './clientPreferences';
import { IS_WEB } from './target.shared';
import { messageNotificationDedupe } from '../../../shared/notification_dedupe';
export const claimMessageBanner = messageNotificationDedupe();
import { registerNotificationClick, forgetNotificationClick } from './notificationSystemClick';
import {
  dismissBrowserNotificationByKey,
  dismissMailBrowserNotifications,
  dismissPrivateBrowserNotifications,
  dismissReadBrowserNotifications,
} from './browserNotifications';
import {
  normalizeNotificationEvents,
  type NotificationEvents,
  type NotificationEvent,
  type NotificationChannel,
} from '@weq/service/notification-settings';
import type { SystemNotificationAccount, SystemNotificationReadRow } from '@weq/service';

interface WebPolicyNotification {
  notice: Notification;
  key?: string;
  containsPrivateContent: boolean;
}

const webPolicyNotifications = new Set<WebPolicyNotification>();

const PRIVATE_CONTENT_EVENTS = new Set<NotificationEvent>([
  'directMessage',
  'groupMessage',
  'assistantReply',
  'specialCare',
  'mentionMe',
  'mentionAll',
  'replyMe',
  'redPacket',
  'keyword',
  'recall',
  'poke',
  'inputStatus',
  'contact',
]);

export function isPrivateContentNotificationEvent(event: NotificationEvent): boolean {
  return PRIVATE_CONTENT_EVENTS.has(event);
}

function closeWebPolicyEntry(entry: WebPolicyNotification): void {
  webPolicyNotifications.delete(entry);
  try {
    entry.notice.close();
  } catch {
    /* 浏览器可能已先关闭该通知 */
  }
}

export const useNotificationPolicy = create<{
  ready: boolean;
  events: NotificationEvents;
  setEvents: (events: NotificationEvents) => void;
}>((set) => ({
  ready: false,
  events: normalizeNotificationEvents(undefined),
  setEvents: (events) => set({ events, ready: true }),
}));

export function notificationEnabled(
  event: NotificationEvent,
  channel: NotificationChannel,
): boolean {
  return useNotificationPolicy.getState().events[event][channel];
}

export function publishNotificationSystem(
  event: NotificationEvent,
  title: string,
  body: string,
  onClick?: () => unknown,
  dedupeKey?: string,
  options?: { dismissKey?: string; containsPrivateContent?: boolean },
): void {
  if (!notificationEnabled(event, 'system')) return;
  const privacy = preferenceValue('privacyMode') === true;
  if (privacy) {
    title = 'WeQ';
    body = '有新的通知';
  }
  const dismissKey = options?.dismissKey;
  const containsPrivateContent =
    !privacy && (options?.containsPrivateContent ?? isPrivateContentNotificationEvent(event));
  void (async () => {
    if (IS_WEB) {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const trackKey = dismissKey ?? dedupeKey;
      if (trackKey) {
        for (const entry of [...webPolicyNotifications]) {
          if (entry.key === trackKey) closeWebPolicyEntry(entry);
        }
      }
      const notice = new Notification(title, { body, tag: trackKey });
      const entry: WebPolicyNotification = { notice, key: trackKey, containsPrivateContent };
      webPolicyNotifications.add(entry);
      notice.onclose = () => webPolicyNotifications.delete(entry);
      if (onClick)
        notice.onclick = async () => {
          window.focus();
          try {
            await onClick();
          } catch (error) {
            console.warn('[notifications] 无法打开来源', error);
          }
          notice.close();
        };
    } else {
      const { client } = await import('../trpc/client');
      const clickId = onClick ? registerNotificationClick(onClick) : undefined;
      try {
        const shown = await client.bootstrap.notifyConfiguredEvent.mutate({
          event,
          title: title.slice(0, 512),
          body: body.slice(0, 2048),
          clickId,
          dedupeKey,
          dismissKey: dismissKey?.slice(0, 512),
          containsPrivateContent,
        });
        if (!shown && clickId) forgetNotificationClick(clickId);
      } catch (error) {
        if (clickId) forgetNotificationClick(clickId);
        throw error;
      }
    }
  })().catch((error: unknown) => console.warn('[notifications] 系统通知未提交', error));
}

export function dismissNotificationSystem(key: string): void {
  if (!key) return;
  for (const entry of [...webPolicyNotifications]) {
    if (entry.key === key) closeWebPolicyEntry(entry);
  }
  dismissBrowserNotificationByKey(key);
  if (IS_WEB) return;
  void import('../trpc/client')
    .then(({ client }) => client.bootstrap?.dismissConfiguredNotification?.mutate({ key }))
    .catch(() => undefined);
}

export function dismissReadNotificationSystem(
  binding: SystemNotificationAccount,
  rows: readonly SystemNotificationReadRow[],
): void {
  if (!rows.length) return;
  dismissReadBrowserNotifications(binding, rows);
  if (IS_WEB) return;
  const payload = rows.filter(
    (row) =>
      (!row.readError && row.readSeq && /^\d+$/.test(row.readSeq)) ||
      (row.chatType === 2 && Boolean(row.viewedReplySeqs?.length)),
  );
  if (!payload.length) return;
  void import('../trpc/client')
    .then(({ client }) =>
      client.account?.messageNotifications?.dismissRead?.mutate({
        ...binding,
        rows: payload.map((row) => ({
          chatType: row.chatType,
          uid: row.uid,
          ...(row.readSeq ? { readSeq: row.readSeq } : {}),
          ...(row.readError !== undefined ? { readError: row.readError } : {}),
          ...(row.viewedReplySeqs?.length ? { viewedReplySeqs: [...row.viewedReplySeqs] } : {}),
        })),
      }),
    )
    .catch(() => undefined);
}

export function dismissMailNotificationSystem(
  binding: SystemNotificationAccount,
  mailIds: readonly string[],
): void {
  if (!mailIds.length) return;
  dismissMailBrowserNotifications(binding, mailIds);
}

export function dismissPrivateNotificationSystem(): void {
  for (const entry of [...webPolicyNotifications]) {
    if (entry.containsPrivateContent) closeWebPolicyEntry(entry);
  }
  dismissPrivateBrowserNotifications();
  if (IS_WEB) return;
  void import('../trpc/client')
    .then(({ client }) => client.bootstrap?.dismissPrivateNotifications?.mutate())
    .catch(() => undefined);
}
