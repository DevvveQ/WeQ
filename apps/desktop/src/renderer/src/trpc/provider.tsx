/**
 * Wraps the renderer tree with the trpc + react-query providers so
 * hooks like `trpc.bootstrap.describeInstall.useQuery()` work anywhere.
 *
 * 时光机开启时切换到临时独立的 `QueryClient`（不挂磁盘业务缓存），
 * 退出后原地切回未受污染的实时 `liveQueryClient`，实现零污染进出。
 */

import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode, type ReactElement } from 'react';
import { registerDiagnosticQueries } from '../lib/resourceDiagnostics';
import { trpc, trpcClient } from './client';
import { WebStartupCache } from '../lib/webStartupCache';
import { installDevelopmentTiming } from '../lib/developmentTiming';
import { configureBusinessCache } from '../lib/webBusinessCache';
import { IS_WEB } from '../lib/target.shared';
import { isRemoteClient } from '../lib/remoteClient';
import { useTimeMachineStore } from '../state/timeMachine';
import { createQueryClient } from './queryClient';

/** 预填不需要时间切片的全局配置查询，避免切换 QueryClient 时顶层 Provider 闪动。 */
function seedStableSettings(source: QueryClient, target: QueryClient): void {
  const settingsQueries = source.getQueriesData({ queryKey: [['bootstrap', 'getSettings']] });
  for (const [key, data] of settingsQueries) {
    if (data !== undefined) {
      target.setQueryData(key, data);
    }
  }
}

export function TrpcProvider({ children }: { children: ReactNode }): ReactElement {
  const [liveQueryClient] = useState(() => {
    const client = createQueryClient(IS_WEB);
    if (IS_WEB) configureBusinessCache(client);
    if (isRemoteClient()) {
      // 手机离线时立即交由连接壳反馈失败，恢复连接不排队提交写操作。
      const defaults = client.getDefaultOptions();
      client.setDefaultOptions({
        ...defaults,
        mutations: { ...defaults.mutations, networkMode: 'always' },
      });
    }
    return client;
  });

  const timeMachineActive = useTimeMachineStore((state) => state.active);
  const tmQueryClient = useMemo(() => {
    if (!timeMachineActive) return null;
    // 时光机使用干净内存缓存，不写入 Web 业务磁盘缓存，确保退出后零残留。
    const ephemeral = createQueryClient(false);
    seedStableSettings(liveQueryClient, ephemeral);
    return ephemeral;
  }, [timeMachineActive, liveQueryClient]);

  useEffect(() => {
    if (!tmQueryClient) return;
    return () => {
      void tmQueryClient.cancelQueries();
      tmQueryClient.clear();
    };
  }, [tmQueryClient]);

  const activeQueryClient = tmQueryClient ?? liveQueryClient;

  useEffect(() => {
    const stopQueries = registerDiagnosticQueries(liveQueryClient);
    const stopTiming = installDevelopmentTiming(window, import.meta.env.DEV);
    return () => {
      stopTiming();
      stopQueries();
    };
  }, [liveQueryClient]);

  // Reuse the single shared client from ./client — creating a second client
  // here would reintroduce the cross-talk between subscriptions (vanilla
  // `client`) and queries (React hooks). See the note in client.ts.
  return (
    <trpc.Provider client={trpcClient} queryClient={activeQueryClient}>
      <QueryClientProvider client={activeQueryClient}>
        <WebStartupCache.Provider value={activeQueryClient}>{children}</WebStartupCache.Provider>
      </QueryClientProvider>
    </trpc.Provider>
  );
}
