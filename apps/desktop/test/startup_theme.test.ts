// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const script = readFileSync('src/renderer/public/startup-theme.js', 'utf8');
function render(values: Record<string, string>, systemDark: boolean, window = {}) {
  const root = {
    dataset: {} as Record<string, string>,
    style: { colorScheme: '', setProperty: vi.fn() },
  };
  runInNewContext(script, {
    window,
    document: { documentElement: root },
    localStorage: { getItem: (key: string) => values[key] ?? null },
    matchMedia: () => ({ matches: systemDark }),
  });
  return root;
}
it.each(['light', 'dark'])('最早首屏读取显式 %s 偏好，不跟相反的系统主题闪烁', (theme) => {
  const root = render(
    { 'weq.theme-preference': theme, 'weq.theme-accent': '#198754' },
    theme === 'light',
  );
  expect(root.dataset.theme).toBe(theme);
  expect(root.style.setProperty).toHaveBeenCalledWith('--weq-accent-custom', '#198754');
});
it('Remote 首屏在关闭同步时用手机预设，开启时继续用共享色', () => {
  const cache = { 'weq.theme-accent': '#198754' };
  for (const window of [
    { weqRemoteThemeAccent: '#8b5cf6' },
    { weqRemoteLinks: { themeAccent: () => '#8b5cf6' } },
  ]) {
    expect(render(cache, false, window).style.setProperty).toHaveBeenCalledWith(
      '--weq-accent-custom',
      '#8b5cf6',
    );
  }
  expect(render(cache, false, { weqRemoteThemeAccent: '' }).style.setProperty).toHaveBeenCalledWith(
    '--weq-accent-custom',
    '#198754',
  );
});
it('共享快照优先于旧本地值，显式空主题色不回灌旧值', () => {
  const root = render(
    {
      'weq.sync.v1:server': '"fixture"',
      'weq.sync.v1:fixture:shared': JSON.stringify({
        revision: 1,
        values: { preference: 'dark', accent: '' },
      }),
      'weq.theme-preference': 'light',
      'weq.theme-accent': '#198754',
    },
    false,
  );
  expect(root.dataset.theme).toBe('dark');
  expect(root.style.setProperty).not.toHaveBeenCalled();
});
it('没有偏好或缓存损坏都跟随系统，不中止启动', () => {
  expect(render({}, true).dataset.theme).toBe('dark');
  expect(render({ 'weq.sync.v1:server': '{broken' }, false).dataset.theme).toBe('light');
});

it('派生主题变量缓存命中时首帧直接写齐外观变量，模式或强调色不匹配时不误用旧值', () => {
  const cached = JSON.stringify({
    mode: 'dark',
    accent: '#198754',
    background: 'paper',
    componentStyle: 'yunli',
    density: 'compact',
    vars: {
      on: '#ffffff',
      ink: '#63e6be',
      hover: '#157347',
      solid: '#198754',
      solidFg: '#ffffff',
      solidHover: '#146c43',
    },
  });
  const hit = render(
    {
      'weq.theme-preference': 'dark',
      'weq.theme-accent': '#198754',
      'weq.theme-resolved-vars.v1': cached,
    },
    true,
  );
  expect(hit.dataset.componentStyle).toBe('yunli');
  expect(hit.dataset.background).toBe('paper');
  expect(hit.dataset.density).toBe('compact');
  expect(hit.style.setProperty).toHaveBeenCalledWith('--weq-accent-ink', '#63e6be');
  expect(hit.style.setProperty).toHaveBeenCalledWith('--weq-accent-solid', '#198754');

  const miss = render(
    {
      'weq.theme-preference': 'light',
      'weq.theme-accent': '#198754',
      'weq.theme-resolved-vars.v1': cached,
    },
    false,
  );
  expect(miss.style.setProperty).toHaveBeenCalledWith('--weq-accent-custom', '#198754');
  expect(miss.style.setProperty).not.toHaveBeenCalledWith('--weq-accent-ink', '#63e6be');
});
