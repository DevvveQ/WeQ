import { useEffect, useRef, useState } from 'react';
import { TRPCClientError } from '@trpc/client';
import { useTabActive } from '../components/RetainedTabs.shared';
import { useRenderDocument } from '../lib/renderDocument';
import { useRemoteClient } from '../lib/remoteClient';
import { useWebConnection } from '../state/webConnection';

/** 切回前台时允许合并的最小静默窗（5 秒），避免频繁切窗触发连续重拉。 */
const FOCUS_REFRESH_DEBOUNCE_MS = 5_000;
/** 在线读取短鲜度窗口（30 秒）：切窗/重挂时在鲜度内复用缓存，过期后正常自动刷新。 */
export const QQ_AUTO_REFRESH_STALE_MS = 30_000;

/** 手写异步页与查询缓存共用可读状态，不用定时器维持前台刷新。 */
export function useQQReadActivity(
  available: boolean,
  { onlineOnly = true, remoteCache = false }: { onlineOnly?: boolean; remoteCache?: boolean } = {},
) {
  const document = useRenderDocument();
  const owner = document.defaultView ?? window;
  const tabActive = useTabActive();
  const remote = useRemoteClient();
  const readsLocalCache = remoteCache && remote;
  const requiresNetwork = onlineOnly && !readsLocalCache;
  const recovery = useWebConnection((current) => (readsLocalCache ? current.recovery : 0));
  const [state, setState] = useState(() => ({
    active: document.visibilityState !== 'hidden' && (!requiresNetwork || owner.navigator.onLine),
    revision: 0,
  }));
  const lastResume = useRef(Date.now());
  useEffect(() => {
    if (!available || !tabActive) return;
    const update = (event?: Event) => {
      const active =
        document.visibilityState !== 'hidden' && (!requiresNetwork || owner.navigator.onLine);
      const now = Date.now();
      const focusRefresh =
        active && event?.type === 'focus' && now - lastResume.current >= FOCUS_REFRESH_DEBOUNCE_MS;
      // 被防抖窗口抑制的 focus 不推后 lastResume，避免连续轻触导致长期饿死刷新。
      if (active && (event?.type !== 'focus' || focusRefresh)) lastResume.current = now;
      setState((current) => {
        const resumed = active && (!current.active || focusRefresh);
        return current.active === active && !resumed
          ? current
          : {
              active,
              revision: current.revision + (resumed ? 1 : 0),
            };
      });
    };
    document.addEventListener('visibilitychange', update);
    owner.addEventListener('online', update);
    owner.addEventListener('offline', update);
    owner.addEventListener('focus', update);
    update();
    return () => {
      document.removeEventListener('visibilitychange', update);
      owner.removeEventListener('online', update);
      owner.removeEventListener('offline', update);
      owner.removeEventListener('focus', update);
    };
  }, [available, tabActive, requiresNetwork, document, owner]);
  return {
    enabled:
      available &&
      tabActive &&
      state.active &&
      document.visibilityState !== 'hidden' &&
      (!requiresNetwork || owner.navigator.onLine),
    revision: state.revision + recovery,
  };
}

/** 只重试读取；隐藏或离线时停读，不添加后台轮询。 */
export function useQQAutoRefresh(available: boolean, options?: { onlineOnly?: boolean }) {
  return qqAutoRefreshOptions(useQQReadActivity(available, options).enabled);
}

export function qqAutoRefreshOptions(enabled: boolean) {
  return {
    enabled,
    retry: (attempt: number, error: unknown) => {
      if (attempt >= 2) return false;
      if (!(error instanceof TRPCClientError)) return true;
      const data = error.data;
      return (
        !data?.skipAutoRetry &&
        !['UNAUTHORIZED', 'FORBIDDEN', 'TOO_MANY_REQUESTS'].includes(data?.code)
      );
    },
    retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 4000),
    staleTime: QQ_AUTO_REFRESH_STALE_MS,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  };
}
