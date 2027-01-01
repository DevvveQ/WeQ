import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  LOCKED_MAIN_NAVIGATION_IDS,
  MAIN_NAVIGATION_ITEM_IDS,
  MAIN_NAVIGATION_PRESET_LAYOUTS,
  PAGE_NAVIGATION_IDS,
  TOOL_NAVIGATION_IDS,
  allowedZonesForMainNavigationId,
  canPlaceInZone,
  firstVisiblePageView,
  isMainNavigationVisible,
  isValidMainNavigationLayout,
  mainNavigationZoneOf,
  moveMainNavigationItem,
  normalizeMainNavigationLayout,
  reorderMainNavigationItem,
  setTasksPlacement,
} from '../src/common/main_navigation';
import { preferenceDefaults, validatePreferencePatch } from '../src/common/client_preferences';
import {
  DEFAULT_HOME_SETTINGS,
  normalizeHomeSettings,
  resolveEffectiveStartupPage,
} from '../src/common/home_settings';

describe('主导航与菜单四档布局偏好', () => {
  it('默认布局与实用平衡预设对齐，且 4 套预设各自覆盖全量 15 项无重复无越界', () => {
    expect(LOCKED_MAIN_NAVIGATION_IDS).toEqual(['tools']);
    expect(TOOL_NAVIGATION_IDS).toEqual(['announcements', 'assistant']);
    expect(PAGE_NAVIGATION_IDS).toEqual(
      expect.arrayContaining(['analysis', 'export', 'calendar', 'composition']),
    );
    for (const removed of [
      'backfill',
      'group-intersection',
      'annual',
      'star-orbit',
      'meme-museum',
      'on-this-day',
    ]) {
      expect(MAIN_NAVIGATION_ITEM_IDS).not.toContain(removed);
    }
    expect(DEFAULT_MAIN_NAVIGATION_LAYOUT).toEqual(MAIN_NAVIGATION_PRESET_LAYOUTS.balanced);
    expect(DEFAULT_MAIN_NAVIGATION_LAYOUT.menu).toEqual(
      expect.arrayContaining(['analysis', 'export', 'calendar', 'composition']),
    );
    expect(preferenceDefaults.mainNavigationLayout).toEqual(DEFAULT_MAIN_NAVIGATION_LAYOUT);
    expect(preferenceDefaults.showGlobalSearch).toBe(true);
    expect(preferenceDefaults.showMessageTimeSeconds).toBe(false);
    expect(preferenceDefaults.showMessageDevice).toBe('hover');

    for (const [name, layout] of Object.entries(MAIN_NAVIGATION_PRESET_LAYOUTS)) {
      expect(isValidMainNavigationLayout(layout), name).toBe(true);
      const all = [...layout.top, ...layout.bottom, ...layout.menu, ...layout.hidden];
      expect(new Set(all).size, `${name} 无重复`).toBe(MAIN_NAVIGATION_ITEM_IDS.length);
      expect(all.sort(), `${name} 全量 15 项`).toEqual([...MAIN_NAVIGATION_ITEM_IDS].sort());
      expect(layout.hidden, `${name} 不隐藏设置`).not.toContain('settings');
      for (const tool of TOOL_NAVIGATION_IDS) {
        expect(layout.top, `${name} 工具不进 top`).not.toContain(tool);
        expect(layout.bottom, `${name} 工具不进 bottom`).not.toContain(tool);
      }
    }

    // 核对 QQ NT 实测布局：收藏与设置在菜单内，邮箱置底，主页与装扮隐藏
    expect(MAIN_NAVIGATION_PRESET_LAYOUTS.qq.top).toEqual([
      'messages',
      'contacts',
      'qzone',
      'channel',
    ]);
    expect(MAIN_NAVIGATION_PRESET_LAYOUTS.qq.bottom).toEqual(['mail']);
    expect(MAIN_NAVIGATION_PRESET_LAYOUTS.qq.menu).toContain('collections');
    expect(MAIN_NAVIGATION_PRESET_LAYOUTS.qq.menu).toContain('settings');
    expect(MAIN_NAVIGATION_PRESET_LAYOUTS.qq.hidden).toContain('home');
    expect(MAIN_NAVIGATION_PRESET_LAYOUTS.qq.hidden).toContain('dressup');
    expect(MAIN_NAVIGATION_PRESET_LAYOUTS.dense.tasksPlacement).toBe('menu-expanded');
  });

  it('边界规则：设置可三档但不可隐藏，4 个新独立页解锁四档，2 个工具仅可菜单或隐藏，菜单按钮锁定', () => {
    expect(allowedZonesForMainNavigationId('settings')).toEqual(['top', 'bottom', 'menu']);
    expect(canPlaceInZone('settings', 'hidden')).toBe(false);
    expect(canPlaceInZone('messages', 'hidden')).toBe(true);
    expect(canPlaceInZone('home', 'hidden')).toBe(true);

    for (const page of ['export', 'analysis', 'calendar', 'composition'] as const) {
      expect(allowedZonesForMainNavigationId(page)).toEqual(['top', 'bottom', 'menu', 'hidden']);
      expect(canPlaceInZone(page, 'top')).toBe(true);
      expect(canPlaceInZone(page, 'bottom')).toBe(true);
      expect(canPlaceInZone(page, 'menu')).toBe(true);
      expect(canPlaceInZone(page, 'hidden')).toBe(true);
    }

    for (const tool of TOOL_NAVIGATION_IDS) {
      expect(allowedZonesForMainNavigationId(tool)).toEqual(['menu', 'hidden']);
      expect(canPlaceInZone(tool, 'top')).toBe(false);
      expect(canPlaceInZone(tool, 'bottom')).toBe(false);
    }

    // 校验器允许 4 个新独立页放入 top/bottom
    expect(
      isValidMainNavigationLayout({
        ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
        top: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.top, 'export', 'calendar'],
        bottom: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.bottom, 'analysis', 'composition'],
        menu: DEFAULT_MAIN_NAVIGATION_LAYOUT.menu.filter(
          (id) => !['export', 'calendar', 'analysis', 'composition'].includes(id),
        ),
      }),
    ).toBe(true);

    // 校验器拒绝越界、未知项（含已移除的 backfill）和重复
    expect(
      isValidMainNavigationLayout({
        ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
        bottom: [],
        hidden: ['settings'],
      }),
    ).toBe(false);
    expect(
      isValidMainNavigationLayout({
        ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
        top: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.top, 'announcements'],
        menu: DEFAULT_MAIN_NAVIGATION_LAYOUT.menu.filter((id) => id !== 'announcements'),
      }),
    ).toBe(false);
    expect(
      isValidMainNavigationLayout({
        ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
        menu: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.menu, 'backfill'],
      }),
    ).toBe(false);
    expect(
      isValidMainNavigationLayout({
        ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
        top: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.top, 'tools'],
      }),
    ).toBe(false);

    expect(() =>
      validatePreferencePatch({
        mainNavigationLayout: MAIN_NAVIGATION_PRESET_LAYOUTS.qq,
        showGlobalSearch: false,
        showMessageTimeSeconds: true,
      }),
    ).not.toThrow();
    expect(() =>
      validatePreferencePatch({
        mainNavigationLayout: {
          ...DEFAULT_MAIN_NAVIGATION_LAYOUT,
          hidden: ['settings'] as never,
          bottom: [],
        },
      }),
    ).toThrow('mainNavigationLayout');
  });

  it('兼容旧两区结构与旧 showHome=false 幂等归一化，并自动修复越界项', () => {
    const fromLegacyHiddenHome = normalizeMainNavigationLayout(undefined, {
      legacyShowHome: false,
    });
    expect(isMainNavigationVisible(fromLegacyHiddenHome, 'home')).toBe(false);
    expect(firstVisiblePageView(fromLegacyHiddenHome)).toBe('messages');

    const fromLegacyTwoZone = normalizeMainNavigationLayout(
      {
        rail: ['contacts', 'mail'],
        workspace: ['analysis', 'star-orbit', 'on-this-day'],
      },
      { legacyShowHome: true },
    );
    expect(fromLegacyTwoZone.top.slice(0, 4)).toEqual(['home', 'messages', 'contacts', 'mail']);
    expect(fromLegacyTwoZone.bottom).toContain('settings');
    expect(fromLegacyTwoZone.menu).toContain('analysis');
    expect(fromLegacyTwoZone.menu).toContain('calendar');
    expect(fromLegacyTwoZone.menu).not.toContain('star-orbit');
    expect(fromLegacyTwoZone.menu).not.toContain('on-this-day');
    expect(fromLegacyTwoZone.menu).toContain('announcements');
    expect(fromLegacyTwoZone.menu).toContain('assistant');

    // 旧四档配置平滑折叠：旧版一级项（群交集/年度报告/社交星轨/表情包博物馆 → analysis，那年今日 → calendar）去重落位
    const legacyConsolidatedRaw = {
      top: ['home', 'messages', 'contacts', 'annual'],
      bottom: ['settings'],
      menu: ['analysis', 'group-intersection', 'star-orbit', 'meme-museum', 'on-this-day'],
      hidden: ['calendar', 'export'],
      tasksPlacement: 'menu-entry',
    };
    // 老用户落盘的旧布局必须通过校验（避免 ClientStateStore.read / 备份恢复抛错），再由 normalize 折叠
    expect(isValidMainNavigationLayout(legacyConsolidatedRaw)).toBe(true);
    expect(() =>
      validatePreferencePatch({ mainNavigationLayout: legacyConsolidatedRaw as never }),
    ).not.toThrow();
    const fromLegacyConsolidated = normalizeMainNavigationLayout(legacyConsolidatedRaw);
    expect(fromLegacyConsolidated.top).toContain('analysis');
    expect(fromLegacyConsolidated.menu).not.toContain('analysis');
    expect(fromLegacyConsolidated.menu).toContain('calendar');
    expect(fromLegacyConsolidated.hidden).not.toContain('calendar');
    expect(fromLegacyConsolidated.hidden).toContain('export');

    // 旧版尚未有 calendar 一级项但 hidden 含 on-this-day 时，不把新聚合页 calendar 误隐藏
    const fromLegacyPreCalendar = normalizeMainNavigationLayout({
      top: ['messages', 'contacts', 'qzone', 'channel'],
      bottom: ['mail'],
      menu: ['collections', 'settings', 'analysis', 'export', 'composition'],
      hidden: [
        'home',
        'dressup',
        'group-intersection',
        'annual',
        'star-orbit',
        'meme-museum',
        'on-this-day',
      ],
      tasksPlacement: 'menu-entry',
    });
    expect(fromLegacyPreCalendar.menu).toContain('calendar');
    expect(fromLegacyPreCalendar.hidden).not.toContain('calendar');

    // 旧 QQ 预设迁移：analysis/calendar 在 menu，旧娱乐项在 hidden，校验通过且不把 analysis/calendar 误降到 hidden
    const legacyQqRaw = {
      top: ['messages', 'contacts', 'qzone', 'channel'],
      bottom: ['mail'],
      menu: ['collections', 'settings', 'analysis', 'export', 'calendar', 'composition'],
      hidden: [
        'home',
        'dressup',
        'group-intersection',
        'annual',
        'star-orbit',
        'meme-museum',
        'on-this-day',
      ],
      tasksPlacement: 'menu-entry',
    };
    expect(isValidMainNavigationLayout(legacyQqRaw)).toBe(true);
    const fromLegacyQq = normalizeMainNavigationLayout(legacyQqRaw);
    expect(fromLegacyQq.menu).toContain('analysis');
    expect(fromLegacyQq.menu).toContain('calendar');
    expect(fromLegacyQq.hidden).not.toContain('analysis');
    expect(fromLegacyQq.hidden).not.toContain('calendar');

    // 旧四档配置平滑迁移：静默忽略已移除的 backfill，既有 export/analysis/composition 保留原区，新增 calendar 自动补入默认 menu
    const fromLegacyWithBackfill = normalizeMainNavigationLayout({
      top: ['home', 'messages', 'contacts'],
      bottom: ['settings'],
      menu: ['analysis', 'backfill', 'announcements'],
      hidden: ['export', 'composition'],
      tasksPlacement: 'menu-entry',
    });
    expect(fromLegacyWithBackfill.menu).not.toContain('backfill');
    expect(fromLegacyWithBackfill.menu).toContain('analysis');
    expect(fromLegacyWithBackfill.menu).toContain('calendar');
    expect(fromLegacyWithBackfill.hidden).toContain('export');
    expect(fromLegacyWithBackfill.hidden).toContain('composition');

    // 脏数据（纯工具放 top、设置放 hidden）会被安全归位；已升级独立页（export）保留在 top
    const sanitized = normalizeMainNavigationLayout({
      top: ['announcements', 'export', 'messages'],
      bottom: [],
      menu: [],
      hidden: ['settings', 'home'],
      tasksPlacement: 'menu-expanded',
    });
    expect(sanitized.top).not.toContain('announcements');
    expect(sanitized.menu).toContain('announcements');
    expect(sanitized.top).toContain('export');
    expect(sanitized.hidden).not.toContain('settings');
    expect(sanitized.bottom).toContain('settings');
    expect(sanitized.tasksPlacement).toBe('menu-expanded');
  });

  it('支持四档移动、同区重排、任务三态与隐藏全部独立页时安全回落至设置', () => {
    let layout = moveMainNavigationItem(DEFAULT_MAIN_NAVIGATION_LAYOUT, 'settings', 'menu', 0);
    expect(mainNavigationZoneOf(layout, 'settings')).toBe('menu');
    expect(layout.menu[0]).toBe('settings');

    // 尝试隐藏设置应被忽略
    const attemptHideSettings = moveMainNavigationItem(layout, 'settings', 'hidden');
    expect(mainNavigationZoneOf(attemptHideSettings, 'settings')).toBe('menu');

    // 尝试将纯工具放 top 应被忽略，而新独立页可置顶/置底
    const attemptPinTool = moveMainNavigationItem(layout, 'announcements', 'top');
    expect(mainNavigationZoneOf(attemptPinTool, 'announcements')).toBe('menu');
    const pinnedCalendar = moveMainNavigationItem(layout, 'calendar', 'top', 0);
    expect(mainNavigationZoneOf(pinnedCalendar, 'calendar')).toBe('top');
    expect(pinnedCalendar.top[0]).toBe('calendar');

    layout = reorderMainNavigationItem(layout, 'top', 'contacts', -1);
    expect(layout.top.indexOf('contacts')).toBe(1);

    layout = setTasksPlacement(layout, 'hidden');
    expect(layout.tasksPlacement).toBe('hidden');

    // 隐藏消息和主页时，启动页与回退视图正确落到首个可见页
    let hiddenBoth = moveMainNavigationItem(DEFAULT_MAIN_NAVIGATION_LAYOUT, 'home', 'hidden');
    hiddenBoth = moveMainNavigationItem(hiddenBoth, 'messages', 'hidden');
    expect(firstVisiblePageView(hiddenBoth)).toBe('contacts');
    expect(resolveEffectiveStartupPage('home', DEFAULT_HOME_SETTINGS, hiddenBoth)).toBe('last');
    expect(resolveEffectiveStartupPage('messages', DEFAULT_HOME_SETTINGS, hiddenBoth)).toBe('last');

    // 极端情况：隐藏全部 17 个独立页，最终回落到不可隐藏的 settings
    let allPagesHidden = DEFAULT_MAIN_NAVIGATION_LAYOUT;
    for (const id of PAGE_NAVIGATION_IDS) {
      allPagesHidden = moveMainNavigationItem(allPagesHidden, id, 'hidden');
    }
    expect(firstVisiblePageView(allPagesHidden)).toBe('settings');
  });

  it('主页设置默认开启那年今日回忆胶囊并支持显式关闭', () => {
    expect(DEFAULT_HOME_SETTINGS.showOnThisDay).toBe(true);
    expect(normalizeHomeSettings({}).showOnThisDay).toBe(true);
    expect(normalizeHomeSettings({ showOnThisDay: false }).showOnThisDay).toBe(false);
  });
});
