import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ContactNoticeKind } from '../../../shared/contact_notices';
import { client, trpc } from '../trpc/client';
import { createUnreadTargetRefresh } from '../lib/unreadRefresh';
import type { QQWriteBinding } from './useQQWriteSession';
import { useStableCallback } from './useStableCallback';

/** 群通知与好友名册由本地变更驱动，好友通知仍可补读在线申请。 */
export function useContactNoticeUpdates(
  binding: QQWriteBinding | null,
  onProfilesChanged?: (uids?: readonly string[]) => void,
) {
  const onProfiles = useStableCallback(onProfilesChanged);
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const uin = binding?.expectedAccountUin;
  const configId = binding?.expectedAccountConfigId;
  useEffect(() => {
    if (!uin || !configId) return;
    let active = true;
    type Target = { chatType: number; uid: ContactNoticeKind };
    const online = createUnreadTargetRefresh<Target>(
      async () => {
        if (!active) return true;
        await Promise.all(
          (['friend', 'doubtFriend'] as const).map((kind) =>
            utils.account.qqActions.requestInbox.invalidate({
              expectedAccountUin: uin,
              expectedAccountConfigId: configId,
              kind,
            }),
          ),
        );
        return true;
      },
      undefined,
      2,
      5000,
    );
    const local = createUnreadTargetRefresh<Target>(async (targets) => {
      for (const target of targets) {
        if (!active) return true;
        if (target.uid === 'buddy') {
          await Promise.all([
            utils.account.listBuddies.invalidate(),
            utils.account.listProfiles.invalidate(),
            utils.account.listRecentContacts.invalidate(),
            utils.account.getProfile.invalidate(),
            utils.account.getProfilesByUids.invalidate(),
            queryClient.invalidateQueries({ queryKey: ['contact-profile', uin, configId] }),
            queryClient.invalidateQueries({ queryKey: ['contact-online-person', uin, configId] }),
            queryClient.invalidateQueries({
              predicate: ({ queryKey }) => {
                if (queryKey[0] !== 'contact-cloud-name' || queryKey[2] !== 'user') return false;
                const keyBinding = queryKey[1] as Partial<QQWriteBinding> | null | undefined;
                return (
                  keyBinding?.expectedAccountUin === uin &&
                  keyBinding?.expectedAccountConfigId === configId
                );
              },
            }),
          ]);
          onProfiles?.();
          continue;
        }
        await (target.uid === 'friend'
          ? utils.account.listBuddyRequests.invalidate()
          : utils.account.listGroupNotifies.invalidate());
        if (active && target.uid === 'friend') online.request([target]);
      }
      return true;
    });
    const sub = client.account.onContactNoticesChanged.subscribe(
      { expectedAccountUin: uin, expectedAccountConfigId: configId },
      {
        onData({ kind }) {
          if (active)
            local.request([
              { chatType: kind === 'friend' ? 1 : kind === 'group' ? 2 : 3, uid: kind },
            ]);
        },
        onError(error) {
          console.error('[contact-notice] 通知变更订阅失败', error);
        },
      },
    );
    return () => {
      active = false;
      local.dispose();
      online.dispose();
      sub.unsubscribe();
    };
  }, [uin, configId, utils, queryClient, onProfiles]);
}
