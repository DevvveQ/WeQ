import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBackgroundTasks } from '../src/renderer/src/hooks/useBackgroundTasks';

const fixture = vi.hoisted(() => ({
  uin: '10001' as string | null,
  configId: 'live' as string | undefined,
  cached: undefined as unknown,
  invalidate: vi.fn(async () => {}),
  subscription: null as null | {
    input: unknown;
    options: {
      enabled?: boolean;
      onData?: (revision: number) => void;
      onStarted?: () => void;
    };
  },
}));

vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: (select: (state: { openedUin: string | null }) => unknown) =>
    select({ openedUin: fixture.uin }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      backgroundTasks: {
        list: {
          getData: () => fixture.cached,
          invalidate: fixture.invalidate,
        },
      },
    }),
    account: {
      getAccountConfig: {
        useQuery: () => ({
          data:
            fixture.uin && fixture.configId
              ? { uin: fixture.uin, configId: fixture.configId }
              : undefined,
          error: null,
          isInitialLoading: false,
          isFetching: false,
          isLoading: false,
        }),
      },
    },
    backgroundTasks: {
      changes: {
        useSubscription: (
          input: unknown,
          options: {
            enabled?: boolean;
            onData?: (revision: number) => void;
            onStarted?: () => void;
          },
        ) => {
          fixture.subscription = { input, options };
        },
      },
      list: {
        useQuery: () => ({
          data: fixture.cached,
          error: null,
          isInitialLoading: false,
          isLoading: false,
          refetch: vi.fn(async () => ({})),
        }),
      },
    },
  },
}));

function Probe({ enabled }: { enabled: boolean }) {
  useBackgroundTasks(enabled);
  return null;
}

describe('useBackgroundTasks 实时同步', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fixture.uin = '10001';
    fixture.configId = 'live';
    fixture.cached = undefined;
    fixture.subscription = null;
    fixture.invalidate.mockClear();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('收到后台任务变更推送后立即失效当前账号列表；冷启动建连不重复拉取，已有缓存时立即对账', () => {
    act(() => root.render(h(Probe, { enabled: true })));
    expect(fixture.subscription?.input).toEqual({ uin: '10001', configId: 'live' });
    expect(fixture.subscription?.options.enabled).toBe(true);

    // 首次冷启动尚未拿到列表缓存时，建连回调不触发重复请求。
    fixture.subscription?.options.onStarted?.();
    expect(fixture.invalidate).not.toHaveBeenCalled();

    // 空闲期间新任务创建推送到达后立即刷新列表，不等待 30 秒兜底轮询。
    fixture.subscription?.options.onData?.(1);
    expect(fixture.invalidate).toHaveBeenCalledTimes(1);
    expect(fixture.invalidate).toHaveBeenLastCalledWith({ uin: '10001', configId: 'live' });

    // 已有缓存数据后发生重连或晚建连时补拉一次对账。
    fixture.cached = [];
    fixture.subscription?.options.onStarted?.();
    expect(fixture.invalidate).toHaveBeenCalledTimes(2);
    expect(fixture.invalidate).toHaveBeenLastCalledWith({ uin: '10001', configId: 'live' });
  });

  it('账号配置尚未就绪时不启用宿主任务变更订阅', () => {
    fixture.configId = undefined;
    act(() => root.render(h(Probe, { enabled: true })));
    expect(fixture.subscription?.options.enabled).toBe(false);
  });
});
