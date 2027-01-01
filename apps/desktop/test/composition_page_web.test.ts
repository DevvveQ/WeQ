import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';

vi.mock('../src/renderer/src/lib/target.shared', () => ({
  IS_WEB: true,
  IS_ELECTRON: false,
  IS_MAC: false,
  shellBridge: () => undefined,
}));

vi.mock('../src/renderer/src/hooks/useMobileWebViewport', () => ({
  useMobileWebLayout: () => true,
}));

vi.mock('../src/renderer/src/trpc/client', async () => {
  const { useState } = await import('react');
  const query = (name: string) => {
    if (name === 'getAccountConfig') return { uin: '10001', configId: 'web-account' };
    if (name === 'archiveList') return [];
    if (name === 'workspaceDrafts') return { current: [], legacy: [], versions: {} };
    return undefined;
  };
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        const name = path.at(-1)!;
        if (key === 'useQuery')
          return () => {
            const [, refresh] = useState(0);
            return {
              data: query(name),
              isLoading: false,
              isFetching: false,
              isError: false,
              refetch: async () => {
                refresh((value) => value + 1);
                return { data: query(name) };
              },
            };
          };
        if (key === 'mutate') return async () => undefined;
        return proxy([...path, String(key)]);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

import { CompositionWorkspace } from '../src/renderer/src/components/mergeForward/CompositionWorkspace';

const self = { uid: 'u_web', uin: '10001', name: '网页端作者' };

beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('合成聊天记录独立页（Web / 移动端形态）', () => {
  it('Web 与移动端主壳独立页不显示桌面端弹出独立窗按钮，也不额外套用弹窗或 WorkspacePage 外壳', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          createElement(CompositionWorkspace, {
            presentation: 'page',
            onClose: vi.fn(),
            onPopOut: vi.fn(),
            self,
            targets: [],
            sendAvailable: false,
            onForward: vi.fn(),
            onSend: vi.fn(),
          }),
        ),
      );
      const workspace = host.querySelector<HTMLElement>('.weq-composition-workspace');
      expect(workspace).not.toBeNull();
      expect(workspace?.classList.contains('is-page')).toBe(true);
      expect(workspace?.classList.contains('is-fallback')).toBe(false);
      // 不套 WorkspacePage 覆盖层，直接融入主壳内容区
      expect(host.querySelector('.weq-workspace-page')).toBeNull();
      expect(host.querySelector('.weq-page-head')).not.toBeNull();
      // Web 端不显示「弹出独立窗口」和强行关闭按钮
      expect(host.querySelector('[aria-label="弹出独立窗口"]')).toBeNull();
      expect(host.querySelector('[aria-label="打开独立窗口"]')).toBeNull();
      expect(host.querySelector('[aria-label="关闭合成窗口"]')).toBeNull();
      expect(host.querySelector('.weq-page-close')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
