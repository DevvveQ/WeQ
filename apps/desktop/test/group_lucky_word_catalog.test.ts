// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { GroupLuckyWordDialog } from '../src/renderer/src/components/GroupLuckyWordDialog';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import { RenderDocumentContext } from '../src/renderer/src/lib/renderDocument';

const state = vi.hoisted(() => {
  const toast = { push: vi.fn() };
  const utils = {
    account: { qqActions: { luckyWordList: { invalidate: vi.fn() } } },
  };
  return {
    binding: null as { expectedAccountUin: string; expectedAccountConfigId: string } | null,
    available: true,
    toast,
    utils,
    list: vi.fn(),
    equip: vi.fn(),
    draw: vi.fn(),
    setting: vi.fn(),
  };
});
vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    binding: state.binding,
    available: state.available,
    availabilityPending: false,
  }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      qqActions: {
        luckyWordList: { query: state.list },
        luckyWordEquip: { mutate: state.equip },
        luckyWordDraw: { mutate: state.draw },
        luckyWordSetting: { mutate: state.setting },
      },
    },
  },
  trpc: { useUtils: () => state.utils },
}));
vi.mock('../src/renderer/src/components/Toast.shared', () => ({ useToastApi: () => state.toast }));
vi.mock('../src/renderer/src/components/ProfileDetailSurface', () => ({
  ProfileDetailSurface: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/lib/resourceUrl', () => ({
  resourceUrl: (url: string) => url,
  dressUrl: (url: string) => url,
}));

beforeEach(() => {
  state.binding = null;
  state.available = true;
  useDialog.getState().close();
  vi.resetAllMocks();
});

