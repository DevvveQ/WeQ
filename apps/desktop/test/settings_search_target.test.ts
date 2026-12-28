import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BeforeLoginSettingsContext } from '../src/renderer/src/components/settings/controls.shared';
import SettingsSearchResults from '../src/renderer/src/components/settings/SettingsSearchResults';
import {
  findSettingElement,
  revealSetting,
} from '../src/renderer/src/components/settings/searchTarget';

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('稳定设置项定位', () => {
  it('稳定 ID 优先于重名或旧标签，展开包含它的折叠区域但不触发操作', () => {
    const root = document.createElement('div');
    const wrong = document.createElement('h3');
    wrong.textContent = '旧标签';
    const outer = document.createElement('details');
    const inner = document.createElement('details');
    const entry = document.createElement('button');
    entry.dataset.settingId = 'fixture-option';
    entry.textContent = '新标签';
    entry.onclick = vi.fn();
    inner.append(entry);
    outer.append(inner);
    root.append(wrong, outer);
    document.body.append(root);
    const target = { item: '旧标签', settingId: 'fixture-option' };
    expect(findSettingElement(root, target)).toBe(entry);
    const cleanup = revealSetting(root, target);
    expect(outer.open).toBe(true);
    expect(inner.open).toBe(true);
    expect(document.activeElement).toBe(entry);
    expect(entry.onclick).not.toHaveBeenCalled();
    cleanup();
    expect(entry.hasAttribute('data-search-highlight')).toBe(false);
    expect(entry.hasAttribute('tabindex')).toBe(false);
  });

  it('条件不可用时定位带原因的摘要，后续异步变化不会把焦点抢走', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const cleanup = revealSetting(root, { settingId: 'conditional-option' });
    const summary = document.createElement('p');
    summary.dataset.settingId = 'conditional-option';
    summary.textContent = '当前来源不可用';
    root.append(summary);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(summary.dataset.searchHighlight).toBe('true');
    const other = document.createElement('button');
    root.append(other);
    other.focus();
    summary.textContent = '状态已更新';
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(document.activeElement).toBe(other);
    cleanup();
  });
  it('禁用入口高亮不执行，焦点落到可用的所在行并恢复临时 tabindex', () => {
    const root = document.createElement('div'),
      row = document.createElement('div'),
      button = document.createElement('button');
    row.className = 'weq-set-row';
    button.disabled = true;
    button.dataset.settingId = 'disabled-action';
    button.onclick = vi.fn();
    row.append(button);
    root.append(row);
    document.body.append(root);
    const cleanup = revealSetting(root, { settingId: 'disabled-action' });
    expect(document.activeElement).toBe(row);
    expect(button.dataset.searchHighlight).toBe('true');
    expect(button.onclick).not.toHaveBeenCalled();
    cleanup();
    expect(row.hasAttribute('tabindex')).toBe(false);
  });
  it('按钮内的稳定标签定位到按钮本身，保留原键盘顺序且不激活', () => {
    const root = document.createElement('div'),
      button = document.createElement('button'),
      label = document.createElement('span');
    button.tabIndex = 0;
    button.onclick = vi.fn();
    label.dataset.settingId = 'button-label';
    button.append(label);
    root.append(button);
    document.body.append(root);
    const cleanup = revealSetting(root, { settingId: 'button-label' });
    expect(document.activeElement).toBe(button);
    expect(button.tabIndex).toBe(0);
    expect(button.onclick).not.toHaveBeenCalled();
    button.tabIndex = -1;
    cleanup();
    expect(button.tabIndex).toBe(-1);
    expect(label.hasAttribute('tabindex')).toBe(false);
  });
});

describe('设置搜索结果展示', () => {
  it('高亮命中词、展示别名原因、区分同名项分组，并在登录前标出账号页提示', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (keyword: string, beforeLogin = false) =>
      act(() =>
        root.render(
          h(
            BeforeLoginSettingsContext.Provider,
            { value: beforeLogin },
            h(SettingsSearchResults, {
              keyword,
              surface: 'desktop',
              onSelect: vi.fn(),
            }),
          ),
        ),
      );
    try {
      render('暗色模式');
      expect(host.querySelector('.weq-settings-result-match')?.textContent).toBe('匹配：暗色模式');
      expect(host.querySelector('.weq-settings-result-match mark')?.textContent).toBe('暗色模式');

      render('图片处理偏好');
      const labels = [...host.querySelectorAll('.weq-settings-result-label small')].map(
        (node) => node.textContent,
      );
      expect(labels.length).toBeGreaterThanOrEqual(4);
      expect(labels.some((text) => text?.includes(' / '))).toBe(true);
      expect(host.querySelector('.weq-settings-result-label mark')?.textContent).toBe(
        '图片处理偏好',
      );

      render('凭据管理', true);
      expect(host.textContent).toContain('需先打开 QQ 账号');

      render('撤回 通知');
      const marks = [...host.querySelectorAll('mark')].map((node) => node.textContent);
      expect(marks).toContain('撤回');
      expect(marks).toContain('通知');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
