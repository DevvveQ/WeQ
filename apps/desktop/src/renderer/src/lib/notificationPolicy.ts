import { messageChannels } from '../../../shared/notification_channels';
import { create } from 'zustand';
import { preferenceValue } from './clientPreferences';
import { IS_WEB } from './target.shared';
import { useWebNotices } from '../state/webNotices';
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
  PRESET_NOTIFICATION_EVENTS,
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
let appLocked = false;
let foregroundState = { view: '', conversationKey: null as string | null };

export function setNotificationAppLockedState(locked: boolean): void {
  if (appLocked === locked) return;
  appLocked = locked;
  if (IS_WEB) return;
  void import('../trpc/client')
    .then(({ client }) => client.bootstrap?.setAppLocked?.mutate({ locked }))
    .catch(() => undefined);
}

export function setNotificationForegroundState(view: string, conversationKey: string | null): void {
  if (foregroundState.view === view && foregroundState.conversationKey === conversationKey) return;
  foregroundState = { view, conversationKey };
  if (IS_WEB) return;
  void import('../trpc/client')
    .then(({ client }) =>
      client.bootstrap?.setNotificationForeground?.mutate({ view, conversationKey }),
    )
    .catch(() => undefined);
}

export function notificationWindowFocused(): boolean {
  return (
    !appLocked &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible' &&
    document.hasFocus()
  );
}

export function messageDelivery(
  channels: NotificationEvents['directMessage'],
  focused = notificationWindowFocused(),
) {
  return IS_WEB ? channels : messageChannels(channels, focused);
}

export function isViewingNotificationTarget(
  view: string,
  conversationKey?: string | null,
): boolean {
  if (!notificationWindowFocused()) return false;
  return conversationKey
    ? foregroundState.conversationKey === conversationKey
    : foregroundState.view === view;
}

