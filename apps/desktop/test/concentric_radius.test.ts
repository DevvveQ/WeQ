import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

interface ParsedRule {
  selector: string;
  decls: Map<string, string>;
}

const RENDERER_ROOT = join(process.cwd(), 'src/renderer/src');

function parseCssRules(relPath: string): ParsedRule[] {
  const raw = readFileSync(join(RENDERER_ROOT, relPath), 'utf8');
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: ParsedRule[] = [];

  const walk = (start: number, end: number, parentSel = '') => {
    let pos = start;
    while (pos < end) {
      while (pos < end && /\s/.test(text[pos]!)) pos += 1;
      if (pos >= end) break;
      let j = pos;
      while (j < end && !'{};'.includes(text[j]!)) j += 1;
      if (j >= end) break;
      const ch = text[j]!;
      const header = text.slice(pos, j).replace(/\s+/g, ' ').trim();
      if (ch === ';') {
        pos = j + 1;
        continue;
      }
      if (ch === '}') break;
      let depth = 1;
      let k = j + 1;
      while (k < end && depth > 0) {
        if (text[k] === '{') depth += 1;
        else if (text[k] === '}') depth -= 1;
        k += 1;
      }
      const bodyStart = j + 1;
      const bodyEnd = k - 1;
      if (header.startsWith('@')) {
        if (/^@(media|supports|layer|container|scope)\b/.test(header)) {
          walk(bodyStart, bodyEnd, parentSel);
        }
      } else {
        const decls = new Map<string, string>();
        let p = bodyStart;
        let subDepth = 0;
        let curStart = p;
        let hasNested = false;
        while (p < bodyEnd) {
          const c = text[p]!;
          if (c === '{') {
            if (subDepth === 0) hasNested = true;
            subDepth += 1;
          } else if (c === '}') {
            subDepth -= 1;
            if (subDepth === 0) curStart = p + 1;
          } else if (c === ';' && subDepth === 0) {
            const decl = text.slice(curStart, p).trim();
            const colon = decl.indexOf(':');
            if (colon > 0) {
              decls.set(
                decl.slice(0, colon).trim().toLowerCase(),
                decl
                  .slice(colon + 1)
                  .replace(/\s+/g, ' ')
                  .trim(),
              );
            }
            curStart = p + 1;
          }
          p += 1;
        }
        const tail = text.slice(curStart, bodyEnd).trim();
        const colon = tail.indexOf(':');
        if (colon > 0 && !tail.includes('{')) {
          decls.set(
            tail.slice(0, colon).trim().toLowerCase(),
            tail
              .slice(colon + 1)
              .replace(/\s+/g, ' ')
              .trim(),
          );
        }
        const fullSel = parentSel ? `${parentSel} >> ${header}` : header;
        if (decls.size > 0) out.push({ selector: fullSel, decls });
        if (hasNested) walk(bodyStart, bodyEnd, fullSel);
      }
      pos = k;
    }
  };

  walk(0, text.length);
  return out;
}

function findRule(rules: ParsedRule[], predicate: (selector: string) => boolean): ParsedRule {
  const found = rules.find((r) => predicate(r.selector));
  expect(found, '未找到预期的 CSS 规则').toBeDefined();
  return found!;
}

