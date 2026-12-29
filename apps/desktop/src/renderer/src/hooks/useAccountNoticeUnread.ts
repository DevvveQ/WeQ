import { useEffect, useMemo, useState } from 'react';
import { client } from '../trpc/client';
import {
  mergeNoticeSeen,
  newerGroupNoticeRead,
  sameNoticeSeenState,
  type GroupNoticeRead,
  type NoticeReadSnapshot,
  type NoticeSeenState,
} from '../../../shared/notice_seen';
import { useNoticeUnread } from './useNoticeUnread';
import type { NewNoticeNotification } from './useNewNoticeNotification';

/** 连接电脑端的账号状态；断线不建立新基线，也不把已有已读回退。 */
export function useAccountNoticeUnread(
  accountKey: string,
  kind: 'friend' | 'group',
  ids: string[],
  open: boolean,
  ready: boolean,
  notification?: NewNoticeNotification,
) {
  const [remote, setRemote] = useState<{
    key: string;
    state: NoticeSeenState | null;
    qqGroupRead: GroupNoticeRead | undefined;
  } | null>(null);
  const scope = `${accountKey}:${kind}`;
  const transport = useMemo(() => {
    if (!accountKey) return null;
    const separator = accountKey.indexOf(':');
    const binding = {
      expectedAccountUin: accountKey.slice(0, separator),
      expectedAccountConfigId: accountKey.slice(separator + 1),
      kind,
    };
    let active = true;
    let pending: NoticeSeenState | null = null;
    let writing = false;
    let hasSnapshot = false;
    let subscriptionHealthy = false;
    const receive = (snapshot: NoticeReadSnapshot | null) => {
      if (!active) return;
      hasSnapshot = true;
      setRemote((previous) => {
        const current = previous?.key === scope ? previous : null;
        const state =
          snapshot && !snapshot.baselinePending
            ? mergeNoticeSeen(current?.state, snapshot)
            : (current?.state ?? null);
        const known = current?.qqGroupRead;
        const normal = newerGroupNoticeRead(known?.normal, snapshot?.qqGroupRead?.normal);
        const filtered = newerGroupNoticeRead(known?.filtered, snapshot?.qqGroupRead?.filtered);
        if (
          current &&
          normal === known?.normal &&
          filtered === known?.filtered &&
          sameNoticeSeenState(current.state, state)
        )
          return current;
        return {
          key: scope,
          state,
          qqGroupRead: normal || filtered ? { normal, filtered } : undefined,
        };
      });
    };
    const flush = async () => {
      if (!active || writing || !pending) return;
      writing = true;
      const state = pending;
      pending = null;
      let saved = false;
      try {
        receive(await client.account.noticeRead.merge.mutate({ ...binding, state }));
        saved = true;
      } catch (error) {
        pending = mergeNoticeSeen(pending, state);
        console.error('[notice-read] 保存已读失败，稍后重试', error);
      } finally {
        writing = false;
        if (saved && pending) void flush();
      }
    };
    return {
      binding,
      receive,
      onSubscriptionData: (snapshot: NoticeReadSnapshot | null) => {
        subscriptionHealthy = true;
        receive(snapshot);
      },
      onSubscriptionError: () => {
        subscriptionHealthy = false;
      },
      needsSnapshot: () => !hasSnapshot || !subscriptionHealthy,
      flush,
      start: () => {
        active = true;
      },
      publish: (state: NoticeSeenState) => {
        pending = mergeNoticeSeen(pending, state);
        void flush();
      },
      dispose: () => {
        active = false;
      },
    };
  }, [accountKey, kind, scope]);
  useEffect(() => {
    if (!transport) return;
    transport.start();
    const fetchSnapshot = () => {
      void client.account.noticeRead.snapshot
        .query(transport.binding)
        .then(transport.receive, (error) => {
          console.error('[notice-read] 读取已读失败', error);
        });
    };
    const refresh = (force = false) => {
      // 实时订阅健康且已有基线时不再因焦点或 30s 定时器重复拉取整份已读快照，仅补刷待提交写入。
      if (force || transport.needsSnapshot()) fetchSnapshot();
      void transport.flush();
    };
    const onFocus = () => refresh(false);
    const sub = client.account.noticeRead.changed.subscribe(transport.binding, {
      onData: transport.onSubscriptionData,
      onError: (error) => {
        transport.onSubscriptionError();
        console.error('[notice-read] 订阅失败', error);
      },
    });
    // 若订阅尚未同步推送首帧，则补一次快照读取（不阻断已有推送）。
    refresh(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      refresh(false);
    }, 30_000);
    window.addEventListener('focus', onFocus);
    return () => {
      transport.dispose();
      sub.unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [transport]);
  const sync = useMemo(
    () =>
      transport
        ? {
            state: remote?.key === scope ? remote.state : undefined,
            qqGroupRead: remote?.key === scope ? remote.qqGroupRead : undefined,
            publish: transport.publish,
          }
        : undefined,
    [remote, scope, transport],
  );
  const unread = useNoticeUnread(accountKey, kind, ids, open, ready, sync, notification);
  return unread?.length ?? 0;
}
