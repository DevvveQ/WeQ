// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedPacketPanel } from '../src/renderer/src/im-template/template/redPacketPanel';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { redPackSkinUrl } from '../src/renderer/src/lib/resourceUrl';

type CatalogResult = {
  data?: {
    skins: Array<{
      id: number;
      name: string;
      variants: string[];
      jumpText: string;
      jumpUrl: string;
    }>;
    total: number;
    generatedAt: number;
  };
  isLoading?: boolean;
  isInitialLoading?: boolean;
  error?: unknown;
  refetch?: ReturnType<typeof vi.fn>;
};

const catalog = vi.hoisted(() => ({
  calls: [] as Array<{ input: unknown; options: unknown }>,
  resolve: (_input: unknown) =>
    ({
      data: undefined,
      isLoading: false,
      isInitialLoading: false,
      error: null,
      refetch: vi.fn(),
    }) as CatalogResult,
}));

const addSkin = vi.hoisted(() => ({
  mutateAsync: vi.fn(async (_input: { skinId: number }) => ({
    ok: true,
    code: 0,
    message: 'success',
  })),
}));

const owned = vi.hoisted(() => ({
  calls: [] as Array<{ input: unknown; options: unknown }>,
  invalidate: vi.fn(async () => {}),
  resolve: () =>
    ({
      data: {
        code: 0,
        currentSkinId: 2658,
        skins: [
          {
            id: 2658,
            name: '生日快乐祝福',
            variants: ['preview'],
            jumpText: '',
            jumpUrl: '',
            validity: '有效期至 2027-01-12',
            expiresAt: 1799739329,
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
      account: { redpack: { owned: { invalidate: owned.invalidate } } },
    }),
    account: {
      redpack: {
        catalog: {
          useQuery: (input: unknown, options: unknown) => {
            catalog.calls.push({ input, options });
            return catalog.resolve(input);
          },
        },
        owned: {
          useQuery: (input: unknown, options: unknown) => {
            owned.calls.push({ input, options });
            return owned.resolve();
          },
        },
        add: {
          useMutation: () => ({ mutateAsync: addSkin.mutateAsync, isLoading: false }),
        },
      },
    },
  },
  client: {},
}));

const SKINS = [
  {
    id: 2658,
    name: '生日快乐祝福',
    variants: ['preview', 'popup', 'background', 'image'],
    jumpText: '',
    jumpUrl: '',
  },
  {
    id: 3001,
    name: '招财进宝',
    variants: ['image'],
    jumpText: '',
    jumpUrl: '',
  },
];

const cleanups: (() => void)[] = [];

beforeEach(() => {
  catalog.calls = [];
  addSkin.mutateAsync.mockReset();
  addSkin.mutateAsync.mockResolvedValue({ ok: true, code: 0, message: 'success' });
  owned.calls = [];
  owned.invalidate.mockClear();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
  catalog.resolve = () => ({
    data: { skins: SKINS, total: SKINS.length, generatedAt: 0 },
    isLoading: false,
    isInitialLoading: false,
    error: null,
    refetch: vi.fn(),
  });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountPanel(props: Partial<Parameters<typeof RedPacketPanel>[0]> = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onSend = vi.fn(async () => {});
  const onClose = vi.fn();
  const baseProps: Parameters<typeof RedPacketPanel>[0] = {
    group: false,
    disabled: false,
    disabledHint: '',
    passwords: [],
    passwordsLoading: false,
    onReloadPasswords: vi.fn(),
    onSend,
    onClose,
    ...props,
  };
  act(() => root.render(h(RedPacketPanel, baseProps)));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, onSend, onClose, baseProps, root };
}

function click(element: Element | null): void {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).click();
  });
}

function openPicker(host: ParentNode): HTMLElement {
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="选择封面"]');
  click(button);
  const sheet = host.querySelector<HTMLElement>('.redpacket-cover-sheet');
  expect(sheet).not.toBeNull();
  return sheet!;
}

function previewImg(host: ParentNode): HTMLImageElement {
  return host.querySelector<HTMLImageElement>('.redpacket-cover-img')!;
}

