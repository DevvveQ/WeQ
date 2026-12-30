// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

function rules(file: string) {
  const style = document.createElement('style');
  style.textContent = readFileSync(`src/renderer/src/styles/${file}.css`, 'utf8');
  document.head.append(style);
  const rules = Array.from(style.sheet!.cssRules).filter(
    (rule): rule is CSSStyleRule => 'selectorText' in rule,
  );
  style.remove();
  return rules;
}

function listCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCssFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(full);
  }
  return out.sort();
}

interface ParsedCssRule {
  file: string;
  line: number;
  selector: string;
  declarations: Array<{ prop: string; value: string }>;
  atContext: string;
}

function parseCssRules(filePath: string): ParsedCssRule[] {
  const raw = readFileSync(filePath, 'utf8');
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    '\n'.repeat(match.split('\n').length - 1),
  );
  const out: ParsedCssRule[] = [];
  const lineAt = (index: number) => text.slice(0, index).split('\n').length;

  const parseBlock = (start: number, end: number, parentSel = '', atContext = '') => {
    let pos = start;
    while (pos < end) {
      while (pos < end && /\s/.test(text[pos]!)) pos += 1;
      if (pos >= end) break;
      let j = pos;
      while (j < end && !'{};'.includes(text[j]!)) j += 1;
      if (j >= end) break;
      const ch = text[j]!;
      const header = text.slice(pos, j).trim();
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
      const blockStart = j + 1;
      const blockEnd = k - 1;
      const line = lineAt(pos);
      if (header.startsWith('@')) {
        if (/^@(media|supports|layer|container)\b/.test(header)) {
          parseBlock(blockStart, blockEnd, parentSel, `${atContext} ${header}`.trim());
        }
      } else {
        const declarations: Array<{ prop: string; value: string }> = [];
        let p = blockStart;
        let subDepth = 0;
        let curStart = p;
        let hasNested = false;
        while (p < blockEnd) {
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
              declarations.push({
                prop: decl.slice(0, colon).trim().toLowerCase(),
                value: decl.slice(colon + 1).trim(),
              });
            }
            curStart = p + 1;
          }
          p += 1;
        }
        const tail = text.slice(curStart, blockEnd).trim();
        const colon = tail.indexOf(':');
        if (colon > 0 && !tail.includes('{')) {
          declarations.push({
            prop: tail.slice(0, colon).trim().toLowerCase(),
            value: tail.slice(colon + 1).trim(),
          });
        }
        const fullSel = parentSel ? `${parentSel} >> ${header}` : header;
        if (declarations.length > 0) {
          out.push({ file: filePath, line, selector: fullSel, declarations, atContext });
        }
        if (hasNested) parseBlock(blockStart, blockEnd, fullSel, atContext);
      }
      pos = k;
    }
  };

  parseBlock(0, text.length);
  return out;
}