const PRIVATE_CONTENT_EVENTS = new Set<NotificationEvent>([
  'directMessage',
  'groupMessage',
  'assistantReply',
  'specialCare',
  'groupMemberFocus',
  'mentionMe',
  'mentionAll',
  'replyMe',
  'redPacket',
  'keyword',
  'recall',
  'poke',
  'reaction',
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
  const channels = useNotificationPolicy.getState().events[event];
  return (PRESET_NOTIFICATION_EVENTS.includes(event) ? messageDelivery(channels) : channels)[
    channel
  ];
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
  const privacy = preferenceValue('privacyMode') === true || appLocked;
  if (privacy) {
    title = 'WeQ';
    body = '有新的通知';
  }
  const dismissKey = options?.dismissKey;
  if (dismissKey) markNotificationSystemActive(dismissKey);
  const containsPrivateContent =
    !privacy && (options?.containsPrivateContent ?? isPrivateContentNotificationEvent(event));
  void (async () => {
    if (IS_WEB) {
      if (
        !useWebNotices.getState().enabled ||
        typeof Notification === 'undefined' ||
        Notification.permission !== 'granted'
      )
        return;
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

const DISMISS_READ_BATCH_SIZE = 512;
const MAX_DISMISSED_SYSTEM_KEYS = 2048;
const MAX_READ_CACHE_ENTRIES = 8192;
const dismissedSystemKeys = new Set<string>();
const lastDismissedRead = new Map<string, string>();

/** 标记某个带 dismissKey 的系统通知已重新发出，允许后续再次向主进程发送收起请求。 */
export function markNotificationSystemActive(key: string | undefined): void {
  if (key) dismissedSystemKeys.delete(key);
}

export function dismissNotificationSystem(key: string): void {
  if (key) dismissNotificationSystems([key]);
}

/** 历史已读标识共用一次 IPC；本地通知仍逐项收起，失败后允许重新发送。 */
export function dismissNotificationSystems(keys: readonly string[]): void {
  const pending: string[] = [];
  for (const key of new Set(keys)) {
    if (!key) continue;
    for (const entry of [...webPolicyNotifications]) {
      if (entry.key === key) closeWebPolicyEntry(entry);
    }
    dismissBrowserNotificationByKey(key);
    if (IS_WEB || dismissedSystemKeys.has(key)) continue;
    dismissedSystemKeys.add(key);
    while (dismissedSystemKeys.size > MAX_DISMISSED_SYSTEM_KEYS)
      dismissedSystemKeys.delete(dismissedSystemKeys.values().next().value!);
    pending.push(key);
  }
  for (let offset = 0; offset < pending.length; offset += MAX_DISMISSED_SYSTEM_KEYS) {
    const batch = pending.slice(offset, offset + MAX_DISMISSED_SYSTEM_KEYS);
    void import('../trpc/client')
      .then(({ client }) =>
        batch.length === 1
          ? client.bootstrap?.dismissConfiguredNotification?.mutate({ key: batch[0]! })
          : client.bootstrap?.dismissConfiguredNotifications?.mutate({ keys: batch }),
      )
      .catch(() => {
        for (const key of batch) dismissedSystemKeys.delete(key);
      });
  }
}

export function dismissReadNotificationSystem(
  binding: SystemNotificationAccount,
  rows: readonly SystemNotificationReadRow[],
): void {
  if (!rows.length) return;
  dismissReadBrowserNotifications(binding, rows);
  if (IS_WEB) return;
  const accountKey = `${binding.expectedAccountUin}\0${binding.expectedAccountConfigId}`;
  const changed: Array<{
    cacheKey: string;
    signature: string;
    row: {
      chatType: number;
      uid: string;
      readSeq?: string;
      readError?: boolean;
      viewedReplySeqs?: string[];
    };
  }> = [];
  for (const row of rows) {
    const hasReadSeq = !row.readError && Boolean(row.readSeq && /^\d+$/.test(row.readSeq));
    const viewedReplySeqs =
      row.chatType === 2 && row.viewedReplySeqs?.length ? [...row.viewedReplySeqs] : undefined;
    if (!hasReadSeq && !viewedReplySeqs) continue;
    const cacheKey = `${accountKey}\0${row.chatType}:${row.uid}`;
    const signature = `${hasReadSeq ? row.readSeq : ''}\0${viewedReplySeqs ? viewedReplySeqs.join(',') : ''}`;
    if (lastDismissedRead.get(cacheKey) === signature) continue;
    lastDismissedRead.set(cacheKey, signature);
    changed.push({
      cacheKey,
      signature,
      row: {
        chatType: row.chatType,
        uid: row.uid,
        ...(hasReadSeq && row.readSeq ? { readSeq: row.readSeq } : {}),
        ...(row.readError !== undefined ? { readError: row.readError } : {}),
        ...(viewedReplySeqs ? { viewedReplySeqs } : {}),
      },
    });
  }
  while (lastDismissedRead.size > MAX_READ_CACHE_ENTRIES)
    lastDismissedRead.delete(lastDismissedRead.keys().next().value!);
  if (!changed.length) return;
  void import('../trpc/client')
    .then(async ({ client }) => {
      const mutate = client.account?.messageNotifications?.dismissRead?.mutate;
      if (!mutate) return;
      for (let offset = 0; offset < changed.length; offset += DISMISS_READ_BATCH_SIZE) {
        const batch = changed.slice(offset, offset + DISMISS_READ_BATCH_SIZE);
        try {
          await mutate({
            ...binding,
            rows: batch.map((item) => item.row),
          });
        } catch {
          for (const item of batch) {
            if (lastDismissedRead.get(item.cacheKey) === item.signature)
              lastDismissedRead.delete(item.cacheKey);
          }
        }
      }
    })
    .catch(() => undefined);
}

/** 仅用于单测重置模块级去重状态。 */
export function resetNotificationSystemDismissCacheForTest(): void {
  dismissedSystemKeys.clear();
  lastDismissedRead.clear();
  appLocked = false;
  foregroundState = { view: '', conversationKey: null };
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