/** 轻量 CSS 长度表达式求值器，支持 var()、calc()、max()、min() 与像素加减。 */
function evalPx(expr: string, vars: Record<string, string>, depth = 0): number {
  if (depth > 16) throw new Error(`CSS 变量求值递归过深: ${expr}`);
  let s = expr.replace(/\s*!important\s*$/, '').trim();
  if (/^0(?:px)?$/.test(s)) return 0;

  // 多角 shorthand（如 "18px 18px 0 0"）取第一个非零顶角或首值。
  const topTokens = splitTopLevelSpaces(s);
  if (topTokens.length > 1) {
    return evalPx(topTokens[0]!, vars, depth + 1);
  }

  // 展开最内层 var(...)
  const varRe = /var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^()]+(?:\([^()]*\)[^()]*)*))?\)/;
  while (varRe.test(s)) {
    s = s.replace(varRe, (_m, name: string, fallback?: string) => {
      const resolved = vars[name];
      if (resolved !== undefined) return `(${resolved})`;
      if (fallback !== undefined) return `(${fallback.trim()})`;
      throw new Error(`未定义变量 ${name}（表达式: ${expr}）`);
    });
  }

  const evalMath = (input: string): number => {
    let cur = input.trim();
    const fnRe = /(max|min|calc)\(([^()]*)\)/;
    const bareParenRe = /(?<![a-zA-Z0-9_-])\(([^(),]+)\)/;
    for (let step = 0; step < 32; step += 1) {
      const nextFn = cur.replace(fnRe, (_m, fn: string, argsStr: string) => {
        if (fn === 'calc') {
          return `${evalLinear(argsStr)}px`;
        }
        const parts = argsStr.split(',').map((p) => evalLinear(p));
        const val = fn === 'max' ? Math.max(...parts) : Math.min(...parts);
        return `${val}px`;
      });
      if (nextFn !== cur) {
        cur = nextFn;
        continue;
      }
      const nextParen = cur.replace(bareParenRe, (_m, inner: string) => `${evalLinear(inner)}px`);
      if (nextParen !== cur) {
        cur = nextParen;
        continue;
      }
      break;
    }
    return evalLinear(cur);
  };

  return evalMath(s);
}

