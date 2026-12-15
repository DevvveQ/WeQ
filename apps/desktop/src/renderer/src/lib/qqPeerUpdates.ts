import type { QueryClient } from '@tanstack/react-query';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';

export type QQPeerUpdate = {
  binding: QQWriteBinding;
  target:
    | { kind: 'profile'; uid: string; confirmedRemark?: string }
    | { kind: 'member'; groupCode: string; uid: string };
};
const listeners = new Set<(update: QQPeerUpdate) => Promise<void>>();

export function replaceLoadedMembers<T extends { uid: string }>(
  loaded: readonly T[],
  updates: readonly T[],
): T[] {
  const byUid = new Map(updates.map((member) => [member.uid, member]));
  return loaded.map((member) => byUid.get(member.uid) ?? member);
}

/** 备注读回确认后，立即把新值同步到已挂载的名片/资料查询缓存并触发后台校准。 */
export function syncRemarkQueryCaches(
  cache: QueryClient,
  binding: QQWriteBinding | null,
  target: { kind: 'user'; uid: string; uin?: string | null } | { kind: 'group'; groupCode: string },
  remark: string,
): void {
  if (target.kind === 'group') {
    if (binding) {
      cache.setQueryData<Record<string, unknown> | null | undefined>(
        ['group-profile', binding, target.groupCode],
        (previous) => (previous ? { ...previous, remark } : previous),
      );
    }
    void cache.invalidateQueries({
      queryKey: ['contact-cloud-name', binding, 'group', target.groupCode],
    });
    void cache.invalidateQueries({ queryKey: ['group-profile'] });
    void cache.invalidateQueries({ queryKey: ['group-profile-name'] });
    return;
  }

  const uin = target.uin?.trim() || undefined;
  if (uin) {
    cache.setQueryData<Record<string, unknown> | null | undefined>(
      ['contact-cloud-name', binding, 'user', uin],
      (previous) => (previous ? { ...previous, remark } : previous),
    );
    void cache.invalidateQueries({
      queryKey: ['contact-cloud-name', binding, 'user', uin],
    });
  } else {
    void cache.invalidateQueries({
      queryKey: ['contact-cloud-name', binding, 'user'],
    });
  }

  if (binding) {
    const scope = [binding.expectedAccountUin, binding.expectedAccountConfigId] as const;
    const ids = [...new Set([target.uid, uin].filter((id): id is string => Boolean(id)))];
    for (const id of ids) {
      const key = ['contact-profile', ...scope, id];
      cache.setQueryData<Record<string, unknown> | null | undefined>(key, (previous) =>
        previous ? { ...previous, remark } : previous,
      );
      void cache.invalidateQueries({ queryKey: key });
    }
  }
}

/** 普通查询失效无法刷新主界面的按需内存缓存，保存读回后定向通知其实际消费者。 */
export async function publishQQPeerUpdate(update: QQPeerUpdate): Promise<void> {
  await Promise.all([...listeners].map((listener) => listener(update)));
}

export function subscribeQQPeerUpdates(listener: (update: QQPeerUpdate) => Promise<void>) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
