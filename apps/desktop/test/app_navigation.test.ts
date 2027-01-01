import { describe, expect, it, vi } from 'vitest';
import { findFeature } from '@weq/service/feature-catalog';
import {
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  MAIN_NAVIGATION_PRESET_LAYOUTS,
  moveMainNavigationItem,
} from '@weq/service/main-navigation';
import {
  APP_NAVIGATION,
  activateNavigation,
  navigationEntries,
  railBottomEntries,
  railTopEntries,
  type AppNavigationActions,
} from '../src/renderer/src/lib/appNavigation';
import {
  APP_SEARCH_ENTRIES,
  searchAppEntries,
} from '../src/renderer/src/components/search/appSearchCatalog';

describe('共用功能导航', () => {
  it('默认采用实用平衡四档布局，支持自定义四档移动、置顶/置底分离与彻底隐藏', () => {
    expect(railTopEntries().map((entry) => entry.id)).toEqual([
      'home',
      'messages',
      'contacts',
      'qzone',
      'collections',
    ]);
    expect(railBottomEntries().map((entry) => entry.id)).toEqual(['settings']);
    expect(navigationEntries('rail').map((entry) => entry.id)).toEqual([
      'home',
      'messages',
      'contacts',
      'qzone',
      'collections',
      'settings',
      'tools',
    ]);
    expect(navigationEntries('workspace').map((entry) => entry.id)).toEqual([
      'channel',
      'mail',
      'dressup',
      'analysis',
      'export',
      'calendar',
      'composition',
      'announcements',
      'assistant',
    ]);
    expect(navigationEntries('search').map((entry) => entry.id)).toContain('backfill');
    expect(navigationEntries('workspace').map((entry) => entry.id)).not.toContain('backfill');
    expect(APP_NAVIGATION.analysis.label).toBe('分析与洞察');
    expect(APP_NAVIGATION.export.label).toBe('归档与导出');
    expect(APP_NAVIGATION.calendar.label).toBe('时光日历');
    for (const surface of ['workspace', 'mobile-more', 'search'] as const) {
      expect(navigationEntries(surface).some((entry) => entry.target.kind === 'dressup')).toBe(
        true,
      );
      for (const view of ['analysis', 'export', 'calendar', 'composition'] as const) {
        expect(
          navigationEntries(surface).some(
            (entry) => entry.target.kind === 'view' && entry.target.view === view,
          ),
          `${surface}:${view}`,
        ).toBe(true);
      }
    }
    // 已收拢至聚合页的二级功能不再占主导航或菜单位，但全局搜索依然可直达
    for (const consolidated of [
      'group-intersection',
      'annual',
      'star-orbit',
      'meme-museum',
      'on-this-day',
    ] as const) {
      expect(navigationEntries('workspace').map((e) => e.id)).not.toContain(consolidated);
      expect(navigationEntries('mobile-more').map((e) => e.id)).not.toContain(consolidated);
      expect(navigationEntries('search').map((e) => e.id)).toContain(consolidated);
    }
    for (const query of [
      '个性装扮',
      '商城表情',
      '聊天背景',
      '分析与洞察',
      '群交集',
      '年度报告',
      '社交星轨',
      '表情包博物馆',
      '那年今日',
    ]) {
      expect(searchAppEntries(query).length, query).toBeGreaterThan(0);
    }

    // 还原 QQ 布局：收藏与设置在菜单内，邮箱置底，主页隐藏
    const qqLayout = MAIN_NAVIGATION_PRESET_LAYOUTS.qq;
    expect(railTopEntries(qqLayout).map((e) => e.id)).toEqual([
      'messages',
      'contacts',
      'qzone',
      'channel',
    ]);
    expect(railBottomEntries(qqLayout).map((e) => e.id)).toEqual(['mail']);
    expect(navigationEntries('workspace', true, true, qqLayout).map((e) => e.id)).toContain(
      'settings',
    );
    expect(navigationEntries('workspace', true, true, qqLayout).map((e) => e.id)).toContain(
      'collections',
    );

    // 隐藏消息并把「分析与洞察」置顶
    const custom = moveMainNavigationItem(
      moveMainNavigationItem(DEFAULT_MAIN_NAVIGATION_LAYOUT, 'messages', 'hidden'),
      'analysis',
      'top',
      0,
    );
    expect(railTopEntries(custom)[0]?.id).toBe('analysis');
    expect(navigationEntries('rail', true, true, custom).map((e) => e.id)).not.toContain(
      'messages',
    );
    expect(navigationEntries('workspace', true, true, custom).map((e) => e.id)).not.toContain(
      'messages',
    );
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
    expect(moreIds.slice(0, 5)).toEqual(['home', 'qzone', 'collections', 'channel', 'mail']);
    expect(navigationEntries('rail').map(({ id }) => id)).toContain('qzone');
  });

  it('竖版底栏与更多遵循 mainNavigationLayout 可见性与顺序（含 WeQ 助手，不展示频道私聊）', () => {
    const moreIds = navigationEntries('mobile-more').map(({ id }) => id);
    const searchIds = navigationEntries('search').map(({ id }) => id);
    expect(moreIds).toContain('channel');
    expect(moreIds).toContain('assistant');
    expect(moreIds).not.toContain('guild-direct');
    expect(searchIds).toContain('guild-direct');
    expect(searchIds).toContain('assistant');
    expect(navigationEntries('workspace').map(({ id }) => id)).toContain('channel');

    const hiddenContacts = moveMainNavigationItem(
      DEFAULT_MAIN_NAVIGATION_LAYOUT,
      'contacts',
      'hidden',
    );
    expect(navigationEntries('mobile-tabs', false, true, hiddenContacts).map((e) => e.id)).toEqual([
      'messages',
      'more',
    ]);
    const reordered = moveMainNavigationItem(DEFAULT_MAIN_NAVIGATION_LAYOUT, 'calendar', 'top', 0);
    expect(navigationEntries('mobile-more', true, true, reordered)[0]?.id).toBe('calendar');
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
      onOpenCalendar: vi.fn(),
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
      'analysis',
      'export',
      'calendar',
      'composition',
      'tools',
      'more',
    ])
      expect(actions.onViewChange).toHaveBeenCalledWith(view);
    expect(actions.onViewChange).not.toHaveBeenCalledWith('collections');
    expect(actions.onOpenCollection).toHaveBeenCalledOnce();
    expect(actions.onOpenSettings).toHaveBeenCalledOnce();
    expect(actions.onOpenDressUp).toHaveBeenCalledOnce();
    for (const tool of ['tasks', 'assistant', 'backfill', 'analysis'])
      expect(actions.onOpenTool).toHaveBeenCalledWith(tool);
    expect(actions.onOpenCalendar).toHaveBeenCalledWith('on-this-day');
    activateNavigation({ kind: 'composition' }, actions);
    expect(actions.onOpenTool).toHaveBeenCalledWith('composition');
    expect(actions.onOpenNotice).toHaveBeenCalledWith('friend');
    expect(actions.onOpenNotice).toHaveBeenCalledWith('group');
    activateNavigation({ kind: 'contact-overview' }, actions);
    expect(actions.onOpenContactOverview).toHaveBeenCalledTimes(2);
  });
});
