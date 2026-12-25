import { act, createElement as h, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationEntryTransition } from '../src/renderer/src/im-template/template/conversationEntryTransition';
import { ShimmerImage } from '../src/renderer/src/components/ShimmerImage';
import { CardPreviewImage } from '../src/renderer/src/components/CardPreviewImage';
import { DeferredSurfaceLoading } from '../src/renderer/src/components/DeferredSurfaceLoading';
import {
  WorkspaceContent,
  WorkspacePage,
  WorkspacePages,
} from '../src/renderer/src/components/WorkspacePages';
import { useTabPanelMotion } from '../src/renderer/src/hooks/useTabPanelMotion';
import { QqAvatar } from '../src/renderer/src/components/QqAvatar';

const rendererRoot = resolve(import.meta.dirname, '../src/renderer/src');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('加载完毕后防闪烁回归验证', () => {
  it('ConversationEntryTransition 首次挂载无旧快照时不把消息区从透明闪入', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const animate = vi.fn(() => ({
      finished: Promise.resolve(),
      cancel: vi.fn(),
    }));
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const scrollRef = createRef<HTMLDivElement>();
    const contentRef = createRef<HTMLDivElement>();
    try {
      act(() =>
        root.render(
          h(
            ConversationEntryTransition,
            { scope: 'conv-1', active: true, waiting: false, scrollRef, contentRef },
            h(
              'div',
              {
                ref: (node: HTMLDivElement | null) => {
                  scrollRef.current = node;
                  if (node) {
                    Object.defineProperty(node, 'clientHeight', { value: 600, configurable: true });
                    node.animate = animate as unknown as HTMLElement['animate'];
                  }
                },
              },
              h('div', { ref: contentRef }, '已加载消息'),
            ),
          ),
        ),
      );
      expect(animate).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('ShimmerImage 托管缩图首次取得 blob 时复用同一 img 节点，且加载与失败态正确区分 data-pending', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const observed: Element[] = [];
    let notify = (_visible: boolean) => {};
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe(target: Element) {
          observed.push(target);
        }
        disconnect() {}
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          notify = (isIntersecting) => callback([{ isIntersecting }]);
        }
      },
    );
    const fetchGate = Promise.withResolvers<Response>();
    const fetchImage = vi
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(() => fetchGate.promise);
    vi.stubGlobal('fetch', fetchImage);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          h(ShimmerImage, {
            src: '/_media/pic?v=thumb',
            suspendOffscreen: true,
            abortableThumbnail: true,
          }),
        ),
      );
      expect(host.querySelector('.weq-image-placeholder')?.hasAttribute('data-pending')).toBe(
        false,
      );
      await act(async () => notify(true));
      const activeImg = host.querySelector('img')!;
      const observedBeforeBlob = observed.length;
      expect(host.querySelector('.weq-image-placeholder')?.hasAttribute('data-pending')).toBe(true);

      await act(async () => {
        fetchGate.resolve(
          new Response(new Blob(['img'], { type: 'image/png' }), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
        );
      });
      expect(host.querySelector('img')).toBe(activeImg);
      expect(observed).toHaveLength(observedBeforeBlob);
      expect(activeImg.getAttribute('src')).toMatch(/^blob:/);

      act(() => activeImg.dispatchEvent(new Event('error')));
      expect(host.querySelector('.weq-image-placeholder')?.hasAttribute('data-pending')).toBe(
        false,
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('CardPreviewImage 命中同步 complete 缓存图时首帧解除 hidden', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const completeDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    const widthDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth');
    Object.defineProperty(HTMLImageElement.prototype, 'complete', {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
      configurable: true,
      get: () => 200,
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(h(CardPreviewImage, { src: '/cached-card.png', className: 'test-card-image' })),
      );
      const img = host.querySelector('img')!;
      expect(img.style.visibility).not.toBe('hidden');
    } finally {
      act(() => root.unmount());
      host.remove();
      if (completeDesc) Object.defineProperty(HTMLImageElement.prototype, 'complete', completeDesc);
      if (widthDesc) Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', widthDesc);
    }
  });

  it('侧栏滑入只随宿主打开播放一次，占位替换为正文时不重复滑入；浮层占位关闭入场动效', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const animate = vi.fn(() => ({
      finished: Promise.resolve(),
      cancel: vi.fn(),
    }));
    const protoAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animate as unknown as HTMLElement['animate'];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const renderWorkspace = (child: ReturnType<typeof h> | null) =>
      act(() =>
        root.render(
          h(
            WorkspacePages,
            { navigationKey: 'conv-1' },
            h(WorkspaceContent, null, h('div', null, '主区')),
            child,
          ),
        ),
      );
    try {
      renderWorkspace(null);
      expect(animate).not.toHaveBeenCalled();

      // 打开懒加载侧栏占位：宿主滑入一次
      renderWorkspace(
        h(DeferredSurfaceLoading, { title: '群相册', presentation: 'sidecar', onClose: () => {} }),
      );
      expect(animate).toHaveBeenCalledTimes(1);

      // 占位替换为真实侧栏正文：宿主已打开，不再重播滑入
      renderWorkspace(
        h(WorkspacePage, { title: '群相册', placement: 'sidecar' }, h('div', null, '真实正文')),
      );
      expect(animate).toHaveBeenCalledTimes(1);

      // 弹窗/浮窗占位关闭入场动画，避免加载完正文挂载时二次弹入
      act(() =>
        root.render(
          h(DeferredSurfaceLoading, {
            title: '工具弹窗',
            presentation: 'modal',
            onClose: () => {},
          }),
        ),
      );
      const modal = document.body.querySelector('.weq-modal')!;
      expect(modal.classList.contains('weq-anim-pop')).toBe(false);
      expect(modal.closest('.weq-dialog-layer')?.hasAttribute('data-weq-surface-motion')).toBe(
        false,
      );
    } finally {
      act(() => root.unmount());
      host.remove();
      HTMLElement.prototype.animate = protoAnimate;
    }
  });

  it('useTabPanelMotion 在初始空 tab 异步就绪时不播淡入，真实切换 tab 才过渡', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const animate = vi.fn(() => ({
      finished: Promise.resolve(),
      cancel: vi.fn(),
    }));
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    function Harness({ tab }: { tab: string }) {
      const { panel } = useTabPanelMotion(tab);
      return h('div', {
        ref: (node: HTMLDivElement | null) => {
          panel.current = node;
          if (node) node.animate = animate as unknown as HTMLElement['animate'];
        },
      });
    }
    try {
      act(() => root.render(h(Harness, { tab: '' })));
      act(() => root.render(h(Harness, { tab: 'first' })));
      expect(animate).not.toHaveBeenCalled();
      act(() => root.render(h(Harness, { tab: 'second' })));
      expect(animate).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('QqAvatar 在 120ms 内不先闪 is-pending 扫光，超时未完成再显示', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(QqAvatar, { url: '/slow-avatar.png', size: 40 })));
      const img = host.querySelector('img')!;
      expect(img.classList.contains('is-pending')).toBe(false);
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(img.classList.contains('is-pending')).toBe(true);
      act(() => img.dispatchEvent(new Event('load')));
      expect(img.classList.contains('is-pending')).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('关键样式不保留撤掉占位后把图片/正文重新拉回透明的闪烁规则', () => {
    const read = (rel: string) => readFileSync(resolve(rendererRoot, rel), 'utf8');
    expect(read('im-template/styles/sidebar.css')).not.toMatch(
      /\.avatar img\s*\{[^}]*transition:\s*opacity/,
    );
    expect(read('styles/index.css')).not.toMatch(/\.weq-avatar-img\s*\{[^}]*transition:\s*opacity/);
    expect(read('styles/meme-suggest.css')).not.toMatch(
      /\.weq-meme-suggest-item img\s*\{[^}]*transition:\s*opacity/,
    );
    expect(read('im-template/styles/chat.css')).not.toContain(
      ':is(.ga-body, .ba-body, .ma-body) > :not(.ga-skeleton, .weq-empty-state)',
    );
    expect(read('styles/qzone.css')).not.toMatch(/\.weq-qzn-feed-rows\s*\{[^}]*animation:/);
    expect(read('styles/channel.css')).not.toContain('weq-channel-reveal');
    expect(read('styles/mail.css')).not.toContain('weq-list-item-in');
    expect(read('styles/collection-dialog.css')).not.toContain('weq-list-item-in');
    expect(read('styles/announcements.css')).not.toContain('weq-list-item-in');
    expect(read('styles/empty-state.css')).not.toContain('weq-fade-in');
    expect(read('styles/settings-navigation.css')).not.toContain('weq-page-in');
    expect(read('styles/workspace-surfaces.css')).not.toContain('weq-page-in');
    expect(read('styles/workspace-surfaces.css')).not.toContain('weq-sidecar-in');
    expect(read('views/MainView.tsx')).not.toContain(
      '<RetainedTabs snapshotKey="main" activeKey={shell.view} animateSwitch>',
    );
  });
});
