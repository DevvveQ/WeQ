import { useEffect, useState } from 'react';
import { subscribeMailEvents } from '../lib/mailSessionHub';
import { trpc } from '../trpc/client';

type OpenMail = (target: { kind: 'mail'; mailId: string; folderId: number }) => void;

export function useMailNavigation(selfUin: string | null, canQuery: boolean, openMail: OpenMail) {
  const preferences = trpc.settings.mail.get.useQuery(undefined, {
    enabled: Boolean(selfUin) && canQuery,
    staleTime: 60_000,
  });
  const [unread, setUnread] = useState<{
    uin: string;
    count: number;
    pending: boolean;
    enabled?: boolean;
  }>();
  useEffect(() => {
    if (!selfUin) return;
    return subscribeMailEvents(selfUin, ({ type, status, notice }) => {
      if (type === 'open' && notice)
        openMail({ kind: 'mail', mailId: notice.id, folderId: notice.folderId });
      if (type !== 'status' || !status) return;
      const count = status.unread;
      const pending = status.unreadPending === true;
      const enabled = status.showUnread;
      setUnread((previous) =>
        previous?.uin === selfUin &&
        previous.count === count &&
        previous.pending === pending &&
        previous.enabled === enabled
          ? previous
          : { uin: selfUin, count, pending, enabled },
      );
    });
  }, [openMail, selfUin]);

  const saved = preferences.isFetchedAfterMount ? preferences.data?.showUnread : undefined;
  if (!unread || unread.uin !== selfUin || !(saved ?? unread.enabled))
    return { count: 0, pending: false };
  return { count: unread.count, pending: unread.pending };
}
