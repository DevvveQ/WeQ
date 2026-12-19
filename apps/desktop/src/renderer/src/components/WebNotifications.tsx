import { useEffect } from 'react';
import { client, trpc } from '../trpc/client';
import { useWebNotices } from '../state/webNotices';
import { useViewState } from '../state/view';
import { useAppLock } from '../state/lock';
import { preferenceValue } from '../lib/clientPreferences';
import { browserNoticeChannel } from '../lib/browserNotifications';
import {
  claimMessageBanner,
  dismissMailNotificationSystem,
  isViewingNotificationTarget,
  notificationEnabled,
} from '../lib/notificationPolicy';
import { useToast } from './Toast.shared';
import { notificationSource } from '../lib/notificationNavigation.shared';
import { IS_WEB } from '../lib/target.shared';
import {
  MAIL_NOTICE,
  mailNotificationKey,
  PRIVATE_MESSAGE_NOTICE,
  PRIVATE_RECALL_NOTICE,
} from '../../../shared/notification_copy';
import {
  conversationInteractionId,
  interactionBannerPrefix,
} from '../../../shared/conversation_interaction';

const mailBannerKey = mailNotificationKey;

export function WebNotifications() {
  const enabled = useWebNotices((state) => state.enabled);
  const uin = useViewState((state) => state.openedUin);
  const config = trpc.account.getAccountConfig.useQuery(undefined, { enabled: Boolean(uin) });
  const configId = config.data?.configId;
  useEffect(() => {
    if (!uin || !configId) return;
    const channel = browserNoticeChannel();
    const subscription = client.account.onWebNotice.subscribe(
      { expectedAccountUin: uin, expectedAccountConfigId: configId },
      {
        onData: (notice) => {
          if (notice.uin !== useViewState.getState().openedUin || notice.configId !== configId)
            return;
          if (notice.kind === 'mail-read') {
            const { resolve } = useToast.getState();
            for (const id of notice.mailIds) resolve(mailBannerKey(notice.uin, configId, id));
            dismissMailNotificationSystem(
              { expectedAccountUin: notice.uin, expectedAccountConfigId: configId },
              notice.mailIds,
            );
            return;
          }
          const event = notice.kind;
          if (event === 'message') return;
          if (
            event === 'mail'
              ? isViewingNotificationTarget('mail')
              : notice.target &&
                isViewingNotificationTarget(
                  'messages',
                  `${notice.target.kind}:${notice.target.conv}`,
                )
          )
            return;
          const hide = useAppLock.getState().locked || preferenceValue('privacyMode');
          const { banner, ...baseNotice } = notice;
          const systemCopy =
            event === 'mail'
              ? { ...baseNotice, ...MAIL_NOTICE }
              : !hide
                ? baseNotice
                : {
                    ...baseNotice,
                    ...(event === 'recall' ? PRIVATE_RECALL_NOTICE : PRIVATE_MESSAGE_NOTICE),
                  };
          const bannerCopy = !hide && banner ? banner : systemCopy;
          const recallKey =
            event === 'recall' && notice.target?.msgId
              ? interactionBannerPrefix(uin, configId) +
                conversationInteractionId({
                  kind: notice.target.kind,
                  conv: notice.target.conv,
                  msgId: notice.target.msgId,
                  action: 'recall',
                })
              : undefined;
          const noticeKey = notice.mail
            ? mailBannerKey(notice.uin, configId, notice.mail.id)
            : recallKey;
          const messageReadTarget =
            event === 'keyword' && notice.target
              ? {
                  binding: {
                    expectedAccountUin: notice.uin,
                    expectedAccountConfigId: configId,
                  },
                  chatType: notice.target.kind === 'group' ? (2 as const) : (1 as const),
                  uid: notice.target.conv,
                  seq: notice.target.seq,
                }
              : undefined;
          if (
            notificationEnabled(event, 'banner') &&
            (event !== 'keyword' ||
              !notice.target ||
              claimMessageBanner(
                configId,
                notice.target.kind,
                notice.target.conv,
                notice.target.seq,
              ))
          )
            useToast.getState().push({
              event,
              key: noticeKey,
              title: bannerCopy.title,
              summary: bannerCopy.body,
              detail: !hide && event === 'keyword' ? bannerCopy.body : undefined,
              messageReadTarget,
              source: notice.mail
                ? notificationSource(
                    { kind: 'mail', folderId: notice.mail.folderId, mailId: notice.mail.id },
                    '打开这封邮件',
                    { expectedAccountUin: notice.uin, expectedAccountConfigId: notice.configId },
                  )
                : notice.target
                  ? notificationSource(
                      {
                        kind: 'conversation',
                        conversationKind: notice.target.kind,
                        conv: notice.target.conv,
                        seq: notice.target.seq,
                        msgId: notice.target.msgId,
                      },
                      '定位消息',
                    )
                  : undefined,
            });
          if (IS_WEB && useWebNotices.getState().enabled && notificationEnabled(event, 'system'))
            channel.show(systemCopy, {
              key: noticeKey,
              mailId: notice.mail?.id,
              messageReadTarget: messageReadTarget
                ? {
                    chatType: messageReadTarget.chatType,
                    uid: messageReadTarget.uid,
                    seq: messageReadTarget.seq,
                  }
                : undefined,
              containsPrivateContent: !hide && event !== 'mail',
            });
        },
      },
    );
    return () => {
      subscription.unsubscribe();
    };
  }, [enabled, uin, configId]);
  return null;
}
