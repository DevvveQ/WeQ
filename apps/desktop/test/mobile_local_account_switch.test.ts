import './support/development-features.stub';
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createQueryRoot } from './support/query_root';
import { stubNarrowViewport } from './support/narrowViewport';
import { MobileWebNavigation } from '../src/renderer/src/components/MobileWebNavigation';
import { useAccountSwitch } from '../src/renderer/src/state/accountSwitch';

const fixture = vi.hoisted(() => ({
  mode: 'empty' as 'empty' | 'ready' | 'error',
  running: false,
  accounts: [
    {
      configId: 'other',
      uin: '10002',
      displayName: '合成副账号',
      dbKey: 'k',
      static: false,
      dataDir: '/synthetic/other',
    },
  ],
  closeAccount: vi.fn(async () => {}),
  openAccount: vi.fn(async () => {}),
  newWindow: vi.fn(async () => {}),
  openInstance: vi.fn(async (_id: string) => {}),
  refetch: vi.fn(async () => ({ data: undefined })),
}));

vi.mock('../src/renderer/src/lib/remoteClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/src/lib/remoteClient')>()),
  useRemoteClient: () => false,
}));
vi.mock('../src/renderer/src/lib/accountGateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/renderer/src/lib/accountGateway')>()),
  isAccountGateway: false,
  accountGatewayConfigId: undefined,
}));
vi.mock('../src/renderer/src/lib/leaveAccount', () => ({
  leaveAccountForBootstrap: vi.fn(async () => {
    await fixture.closeAccount();
  }),
  purgeAccountQueries: vi.fn(),
}));
vi.mock('../src/renderer/src/lib/accountWarmup', () => ({
  runAccountWarmup: vi.fn(async () => {}),
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path = ''): unknown =>
    new Proxy(() => undefined, {
      get(_target, key) {
        if (key === 'useUtils') return () => ({});
        if (key === 'useQuery')
          return () => ({
            data: path.endsWith('listAccountConfigs')
              ? fixture.mode === 'ready'
                ? fixture.accounts
                : fixture.mode === 'empty'
                  ? []
                  : undefined
              : path.endsWith('getAccountConfig')
                ? { configId: 'current' }
                : undefined,
            isLoading: false,
            error:
              path.endsWith('listAccountConfigs') && fixture.mode === 'error'
                ? new Error('读取失败')
                : null,
            isFetching: false,
            refetch: fixture.refetch,
          });
        if (key === 'mutate') {
          if (path.endsWith('closeAccount')) return fixture.closeAccount;
          if (path.endsWith('openAccount')) return fixture.openAccount;
          return vi.fn(async () => {});
        }
        return proxy(`${path}.${String(key)}`);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: ReturnType<typeof createQueryRoot>;
const props = {
  user: {
    id: 'fixture',
    username: '合成账号',
    displayName: '合成账号',
    identityLabel: 'QQ',
    identityValue: '10001',
    avatarUrl: null,
  },
  view: 'more' as const,
  hidden: false,
  query: '',
  onQueryChange: vi.fn(),
  messageBadgeCount: 0,
  contactBadgeCount: 0,
  onViewChange: vi.fn(),
  onOpenSettings: vi.fn(),
  onOpenDressUp: vi.fn(),
  onOpenCollection: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  fixture.mode = 'empty';
  fixture.running = false;
  stubNarrowViewport();
  host = document.createElement('div');
  document.body.append(host);
  root = createQueryRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    useAccountSwitch.getState().end();
  });
  host.remove();
  vi.unstubAllGlobals();
});

it('桌面端窄窗单账号也显示切换账号，支持新建窗口和退出登录', async () => {
  vi.stubGlobal('weq', {
    accountInstances: {
      list: async () => [],
      open: fixture.openInstance,
      newWindow: fixture.newWindow,
    },
  });
  await act(async () => root.render(createElement(MobileWebNavigation, props)));
  const trigger = [...host.querySelectorAll('button')].find((btn) =>
    btn.textContent?.includes('切换账号'),
  );
  expect(trigger).toBeDefined();
  await act(async () => trigger!.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => vi.waitFor(() => expect(dialog.textContent).toContain('暂无其它账号')));
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('[aria-label="新建窗口"]')!.click(),
  );
  expect(fixture.newWindow).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  await act(async () => trigger!.click());
  const signOut = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (btn) => btn.textContent?.includes('退出登录'),
  )!;
  await act(async () => signOut.click());
  expect(fixture.closeAccount).toHaveBeenCalledOnce();
});

it('桌面端窄窗读取失败不冒充空列表且可重试，多账号可原地切换', async () => {
  fixture.mode = 'error';
  await act(async () => root.render(createElement(MobileWebNavigation, props)));
  const trigger = [...host.querySelectorAll('button')].find((btn) =>
    btn.textContent?.includes('切换账号'),
  )!;
  await act(async () => trigger!.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('读取失败');
  expect(dialog.textContent).not.toContain('暂无其它账号');
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('[aria-label="重新读取账号列表"]')!.click(),
  );
  expect(fixture.refetch).toHaveBeenCalledOnce();
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('[aria-label="取消切换"]')!.click(),
  );

  fixture.mode = 'ready';
  await act(async () => trigger!.click());
  const other = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (btn) => btn.textContent?.includes('合成副账号'),
  )!;
  await act(async () => other.click());
  await act(async () => vi.waitFor(() => expect(fixture.openAccount).toHaveBeenCalledOnce()));
  expect(fixture.closeAccount).toHaveBeenCalledOnce();
});
