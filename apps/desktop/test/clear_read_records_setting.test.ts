import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClearReadRecordsSetting } from '../src/renderer/src/components/settings/ClearReadRecordsSetting';

const state = vi.hoisted(() => ({
  account: { uin: '10001', configId: 'cfg-1' } as { uin: string; configId: string } | null,
  confirm: vi.fn(async () => true),
  clear: vi.fn(async (_input: { expectedAccountUin: string; expectedAccountConfigId: string }) => ({
    cleared: true,
  })),
  invalidateUnread: vi.fn(async () => {}),
}));

vi.mock('../src/renderer/src/lib/dialogUtils', () => ({
  useAppDialog: () => ({ confirm: state.confirm }),
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  function proxy(path = ''): unknown {
    return new Proxy(() => {}, {
      get(_target, key) {
        if (path === '' && key === 'useUtils')
          return () => ({ account: { getUnreadInfos: { invalidate: state.invalidateUnread } } });
        if (key === 'useQuery')
          return () => ({
            data: path === 'account.getAccountConfig' ? state.account : null,
            error: null,
            isLoading: false,
          });
        if (key === 'useMutation')
          return () => ({
            isLoading: false,
            mutateAsync: path === 'account.clearLocalReadRecords' ? state.clear : async () => {},
          });
        return proxy(path ? `${path}.${String(key)}` : String(key));
      },
    });
  }
  return { trpc: proxy() };
});

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.account = { uin: '10001', configId: 'cfg-1' };
  state.confirm.mockReset().mockResolvedValue(true);
  state.clear.mockReset().mockResolvedValue({ cleared: true });
  state.invalidateUnread.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  vi.unstubAllGlobals();
});

function mount(disabled = false) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(h(ClearReadRecordsSetting, { disabled })));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return {
    host,
    button: () => host.querySelector<HTMLButtonElement>('button')!,
  };
}

describe('清除 WeQ 已读记录设置', () => {
  it('取消确认时不调用清除接口', async () => {
    state.confirm.mockResolvedValue(false);
    const f = mount();
    await act(async () => f.button().click());
    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.clear).not.toHaveBeenCalled();
  });

  it('确认后按当前账号清除本地已读记录并刷新未读状态', async () => {
    const f = mount();
    await act(async () => f.button().click());
    expect(state.clear).toHaveBeenCalledWith({
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'cfg-1',
    });
    expect(state.invalidateUnread).toHaveBeenCalledOnce();
    expect(f.host.querySelector('[role="status"]')?.textContent).toBe('已清除');
  });

  it('登录前禁用清除按钮', () => {
    const f = mount(true);
    expect(f.button().disabled).toBe(true);
  });
});
