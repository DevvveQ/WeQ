import type { WebNotice } from '../../../main/web/notices';
import { messageNotificationDedupe } from '../../../shared/notification_dedupe';
import type {
  SystemNotificationAccount,
  SystemNotificationMeta,
  SystemNotificationReadRow,
  SystemNotificationReadTarget,
} from '@weq/service';

const claimMessage = messageNotificationDedupe();

export const WEB_NOTICE_OPEN = 'weq:web-notice-open';

export interface BrowserNoticeMeta {
  key?: string;
  messageDigest?: SystemNotificationMeta['messageDigest'];
  messageReadTarget?: SystemNotificationReadTarget;
  mailId?: string;
  containsPrivateContent?: boolean;
  /** 会话摘要的更新沿用自有去重与稳定 tag，不再按消息序号占用一次性去重名额。 */
  skipClaim?: boolean;
}

interface ActiveBrowserNotice {
  item: Notification;
  account: SystemNotificationAccount;
  meta: BrowserNoticeMeta;
}

const activeBrowserNotices = new Set<ActiveBrowserNotice>();

function closeBrowserEntry(entry: ActiveBrowserNotice): void {
  activeBrowserNotices.delete(entry);
  try {
    entry.item.close();
  } catch {
    /* 浏览器可能已先关闭该通知 */
  }
}

export function dismissBrowserNotificationByKey(key: string): number {
  if (!key) return 0;
  let dismissed = 0;
  for (const entry of [...activeBrowserNotices]) {
    if (entry.meta.key !== key) continue;
    closeBrowserEntry(entry);
    dismissed++;
  }
  return dismissed;
}

export function dismissReadBrowserNotifications(
  binding: SystemNotificationAccount,
  rows: readonly SystemNotificationReadRow[],
): number {
  if (!rows.length || !activeBrowserNotices.size) return 0;
  const readPositions = new Map<string, bigint>();
  const viewedReplies = new Map<string, Set<string>>();
  for (const { chatType, uid, readSeq, readError, viewedReplySeqs } of rows) {
    if (!readError && readSeq && /^\d+$/.test(readSeq))
      readPositions.set(`${chatType}:${uid}`, BigInt(readSeq));
    if (chatType === 2 && viewedReplySeqs?.length) viewedReplies.set(uid, new Set(viewedReplySeqs));
  }
  if (!readPositions.size && !viewedReplies.size) return 0;
  let dismissed = 0;
  for (const entry of [...activeBrowserNotices]) {
    const target = entry.meta.messageReadTarget;
    if (
      !target ||
      entry.account.expectedAccountUin !== binding.expectedAccountUin ||
      entry.account.expectedAccountConfigId !== binding.expectedAccountConfigId ||
      !/^[1-9]\d*$/.test(target.seq)
    )
      continue;
    const readThrough = readPositions.get(`${target.chatType}:${target.uid}`);
    const viewed = target.chatType === 2 ? viewedReplies.get(target.uid) : undefined;
    if (
      (readThrough !== undefined && readThrough >= BigInt(target.seq)) ||
      (viewed &&
        target.replySeqs?.length &&
        target.replySeqs.every(
          (seq) => viewed.has(seq) || (readThrough !== undefined && readThrough >= BigInt(seq)),
        ))
    ) {
      closeBrowserEntry(entry);
      dismissed++;
    }
  }
  return dismissed;
}

export function dismissMailBrowserNotifications(
  binding: SystemNotificationAccount,
  mailIds: readonly string[],
): number {
  if (!mailIds.length || !activeBrowserNotices.size) return 0;
  const ids = new Set(mailIds);
  let dismissed = 0;
  for (const entry of [...activeBrowserNotices]) {
    if (
      !entry.meta.mailId ||
      !ids.has(entry.meta.mailId) ||
      entry.account.expectedAccountUin !== binding.expectedAccountUin ||
      entry.account.expectedAccountConfigId !== binding.expectedAccountConfigId
    )
      continue;
    closeBrowserEntry(entry);
    dismissed++;
  }
  return dismissed;
}

