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
  invalidateOwned: vi.fn(async () => {}),
  ownedCalls: [] as Array<{ input: unknown; options: unknown }>,
  ownedResolve: () =>
    ({
      data: {
        code: 0,
        currentSkinId: 2690,
        skins: [
          {
            id: 2690,
            name: '陪在身边',
            variants: ['preview'],
            jumpText: '',
            jumpUrl: '',
            validity: '有效期至 2027-03-26',
            expiresAt: 1806055926,
            active: 1,
          },
        ],
      },
      isLoading: false,
      isInitialLoading: false,
      error: null,
      refetch: vi.fn(),
    }) as unknown,
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      account: { redpack: { owned: { invalidate: fixture.invalidateOwned } } },
    }),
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
        owned: {
          useQuery: (input: unknown, options: unknown) => {
            fixture.ownedCalls.push({ input, options });
            return fixture.ownedResolve();
          },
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
  fixture.invalidateOwned.mockClear();
  fixture.ownedCalls = [];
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
    expect(fixture.invalidateOwned).toHaveBeenCalledTimes(1);
  });

  it('点击「我的封面」切换到已拥有列表，再点返回全部封面', () => {
    const host = mountWall();
    const toggle = host.querySelector<HTMLButtonElement>('.weq-redpack-wall-scope');
    expect(toggle?.textContent).toContain('我的封面');
    expect(host.textContent).toContain('生日快乐祝福');
    expect(host.textContent).not.toContain('陪在身边');

    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).toContain('陪在身边');
    expect(host.textContent).toContain('有效期至 2027-03-26');
    expect(host.textContent).not.toContain('生日快乐祝福');
    // 已拥有的列表不再显示添加按钮。
    expect(host.querySelector('.weq-redpack-wall-add')).toBeNull();
    expect(
      fixture.ownedCalls.some((call) => (call.options as { enabled?: boolean }).enabled === true),
    ).toBe(true);

    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(host.textContent).toContain('生日快乐祝福');
    expect(host.querySelector('.weq-redpack-wall-add')).not.toBeNull();
  });
});
