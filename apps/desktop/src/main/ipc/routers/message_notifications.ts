import { z } from 'zod/v3';
import { observable } from '@trpc/server/observable';
import { getHost } from '@weq/service';
import { procedure, router } from '../trpc';
import { globalClientState } from './client_state';
import {
  consumeMessageNoticeClick,
  messageNoticeClicks,
  messageNoticeDismissals,
  pushMessageNoticeClick,
} from '../../message_notice_bus';
import type { WebNotice } from '../../web/notices';
import {
  normalizeNotificationEvents,
  NOTIFICATION_EVENTS,
  type NotificationEvent,
} from '@weq/service/notification-settings';
import { requireBootstrap } from '../../context/app_context';
import { messageDigestKey } from '../../../shared/message_notification_digest';
import { claimMessageSystemNotification } from '../../message_notification_dedupe';
import { isNotificationPrivacyHidden } from '../../notification_state';
import {
  inputNotificationKey,
  PRIVATE_INPUT_STATUS_NOTICE,
  PRIVATE_MESSAGE_NOTICE,
  PRIVATE_POKE_NOTICE,
  PRIVATE_REACTION_NOTICE,
} from '../../../shared/notification_copy';

const binding = z.object({
  expectedAccountUin: z.string().min(1),
  expectedAccountConfigId: z.string().min(1),
});
const shown = new Set<string>();
export function createMessageNotificationsRouter(
  resolve: (input: z.infer<typeof binding>) => unknown,
) {
  return router({
    badge: procedure
      .input(binding.extend({ count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }))
      .mutation(({ input }) => {
        resolve(input);
        const enabled = globalClientState().snapshot().values.applicationBadge !== false;
        return getHost().setApplicationBadge?.(enabled ? input.count : 0) ?? false;
      }),
    notify: procedure
      .input(
        binding
          .extend({
            messageId: z.string().min(1).max(128),
            replaceDigestId: z.string().startsWith('digest:').max(128).optional(),
            anchorId: z.string().min(1).max(128).optional(),
            kind: z.enum(['c2c', 'group']),
            conv: z.string().min(1),
            seq: z.string(),
            readSeq: z.string().optional(),
            replySeqs: z
              .array(z.string().regex(/^[1-9]\d*$/))
              .max(64)
              .optional(),
            dismissKey: z.string().min(1).max(256).optional(),
            /** 会话摘要每次内容变化由渲染端保序；不再按单条序号占用群聊去重名额。 */
            skipGroupClaim: z.boolean().optional(),
            inputStatus: z.literal(true).optional(),
            title: z.string().max(512),
            body: z.string().max(2048),
            private: z.boolean(),
            reasons: z
              .array(
                z.custom<NotificationEvent>(
                  (value) =>
                    typeof value === 'string' &&
                    NOTIFICATION_EVENTS.includes(value as NotificationEvent),
                ),
              )
              .max(8)
              .optional(),
          })
          .refine((value) => {
            if (
              value.replaceDigestId &&
              (value.replaceDigestId === value.messageId ||
                !value.skipGroupClaim ||
                !value.messageId.startsWith('digest:') ||
                value.dismissKey !==
                  messageDigestKey('system', value.expectedAccountConfigId, value.kind, value.conv))
            )
              return false;
            if (value.inputStatus || value.reasons?.includes('inputStatus')) {
              return (
                value.kind === 'c2c' &&
                !value.seq &&
                !value.anchorId &&
                (!value.reasons || value.reasons.every((reason) => reason === 'inputStatus'))
              );
            }
            if (value.reasons?.includes('reaction')) {
              return value.kind === 'group' && /^[1-9]\d*$/.test(value.seq);
            }
            if (value.reasons?.includes('poke')) {
              return !value.seq || value.seq === '0' || /^[1-9]\d*$/.test(value.seq);
            }
            return /^[1-9]\d*$/.test(value.seq);
          }),
      )
      .mutation(({ input }) => {
        resolve(input);
        const values = globalClientState().snapshot().values;
        const events =
          requireBootstrap().userConfig.getSettings().notificationEvents ??
          normalizeNotificationEvents(undefined, {
            messageNotifications: values.messageNotifications,
          });
        const reasons =
          input.reasons ??
          (input.inputStatus
            ? (['inputStatus'] as NotificationEvent[])
            : [input.kind === 'group' ? 'groupMessage' : 'directMessage']);
        if (
          !reasons.some(
            (event) =>
              events[event].system &&
              (event !== 'groupMemberFocus' || input.kind === 'group') &&
              (event !== 'replyMe' || input.kind === 'group') &&
              (event !== 'reaction' || input.kind === 'group') &&
              (event !== 'inputStatus' || input.kind === 'c2c'),
          )
        )
          return false;
        const key = JSON.stringify([
          input.expectedAccountUin,
          input.expectedAccountConfigId,
          input.kind,
          input.conv,
          input.messageId,
        ]);
        // 剔除普通消息后可能回到先前展示过的单条 @我。宿主按上一版摘要精确匹配，
        // 不能按历史展示记录丢掉这次撤除，也不能在原摘要已关闭后重发。
        if (!input.replaceDigestId && shown.has(key)) return true;
        const claimGroupSeq =
          !input.skipGroupClaim &&
          input.kind === 'group' &&
          !reasons.includes('poke') &&
          !reasons.includes('reaction') &&
          /^[1-9]\d*$/.test(input.seq);
        if (
          claimGroupSeq &&
          !claimMessageSystemNotification(
            input.expectedAccountConfigId,
            input.kind,
            input.conv,
            input.seq,
          )
        )
          return true;
        const hide = input.private || isNotificationPrivacyHidden();
        const isInputStatus = Boolean(input.inputStatus || reasons.includes('inputStatus'));
        const isPoke = reasons.includes('poke');
        const isReaction = reasons.includes('reaction');
        const privateNotice = isInputStatus
          ? PRIVATE_INPUT_STATUS_NOTICE
          : isReaction
            ? PRIVATE_REACTION_NOTICE
            : isPoke
              ? PRIVATE_POKE_NOTICE
              : PRIVATE_MESSAGE_NOTICE;
        const notice: WebNotice = {
          uin: input.expectedAccountUin,
          configId: input.expectedAccountConfigId,
          kind: 'message',
          title: hide ? privateNotice.title : input.title,
          body: hide ? privateNotice.body : input.body,
          target: { kind: input.kind, conv: input.conv, seq: input.seq, msgId: input.anchorId },
        };
        const readSeq =
          input.readSeq && /^[1-9]\d*$/.test(input.readSeq)
            ? input.readSeq
            : /^[1-9]\d*$/.test(input.seq)
              ? input.seq
              : undefined;
        const supported =
          getHost().showMessageNotification?.(
            notice,
            () => pushMessageNoticeClick(notice),
            hide ? undefined : notice.target,
            {
              key:
                input.dismissKey ??
                (isInputStatus
                  ? inputNotificationKey(input.expectedAccountConfigId, input.conv)
                  : undefined),
              account: {
                expectedAccountUin: input.expectedAccountUin,
                expectedAccountConfigId: input.expectedAccountConfigId,
              },
              ...(!isInputStatus && !isPoke && !isReaction && readSeq
                ? {
                    messageReadTarget: {
                      chatType: input.kind === 'group' ? (2 as const) : (1 as const),
                      uid: input.conv,
                      seq: readSeq,
                      ...(input.replySeqs?.length ? { replySeqs: input.replySeqs } : {}),
                    },
                  }
                : {}),
              ...(input.skipGroupClaim && input.messageId.startsWith('digest:')
                ? { messageDigest: { id: input.messageId, replaces: input.replaceDigestId } }
                : {}),
              containsPrivateContent: !hide,
              privateNotice,
            },
          ) ?? false;
        if (supported) {
          shown.add(key);
          while (shown.size > 5000) shown.delete(shown.values().next().value!);
        } else if (claimGroupSeq)
          claimMessageSystemNotification.release(
            input.expectedAccountConfigId,
            input.kind,
            input.conv,
            input.seq,
          );
        return supported;
      }),
    dismissRead: procedure
      .input(
        binding.extend({
          rows: z
            .array(
              z.object({
                chatType: z.number().int(),
                uid: z.string().min(1),
                readSeq: z.string().optional(),
                readError: z.boolean().optional(),
                viewedReplySeqs: z.array(z.string()).max(128).optional(),
              }),
            )
            .max(512),
        }),
      )
      .mutation(({ input }) => {
        return (
          getHost().dismissReadSystemNotifications?.(
            {
              expectedAccountUin: input.expectedAccountUin,
              expectedAccountConfigId: input.expectedAccountConfigId,
            },
            input.rows,
          ) ?? 0
        );
      }),
    consume: procedure.input(binding).mutation(({ input }) => {
      resolve(input);
      return consumeMessageNoticeClick(input.expectedAccountUin, input.expectedAccountConfigId);
    }),
    onClick: procedure.input(binding).subscription(({ input }) => {
      resolve(input);
      return observable<WebNotice>((emit) => {
        const listener = (notice: WebNotice) => {
          if (
            notice.uin === input.expectedAccountUin &&
            notice.configId === input.expectedAccountConfigId
          )
            emit.next(notice);
        };
        messageNoticeClicks.on('click', listener);
        return () => {
          messageNoticeClicks.off('click', listener);
        };
      });
    }),
    onDismissed: procedure.input(binding).subscription(({ input }) => {
      resolve(input);
      return observable<{ key: string }>((emit) => {
        const listener = (dismissed: {
          key: string;
          account: { expectedAccountUin: string; expectedAccountConfigId: string };
        }) => {
          if (
            dismissed.account.expectedAccountUin !== input.expectedAccountUin ||
            dismissed.account.expectedAccountConfigId !== input.expectedAccountConfigId
          )
            return;
          emit.next({ key: dismissed.key });
        };
        messageNoticeDismissals.on('dismissed', listener);
        return () => {
          messageNoticeDismissals.off('dismissed', listener);
        };
      });
    }),
  });
}
