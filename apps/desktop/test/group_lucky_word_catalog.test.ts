// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { GroupLuckyWordDialog } from '../src/renderer/src/components/GroupLuckyWordDialog';

vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({ binding: null }),
}));
vi.mock('../src/renderer/src/trpc/client', () => ({ trpc: { useUtils: () => ({}) } }));
vi.mock('../src/renderer/src/components/Toast.shared', () => ({ useToastApi: () => ({}) }));
vi.mock('../src/renderer/src/components/ProfileDetailSurface', () => ({
  ProfileDetailSurface: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../src/renderer/src/lib/resourceUrl', () => ({
  resourceUrl: (url: string) => url,
  dressUrl: (url: string) => url,
}));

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
    click('全部幸运词');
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
