import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { QqCapabilityMode } from '@weq/service/qq-capability-mode';
import { ProfileDecorationsSettings } from '../src/renderer/src/components/settings/ProfileDecorationsSettings';
import { BeforeLoginSettingsContext } from '../src/renderer/src/components/settings/controls.shared';
import { useViewState } from '../src/renderer/src/state/view';

const mock = vi.hoisted(() => ({
  settings: {
    qqCapabilityMode: 'complete' as QqCapabilityMode,
    ptLoginCredentialsEnabled: false,
    profileDecorationsAutoRefresh: false,
  },
  setAutoRefresh: vi.fn(),
  syncNow: vi.fn(),
  invalidated: [] as string[],
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) => {
        if (key === 'useUtils') return () => proxy(['utils']);
        if (key === 'invalidate') {
          return async () => {
            mock.invalidated.push(path.slice(1).join('.'));
          };
        }
        if (key === 'useQuery') {
          return () => ({
            data: { ...mock.settings },
            isLoading: false,
            isError: false,
          });
        }
        if (key === 'useMutation') {
          return (options?: { onSuccess?: () => unknown }) => {
            const method = path.at(-1);
            return {
              isLoading: false,
              isError: false,
              mutate: (input?: { enabled: boolean }) => {
                if (method === 'setProfileDecorationsAutoRefresh' && input) {
                  mock.setAutoRefresh(input);
                  mock.settings.profileDecorationsAutoRefresh = input.enabled;
                  void options?.onSuccess?.();
                }
              },
              mutateAsync: () => mock.syncNow(),
            };
          };
        }
        return proxy([...path, String(key)]);
      },
    });
  return { trpc: proxy() };
});

let cleanup = () => {};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mock.settings = {
    qqCapabilityMode: 'complete',
    ptLoginCredentialsEnabled: false,
    profileDecorationsAutoRefresh: false,
  };
  mock.setAutoRefresh.mockReset();
  mock.syncNow.mockReset();
  mock.invalidated = [];
  useViewState.setState({ view: 'main', openedUin: '10001' });
});

afterEach(() => {
  cleanup();
  cleanup = () => {};
  vi.unstubAllGlobals();
});

function mount(beforeLogin = false) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = () =>
    act(() =>
      root.render(
        h(
          BeforeLoginSettingsContext.Provider,
          { value: beforeLogin },
          h(ProfileDecorationsSettings),
        ),
      ),
    );
  render();
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  return { host, render };
}

it.each(['local', 'complete'] as const)(
  '资源加载页中的自动更新装扮和会员徽章独立于 %s 能力档位',
  (mode) => {
    mock.settings.qqCapabilityMode = mode;
    const { host, render } = mount();
    const switcher = () =>
      host.querySelector<HTMLButtonElement>(
        '[data-setting-id="profile-decorations-auto-refresh"] [role="switch"]',
      )!;
    expect(switcher().getAttribute('aria-checked')).toBe('false');
    act(() => switcher().click());
    render();
    expect(mock.setAutoRefresh).toHaveBeenLastCalledWith({ enabled: true });
    expect(switcher().getAttribute('aria-checked')).toBe('true');
    act(() => switcher().click());
    render();
    expect(mock.setAutoRefresh).toHaveBeenLastCalledWith({ enabled: false });
    expect(switcher().getAttribute('aria-checked')).toBe('false');
  },
);

it('关闭自动更新时可按当前在线权限手动同步，并刷新装扮与会员缓存', async () => {
  mock.settings.qqCapabilityMode = 'local';
  mock.settings.ptLoginCredentialsEnabled = false;
  const { host, render } = mount();
  const button = () =>
    host.querySelector<HTMLButtonElement>(
      '[data-setting-id="profile-decorations-sync-now"] button',
    )!;
  expect(button().disabled).toBe(true);

  mock.settings.ptLoginCredentialsEnabled = true;
  render();
  expect(button().disabled).toBe(false);

  mock.syncNow.mockResolvedValueOnce({
    homeDressUpdated: true,
    vipUpdated: true,
    homeDressSkipped: false,
  });
  await act(async () => {
    button().click();
  });
  expect(mock.syncNow).toHaveBeenCalledTimes(1);
  expect(mock.invalidated).toEqual(
    expect.arrayContaining([
      'account.getHomeDress',
      'account.getSelfVip',
      'account.dressup.getState',
    ]),
  );
  expect(host.textContent).toContain('已同步本人装扮和会员徽章。');

  mock.syncNow.mockResolvedValueOnce({
    homeDressUpdated: false,
    vipUpdated: false,
    homeDressSkipped: false,
  });
  await act(async () => {
    button().click();
  });
  expect(host.textContent).toContain('暂未能同步');
});

it('未打开账号时不显示手动同步按钮', () => {
  useViewState.setState({ view: 'bootstrap', openedUin: null });
  const { host } = mount(true);
  expect(host.querySelector('[data-setting-id="profile-decorations-sync-now"]')).toBeNull();
});
