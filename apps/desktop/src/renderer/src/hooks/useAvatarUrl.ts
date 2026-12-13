import { useSyncExternalStore } from 'react';
import {
  cachedAvatarUrl,
  qqAvatarIdentity,
  qqAvatarIdentityForUin,
  refreshAvatarUrl,
} from '../lib/avatarCache';
import { avatarFetchUrl } from '../lib/resourceUrl';
import { useDataSaver } from '../lib/dataSaver';

interface AvatarRevision {
  rev: number;
  remote: boolean;
  at: number;
}

const revisions = new Map<string, AvatarRevision>();
const listeners = new Set<() => void>();
let serial = Date.now();
const REVALIDATE_COOLDOWN_MS = 30_000;

export function refreshGroupAvatar(groupCode: string): void {
  refreshAvatar(`group:${groupCode}`, true);
}

export function refreshUserAvatar(uin: string): void {
  refreshAvatar(`user:${uin}`, true);
}

/** 仅让已挂载的本地头像桥重新向主进程校验（不强制回源 CDN），同步名片与会话列表头像。 */
export function revalidateUserAvatar(uin: string): void {
  const key = qqAvatarIdentityForUin(uin);
  if (!key) return;
  const prev = revisions.get(key);
  if (prev && Date.now() - prev.at < REVALIDATE_COOLDOWN_MS) return;
  refreshAvatar(key, false);
}

function refreshAvatar(key: string, remote: boolean): void {
  revisions.delete(key);
  revisions.set(key, { rev: ++serial, remote, at: Date.now() });
  if (revisions.size > 128) revisions.delete(revisions.keys().next().value!);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 只让被修改的头像重取；版本只加在本地桥，不污染上游 URL 和磁盘缓存键。 */
export function useAvatarUrl(
  src: string | null | undefined,
  wrap = true,
  variant: 'big' | 'small' = 'big',
  uin?: string | null,
): string | null {
  const limited = useDataSaver((state) => state.enabled);
  // 省流开启时 mediaUrl 会把「自动加载未缓存的头像」嵌进头像 URL 的 auto 参数
  // （resourceUrl.ts 的 mediaUrl/avatarFetchUrl），订阅它让开关切换时已挂载头像
  // 立即重拼 URL；省流关闭时该开关不影响 URL，无需订阅。
  useDataSaver((state) => state.enabled && state.behavior.dataSaverAvatars);
  const key = qqAvatarIdentity(src) ?? qqAvatarIdentityForUin(uin);
  const getSnapshot = () => (key ? revisions.get(key) : undefined);
  const revision = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  let resolved = wrap || key ? cachedAvatarUrl(src, limited ? 'small' : variant) : (src ?? null);
  if (!revision || !resolved) return resolved;
  // CDN 直连偏好下，显式修改后的这一次刷新仍经本地桥强制回源。
  if (revision.remote && /^https?:/i.test(resolved)) resolved = avatarFetchUrl(resolved);
  const refreshed = refreshAvatarUrl(resolved, revision.rev);
  if (!refreshed) return resolved;
  if (!revision.remote) return refreshed;
  const url = new URL(refreshed, 'https://weq.invalid');
  url.searchParams.set('_weq_avatar_remote', '1');
  return resolved.startsWith('/') ? `${url.pathname}${url.search}` : url.href;
}
