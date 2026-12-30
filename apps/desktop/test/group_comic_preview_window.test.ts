import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GroupComic } from '@weq/service';
import { applicationToolPopupOptions } from '../src/main/tool_window';
import { GroupComicPreviewWindowHost } from '../src/renderer/src/components/GroupComicPreviewWindow';
import { useComicPreviewWindow } from '../src/renderer/src/state/comicPreviewWindow';
import { useAppLock } from '../src/renderer/src/state/lock';

const f = vi.hoisted(() => ({
  images: new Map<string, string | null>(),
  query: vi.fn(),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      groupEvents: {
        getComicImage: {
          useQuery: (
            input: { groupId: string; comicId: string },
            options: { enabled: boolean },
          ) => {
            f.query(input, options);
            return {
              data: options.enabled ? (f.images.get(input.comicId) ?? null) : undefined,
              isLoading: false,
              error: null,
            };
          },
        },
      },
    },
  },
}));
vi.mock('../src/renderer/src/components/HoverTooltip', () => ({ HoverTooltip: () => null }));

function comic(id: string, caption: string): GroupComic {
  return {
    id,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    style: 'classic',
    styleLabel: '原版漫画',
    anonymous: false,
    from: 1_700_000_000,
    to: 1_700_000_600,
    sourceEventIds: ['event-1'],
    characters: [],
    panels: [
      {
        eventCode: 'E1',
        characters: [],
        scene: 'group chat',
        action: 'everyone laughs',
        expression: 'happy',
        dialogue: '哈哈',
        caption,
      },
    ],
    drawingPrompt: 'prompt',
    imageFile: `${id}.png`,
    mimeType: 'image/png',
    status: 'ready',
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useComicPreviewWindow.getState().dismiss();
  useAppLock.getState().unlock();
  f.images.clear();
  f.query.mockClear();
});
afterEach(() => {
  useComicPreviewWindow.getState().dismiss();
  useAppLock.getState().unlock();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('只放行登记的漫画预览系统窗口，保留主进程现有权限配置', () => {
  expect(applicationToolPopupOptions('about:blank', 'weq-comic-preview')).toMatchObject({
    title: 'WeQ - 漫画预览',
    width: 1120,
    height: 860,
    minWidth: 760,
    minHeight: 560,
    frame: true,
    webPreferences: {
      preload: undefined,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
  });
  expect(applicationToolPopupOptions('https://example.invalid/', 'weq-comic-preview')).toBeNull();
});

it('预览在新窗口展示图片与分镜，重复打开聚焦原窗并切换内容', async () => {
  const popup = new HappyWindow();
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  const focus = vi.spyOn(popup, 'focus');
  f.images.set('comic-a', 'data:image/png;base64,AAA');
  f.images.set('comic-b', 'data:image/png;base64,BBB');
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(h(GroupComicPreviewWindowHost)));
    await act(async () => {
      useComicPreviewWindow.getState().open({
        groupId: '10001',
        groupName: '测试群',
        comic: comic('comic-a', '第一格'),
      });
    });
    expect(popup.document.querySelector('.weq-comic-preview-window')).not.toBeNull();
    expect(host.querySelector('.weq-comic-preview-window')).toBeNull();
    expect(popup.document.querySelector('.weq-comic-preview-image')?.getAttribute('src')).toBe(
      'data:image/png;base64,AAA',
    );
    expect(popup.document.body.textContent).toContain('测试群');
    expect(popup.document.body.textContent).toContain('第一格');

    await act(async () => {
      useComicPreviewWindow.getState().open({
        groupId: '10001',
        groupName: '测试群',
        comic: comic('comic-b', '第二格'),
      });
    });
    expect(open).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalled();
    expect(popup.document.querySelector('.weq-comic-preview-image')?.getAttribute('src')).toBe(
      'data:image/png;base64,BBB',
    );
    expect(popup.document.body.textContent).not.toContain('第一格');
    expect(popup.document.body.textContent).toContain('第二格');

    await act(async () => {
      useComicPreviewWindow.getState().closeForComic('10001', 'comic-b');
    });
    expect(useComicPreviewWindow.getState().request).toBeNull();
  } finally {
    act(() => root.unmount());
    await Promise.resolve();
    popup.close();
  }
});

it('弹窗不可用时回退为全屏工具页并可关闭', async () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  f.images.set('comic-a', 'data:image/png;base64,AAA');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(h(GroupComicPreviewWindowHost));
      useComicPreviewWindow.getState().open({
        groupId: '10001',
        groupName: '测试群',
        comic: comic('comic-a', '第一格'),
      });
    });
    expect(document.body.querySelector('.weq-comic-preview-window')).not.toBeNull();
    expect(document.body.querySelector('.weq-comic-preview-image')).not.toBeNull();
    const close = document.body.querySelector<HTMLButtonElement>('[aria-label="关闭漫画预览"]');
    expect(close).not.toBeNull();
    act(() => close!.click());
    expect(useComicPreviewWindow.getState().request).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    await Promise.resolve();
  }
});
