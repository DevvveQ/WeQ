import type { PlainElement } from '@weq/service/message-plain-text';
import {
  conversationNotificationIncluded,
  groupMemberNotice,
  isScopedNotificationEvent,
  type normalizeNotificationEvents,
  type NotificationChannel,
  type NotificationEvent,
} from '@weq/service/notification-settings';
import type { WebNotice } from '../../../main/web/notices';
import {
  incomingMessageDigestCopy,
  incomingNoticePriority,
} from '../../../shared/message_notifications';
import {
  mergeMessageDigest,
  pickMessageDigest,
  trimMessageDigestForRead,
  type MessageDigestEntry,
} from '../../../shared/message_notification_digest';
import { PRIVATE_MESSAGE_NOTICE } from '../../../shared/notification_copy';

export interface DigestIncomingMessage {
  kind: 'c2c' | 'group';
  conv: string;
  msgId: string;
  msgSeq: string;
  senderUid: string;
  senderUin: string;
  live?: boolean;
  noticeIdentity?: string;
}

export interface ConversationDigestEntry<
  TMessage extends DigestIncomingMessage = DigestIncomingMessage,
> extends MessageDigestEntry {
  message: TMessage;
  elements: PlainElement[];
  presented?: boolean;
  senderName?: string;
}

/** 账号通知设置回读期间暂存的待投递数据（纯数据结构，避免在 digest 上挂载闭包）。 */
export interface PendingDigestDelivery {
  revision: number;
  trimmed: boolean;
  topSenderName: string;
  latestSenderName: string;
}

export interface ConversationDigest<
  TMessage extends DigestIncomingMessage = DigestIncomingMessage,
> {
  id: string;
  key: string;
  name: string;
  entries: ConversationDigestEntry<TMessage>[];
  revision: number;
  presentedId?: string;
  pendingDelivery?: PendingDigestDelivery;
}

export interface DigestAccountScope {
  expectedAccountUin: string;
  expectedAccountConfigId: string;
}

export interface DigestConversationPolicy {
  key: string;
  muted: boolean;
  groupAssistant: boolean;
  name?: string;
}

export interface DigestReadRow {
  chatType: number;
  uid: string;
  readSeq?: string;
  readError?: boolean;
  viewedReplySeqs?: readonly string[];
}

export interface DigestRuntimeContext {
  scope: DigestAccountScope | null;
  enabled: boolean;
  privacy: boolean;
  selfUid?: string;
  windowFocused: boolean;
  foregroundConversation?: string;
  accountNotificationsReady: boolean;
  events: ReturnType<typeof normalizeNotificationEvents>;
  getPolicy: (conversationKey: string) => DigestConversationPolicy | undefined;
}

export interface DigestDeliveryPayload {
  destination: NotificationChannel;
  conversationKey: string;
  digestKey: string;
  topEvent: NotificationEvent;
  id: string;
  replaces?: string;
  title: string;
  body: string;
  detail?: string;
  hidden: boolean;
  scope: DigestAccountScope;
  target: {
    kind: 'c2c' | 'group';
    conv: string;
    seq: string;
    msgId: string;
  };
  notice: WebNotice;
  readTarget: {
    chatType: 1 | 2;
    uid: string;
    seq: string;
  };
  onManualDismiss: () => void;
}

export interface MessageDigestControllerDeps<
  TMessage extends DigestIncomingMessage = DigestIncomingMessage,
> {
  nextId: () => string;
  getContext: () => DigestRuntimeContext;
  resolveGroupSenderName?: (message: TMessage) => string | Promise<string>;
  onResolveSenderError?: (error: unknown) => void;
  deliver: (payload: DigestDeliveryPayload) => void;
  dismiss: (destination: NotificationChannel, digestKey: string) => void;
}

/**
 * 纯逻辑消息摘要投递控制器（无 React 依赖，可离线单测）。
 *
 * 负责维护横幅/系统通知双通道的会话摘要、防竞态代次校验、群成员提醒偏好变更时的
 * 延迟恢复与裁剪，以及已读水位回退。
 */
export class MessageDigestController<
  TMessage extends DigestIncomingMessage = DigestIncomingMessage,
