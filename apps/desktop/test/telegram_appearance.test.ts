// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { componentStyles } from '../src/renderer/src/state/theme';
import { accentColors, contrastRatio, mix } from '../src/shared/theme_colors';

const RENDERER_ROOT = join(process.cwd(), 'src/renderer/src');

function extractTopLevelSelectors(css: string): string[] {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors: string[] = [];
  const walk = (start: number, end: number) => {
    let pos = start;
    while (pos < end) {
      while (pos < end && /\s/.test(cleaned[pos]!)) pos += 1;
      if (pos >= end) break;
      let j = pos;
      while (j < end && !'{};'.includes(cleaned[j]!)) j += 1;
      if (j >= end) break;
      const ch = cleaned[j]!;
      const header = cleaned.slice(pos, j).replace(/\s+/g, ' ').trim();
      if (ch === ';') {
        pos = j + 1;
        continue;
      }
      if (ch === '}') break;
      let depth = 1;
      let k = j + 1;
      while (k < end && depth > 0) {
        if (cleaned[k] === '{') depth += 1;
        else if (cleaned[k] === '}') depth -= 1;
        k += 1;
      }
      if (header.startsWith('@')) {
        if (/^@(media|supports|layer|container)\b/.test(header)) {
          walk(j + 1, k - 1);
        }
      } else {
        selectors.push(header);
      }
      pos = k;
    }
  };
  walk(0, cleaned.length);
  return selectors;
}

