import { act, createElement as h, useContext, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsWorkspace } from '../src/renderer/src/components/SettingsWorkspace';
import {
  WorkspaceContent,
  WorkspacePage,
  WorkspacePages,
} from '../src/renderer/src/components/WorkspacePages';
import {
  mobileBack,
  mobileBackEntry,
  mobileBackTarget,
} from '../src/renderer/src/hooks/useMobileNavigation';
import { DraftCloseContext } from '../src/renderer/src/lib/draftClose';
import { stubNarrowViewport } from './support/narrowViewport';

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({}),
    bootstrap: {
      getSettings: { useQuery: () => ({ data: {} }) },
    },
  },
  client: {},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('单栏设置目录与子页双层叠放，保留目录节点、顶栏按钮与滚动位置，拉宽后不残留 inert', async () => {
  stubNarrowViewport();
  let narrow = true;
  vi.stubGlobal('matchMedia', (query: string) =>
    Object.assign(new EventTarget(), {
      matches: narrow && query.includes('max-width'),
      media: query,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  const scrollIntoView = vi.fn();
  try {
    await act(async () =>
      root.render(
        h(SettingsWorkspace, {
          open: true,
          embedded: true,
          onClose,
          PageContent: ({ activePage }) =>
            h('div', { 'data-page-content': activePage }, activePage),
        }),
      ),
    );
    const nav = host.querySelector<HTMLElement>('.weq-settings-nav')!;
    const directoryHeader = host.querySelector<HTMLElement>(
      '.weq-mobile-settings-directory-header',
    )!;
    expect(nav).not.toBeNull();
    expect(directoryHeader.querySelector('[aria-label="搜索设置"]')).not.toBeNull();
    nav.scrollTop = 148;
    const items = [...nav.querySelectorAll<HTMLButtonElement>('.weq-settings-nav-item')];
    const item = items[1] ?? items[0]!;
    item.scrollIntoView = scrollIntoView;
    await act(async () => item.click());

    // 进入子页后目录节点仍挂载在底层且 inert 冻结，滚动位置不丢，前景详情层作为返回拖动目标。
    expect(host.querySelector('.weq-settings-nav')).toBe(nav);
    expect(nav.inert).toBe(true);
    expect(directoryHeader.inert).toBe(true);
    expect(nav.scrollTop).toBe(148);
    expect(host.querySelector('[data-mobile-back-preview]')).toBeNull();
    expect(mobileBackTarget()).toBe(host.querySelector('.weq-settings-pages'));

    // 返回目录不重跑 scrollIntoView，恢复精确滚动位置并解除 inert。
    scrollIntoView.mockClear();
    await act(async () => {
      expect(mobileBack()).toBe(true);
    });
    expect(nav.inert).toBe(false);
    expect(directoryHeader.inert).toBe(false);
    expect(nav.scrollTop).toBe(148);
    expect(scrollIntoView).not.toHaveBeenCalled();

    // 再次进入子页后拉宽到双栏：底层目录自动解除 inert。
    await act(async () => item.click());
    expect(nav.inert).toBe(true);
    await act(async () => {
      narrow = false;
      vi.stubGlobal('innerWidth', 1200);
      window.dispatchEvent(new Event('resize'));
    });
    expect(nav.inert).toBe(false);
    expect(directoryHeader.inert).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('单栏非直达设置子页内跳转到另一设置页后，逐层回退不误关设置', async () => {
  stubNarrowViewport();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  function Fixture() {
    const [open, setOpen] = useState(true);
    return h(SettingsWorkspace, {
      open,
      embedded: true,
      onClose: () => {
        onClose();
        setOpen(false);
      },
      PageContent: ({ activePage, navigateToSetting }) =>
        h(
          'div',
          { 'data-active-page': activePage },
          h(
            'button',
            {
              type: 'button',
              onClick: () => navigateToSetting('about'),
            },
            '跳到关于',
          ),
        ),
    });
  }
  try {
    await act(async () => root.render(h(Fixture)));
    const first = host.querySelector<HTMLButtonElement>('.weq-settings-nav-item')!;
    await act(async () => first.click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-active-page] button')!.click(),
    );
    expect(host.querySelector('[data-active-page]')?.getAttribute('data-active-page')).toBe(
      'about',
    );
    await act(async () => {
      expect(mobileBack()).toBe(true);
    });
    expect(host.querySelector('[data-active-page]')?.getAttribute('data-active-page')).not.toBe(
      'about',
    );
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('beforeLogin 设置页侧滑守卫确认离开后不再弹出第二次关闭确认', async () => {
  stubNarrowViewport();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  function DirtyPage() {
    const drafts = useContext(DraftCloseContext);
    useEffect(() => {
      const read = () => ({ dirty: true, busy: false });
      drafts?.add(read);
      return () => {
        drafts?.delete(read);
      };
    }, [drafts]);
    return h('div', null, '草稿表单');
  }
  try {
    await act(async () =>
      root.render(
        h(SettingsWorkspace, {
          open: true,
          beforeLogin: true,
          initialSection: 'overview',
          onClose,
          PageContent: () => h(DirtyPage),
        }),
      ),
    );
    const entry = mobileBackEntry();
    expect(entry?.beforeSwipeBack).toBeTypeOf('function');
    let decisionPromise!: Promise<boolean>;
    await act(async () => {
      decisionPromise = Promise.resolve(entry!.beforeSwipeBack!());
    });
    const leaveButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent === '暂时离开',
    );
    expect(leaveButton).toBeDefined();
    await act(async () => leaveButton!.click());
    expect(await decisionPromise).toBe(true);

    // 侧滑守卫确认通过后，以 swipeApproved=true 执行返回应直接关闭，不再弹第二次确认框。
    await act(async () => {
      expect(mobileBack(entry!.id, { swipeApproved: true })).toBe(true);
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.querySelector('#weq-settings-leave-title')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('单栏从空底座（如更多页）进入第 1 层 WorkspacePage 时，侧滑返回目标为 .chat-main 以露出底层', async () => {
  stubNarrowViewport();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  function Fixture({ baseEmpty }: { baseEmpty: boolean }) {
    return h(
      'div',
      {
        className: 'weq-web-shell',
        'data-mobile-base-empty': baseEmpty ? 'true' : undefined,
      },
      h(
        'div',
        { className: 'app-shell' },
        h(
          'main',
          { className: 'chat-main' },
          h(
            WorkspacePages,
            { navigationKey: 'root' },
            h(WorkspaceContent, null, h('div', { 'data-testid': 'base' }, '底层')),
            h(WorkspacePage, { title: '工具页', onClose }, h('div', null, '前景工具')),
          ),
        ),
      ),
    );
  }
  try {
    await act(async () => root.render(h(Fixture, { baseEmpty: true })));
    expect(mobileBackTarget()).toBe(host.querySelector('.chat-main'));

    // 有真实底座（如聊天页）时仅拖动 .weq-workspace-page 本身以露出底层聊天页。
    await act(async () => root.render(h(Fixture, { baseEmpty: false })));
    expect(mobileBackTarget()).toBe(host.querySelector('.weq-workspace-page'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
