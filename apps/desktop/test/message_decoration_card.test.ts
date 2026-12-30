import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  developmentTools: false,
  toastPush: vi.fn(),
  copyText: vi.fn(),
  installBubble: vi.fn(),
  installFont: vi.fn(),
  installWidget: vi.fn(),
  invalidate: vi.fn(),
}));

vi.mock('../src/renderer/src/hooks/useDevelopmentDressTools', () => ({
  useDevelopmentDressTools: () => state.developmentTools,
}));

vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToastApi: () => ({ push: state.toastPush }),
}));

vi.mock('../src/renderer/src/im-template/template/clipboard', () => ({
  copyTextToClipboard: (...args: unknown[]) => state.copyText(...args),
}));

vi.mock('../src/renderer/src/components/DecorationSaveControls.shared', () => ({
  useDecorationSave: () => ({ disabled: false, savingKey: null, run: vi.fn(), prompt: null }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      account: {
        dressup: { getState: { invalidate: state.invalidate } },
      },
    }),
    account: {
      dressup: {
        getState: {
          useQuery: () => ({
            isInitialLoading: false,
            data: { manifest: { bubbles: [], fonts: [], widgets: [] } },
          }),
        },
        resolveMsgDecoration: {
          useQuery: () => ({ isInitialLoading: false, data: undefined }),
        },
        installBubble: {
          useMutation: () => ({ isLoading: false, mutateAsync: state.installBubble }),
        },
        installFont: {
          useMutation: () => ({ isLoading: false, mutateAsync: state.installFont }),
        },
        installWidget: {
          useMutation: () => ({ isLoading: false, mutateAsync: state.installWidget }),
        },
      },
    },
  },
}));

import { MessageDecorationCard } from '../src/renderer/src/components/MessageDecorationCard';

describe('MessageDecorationCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.developmentTools = false;
    state.copyText.mockResolvedValue(true);
    state.installBubble.mockResolvedValue({ itemId: 202 });
    state.installFont.mockResolvedValue({ itemId: 101 });
    state.installWidget.mockResolvedValue({ itemId: 303 });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('嵌入模式使用 is-embedded 全宽样式、无多余空标题栏，并自包含空状态', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(MessageDecorationCard, { decoration: null })),
      );
      const card = host.querySelector('section.weq-decoration-card');
      expect(card).not.toBeNull();
      expect(card?.classList.contains('is-embedded')).toBe(true);
      expect(card?.classList.contains('weq-profile-dialog')).toBe(false);
      expect(card?.getAttribute('role')).toBeNull();
      expect(host.querySelector('.weq-decoration-card-titlebar')).toBeNull();
      expect(host.textContent).toContain('此消息未使用装扮');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('独立弹窗保留 dialog 角色与 3 个不重复的 18px 装扮图标，点击 ID 可复制并提示', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement(MessageDecorationCard, {
            decoration: { fontId: 101, bubbleId: 202, widgetId: 303 },
            onClose: () => {},
          }),
        ),
      );
      const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="消息装扮"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.classList.contains('weq-profile-dialog')).toBe(true);
      expect(dialog?.classList.contains('is-embedded')).toBe(false);

      const headerIcons = [...dialog!.querySelectorAll('.weq-decoration-card-header svg')];
      expect(headerIcons).toHaveLength(3);
      expect(new Set(headerIcons.map((icon) => icon.innerHTML)).size).toBe(3);

      const copyBtn = dialog!.querySelector<HTMLButtonElement>(
        'button[aria-label="复制气泡 ID 202"]',
      );
      expect(copyBtn).not.toBeNull();
      await act(async () => copyBtn!.click());
      expect(state.copyText).toHaveBeenCalledWith('202', expect.anything());
      expect(state.toastPush).toHaveBeenCalledWith({
        tone: 'success',
        title: '已复制气泡 ID',
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('添加装扮失败时通过 Toast 反馈错误而非弹窗', async () => {
    state.installFont.mockRejectedValueOnce(new Error('网络不可用'));
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement(MessageDecorationCard, {
            decoration: { fontId: 101, bubbleId: 0, widgetId: 0 },
          }),
        ),
      );
      const addBtn = host.querySelector<HTMLButtonElement>('button[aria-label="添加字体到已装"]');
      expect(addBtn).not.toBeNull();
      await act(async () => addBtn!.click());
      expect(state.toastPush).toHaveBeenCalledWith({
        tone: 'error',
        title: '添加字体失败',
        detail: '网络不可用',
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
