import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { NEW_CONV_FRESH_SEC } from '@weq/service/live-message';
import { displayGroupName } from '@weq/service/display-name';
import type { PlainElement } from '@weq/service/message-plain-text';
import { client } from '../trpc/client';
import {
  accountBinding,
  accountNotificationsReady,
  currentAccountScope,
  isAccountStateReady,
  preferenceValue,
  sharedAccountRecords,
  subscribeAccountRecords,
  usePreferenceValue,
} from '../lib/clientPreferences';
import { useAppLock } from '../state/lock';
import { IS_WEB } from '../lib/target.shared';
import { defaultConversationPreference } from '../im-template/template/preferences';
import type { Conversation, ConversationPreferences } from '../im-template/template/types';
import type { ChatMsgWire } from '../../../main/ipc/serde';
import type { NewMessagesWire } from '../../../main/ipc/routers/account';
import type { WebNotice } from '../../../main/web/notices';
import {
  incomingNoticeEligible,
  incomingImportantEvents,
  isReplyToSelf,
  incomingMessageDigestCopy,
  incomingNoticePriority,
  incomingPokeEvent,
  incomingPokeNoticeEligible,
} from '../../../shared/message_notifications';
import {
  mergeMessageDigest,
  messageDigestKey,
  pickMessageDigest,
  trimMessageDigestForRead,
  type MessageDigestEntry,
} from '../../../shared/message_notification_digest';
import {
  conversationInteractionId,
  interactionBannerPrefix,
} from '../../../shared/conversation_interaction';
import { bundledSystemFaceText } from '@weq/service/system-face-text';
import { resolveUnicodeFaceGlyph } from '../components/unicodeFaceMap';
import type { ReactionEventWire } from '../../../shared/reaction_events';
import {
  inputNotificationKey,
  notificationInlineText,
  PRIVATE_INPUT_STATUS_NOTICE,
  PRIVATE_MESSAGE_NOTICE,
  PRIVATE_POKE_NOTICE,
  PRIVATE_REACTION_NOTICE,
} from '../../../shared/notification_copy';
import { WEB_NOTICE_OPEN, browserNoticeChannel } from '../lib/browserNotifications';
import {
  dismissNotificationSystem,
  markNotificationSystemActive,
  messageDelivery,
  notificationWindowFocused,
  useNotificationPolicy,
} from '../lib/notificationPolicy';
import {
  conversationNotificationIncluded,
  groupMemberNotice,
  normalizeNotificationEvents,
  type NotificationChannel,
  type NotificationEvent,
} from '@weq/service/notification-settings';
import { subscribeMessageNotificationRead, useToast } from '../components/Toast.shared';
import { useWebNotices } from '../state/webNotices';

type IncomingMessage = NewMessagesWire['messages'][number];

interface ConversationDigestEntry extends MessageDigestEntry {
  message: IncomingMessage;
  elements: PlainElement[];
  pokeActor?: { actorId: string; actorName: string };
  presented?: boolean;
  senderName?: string;
}

interface ConversationDigest {
  id: string;
  key: string;
  name: string;
  entries: ConversationDigestEntry[];
  revision: number;
  presentedId?: string;
  resumeDelivery?: () => void;
}

type ConversationDigests = Record<NotificationChannel, Map<string, ConversationDigest>>;

let digestSequence = 0;

function nextDigestId(): string {
  digestSequence += 1;
  return `d${Date.now().toString(36)}-${digestSequence.toString(36)}`;
}

/** 同一行原地更新（尤其是连续戳一戳）仍是新事件；普通重复投递的身份和时刻不变。 */
function noticeIdentity(message: IncomingMessage): string {
  return message.noticeIdentity ?? `${message.msgId}:${message.sendTime}`;
}

function formatReactionEmojiText(emojiCode: string): string {
  const faceId = Number(emojiCode);
  if (Number.isInteger(faceId)) {
    const emojiType = emojiCode.length > 3 ? 2 : 1;
    const unicode = resolveUnicodeFaceGlyph(faceId, emojiType);
    if (unicode) return unicode;
    const text = bundledSystemFaceText(faceId);
    if (text) return `[${text}]`;
  }
  return '[表情]';
}

function currentNoticeEvents() {
  const state = useNotificationPolicy.getState();
  return state.ready
    ? state.events
    : normalizeNotificationEvents(undefined, {
        messageNotifications: preferenceValue('messageNotifications'),
      });
}