it('离线浏览本地目录，按主段切换预览并在换词时重置进度', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const click = (label: string) => {
    const button = Array.from(host.querySelectorAll('button')).find(
      (node) => node.textContent === label,
    );
    if (!button) throw new Error(`缺少按钮 ${label}`);
    act(() => button.click());
  };
  const preview = () => host.querySelector<HTMLImageElement>('.weq-lucky-word-card img')?.src;
  const stages = () =>
    Array.from(host.querySelectorAll('.weq-lucky-word-index button'), (node) => node.textContent);
  try {
    act(() =>
      root.render(
        createElement(GroupLuckyWordDialog, {
          groupCode: '1',
          groupName: '测试群',
          onClose: vi.fn(),
        }),
      ),
    );
    click('全部幸运字符');
    click('#2');
    expect(stages()).toEqual(['0', '1', '2']);
    expect(preview()).toContain('/item/2/pic-2.png');
    click('0');
    expect(preview()).toContain('/item/2/pic-0.png');
    click('#1');
    expect(stages()).toHaveLength(9);
    expect(preview()).toContain('/item/1/pic-8.png');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('首次读取失败只显示面板错误，已有快照的后台刷新失败才提示 Toast', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  state.list.mockRejectedValueOnce(new Error('合成首次读取失败'));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  try {
    await act(async () => {
      root.render(
        createElement(GroupLuckyWordDialog, {
          groupCode: '12345',
          groupName: '测试群',
          onClose: vi.fn(),
        }),
      );
    });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('合成首次读取失败');
    expect(state.toast.push).not.toHaveBeenCalled();

    state.list.mockResolvedValueOnce({
      equipped: null,
      words: [],
      nextPos: 0,
      closed: true,
      memberPrivilege: 1,
      canManage: true,
    });
    const retry = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === '重试',
    );
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    await flush();
    expect(host.textContent).toContain('这个群还没有启用群幸运字符');

    state.setting.mockResolvedValueOnce(undefined);
    state.list.mockRejectedValueOnce(new Error('合成后台刷新失败'));
    const enable = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === '启用群幸运字符',
    );
    expect(enable).toBeDefined();
    await act(async () => enable!.click());
    await flush();
    expect(state.toast.push).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        title: '读取群幸运字符失败',
        summary: '合成后台刷新失败',
      }),
    );
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('今日抽取次数用完后给出明确提示并停用抽取，不弹错误 Toast', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  state.list.mockResolvedValue({
    equipped: null,
    words: [
      {
        word: {
          wordId: '25',
          charCount: 6,
          wording: 'elixir',
          desc: '意为灵丹妙药',
          imagePrefix: 'https://tianquan.gtimg.cn/groupluckyword/item',
          mtime: 0,
          chargeType: 0,
        },
        lightUp: {
          litCharCount: 0,
          currentCharChatCount: 0,
          totalChatCount: 0,
          lastChatTime: 0,
          firstChatTime: 0,
          lightUpAllTime: 0,
        },
        lightUpConfigs: [],
      },
    ],
    nextPos: 0,
    closed: false,
    memberPrivilege: 1,
  });
  state.draw.mockResolvedValue({
    word: null,
    chosenUin: '',
    chosenNick: '',
    chosenTime: 0,
    limitReached: true,
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  try {
    await act(async () => {
      root.render(
        createElement(GroupLuckyWordDialog, {
          groupCode: '12345',
          groupName: '测试群',
          onClose: vi.fn(),
        }),
      );
    });
    await flush();
    const draw = host.querySelector<HTMLButtonElement>('.weq-lucky-word-draw')!;
    await act(async () => draw.click());
    await flush();
    expect(state.draw).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('今日抽取次数已用完');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('今日抽取次数已用完');
    expect(host.querySelector<HTMLButtonElement>('.weq-lucky-word-draw')?.disabled).toBe(true);
    expect(state.toast.push).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('普通成员切换默认字符时弹窗提示权限不足，不弹错误 Toast', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.binding = { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' };
  state.list.mockResolvedValue({
    equipped: null,
    words: [
      {
        word: {
          wordId: '25',
          charCount: 6,
          wording: 'elixir',
          desc: '意为灵丹妙药',
          imagePrefix: 'https://tianquan.gtimg.cn/groupluckyword/item',
          mtime: 0,
          chargeType: 0,
        },
        lightUp: {
          litCharCount: 0,
          currentCharChatCount: 0,
          totalChatCount: 0,
          lastChatTime: 0,
          firstChatTime: 0,
          lightUpAllTime: 0,
        },
        lightUpConfigs: [],
      },
    ],
    nextPos: 0,
    closed: false,
    memberPrivilege: 1,
  });
  state.equip.mockRejectedValueOnce(
    Object.assign(new Error('只有群主或管理员才能修改群幸运字符'), {
      data: { code: 'FORBIDDEN' },
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  try {
    await act(async () => {
      root.render(
        createElement(GroupLuckyWordDialog, {
          groupCode: '12345',
          groupName: '测试群',
          onClose: vi.fn(),
        }),
      );
    });
    await flush();
    const equip = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === '设为群默认幸运字符',
    );
    expect(equip).toBeDefined();
    await act(async () => equip!.click());
    await flush();
    expect(state.equip).toHaveBeenCalledOnce();
    expect(useDialog.getState().current).toMatchObject({
      tone: 'info',
      title: '无法修改群幸运字符',
      message: '只有群主或管理员才能修改群幸运字符',
    });
    expect(state.toast.push).not.toHaveBeenCalled();

    useDialog.getState().close();
    expect(useDialog.getState().current).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('独立子窗复用系统标题栏，不再重复页头标题和关闭按钮', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.binding = null;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const popupDocument = document.implementation.createHTMLDocument('独立群幸运字符窗口');
  try {
    act(() =>
      root.render(
        createElement(
          RenderDocumentContext.Provider,
          { value: popupDocument },
          createElement(GroupLuckyWordDialog, {
            embedded: true,
            groupCode: '12345',
            groupName: '测试群',
            onClose: vi.fn(),
          }),
        ),
      ),
    );
    expect(host.querySelector('.weq-lucky-word-page')?.classList.contains('is-detached')).toBe(
      true,
    );
    const toolbar = host.querySelector('.weq-lucky-word-toolbar');
    expect(toolbar?.querySelector('nav.weq-lucky-word-tabs')?.textContent).toContain('群幸运字符');
    expect(toolbar?.querySelector('.weq-lucky-word-draw')?.textContent).toContain('抽取');
    expect(host.querySelector('.weq-lucky-word-header strong')).toBeNull();
    expect(host.querySelector('[aria-label="关闭群幸运字符"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