function splitTopLevelSelectors(selector: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  for (const ch of selector) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

describe('控件焦点样式', () => {
  it('指针模式隐藏长按目标外圈，Tab 模式和原生编辑控件不受影响', () => {
    const rule = rules('form-focus').find((rule) =>
      /data-weq-input-modality=['"]pointer['"]/.test(rule.selectorText),
    )!;
    const html = document.documentElement;
    html.dataset.theme = 'dark';
    html.dataset.weqInputModality = 'pointer';
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const selector = rule.selectorText.replaceAll(':focus', '[data-test-focus]');
      for (const markup of [
        '<button data-test-focus></button>',
        '<span role="button" data-test-focus></span>',
        '<input type="submit" data-test-focus>',
        '<a href="#" data-test-focus></a>',
        '<summary data-test-focus></summary>',
        '<div tabindex="0" data-weq-select-id="message" data-test-focus></div>',
        '<div tabindex="-1" data-weq-multi-group data-test-focus></div>',
        '<span role="tab" data-test-focus></span>',
        '<span role="menuitem" data-test-focus></span>',
      ]) {
        host.innerHTML = markup;
        expect(host.firstElementChild!.matches(selector), markup).toBe(true);
        html.dataset.weqInputModality = 'keyboard';
        expect(host.firstElementChild!.matches(selector), markup).toBe(false);
        html.dataset.weqInputModality = 'pointer';
      }
      for (const type of ['text', 'checkbox', 'radio', 'range', 'color', 'file']) {
        host.innerHTML = `<input type="${type}" tabindex="0" data-test-focus>`;
        expect(host.firstElementChild!.matches(selector), type).toBe(false);
      }
      for (const markup of [
        '<textarea tabindex="0" data-test-focus></textarea>',
        '<select tabindex="0" data-test-focus></select>',
        '<div contenteditable="true" tabindex="0" data-test-focus></div>',
      ]) {
        host.innerHTML = markup;
        expect(host.firstElementChild!.matches(selector), markup).toBe(false);
      }
      expect(rule.style.outlineStyle || rule.style.outline).toBe('none');
      expect(rule.style.getPropertyValue('box-shadow')).toBe('');
      expect(rule.style.getPropertyValue('border')).toBe('');
    } finally {
      host.remove();
      delete html.dataset.theme;
      delete html.dataset.weqInputModality;
    }
  });

  it('文本焦点统一去掉外圈，但不覆盖原生非文本控件', () => {
    const rule = rules('form-focus').find(
      (rule) =>
        (rule.style.outlineStyle === 'none' || rule.style.outline === 'none') &&
        rule.selectorText.includes('textarea') &&
        !rule.selectorText.includes('data-weq-input-modality'),
    )!;
    document.documentElement.dataset.theme = 'light';
    const host = document.createElement('div');
    document.body.append(host);
    try {
      // 只替换状态伪类，保留真实类型和作用域选择器做匹配。
      const selector = rule.selectorText
        .replaceAll(':focus-visible', '[data-test-focus]')
        .replaceAll(':focus', '[data-test-focus]');
      for (const type of ['text', 'search', 'password', 'number', 'email']) {
        host.innerHTML = `<input type="${type}" data-test-focus>`;
        expect(host.firstElementChild!.matches(selector), type).toBe(true);
      }
      for (const type of ['checkbox', 'radio', 'range', 'color', 'file', 'button', 'submit']) {
        host.innerHTML = `<input type="${type}" data-test-focus>`;
        expect(host.firstElementChild!.matches(selector), type).toBe(false);
      }
      expect(rule.style.getPropertyValue('box-shadow')).toBe('none');
    } finally {
      host.remove();
      delete document.documentElement.dataset.theme;
    }
  });

  it.each(['profile-avatar', 'common-relationships', 'contact-notices', 'conversation-actions'])(
    '%s 的悬停状态不再绘制选中外框，键盘焦点仍有提示',
    (file) => {
      const styles = rules(file);
      for (const rule of styles.filter((rule) => rule.selectorText.includes(':hover'))) {
        expect(rule.style.getPropertyValue('outline'), rule.selectorText).toBe('');
      }
      expect(
        styles.some((rule) => rule.selectorText.includes(':focus-visible') && rule.style.outline),
      ).toBe(true);
    },
  );

  it.each(['clone-group-members', 'group-album-browser', 'page-chrome', 'favorite-emoji-import'])(
    '%s 的输入容器不再叠加焦点外框',
    (file) => {
      for (const rule of rules(file).filter((rule) =>
        rule.selectorText.includes(':focus-within'),
      )) {
        expect(rule.style.getPropertyValue('outline'), rule.selectorText).toBe('');
      }
    },
  );

  it('群聊事件搜索只在键盘聚焦时显示外圈，指针聚焦仍保留边框反馈', () => {
    const styles = rules('group-events');
    const border = styles.find(
      (rule) =>
        rule.selectorText === '.weq-ge-collection-search:focus-within' &&
        rule.style.getPropertyValue('border-color'),
    )!;
    const ring = styles.find(
      (rule) =>
        rule.selectorText.includes('.weq-ge-collection-search') &&
        rule.style.getPropertyValue('box-shadow'),
    )!;
    const html = document.documentElement;
    const host = document.createElement('div');
    host.innerHTML = '<div class="weq-ge-collection-search"><input></div>';
    document.body.append(host);
    try {
      html.dataset.theme = 'light';
      const search = host.firstElementChild!;
      const selector = (rule: CSSStyleRule) =>
        rule.selectorText.replaceAll(':focus-within', '[data-test-focus]');
      search.setAttribute('data-test-focus', '');
      expect(search.matches(selector(border))).toBe(true);
      for (const theme of ['light', 'dark']) {
        html.dataset.theme = theme;
        html.dataset.weqInputModality = 'pointer';
        expect(search.matches(selector(ring))).toBe(false);
        html.dataset.weqInputModality = 'keyboard';
        expect(search.matches(selector(ring))).toBe(true);
      }
      expect(border.style.getPropertyValue('box-shadow')).toBe('');
      expect(ring.style.getPropertyValue('box-shadow')).toContain('0 0 0 3px');
    } finally {
      host.remove();
      delete html.dataset.theme;
      delete html.dataset.weqInputModality;
    }
  });

  it('非经典风格不再单独给文本输入框加焦点外框', () => {
    const focused = rules('component-appearance').filter((rule) =>
      rule.selectorText.includes(':focus-visible'),
    );
    expect(focused.length).toBeGreaterThan(0);
    for (const rule of focused) {
      expect(rule.selectorText).not.toMatch(
        /\.weq-(?:input|set-input|set-select|directory-toolbar input)\b/,
      );
    }
  });

  it('指针模式同样隐藏原生非文本交互控件（checkbox/radio/range/color/file/select）焦点外圈', () => {
    const nativePointerRule = rules('form-focus').find(
      (rule) =>
        /data-weq-input-modality=['"]pointer['"]/.test(rule.selectorText) &&
        /\[type=['"]checkbox['"]\]/.test(rule.selectorText),
    )!;
    expect(nativePointerRule).toBeDefined();
    const html = document.documentElement;
    html.dataset.theme = 'light';
    html.dataset.weqInputModality = 'pointer';
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const selector = nativePointerRule.selectorText.replaceAll(':focus', '[data-test-focus]');
      for (const markup of [
        '<input type="checkbox" data-test-focus>',
        '<input type="radio" data-test-focus>',
        '<input type="range" data-test-focus>',
        '<input type="color" data-test-focus>',
        '<input type="file" data-test-focus>',
        '<select data-test-focus></select>',
      ]) {
        host.innerHTML = markup;
        expect(host.firstElementChild!.matches(selector), markup).toBe(true);
        html.dataset.weqInputModality = 'keyboard';
        expect(host.firstElementChild!.matches(selector), markup).toBe(false);
        html.dataset.weqInputModality = 'pointer';
      }
      expect(nativePointerRule.style.outlineStyle || nativePointerRule.style.outline).toBe('none');
    } finally {
      host.remove();
      delete html.dataset.theme;
      delete html.dataset.weqInputModality;
    }
  });

  it('inputModality 对 pointerdown/mousedown/contextmenu 均切回 pointer，Tab 切回 keyboard，且独立窗口控制条已接入', async () => {
    const { setInputModality } = await import('../src/renderer/src/lib/inputModality');
    const root = document.documentElement;
    setInputModality('keyboard');
    expect(root.getAttribute('data-weq-input-modality')).toBe('keyboard');

    for (const eventName of ['pointerdown', 'mousedown', 'contextmenu']) {
      setInputModality('keyboard');
      document.dispatchEvent(new Event(eventName, { bubbles: true }));
      expect(root.getAttribute('data-weq-input-modality'), eventName).toBe('pointer');
    }

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(root.getAttribute('data-weq-input-modality')).toBe('keyboard');

    const windowControlsSrc = readFileSync('src/renderer/src/window-controls.tsx', 'utf8');
    expect(windowControlsSrc).toMatch(/import\s+['"]\.\/lib\/inputModality['"]/);
  });

  it('全仓 CSS 不存在绕过 data-weq-input-modality 的非键盘焦点环穿透规则', () => {
    const rootDir = 'src/renderer/src';
    const cssFiles = listCssFiles(rootDir);
    const leaks: string[] = [];

    for (const filePath of cssFiles) {
      const rel = relative(rootDir, filePath).replaceAll('\\', '/');
      if (rel === 'styles/form-focus.css') continue;

      for (const rule of parseCssRules(filePath)) {
        if (rule.atContext.includes('forced-colors')) continue;
        const ringDecls = rule.declarations.filter(({ prop, value }) => {
          if (prop === 'outline' || prop === 'outline-width' || prop === 'outline-style') {
            return !/^(none|0)(\s*!important)?$/i.test(value);
          }
          if (prop === 'box-shadow') {
            // 仅把环状阴影（带 0 0 0 / inset 0 0 0 扩散环）视作焦点环，排除卡片浮起阴影
            return /\b0\s+0\s+0\s+[1-9]/.test(value);
          }
          return false;
        });
        if (ringDecls.length === 0) continue;

        for (const branch of splitTopLevelSelectors(rule.selector)) {
          if (!/:focus(?:-visible|-within)?\b/.test(branch)) continue;
          if (branch.includes('data-weq-input-modality')) continue;
          // 排除 :not(:focus) 非焦点态规则
          if (
            /:not\([^)]*:focus[^)]*\)/.test(branch) &&
            !/:focus(?:-visible|-within)?\b(?![^()]*\))/.test(branch.replace(/:not\([^)]*\)/g, ''))
          ) {
            continue;
          }

          const flat = branch.replace(/\s+/g, ' ').trim();
          const hasFocusWithin = /:focus-within\b/.test(flat);
          const hasParentHasFocus = /:has\([^)]*:focus(?:-visible)?\b/.test(flat);
          const focusMatch = flat.match(/:focus(?:-visible)?\b/);
          const afterFocus = focusMatch ? flat.slice(focusMatch.index! + focusMatch[0].length) : '';
          const targetsDescOrPseudo =
            !hasParentHasFocus && /^(\s+[^\s]|>|~|\+|::)/.test(afterFocus);
          const hasRingBoxShadow = ringDecls.some((d) => d.prop === 'box-shadow');
          const hasPlainFocus = /:focus(?!-visible|-within)\b/.test(
            flat.replace(/:not\([^)]*\)/g, ''),
          );
          const noWhere = flat.replace(/:where\([^)]*\)/g, '');
          const classAttrPseudoCount = (
            noWhere.match(/\.[a-zA-Z0-9_-]+|\[[^\]]+\]|:(?!not|is|where)[a-zA-Z-]+/g) ?? []
          ).length;
          const isExcludedNativeOrEditable =
            /\b(checkbox|radio|range|rich-editor|contenteditable)\b/.test(flat);

          if (hasFocusWithin) {
            leaks.push(`[focus-within] ${rel}:${rule.line} | ${flat}`);
          } else if (hasParentHasFocus) {
            leaks.push(`[parent-:has] ${rel}:${rule.line} | ${flat}`);
          } else if (targetsDescOrPseudo) {
            leaks.push(`[descendant/pseudo] ${rel}:${rule.line} | ${flat}`);
          } else if (hasRingBoxShadow && /:focus-visible\b/.test(flat)) {
            leaks.push(`[box-shadow-:focus-visible] ${rel}:${rule.line} | ${flat}`);
          } else if (hasPlainFocus && classAttrPseudoCount >= 3) {
            leaks.push(`[high-spec-:focus] ${rel}:${rule.line} | ${flat}`);
          } else if (isExcludedNativeOrEditable && /:focus-visible\b/.test(flat)) {
            leaks.push(`[native/editable] ${rel}:${rule.line} | ${flat}`);
          }
        }
      }
    }

    expect(leaks, leaks.join('\n')).toEqual([]);
  }, 15_000);

  it('消息悬停元数据与撤回重编标签的聚焦显隐仅在非指针模态生效', () => {
    for (const rel of ['styles/message-metadata.css', 'styles/composer-reedit.css']) {
      const leaks: string[] = [];
      for (const rule of parseCssRules(`src/renderer/src/${rel}`)) {
        const reveals = rule.declarations.some(
          ({ prop, value }) =>
            (prop === 'opacity' && value === '1') ||
            (prop === 'visibility' && (value === 'visible' || value === 'hidden')),
        );
        if (!reveals) continue;
        for (const branch of splitTopLevelSelectors(rule.selector)) {
          if (
            /:focus(?:-visible|-within)?\b/.test(branch) &&
            !branch.includes('data-weq-input-modality')
          ) {
            leaks.push(`${rel}:${rule.line} | ${branch.replace(/\s+/g, ' ').trim()}`);
          }
        }
      }
      expect(leaks, leaks.join('\n')).toEqual([]);
    }
  });
});
