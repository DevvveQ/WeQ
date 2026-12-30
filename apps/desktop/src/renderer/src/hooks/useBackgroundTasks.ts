import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { trpc } from '../trpc/client';
import { useViewState } from '../state/view';
import { forgetWindowTask, localBackgroundTasks } from '../state/backgroundTasks';
import { backgroundResult, type TaskArchive } from '../../../shared/task_archive';
import { backgroundTaskVisible, type BackgroundTask } from '../../../shared/background_task';

export interface BackgroundTaskEntry {
  task: BackgroundTask;
  source: 'host' | 'window' | 'saved';
  savedId?: string;
}

export function backgroundTaskId(entry: BackgroundTaskEntry) {
  return entry.savedId ?? `background:${entry.source}:${entry.task.id}`;
}

export function useBackgroundTasks(enabled: boolean, archive?: TaskArchive) {
  const uin = useViewState((state) => state.openedUin);
  const config = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: enabled && Boolean(uin),
  });
  const configId = config.data?.uin === uin ? config.data.configId : undefined;
  const scope = useMemo(() => (uin ? { uin, configId } : null), [uin, configId]);
  const hostEnabled = enabled && (!uin || Boolean(configId));
  const utils = trpc.useUtils();
  trpc.backgroundTasks.changes.useSubscription(scope, {
    enabled: hostEnabled,
    onData: () => {
      void utils?.backgroundTasks?.list?.invalidate?.(scope);
    },
    onStarted: () => {
      // 首次订阅晚于首份列表返回、切回已缓存账号或断线重连时立即对账，避免漏掉新任务。
      if (utils?.backgroundTasks?.list?.getData?.(scope) !== undefined) {
        void utils.backgroundTasks.list.invalidate(scope);
      }
    },
  });
  const host = trpc.backgroundTasks.list.useQuery(scope, {
    enabled: hostEnabled,
    // 自适应轮询：有进行中/已暂停的任务时 1s 跟进进度；全部到达终态后降为 30s 兜底对账，
    // 新建/切后台/终态变更由 backgroundTasks.changes 实时触发刷新，避免空闲窗口出现最长 30s 空窗。
    refetchInterval: (tasks) => {
      if (!enabled) return false;
      if (!tasks) return 1000;
      return tasks.some((task) => task.status === 'running' || task.status === 'paused')
        ? 1000
        : 30_000;
    },
    keepPreviousData: false,
  });
  const local = useSyncExternalStore(localBackgroundTasks.subscribe, localBackgroundTasks.snapshot);
  const tasks = useMemo<BackgroundTaskEntry[]>(() => {
    const current: BackgroundTaskEntry[] = [
      ...(host.data ?? [])
        .filter((task) => !task.foreground && backgroundTaskVisible(task, scope))
        .map((task) => ({ task, source: 'host' as const })),
      ...local
        .filter((task) => !task.foreground && backgroundTaskVisible(task, scope))
        .map((task) => ({ task, source: 'window' as const })),
    ];
    const ids = new Set(current.map(backgroundTaskId));
    for (const [savedId, entry] of Object.entries(archive ?? {})) {
      if (entry.snapshot && !ids.has(savedId) && backgroundTaskVisible(entry.snapshot, scope))
        current.push({ task: entry.snapshot, source: 'saved', savedId });
    }
    return current.flatMap((entry) => {
      const row = archive?.[backgroundTaskId(entry)];
      if (row?.result !== backgroundResult(entry.task)) return [entry];
      if (row.deleted) return [];
      if (row.verified && entry.task.needsConfirmation)
        return [
          {
            ...entry,
            task: { ...entry.task, needsConfirmation: false, statusLabel: '已核对结果' },
          },
        ];
      return [entry];
    });
  }, [host.data, local, scope, archive]);
  useEffect(() => {
    for (const task of local) {
      if (!backgroundTaskVisible(task, scope)) continue;
      const row = archive?.[`background:window:${task.id}`];
      if (
        row?.deleted &&
        row.result === backgroundResult(task) &&
        localBackgroundTasks.remove(task.id, task)
      )
        forgetWindowTask(task.id);
    }
  }, [archive, local, scope]);
  const error = host.error ?? (uin && !configId ? config.error : null);
  const configPending = Boolean(
    enabled &&
      uin &&
      !configId &&
      !config.error &&
      (config.isInitialLoading ||
        config.isFetching ||
        (config.data === undefined && config.isLoading)),
  );
  const hostPending = Boolean(
    hostEnabled && (host.isInitialLoading ?? (host.data === undefined && host.isLoading)),
  );
  return { tasks, scope, query: host, error, loading: configPending || hostPending };
}
