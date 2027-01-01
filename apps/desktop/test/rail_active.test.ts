import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AppRail } from '../src/renderer/src/im-template/template/rail';
import { TitleBar } from '../src/renderer/src/im-template/template/TitleBar';
import { WorkspaceMenuButton } from '../src/renderer/src/components/WorkspaceMenuButton';
import { createTemplateDemoData } from './support/templateDemoData';
import { WorkspacePage, WorkspacePages } from '../src/renderer/src/components/WorkspacePages';

vi.mock('../src/renderer/src/hooks/useDevelopmentDressTools', () => ({
  useDevelopmentDressTools: () => true,
}));
vi.mock('../src/renderer/src/components/RestrictedMode', () => ({
  RestrictedModeIndicator: () => null,
}));

it('主页、设置与菜单内页面平级互斥高亮，顶栏无重复 Logo，打开维护弹窗时保留底层原页高亮', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host),
    noop = () => {};
  const user = createTemplateDemoData().user;
  const props = {
    user,
    onViewChange: noop,
    onOpenSettings: noop,
    onOpenCollection: noop,
    onOpenDressUp: noop,
    onOpenProfile: noop,
    onOpenAbout: noop,
    onOpenInvite: noop,
    onOpenWonderfulTools: noop,
    onOpenAntiRecall: noop,
    onOpenDbRepair: noop,
    onOpenQzoneAlbum: noop,
  };
  const renderShellChrome = (
    view: 'home' | 'messages' | 'settings' | 'dressup' | 'analysis' | 'calendar',
  ) =>
    act(() =>
      root.render(
        h(
          'div',
          null,
          h(TitleBar, { user, windowOnly: true }),
          h(AppRail, {
            ...props,
            view,
            footerContent: h(WorkspaceMenuButton, { activeView: view }),
          }),
        ),
      ),
    );
  try {
    // 顶栏已移除 Logo，主页由左栏首位独占高亮
    renderShellChrome('home');
    expect(host.querySelector('.app-title-bar-logo-wrap')).toBeNull();
    expect(host.querySelector('.rail-tab-home')?.getAttribute('aria-current')).toBe('page');
    expect(host.querySelectorAll('.weq-rail-button[aria-current="page"]')).toHaveLength(1);

    // 设置默认位于左栏置底，独占高亮
    renderShellChrome('settings');
    expect(host.querySelector('.weq-rail-settings')?.getAttribute('aria-current')).toBe('page');
    expect(host.querySelectorAll('.weq-rail-button[aria-current="page"]')).toHaveLength(1);

    // 装扮 / 分析与洞察 / 会话日历默认收纳在菜单区：左下角「菜单」按钮保持激活高亮并标明当前页
    for (const [view, label] of [
      ['dressup', '个性装扮'],
      ['analysis', '分析与洞察'],
      ['calendar', '会话日历'],
    ] as const) {
      renderShellChrome(view);
      const menuBtn = host.querySelector<HTMLButtonElement>('.weq-workspace-menu-trigger')!;
      expect(menuBtn.getAttribute('aria-current')).toBe('page');
      expect(menuBtn.classList.contains('active')).toBe(true);
      expect(menuBtn.title).toContain(`当前：${label}`);
      expect(menuBtn.getAttribute('aria-label')).toContain(`当前：${label}`);
      expect(host.querySelectorAll('.weq-rail-button[aria-current="page"]')).toHaveLength(1);
    }

    // 临时工具或维护页覆盖时，主导航仍按底层 shell.view 高亮，不再靠中文标题反查。
    for (const title of [
      '设置',
      '个性装扮',
      '数据库管理',
      '存储占用',
      '清理缓存',
      '数据库修复',
      '抓包',
    ] as const) {
      act(() =>
        root.render(
          h(
            WorkspacePages,
            { navigationKey: 'maintenance-test' },
            h(TitleBar, { user, windowOnly: true }),
            h(AppRail, {
              ...props,
              view: 'messages',
              footerContent: h(WorkspaceMenuButton, { activeView: 'messages' }),
            }),
            h(WorkspacePage, { title }, h('div', null, title)),
          ),
        ),
      );
      expect(host.querySelector('.rail-tab-messages')?.getAttribute('aria-current')).toBe('page');
      expect(host.querySelector('.weq-rail-settings')?.classList.contains('active')).toBe(false);
      expect(host.querySelector('.weq-workspace-menu-trigger')?.getAttribute('aria-current')).toBe(
        null,
      );
      expect(host.querySelectorAll('.weq-rail-button[aria-current="page"]')).toHaveLength(1);
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('收藏、置顶入口与右键 OverlayLayer 菜单按契约工作', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host),
    noop = () => {};
  const props = {
    user: createTemplateDemoData().user,
    onViewChange: noop,
    onOpenSettings: noop,
    onOpenCollection: noop,
    onOpenDressUp: noop,
    onOpenProfile: noop,
    onOpenAbout: noop,
    onOpenInvite: noop,
    onOpenWonderfulTools: noop,
    onOpenAntiRecall: noop,
    onOpenDbRepair: noop,
    onOpenQzoneAlbum: noop,
  };
  const locate = vi.fn();
  const navigate = vi.fn();
  try {
    act(() => root.render(h(AppRail, { ...props, view: 'collections' })));
    expect(host.querySelector('.rail-tab-collection')?.classList.contains('active')).toBe(true);
    act(() => root.render(h(AppRail, { ...props, view: 'settings' })));
    expect(host.querySelector('.weq-rail-settings')?.getAttribute('aria-current')).toBe('page');
    act(() => root.render(h(AppRail, { ...props, view: 'messages' })));
    expect(host.querySelector('.rail-tab-messages')?.classList.contains('active')).toBe(true);
    expect(host.querySelector('.weq-rail-settings')?.classList.contains('active')).toBe(false);
    for (const [count, label] of [
      [8, '8'],
      [120, '99+'],
      [0, null],
    ] as const) {
      act(() =>
        root.render(
          h(AppRail, {
            ...props,
            view: 'messages',
            messageBadgeCount: count,
            contactBadgeCount: count,
          }),
        ),
      );
      expect(host.querySelector('.rail-message-entry .rail-badge')?.textContent ?? null).toBe(
        label,
      );
      if (count > 0) {
        expect(host.querySelector('.rail-tab-contacts .rail-badge-dot')?.textContent).toBe('');
      } else {
        expect(host.querySelector('.rail-tab-contacts .rail-badge-dot')).toBeNull();
      }
    }
    act(() =>
      root.render(
        h(AppRail, {
          ...props,
          view: 'messages',
          messageBadgeCount: 76,
          onMessageBadgeClick: locate,
          onViewChange: navigate,
        }),
      ),
    );
    const badge = host.querySelector<HTMLButtonElement>('.rail-message-badge')!;
    expect(badge.tagName).toBe('BUTTON');
    expect(badge.parentElement?.querySelector('.rail-tab-messages')).not.toBeNull();
    expect(badge.closest('.rail-tab-messages')).toBeNull();
    expect(badge.getAttribute('aria-label')).toContain('76 条未读消息');
    act(() => badge.click());
    expect(locate).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>('.rail-tab-messages')!.click());
    expect(navigate).not.toHaveBeenCalled();
    expect(locate).toHaveBeenCalledTimes(2);
    for (const view of ['messages', 'contacts'] as const) {
      act(() =>
        root.render(
          h(AppRail, {
            ...props,
            view,
            messageBadgeCount: 0,
            onMessageBadgeClick: locate,
            onViewChange: navigate,
          }),
        ),
      );
      act(() => host.querySelector<HTMLButtonElement>('.rail-tab-messages')!.click());
    }
    expect(locate).toHaveBeenCalledTimes(3);
    expect(navigate).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith('messages');
    act(() =>
      root.render(
        h(AppRail, {
          ...props,
          view: 'settings',
          onMessageBadgeClick: locate,
          onViewChange: navigate,
        }),
      ),
    );
    act(() => host.querySelector<HTMLButtonElement>('.rail-tab-messages')!.click());
    expect(locate).toHaveBeenCalledTimes(3);
    expect(navigate).toHaveBeenCalledTimes(2);
    act(() => root.render(h(AppRail, { ...props, view: 'contacts', onViewChange: navigate })));
    act(() => host.querySelector<HTMLButtonElement>('.rail-tab-messages')!.click());
    expect(navigate).toHaveBeenCalledTimes(3);
    expect(navigate).toHaveBeenLastCalledWith('messages');
    for (const view of ['home', 'messages', 'contacts', 'qzone', 'tools'] as const) {
      act(() => root.render(h(AppRail, { ...props, view })));
      expect(host.querySelector(`.rail-tab-${view}`)?.getAttribute('aria-current')).toBe('page');
      expect(host.querySelectorAll('.rail-tab[aria-current="page"]')).toHaveLength(1);
    }

    // 右键菜单通过 OverlayLayer Portal 挂到 body（脱离 .app-rail 层叠上下文），支持方向键与 Esc 关闭
    const msgBtn = host.querySelector<HTMLButtonElement>('.rail-tab-messages')!;
    act(() => {
      msgBtn.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 28,
          clientY: 90,
        }),
      );
    });
    const menu = document.querySelector<HTMLDivElement>('.weq-rail-context-menu')!;
    expect(menu).not.toBeNull();
    expect(host.querySelector('.weq-rail-context-menu')).toBeNull();
    expect(menu.closest('.weq-overlay-layer.weq-rail-context-layer')).not.toBeNull();
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => {
      items[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('.weq-rail-context-menu')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
