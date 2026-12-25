import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QqMarkdown } from '../src/renderer/src/components/QqMarkdownContent';
import { QqArk } from '../src/renderer/src/components/ark/QqArk';
import { QqDynamic } from '../src/renderer/src/components/QqDynamic';
import {
  closeMediaPreview,
  usePreviews,
} from '../src/renderer/src/components/mediaPreviewStore.shared';

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (): unknown =>
    new Proxy(() => proxy(), {
      get: (_target, key) =>
        key === 'query'
          ? vi.fn().mockResolvedValue(null)
          : key === 'useQuery'
            ? () => ({ data: undefined })
            : key === 'useMutation'
              ? () => ({ mutate: vi.fn(), isLoading: false })
              : proxy(),
    });
  return { trpc: proxy(), client: proxy() };
});

afterEach(() => {
  closeMediaPreview(document);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('富文本 Markdown 图片与卡片配图点击预览', () => {
  it('Markdown 多图点击打开画廊预览并排除 <=28px 的行内头像与小徽章', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const text = [
      '![img#18px #18px](https://example.invalid/at-avatar.png) 提及了你',
      '',
      '![徽章#28px #28px](https://example.invalid/badge.png)',
      '',
      '![封面一#900px #383px](https://example.invalid/cover-1.png)',
      '',
      '![封面二](https://example.invalid/cover-2.png)',
      '',
      '![小图无标注](https://example.invalid/natural-small.png)',
    ].join('\n');
    try {
      await act(async () => {
        root.render(h(QqMarkdown, { text, bot: true }));
      });
      const images = [...host.querySelectorAll<HTMLImageElement>('img')];
      expect(images).toHaveLength(5);

      const avatarImg = images[0]!;
      const badgeImg = images[1]!;
      const cover1 = images[2]!;
      const cover2 = images[3]!;
      const naturalSmall = images[4]!;

      // <= 28px 的尺寸提示图片不进入画廊，点击也不触发预览
      expect(avatarImg.getAttribute('role')).toBeNull();
      expect(badgeImg.getAttribute('role')).toBeNull();
      await act(async () => {
        avatarImg.click();
        badgeImg.click();
      });
      expect(usePreviews.getState().sessions.get(document)).toBeUndefined();

      // 加载后自然尺寸 <= 28x28 的无标注小图也会退出画廊与预览
      Object.defineProperty(naturalSmall, 'naturalWidth', { value: 24, configurable: true });
      Object.defineProperty(naturalSmall, 'naturalHeight', { value: 24, configurable: true });
      await act(async () => {
        naturalSmall.dispatchEvent(new Event('load'));
      });
      expect(naturalSmall.getAttribute('role')).toBeNull();
      await act(async () => {
        naturalSmall.click();
      });
      expect(usePreviews.getState().sessions.get(document)).toBeUndefined();

      // 点击第二张大图打开完整画廊并定位到第 2 项
      expect(cover1.getAttribute('role')).toBe('button');
      expect(cover2.getAttribute('role')).toBe('button');
      await act(async () => {
        cover2.click();
      });
      const session = usePreviews.getState().sessions.get(document);
      expect(session).toBeDefined();
      expect(session?.items.map((item) => item.src)).toEqual([
        'https://example.invalid/cover-1.png',
        'https://example.invalid/cover-2.png',
      ]);
      expect(session?.items[0]?.title).toBe('封面一');
      expect(session?.items[1]?.title).toBe('封面二');
      expect(session?.initialIndex).toBe(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('无外链 Ark 卡片配图支持点击预览，有外链卡片保持原跳转不冲突', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    const cardWithoutLink = {
      app: 'com.tencent.structmsg',
      view: 'news',
      prompt: '[卡片]',
      meta: {
        news: {
          title: '纯展示配图卡片',
          desc: '无外链说明',
          preview: 'https://example.invalid/ark-no-link.png',
          tag: '示例来源',
        },
      },
    };
    const cardWithLink = {
      app: 'com.tencent.structmsg',
      view: 'news',
      prompt: '[卡片]',
      meta: {
        news: {
          title: '带外链卡片',
          desc: '点击跳转外链',
          preview: 'https://example.invalid/ark-with-link.png',
          jumpUrl: 'https://example.invalid/article',
          tag: '示例来源',
        },
      },
    };

    try {
      await act(async () => {
        root.render(
          h(
            'div',
            null,
            h('section', { id: 'plain-ark' }, h(QqArk, { arkData: cardWithoutLink })),
            h('section', { id: 'linked-ark' }, h(QqArk, { arkData: cardWithLink })),
          ),
        );
      });

      const plainImg = host.querySelector<HTMLImageElement>(
        '#plain-ark img.weq-ark-preview-small',
      )!;
      expect(plainImg).toBeTruthy();
      expect(plainImg.getAttribute('role')).toBe('button');
      await act(async () => {
        plainImg.click();
      });
      const session = usePreviews.getState().sessions.get(document);
      expect(session?.items).toHaveLength(1);
      expect(session?.items[0]?.src).toContain('ark-no-link.png');
      expect(openSpy).not.toHaveBeenCalled();

      closeMediaPreview(document);

      const linkedImg = host.querySelector<HTMLImageElement>(
        '#linked-ark img.weq-ark-preview-small',
      )!;
      expect(linkedImg).toBeTruthy();
      expect(linkedImg.getAttribute('role')).toBeNull();
      await act(async () => {
        linkedImg.click();
      });
      expect(usePreviews.getState().sessions.get(document)).toBeUndefined();
      expect(openSpy).toHaveBeenCalledWith('https://example.invalid/article', '_blank');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('无外链 QQ 动态封面支持点击预览，有外链动态保持跳转不冲突', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          h(
            'div',
            null,
            h(
              'section',
              { id: 'plain-dynamic' },
              h(QqDynamic, {
                dynamicType: 2,
                desc: { mainDesc: '好友说说' },
                coverUrl: 'https://example.invalid/dynamic-no-link.png',
              }),
            ),
            h(
              'section',
              { id: 'linked-dynamic' },
              h(QqDynamic, {
                dynamicType: 2,
                desc: { mainDesc: '带外链动态' },
                coverUrl: 'https://example.invalid/dynamic-with-link.png',
                meta: JSON.stringify({ jumpUrl: 'https://example.invalid/qzone' }),
              }),
            ),
          ),
        );
      });

      const plainCover = host.querySelector<HTMLImageElement>(
        '#plain-dynamic img.weq-dynamic-cover',
      )!;
      expect(plainCover.getAttribute('role')).toBe('button');
      await act(async () => {
        plainCover.click();
      });
      const session = usePreviews.getState().sessions.get(document);
      expect(session?.items).toHaveLength(1);
      expect(session?.items[0]?.src).toContain('dynamic-no-link.png');
      expect(openSpy).not.toHaveBeenCalled();

      closeMediaPreview(document);

      const linkedCover = host.querySelector<HTMLImageElement>(
        '#linked-dynamic img.weq-dynamic-cover',
      )!;
      expect(linkedCover.getAttribute('role')).toBeNull();
      await act(async () => {
        linkedCover.click();
      });
      expect(usePreviews.getState().sessions.get(document)).toBeUndefined();
      expect(openSpy).toHaveBeenCalledWith('https://example.invalid/qzone', '_blank');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
