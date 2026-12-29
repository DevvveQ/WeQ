import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { ClientStateSync } from '../src/renderer/src/components/ClientStateSync';
import { setRemoteWorkspaceCheckPending } from '../src/renderer/src/lib/remoteWorkspaceCheck';

type SettingsListener = (event: {
  revision: number;
  section: 'preferences';
  settings?: { fields: string[]; groups: string[]; clientFields: string[] };
}) => void;

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  snapshot: vi.fn(),
  accountSnapshot: vi.fn(),
  invalidations: [] as string[],
  subscribe: vi.fn(
    (_input: undefined, _options: { onStarted: () => void; onData: SettingsListener }) => ({
      unsubscribe() {},
    }),
  ),
  accountSubscribe: vi.fn(
    (
      _input: unknown,
      _options: {
        onStarted: () => void;
        onData: (event: {
          revision: number;
          section: string;
          draftKey?: string;
          changedKeys?: string[];
        }) => void;
      },
    ) => ({
      unsubscribe() {},
    }),
  ),
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const utils = (path = '') =>
    new Proxy(
      { invalidate: () => void mocks.invalidations.push(path) },
      {
        get: (target, key) =>
          key === 'invalidate'
            ? target.invalidate
            : utils([path, String(key)].filter(Boolean).join('.')),
      },
    );
  const stableUtils = utils();
  return {
    client: {
      clientState: {
        changed: { subscribe: mocks.subscribe },
        snapshot: { query: mocks.snapshot },
        accountSnapshot: { query: mocks.accountSnapshot },
        accountChanged: { subscribe: mocks.accountSubscribe },
      },
    },
    trpc: {
      useUtils: () => stableUtils,
      bootstrap: { getSettings: { useQuery: () => ({}) } },
      account: {
        getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: 'fixture' } }) },
      },
    },
  };
});

