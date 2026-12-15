import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverviewSettingsSection } from '../src/renderer/src/components/settings/OverviewSettingsSection';
import { RemoteRequests } from '../src/renderer/src/components/RemoteRequests';
import { TabActivity } from '../src/renderer/src/components/RetainedTabs';

const fixture = vi.hoisted(() => ({
  queryOptions: new Map<string, Record<string, unknown>>(),
  invalidate: vi.fn(),
  overviewStatus: {
    capability: {
      mode: 'read-only' as const,
      source: 'live' as const,
      onlineReady: false,
      proxyConnected: false,
      pending: null,
    },
    antiRecall: {
      method: 'database' as const,
      scope: 'all' as const,
      selectedCount: 0,
      state: 'checking' as const,
      residual: false,
      restartSuggested: false,
    },
    ai: {
      enabled: { replySuggestions: false, intentSense: false, interactionProfile: false },
      missing: null,
      missingSettingId: null,
    },
    remote: { state: 'off' as const, pairedCount: 0, pendingCount: 0, lastSeenAt: null },
    mcp: { state: 'off' as const, port: null },
    onebot: { state: 'unconfigured' as const, runningCount: 0, connectionCount: 0, failedCount: 0 },
    enhancements: {
      known: true,
      packs: [],
      installedCount: 0,
      updateCount: 0,
      activeCount: 0,
      pausedCount: 0,
    },
    version: {
      version: '2.8.0',
      prerelease: false,
      latest: null,
      state: 'uptodate' as const,
      progress: null,
    },
  },
  antiRecallStatus: {
    settingsRevision: 1,
    enabled: true,
    recallTip: false,
    mode: 'all' as const,
    method: 'database' as const,
    notifyEnabled: false,
    targets: [],
    notifyTargets: [],
    installed: ['c2c'],
    databaseRules: {
      state: 'installed' as const,
      byKind: { c2c: 'installed' as const, group: 'installed' as const },
    },
    databaseReadOnly: false,
    qqRunning: true,
    restartSuggested: false,
  },
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) => {
        if (key === 'useUtils') return () => proxy();
        if (key === 'invalidate') return () => fixture.invalidate(path.join('.'));
        if (key === 'useSubscription') return () => {};
        if (key === 'subscribe') return () => ({ unsubscribe: vi.fn() });
        if (key === 'useQuery')
          return (_input: unknown, options: Record<string, unknown> = {}) => {
            const full = path.join('.');
            fixture.queryOptions.set(full, options);
            const data =
              full === 'bootstrap.getOverviewStatus'
                ? fixture.overviewStatus
                : full === 'settings.antiRecall.getStatus'
                  ? fixture.antiRecallStatus
                  : full === 'bootstrap.getSettings'
                    ? ((
                        options.select as
                          | ((value: { qqCapabilityMode: string }) => unknown)
                          | undefined
                      )?.({
                        qqCapabilityMode: 'read-only',
                      }) ?? { qqCapabilityMode: 'read-only' })
                    : full === 'remote.status'
                      ? {
                          enabled: false,
                          pending: [],
                          accountRequests: [],
                          invitationExpiresAt: null,
                        }
                      : undefined;
            return {
              data,
              isLoading: false,
              isFetching: false,
              isError: false,
              dataUpdatedAt: 0,
              refetch: vi.fn(),
            };
          };
        if (key === 'useMutation')
          return () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isLoading: false });
        return proxy([...path, String(key)]);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fixture.queryOptions.clear();
  fixture.invalidate.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('前端高频轮询与总览页优化回归', () => {
  it('设置总览页局部合入防撤回实际状态，不再二次失效整份总览查询或强刷全局设置', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(TabActivity, { active: true }, h(OverviewSettingsSection))));
      expect(fixture.invalidate).not.toHaveBeenCalled();
      expect(host.textContent).toContain('全部会话');
      expect(host.textContent).not.toContain('正在核对数据库规则');
      expect(fixture.queryOptions.get('bootstrap.getSettings')?.refetchOnMount).not.toBe('always');
      expect(fixture.queryOptions.get('bootstrap.getOverviewStatus')?.refetchInterval).toBe(30_000);
      expect(fixture.queryOptions.get('bootstrap.getOverviewStatistics')?.refetchInterval).toBe(
        60_000,
      );
      expect(fixture.queryOptions.get('bootstrap.getApiUsageSummary')?.refetchInterval).toBe(
        60_000,
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('RemoteRequests 在未开启服务时退避轮询，有待处理请求或配对窗口时恢复高频', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(RemoteRequests)));
      const interval = fixture.queryOptions.get('remote.status')?.refetchInterval as (
        data: unknown,
      ) => number | false;
      expect(typeof interval).toBe('function');
      expect(
        interval({ enabled: false, pending: [], accountRequests: [], invitationExpiresAt: null }),
      ).toBe(30_000);
      expect(
        interval({ enabled: true, pending: [], accountRequests: [], invitationExpiresAt: null }),
      ).toBe(5_000);
      expect(
        interval({
          enabled: true,
          pending: [{ id: 'p1' }],
          accountRequests: [],
          invitationExpiresAt: null,
        }),
      ).toBe(1_500);
      expect(
        interval({
          enabled: true,
          pending: [],
          accountRequests: [],
          invitationExpiresAt: Date.now() + 60_000,
        }),
      ).toBe(1_500);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
