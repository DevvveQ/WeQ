import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { restoreBusinessCache, watchBusinessCache } from '../lib/webBusinessCache';
import { WebAvatarScope } from '../hooks/useAvatarImage';
import { IS_WEB } from '../lib/target.shared';
import { bindRemoteDataCache, currentRemoteDataCacheStatus } from '../lib/remoteDataCache';

/** 在业务 hooks 挂载前恢复，账号切换沿用已有的 purgeAccountQueries。 */
export function WebBusinessCache({
  scope,
  children,
  fallback,
}: {
  scope: string;
  children: ReactNode;
  fallback: ReactNode;
}): ReactNode {
  const client = useQueryClient();
  // 桌面端 SQLite 在本机，无需用 250ms IndexedDB 恢复门禁挡住工作区挂载；
  // 仅 Web/Remote 端先等缓存回填以加快弱网首屏。
  const [ready, setReady] = useState(!IS_WEB);
  useEffect(() => {
    const unbind = bindRemoteDataCache(scope);
    let alive = true;
    let stop: (() => Promise<void>) | undefined;
    let mounted = !IS_WEB;
    const watch = () => {
      if (!stop && alive) stop = watchBusinessCache(client, scope);
    };
    const start = () => {
      if (!alive || mounted) return;
      mounted = true;
      setReady(true);
    };
    const timeout = IS_WEB
      ? window.setTimeout(() => {
          start();
          if (!currentRemoteDataCacheStatus()) watch();
        }, 250)
      : undefined;
    void restoreBusinessCache(
      client,
      scope,
      undefined,
      () => alive && (!mounted || !IS_WEB || Boolean(currentRemoteDataCacheStatus())),
    ).finally(() => {
      if (timeout !== undefined) window.clearTimeout(timeout);
      watch();
      start();
    });
    return () => {
      alive = false;
      unbind();
      if (timeout !== undefined) window.clearTimeout(timeout);
      void stop?.();
    };
  }, [client, scope]);
  if (!ready) return fallback;
  return IS_WEB ? <WebAvatarScope value={scope}>{children}</WebAvatarScope> : children;
}