function splitTopLevelCommas(selector: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (const ch of selector) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

describe('电报组件风格与电报墙配色', () => {
  it('componentStyles 包含「电报」风格且样式表无选择器泄漏', () => {
    expect(componentStyles).toContainEqual({ value: 'telegram', label: '电报' });

    const css = readFileSync(join(RENDERER_ROOT, 'styles/telegram-appearance.css'), 'utf8');
    const openBraces = (css.match(/\{/g) ?? []).length;
    const closeBraces = (css.match(/\}/g) ?? []).length;
    expect(openBraces).toBeGreaterThan(20);
    expect(openBraces).toBe(closeBraces);

    const selectors = extractTopLevelSelectors(css);
    expect(selectors.length).toBeGreaterThan(20);
    for (const sel of selectors) {
      for (const part of splitTopLevelCommas(sel)) {
        const scoped =
          part.includes("data-component-style='telegram'") ||
          part.includes("data-component-preview='telegram'");
        expect(scoped, `选择器泄漏到非 telegram 风格: ${part}`).toBe(true);
      }
    }
  });

  it('电报风格声明了实色栏位、无尾巴圆润气泡、悬浮日期胶囊与浅/深预览样式', () => {
    const css = readFileSync(join(RENDERER_ROOT, 'styles/telegram-appearance.css'), 'utf8');
    expect(css).toContain('--weq-bubble-radius: 16px;');
    expect(css).toContain('backdrop-filter: none;');
    expect(css).toContain('.message-time-divider');
    expect(css).toContain(".weq-style-preview[data-component-preview='telegram']");
    expect(css).toContain(
      "html[data-theme='dark'] .weq-style-preview[data-component-preview='telegram']",
    );
  });

  it('电报墙在浅色与深色下升级为鼠尾草绿 / 深蓝灰涂鸦渐变，并与设置页预览同步', () => {
    const indexCss = readFileSync(join(RENDERER_ROOT, 'styles/index.css'), 'utf8');
    const compCss = readFileSync(join(RENDERER_ROOT, 'styles/component-appearance.css'), 'utf8');

    expect(indexCss).toContain("html[data-background='telegram']");
    expect(indexCss).toContain("html[data-theme='dark'][data-background='telegram']");
    expect(indexCss).toContain('#d4e4d3');
    expect(indexCss).toContain('#0e1722');
    expect(indexCss).toContain('chat-doodle-tile.svg');

    expect(compCss).toContain(".weq-background-preview[data-background-preview='telegram']");
    expect(compCss).toContain(
      "html[data-theme='dark'] .weq-background-preview[data-background-preview='telegram']",
    );
    expect(compCss).toContain('#d4e4d3');
    expect(compCss).toContain('#0e1722');
  });

  it('电报己方气泡与深色选中态在全 RGB 强调色网格下保持 WCAG AA 可读对比度', () => {
    const accents = ['#2aabee', '#8b5cf6', '#0099ff', '#ffffff', '#000000', '#fff3a1', '#075c30'];
    for (let r = 0; r <= 255; r += 51) {
      for (let g = 0; g <= 255; g += 51) {
        for (let b = 0; b <= 255; b += 51) {
          accents.push(`#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`);
        }
      }
    }

    for (const accent of accents) {
      const lightBubble = mix('#f4f8fb', accent, 0.17);
      const lightInk = accentColors(accent, 'light').ink;
      expect(contrastRatio('#14191f', lightBubble)).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(lightInk, lightBubble)).toBeGreaterThanOrEqual(4.5);

      const darkBubble = mix('#213244', accent, 0.21);
      const darkInk = accentColors(accent, 'dark').ink;
      const darkLink = mix(darkInk, '#ffffff', 0.22);
      expect(contrastRatio('#eef4fa', darkBubble)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(darkLink, darkBubble)).toBeGreaterThanOrEqual(4.5);

      const darkSelection = mix('#1e3145', accent, 0.21);
      expect(contrastRatio('#eef4fa', darkSelection)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio('#c9d8e6', darkSelection)).toBeGreaterThanOrEqual(4.5);
    }

    // 悬浮日期胶囊即使叠在最极端的纯白背景上也达到 AA 对比度。
    const dateOnWhite = mix('#ffffff', '#14202c', 0.62);
    expect(contrastRatio('#ffffff', dateOnWhite)).toBeGreaterThanOrEqual(4.5);
  });

  it('通用组件样式不再误给贴纸媒体与无框菜单/悬浮按钮套边框，电报搜索与会话选中行保持无多余外框', () => {
    const compCss = readFileSync(join(RENDERER_ROOT, 'styles/component-appearance.css'), 'utf8');
    const tgCss = readFileSync(join(RENDERER_ROOT, 'styles/telegram-appearance.css'), 'utf8');
    const formCss = readFileSync(join(RENDERER_ROOT, 'styles/form-controls.css'), 'utf8');

    // component-appearance 的通用按钮加框规则应排除 telegram 风格以及媒体/无框工具按钮。
    const borderRuleMatch = compCss.match(
      /html\[data-component-style\]\[data-theme\]:not\(\[data-component-style='classic'\]\)[\s\S]*?border-style:\s*solid;/,
    );
    expect(borderRuleMatch).not.toBeNull();
    const borderRule = borderRuleMatch![0];
    expect(borderRule).toContain("[data-component-style='telegram']");
    for (const excluded of [
      '.qq-media-action',
      '.weq-workspace-control',
      '.weq-workspace-customize-btn',
      '.weq-workspace-pin-btn',
      '.weq-msg-hover-btn',
    ]) {
      expect(borderRule, `通用按钮边框规则应排除 ${excluded}`).toContain(excluded);
    }

    // 电报风格会话选中行用透明边框 + padding-box 留缝，不再叠 inset 描边阴影；菜单操作项去硬框。
    expect(tgCss).toContain('--weq-tg-selection-shadow: none;');
    expect(tgCss).toContain('background-clip: padding-box;');
    expect(tgCss).toContain('.weq-workspace-menu.is-compact');

    // form-controls 为电报风格搜索框（含顶栏搜索）提供无硬框胶囊覆写。
    expect(formCss).toContain(":where(html[data-component-style='telegram'] *)");
    expect(formCss).toContain('--weq-tg-titlebar-search-bg');
  });

  it('气泡内角标、媒体胶囊时间、实色选中行小徽标与琉璃折叠时间均保持正确配色与优先级', () => {
    const bubbleCss = readFileSync(join(RENDERER_ROOT, 'styles/bubble-layout.css'), 'utf8');
    const tgCss = readFileSync(join(RENDERER_ROOT, 'styles/telegram-appearance.css'), 'utf8');
    const compCss = readFileSync(join(RENDERER_ROOT, 'styles/component-appearance.css'), 'utf8');
    const liuliCss = readFileSync(join(RENDERER_ROOT, 'styles/liuli-appearance.css'), 'utf8');

    // 1. 气泡内 .bot-badge 不再把实心蓝底上的白图标覆写为浅灰。
    const botBadgeRule = bubbleCss.match(/\.weq-bubble-inside-sender\s+\.bot-badge\s*\{[^}]*\}/);
    expect(botBadgeRule).not.toBeNull();
    expect(botBadgeRule![0]).not.toMatch(/\bcolor\s*:/);

    // 2. 气泡内群头衔选择器优先级高于 .member-badge.owner/.admin（0,3,0 > 0,2,0）。
    expect(bubbleCss).toContain(
      '.weq-bubble-inside-header .weq-bubble-inside-badge > .member-badge',
    );

    // 3. 媒体深色胶囊时间及失败状态在己方气泡与全皮肤下维持纯白 / 浅红高对比。
    expect(bubbleCss).toContain(
      'html .message-line.mine .message-bubble .weq-bubble-time-media .weq-bubble-inside-time',
    );
    expect(bubbleCss).toContain(
      '.weq-bubble-time-media\n  .weq-bubble-inside-time\n  .weq-bubble-time-status.is-failed',
    );

    // 4. 电报选中行不再强改 .weq-reminder 前景色，并为浅色实色选中行内小徽标做反色/半透适配。
    const tgSelectionColorRule = tgCss.match(
      /html\[data-theme\]\[data-component-style='telegram'\][\s\S]*?color:\s*var\(--weq-tg-selection-fg\);/,
    );
    expect(tgSelectionColorRule).not.toBeNull();
    expect(tgSelectionColorRule![0]).not.toContain('.weq-reminder');
    expect(tgCss).toContain('.weq-conversation-virtual.is-persona');
    expect(tgCss).toContain('.weq-phone-backup-tag');
    expect(tgCss).toContain(
      ':is(.conversation-row, .contact-row).active:not(.is-multiselected)\n  .bot-badge',
    );

    // 5. Retro 实色选中行同样适配列表小徽标，琉璃同步导出公共气泡底色与前景色变量。
    expect(compCss).toContain(
      "html[data-component-style='retro']\n  body\n  .conversation-row.active:not(.is-multiselected)",
    );
    expect(compCss).toContain('.weq-phone-backup-tag');
    expect(liuliCss).toContain('--weq-chat-bubble-mine: var(--weq-liuli-bubble-self);');
    expect(liuliCss).toContain('--weq-chat-mine-ink: var(--weq-liuli-on-glass);');
  });
});