function selectCover(host: ParentNode, name: string): void {
  openPicker(host);
  const card = host.querySelector<HTMLButtonElement>(`.redpacket-cover-card[aria-label="${name}"]`);
  click(card);
}

describe('RedPacketPanel 封面选择', () => {
  it('点击「选择封面」打开紧凑列表，显示封面名称；选中后预览切换，恢复默认后回到默认封面', () => {
    const { host, onClose } = mountPanel();
    expect(previewImg(host).getAttribute('src')).toContain('redbag-default.svg');
    expect(host.querySelector('.redpacket-cover-current')?.textContent).toBe('默认封面');
    expect(host.querySelector('.redpacket-cover-sheet')).toBeNull();
    expect(
      catalog.calls.every((call) => (call.options as { enabled?: boolean }).enabled === false),
    ).toBe(true);

    openPicker(host);
    expect(
      catalog.calls.some((call) => (call.options as { enabled?: boolean }).enabled === true),
    ).toBe(true);
    const cards = [...host.querySelectorAll<HTMLButtonElement>('.redpacket-cover-card')];
    // 红包封面按 id 降序：新封面在前、旧封面在后。
    expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual([
      '默认封面',
      '招财进宝',
      '生日快乐祝福',
    ]);
    expect(cards[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(cards[1]!.getAttribute('aria-label')).toBe('招财进宝');
    expect(cards[2]!.getAttribute('aria-label')).toBe('生日快乐祝福');
    // 2:3 竖图，alt 用封面名。
    const cardImg = host.querySelector<HTMLImageElement>(
      '.redpacket-cover-card[aria-label="生日快乐祝福"] img',
    );
    expect(cardImg?.getAttribute('alt')).toBe('生日快乐祝福 红包封面');
    expect(cardImg?.getAttribute('src')).toBe(redPackSkinUrl(2658, 'preview'));
    // 第二张只有 image 字段，按优先级回退到 image。
    const fallbackImg = host.querySelector<HTMLImageElement>(
      '.redpacket-cover-card[aria-label="招财进宝"] img',
    );
    expect(fallbackImg?.getAttribute('src')).toBe(redPackSkinUrl(3001, 'image'));

    click(cardImg?.closest('button') ?? null);
    expect(host.querySelector('.redpacket-cover-sheet')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(previewImg(host).getAttribute('src')).toBe(redPackSkinUrl(2658, 'preview'));
    expect(host.querySelector('.redpacket-cover-kind')?.textContent).toBe('等额普通');
    expect(host.querySelector('.redpacket-cover')?.getAttribute('data-cover')).toBe('custom');
    expect(host.querySelector('.redpacket-cover-current')?.textContent).toBe('生日快乐祝福');
    // 封面上的祝福语仍可编辑。
    const textarea = host.querySelector<HTMLTextAreaElement>('.redpacket-cover-input')!;
    expect(textarea.value).toBe('恭喜发财');

    // 再打开时选中态明显，点「恢复默认」回到默认封面。
    openPicker(host);
    expect(
      host
        .querySelector<HTMLButtonElement>('.redpacket-cover-card[aria-label="生日快乐祝福"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(host.querySelector('.redpacket-cover-picker-current')?.textContent).toBe(
      '当前：生日快乐祝福',
    );
    click(host.querySelector<HTMLButtonElement>('.redpacket-cover-reset'));
    expect(host.querySelector('.redpacket-cover-sheet')).toBeNull();
    expect(previewImg(host).getAttribute('src')).toContain('redbag-default.svg');
    expect(host.querySelector('.redpacket-cover')?.getAttribute('data-cover')).toBe('default');
    expect(host.querySelector('.redpacket-cover-current')?.textContent).toBe('默认封面');
  });

  it('切换红包类型时默认封面跟随类型；已选自定义封面则保持自定义', () => {
    const { host } = mountPanel();
    selectCover(host, '生日快乐祝福');

    const passwordButton = [...host.querySelectorAll<HTMLButtonElement>('.redpacket-seg-btn')].find(
      (button) => button.textContent?.includes('拼手气口令'),
    );
    click(passwordButton ?? null);
    expect(previewImg(host).getAttribute('src')).toBe(redPackSkinUrl(2658, 'preview'));
    expect(host.querySelector('.redpacket-cover')?.getAttribute('data-cover')).toBe('custom');

    // 恢复默认后再切类型，默认封面跟着口令类型换成 redbag-password.svg。
    selectCover(host, '默认封面');
    expect(previewImg(host).getAttribute('src')).toContain('redbag-password.svg');
    expect(host.querySelector('.redpacket-cover')?.getAttribute('data-cover')).toBe('default');
  });

  it('封面目录加载中显示骨架，不崩溃', () => {
    catalog.resolve = () => ({
      data: undefined,
      isLoading: true,
      isInitialLoading: true,
      error: null,
      refetch: vi.fn(),
    });
    const { host } = mountPanel();
    openPicker(host);
    expect(host.querySelector('.redpacket-cover-skel')).not.toBeNull();
    expect(host.querySelectorAll('.redpacket-cover-skel').length).toBe(6);
    expect(host.querySelector('[aria-label="正在加载封面"]')).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>('.redpacket-cover-reset')?.disabled).toBe(true);
  });

  it('封面目录出错时显示错误与重试，点击重试调用 refetch', () => {
    const refetch = vi.fn();
    catalog.resolve = () => ({
      data: undefined,
      isLoading: false,
      isInitialLoading: false,
      error: new Error('目录读取失败'),
      refetch,
    });
    const { host } = mountPanel();
    openPicker(host);
    expect(host.querySelector('.redpacket-cover-state')?.textContent).toContain('封面目录读不出来');
    expect(host.querySelector('.redpacket-cover-state')?.textContent).toContain('目录读取失败');
    const retry = [...host.querySelectorAll<HTMLButtonElement>('.redpacket-cover-state-btn')].find(
      (button) => button.textContent?.includes('重试'),
    );
    click(retry ?? null);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('搜索按名称过滤；无匹配时显示空态且仍可选默认封面', () => {
    catalog.resolve = (input) => {
      const keyword = String((input as { keyword?: string } | undefined)?.keyword ?? '');
      const skins = keyword ? SKINS.filter((skin) => skin.name.includes(keyword)) : SKINS;
      return {
        data: { skins, total: SKINS.length, generatedAt: 0 },
        isLoading: false,
        isInitialLoading: false,
        error: null,
        refetch: vi.fn(),
      };
    };
    const { host } = mountPanel();
    openPicker(host);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="搜索封面"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '生日');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      catalog.calls.some((call) => (call.input as { keyword?: string }).keyword === '生日'),
    ).toBe(true);
    expect(host.querySelector('.redpacket-cover-card[aria-label="生日快乐祝福"]')).not.toBeNull();
    expect(host.querySelector('.redpacket-cover-card[aria-label="招财进宝"]')).toBeNull();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '不存在');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('.redpacket-cover-state')?.textContent).toContain('没有匹配的封面');
    // 空态下默认封面卡片仍在，可以一键恢复默认。
    expect(host.querySelector('.redpacket-cover-card[aria-label="默认封面"]')).not.toBeNull();
    click(host.querySelector('.redpacket-cover-card[aria-label="默认封面"]'));
    expect(host.querySelector('.redpacket-cover-sheet')).toBeNull();
    expect(previewImg(host).getAttribute('src')).toContain('redbag-default.svg');
  });

  it('自定义封面图加载失败时自动回退默认封面并标记失效', () => {
    const { host } = mountPanel();
    selectCover(host, '生日快乐祝福');
    expect(previewImg(host).getAttribute('src')).toBe(redPackSkinUrl(2658, 'preview'));

    act(() => {
      previewImg(host).dispatchEvent(new MouseEvent('error'));
    });
    const img = previewImg(host);
    expect(img.getAttribute('src')).toContain('redbag-default.svg');
    expect(host.querySelector('.redpacket-cover')?.getAttribute('data-cover')).toBe('default');
    const current = host.querySelector('.redpacket-cover-current')!;
    expect(current.textContent).toContain('生日快乐祝福');
    expect(current.textContent).toContain('加载失败');
    expect(current.classList.contains('is-broken')).toBe(true);

    // 重新选同一张封面会给图一次重试机会。
    selectCover(host, '生日快乐祝福');
    expect(previewImg(host).getAttribute('src')).toBe(redPackSkinUrl(2658, 'preview'));
    expect(host.querySelector('.redpacket-cover-current')?.textContent).toBe('生日快乐祝福');
  });

  it('封面卡片支持添加到账号，业务失败时用 toast 展示服务端原因', async () => {
    addSkin.mutateAsync.mockResolvedValueOnce({
      ok: false,
      code: 1021,
      message: 'paid skin must be purchased',
    });
    const { host } = mountPanel();
    openPicker(host);
    expect(host.querySelector('button[aria-label="添加 默认封面 到账号"]')).toBeNull();
    const addButton = host
      .querySelector<HTMLButtonElement>('.redpacket-cover-card[aria-label="生日快乐祝福"]')
      ?.parentElement?.querySelector<HTMLButtonElement>('.redpacket-cover-card-add');
    expect(addButton?.getAttribute('aria-label')).toBe('添加 生日快乐祝福 到账号');
    await act(async () => {
      addButton!.click();
    });
    expect(addSkin.mutateAsync).toHaveBeenCalledWith({ skinId: 2658 });
    const failed = useToast.getState().toasts.at(-1);
    expect(failed?.tone).toBe('error');
    expect(failed?.title).toContain('生日快乐祝福');
    expect(failed?.detail).toBe('paid skin must be purchased');
    // 添加失败不关闭选择层。
    expect(host.querySelector('.redpacket-cover-sheet')).not.toBeNull();

    await act(async () => {
      addButton!.click();
    });
    const succeeded = useToast.getState().toasts.at(-1);
    expect(succeeded?.tone).toBe('success');
    expect(addButton?.disabled).toBe(true);
    expect(addButton?.getAttribute('aria-label')).toBe('生日快乐祝福 已添加到账号');
    expect(owned.invalidate).toHaveBeenCalledTimes(1);
  });

  it('点击「我的封面」切换查看已拥有的封面，再点返回全部', () => {
    const { host } = mountPanel();
    openPicker(host);
    const toggle = host.querySelector<HTMLButtonElement>('.redpacket-cover-scope');
    expect(toggle?.textContent).toContain('我的封面');
    expect(host.querySelector('.redpacket-cover-card-add')).not.toBeNull();

    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');
    expect(
      owned.calls.some((call) => (call.options as { enabled?: boolean }).enabled === true),
    ).toBe(true);
    expect(host.querySelector('.redpacket-cover-card[aria-label="生日快乐祝福"]')).not.toBeNull();
    // 已拥有列表不再显示卡片添加按钮。
    expect(host.querySelector('.redpacket-cover-card-add')).toBeNull();

    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('.redpacket-cover-card-add')).not.toBeNull();
  });

  it('关闭按钮 / 点外部 / Escape 都只关选择界面，Escape 不穿透到 document', () => {
    const { host, onClose } = mountPanel();

    // 关闭按钮
    openPicker(host);
    click(host.querySelector('button[aria-label="关闭选择封面"]'));
    expect(host.querySelector('.redpacket-cover-sheet')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 点弹层外部（遮罩本身）
    openPicker(host);
    const layer = host.querySelector<HTMLElement>('.redpacket-cover-layer')!;
    act(() => {
      layer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(host.querySelector('.redpacket-cover-sheet')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 点选择界面内部不关
    openPicker(host);
    act(() => {
      host
        .querySelector('.redpacket-cover-picker-head')!
        .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(host.querySelector('.redpacket-cover-sheet')).not.toBeNull();

    // Escape 关选择界面，且被捕获阶段拦住，不会冒到 document。
    const docKeydown = vi.fn();
    document.addEventListener('keydown', docKeydown);
    try {
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
    } finally {
      document.removeEventListener('keydown', docKeydown);
    }
    expect(host.querySelector('.redpacket-cover-sheet')).toBeNull();
    expect(docKeydown).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