function splitTopLevelSpaces(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (const ch of input.trim()) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (/\s/.test(ch) && depth === 0) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function evalLinear(expr: string): number {
  const cleaned = expr.replace(/px\b/g, '').trim();
  const tokens = cleaned.match(/[+-]|\d+(?:\.\d+)?/g);
  if (!tokens) throw new Error(`无法解析长度表达式: ${expr}`);
  let acc = 0;
  let sign = 1;
  for (const tok of tokens) {
    if (tok === '+') sign = 1;
    else if (tok === '-') sign = -1;
    else {
      acc += sign * Number(tok);
      sign = 1;
    }
  }
  return acc;
}

function parseBorderWidth(decls: Map<string, string>): number {
  const b = decls.get('border');
  if (b) {
    if (b === '0' || b === 'none') return 0;
    const m = b.match(/(\d+(?:\.\d+)?)px/);
    if (m) return Number(m[1]);
  }
  const bw = decls.get('border-width');
  if (bw) {
    const m = bw.match(/(\d+(?:\.\d+)?)px/);
    if (m) return Number(m[1]);
  }
  return 0;
}

function collectSkinVars(): Record<string, Record<string, string>> {
  const baseHover = findRule(parseCssRules('styles/hover-surface.css'), (s) => s.includes(':root'));
  const compRules = parseCssRules('styles/component-appearance.css');
  const baseComp = findRule(compRules, (s) => s.includes(':root'));

  const base: Record<string, string> = {};
  for (const r of [baseHover, baseComp]) {
    for (const [k, v] of r.decls) {
      if (k.startsWith('--')) base[k] = v;
    }
  }

  const mergeVars = (target: Record<string, string>, relPath: string, selectorMatch: string) => {
    const rules = parseCssRules(relPath);
    for (const r of rules) {
      if (!r.selector.includes(selectorMatch)) continue;
      if (r.selector.includes("data-theme='dark'")) continue;
      for (const [k, v] of r.decls) {
        if (k.startsWith('--')) target[k] = v;
      }
    }
  };

  const skins: Record<string, Record<string, string>> = {
    classic: { ...base },
    qqnt: { ...base },
    yunli: { ...base },
    liuli: { ...base },
    retro: { ...base },
    s4u: { ...base },
    starrail: { ...base },
    telegram: { ...base },
  };

  mergeVars(skins.qqnt!, 'styles/qqnt-appearance.css', "data-component-style='qqnt'");
  mergeVars(skins.yunli!, 'styles/qqnt-appearance.css', "data-component-style='yunli'");
  mergeVars(skins.yunli!, 'styles/yunli-appearance.css', "data-component-style='yunli'");
  mergeVars(skins.yunli!, 'styles/desktop-panes.css', "data-component-style='yunli'");
  mergeVars(skins.liuli!, 'styles/liuli-appearance.css', "data-component-style='liuli'");
  mergeVars(skins.retro!, 'styles/component-appearance.css', "data-component-style='retro'");
  mergeVars(skins.s4u!, 'styles/s4u-appearance.css', "data-component-style='s4u'");
  mergeVars(skins.starrail!, 'styles/starrail-appearance.css', "data-component-style='starrail'");
  mergeVars(skins.telegram!, 'styles/telegram-appearance.css', "data-component-style='telegram'");

  return skins;
}

describe('全站嵌套圆角同心几何与皮肤单源校验', () => {
  const skins = collectSkinVars();
  const skinNames = Object.keys(skins);

  it('8 套皮肤均完整定义容器/控件/内嵌圆角 token 且满足单调递减', () => {
    const required = [
      '--weq-pane-radius',
      '--weq-radius-card',
      '--weq-radius-row',
      '--weq-radius-control',
      '--weq-radius-inset',
      '--weq-bubble-radius',
    ];
    for (const name of skinNames) {
      const vars = skins[name]!;
      for (const token of required) {
        expect(vars[token], `${name} 缺少 ${token}`).toBeDefined();
        const val = evalPx(vars[token]!, vars);
        expect(val, `${name} 的 ${token} 不应为负`).toBeGreaterThanOrEqual(0);
      }
      const pane = evalPx(vars['--weq-pane-radius']!, vars);
      const card = evalPx(vars['--weq-radius-card']!, vars);
      const control = evalPx(vars['--weq-radius-control']!, vars);
      const inset = evalPx(vars['--weq-radius-inset']!, vars);
      expect(pane, `${name}: pane >= card`).toBeGreaterThanOrEqual(card);
      expect(card, `${name}: card >= control`).toBeGreaterThanOrEqual(control);
      expect(control, `${name}: control >= inset`).toBeGreaterThanOrEqual(inset);
    }
  });

  it('云离与琉璃桌面分栏 → 输入区 / 推荐条 / 群侧栏严格同心，且琉璃编辑器不再叠第三层圆角框', () => {
    // 云离分栏 -> 输入区 / 推荐条 / 群侧栏
    const yunliVars = skins.yunli!;
    const paneRules = parseCssRules('styles/desktop-panes.css');
    const yunliComposer = findRule(
      paneRules,
      (s) => s.includes("data-component-style='yunli'") && s.includes('> .composer:not'),
    );
    const yunliSuggest = findRule(
      paneRules,
      (s) => s.includes("data-component-style='yunli'") && s.includes('> .weq-int-suggest'),
    );
    const paneR = evalPx(yunliVars['--weq-pane-radius']!, yunliVars);
    const paneGap = evalPx(yunliVars['--weq-pane-gap']!, yunliVars);
    expect(evalPx(yunliComposer.decls.get('border-radius')!, yunliVars)).toBe(paneR - paneGap);
    expect(evalPx(yunliSuggest.decls.get('border-radius')!, yunliVars)).toBe(paneR - paneGap);

    const groupRules = parseCssRules('styles/group-sidebar-sections.css');
    const yunliGroupPanel = findRule(
      groupRules,
      (s) =>
        s.includes("data-component-style='yunli'") &&
        s.includes('> .group-info-panel.weq-group-sections') &&
        !s.includes('is-group-info-overlay') &&
        !s.includes('>>'),
    );
    const groupVars = { ...yunliVars };
    for (const [k, v] of yunliGroupPanel.decls) {
      if (k.startsWith('--')) groupVars[k] = v;
    }
    const groupPanelR = evalPx(yunliGroupPanel.decls.get('border-radius')!, groupVars);
    expect(groupPanelR).toBe(paneR - paneGap);
    const groupInnerR = evalPx(groupVars['--weq-group-panel-inner-radius']!, groupVars);
    expect(groupInnerR).toBe(Math.max(0, groupPanelR - 6));

    // 琉璃分栏 -> 输入区，且桌面编辑器无多余圆角边框
    const liuliVars = skins.liuli!;
    const liuliRules = parseCssRules('styles/liuli-appearance.css');
    const liuliComposer = findRule(
      liuliRules,
      (s) => s.includes("data-component-style='liuli'") && s.includes('> .composer:not'),
    );
    const liuliPaneR = evalPx(liuliVars['--weq-pane-radius']!, liuliVars);
    const liuliGap = evalPx(liuliVars['--weq-pane-gap']!, liuliVars);
    expect(evalPx(liuliComposer.decls.get('border-radius')!, liuliVars)).toBe(
      liuliPaneR - liuliGap,
    );

    const liuliDesktopEditor = findRule(
      liuliRules,
      (s) =>
        s.includes("data-component-style='liuli']:not([data-weq-layout='single'])") &&
        s.includes('.composer-editor'),
    );
    expect(evalPx(liuliDesktopEditor.decls.get('border-radius')!, liuliVars)).toBe(0);
    expect(parseBorderWidth(liuliDesktopEditor.decls)).toBe(0);

    // 云离工作区折叠菜单：外框 -> 内岛 -> 内按钮三级同心
    const wmenuRules = parseCssRules('styles/workspace-menu.css');
    const wmenuCompact = findRule(
      wmenuRules,
      (s) =>
        s.includes("data-component-style='yunli'") && s.endsWith('.weq-workspace-menu.is-compact'),
    );
    const wVars = { ...yunliVars };
    for (const [k, v] of wmenuCompact.decls) {
      if (k.startsWith('--')) wVars[k] = v;
    }
    const wOuter = evalPx(wVars['--weq-wmenu-radius']!, wVars);
    const wInset = evalPx(wVars['--weq-wmenu-island-inset']!, wVars);
    const wIsland = evalPx(wVars['--weq-wmenu-island-radius']!, wVars);
    const wBtn = evalPx(wVars['--weq-wmenu-action-radius']!, wVars);
    expect(wIsland).toBe(Math.max(0, wOuter - wInset - 1));
    expect(wBtn).toBe(Math.max(0, wIsland - 4));
  });

  it('设置页核心嵌套组件（外观预览卡、预设槽轨、左栏导航）在全皮肤下严格同心且无倒挂', () => {
    const compRules = parseCssRules('styles/component-appearance.css');
    const styleOpt = findRule(compRules, (s) => s === '.weq-style-option');
    const stylePreview = findRule(compRules, (s) => s === '.weq-style-preview');
    const yunliPreview = findRule(
      compRules,
      (s) => s === ".weq-style-preview[data-component-preview='yunli']",
    );
    const liuliPreview = findRule(
      parseCssRules('styles/liuli-appearance.css'),
      (s) => s === ".weq-style-preview[data-component-preview='liuli']",
    );
    const s4uPreview = findRule(
      parseCssRules('styles/s4u-appearance.css'),
      (s) => s === ".weq-style-preview[data-component-preview='s4u']",
    );
    const starrailPreview = findRule(
      parseCssRules('styles/starrail-appearance.css'),
      (s) => s === ".weq-style-preview[data-component-preview='starrail']",
    );
    const telegramPreview = findRule(
      parseCssRules('styles/telegram-appearance.css'),
      (s) => s === ".weq-style-preview[data-component-preview='telegram']",
    );
    // 预览卡自身不得覆盖外框 border-radius，否则会出现外小内大倒挂或与外框错心。
    expect(yunliPreview.decls.has('border-radius')).toBe(false);
    expect(liuliPreview.decls.has('border-radius')).toBe(false);
    expect(s4uPreview.decls.has('border-radius')).toBe(false);
    expect(starrailPreview.decls.has('border-radius')).toBe(false);
    expect(telegramPreview.decls.has('border-radius')).toBe(false);

    const overviewRules = parseCssRules('styles/settings-overview.css');
    const presetsTrack = findRule(overviewRules, (s) => s === '.weq-overview-presets');
    const presetItem = findRule(overviewRules, (s) => s === '.weq-overview-preset');

    const navRules = parseCssRules('styles/settings-navigation.css');
    const navUl = findRule(navRules, (s) => s === '.weq-settings-nav-group ul');
    const navItem = findRule(navRules, (s) =>
      s.includes('.weq-settings-nav-group .weq-settings-nav-item'),
    );

    for (const name of skinNames) {
      const vars = { ...skins[name]! };

      // 1) 外观风格选项卡 -> 内部预览框
      const optVars = { ...vars };
      for (const [k, v] of styleOpt.decls) {
        if (k.startsWith('--')) optVars[k] = v;
      }
      const optR = evalPx(styleOpt.decls.get('border-radius')!, optVars);
      const optPad = evalPx(styleOpt.decls.get('padding')!, optVars);
      const previewR = evalPx(stylePreview.decls.get('border-radius')!, optVars);
      expect(previewR, `${name}: style-preview 同心`).toBe(Math.max(0, optR - optPad - 1));
      expect(previewR, `${name}: style-preview 不倒挂`).toBeLessThanOrEqual(optR);

      // 2) 设置总览预设槽轨 -> 预设卡（顶边为标题区 10px，左右与底角紧贴 --weq-overview-presets-pad）
      const presetVars = { ...vars };
      for (const [k, v] of presetsTrack.decls) {
        if (k.startsWith('--')) presetVars[k] = v;
      }
      const trackR = evalPx(presetsTrack.decls.get('border-radius')!, presetVars);
      const trackPad = evalPx(
        presetVars['--weq-overview-presets-pad'] ?? presetsTrack.decls.get('padding')!,
        presetVars,
      );
      const itemR = evalPx(presetItem.decls.get('border-radius')!, presetVars);
      expect(itemR, `${name}: overview-preset 同心`).toBe(Math.max(0, trackR - trackPad - 1));

      // 3) 设置左栏分组 ul -> 导航项
      const navVars = { ...vars };
      for (const [k, v] of navUl.decls) {
        if (k.startsWith('--')) navVars[k] = v;
      }
      const ulR = evalPx(navUl.decls.get('border-radius')!, navVars);
      const navItemR = evalPx(navItem.decls.get('border-radius')!, navVars);
      expect(navItemR, `${name}: settings-nav-item 同心`).toBe(Math.max(0, ulR - 4));
    }
  });

  it('浮层菜单、气泡内卡片与次级工具页紧贴容器均满足同心公式', () => {
    const checkDynamicMenu = (file: string, outerSel: string, innerSel: string, label: string) => {
      const rules = parseCssRules(file);
      const outer = findRule(rules, (s) => s === outerSel);
      const inner = findRule(rules, (s) => s === innerSel);
      for (const name of skinNames) {
        const vars = { ...skins[name]! };
        for (const [k, v] of outer.decls) {
          if (k.startsWith('--')) vars[k] = v;
        }
        const outerR = evalPx(outer.decls.get('border-radius')!, vars);
        const pad = evalPx(outer.decls.get('padding')!, vars);
        const bw = evalPx(vars['--weq-skin-popup-border-width'] ?? '1px', vars);
        const innerR = evalPx(inner.decls.get('border-radius')!, vars);
        expect(innerR, `${label} (${name})`).toBe(Math.max(0, outerR - pad - bw));
      }
    };

    checkDynamicMenu(
      'im-template/styles/chat.css',
      '.message-context-menu',
      '.message-context-menu button',
      '消息右键菜单',
    );
    checkDynamicMenu(
      'im-template/styles/chat.css',
      '.mention-menu',
      '.mention-menu button',
      '提及候选菜单',
    );
    checkDynamicMenu(
      'im-template/styles/sidebar.css',
      '.sidebar-add-menu',
      '.sidebar-add-menu button',
      '侧栏加号菜单',
    );
    checkDynamicMenu(
      'styles/conversation-directory.css',
      '.weq-directory-scope-menu',
      '.weq-directory-scope-menu button',
      '会话范围菜单',
    );
    checkDynamicMenu(
      'styles/index.css',
      '.weq-rail-account-ctx-menu',
      '.weq-rail-account-ctx-menu button',
      '账号右键菜单',
    );
    checkDynamicMenu(
      'styles/contact-history.css',
      '.contact-history-filter-menu',
      '.contact-history-filter-menu button',
      '联系人历史筛选菜单',
    );
    checkDynamicMenu(
      'styles/merge-forward-editor.css',
      '.weq-mf-menu',
      '.weq-mf-menu button',
      '合并转发右键菜单',
    );

    // AI 助手结构化卡片（不倒挂且三层递减同心）
    const aiRules = parseCssRules('styles/ai-assistant.css');
    const aiCard = findRule(aiRules, (s) => s === '.ai-qui-card');
    const aiItem = findRule(aiRules, (s) => s === '.ai-qui-item');
    const aiImg = findRule(aiRules, (s) => s === '.ai-qui-item-pics img');
    for (const name of skinNames) {
      const vars = { ...skins[name]! };
      for (const [k, v] of aiCard.decls) {
        if (k.startsWith('--')) vars[k] = v;
      }
      const bubbleR = evalPx(vars['--weq-bubble-radius']!, vars);
      const cardR = evalPx(aiCard.decls.get('border-radius')!, vars);
      const cardPad = evalPx(aiCard.decls.get('padding')!, vars);
      const itemR = evalPx(aiItem.decls.get('border-radius')!, vars);
      const imgR = evalPx(aiImg.decls.get('border-radius')!, vars);
      expect(cardR, `ai-qui-card (${name}) <= bubble`).toBeLessThanOrEqual(bubbleR);
      expect(itemR, `ai-qui-item (${name}) 同心`).toBe(Math.max(0, cardR - cardPad - 1));
      expect(imgR, `ai-qui-item-pics img (${name}) <= item`).toBeLessThanOrEqual(itemR);
    }

    // 静态数值紧贴容器对（含单栏浮层、表情面板、合并转发、缓存、导出、群事件、帮助等）
    const staticPairs: Array<{
      file: string;
      outer: string;
      inner: string;
      inset: number;
      label: string;
    }> = [
      {
        file: 'im-template/styles/responsive.css',
        outer: ":where(html[data-weq-layout='single']) .message-context-menu-mobile",
        inner: ":where(html[data-weq-layout='single']) .message-context-menu-mobile button",
        inset: 6,
        label: '移动端消息浮层菜单',
      },
      {
        file: 'im-template/styles/responsive.css',
        outer: ":where(html[data-weq-layout='single']) .mention-menu",
        inner: ":where(html[data-weq-layout='single']) .mention-menu button",
        inset: 12,
        label: '移动端提及底栏',
      },
      {
        file: 'im-template/styles/emoji.css',
        outer: '.emoji-panel',
        inner: '.emoji-tabs button',
        inset: 6,
        label: '表情面板底栏页签',
      },
      {
        file: 'im-template/styles/composer-media-tray.css',
        outer: '.composer-media-tray > .composer-single-card',
        inner: '.composer-media-tray .composer-single-thumb',
        inset: 8,
        label: '输入区附件托盘缩略图',
      },
      {
        file: 'styles/merge-forward-editor.css',
        outer: '.weq-mf-nested',
        inner: '.weq-mf-nested-card',
        inset: 7,
        label: '合并转发嵌套预览卡',
      },
      {
        file: 'styles/group-events.css',
        outer: '.weq-ge-tabs',
        inner: '.weq-ge-tab',
        inset: 4,
        label: '群聊事件分页条',
      },
      {
        file: 'styles/help-panels.css',
        outer: '.weq-help-tabs',
        inner: '.weq-help-tab',
        inset: 4,
        label: '帮助面板分页条',
      },
      {
        file: 'styles/help-panels.css',
        outer: '.weq-help-bug-action',
        inner: '.weq-help-bug-action-ico',
        inset: 9,
        label: '反馈入口卡片图标',
      },
      {
        file: 'styles/group-bug.css',
        outer: '.weq-group-bug-tabs',
        inner: '.weq-group-bug-tabs button',
        inset: 4,
        label: '群工具切换条',
      },
      {
        file: 'styles/group-bug.css',
        outer: '.weq-group-bug-card',
        inner: '.weq-group-bug-card-preview',
        inset: 9,
        label: '群图文预览卡配图',
      },
      {
        file: 'styles/db-repair-maintenance.css',
        outer: '.weq-dbm-steps',
        inner: '.weq-dbm-step',
        inset: 5,
        label: '数据库修复步骤条',
      },
      {
        file: 'styles/cache.css',
        outer: '.weq-cache-cat',
        inner: '.weq-cache-cat-icon',
        inset: 9,
        label: '缓存分类项图标',
      },
      {
        file: 'styles/cache.css',
        outer: '.weq-mpack-emoji',
        inner: '.weq-mpack-emoji-stage',
        inset: 7,
        label: '商城表情预览框',
      },
      {
        file: 'styles/cache.css',
        outer: '.weq-filecard',
        inner: '.weq-filecard-thumb',
        inset: 7,
        label: '下载文件卡片缩略图',
      },
      {
        file: 'styles/cache.css',
        outer: '.weq-filerow',
        inner: '.weq-filerow-thumb',
        inset: 7,
        label: '下载文件列表行缩略图',
      },
      {
        file: 'styles/index.css',
        outer: '.weq-clone-sessions',
        inner: '.weq-clone-session',
        inset: 5,
        label: '分身会话列表项',
      },
      {
        file: 'styles/index.css',
        outer: '.weq-clone-sessions',
        inner: '.weq-clone-session-new',
        inset: 5,
        label: '分身新建会话项',
      },
      {
        file: 'styles/index.css',
        outer: '.weq-group-members',
        inner: '.weq-group-member',
        inset: 5,
        label: '群成员选择列表项',
      },
      {
        file: 'styles/index.css',
        outer: '.weq-agentlab-item',
        inner: '.weq-agentlab-item-avatar',
        inset: 6,
        label: 'AgentLab 项头像',
      },
      {
        file: 'im-template/styles/ark-panel.css',
        outer: '.ark-suggest',
        inner: '.ark-suggest-item',
        inset: 5,
        label: '位置建议列表项',
      },
      {
        file: 'im-template/styles/composer-media.css',
        outer: '.redpacket-cover-card',
        inner: '.redpacket-cover-card-media',
        inset: 5,
        label: '红包封面卡片预览',
      },
      {
        file: 'styles/collection-dialog.css',
        outer: '.weq-col-link',
        inner: '.weq-col-link-thumb',
        inset: 7,
        label: '收藏链接卡缩略图',
      },
      {
        file: 'styles/intent-sense.css',
        outer: '.weq-int-batch',
        inner: '.weq-int-batch button',
        inset: 3,
        label: '意图批处理浮条按钮',
      },
      {
        file: 'styles/export.css',
        outer: '.weq-exp-master',
        inner: '.weq-exp-master-icon',
        inset: 9,
        label: '导出总控项图标',
      },
    ];

    const defaultVars = skins.classic!;
    for (const pair of staticPairs) {
      const rules = parseCssRules(pair.file);
      const outer = findRule(rules, (s) => s === pair.outer);
      const inner = findRule(rules, (s) => s === pair.inner);
      const vars = { ...defaultVars };
      for (const [k, v] of outer.decls) {
        if (k.startsWith('--')) vars[k] = v;
      }
      const outerR = evalPx(outer.decls.get('border-radius')!, vars);
      const innerR = evalPx(inner.decls.get('border-radius')!, vars);
      expect(innerR, `${pair.label} 应满足同心几何`).toBe(Math.max(0, outerR - pair.inset));
    }
  });
});