export function useMessageNotifications(options: {
  selfUin: string;
  selfUid?: string;
  conversations: Conversation[];
  preferences: ConversationPreferences;
  badgeCount: number;
  foregroundConversation?: string;
  groupAssistantIds?: ReadonlySet<string>;
  resolveGroupSenderName?: (message: ChatMsgWire) => string | Promise<string>;
  onMessageBatch?: (messages: readonly IncomingMessage[]) => void;
}) {
  // 按 key 细粒度订阅：其它偏好写入或账号状态同步不再重算通知策略。
  const messageNotificationsPref = usePreferenceValue('messageNotifications');
  const badge = usePreferenceValue('applicationBadge');
  const privacyPreference = usePreferenceValue('privacyMode');
  const locked = useAppLock((state) => state.locked);
  const policy = useNotificationPolicy();
  const notificationEvents = policy.ready
    ? policy.events
    : normalizeNotificationEvents(undefined, {
        messageNotifications: messageNotificationsPref,
      });
  const enabled = (
    [
      'directMessage',
      'groupMessage',
      'specialCare',
      'groupMemberFocus',
      'mentionMe',
      'mentionAll',
      'replyMe',
      'redPacket',
      'poke',
      'reaction',
      'inputStatus',
    ] as const
  ).some((event) => notificationEvents[event].banner || notificationEvents[event].system);
  const privacy = privacyPreference || locked;
  const scopeKey = useSyncExternalStore(subscribeAccountRecords, () => {
    const binding = accountBinding();
    return binding?.expectedAccountUin === options.selfUin ? currentAccountScope() : '';
  });
  const latest = useRef({ ...options, enabled, privacy });
  latest.current = { ...options, enabled, privacy };
  const policies = useMemo(
    () =>
      new Map(
        options.conversations.flatMap((conversation) => {
          if (!enabled && conversation.type !== 'direct') return [];
          if (conversation.type !== 'direct' && conversation.type !== 'group') return [];
          const preference = {
            ...defaultConversationPreference,
            ...conversation.preference,
            ...options.preferences[conversation.id],
          };
          const groupAssistant =
            conversation.type === 'group' &&
            Boolean(options.groupAssistantIds?.has(conversation.id));
          const key = `${conversation.type === 'group' ? 'group' : 'c2c'}:${conversation.id}`;
          return [
            [
              key,
              {
                key,
                muted: Boolean(preference.muted || groupAssistant),
                groupAssistant,
                name:
                  conversation.type === 'group'
                    ? displayGroupName(conversation.group, conversation.id)
                    : conversation.otherUser.displayName,
                highlights: conversation.highlights,
              },
            ] as const,
          ];
        }),
      ),
    [enabled, options.conversations, options.preferences, options.groupAssistantIds],
  );
  const policyRef = useRef(policies);
  policyRef.current = policies;
  const seen = useRef(new Set<string>());
  const pending = useRef(
    new Map<string, { message: IncomingMessage; observedAt: number; queuedAt: number }>(),
  );
  const digests = useRef<ConversationDigests>({
    banner: new Map(),
    system: new Map(),
  });
  const pokeDigests = useRef<ConversationDigests>({
    banner: new Map(),
    system: new Map(),
  });
  const activeInputNotices = useRef(
    new Map<string, { scopeKey: string; configId: string; lastMessageId?: string }>(),
  );
  const openedAt = useRef(Date.now() / 1000);
  const generation = useRef(0);
  const channel = useRef<ReturnType<typeof browserNoticeChannel> | null>(null);
  if (!channel.current) channel.current = browserNoticeChannel();
  const renderDigestRef = useRef<
    (destination: NotificationChannel, conversationKey: string, trimmed?: boolean) => void
  >(() => undefined);
  renderDigestRef.current = (destination, conversationKey, trimmed = false) => {
    const digest = digests.current[destination].get(conversationKey);
    if (!digest) return;
    const view = pickMessageDigest(digest.entries);
    const scope = accountBinding();
    if (!scope || currentAccountScope() !== scopeKey || !latest.current.enabled) return;
    if (
      !view ||
      !currentNoticeEvents()[view.topEvent][destination] ||
      (trimmed &&
        notificationWindowFocused() &&
        latest.current.foregroundConversation === view.topEntry.message.conv)
    ) {
      if (trimmed && digest.presentedId) {
        if (destination === 'banner') useToast.getState().resolve(digest.key, { system: false });
        else dismissNotificationSystem(digest.key);
      }
      return;
    }
    const currentGeneration = generation.current;
    const currentRevision = digest.revision;
    digest.resumeDelivery = undefined;
    const topEvent = view.topEvent;
    const anchor = view.topEntry.message;
    const privacyAtStart = latest.current.privacy;
    const latestIsDifferent = view.latestEntry.identity !== view.topEntry.identity;
    const resolveGroupSenderName = latest.current.resolveGroupSenderName;
    const senderNames = new Map<string, Promise<string>>();
    const resolveSender = (entry: ConversationDigestEntry): Promise<string> => {
      if (anchor.kind !== 'group' || privacyAtStart || !resolveGroupSenderName)
        return Promise.resolve('');
      const key = entry.message.senderUid || entry.message.senderUin;
      let pendingName = senderNames.get(key);
      if (!pendingName) {
        pendingName = Promise.resolve()
          .then(() => resolveGroupSenderName(entry.message))
          .catch((error: unknown) => {
            console.warn('[message-notifications] 发送者名称未补全', error);
            return '';
          });
        senderNames.set(key, pendingName);
      }
      return pendingName;
    };
    const present = ([topSenderName, latestSenderName]: [string, string]): void => {
      if (
        generation.current !== currentGeneration ||
        digest.revision !== currentRevision ||
        digests.current[destination].get(conversationKey) !== digest ||
        currentAccountScope() !== scopeKey ||
        !latest.current.enabled ||
        !currentNoticeEvents()[topEvent][destination] ||
        (notificationWindowFocused() && latest.current.foregroundConversation === anchor.conv)
      )
        return;
      if (anchor.kind === 'group' && !accountNotificationsReady()) {
        // 已查到成员名。若只改了其他成员的设置，读回后沿用这次结果。
        digest.resumeDelivery = () => {
          digest.resumeDelivery = undefined;
          present([topSenderName, latestSenderName]);
        };
        return;
      }
      const policy = policyRef.current.get(conversationKey);
      const name =
        digest.name.trim() ||
        policy?.name.trim() ||
        (anchor.kind === 'group' ? `群聊 ${anchor.conv}` : '私聊');
      const senderName = (entry: ConversationDigestEntry, resolved: string) =>
        entry.message.kind === 'group'
          ? resolved.trim() ||
            (/^[1-9]\d*$/.test(entry.message.senderUin) ? entry.message.senderUin : '群成员')
          : '';
      const latestEvent =
        incomingNoticePriority.find((event) => view.latestEntry.reasons.includes(event)) ??
        topEvent;
      const hidden = latest.current.privacy;
      const { title, body, detail } = hidden
        ? { ...PRIVATE_MESSAGE_NOTICE, detail: undefined }
        : incomingMessageDigestCopy({
            name,
            sender: senderName(view.topEntry, topSenderName),
            elements: view.topEntry.elements,
            event: topEvent,
            count: view.count,
            selfUid: latest.current.selfUid,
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
        uin: scope.expectedAccountUin,
        configId: scope.expectedAccountConfigId,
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
        trimmed && digest.entries.every((entry) => entry.presented)
          ? digest.presentedId
          : undefined;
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
      if (destination === 'banner') {
        useToast.getState().push({
          event: topEvent,
          key: digest.key,
          title,
          summary: body,
          detail,
          messageReadTarget: { binding: scope, ...readTarget },
          messageDigest: { id, replaces },
          onManualDismiss: () => {
            if (digests.current.banner.get(conversationKey) === digest)
              digests.current.banner.delete(conversationKey);
          },
          action: {
            label: '定位消息',
            icon: 'conversation',
            run: () => window.dispatchEvent(new CustomEvent(WEB_NOTICE_OPEN, { detail: notice })),
          },
        });
      } else if (IS_WEB) {
        channel.current?.show(notice, {
          key: digest.key,
          messageReadTarget: readTarget,
          messageDigest: { id, replaces },
          containsPrivateContent: !hidden,
          skipClaim: true,
        });
      } else {
        markNotificationSystemActive(digest.key);
        void client.account.messageNotifications.notify
          .mutate({
            ...scope,
            messageId: id,
            ...(replaces ? { replaceDigestId: replaces } : {}),
            anchorId: target.msgId,
            kind: anchor.kind,
            conv: anchor.conv,
            seq: view.topEntry.seq,
            readSeq: view.latestEntry.seq,
            dismissKey: digest.key,
            skipGroupClaim: true,
            title,
            body,
            private: hidden,
            reasons: [topEvent],
          })
          .catch((error: unknown) => console.warn('[message-notifications] 通知未提交', error));
      }
    };
    if (trimmed && digest.presentedId) {
      // 先清除原摘要里的失效内容，不等待下一次资料查询。此前未作为预览的成员可用 QQ 号兜底。
      present([view.topEntry.senderName ?? '', view.latestEntry.senderName ?? '']);
      return;
    }
    void Promise.all([
      resolveSender(view.topEntry),
      latestIsDifferent ? resolveSender(view.latestEntry) : Promise.resolve(''),
    ]).then(present);
  };
  // 已读与成员偏好变化共用更新路径，移除最后一条时只撤销已展示的摘要。
  const trimDigest = useCallback(
    (
      channel: NotificationChannel,
      key: string,
      digest: ConversationDigest,
      entries: ConversationDigestEntry[],
    ) => {
      digest.entries = entries;
      digest.revision++;
      if (entries.length) return renderDigestRef.current(channel, key, true);
      digests.current[channel].delete(key);
      if (!digest.presentedId) return;
      if (channel === 'banner') useToast.getState().resolve(digest.key, { system: false });
      else dismissNotificationSystem(digest.key);
    },
    [],
  );
  const applyDigestReadsRef = useRef<
    (
      rows: readonly {
        chatType: number;
        uid: string;
        readSeq?: string;
        readError?: boolean;
        viewedReplySeqs?: readonly string[];
      }[],
    ) => void
  >(() => undefined);
  applyDigestReadsRef.current = (rows) => {
    const scope = accountBinding();
    if (!scope || currentAccountScope() !== scopeKey) return;
    // 读取设置期间用户可能已经打开并读过消息，不能在恢复后再次提醒。
    if (pending.current.size) {
      const through = new Map<string, bigint>();
      const viewed = new Map<string, Set<string>>();
      for (const row of rows) {
        if (row.chatType !== 2) continue;
        if (row.viewedReplySeqs?.length) {
          const seqs = viewed.get(row.uid) ?? new Set<string>();
          for (const seq of row.viewedReplySeqs) seqs.add(seq);
          viewed.set(row.uid, seqs);
        }
        if (row.readError || !row.readSeq || !/^\d+$/.test(row.readSeq)) continue;
        const seq = BigInt(row.readSeq);
        if (seq > (through.get(row.uid) ?? 0n)) through.set(row.uid, seq);
      }
      for (const [key, { message }] of pending.current) {
        if (message.kind !== 'group' || !/^[1-9]\d*$/.test(message.msgSeq)) continue;
        const seq = through.get(message.conv);
        const viewedReply =
          viewed.get(message.conv)?.has(message.msgSeq) &&
          (message.elements.some(
            (element) =>
              element &&
              typeof element === 'object' &&
              isReplyToSelf(element as PlainElement, options.selfUin, options.selfUid),
          ) ||
            policyRef.current
              .get(`group:${message.conv}`)
              ?.highlights?.some(
                (highlight) => highlight.kind === 'replyMe' && highlight.msgSeq === message.msgSeq,
              ));
        if ((seq && BigInt(message.msgSeq) <= seq) || viewedReply) {
          pending.current.delete(key);
          seen.current.add(key);
        }
      }
    }
    for (const destination of ['banner', 'system'] as const) {
      const digestMap = digests.current[destination];
      for (const row of rows) {
        if (row.chatType !== 1 && row.chatType !== 2) continue;
        const readRow =
          row.chatType === 2 ? row : { readSeq: row.readSeq, readError: row.readError };
        const kind = row.chatType === 2 ? 'group' : 'c2c';
        const conversationKey = `${kind}:${row.uid}`;
        const digest = digestMap.get(conversationKey);
        if (digest) {
          const entries = trimMessageDigestForRead(digest.entries, readRow);
          if (entries.length !== digest.entries.length)
            trimDigest(destination, conversationKey, digest, entries);
        }
        // 戳一戳没有独立的已读水位，沿用互动红点的确认结果收起，不能拿正文的
        // readSeq 当作戳一戳已读；否则一条普通消息会误收起更晚的戳一戳。
      }
    }
  };
  const dismissDigestByKeyRef = useRef<(key: string) => void>(() => undefined);
  dismissDigestByKeyRef.current = (key) => {
    for (const entries of [digests.current.banner, digests.current.system]) {
      for (const [conversationKey, digest] of entries) {
        if (digest.key !== key) continue;
        entries.delete(conversationKey);
        return;
      }
    }
    for (const entries of [pokeDigests.current.banner, pokeDigests.current.system]) {
      for (const [conversationKey, digest] of entries) {
        if (digest.key !== key) continue;
        entries.delete(conversationKey);
        return;
      }
    }
  };
  const process = useRef<(batch?: NewMessagesWire) => void>(() => undefined);
  process.current = (batch) => {
    const scope = accountBinding();
    if (!scope || currentAccountScope() !== scopeKey || !latest.current.enabled) return;
    if (
      batch &&
      ((batch.accountUin && batch.accountUin !== scope.expectedAccountUin) ||
        (batch.configId && batch.configId !== scope.expectedAccountConfigId))
    )
      return;
    if (batch) latest.current.onMessageBatch?.(batch.messages);
    for (const message of batch?.messages ?? []) {
      if (
        message.kind === 'c2c' &&
        message.senderUid !== options.selfUid &&
        message.senderUin !== options.selfUin
      ) {
        const entry = activeInputNotices.current.get(message.conv);
        if (entry && entry.scopeKey === scopeKey) {
          activeInputNotices.current.delete(message.conv);
          useToast.getState().resolve(inputNotificationKey(entry.configId, message.conv));
        }
      }
      const key = JSON.stringify([message.kind, message.conv, noticeIdentity(message)]);
      const previous = pending.current.get(key);
      if (message.live && previous && !previous.message.live) continue;
      pending.current.set(key, {
        message,
        observedAt: (batch?.observedAt ?? Date.now()) / 1000,
        queuedAt: previous?.queuedAt ?? Date.now(),
      });
    }
    const scopes = sharedAccountRecords('notifications');
    const activeEvents = currentNoticeEvents();
    const notices = new Map<
      string,
      {
        name: string;
        items: {
          message: IncomingMessage;
          elements: PlainElement[];
          reasons: NotificationEvent[];
          keywordNotifies: boolean;
          pokeActor?: { actorId: string; actorName: string };
        }[];
      }
    >();
    const oldest = Date.now() - NEW_CONV_FRESH_SEC * 1000;
    for (const [key, { message, observedAt, queuedAt }] of pending.current) {
      if (message.kind === 'group' && queuedAt < oldest) {
        pending.current.delete(key);
        seen.current.add(key);
        continue;
      }
      if (seen.current.has(key)) {
        pending.current.delete(key);
        continue;
      }
      const policy = policyRef.current.get(`${message.kind}:${message.conv}`);
      if (!policy) continue;
      // 首次读取或切源时不能把尚未确认的屏蔽当成普通消息，也不能吞掉
      // 免打扰群中的关注提醒。待本次账号快照就绪后按同一消息身份处理。
      if (
        message.kind === 'group' &&
        (!accountNotificationsReady() || !useNotificationPolicy.getState().ready)
      )
        continue;
      pending.current.delete(key);
      const memberNotice =
        message.kind === 'group' && isAccountStateReady()
          ? groupMemberNotice(scopes, message.conv, message.senderUid)
          : undefined;
      const elements = message.elements.filter((element): element is PlainElement =>
        Boolean(element && typeof element === 'object'),
      );
      const liveImportant =
        message.live && message.kind === 'group'
          ? incomingImportantEvents(elements, options.selfUin, options.selfUid)
          : undefined;
      if (message.live) {
        const scopeIncludes = (event: 'specialCare' | 'groupMemberFocus' | 'keyword') =>
          conversationNotificationIncluded(scopes, event, policy);
        const enabled = (event: NotificationEvent) =>
          activeEvents[event].banner || activeEvents[event].system;
        const focusedMember =
          memberNotice === 'focus' &&
          enabled('groupMemberFocus') &&
          scopeIncludes('groupMemberFocus');
        // 实时正文可独立确认 @我、回复等。优先级高于特别关心的事件只覆盖
        // 已命中的渠道，不替其他渠道做决定，也不猜测尚未确认的群提醒词。
        const focused = notificationWindowFocused();
        const confirmed = [...(liveImportant ?? [])]
          .filter(
            (event) => enabled(event) && conversationNotificationIncluded(scopes, event, policy),
          )
          .map((event) => messageDelivery(activeEvents[event], focused));
        const care = messageDelivery(activeEvents.specialCare, focused);
        const carePending =
          ((care.banner && !confirmed.some((channels) => channels.banner)) ||
            (care.system && !confirmed.some((channels) => channels.system))) &&
          scopeIncludes('specialCare') &&
          !policy.highlights?.some(
            (hit) => hit.msgSeq === message.msgSeq && hit.kind === 'specialCare',
          );
        const keywordPending =
          message.kind === 'group' &&
          enabled('keyword') &&
          scopeIncludes('keyword') &&
          (!message.keywordChecked || message.groupKeyword === true);
        const ordinary = message.kind === 'group' ? 'groupMessage' : 'directMessage';
        // 尚不能确认特别关心或群提醒词优先级时，保留落库后的通知机会。
        if (
          !isAccountStateReady() ||
          !useNotificationPolicy.getState().ready ||
          (!focusedMember &&
            !confirmed.length &&
            (policy.muted || !enabled(ordinary) || memberNotice === 'shield')) ||
          carePending ||
          keywordPending
        )
          continue;
      }
      seen.current.add(key);
      const reading =
        notificationWindowFocused() && latest.current.foregroundConversation === message.conv;
      const poke = incomingPokeEvent(elements, options.selfUin, options.selfUid);
      if (poke) {
        if (
          !incomingPokeNoticeEligible(message, {
            openedAt: openedAt.current,
            observedAt,
            freshSeconds: NEW_CONV_FRESH_SEC,
            reading,
          }) ||
          !isAccountStateReady() ||
          !conversationNotificationIncluded(scopes, 'poke', policy)
        )
          continue;
        let notice = notices.get(policy.key);
        if (!notice) {
          notice = { name: policy.name, items: [] };
          notices.set(policy.key, notice);
        }
        notice.items.push({
          message,
          elements,
          reasons: ['poke'],
          keywordNotifies: false,
          pokeActor: poke,
        });
        continue;
      }
      if (
        !incomingNoticeEligible(message, {
          selfUin: options.selfUin,
          selfUid: options.selfUid,
          openedAt: openedAt.current,
          observedAt,
          freshSeconds: NEW_CONV_FRESH_SEC,
          reading,
        })
      )
        continue;
      // QQ 的 NULL 空壳没有可展示正文，纯灰条也不作为普通聊天消息提醒。
      if (
        elements.length === 0 ||
        elements.every((element) => /^grayTip/i.test(element.type ?? ''))
      )
        continue;
      const reasons: NotificationEvent[] = [];
      // 本群屏蔽只关闭普通提醒，保留 @我、回复等独立重点消息规则。
      if (!policy.muted && memberNotice !== 'shield')
        reasons.push(message.kind === 'group' ? 'groupMessage' : 'directMessage');
      const important =
        liveImportant ?? incomingImportantEvents(elements, options.selfUin, options.selfUid);
      if (memberNotice === 'focus') important.add('groupMemberFocus');
      const mapping = {
        atMe: 'mentionMe',
        atAll: 'mentionAll',
        replyMe: 'replyMe',
        redPacket: 'redPacket',
        specialCare: 'specialCare',
      } as const;
      for (const highlight of policy.highlights ?? []) {
        if (highlight.msgSeq !== message.msgSeq) continue;
        if (highlight.kind in mapping)
          important.add(mapping[highlight.kind as keyof typeof mapping]);
      }
      for (const event of important) {
        if (event === 'replyMe' && message.kind !== 'group') continue;
        if (event !== 'specialCare' && !isAccountStateReady()) continue;
        if (conversationNotificationIncluded(scopes, event, policy)) reasons.push(event);
      }
      if (!reasons.length) continue;
      let notice = notices.get(policy.key);
      if (!notice) {
        notice = { name: policy.name, items: [] };
        notices.set(policy.key, notice);
      }
      const keywordNotifies =
        message.groupKeyword === true &&
        conversationNotificationIncluded(scopes, 'keyword', policy);
      notice.items.push({ message, elements, reasons, keywordNotifies });
    }
    while (seen.current.size > 5000) seen.current.delete(seen.current.values().next().value!);
    while (pending.current.size > 500) pending.current.delete(pending.current.keys().next().value!);
    for (const { name, items } of notices.values()) {
      const conversationKey = `${items[0]!.message.kind}:${items[0]!.message.conv}`;
      const currentGeneration = generation.current;
      items.sort((a, b) => {
        const difference = BigInt(a.message.msgSeq) - BigInt(b.message.msgSeq);
        return difference < 0n ? -1 : difference > 0n ? 1 : 0;
      });
      const names = new Map<string, Promise<string>>();
      const events = currentNoticeEvents();
      const focused = notificationWindowFocused();
      const showOn = (destination: NotificationChannel) => {
        const selected = (event: NotificationEvent) =>
          messageDelivery(events[event], focused)[destination];
        // 自定义提醒词由专用通知处理，普通消息不能先占用相同的去重键。
        const keywordOwnsChannel =
          selected('keyword') &&
          (destination === 'banner' || !IS_WEB || useWebNotices.getState().enabled);
        const eligible = items.filter(
          ({ keywordNotifies, reasons }) =>
            !(keywordNotifies && keywordOwnsChannel) && reasons.some(selected),
        );
        if (eligible.some((item) => !item.reasons.includes('poke'))) {
          const messageItems = eligible.filter((item) => !item.reasons.includes('poke'));
          if (!messageItems.length) return;
          const digestMap = digests.current[destination];
          let digest = digestMap.get(conversationKey);
          if (!digest) {
            digest = {
              id: nextDigestId(),
              key: messageDigestKey(
                destination,
                scope.expectedAccountConfigId,
                messageItems[0]!.message.kind,
                messageItems[0]!.message.conv,
              ),
              name,
              entries: [],
              revision: 0,
            };
            digestMap.set(conversationKey, digest);
          }
          digest.name = name;
          const additionsByIdentity = new Map<string, ConversationDigestEntry>();
          for (const item of messageItems) {
            const identity = noticeIdentity(item.message);
            const reasons = item.reasons.filter(selected);
            const previous = additionsByIdentity.get(identity);
            if (previous) {
              previous.reasons = [...new Set([...previous.reasons, ...reasons])];
            } else {
              additionsByIdentity.set(identity, {
                identity,
                seq: item.message.msgSeq,
                reasons,
                message: item.message,
                elements: item.elements,
              });
            }
          }
          const additions = [...additionsByIdentity.values()];
          const entries = mergeMessageDigest(digest.entries, additions);
          if (entries.length !== digest.entries.length) {
            digest.entries = entries;
            digest.revision += 1;
            renderDigestRef.current(destination, conversationKey);
          } else if (
            additions.some((addition) => {
              const previous = digest.entries.find((entry) => entry.identity === addition.identity);
              return (
                previous && addition.reasons.some((reason) => !previous.reasons.includes(reason))
              );
            })
          ) {
            digest.entries = mergeMessageDigest(digest.entries, additions);
            digest.revision += 1;
            renderDigestRef.current(destination, conversationKey);
          }
        }
        // 戳一戳和普通消息共用批次时，两者必须各自处理，不能由优先级较高的一项
        // 返回后把另一种通知整批吞掉。
        const matching = eligible.filter(
          (item) => item.reasons.includes('poke') && selected('poke'),
        );
        if (!matching.length) return;
        const uniqueMatching = new Map<string, (typeof matching)[number]>();
        for (const item of matching) {
          const identity = noticeIdentity(item.message);
          const present = uniqueMatching.get(identity);
          if (!present) uniqueMatching.set(identity, item);
          else if (BigInt(item.message.msgSeq) < BigInt(present.message.msgSeq))
            uniqueMatching.set(identity, item);
        }
        const matchedPokes = [...uniqueMatching.values()];
        if (matchedPokes.length) {
          const digestMap = pokeDigests.current[destination];
          let digest = digestMap.get(conversationKey);
          if (!digest) {
            digest = {
              id: nextDigestId(),
              key: messageDigestKey(
                destination,
                scope.expectedAccountConfigId,
                matchedPokes[0]!.message.kind,
                matchedPokes[0]!.message.conv,
              ),
              name,
              entries: [],
              revision: 0,
            };
            digestMap.set(conversationKey, digest);
          }
          digest.name = name;
          const additions = matchedPokes.map((item) => ({
            identity: noticeIdentity(item.message),
            seq: item.message.msgSeq,
            reasons: ['poke'] as const,
            message: item.message,
            elements: item.elements,
            pokeActor: item.pokeActor,
          }));
          const entries = mergeMessageDigest(digest.entries, additions);
          if (entries.length === digest.entries.length) return;
          const previousKey = digest.key;
          digest.entries = entries;
          digest.revision += 1;
          const currentRevision = digest.revision;
          const view = pickMessageDigest(entries);
          if (!view) return;
          const { message: latestPoke, elements, pokeActor } = view.latestEntry;
          digest.key =
            interactionBannerPrefix(scope.expectedAccountUin, scope.expectedAccountConfigId) +
            conversationInteractionId({
              kind: latestPoke.kind,
              conv: latestPoke.conv,
              msgId: latestPoke.msgId,
              action: 'poke',
            });
          const show = (resolvedName = '') => {
            if (
              generation.current !== currentGeneration ||
              digest.revision !== currentRevision ||
              digestMap.get(conversationKey) !== digest ||
              currentAccountScope() !== scopeKey ||
              !latest.current.enabled ||
              !currentNoticeEvents().poke[destination] ||
              (notificationWindowFocused() &&
                latest.current.foregroundConversation === latestPoke.conv)
            )
              return;
            const fallbackSenderUin =
              pokeActor && /^[1-9]\d*$/.test(pokeActor.actorId)
                ? pokeActor.actorId
                : latestPoke.senderUin;
            const sender =
              latestPoke.kind === 'group'
                ? resolvedName.trim() ||
                  pokeActor?.actorName.trim() ||
                  (/^[1-9]\d*$/.test(fallbackSenderUin) ? fallbackSenderUin : '群成员')
                : '';
            const { title, body, detail } = latest.current.privacy
              ? { ...PRIVATE_POKE_NOTICE, detail: undefined }
              : incomingMessageDigestCopy({
                  name:
                    digest.name.trim() ||
                    (latestPoke.kind === 'group' ? `群聊 ${latestPoke.conv}` : '私聊'),
                  sender,
                  elements,
                  event: 'poke',
                  count: view.count,
                  selfUid: latest.current.selfUid,
                });
            const seq = /^[1-9]\d*$/.test(latestPoke.msgSeq) ? latestPoke.msgSeq : '';
            const target = {
              kind: latestPoke.kind,
              conv: latestPoke.conv,
              seq,
              msgId: latestPoke.live ? latestPoke.noticeIdentity : latestPoke.msgId,
            };
            const notice: WebNotice = {
              uin: scope.expectedAccountUin,
              configId: scope.expectedAccountConfigId,
              kind: 'message',
              title,
              body,
              ...(latestPoke.noticeIdentity ? { noticeIdentity: latestPoke.noticeIdentity } : {}),
              target,
            };
            if (destination === 'banner') {
              if (previousKey !== digest.key)
                useToast.getState().resolve(previousKey, { system: false });
              useToast.getState().push({
                event: 'poke',
                key: digest.key,
                title,
                summary: body,
                detail,
                onManualDismiss: () => {
                  if (digestMap.get(conversationKey) === digest) digestMap.delete(conversationKey);
                },
                action: {
                  label: '定位消息',
                  icon: 'conversation',
                  run: () =>
                    window.dispatchEvent(new CustomEvent(WEB_NOTICE_OPEN, { detail: notice })),
                },
              });
            } else if (IS_WEB) {
              if (previousKey !== digest.key) dismissNotificationSystem(previousKey);
              channel.current?.show(notice, {
                key: digest.key,
                messageReadTarget: undefined,
                containsPrivateContent: !latest.current.privacy,
                skipClaim: true,
              });
            } else {
              if (previousKey !== digest.key) dismissNotificationSystem(previousKey);
              markNotificationSystemActive(digest.key);
              void client.account.messageNotifications.notify
                .mutate({
                  ...scope,
                  messageId: `digest:${digest.id}:${digest.revision}`,
                  anchorId: target.msgId,
                  kind: latestPoke.kind,
                  conv: latestPoke.conv,
                  seq: target.seq,
                  dismissKey: digest.key,
                  skipGroupClaim: true,
                  title,
                  body,
                  private: latest.current.privacy,
                  reasons: ['poke'],
                })
                .catch((error: unknown) =>
                  console.warn('[message-notifications] 通知未提交', error),
                );
            }
          };
          const resolve = latest.current.resolveGroupSenderName;
          if (latestPoke.kind !== 'group' || latest.current.privacy || !resolve) {
            show();
            return;
          }
          const senderMessage = pokeActor
            ? {
                ...latestPoke,
                senderUid: pokeActor.actorId.startsWith('u_')
                  ? pokeActor.actorId
                  : latestPoke.senderUid,
                senderUin: /^\d+$/.test(pokeActor.actorId)
                  ? pokeActor.actorId
                  : latestPoke.senderUin,
              }
            : latestPoke;
          const senderKey = senderMessage.senderUid || senderMessage.senderUin;
          let senderName = names.get(senderKey);
          if (!senderName) {
            senderName = Promise.resolve()
              .then(() => resolve(senderMessage))
              .catch((error: unknown) => {
                console.warn('[message-notifications] 发送者名称未补全', error);
                return '';
              });
            names.set(senderKey, senderName);
          }
          void senderName.then(show);
          return;
        }
      };
      showOn('banner');
      showOn('system');
    }
  };
  useEffect(() => {
    seen.current.clear();
    pending.current.clear();
    digests.current.banner.clear();
    digests.current.system.clear();
    pokeDigests.current.banner.clear();
    pokeDigests.current.system.clear();
    openedAt.current = Date.now() / 1000;
    if (!scopeKey || !enabled) return;
    const subscribed = generation.current;
    const subscription = client.account.onNewMessages.subscribe(undefined, {
      onData: (batch) => {
        if (subscribed === generation.current) process.current(batch);
      },
    });
    return () => {
      generation.current++;
      subscription.unsubscribe();
    };
  }, [scopeKey, enabled]);
  useEffect(() => {
    if (!scopeKey || !enabled) return;
    let previous = accountNotificationsReady() ? sharedAccountRecords('notifications') : null;
    return subscribeAccountRecords(() => {
      if (currentAccountScope() !== scopeKey || !accountNotificationsReady()) {
        previous = null;
        return;
      }
      const scopes = sharedAccountRecords('notifications');
      if (scopes === previous) return;
      previous = scopes;
      for (const channel of ['banner', 'system'] as const) {
        const groups = digests.current[channel];
        for (const [key, digest] of groups) {
          if (!key.startsWith('group:')) continue;
          const policy = policyRef.current.get(key);
          let includesFocus: boolean | undefined;
          let changed = false;
          const entries: ConversationDigestEntry[] = [];
          for (const entry of digest.entries) {
            const mode = groupMemberNotice(scopes, entry.message.conv, entry.message.senderUid);
            const reasons = entry.reasons.filter((event) => {
              if (event === 'groupMessage') return mode !== 'shield';
              if (event !== 'groupMemberFocus') return true;
              if (mode !== 'focus' || !policy) return false;
              includesFocus ??= conversationNotificationIncluded(scopes, event, policy);
              return includesFocus;
            });
            if (reasons.length === entry.reasons.length) entries.push(entry);
            else {
              changed = true;
              if (reasons.length) entries.push({ ...entry, reasons });
            }
          }
          if (!changed) {
            digest.resumeDelivery?.();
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
              digest.resumeDelivery?.();
              continue;
            }
          }
          trimDigest(channel, key, digest, entries);
        }
      }
      // 同一批 React 更新可能合并读取前后的就绪状态，不能只靠重新渲染排空。
      if (pending.current.size) process.current();
    });
  }, [scopeKey, enabled, trimDigest]);
  useEffect(() => {
    if (!scopeKey) return;
    return subscribeMessageNotificationRead((binding, rows) => {
      const scope = accountBinding();
      if (!scope || currentAccountScope() !== scopeKey) return;
      if (
        binding.expectedAccountUin !== scope.expectedAccountUin ||
        binding.expectedAccountConfigId !== scope.expectedAccountConfigId
      )
        return;
      applyDigestReadsRef.current(rows);
    });
  }, [scopeKey]);
  useEffect(() => {
    if (!scopeKey || IS_WEB) return;
    const scope = accountBinding();
    if (!scope) return;
    const subscription = client.account.messageNotifications.onDismissed.subscribe(scope, {
      onData: ({ key }) => dismissDigestByKeyRef.current(key),
    });
    return () => subscription.unsubscribe();
  }, [scopeKey]);
  useEffect(() => {
    const clearViewed = () => {
      const uid = latest.current.foregroundConversation;
      if (!uid || !notificationWindowFocused()) return;
      const entry = activeInputNotices.current.get(uid);
      if (!entry || entry.scopeKey !== scopeKey) return;
      activeInputNotices.current.delete(uid);
      useToast.getState().resolve(inputNotificationKey(entry.configId, uid));
    };
    clearViewed();
    window.addEventListener('focus', clearViewed);
    document.addEventListener('visibilitychange', clearViewed);
    return () => {
      window.removeEventListener('focus', clearViewed);
      document.removeEventListener('visibilitychange', clearViewed);
    };
  }, [scopeKey, options.foregroundConversation]);
  useEffect(() => {
    if (!activeInputNotices.current.size) return;
    for (const [uid, entry] of [...activeInputNotices.current]) {
      if (entry.scopeKey !== scopeKey) {
        activeInputNotices.current.delete(uid);
        continue;
      }
      const conversation = options.conversations.find(
        (item) => item.type === 'direct' && item.id === uid,
      );
      const last = conversation?.lastMessage;
      if (
        last &&
        last.id !== entry.lastMessageId &&
        last.senderId &&
        last.senderId !== options.selfUin &&
        last.senderId !== options.selfUid
      ) {
        activeInputNotices.current.delete(uid);
        useToast.getState().resolve(inputNotificationKey(entry.configId, uid));
      }
    }
  }, [scopeKey, options.conversations, options.selfUin, options.selfUid]);
  useEffect(() => {
    process.current();
  }, [policies, scopeKey, policy.ready]);
  useEffect(() => {
    const scope = accountBinding();
    if (!scopeKey || !scope) return;
    const count = badge ? options.badgeCount : 0;
    if (IS_WEB) {
      const browser = navigator as Navigator & {
        setAppBadge?: (count: number) => Promise<void>;
        clearAppBadge?: () => Promise<void>;
      };
      const work = count ? browser.setAppBadge?.(count) : browser.clearAppBadge?.();
      void work?.catch((error: unknown) =>
        console.warn('[message-notifications] 浏览器角标不可用', error),
      );
    } else
      void client.account.messageNotifications.badge
        .mutate({ ...scope, count })
        .catch((error: unknown) => console.warn('[message-notifications] 角标未更新', error));
  }, [scopeKey, badge, options.badgeCount]);
  useEffect(() => {
    if (!IS_WEB || !scopeKey) return;
    return () => {
      const browser = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
      void browser
        .clearAppBadge?.()
        .catch((error: unknown) => console.warn('[message-notifications] 浏览器角标未清除', error));
    };
  }, [scopeKey]);
  useEffect(() => {
    const scope = accountBinding();
    if (IS_WEB || !scopeKey || !scope) return;
    let active = true;
    const consume = () =>
      void client.account.messageNotifications.consume
        .mutate(scope)
        .then((notice) => {
          if (notice && active && currentAccountScope() === scopeKey)
            window.dispatchEvent(new CustomEvent(WEB_NOTICE_OPEN, { detail: notice }));
        })
        .catch((error: unknown) => console.warn('[message-notifications] 通知定位未接续', error));
    const subscription = client.account.messageNotifications.onClick.subscribe(scope, {
      onData: consume,
    });
    consume();
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [scopeKey]);

  const notifyInput = (uid: string, expiresAt: number) => {
    const scope = accountBinding();
    if (!scope || currentAccountScope() !== scopeKey) return;
    const stableKey = inputNotificationKey(scope.expectedAccountConfigId, uid);
    const reading = notificationWindowFocused() && latest.current.foregroundConversation === uid;
    if (reading) {
      if (activeInputNotices.current.delete(uid)) useToast.getState().resolve(stableKey);
      return;
    }
    const activeEvents = messageDelivery(currentNoticeEvents().inputStatus);
    if (!activeEvents.banner && !activeEvents.system) return;
    if (!isAccountStateReady()) return;
    const peer = policyRef.current.get(`c2c:${uid}`);
    const peerPolicy = peer ?? {
      key: `c2c:${uid}`,
      muted: Boolean(latest.current.preferences[uid]?.muted),
      groupAssistant: false,
    };
    const scopes = sharedAccountRecords('notifications');
    if (!conversationNotificationIncluded(scopes, 'inputStatus', peerPolicy)) return;
    const hidden = latest.current.privacy;
    const title = hidden ? PRIVATE_INPUT_STATUS_NOTICE.title : '输入状态';
    const body = hidden
      ? PRIVATE_INPUT_STATUS_NOTICE.body
      : `${peer?.name.trim() || '对方'}正在输入中`;
    const identity = `input:${uid}:${expiresAt}`;
    const target = { kind: 'c2c' as const, conv: uid, seq: '' };
    const notice: WebNotice = {
      uin: scope.expectedAccountUin,
      configId: scope.expectedAccountConfigId,
      kind: 'message',
      title,
      body,
      noticeIdentity: identity,
      target,
    };
    const currentConversation = latest.current.conversations.find(
      (item) => item.type === 'direct' && item.id === uid,
    );
    activeInputNotices.current.set(uid, {
      scopeKey,
      configId: scope.expectedAccountConfigId,
      lastMessageId: currentConversation?.lastMessage?.id,
    });
    if (activeEvents.banner) {
      useToast.getState().push({
        event: 'inputStatus',
        key: stableKey,
        title,
        summary: body,
        onManualDismiss: () => {
          activeInputNotices.current.delete(uid);
          dismissNotificationSystem(stableKey);
          void client.account.inputStatus.suppress.mutate({ ...scope, uid }).catch(() => undefined);
        },
        action: {
          label: '查看会话',
          icon: 'conversation',
          run: () => window.dispatchEvent(new CustomEvent(WEB_NOTICE_OPEN, { detail: notice })),
        },
      });
    }
    if (!activeEvents.system) return;
    if (IS_WEB) {
      channel.current?.show(notice, {
        key: stableKey,
        containsPrivateContent: !hidden,
      });
      return;
    }
    markNotificationSystemActive(stableKey);
    void client.account.messageNotifications.notify
      .mutate({
        ...scope,
        ...target,
        inputStatus: true,
        reasons: ['inputStatus'],
        messageId: identity,
        dismissKey: stableKey,
        title,
        body,
        private: hidden,
      })
      .catch((error: unknown) => console.warn('[message-notifications] 输入状态通知未提交', error));
  };

  const notifyReaction = (event: ReactionEventWire) => {
    if (!event.added || !event.targetIsSelf) return;
    if (event.operatorUid && event.operatorUid === latest.current.selfUid) return;
    const scope = accountBinding();
    if (!scope || currentAccountScope() !== scopeKey) return;
    const reading =
      notificationWindowFocused() && latest.current.foregroundConversation === event.groupCode;
    if (reading) return;
    const activeEvents = currentNoticeEvents().reaction;
    if (!activeEvents.banner && !activeEvents.system) return;
    if (!isAccountStateReady()) return;
    const group = policyRef.current.get(`group:${event.groupCode}`);
    const groupPolicy = group ?? {
      key: `group:${event.groupCode}`,
      muted: Boolean(latest.current.preferences[event.groupCode]?.muted),
      groupAssistant: Boolean(latest.current.groupAssistantIds?.has(event.groupCode)),
    };
    const scopes = sharedAccountRecords('notifications');
    if (!conversationNotificationIncluded(scopes, 'reaction', groupPolicy)) return;
    const currentGeneration = generation.current;
    const emojiText = formatReactionEmojiText(event.emojiCode);
    const groupName = notificationInlineText(
      group ? displayGroupName(group, `群聊 ${event.groupCode}`) : `群聊 ${event.groupCode}`,
      28,
    );
    const resolveActor = async (): Promise<string> => {
      if (latest.current.privacy || !event.operatorUid) return '';
      const resolver = latest.current.resolveGroupSenderName;
      if (!resolver) return '';
      try {
        return (
          await resolver({
            kind: 'group',
            msgId: `reaction:${event.id}`,
            msgSeq: String(event.targetSeq),
            msgRandom: '0',
            conv: event.groupCode,
            senderUid: event.operatorUid,
            senderUin: '0',
            sendTime: String(event.eventTime),
            elements: [],
          })
        ).trim();
      } catch {
        return '';
      }
    };
    void resolveActor().then((actorName) => {
      if (
        generation.current !== currentGeneration ||
        currentAccountScope() !== scopeKey ||
        !latest.current.enabled ||
        (notificationWindowFocused() && latest.current.foregroundConversation === event.groupCode)
      )
        return;
      const latestEvents = messageDelivery(currentNoticeEvents().reaction);
      if (!latestEvents.banner && !latestEvents.system) return;
      const hidden = latest.current.privacy;
      const actor = notificationInlineText(actorName || '群成员', 24);
      const rawBody = `${actor} 用 ${emojiText} 回应了你的消息`;
      const title = hidden ? PRIVATE_REACTION_NOTICE.title : `表情回应：${groupName}`;
      const body = hidden ? PRIVATE_REACTION_NOTICE.body : notificationInlineText(rawBody, 200);
      const detail = hidden ? undefined : rawBody.slice(0, 2048);
      const identity = `reaction:${event.id}`;
      const target = {
        kind: 'group' as const,
        conv: event.groupCode,
        seq: String(event.targetSeq),
      };
      const notice: WebNotice = {
        uin: scope.expectedAccountUin,
        configId: scope.expectedAccountConfigId,
        kind: 'message',
        title,
        body,
        noticeIdentity: identity,
        target,
      };
      const dismissKey =
        interactionBannerPrefix(scope.expectedAccountUin, scope.expectedAccountConfigId) +
        conversationInteractionId({
          kind: 'group',
          conv: event.groupCode,
          msgId: String(event.id),
          action: 'reaction',
        });
      if (latestEvents.banner) {
        useToast.getState().push({
          event: 'reaction',
          key: dismissKey,
          title,
          summary: body,
          detail,
          action: {
            label: '定位消息',
            icon: 'conversation',
            run: () => window.dispatchEvent(new CustomEvent(WEB_NOTICE_OPEN, { detail: notice })),
          },
        });
      }
      if (!latestEvents.system) return;
      if (IS_WEB) {
        channel.current?.show(notice, {
          key: dismissKey,
          containsPrivateContent: !hidden,
        });
        return;
      }
      markNotificationSystemActive(dismissKey);
      void client.account.messageNotifications.notify
        .mutate({
          ...scope,
          ...target,
          reasons: ['reaction'],
          messageId: identity,
          dismissKey,
          title,
          body,
          private: hidden,
        })
        .catch((error: unknown) =>
          console.warn('[message-notifications] 表情回应通知未提交', error),
        );
    });
  };

  return { notifyInput, notifyReaction };
}
