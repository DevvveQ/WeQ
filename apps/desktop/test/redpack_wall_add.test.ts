// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedPackSkinWall } from '../src/renderer/src/components/gift/RedPackSkinWall';
import { useToast } from '../src/renderer/src/components/Toast.shared';

const fixture = vi.hoisted(() => ({
  addSkin: vi.fn(async (_input: { skinId: number }) => ({
    ok: true,
    code: 0,
    message: 'success',
  })),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      redpack: {
        catalog: {
          useQuery: () => ({
            data: {
              skins: [
                {
                  id: 2658,
                  name: '生日快乐祝福',
                  variants: ['preview'],
                  jumpText: '',
                  jumpUrl: '',
                },
              ],
              total: 1,
              generatedAt: 0,
            },
            isInitialLoading: false,
            error: null,
            refetch: vi.fn(),
          }),
        },
        add: {
          useMutation: () => ({ mutateAsync: fixture.addSkin, isLoading: false }),
        },
      },
    },
  },
  client: {},
}));

const cleanups: (() => void)[] = [];

beforeEach(() => {
  fixture.addSkin.mockReset();
  fixture.addSkin.mockResolvedValue({ ok: true, code: 0, message: 'success' });
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function mountWall() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(h(RedPackSkinWall)));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

describe('RedPackSkinWall 添加到账号', () => {
  it('点击卡片的添加按钮调用接口，失败时 toast 展示服务端原因', async () => {
    fixture.addSkin.mockResolvedValueOnce({
      ok: false,
      code: 1021,
      message: 'paid skin must be purchased',
    });
    const host = mountWall();
    const addButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="添加 生日快乐祝福 到账号"]',
    );
    expect(addButton).not.toBeNull();
    // 添加按钮是卡片的兄弟节点，不嵌套在查看封面的按钮里。
    expect(addButton?.closest('.weq-redpack-wall-card')).toBeNull();

    await act(async () => {
      addButton!.click();
    });
    expect(fixture.addSkin).toHaveBeenCalledWith({ skinId: 2658 });
    const failed = useToast.getState().toasts.at(-1);
    expect(failed?.tone).toBe('error');
    expect(failed?.title).toContain('生日快乐祝福');
    expect(failed?.detail).toBe('paid skin must be purchased');

    await act(async () => {
      addButton!.click();
    });
    expect(useToast.getState().toasts.at(-1)?.tone).toBe('success');
    expect(addButton?.disabled).toBe(true);
    expect(addButton?.getAttribute('aria-label')).toBe('生日快乐祝福 已添加到账号');
  });
});
