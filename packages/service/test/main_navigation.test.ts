import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  LOCKED_MAIN_NAVIGATION_IDS,
  MAIN_NAVIGATION_ITEM_IDS,
  MAIN_NAVIGATION_PRESET_LAYOUTS,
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
  it('默认布局与实用平衡预设对齐，且 4 套预设各自覆盖全量 20 项无重复无越界', () => {
    expect(LOCKED_MAIN_NAVIGATION_IDS).toEqual(['tools']);
    expect(DEFAULT_MAIN_NAVIGATION_LAYOUT).toEqual(MAIN_NAVIGATION_PRESET_LAYOUTS.balanced);
    expect(preferenceDefaults.mainNavigationLayout).toEqual(DEFAULT_MAIN_NAVIGATION_LAYOUT);
    expect(preferenceDefaults.showGlobalSearch).toBe(true);
    expect(preferenceDefaults.showMessageTimeSeconds).toBe(false);
    expect(preferenceDefaults.showMessageDevice).toBe('hover');

    for (const [name, layout] of Object.entries(MAIN_NAVIGATION_PRESET_LAYOUTS)) {
      expect(isValidMainNavigationLayout(layout), name).toBe(true);
      const all = [...layout.top, ...layout.bottom, ...layout.menu, ...layout.hidden];
      expect(new Set(all).size, `${name} 无重复`).toBe(MAIN_NAVIGATION_ITEM_IDS.length);
      expect(all.sort(), `${name} 全量 20 项`).toEqual([...MAIN_NAVIGATION_ITEM_IDS].sort());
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

  it('边界规则：设置可三档但不可隐藏，6 个工具仅可菜单或隐藏，菜单按钮锁定', () => {
    expect(allowedZonesForMainNavigationId('settings')).toEqual(['top', 'bottom', 'menu']);
    expect(canPlaceInZone('settings', 'hidden')).toBe(false);
    expect(canPlaceInZone('messages', 'hidden')).toBe(true);
    expect(canPlaceInZone('home', 'hidden')).toBe(true);

    for (const tool of TOOL_NAVIGATION_IDS) {
      expect(allowedZonesForMainNavigationId(tool)).toEqual(['menu', 'hidden']);
      expect(canPlaceInZone(tool, 'top')).toBe(false);
      expect(canPlaceInZone(tool, 'bottom')).toBe(false);
    }

    // 校验器拒绝越界和重复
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
        top: [...DEFAULT_MAIN_NAVIGATION_LAYOUT.top, 'export'],
        menu: DEFAULT_MAIN_NAVIGATION_LAYOUT.menu.filter((id) => id !== 'export'),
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
        workspace: ['analysis', 'star-orbit'],
      },
      { legacyShowHome: true },
    );
    expect(fromLegacyTwoZone.top.slice(0, 4)).toEqual(['home', 'messages', 'contacts', 'mail']);
    expect(fromLegacyTwoZone.bottom).toContain('settings');
    expect(fromLegacyTwoZone.menu).toContain('analysis');
    expect(fromLegacyTwoZone.menu).toContain('star-orbit');
    expect(fromLegacyTwoZone.menu).toContain('announcements');
    expect(fromLegacyTwoZone.menu).toContain('assistant');

    // 脏数据（工具放 top、设置放 hidden）会被安全归位
    const sanitized = normalizeMainNavigationLayout({
      top: ['export', 'messages'],
      bottom: [],
      menu: [],
      hidden: ['settings', 'home'],
      tasksPlacement: 'menu-expanded',
    });
    expect(sanitized.top).not.toContain('export');
    expect(sanitized.menu).toContain('export');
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

    // 尝试将工具放 top 应被忽略
    const attemptPinTool = moveMainNavigationItem(layout, 'analysis', 'top');
    expect(mainNavigationZoneOf(attemptPinTool, 'analysis')).toBe('menu');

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

    // 极端情况：隐藏全部 13 个独立页，最终回落到不可隐藏的 settings
    let allPagesHidden = DEFAULT_MAIN_NAVIGATION_LAYOUT;
    for (const id of [
      'home',
      'messages',
      'contacts',
      'qzone',
      'channel',
      'mail',
      'collections',
      'dressup',
      'group-intersection',
      'annual',
      'star-orbit',
      'meme-museum',
      'on-this-day',
    ] as const) {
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
