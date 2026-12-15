import { useEffect, useRef } from 'react';
import { generatedMuteKey } from '@weq/service/client-preferences';
import { useToast } from '../components/Toast.shared';
import {
  accountBinding,
  preferenceValue,
  sharedAccountRecords,
  useAccountRecords,
} from '../lib/clientPreferences';
import { notificationSource, openNotificationSource } from '../lib/notificationNavigation.shared';
import {
  dismissNotificationSystem,
  notificationEnabled,
  publishNotificationSystem,
} from '../lib/notificationPolicy';
import { IS_WEB } from '../lib/target.shared';
import { useAppLock } from '../state/lock';
import { client, trpc } from '../trpc/client';
import { messageNotificationDedupe } from '../../../shared/notification_dedupe';
import { notificationInlineText } from '../../../shared/notification_copy';
import type { GeneratedReply } from '../../../shared/generated_reply';

const claimReply = messageNotificationDedupe();
const event = 'assistantReply';

function replyRead(reads: Readonly<Record<string, unknown>>, key: string, ts: number) {
  const position = reads[key];
  return typeof position === 'string' && /^\d+$/.test(position) && BigInt(position) >= BigInt(ts);
}

function replyCopy(reply: GeneratedReply, privacy: boolean) {
  const name = notificationInlineText(reply.title, 38);
  const fallback =
    reply.kind === 'assistant' ? 'WeQ 助手' : reply.kind === 'group' ? '克隆群聊' : '克隆体';
  const title = privacy ? 'WeQ' : `${name || fallback} · 新回复`;
  const preview = reply.preview?.trim() || '';
  const detail = privacy
    ? ''
    : reply.senderName && preview
      ? `${reply.senderName}：${preview}`
      : preview;
  const summary = privacy ? '收到新回复' : notificationInlineText(detail, 180);
  return { title, detail, summary };
}

type PendingReply = {
  bannerId?: number;
  scope: string;
  key: string;
  ts?: number;
  reply: GeneratedReply;
  privacy: boolean;
};

