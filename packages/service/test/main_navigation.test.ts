import { describe, expect, it } from 'vitest';
import {
  CUSTOMIZABLE_MAIN_NAVIGATION_IDS,
  DEFAULT_MAIN_NAVIGATION_LAYOUT,
  LOCKED_MAIN_NAVIGATION_IDS,
  isValidMainNavigationLayout,
  mainNavigationZoneOf,
  moveMainNavigationItem,
  normalizeMainNavigationLayout,
  reorderMainNavigationItem,
  toggleMainNavigationZone,
} from '../src/common/main_navigation';
import { preferenceDefaults, validatePreferencePatch } from '../src/common/client_preferences';
import { DEFAULT_HOME_SETTINGS, normalizeHomeSettings } from '../src/common/home_settings';

describe('主导航与菜单布局偏好', () => {
  it('默认布局保持左栏精干，低频与新独立页收进菜单工具区且不含锁定项', () => {
    expect(LOCKED_MAIN_NAVIGATION_IDS).toEqual(['messages', 'settings', 'menu']);
    expect(DEFAULT_MAIN_NAVIGATION_LAYOUT.rail).toEqual([
      'contacts',
      'qzone',
      'channel',
      'mail',
      'collections',
    ]);
    expect(DEFAULT_MAIN_NAVIGATION_LAYOUT.workspace).toEqual([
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
    expect(preferenceDefaults.mainNavigationLayout).toEqual(DEFAULT_MAIN_NAVIGATION_LAYOUT);
    for (const locked of LOCKED_MAIN_NAVIGATION_IDS) {
      expect(CUSTOMIZABLE_MAIN_NAVIGATION_IDS as readonly string[]).not.toContain(locked);
    }
  });

  it('校验拒绝锁定项、重复项、跨区重名和非法字段', () => {
    expect(isValidMainNavigationLayout(DEFAULT_MAIN_NAVIGATION_LAYOUT)).toBe(true);
    expect(isValidMainNavigationLayout({ rail: ['messages'], workspace: [] })).toBe(false);
    expect(isValidMainNavigationLayout({ rail: ['settings'], workspace: [] })).toBe(false);
    expect(isValidMainNavigationLayout({ rail: ['contacts', 'contacts'], workspace: [] })).toBe(
      false,
    );
    expect(isValidMainNavigationLayout({ rail: ['contacts'], workspace: ['contacts'] })).toBe(
      false,
    );
    expect(isValidMainNavigationLayout({ rail: ['unknown-id'], workspace: [] })).toBe(false);
    expect(isValidMainNavigationLayout({ rail: [], workspace: [], extra: true })).toBe(false);
    expect(() =>
      validatePreferencePatch({ mainNavigationLayout: DEFAULT_MAIN_NAVIGATION_LAYOUT }),
    ).not.toThrow();
    expect(() =>
      validatePreferencePatch({
        mainNavigationLayout: { rail: ['messages'] as never, workspace: [] },
      }),
    ).toThrow('mainNavigationLayout');
  });

  it('归一化自动剔除未知/重复项并补回新增版本入口到默认分区', () => {
    const normalized = normalizeMainNavigationLayout({
      rail: ['annual', 'contacts', 'contacts', 'messages'],
      workspace: ['qzone', 'unknown'],
    });
    expect(normalized.rail.slice(0, 2)).toEqual(['annual', 'contacts']);
    expect(normalized.workspace[0]).toBe('qzone');
    expect(normalized.rail).toContain('mail');
    expect(normalized.workspace).toContain('star-orbit');
    expect(normalized.workspace).toContain('meme-museum');
    expect(normalized.workspace).toContain('on-this-day');
    expect([...normalized.rail, ...normalized.workspace].sort()).toEqual(
      [...CUSTOMIZABLE_MAIN_NAVIGATION_IDS].sort(),
    );
  });

  it('支持同区上下重排、跨区拖拽定位与一键固定/取消固定', () => {
    const pinned = toggleMainNavigationZone(DEFAULT_MAIN_NAVIGATION_LAYOUT, 'star-orbit');
    expect(mainNavigationZoneOf(pinned, 'star-orbit')).toBe('rail');
    expect(pinned.rail.at(-1)).toBe('star-orbit');
    expect(pinned.workspace).not.toContain('star-orbit');

    const movedUp = reorderMainNavigationItem(pinned, 'rail', 'star-orbit', -2);
    expect(movedUp.rail.indexOf('star-orbit')).toBe(pinned.rail.length - 3);

    const movedToWorkspaceTop = moveMainNavigationItem(movedUp, 'contacts', 'workspace', 0);
    expect(movedToWorkspaceTop.workspace[0]).toBe('contacts');
    expect(movedToWorkspaceTop.rail).not.toContain('contacts');

    const unpinned = toggleMainNavigationZone(movedToWorkspaceTop, 'star-orbit');
    expect(mainNavigationZoneOf(unpinned, 'star-orbit')).toBe('workspace');
  });

  it('主页设置默认开启那年今日回忆胶囊并支持显式关闭', () => {
    expect(DEFAULT_HOME_SETTINGS.showOnThisDay).toBe(true);
    expect(normalizeHomeSettings({}).showOnThisDay).toBe(true);
    expect(normalizeHomeSettings({ showOnThisDay: false }).showOnThisDay).toBe(false);
  });
});
