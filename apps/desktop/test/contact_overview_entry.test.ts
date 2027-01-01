import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { expect, it, vi } from 'vitest';
import { SidebarHeader } from '../src/renderer/src/im-template/template/sidebarHeader';
import {
  SelectionContext,
  type SelectionContextValue,
} from '../src/renderer/src/state/contentSelection.shared';
import { APP_NAVIGATION, navigationEntries } from '../src/renderer/src/lib/appNavigation';

function selectionContext(
  requestExport: SelectionContextValue['requestExport'],
): SelectionContextValue {
  return {
    selection: null,
    registry: {},
    update: vi.fn(),
    activate: vi.fn(),
    memory: () => ({
      anchorRef: { current: null },
      messageCache: new Map(),
      selectedIdsRef: { current: new Set() },
      users: 0,
    }),
    retain: () => () => undefined,
    reset: vi.fn(),
    exportRequest: null,
    requestExport,
    analysisRequest: null,
    requestAnalysis: vi.fn(),
  };
}

it('个性装扮、群交集与年度报告保持相邻顺序，默认收进菜单工具区与移动端更多', () => {
  for (const surface of ['workspace', 'mobile-more'] as const) {
    const ids = navigationEntries(surface).map((entry) => entry.id);
    const dressupIndex = ids.indexOf('dressup');
    const graphIndex = ids.indexOf('group-intersection');
    const annualIndex = ids.indexOf('annual');
    expect(dressupIndex).toBeGreaterThanOrEqual(0);
    expect(graphIndex).toBe(dressupIndex + 1);
    expect(annualIndex).toBe(graphIndex + 1);
  }
  const railIds = navigationEntries('rail').map((entry) => entry.id);
  expect(railIds).toContain('collections');
  expect(railIds).not.toContain('dressup');
  expect(railIds).not.toContain('group-intersection');
  expect(railIds).not.toContain('annual');
  expect(APP_NAVIGATION['group-intersection'].target).toEqual({
    kind: 'view',
    view: 'group-intersection',
  });
});

it.each(['friends', 'groups'] as const)(
  '%s 目录工具栏承载统一通知入口，名单导出收进加号菜单',
  (contactTab) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', new Storage());
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const openNotices = vi.fn();
    const openOnlineOverview = vi.fn();
    const requestExport = vi.fn();
    try {
      act(() =>
        root.render(
          h(
            SelectionContext.Provider,
            { value: selectionContext(requestExport) },
            h(SidebarHeader, {
              user: {
                id: 'self',
                username: 'self',
                displayName: '我',
                identityLabel: 'QQ',
                identityValue: '10001',
                avatarUrl: null,
              },
              view: 'contacts',
              query: '',
              onQueryChange: vi.fn(),
              onOpenProfile: vi.fn(),
              onOpenNotices: openNotices,
              onOpenOnlineOverview: openOnlineOverview,
              contactTab,
              activeNotice: 'all',
              friendNoticeCount: 1,
              groupNoticeCount: 0,
              showSearch: false,
            }),
          ),
        ),
      );
      expect(host.querySelector('.contact-notice-row')).toBeNull();
      expect(host.querySelector('.contact-tab-switch')).toBeNull();
      const noticeButton = host.querySelector<HTMLButtonElement>('[aria-label="通知"]');
      expect(noticeButton).not.toBeNull();
      expect(noticeButton?.title).toBe('关闭通知');
      expect(noticeButton?.getAttribute('aria-current')).toBe('page');
      expect(noticeButton?.querySelector('.weq-directory-notice-dot')).not.toBeNull();
      act(() => noticeButton!.click());
      expect(openNotices).toHaveBeenCalledOnce();
      const onlineStatusButton = host.querySelector<HTMLButtonElement>(
        '[aria-label="好友在线状态"]',
      );
      expect(onlineStatusButton).not.toBeNull();
      expect(onlineStatusButton?.title).toBe('好友在线状态');
      expect(onlineStatusButton?.getAttribute('aria-pressed')).toBe('false');
      expect(onlineStatusButton?.getAttribute('aria-current')).toBeNull();
      act(() => onlineStatusButton!.click());
      expect(openOnlineOverview).toHaveBeenCalledOnce();

      act(() =>
        root.render(
          h(
            SelectionContext.Provider,
            { value: selectionContext(requestExport) },
            h(SidebarHeader, {
              user: {
                id: 'self',
                username: 'self',
                displayName: '我',
                identityLabel: 'QQ',
                identityValue: '10001',
                avatarUrl: null,
              },
              view: 'contacts',
              query: '',
              onQueryChange: vi.fn(),
              onOpenProfile: vi.fn(),
              onOpenNotices: openNotices,
              onOpenOnlineOverview: openOnlineOverview,
              contactTab,
              activeNotice: null,
              activeOnlineStatus: true,
              friendNoticeCount: 1,
              groupNoticeCount: 0,
              showSearch: false,
            }),
          ),
        ),
      );
      expect(noticeButton?.title).toBe('通知');
      expect(noticeButton?.getAttribute('aria-pressed')).toBe('false');
      expect(onlineStatusButton?.title).toBe('关闭好友在线状态');
      expect(onlineStatusButton?.getAttribute('aria-pressed')).toBe('true');
      expect(onlineStatusButton?.getAttribute('aria-current')).toBe('page');

      const addButton = host.querySelector<HTMLButtonElement>(
        '[aria-label="添加联系人、分组或导出名单"]',
      );
      expect(addButton).not.toBeNull();
      act(() => addButton!.click());
      const menuLabels = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map(
        (item) => item.textContent?.trim(),
      );
      expect(menuLabels).toContain('导出联系人名单');
      expect(menuLabels).toContain('导出群聊名单');
      const exportContacts = [
        ...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((item) => item.textContent?.trim() === '导出联系人名单')!;
      act(() => exportContacts.click());
      expect(requestExport).toHaveBeenCalledWith({
        owner: { kind: 'contacts', container: 'friends' },
        scope: { type: 'all' },
      });
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
