import { act, createElement as h, createRef, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationEntryTransition } from '../src/renderer/src/im-template/template/conversationEntryTransition';
import { ShimmerImage } from '../src/renderer/src/components/ShimmerImage';
import { CardPreviewImage } from '../src/renderer/src/components/CardPreviewImage';
import { DeferredSurfaceLoading } from '../src/renderer/src/components/DeferredSurfaceLoading';
import { Modal } from '../src/renderer/src/components/Dialog';
import { WindowSurface } from '../src/renderer/src/components/WindowSurface';
import { MemberProfileCardFrame } from '../src/renderer/src/components/MemberProfileCardFrame';
import { MediaPreviewShell } from '../src/renderer/src/components/MediaPreviewShell';
import {
  WorkspaceContent,
  WorkspacePage,
  WorkspacePages,
} from '../src/renderer/src/components/WorkspacePages';
import { useTabPanelMotion } from '../src/renderer/src/hooks/useTabPanelMotion';
import { useStableAccountScopeKey } from '../src/renderer/src/hooks/useStableAccountScopeKey';
import { revalidateUserAvatar } from '../src/renderer/src/hooks/useAvatarUrl';
import { QqAvatar } from '../src/renderer/src/components/QqAvatar';
import { Avatar } from '../src/renderer/src/im-template/template/primitives';
import { GridSkeleton } from '../src/renderer/src/views/cache/CacheSkeleton';
import { stabilizeRows } from '../src/renderer/src/lib/stableRows';
import { lazyPanel } from '../src/renderer/src/lib/lazyPanel';
import { APP_NAVIGATION } from '../src/renderer/src/lib/appNavigation';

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

  it('ConversationEntryTransition 等待超时后自动撤除旧快照，并在 finished 不结算及连切时兜底清理', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const neverFinished = new Promise<Animation>(() => {});
    const makeAnimation = (target: Element) => {
      const animation = {
        target,
        finished: neverFinished,
        cancel: vi.fn(),
      };
      return animation as unknown as Animation;
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const scrollRef = createRef<HTMLDivElement>();
    const contentRef = createRef<HTMLDivElement>();
    const renderEntry = (scope: string, waiting: boolean) =>
      act(() =>
        root.render(
          h(
            ConversationEntryTransition,
            { scope, active: true, waiting, scrollRef, contentRef },
            h(
              'div',
              {
                className: 'message-scroll',
                ref: (node: HTMLDivElement | null) => {
                  scrollRef.current = node;
                  if (node) {
                    Object.defineProperty(node, 'clientHeight', { value: 600, configurable: true });
                    node.animate = vi.fn(() =>
                      makeAnimation(node),
                    ) as unknown as HTMLElement['animate'];
                  }
                },
              },
              h('div', { ref: contentRef }, `${scope} 正文`),
            ),
          ),
        ),
      );
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = vi.fn(function (this: HTMLElement) {
      return makeAnimation(this);
    }) as unknown as HTMLElement['animate'];
    try {
      // 1) A -> B 等待中 -> 250ms 后 B -> C 等待中，仍按 A 的原始 400ms 截止退场，不重置计时。
      renderEntry('conv-a', false);
      renderEntry('conv-b', true);
      expect(host.querySelector('.weq-conversation-snapshot')).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(250);
      });
      renderEntry('conv-c', true);
      expect(host.querySelector('.weq-conversation-snapshot')).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(149);
      });
      expect(host.querySelector('.weq-conversation-snapshot')).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      // 已启动退场动画，finished 不结算也必须在兜底时长后移除快照。
      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(host.querySelector('.weq-conversation-snapshot')).toBeNull();

      // 2) 超时退场进行中 waiting 恢复为 false 时直接撤除快照，不重新拉回不透明交叉淡入。
      renderEntry('conv-d', false);
      renderEntry('conv-e', true);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(host.querySelector('.weq-conversation-snapshot')).not.toBeNull();
      renderEntry('conv-e', false);
      expect(host.querySelector('.weq-conversation-snapshot')).toBeNull();

      // 3) 正常切换时若 reveal 的 finished 永不结算，兜底定时器仍移除旧快照。
      renderEntry('conv-f', false);
      renderEntry('conv-g', true);
      renderEntry('conv-g', false);
      expect(host.querySelector('.weq-conversation-snapshot')).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(host.querySelector('.weq-conversation-snapshot')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
      HTMLElement.prototype.animate = origAnimate;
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
      // 首次挂载尚未收到 IO 回调前保持 data-pending，避免第 1 帧先闪灰框再变透明；确认离屏后清除。
      expect(host.querySelector('.weq-image-placeholder')?.hasAttribute('data-pending')).toBe(true);
      await act(async () => notify(false));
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
    expect(read('styles/loading-delay.css')).not.toContain('step-end');
    expect(read('views/cache/ResourceAnalyticsDialog.tsx')).not.toContain(
      'weq-ra-dialog weq-anim-pop',
    );
    expect(read('views/cache/ResourceCleanupDialog.tsx')).not.toContain(
      'weq-clean-dialog weq-anim-pop',
    );
    expect(read('components/SettingsWorkspace.tsx')).not.toContain(
      'weq-settings-results" key={keyword}',
    );
    expect(read('components/search/ChatRecordsModal.tsx')).not.toMatch(
      /key=\{`\$\{selected\?\.targetUid\}:\$\{JSON\.stringify\(filter\)\}`\}/,
    );
  });

  it('懒加载占位替换为真实 Modal / WindowSurface / 名片 / 灯箱时跳过二次入场，热打开仍正常入场', () => {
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
    try {
      // 1) DeferredSurfaceLoading(modal) -> 真实 Modal：不播二次 pop/fade
      act(() =>
        root.render(
          h(DeferredSurfaceLoading, { title: '公告', presentation: 'modal', onClose: () => {} }),
        ),
      );
      act(() =>
        root.render(h(Modal, { title: '公告', onClose: () => {} }, h('div', null, '正文'))),
      );
      let modal = document.body.querySelector('.weq-modal')!;
      expect(modal.classList.contains('weq-anim-pop')).toBe(false);
      expect(modal.closest('.weq-dialog-layer')?.getAttribute('data-weq-surface-motion')).toBe(
        'exit',
      );

      // 卸掉再热打开 Modal：无占位承接，正常播入场动效
      act(() => root.render(null));
      act(() =>
        root.render(h(Modal, { title: '公告', onClose: () => {} }, h('div', null, '热打开'))),
      );
      modal = document.body.querySelector('.weq-modal')!;
      expect(modal.classList.contains('weq-anim-pop')).toBe(true);
      expect(modal.closest('.weq-dialog-layer')?.getAttribute('data-weq-surface-motion')).toBe(
        'fade',
      );

      // 2) DeferredSurfaceLoading(floating) -> 真实 WindowSurface：跳过 weq-window-in
      act(() =>
        root.render(
          h(DeferredSurfaceLoading, {
            title: '消息详情',
            presentation: 'floating',
            onClose: () => {},
          }),
        ),
      );
      act(() =>
        root.render(
          h(WindowSurface, { mode: 'floating', title: '消息详情', onClose: () => {} }, '内容'),
        ),
      );
      expect(
        document.body.querySelector('.weq-window-surface')?.hasAttribute('data-no-enter-motion'),
      ).toBe(true);

      // 3) MemberProfileCardFrame(loading) -> 真实名片：跳过 useProfileCardMotion 入场 animate
      animate.mockClear();
      act(() =>
        root.render(
          h(
            MemberProfileCardFrame,
            { anchor: { x: 100, y: 100 }, loading: true, onClose: () => {} },
            '加载中',
          ),
        ),
      );
      act(() =>
        root.render(
          h(
            MemberProfileCardFrame,
            { anchor: { x: 100, y: 100 }, loading: false, onClose: () => {} },
            '正式名片',
          ),
        ),
      );
      expect(animate).not.toHaveBeenCalled();

      // 卸掉后热打开名片：正常播一次淡入
      act(() => root.render(null));
      animate.mockClear();
      act(() =>
        root.render(
          h(
            MemberProfileCardFrame,
            { anchor: { x: 100, y: 100 }, loading: false, onClose: () => {} },
            '热打开名片',
          ),
        ),
      );
      expect(animate).toHaveBeenCalledTimes(1);

      // 4) MediaPreviewShell(deferredPlaceholder) -> 真实 MediaPreviewShell：跳过灯箱入场
      act(() =>
        root.render(
          h(
            MediaPreviewShell,
            { title: '图片预览', deferredPlaceholder: true, onClose: () => {} },
            '加载中',
          ),
        ),
      );
      act(() =>
        root.render(h(MediaPreviewShell, { title: '图片预览', onClose: () => {} }, '大图')),
      );
      expect(
        document.body
          .querySelector('[data-weq-media-preview]')
          ?.hasAttribute('data-no-enter-motion'),
      ).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
      HTMLElement.prototype.animate = protoAnimate;
    }
  });

  it('useStableAccountScopeKey 在异步 configId 首次就绪时保持稳定，仅切号或真实换数据源时变更', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    function Probe({ uin, configId }: { uin?: string; configId?: string }) {
      const key = useStableAccountScopeKey(uin, configId);
      return h('span', null, key);
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(h(Probe, { uin: '10001', configId: undefined })));
      const initial = host.textContent;
      act(() => root.render(h(Probe, { uin: '10001', configId: 'cfg-1' })));
      const afterFirstConfig = host.textContent;
      expect(afterFirstConfig).toBe(initial);
      // 同号真切数据源 -> key 变更
      act(() => root.render(h(Probe, { uin: '10001', configId: 'cfg-2' })));
      const afterSwitchSource = host.textContent;
      expect(afterSwitchSource).not.toBe(afterFirstConfig);
      // 切号 -> key 变更
      act(() => root.render(h(Probe, { uin: '20002', configId: 'cfg-2' })));
      expect(host.textContent).not.toBe(afterSwitchSource);
    } finally {
      act(() => root.unmount());
    }
  });

  it('ShimmerImage 在 decoding="async" 时等 decode 完成再撤占位，且换源隔离旧图 decode', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const firstDecode = Promise.withResolvers<void>();
    const secondDecode = Promise.withResolvers<void>();
    let calls = 0;
    const origDecode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = vi.fn(() => {
      calls += 1;
      return calls === 1 ? firstDecode.promise : secondDecode.promise;
    });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(h(ShimmerImage, { src: '/a.png', decoding: 'async' })));
      const imgA = host.querySelector('img')!;
      act(() => imgA.dispatchEvent(new Event('load')));
      // decode 未完成前占位仍保留
      expect(host.querySelector('.weq-image-placeholder')).not.toBeNull();
      // 换到图 B，旧图 A 的 decode 稍后完成不得误撤图 B 的占位
      act(() => root.render(h(ShimmerImage, { src: '/b.png', decoding: 'async' })));
      await act(async () => {
        firstDecode.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector('.weq-image-placeholder')).not.toBeNull();
      const imgB = host.querySelector('img')!;
      act(() => imgB.dispatchEvent(new Event('load')));
      expect(host.querySelector('.weq-image-placeholder')).not.toBeNull();
      await act(async () => {
        secondDecode.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector('.weq-image-placeholder')).toBeNull();
    } finally {
      act(() => root.unmount());
      HTMLImageElement.prototype.decode = origDecode;
    }
  });

  it('Avatar 与 QqAvatar 在同身份 revalidateUserAvatar 后台复核期间保留旧图不闪回加载态', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      const uin = '314159265';
      const baseUrl = `https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=100`;
      act(() =>
        root.render(
          h(
            'div',
            null,
            h(Avatar, { name: '测试', avatarUrl: baseUrl }),
            h(QqAvatar, { uin, size: 40 }),
          ),
        ),
      );
      const avatarImg = host.querySelector<HTMLImageElement>('.avatar img')!;
      const qqAvatarImg = host.querySelector<HTMLImageElement>('img.weq-avatar-img')!;
      const initialQqSrc = qqAvatarImg.getAttribute('src');
      act(() => {
        avatarImg.dispatchEvent(new Event('load'));
        qqAvatarImg.dispatchEvent(new Event('load'));
      });
      expect(host.querySelector('.avatar')?.classList.contains('is-loading')).toBe(false);

      // 模拟打开名片触发同身份头像复核
      act(() => {
        revalidateUserAvatar(uin);
      });
      act(() => {
        vi.advanceTimersByTime(150);
      });
      // Avatar 保留旧图、不退回 is-loading 扫光
      expect(host.querySelector('.avatar')?.classList.contains('is-loading')).toBe(false);
      expect(host.querySelector('.avatar img.avatar-retained')).not.toBeNull();
      // QqAvatar 保持旧 src、不闪 is-pending
      expect(host.querySelector('img.weq-avatar-img')?.classList.contains('is-pending')).toBe(
        false,
      );
      expect(host.querySelector('img.weq-avatar-img')?.getAttribute('src')).toBe(initialQqSrc);

      // 不同人的 QqAvatar 若加载成功后再失败（经一次同址重试仍失败）正常回退 fallback，不卡在裂图
      act(() => root.render(h(QqAvatar, { uin: '987654321', size: 40 })));
      act(() =>
        host
          .querySelector<HTMLImageElement>('img.weq-avatar-img')!
          .dispatchEvent(new Event('load')),
      );
      act(() =>
        host
          .querySelector<HTMLImageElement>('img.weq-avatar-img')!
          .dispatchEvent(new Event('error')),
      );
      act(() =>
        host
          .querySelector<HTMLImageElement>('img.weq-avatar-img')!
          .dispatchEvent(new Event('error')),
      );
      expect(host.querySelector('.weq-avatar-fallback')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('CacheSkeleton 前 80ms 保留隐藏占位槽位而不返回 null 塌陷，stabilizeRows 不把异步新行从透明闪入', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(h(GridSkeleton, { cells: 4, delayMs: 80 })));
      const slot = host.querySelector('.weq-cache-skel-slot');
      expect(slot).not.toBeNull();
      expect(slot?.classList.contains('is-pending')).toBe(true);

      const body = document.createElement('div');
      const content = document.createElement('div');
      Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true });
      const animate = vi.fn(() => ({
        cancel: vi.fn(),
        effect: { getComputedTiming: () => ({ progress: 1 }) },
      }));
      body.animate = animate as unknown as HTMLElement['animate'];
      content.getBoundingClientRect = () =>
        ({ top: 0, bottom: 200, left: 0, right: 300, width: 300, height: 200 }) as DOMRect;
      body.getBoundingClientRect = () =>
        ({ top: 0, bottom: 400, left: 0, right: 300, width: 300, height: 400 }) as DOMRect;
      const firstRow = document.createElement('div');
      firstRow.className = 'row';
      firstRow.getBoundingClientRect = () =>
        ({ top: 0, bottom: 40, left: 0, right: 300, width: 300, height: 40 }) as DOMRect;
      content.append(firstRow);
      body.append(content);
      host.append(body);

      const stop = stabilizeRows(body, content, '.row');
      const addedRow = document.createElement('div');
      addedRow.className = 'row';
      addedRow.animate = animate as unknown as HTMLElement['animate'];
      addedRow.getBoundingClientRect = () =>
        ({ top: 40, bottom: 80, left: 0, right: 300, width: 300, height: 40 }) as DOMRect;
      content.append(addedRow);
      // 触发一次布局更新后，新增行不播 opacity/clipPath 闪入
      body.dispatchEvent(new Event('scroll'));
      expect(animate).not.toHaveBeenCalled();
      stop?.();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('lazyPanel 预热完成后首帧同步直出组件不闪 Suspense 占位，冷挂载解析后重渲染也不卸载重挂', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      // 1) 已预热的面板：首帧同步渲染真实组件，从不触发 fallback
      const fallbackSpy = vi.fn(() => h('div', { 'data-fallback': 'preloaded' }, '占位'));
      const Preloaded = lazyPanel<{ label: string }>(
        async () => ({
          default: ({ label }) => h('div', { 'data-ready': 'preloaded' }, label),
        }),
        fallbackSpy,
      );
      await Preloaded.preload();
      act(() => root.render(h(Preloaded, { label: '已预热内容' })));
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(host.querySelector('[data-ready="preloaded"]')?.textContent).toBe('已预热内容');

      // 2) 未预热的冷挂载：解析后父组件重渲染保持同一实例，不卸载重挂
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const mounts = vi.fn();
      const unmounts = vi.fn();
      const Cold = lazyPanel<{ tick: number }>(
        async () => {
          await pending;
          return {
            default: function ColdContent({ tick }: { tick: number }) {
              useEffect(() => {
                mounts();
                return () => unmounts();
              }, []);
              return h('div', { 'data-ready': 'cold' }, `tick-${tick}`);
            },
          };
        },
        () => h('div', { 'data-fallback': 'cold' }, '加载中'),
      );
      await act(async () => root.render(h(Cold, { tick: 1 })));
      expect(host.querySelector('[data-fallback="cold"]')).not.toBeNull();
      await act(async () => release());
      const firstNode = host.querySelector('[data-ready="cold"]');
      expect(firstNode?.textContent).toBe('tick-1');
      await act(async () => root.render(h(Cold, { tick: 2 })));
      expect(host.querySelector('[data-ready="cold"]')).toBe(firstNode);
      expect(firstNode?.textContent).toBe('tick-2');
      expect(unmounts).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('邮箱入口已接入工作区预热且 ChatShell 切页不再对主内容区做透明闪入', () => {
    expect(APP_NAVIGATION.mail.workspace).toBe('mail');
    const shellSource = readFileSync(
      resolve(rendererRoot, 'im-template/template/chatShell.tsx'),
      'utf8',
    );
    expect(shellSource).not.toContain('fadeInSurface(mainRef.current)');
    expect(shellSource).not.toContain('fadeInSurface(sidebarBodyRef.current)');
  });
});
