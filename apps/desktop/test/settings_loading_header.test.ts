import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Storage } from 'happy-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SettingsDialog } from '../src/renderer/src/components/SettingsDialog';
import {
  SettingsPageLoading,
  SettingsWorkspace,
} from '../src/renderer/src/components/SettingsWorkspace';
import {
  SETTINGS_PAGE_LABELS,
  type SettingsPageId,
} from '../src/renderer/src/components/settings/navigation';
import { preloadAllSettingsPages } from '../src/renderer/src/components/settings/lazyPages';
import { RetainedSettingsPage } from '../src/renderer/src/components/settings/RetainedSettingsPage';
import { BeforeLoginSettingsContext } from '../src/renderer/src/components/settings/controls.shared';
import { useViewState } from '../src/renderer/src/state/view';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) => {
        if (key === 'useQuery')
          return () => ({
            data:
              path.at(-1) === 'getAccountConfig'
                ? { uin: '10001', configId: 'fixture', static: false }
                : undefined,
            isLoading: false,
            isFetching: false,
            refetch: vi.fn(),
          });
        if (key === 'useMutation')
          return () => ({
            mutate: vi.fn(),
            mutateAsync: vi.fn(async () => undefined),
            isLoading: false,
          });
        if (key === 'useUtils') return () => proxy(['utils']);
        if (key === 'query' || key === 'mutate' || key === 'invalidate')
          return async () => undefined;
        return proxy([...path, String(key)]);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

vi.mock('../src/renderer/src/components/settings/LogViewerPanel', () => ({
  LogViewerPanel: () => '合成日志查看器',
}));

const ALL_PAGES = Object.keys(SETTINGS_PAGE_LABELS) as SettingsPageId[];

function readHeaderSnapshot(root: ParentNode) {
  const head = root.querySelector<HTMLElement>('.weq-set-head');
  expect(head).not.toBeNull();
  return {
    title: head!.querySelector('.weq-set-title')?.textContent?.trim() ?? null,
    hasIcon: Boolean(head!.querySelector('.weq-set-head-icon svg')),
    scope: head!.querySelector('.weq-settings-scope')?.textContent?.trim() ?? null,
    badge: head!.querySelector('.weq-set-badge')?.textContent?.trim() ?? null,
    descs: [...head!.querySelectorAll('.weq-set-desc')].map((node) => node.textContent?.trim()),
    hasReset: Boolean(head!.querySelector('[aria-label="恢复本页默认设置"]')),
  };
}

beforeAll(async () => {
  await preloadAllSettingsPages();
}, 60_000);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('设置页加载前后页首一致性', () => {
  it('子页懒加载占位在 RetainedSettingsPage 内不嵌套双层 .weq-settings-body，且外壳占位具备同一容器类名', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      // 1) 首次打开设置（SettingsDialog chunk 未就绪）：直接落在 .weq-settings-pages 下，应自带单层 .weq-settings-page.weq-settings-body
      act(() =>
        root.render(
          h(
            QueryClientProvider,
            { client: queryClient },
            h(SettingsWorkspace, {
              open: true,
              initialSection: 'mcp',
              onClose: vi.fn(),
              PageContent: ({ activePage }) => h(SettingsPageLoading, { activePage }),
            }),
          ),
        ),
      );
      expect(host.querySelectorAll('.weq-settings-body')).toHaveLength(1);
      expect(
        host
          .querySelector('.weq-settings-page.weq-settings-body')
          ?.getAttribute('data-settings-page'),
      ).toBe('mcp');
      const outerReset = host.querySelector<HTMLButtonElement>('[aria-label="恢复本页默认设置"]');
      expect(outerReset).not.toBeNull();
      expect(outerReset!.disabled).toBe(false);
      expect(outerReset!.getAttribute('aria-disabled')).toBeNull();
      expect(outerReset!.tabIndex).toBe(-1);

      // 2) 子页切换（RetainedSettingsPage 内部 Suspense 占位）：不得再包一层 .weq-settings-body
      act(() =>
        root.render(
          h(
            QueryClientProvider,
            { client: queryClient },
            h(
              RetainedSettingsPage,
              { pageId: 'mcp', target: { section: 'mcp' } },
              h(SettingsPageLoading, { activePage: 'mcp', framed: false }),
            ),
          ),
        ),
      );
      expect(host.querySelectorAll('.weq-settings-body')).toHaveLength(1);
      const innerReset = host.querySelector<HTMLButtonElement>('[aria-label="恢复本页默认设置"]');
      expect(innerReset).not.toBeNull();
      expect(innerReset!.disabled).toBe(false);
      expect(innerReset!.getAttribute('aria-disabled')).toBeNull();
    } finally {
      act(() => root.unmount());
      queryClient.clear();
      host.remove();
    }
  });

  it.each([false, true])(
    '全部设置页在加载占位与正文渲染后的页首结构一致（beforeLogin=%s）',
    (beforeLogin) => {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      vi.stubGlobal('localStorage', new Storage());
      const { view: previousView, openedUin: previousUin } = useViewState.getState();
      useViewState.setState({ view: 'main', openedUin: beforeLogin ? null : '10001' });
      const loadingHost = document.createElement('div');
      const loadedHost = document.createElement('div');
      document.body.append(loadingHost, loadedHost);
      const loadingRoot = createRoot(loadingHost);
      const loadedRoot = createRoot(loadedHost);
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      try {
        for (const page of ALL_PAGES) {
          act(() => {
            loadingRoot.render(
              h(
                QueryClientProvider,
                { client: queryClient },
                h(
                  BeforeLoginSettingsContext.Provider,
                  { value: beforeLogin },
                  h(SettingsPageLoading, { activePage: page }),
                ),
              ),
            );
            loadedRoot.render(
              h(
                QueryClientProvider,
                { client: queryClient },
                h(SettingsDialog, {
                  open: true,
                  beforeLogin,
                  initialSection: page,
                  onClose: vi.fn(),
                }),
              ),
            );
          });
          expect(
            readHeaderSnapshot(loadingHost),
            `page=${page}, beforeLogin=${beforeLogin}`,
          ).toEqual(readHeaderSnapshot(loadedHost));
        }
      } finally {
        act(() => {
          loadingRoot.unmount();
          loadedRoot.unmount();
        });
        useViewState.setState({ view: previousView, openedUin: previousUin });
        queryClient.clear();
        loadingHost.remove();
        loadedHost.remove();
      }
    },
    30_000,
  );
});
