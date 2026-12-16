import { useEffect, useMemo, useRef } from 'react';
import { NEW_CONV_FRESH_SEC } from '@weq/service/live-message';
import type { PlainElement } from '@weq/service/message-plain-text';
import { client } from '../trpc/client';
import {
  accountBinding,
  isAccountStateReady,
  preferenceValue,
  sharedAccountRecords,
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
  incomingMessageDigestCopy,
  incomingMessageCopy,
  incomingNoticePriority,
  incomingPokeEvent,
  incomingPokeNoticeEligible,
} from '../../../shared/message_notifications';
import {
  mergeMessageDigest,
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
  useNotificationPolicy,
} from '../lib/notificationPolicy';
import {
  conversationNotificationIncluded,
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
}

interface ConversationDigest {
  id: string;
  key: string;
  name: string;
  entries: ConversationDigestEntry[];
  revision: number;
}

type ConversationDigests = Record<NotificationChannel, Map<string, ConversationDigest>>;

let digestSequence = 0;

function messageDigestKey(
  channel: NotificationChannel,
  configId: string,
  kind: 'c2c' | 'group',
  conv: string,
): string {
  return JSON.stringify(['message-digest', channel, configId, kind, conv]);
}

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
  const binding = accountBinding();
  const scopeKey = binding?.expectedAccountUin === options.selfUin ? JSON.stringify(binding) : '';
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
                    ? conversation.group.name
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
  const pending = useRef(new Map<string, { message: IncomingMessage; observedAt: number }>());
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
    (destination: NotificationChannel, conversationKey: string) => void
  >(() => undefined);
  renderDigestRef.current = (destination, conversationKey) => {
    const digest = digests.current[destination].get(conversationKey);
    if (!digest) return;
    const view = pickMessageDigest(digest.entries);
    if (!view || !currentNoticeEvents()[view.topEvent][destination]) return;
    const scope = accountBinding();
    if (!scope || JSON.stringify(scope) !== scopeKey || !latest.current.enabled) return;
    const currentGeneration = generation.current;
    const currentRevision = digest.revision;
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
    void Promise.all([
      resolveSender(view.topEntry),
      latestIsDifferent ? resolveSender(view.latestEntry) : Promise.resolve(''),
    ]).then(([topSenderName, latestSenderName]) => {
      if (
        generation.current !== currentGeneration ||
        digest.revision !== currentRevision ||
        digests.current[destination].get(conversationKey) !== digest ||
        JSON.stringify(accountBinding()) !== scopeKey ||
        !latest.current.enabled ||
        !currentNoticeEvents()[topEvent][destination] ||
        (document.visibilityState === 'visible' &&
          document.hasFocus() &&
          latest.current.foregroundConversation === anchor.conv)
      )
        return;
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
      if (destination === 'banner') {
        useToast.getState().push({
          event: topEvent,
          key: digest.key,
          title,
          summary: body,
          detail,
          messageReadTarget: { binding: scope, ...readTarget },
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
          containsPrivateContent: !hidden,
          skipClaim: true,
        });
      } else {
        markNotificationSystemActive(digest.key);
        void client.account.messageNotifications.notify
          .mutate({
            ...scope,
            messageId: `digest:${digest.id}:${digest.revision}`,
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
    });
  };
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
    if (!scope || JSON.stringify(scope) !== scopeKey) return;
    for (const destination of ['banner', 'system'] as const) {
      const digestMap = digests.current[destination];
      for (const row of rows) {
        if (row.readError || (row.chatType !== 1 && row.chatType !== 2)) continue;
        const readRow =
          row.chatType === 2 ? row : { readSeq: row.readSeq, readError: row.readError };
        const kind = row.chatType === 2 ? 'group' : 'c2c';
        const conversationKey = `${kind}:${row.uid}`;
        const digest = digestMap.get(conversationKey);
        if (digest) {
          const entries = trimMessageDigestForRead(digest.entries, readRow);
          if (entries.length !== digest.entries.length) {
            digest.entries = entries;
            digest.revision += 1;
            if (entries.length) {
              renderDigestRef.current(destination, conversationKey);
            } else {
              digestMap.delete(conversationKey);
              if (destination === 'banner')
                useToast.getState().resolve(digest.key, { system: false });
              else dismissNotificationSystem(digest.key);
            }
          }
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
    if (!scope || JSON.stringify(scope) !== scopeKey || !latest.current.enabled) return;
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
    for (const [key, { message, observedAt }] of pending.current) {
      if (seen.current.has(key)) {
        pending.current.delete(key);
        continue;
      }
      const policy = policyRef.current.get(`${message.kind}:${message.conv}`);
      if (!policy) continue;
      pending.current.delete(key);
      if (message.live) {
        const scopeIncludes = (event: 'specialCare' | 'keyword') =>
          conversationNotificationIncluded(scopes, event, policy);
        const enabled = (event: 'specialCare' | 'keyword' | 'groupMessage' | 'directMessage') =>
          activeEvents[event].banner || activeEvents[event].system;
        const carePending =
          enabled('specialCare') &&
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
          policy.muted ||
          !enabled(ordinary) ||
          carePending ||
          keywordPending
        )
          continue;
      }
      seen.current.add(key);
      const reading =
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        latest.current.foregroundConversation === message.conv;
      const elements = message.elements.filter((element): element is PlainElement =>
        Boolean(element && typeof element === 'object'),
      );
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
      if (!policy.muted) reasons.push(message.kind === 'group' ? 'groupMessage' : 'directMessage');
      const important = incomingImportantEvents(elements, options.selfUin, options.selfUid);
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
      const showOn = (destination: NotificationChannel) => {
        const events = currentNoticeEvents();
        // 自定义提醒词由专用通知处理，普通消息不能先占用相同的去重键。
        const keywordOwnsChannel =
          events.keyword[destination] &&
          (destination === 'banner' || !IS_WEB || useWebNotices.getState().enabled);
        const eligible = items.filter(
          ({ keywordNotifies, reasons }) =>
            !(keywordNotifies && keywordOwnsChannel) &&
            reasons.some((event) => events[event][destination]),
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
            const reasons = item.reasons.filter((reason) => events[reason][destination]);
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
          (item) => item.reasons.includes('poke') && events.poke[destination],
        );
        if (!matching.length) return;
        const event = 'poke' as const;
        const uniqueMatching = new Map<string, (typeof matching)[number]>();
        for (const item of matching) {
          const identity = noticeIdentity(item.message);
          const present = uniqueMatching.get(identity);
          if (!present) uniqueMatching.set(identity, item);
          else if (BigInt(item.message.msgSeq) < BigInt(present.message.msgSeq))
            uniqueMatching.set(identity, item);
        }
        const matchedPokes = [...uniqueMatching.values()];
        const firstMatched = matching[0]!;
        if (matchedPokes.length && firstMatched.message.kind === 'c2c') {
          const digestMap = pokeDigests.current[destination];
          let digest = digestMap.get(conversationKey);
          if (!digest) {
            digest = {
              id: nextDigestId(),
              key: messageDigestKey(
                destination,
                scope.expectedAccountConfigId,
                firstMatched.message.kind,
                firstMatched.message.conv,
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
          const { message: latestPoke, elements } = view.latestEntry;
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
              JSON.stringify(accountBinding()) !== scopeKey ||
              !latest.current.enabled ||
              !currentNoticeEvents().poke[destination] ||
              (document.visibilityState === 'visible' &&
                document.hasFocus() &&
                latest.current.foregroundConversation === latestPoke.conv)
            )
              return;
            const sender = latestPoke.kind === 'group' ? resolvedName.trim() || '群成员' : '';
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
          show();
          return;
        }
        // 合并提醒从第一条匹配消息读起，预览和点击必须指向同一条。
        const { message, elements, pokeActor } = matching[0]!;
        const show = (resolvedName = '') => {
          if (
            generation.current !== currentGeneration ||
            JSON.stringify(accountBinding()) !== scopeKey ||
            !latest.current.enabled ||
            !currentNoticeEvents()[event][destination] ||
            (document.visibilityState === 'visible' &&
              document.hasFocus() &&
              latest.current.foregroundConversation === message.conv)
          )
            return;
          const fallbackSenderUin =
            event === 'poke' && pokeActor && /^[1-9]\d*$/.test(pokeActor.actorId)
              ? pokeActor.actorId
              : message.senderUin;
          const sender =
            message.kind === 'group'
              ? resolvedName.trim() ||
                (event === 'poke' ? pokeActor?.actorName.trim() : '') ||
                (/^[1-9]\d*$/.test(fallbackSenderUin) ? fallbackSenderUin : '群成员')
              : '';
          const { title, body, detail } = latest.current.privacy
            ? {
                ...(event === 'poke' ? PRIVATE_POKE_NOTICE : PRIVATE_MESSAGE_NOTICE),
                detail: undefined,
              }
            : incomingMessageCopy({
                name: name.trim() || (message.kind === 'group' ? `群聊 ${message.conv}` : '私聊'),
                sender,
                elements,
                event,
                count: matchedPokes?.length ?? matching.length,
                selfUid: options.selfUid,
              });
          const seq = /^[1-9]\d*$/.test(message.msgSeq) ? message.msgSeq : '';
          const target = {
            kind: message.kind,
            conv: message.conv,
            seq,
            msgId: message.live ? message.noticeIdentity : message.msgId,
          };
          const notice: WebNotice = {
            uin: scope.expectedAccountUin,
            configId: scope.expectedAccountConfigId,
            kind: 'message',
            title,
            body,
            ...(message.noticeIdentity ? { noticeIdentity: message.noticeIdentity } : {}),
            target,
          };
          const latestPokeMsgId = matching.at(-1)?.message.msgId;
          const pokeDismissKey = latestPokeMsgId
            ? interactionBannerPrefix(scope.expectedAccountUin, scope.expectedAccountConfigId) +
              conversationInteractionId({
                kind: message.kind,
                conv: message.conv,
                msgId: latestPokeMsgId,
                action: 'poke',
              })
            : undefined;
          if (destination === 'banner') {
            useToast.getState().push({
              event,
              ...(pokeDismissKey ? { key: pokeDismissKey } : {}),
              title,
              summary: body,
              detail,
              action: {
                label: '定位消息',
                icon: 'conversation',
                run: () =>
                  window.dispatchEvent(new CustomEvent(WEB_NOTICE_OPEN, { detail: notice })),
              },
            });
          } else if (IS_WEB) {
            channel.current?.show(notice, {
              ...(pokeDismissKey ? { key: pokeDismissKey } : {}),
              messageReadTarget: undefined,
              containsPrivateContent: !latest.current.privacy,
            });
          } else {
            markNotificationSystemActive(pokeDismissKey);
            void client.account.messageNotifications.notify
              .mutate({
                ...scope,
                messageId: message.noticeIdentity ?? message.msgId,
                anchorId: target.msgId,
                kind: message.kind,
                conv: message.conv,
                seq: target.seq,
                ...(pokeDismissKey ? { dismissKey: pokeDismissKey } : {}),
                title,
                body,
                private: latest.current.privacy,
                reasons: [event],
              })
              .catch((error: unknown) => console.warn('[message-notifications] 通知未提交', error));
          }
        };
        const resolve = latest.current.resolveGroupSenderName;
        if (message.kind !== 'group' || latest.current.privacy || !resolve) {
          show();
          return;
        }
        const senderMessage =
          event === 'poke' && pokeActor
            ? {
                ...message,
                senderUid: pokeActor.actorId.startsWith('u_')
                  ? pokeActor.actorId
                  : message.senderUid,
                senderUin: /^\d+$/.test(pokeActor.actorId) ? pokeActor.actorId : message.senderUin,
              }
            : message;
        const key = senderMessage.senderUid || senderMessage.senderUin;
        let senderName = names.get(key);
        if (!senderName) {
          senderName = Promise.resolve()
            .then(() => resolve(senderMessage))
            .catch((error: unknown) => {
              console.warn('[message-notifications] 发送者名称未补全', error);
              return '';
            });
          names.set(key, senderName);
        }
        void senderName.then(show);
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
    openedAt.current = Date.now() / 1000;
    if (!scopeKey || !enabled) return;
    const subscription = client.account.onNewMessages.subscribe(undefined, {
      onData: (batch) => process.current(batch),
    });
    return () => {
      generation.current++;
      subscription.unsubscribe();
    };
  }, [scopeKey, enabled]);
  useEffect(() => {
    if (!scopeKey) return;
    return subscribeMessageNotificationRead((binding, rows) => {
      const scope = accountBinding();
      if (!scope || JSON.stringify(scope) !== scopeKey) return;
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
      if (!uid || document.visibilityState !== 'visible' || !document.hasFocus()) return;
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
  }, [policies]);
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
          if (notice && active && JSON.stringify(accountBinding()) === scopeKey)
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
    if (!scope || JSON.stringify(scope) !== scopeKey) return;
    const stableKey = inputNotificationKey(scope.expectedAccountConfigId, uid);
    const reading =
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      latest.current.foregroundConversation === uid;
    if (reading) {
      if (activeInputNotices.current.delete(uid)) useToast.getState().resolve(stableKey);
      return;
    }
    const activeEvents = currentNoticeEvents().inputStatus;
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
    if (!scope || JSON.stringify(scope) !== scopeKey) return;
    const reading =
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      latest.current.foregroundConversation === event.groupCode;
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
    const groupName = notificationInlineText(group?.name.trim() || `群聊 ${event.groupCode}`, 28);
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
        JSON.stringify(accountBinding()) !== scopeKey ||
        !latest.current.enabled ||
        (document.visibilityState === 'visible' &&
          document.hasFocus() &&
          latest.current.foregroundConversation === event.groupCode)
      )
        return;
      const latestEvents = currentNoticeEvents().reaction;
      if (!latestEvents.banner && !latestEvents.system) return;
      const hidden = latest.current.privacy;
      const actor = notificationInlineText(actorName || '群成员', 24);
      const rawBody = `${actor} 用 ${emojiText} 回应了你的消息`;
      const title = hidden ? PRIVATE_REACTION_NOTICE.title : `表情回应 · ${groupName}`;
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