export function dismissPrivateBrowserNotifications(): number {
  let dismissed = 0;
  for (const entry of [...activeBrowserNotices]) {
    if (!entry.meta.containsPrivateContent) continue;
    closeBrowserEntry(entry);
    dismissed++;
  }
  return dismissed;
}

/** 浏览器与 Remote 的既有通知通道，共用容量限制、定向收起及会话跳转。 */
export function browserNoticeChannel() {
  const visible = new Set<ActiveBrowserNotice>();
  return {
    show(notice: WebNotice, meta: BrowserNoticeMeta = {}) {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted')
        return false;
      const replaces = meta.messageDigest?.replaces;
      const previous =
        replaces && meta.key
          ? [...visible].find(
              (entry) =>
                activeBrowserNotices.has(entry) &&
                entry.meta.key === meta.key &&
                entry.meta.messageDigest?.id === replaces &&
                entry.account.expectedAccountUin === notice.uin &&
                entry.account.expectedAccountConfigId === notice.configId,
            )
          : undefined;
      if (replaces && !previous) return false;
      const target = notice.target;
      const identity =
        target?.kind === 'group' && (notice.kind === 'message' || notice.kind === 'keyword')
          ? target.seq
          : notice.kind === 'message' && target?.kind === 'c2c'
            ? notice.noticeIdentity
            : undefined;
      try {
        if (
          target &&
          identity &&
          !meta.skipClaim &&
          !claimMessage(notice.configId, target.kind, target.conv, identity)
        )
          return true;
        const resolvedMeta: BrowserNoticeMeta = {
          key: meta.key,
          messageDigest: meta.messageDigest,
          mailId: meta.mailId ?? notice.mail?.id,
          containsPrivateContent: meta.containsPrivateContent ?? false,
          messageReadTarget:
            meta.messageReadTarget ??
            (target && notice.kind !== 'recall' && /^[1-9]\d*$/.test(target.seq)
              ? {
                  chatType: target.kind === 'group' ? 2 : 1,
                  uid: target.conv,
                  seq: target.seq,
                }
              : undefined),
        };
        // 保留原 tag 供浏览器静默替换；先 close 再创建会变成全新的提示。
        if (resolvedMeta.key && !previous) dismissBrowserNotificationByKey(resolvedMeta.key);
        const item = new Notification(notice.title, {
          body: notice.body,
          ...(previous ? { silent: true, renotify: false } : {}),
          tag:
            resolvedMeta.key ??
            JSON.stringify([
              'weq',
              notice.configId,
              notice.kind,
              notice.mail?.id ?? notice.target?.conv ?? '',
            ]),
        });
        const entry: ActiveBrowserNotice = {
          item,
          account: {
            expectedAccountUin: notice.uin,
            expectedAccountConfigId: notice.configId,
          },
          meta: resolvedMeta,
        };
        if (previous) {
          visible.delete(previous);
          activeBrowserNotices.delete(previous);
        }
        visible.add(entry);
        activeBrowserNotices.add(entry);
        item.onclose = () => {
          visible.delete(entry);
          activeBrowserNotices.delete(entry);
        };
        item.onclick = () => {
          if (!activeBrowserNotices.has(entry)) return;
          window.focus();
          window.dispatchEvent(new CustomEvent(WEB_NOTICE_OPEN, { detail: notice }));
          closeBrowserEntry(entry);
        };
        while (visible.size > 20) {
          const first = visible.values().next().value!;
          visible.delete(first);
          closeBrowserEntry(first);
        }
        return true;
      } catch {
        if (previous) closeBrowserEntry(previous);
        if (target && identity && !meta.skipClaim)
          claimMessage.release(notice.configId, target.kind, target.conv, identity);
        return false;
      }
    },
    close() {
      for (const entry of [...visible]) {
        visible.delete(entry);
        closeBrowserEntry(entry);
      }
    },
  };
}