> {
  private readonly digests: Record<NotificationChannel, Map<string, ConversationDigest<TMessage>>> =
    {
      banner: new Map(),
      system: new Map(),
    };

  private generation = 0;

  constructor(private readonly deps: MessageDigestControllerDeps<TMessage>) {}

  /** 递增代次并清空双通道摘要（用于账号/作用域切换或开关关闭）。 */
  reset(): void {
    this.generation += 1;
    this.digests.banner.clear();
    this.digests.system.clear();
  }

  getDigest(
    destination: NotificationChannel,
    conversationKey: string,
  ): ConversationDigest<TMessage> | undefined {
    return this.digests[destination].get(conversationKey);
  }

  dismissByKey(digestKey: string): boolean {
    for (const map of [this.digests.banner, this.digests.system]) {
      for (const [conversationKey, digest] of map) {
        if (digest.key !== digestKey) continue;
        map.delete(conversationKey);
        return true;
      }
    }
    return false;
  }

  /** 合入新消息条目；若条目集合或提醒原因发生变化则递增修订并触发投递。 */
  upsert(
    destination: NotificationChannel,
    conversationKey: string,
    input: {
      key: string;
      name: string;
      additions: readonly ConversationDigestEntry<TMessage>[];
    },
  ): boolean {
    const digestMap = this.digests[destination];
    let digest = digestMap.get(conversationKey);
    if (!digest) {
      digest = {
        id: this.deps.nextId(),
        key: input.key,
        name: input.name,
        entries: [],
        revision: 0,
      };
      digestMap.set(conversationKey, digest);
    }
    digest.name = input.name;
    const entries = mergeMessageDigest(digest.entries, input.additions);
    const hasNewEntry = entries.length !== digest.entries.length;
    const hasNewReason =
      !hasNewEntry &&
      input.additions.some((addition) => {
        const previous = digest.entries.find((entry) => entry.identity === addition.identity);
        return Boolean(
          previous && addition.reasons.some((reason) => !previous.reasons.includes(reason)),
        );
      });
    if (!hasNewEntry && !hasNewReason) return false;
    digest.entries = entries;
    digest.revision += 1;
    digest.pendingDelivery = undefined;
    this.renderDigest(destination, conversationKey, false);
    return true;
  }

  /** 按最新已读水位裁剪双通道摘要，最后一条被读时撤销已展示通知。 */
  applyReadRows(rows: readonly DigestReadRow[]): void {
    const ctx = this.deps.getContext();
    if (!ctx.scope) return;
    for (const destination of ['banner', 'system'] as const) {
      const digestMap = this.digests[destination];
      for (const row of rows) {
        if (row.chatType !== 1 && row.chatType !== 2) continue;
        const readRow =
          row.chatType === 2 ? row : { readSeq: row.readSeq, readError: row.readError };
        const kind = row.chatType === 2 ? 'group' : 'c2c';
        const conversationKey = `${kind}:${row.uid}`;
        const digest = digestMap.get(conversationKey);
        if (!digest) continue;
        const entries = trimMessageDigestForRead(digest.entries, readRow);
        if (entries.length !== digest.entries.length) {
          this.trim(destination, conversationKey, digest, entries);
        }
      }
    }
  }

  /**
   * 账号通知设置回读完成后核对所有活跃群摘要：
   * - 未变化或代表消息未变：直接续投此前因设置未就绪而暂挂的摘要；
   * - 屏蔽/取消关注导致代表消息或条目变化：裁剪并原位替换或撤销。
   */
  reconcileGroupMemberNotices(
    scopes: Readonly<Record<string, unknown>>,
    previousPolicies?: ReadonlyMap<string, DigestConversationPolicy>,
  ): void {
    const ctx = this.deps.getContext();
    for (const destination of ['banner', 'system'] as const) {
      const groups = this.digests[destination];
      for (const [conversationKey, digest] of groups) {
        if (!conversationKey.startsWith('group:')) continue;
        const policy = ctx.getPolicy(conversationKey);
        if (previousPolicies) {
          const before = previousPolicies.get(conversationKey);
          if (before?.muted === policy?.muted && before?.groupAssistant === policy?.groupAssistant)
            continue;
        }
        let includesByEvent: Map<NotificationEvent, boolean> | undefined;
        let changed = false;
        const entries: ConversationDigestEntry<TMessage>[] = [];
        for (const entry of digest.entries) {
          const mode = groupMemberNotice(scopes, entry.message.conv, entry.message.senderUid);
          const reasons = entry.reasons.filter((event) => {
            if (event === 'groupMessage')
              return Boolean(policy && !policy.muted && mode !== 'shield');
            if (event === 'groupMemberFocus' && mode !== 'focus') return false;
            if (!isScopedNotificationEvent(event)) return true;
            if (!policy) return false;
            includesByEvent ??= new Map();
            let included = includesByEvent.get(event);
            if (included === undefined) {
              included = conversationNotificationIncluded(scopes, event, policy);
              includesByEvent.set(event, included);
            }
            return included;
          });
          if (reasons.length === entry.reasons.length) entries.push(entry);
          else {
            changed = true;
            if (reasons.length) entries.push({ ...entry, reasons });
          }
        }
        if (!changed) {
          this.flushPendingDelivery(destination, conversationKey, digest);
          continue;
        }
        // 仅撤掉部分提醒原因时，消息顺序和最新一条未变；独立 @我 等仍能沿用原提醒。
        if (entries.length === digest.entries.length) {
          const before = pickMessageDigest(digest.entries);
          const after = pickMessageDigest(entries);
          if (
            before?.topEvent === after?.topEvent &&
            before?.topEntry.identity === after?.topEntry.identity
          ) {
            digest.entries = entries;
            this.flushPendingDelivery(destination, conversationKey, digest);
            continue;
          }
        }
        this.trim(destination, conversationKey, digest, entries);
      }
    }
  }

  private trim(
    destination: NotificationChannel,
    conversationKey: string,
    digest: ConversationDigest<TMessage>,
    entries: ConversationDigestEntry<TMessage>[],
  ): void {
    digest.entries = entries;
    digest.revision += 1;
    digest.pendingDelivery = undefined;
    if (entries.length) {
      this.renderDigest(destination, conversationKey, true);
      return;
    }
    this.digests[destination].delete(conversationKey);
    if (digest.presentedId) this.deps.dismiss(destination, digest.key);
  }

  private flushPendingDelivery(
    destination: NotificationChannel,
    conversationKey: string,
    digest: ConversationDigest<TMessage>,
  ): void {
    const pending = digest.pendingDelivery;
    if (!pending || pending.revision !== digest.revision) return;
    digest.pendingDelivery = undefined;
    this.commitDelivery(
      destination,
      conversationKey,
      digest,
      this.generation,
      pending.revision,
      pending.trimmed,
      pending.topSenderName,
      pending.latestSenderName,
    );
  }

  private renderDigest(
    destination: NotificationChannel,
    conversationKey: string,
    trimmed: boolean,
  ): void {
    const digest = this.digests[destination].get(conversationKey);
    if (!digest) return;
    const view = pickMessageDigest(digest.entries);
    const ctx = this.deps.getContext();
    if (!ctx.scope || !ctx.enabled) return;
    if (
      !view ||
      !ctx.events[view.topEvent][destination] ||
      (trimmed && ctx.windowFocused && ctx.foregroundConversation === view.topEntry.message.conv)
    ) {
      if (trimmed && digest.presentedId) this.deps.dismiss(destination, digest.key);
      return;
    }
    const currentGeneration = this.generation;
    const currentRevision = digest.revision;
    digest.pendingDelivery = undefined;

    if (trimmed && digest.presentedId) {
      // 先清除原摘要里的失效内容，不等待下一次资料查询。此前未作为预览的成员可用 QQ 号兜底。
      this.commitDelivery(
        destination,
        conversationKey,
        digest,
        currentGeneration,
        currentRevision,
        trimmed,
        view.topEntry.senderName ?? '',
        view.latestEntry.senderName ?? '',
      );
      return;
    }

    const anchor = view.topEntry.message;
    const privacyAtStart = ctx.privacy;
    const latestIsDifferent = view.latestEntry.identity !== view.topEntry.identity;
    const resolveGroupSenderName = this.deps.resolveGroupSenderName;
    const senderNames = new Map<string, Promise<string>>();
    const resolveSender = (entry: ConversationDigestEntry<TMessage>): Promise<string> => {
      if (anchor.kind !== 'group' || privacyAtStart || !resolveGroupSenderName)
        return Promise.resolve('');
      const key = entry.message.senderUid || entry.message.senderUin;
      let pendingName = senderNames.get(key);
      if (!pendingName) {
        pendingName = Promise.resolve()
          .then(() => resolveGroupSenderName(entry.message))
          .catch((error: unknown) => {
            this.deps.onResolveSenderError?.(error);
            return '';
          });
        senderNames.set(key, pendingName);
      }
      return pendingName;
    };

    void Promise.all([
      resolveSender(view.topEntry),
      latestIsDifferent ? resolveSender(view.latestEntry) : Promise.resolve(''),
    ]).then(([topSenderName, latestSenderName]) => {
      this.commitDelivery(
        destination,
        conversationKey,
        digest,
        currentGeneration,
        currentRevision,
        trimmed,
        topSenderName,
        latestSenderName,
      );
    });
  }

  private commitDelivery(
    destination: NotificationChannel,
    conversationKey: string,
    digest: ConversationDigest<TMessage>,
    expectedGeneration: number,
    expectedRevision: number,
    trimmed: boolean,
    topSenderName: string,
    latestSenderName: string,
  ): void {
    const view = pickMessageDigest(digest.entries);
    if (!view) return;
    const topEvent = view.topEvent;
    const anchor = view.topEntry.message;
    const ctx = this.deps.getContext();
    if (
      this.generation !== expectedGeneration ||
      digest.revision !== expectedRevision ||
      this.digests[destination].get(conversationKey) !== digest ||
      !ctx.scope ||
      !ctx.enabled ||
      !ctx.events[topEvent][destination] ||
      (ctx.windowFocused && ctx.foregroundConversation === anchor.conv)
    )
      return;

    if (anchor.kind === 'group' && !ctx.accountNotificationsReady) {
      // 已查到成员名。若只改了其他成员的设置，读回后沿用这次结果。
      digest.pendingDelivery = {
        revision: expectedRevision,
        trimmed,
        topSenderName,
        latestSenderName,
      };
      return;
    }

    const policy = ctx.getPolicy(conversationKey);
    const name =
      digest.name.trim() ||
      policy?.name?.trim() ||
      (anchor.kind === 'group' ? `群聊 ${anchor.conv}` : '私聊');
    const senderName = (entry: ConversationDigestEntry<TMessage>, resolved: string) =>
      entry.message.kind === 'group'
        ? resolved.trim() ||
          (/^[1-9]\d*$/.test(entry.message.senderUin) ? entry.message.senderUin : '群成员')
        : '';
    const latestIsDifferent = view.latestEntry.identity !== view.topEntry.identity;
    const latestEvent =
      incomingNoticePriority.find((event) => view.latestEntry.reasons.includes(event)) ?? topEvent;
    const hidden = ctx.privacy;
    const { title, body, detail } = hidden
      ? { ...PRIVATE_MESSAGE_NOTICE, detail: undefined }
      : incomingMessageDigestCopy({
          name,
          sender: senderName(view.topEntry, topSenderName),
          elements: view.topEntry.elements,
          event: topEvent,
          count: view.count,
          selfUid: ctx.selfUid,
          ...(latestIsDifferent
            ? {
                latest: {
                  sender: senderName(view.latestEntry, latestSenderName),
                  elements: view.latestEntry.elements,
                  event: latestEvent,
                },
              }
            : {}),
        });
    const target = {
      kind: anchor.kind,
      conv: anchor.conv,
      seq: view.topEntry.seq,
      msgId: anchor.live ? (anchor.noticeIdentity ?? anchor.msgId) : anchor.msgId,
    };
    const notice: WebNotice = {
      uin: ctx.scope.expectedAccountUin,
      configId: ctx.scope.expectedAccountConfigId,
      kind: 'message',
      title,
      body,
      ...(anchor.noticeIdentity ? { noticeIdentity: anchor.noticeIdentity } : {}),
      target,
    };
    const readTarget = {
      chatType: anchor.kind === 'group' ? (2 as const) : (1 as const),
      uid: anchor.conv,
      seq: view.latestEntry.seq,
    };
    // 只有剩余消息都已展示过，才属于原位修改。正在补全姓名的新 @我 仍应首次送达。
    const replaces =
      trimmed && digest.entries.every((entry) => entry.presented) ? digest.presentedId : undefined;
    // 群摘要由多个窗口共享同一个版本，不能只按代表消息序号去重。
    const groupDigestId = `digest:g:${view.topEntry.seq}:${view.latestEntry.seq}:${view.count}:${topEvent}`;
    const id =
      anchor.kind === 'group' && groupDigestId.length <= 128
        ? groupDigestId
        : `digest:${digest.id}:${digest.revision}`;
    // 若只剔除了尚未完成资料补全的新消息，屏上仍是正确的上一版，不必撤下或重发。
    if (id === replaces) return;
    digest.presentedId = id;
    for (const entry of digest.entries) {
      entry.presented = true;
      if (entry.identity === view.topEntry.identity) entry.senderName = topSenderName;
      else if (entry.identity === view.latestEntry.identity) entry.senderName = latestSenderName;
    }
    this.deps.deliver({
      destination,
      conversationKey,
      digestKey: digest.key,
      topEvent,
      id,
      replaces,
      title,
      body,
      detail,
      hidden,
      scope: ctx.scope,
      target,
      notice,
      readTarget,
      onManualDismiss: () => {
        if (this.digests[destination].get(conversationKey) === digest)
          this.digests[destination].delete(conversationKey);
      },
    });
  }
}