vi.mock('../src/renderer/src/lib/clientPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/src/lib/clientPreferences')>()),
  initializePreferences: mocks.initialize,
  acceptPreferences: vi.fn(),
  acceptAccountState: vi.fn(),
  bindAccountState: vi.fn(),
  migrateAccountState: vi.fn(),
  retryPreferences: vi.fn(),
  useClientPreferences: () => null,
}));
vi.mock('../src/renderer/src/state/view', () => ({
  useViewState: () => '10001',
}));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  setRemoteWorkspaceCheckPending(false);
  useToast.setState({ toasts: [], leaving: [] });
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function fixture(initialize = async () => {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.subscribe.mockReturnValue({ unsubscribe() {} });
  mocks.accountSubscribe.mockReturnValue({ unsubscribe() {} });
  mocks.initialize.mockImplementation(initialize);
  mocks.snapshot.mockResolvedValue({});
  mocks.accountSnapshot.mockResolvedValue({});
  const container = document.createElement('div');
  const root = createRoot(container);
  cleanups.push(() => act(() => root.unmount()));
  await act(async () => root.render(createElement(ClientStateSync)));
  mocks.invalidations.length = 0;
  mocks.snapshot.mockClear();
  mocks.accountSnapshot.mockClear();
  return {
    event: mocks.subscribe.mock.calls[0]?.[1].onData,
    accountEvent: mocks.accountSubscribe.mock.calls[0]?.[1].onData,
    container,
  };
}

it('单个普通页面设置变更刷新全局设置和预设匹配，不访问其他业务或账号快照', async () => {
  const { event } = await fixture();
  await act(async () =>
    event!({
      revision: 1,
      section: 'preferences',
      settings: { fields: ['qzoneNamePriority'], groups: [], clientFields: [] },
    }),
  );
  expect(mocks.invalidations).toEqual(['bootstrap.getSettings', 'settingsReset.presetMatch']);
  expect(mocks.snapshot).not.toHaveBeenCalled();
  expect(mocks.accountSnapshot).not.toHaveBeenCalled();
});

it('装扮和省流量只刷新关联服务，旧事件仍触发完整校准', async () => {
  const { event } = await fixture();
  await act(async () =>
    event!({
      revision: 1,
      section: 'preferences',
      settings: { fields: [], groups: ['dress', 'client'], clientFields: ['dataSaverMode'] },
    }),
  );
  expect(mocks.invalidations).toEqual([
    'bootstrap.getSettings',
    'settingsReset.presetMatch',
    'settings.dress.get',
    'account.dressup.getState',
    'settings.dataSaver.status',
    'settings.networkCost',
  ]);
  expect(mocks.snapshot).toHaveBeenCalledOnce();
  mocks.invalidations.length = 0;
  await act(async () => event!({ revision: 2, section: 'preferences' }));
  expect(mocks.invalidations).toContain('bootstrap.localModelResources');
  expect(mocks.invalidations).toContain('bootstrap.getLocalEngine');
  expect(mocks.snapshot).toHaveBeenCalledTimes(2);
});

it('另一端切换本地模型后同时刷新资源选择和本地引擎', async () => {
  const { event } = await fixture();
  await act(async () =>
    event!({
      revision: 1,
      section: 'preferences',
      settings: { fields: ['modelResources'], groups: [], clientFields: [] },
    }),
  );
  expect(mocks.invalidations).toContain('bootstrap.localModelResources');
  expect(mocks.invalidations).toContain('bootstrap.getLocalEngine');
  expect(mocks.snapshot).not.toHaveBeenCalled();
});

it('收到其他端的 QQ 档位变更时立即刷新能力、代理和总览状态', async () => {
  const { event } = await fixture();
  await act(async () =>
    event!({
      revision: 1,
      section: 'preferences',
      settings: { fields: ['qqCapabilityMode'], groups: [], clientFields: [] },
    }),
  );
  expect(mocks.invalidations).toEqual([
    'bootstrap.getSettings',
    'settingsReset.presetMatch',
    'bootstrap.getFullModeState',
    'bootstrap.getQqClientSyncStatus',
    'account.getGroupAlbumAccessState',
    'bootstrap.getOverviewStatus',
  ]);
});

it('共享快照在途时合并后续通知，仍补读最后一次变化', async () => {
  const { event } = await fixture();
  let release!: () => void;
  mocks.snapshot.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const changedBackground = (revision: number) =>
    event!({
      revision,
      section: 'preferences',
      settings: { fields: [], groups: ['client'], clientFields: ['background'] },
    });
  await act(async () => {
    changedBackground(1);
    changedBackground(2);
    changedBackground(3);
  });
  expect(mocks.snapshot).toHaveBeenCalledOnce();
  await act(async () => release());
  expect(mocks.snapshot).toHaveBeenCalledTimes(2);
});

it('Remote 从缓存启动时等电脑验证完成再读取共享设置', async () => {
  setRemoteWorkspaceCheckPending(true);
  const { container } = await fixture();
  expect(mocks.initialize).not.toHaveBeenCalled();
  expect(mocks.subscribe).not.toHaveBeenCalled();
  expect(container.querySelector('[role="status"]')).toBeNull();
  await act(async () => setRemoteWorkspaceCheckPending(false));
  expect(mocks.initialize).toHaveBeenCalledOnce();
  expect(mocks.subscribe).toHaveBeenCalledOnce();
  expect(container.querySelector('[role="status"]')).toBeNull();
});

it('真正的读取失败可以关闭，重试成功也会收起提示', async () => {
  const fail = async () => {
    throw new Error('test failure');
  };
  await fixture(fail);
  const status = () => {
    const { toasts, leaving } = useToast.getState();
    return toasts.find(
      (item) => item.key === 'client-preferences-sync' && !leaving.includes(item.id),
    );
  };
  const first = status()!;
  expect(first.title).toBe('共享设置读取失败');
  expect(first.ttl).toBe(0);
  await act(async () => first.action!.run());
  expect(mocks.initialize).toHaveBeenCalledTimes(2);
  expect(status()?.id).toBe(first.id);
  expect(status()?.timerRevision).toBeGreaterThan(first.timerRevision);
  await act(async () => useToast.getState().dismiss(first.id, 'manual'));
  expect(status()).toBeUndefined();
  const refresh = mocks.subscribe.mock.calls[0]![1].onStarted;
  await act(async () => refresh());
  mocks.initialize.mockResolvedValue(undefined);
  await act(async () => status()!.action!.run());
  expect(status()).toBeUndefined();
});

it('合并转发草稿 composition:<id> 仅失效 mergeForward 相关查询，不波及普通会话草稿', async () => {
  const { accountEvent } = await fixture();
  await act(async () =>
    accountEvent!({ revision: 1, section: 'drafts', draftKey: 'composition:draft-1' }),
  );
  expect(mocks.invalidations).toEqual(['mergeForward.workspaceDrafts', 'mergeForward.archiveList']);
  expect(mocks.accountSnapshot).not.toHaveBeenCalled();
});
