import { Notification, type NotificationConstructorOptions } from 'electron';
import { createHash } from 'node:crypto';
import type {
  SystemNotificationAccount,
  SystemNotificationMeta,
  SystemNotificationReadRow,
} from '@weq/service';
import { messageNoticeDismissals } from './message_notice_bus';

const MAX_ACTIVE_NOTIFICATIONS = 20;

export interface NotificationCloseDetails {
  reason?: 'userCanceled' | 'applicationHidden' | 'timedOut';
}

export interface ActiveNotificationHandle {
  on(event: 'click', listener: () => void): unknown;
  on(event: 'close', listener: (details?: NotificationCloseDetails) => void): unknown;
  on(event: 'failed', listener: (_event: unknown, error: string) => void): unknown;
  show(): void;
  close?: () => void;
}

/** Electron 的 id 在 Windows 是 Toast Tag（有长度限制），统一使用定长短哈希。 */
function notificationIdentifier(key: string): string {
  return `weq-${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
}

export interface NotificationFactory {
  isSupported(): boolean;
  create(options: NotificationConstructorOptions): ActiveNotificationHandle;
}

const electronNotificationFactory: NotificationFactory = {
  isSupported: () => Notification.isSupported(),
  create: (options) => new Notification(options),
};

interface ActiveEntry {
  notification: ActiveNotificationHandle;
  meta: SystemNotificationMeta;
}

interface PendingEntry {
  meta: SystemNotificationMeta;
  cancelled: boolean;
}

export interface PendingSystemNotification {
  readonly cancelled: boolean;
  commit(
    options: NotificationConstructorOptions,
    onClick: () => void,
    metaOverride?: Partial<SystemNotificationMeta>,
  ): boolean;
  cancel(): void;
}

function sameAccount(
  entry: SystemNotificationAccount | undefined,
  binding: SystemNotificationAccount,
): boolean {
  return (
    entry !== undefined &&
    entry.expectedAccountUin === binding.expectedAccountUin &&
    entry.expectedAccountConfigId === binding.expectedAccountConfigId
  );
}

function matchesReadMessage(
  meta: SystemNotificationMeta,
  binding: SystemNotificationAccount,
  readPositions: ReadonlyMap<string, bigint>,
  viewedReplies: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const target = meta.messageReadTarget;
  if (!target || !sameAccount(meta.account, binding) || !/^[1-9]\d*$/.test(target.seq))
    return false;
  const readThrough = readPositions.get(`${target.chatType}:${target.uid}`);
  if (readThrough !== undefined && readThrough >= BigInt(target.seq)) return true;
  const viewed = target.chatType === 2 ? viewedReplies.get(target.uid) : undefined;
  return Boolean(
    viewed &&
      target.replySeqs?.length &&
      target.replySeqs.every(
        (seq) => viewed.has(seq) || (readThrough !== undefined && readThrough >= BigInt(seq)),
      ),
  );
}

/**
 * 桌面端所有 Electron 系统通知的统一注册表。
 *
 * 只在语义已完结或需要防明文泄露时收起（同 key 替换、已读推进、单封邮件已读、
 * 互动/任务/状态解除、开启隐私模式或应用锁定）；切换账号本身不清空旧账号的未处理通知。
 */
export class SystemNotificationCenter {
  private readonly active = new Set<ActiveEntry>();
  private readonly pending = new Set<PendingEntry>();

  constructor(private readonly factory: NotificationFactory = electronNotificationFactory) {}

  isSupported(): boolean {
    return this.factory.isSupported();
  }

  /** 修改设置或推进已读不能再弹一次。只允许更新尚未展示的摘要。
   * Electron 的 silent 只控制声音，已展示的旧摘要需撤下，不能重新 show。 */
  prepareMessageDigest(meta?: SystemNotificationMeta): boolean {
    const replaces = meta?.messageDigest?.replaces;
    if (!replaces) return true;
    const account = meta.account;
    if (!account || !meta.key) return false;
    const matches = (current: SystemNotificationMeta) =>
      current.key === meta.key &&
      current.messageDigest?.id === replaces &&
      sameAccount(current.account, account);
    for (const entry of this.pending) {
      if (matches(entry.meta)) return true;
    }
    for (const entry of this.active) {
      if (matches(entry.meta)) {
        this.closeEntry(entry);
        break;
      }
    }
    return false;
  }

  /** 为需要异步准备头像的系统通知占位；若在展示前已被收起，则 commit 不会再弹出。 */
  reserve(meta: SystemNotificationMeta = {}): PendingSystemNotification {
    if (meta.key) this.dismissByKey(meta.key);
    const entry: PendingEntry = { meta: { ...meta }, cancelled: false };
    this.pending.add(entry);
    return {
      get cancelled() {
        return entry.cancelled;
      },
      commit: (options, onClick, metaOverride) => {
        if (entry.cancelled || !this.pending.delete(entry)) return false;
        const merged = metaOverride ? { ...entry.meta, ...metaOverride } : entry.meta;
        return this.show(options, onClick, merged);
      },
      cancel: () => {
        entry.cancelled = true;
        this.pending.delete(entry);
      },
    };
  }

  show(
    options: NotificationConstructorOptions,
    onClick: () => void,
    meta: SystemNotificationMeta = {},
  ): boolean {
    if (!this.factory.isSupported()) return false;
    if (meta.key) this.dismissByKey(meta.key);
    const identified = meta.key
      ? { ...options, id: options.id ?? notificationIdentifier(meta.key) }
      : options;
    const notification = this.factory.create(identified);
    const entry: ActiveEntry = { notification, meta: { ...meta } };
    this.active.add(entry);
    notification.on('close', (details) => {
      // Windows 横幅超时后仍会留在通知中心。保留句柄供已读、屏蔽和锁定时撤下，
      // 与活动横幅共用数量上限。主动关闭前已从集合移除，迟到的关闭事件无需再处理。
      if (details?.reason === 'timedOut') return;
      if (!this.active.delete(entry) || details?.reason === 'applicationHidden') return;
      if (entry.meta.key && entry.meta.account)
        messageNoticeDismissals.emit('dismissed', {
          key: entry.meta.key,
          account: entry.meta.account,
        });
    });
    notification.on('failed', (_event, error) => {
      this.active.delete(entry);
      console.warn('[system-notifications] 系统未展示通知', error);
    });
    notification.on('click', onClick);
    notification.show();
    while (this.active.size > MAX_ACTIVE_NOTIFICATIONS) {
      const oldest = this.active.values().next().value;
      if (!oldest) break;
      this.closeEntry(oldest);
    }
    return true;
  }

  dismissByKey(key: string): number {
    if (!key) return 0;
    let dismissed = 0;
    for (const entry of [...this.pending]) {
      if (entry.meta.key !== key) continue;
      entry.cancelled = true;
      this.pending.delete(entry);
      dismissed++;
    }
    for (const entry of [...this.active]) {
      if (entry.meta.key !== key) continue;
      this.closeEntry(entry);
      dismissed++;
    }
    return dismissed;
  }

  dismissReadMessages(
    binding: SystemNotificationAccount,
    rows: readonly SystemNotificationReadRow[],
  ): number {
    if (!rows.length || (!this.active.size && !this.pending.size)) return 0;
    const readPositions = new Map<string, bigint>();
    const viewedReplies = new Map<string, Set<string>>();
    for (const { chatType, uid, readSeq, readError, viewedReplySeqs } of rows) {
      if (!readError && readSeq && /^\d+$/.test(readSeq))
        readPositions.set(`${chatType}:${uid}`, BigInt(readSeq));
      if (chatType === 2 && viewedReplySeqs?.length)
        viewedReplies.set(uid, new Set(viewedReplySeqs));
    }
    if (!readPositions.size && !viewedReplies.size) return 0;
    let dismissed = 0;
    for (const entry of [...this.pending]) {
      if (!matchesReadMessage(entry.meta, binding, readPositions, viewedReplies)) continue;
      entry.cancelled = true;
      this.pending.delete(entry);
      dismissed++;
    }
    for (const entry of [...this.active]) {
      if (!matchesReadMessage(entry.meta, binding, readPositions, viewedReplies)) continue;
      this.closeEntry(entry);
      dismissed++;
    }
    return dismissed;
  }

  dismissReadMails(binding: SystemNotificationAccount, mailIds: readonly string[]): number {
    if (!mailIds.length || (!this.active.size && !this.pending.size)) return 0;
    const targets = new Set(mailIds);
    let dismissed = 0;
    for (const entry of [...this.pending]) {
      if (!entry.meta.mailId || !targets.has(entry.meta.mailId)) continue;
      if (!sameAccount(entry.meta.account, binding)) continue;
      entry.cancelled = true;
      this.pending.delete(entry);
      dismissed++;
    }
    for (const entry of [...this.active]) {
      if (!entry.meta.mailId || !targets.has(entry.meta.mailId)) continue;
      if (!sameAccount(entry.meta.account, binding)) continue;
      this.closeEntry(entry);
      dismissed++;
    }
    return dismissed;
  }

  /** 开启隐私模式或应用锁定时，立即关闭通知中心里仍保留的明文通知。 */
  dismissPrivateContent(): number {
    let dismissed = 0;
    for (const entry of [...this.active]) {
      if (!entry.meta.containsPrivateContent) continue;
      this.closeEntry(entry);
      dismissed++;
    }
    return dismissed;
  }

  clearForTest(): void {
    for (const entry of [...this.pending]) {
      entry.cancelled = true;
      this.pending.delete(entry);
    }
    for (const entry of [...this.active]) this.closeEntry(entry);
  }

  private closeEntry(entry: ActiveEntry): void {
    this.active.delete(entry);
    try {
      entry.notification.close?.();
    } catch {
      /* Electron 在通知已被系统关闭时可能抛错，忽略 */
    }
  }
}

export const systemNotifications = new SystemNotificationCenter();
