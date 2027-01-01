import { describe, expect, it, vi } from 'vitest';
import { findFeature } from '@weq/service/feature-catalog';
import {
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  moveMainNavigationItem,
  toggleMainNavigationZone,
} from '@weq/service/main-navigation';
import {
  APP_NAVIGATION,
  activateNavigation,
  navigationEntries,
  type AppNavigationActions,
} from '../src/renderer/src/lib/appNavigation';
import {
  APP_SEARCH_ENTRIES,
  searchAppEntries,
} from '../src/renderer/src/components/search/appSearchCatalog';

describe('共用功能导航', () => {
  it('默认左栏保持精干，低频项与 3 个新独立页默认收进菜单工具区与搜索，并支持自定义固定回左栏', () => {
    const defaultRailIds = navigationEntries('rail').map((entry) => entry.id);
    expect(defaultRailIds).toEqual([
      'messages',
      'contacts',
      'qzone',
      'channel',
      'mail',
      'collections',
      'settings',
      'tools',
    ]);
    const defaultWorkspaceIds = navigationEntries('workspace').map((entry) => entry.id);
    expect(defaultWorkspaceIds).toEqual([
      'analysis',
      'export',
      'composition',
      'dressup',
      'group-intersection',
      'annual',
      'star-orbit',
      'meme-museum',
      'on-this-day',
    ]);
    for (const surface of ['workspace', 'mobile-more', 'search'] as const) {
      expect(navigationEntries(surface).some((entry) => entry.target.kind === 'dressup')).toBe(
        true,
      );
      for (const view of ['star-orbit', 'meme-museum', 'on-this-day'] as const) {
        expect(
          navigationEntries(surface).some(
            (entry) => entry.target.kind === 'view' && entry.target.view === view,
          ),
          `${surface}:${view}`,
        ).toBe(true);
      }
    }
    for (const query of [
      '个性装扮',
      '商城表情',
      '聊天背景',
      '社交星轨',
      '表情包博物馆',
      '那年今日',
    ]) {
      expect(searchAppEntries(query).length, query).toBeGreaterThan(0);
    }

    // 自定义固定回左栏与取消固定回菜单，同时锁定消息/设置/菜单
    const pinned = toggleMainNavigationZone(DEFAULT_MAIN_NAVIGATION_LAYOUT, 'star-orbit');
    const customRail = navigationEntries('rail', true, true, pinned).map((e) => e.id);
    const customWorkspace = navigationEntries('workspace', true, true, pinned).map((e) => e.id);
    expect(customRail[0]).toBe('messages');
    expect(customRail.slice(-2)).toEqual(['settings', 'tools']);
    expect(customRail).toContain('star-orbit');
    expect(customWorkspace).not.toContain('star-orbit');

    const reordered = moveMainNavigationItem(pinned, 'star-orbit', 'rail', 0);
    expect(
      navigationEntries('rail', true, true, reordered)
        .slice(0, 2)
        .map((e) => e.id),
    ).toEqual(['messages', 'star-orbit']);
  });
  it('各导航位置使用同一份名称、图标、目标和预加载配置', () => {
    for (const surface of ['rail', 'mobile-tabs', 'mobile-more', 'workspace'] as const) {
      const entries = navigationEntries(surface);
      expect(new Set(entries.map(({ id }) => id)).size).toBe(entries.length);
      for (const { id, ...entry } of entries)
        expect(entry).toEqual(APP_NAVIGATION[id as keyof typeof APP_NAVIGATION]);
    }
    expect(navigationEntries('mobile-tabs').map(({ id }) => id)).toEqual([
      'messages',
      'contacts',
      'more',
    ]);
    const moreIds = navigationEntries('mobile-more').map(({ id }) => id);
    const qzoneIndex = moreIds.indexOf('qzone');
    expect(moreIds.slice(qzoneIndex, qzoneIndex + 3)).toEqual(['qzone', 'channel', 'mail']);
    expect(navigationEntries('rail').map(({ id }) => id)).toContain('qzone');
  });

  it('竖版更多展示 QQ 频道并紧跟在 QQ 空间之后，不展示频道私聊和助手', () => {
    const moreIds = navigationEntries('mobile-more').map(({ id }) => id);
    const searchIds = navigationEntries('search').map(({ id }) => id);
    expect(moreIds).toContain('channel');
    for (const id of ['guild-direct', 'assistant']) {
      expect(moreIds).not.toContain(id);
      expect(searchIds).toContain(id);
    }
    expect(navigationEntries('rail').map(({ id }) => id)).toContain('channel');
  });

  it('搜索与导航展示同名功能并指向相同目标', () => {
    for (const { featureId, label, target } of navigationEntries('search')) {
      const entry = APP_SEARCH_ENTRIES.find((entry) => entry.title === label);
      expect(entry?.target).toEqual(target);
      expect(entry?.id).toBe(featureId);
      expect(findFeature(featureId)?.label).toBe(label);
    }
  });

  it('五个产品名称保持用户指定值，不提供布局专用别名', () => {
    expect([
      APP_NAVIGATION['friend-notice'].label,
      APP_NAVIGATION.qzone.label,
      APP_NAVIGATION.mail.label,
      APP_NAVIGATION.home.label,
      APP_NAVIGATION.collections.label,
    ]).toEqual(['好友通知', 'QQ 空间', 'QQ 邮箱', '主页', '收藏']);
  });

  it('统一目标分派保留页面、收藏、设置、装扮、工具和通知回调', () => {
    const actions: AppNavigationActions = {
      onViewChange: vi.fn(),
      onOpenCollection: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenDressUp: vi.fn(),
      onOpenTool: vi.fn(),
      onOpenNotice: vi.fn(),
      onOpenContactOverview: vi.fn(),
    };
    for (const entry of Object.values(APP_NAVIGATION)) activateNavigation(entry.target, actions);
    for (const view of [
      'home',
      'messages',
      'contacts',
      'qzone',
      'mail',
      'channel',
      'guild-direct',
      'group-intersection',
      'annual',
      'star-orbit',
      'meme-museum',
      'on-this-day',
      'tools',
      'more',
    ])
      expect(actions.onViewChange).toHaveBeenCalledWith(view);
    expect(actions.onViewChange).not.toHaveBeenCalledWith('collections');
    expect(actions.onOpenCollection).toHaveBeenCalledOnce();
    expect(actions.onOpenSettings).toHaveBeenCalledOnce();
    expect(actions.onOpenDressUp).toHaveBeenCalledOnce();
    for (const tool of ['tasks', 'assistant', 'analysis', 'export', 'backfill', 'composition'])
      expect(actions.onOpenTool).toHaveBeenCalledWith(tool);
    expect(actions.onOpenNotice).toHaveBeenCalledWith('friend');
    expect(actions.onOpenNotice).toHaveBeenCalledWith('group');
    activateNavigation({ kind: 'contact-overview' }, actions);
    expect(actions.onOpenContactOverview).toHaveBeenCalledOnce();
  });
});