/** 订阅主工作区，不随某个会话组件的挂载、切出或前后台切换而重建。 */
export function useGeneratedReplyNotifications(uin: string, configId: string, readingId?: string) {
  const utils = trpc.useUtils();
  const reading = useRef(readingId);
  reading.current = readingId;
  const scope = uin && configId ? JSON.stringify([uin, configId]) : '';
  const reads = useAccountRecords('reads', scope);
  const pending = useRef(new Map<string, PendingReply>());
  useEffect(() => {
    if (!pending.current.size) return;
    const toast = useToast.getState();
    const active = new Set(toast.toasts.map(({ id }) => id));
    for (const [systemKey, reply] of pending.current) {
      if (reply.scope !== scope) {
        pending.current.delete(systemKey);
        continue;
      }
      if (reply.ts !== undefined && replyRead(reads, reply.key, reply.ts)) {
        if (reply.bannerId !== undefined && active.has(reply.bannerId))
          toast.dismiss(reply.bannerId);
        dismissNotificationSystem(systemKey);
        pending.current.delete(systemKey);
      }
    }
  }, [scope, reads]);
  useEffect(() => {
    if (!uin || !configId) return;
    const binding = { expectedAccountUin: uin, expectedAccountConfigId: configId };
    const subscription = client.account.onGeneratedReply.subscribe(binding, {
      onData: (reply) => {
        const current = accountBinding();
        if (current?.expectedAccountConfigId !== configId || current.expectedAccountUin !== uin)
          return;
        if (reply.kind === 'renamed') {
          if (reply.conversationKind === 'persona') {
            void utils.account.listAgentLabPersonas.invalidate();
            void utils.account.getAgentLabPersonaDetail.invalidate({
              personaId: reply.conversationId,
            });
          }
          void utils.account.listAgentLabGroups.invalidate();
          void utils.account.getAgentLabGroupDetail.invalidate(
            reply.conversationKind === 'group' ? { groupId: reply.conversationId } : undefined,
          );
          void utils.account.generatedConversations.invalidate();
          const patches = new Map<number, ReturnType<typeof replyCopy>>();
          const active = new Set(useToast.getState().toasts.map(({ id }) => id));
          const privacy = useAppLock.getState().locked || preferenceValue('privacyMode');
          for (const [systemKey, item] of pending.current) {
            if (item.scope !== scope) {
              pending.current.delete(systemKey);
              continue;
            }
            if (item.bannerId === undefined || !active.has(item.bannerId)) continue;
            const titleChanged =
              item.reply.kind === reply.conversationKind &&
              item.reply.conversationId === reply.conversationId;
            const senderChanged =
              reply.conversationKind === 'persona' &&
              item.reply.kind === 'group' &&
              item.reply.senderId === reply.conversationId;
            if (!titleChanged && !senderChanged) continue;
            item.reply = {
              ...item.reply,
              ...(titleChanged ? { title: reply.name } : {}),
              ...(senderChanged ? { senderName: reply.name } : {}),
            };
            patches.set(item.bannerId, replyCopy(item.reply, item.privacy || privacy));
          }
          // 更名只修改文案，保留原消息目标、已读位置、发生时间和关闭计时。
          if (patches.size)
            useToast.setState((state) => ({
              toasts: state.toasts.map((toast) => {
                const patch = patches.get(toast.id);
                return patch ? { ...toast, ...patch } : toast;
              }),
            }));
          return;
        }
        if (reply.kind === 'assistant') void utils.account.listAssistantSessions.invalidate();
        else if (reply.kind === 'persona') void utils.account.listAgentLabPersonas.invalidate();
        else void utils.account.listAgentLabGroups.invalidate();

        const id =
          reply.kind === 'assistant'
            ? `assistant:${reply.conversationId}`
            : `virtual:${reply.kind}:${reply.conversationId}`;
        if (sharedAccountRecords('notifications')[generatedMuteKey(id)] === true) return;
        const locked = useAppLock.getState().locked;
        if (
          !locked &&
          reading.current === id &&
          document.visibilityState === 'visible' &&
          document.hasFocus()
        )
          return;
        const banner = notificationEnabled(event, 'banner');
        const system =
          notificationEnabled(event, 'system') && (!IS_WEB || preferenceValue('webNotifications'));
        if (
          (!banner && !system) ||
          !claimReply(configId, reply.kind, reply.conversationId, reply.id)
        )
          return;

        const privacy = locked || preferenceValue('privacyMode');
        const { title, detail, summary: body } = replyCopy(reply, privacy);
        const source = notificationSource(
          {
            kind: 'generated-reply',
            conversationKind: reply.kind,
            conversationId: reply.conversationId,
            messageId: reply.messageId,
          },
          reply.messageId ? '定位这条回复' : '返回对应会话',
          binding,
        );
        const key = JSON.stringify([configId, id, reply.id]);
        const readKey = `${reply.kind === 'group' ? 'clone-group' : reply.kind}:${reply.conversationId}`;
        const ts = reply.ts;
        const trackRead = ts !== undefined && Number.isSafeInteger(ts) && ts > 0;
        const alreadyRead = trackRead && replyRead(sharedAccountRecords('reads'), readKey, ts);
        let bannerId: number | undefined;
        if (banner && !alreadyRead) {
          const toast = useToast.getState();
          bannerId = toast.push({
            key,
            event,
            title,
            summary: body,
            detail,
            source,
            system: false,
          });
        }
        if (system && !alreadyRead)
          publishNotificationSystem(event, title, body, () => openNotificationSource(source), key, {
            dismissKey: key,
            containsPrivateContent: !privacy,
          });
        if (!alreadyRead && (bannerId !== undefined || system)) {
          while (pending.current.size >= 256)
            pending.current.delete(pending.current.keys().next().value!);
          pending.current.set(key, {
            bannerId,
            scope,
            key: readKey,
            ts: trackRead ? ts : undefined,
            reply,
            privacy,
          });
        }
      },
    });
    return () => subscription.unsubscribe();
  }, [uin, configId, scope, utils]);
}
