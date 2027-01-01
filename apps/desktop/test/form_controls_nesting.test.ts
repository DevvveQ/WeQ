import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const RENDERER_ROOT = join(process.cwd(), 'src/renderer/src');

function collectFiles(dir: string, ext: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(full, ext));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      files.push(full);
    }
  }
  return files.sort();
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractBalanced(text: string, openIndex: number): string {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  throw new Error('Unbalanced parentheses in CSS');
}

function extractClasses(selectorList: string): Set<string> {
  const classes = new Set<string>();
  for (const match of selectorList.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    classes.add(match[1]!);
  }
  return classes;
}

function splitTopLevelCommas(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === ',' && depth === 0) {
      const part = input.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function parseFlatRules(css: string): Array<{ selector: string; body: string }> {
  const clean = stripComments(css);
  const rules: Array<{ selector: string; body: string }> = [];
  for (const match of clean.matchAll(/([^{}@;]+)\{([^{}]+)\}/g)) {
    const selector = match[1]!.replace(/\s+/g, ' ').trim();
    const body = match[2]!.replace(/\s+/g, ' ').trim();
    if (selector && body) rules.push({ selector, body });
  }
  return rules;
}

function hasBorderlessDecl(body: string): boolean {
  for (const rawDecl of body.split(';')) {
    const idx = rawDecl.indexOf(':');
    if (idx === -1) continue;
    const prop = rawDecl.slice(0, idx).trim().toLowerCase();
    const val = rawDecl
      .slice(idx + 1)
      .replace(/!important\s*$/i, '')
      .trim()
      .toLowerCase();
    if (prop === 'border') {
      if (val === '0' || val === 'none') return true;
      // 匹配 `border: 1px solid transparent`，排除 `color-mix(..., transparent)`。
      if (!val.includes('color-mix(') && /(?:^|\s)transparent$/.test(val)) return true;
    } else if (prop === 'border-width' && val === '0') {
      return true;
    }
  }
  return false;
}

function parseFormControlsMeta() {
  const fc = stripComments(readFileSync(join(RENDERER_ROOT, 'styles/form-controls.css'), 'utf8'));

  const inputExclIdx = fc.indexOf('input:where(:not(');
  expect(inputExclIdx).toBeGreaterThan(-1);
  const inputExcluded = extractClasses(
    extractBalanced(fc, fc.indexOf('(', inputExclIdx + 'input:where(:not'.length)),
  );

  const textareaExclIdx = fc.indexOf('textarea:where(');
  expect(textareaExclIdx).toBeGreaterThan(-1);
  const textareaExcluded = extractClasses(
    extractBalanced(fc, fc.indexOf('(', textareaExclIdx + 'textarea:where'.length)),
  );

  const outerMatch = fc.match(
    /html:root\[data-theme\]\[data-component-style\]\s*body\s*:is\(([\s\S]*?)\):has\(input:not\(\[type='hidden'\]\)/,
  );
  expect(outerMatch).not.toBeNull();
  const outerContainers = new Set(
    splitTopLevelCommas(outerMatch![1]!).map((s) => s.replace(/\s+/g, ' ').trim()),
  );

  const innerMatch = fc.match(
    /html:root\[data-theme\]\[data-component-style\]\s*body\s*:is\(([\s\S]*?)\):not\(\[hidden\]\)\s*:is\(input:not\(\[type='hidden'\]\)/,
  );
  expect(innerMatch).not.toBeNull();
  const innerContainers = new Set(
    splitTopLevelCommas(innerMatch![1]!).map((s) => s.replace(/\s+/g, ' ').trim()),
  );
  const innerContainerClasses = extractClasses(innerMatch![1]!);

  return {
    inputExcluded,
    textareaExcluded,
    outerContainers,
    innerContainers,
    innerContainerClasses,
  };
}

function parseS4uExclusions() {
  const s4u = stripComments(readFileSync(join(RENDERER_ROOT, 'styles/s4u-appearance.css'), 'utf8'));
  const blockIdx = s4u.indexOf(
    "html[data-component-style='s4u'][data-theme]\n  body\n  :is(\n    .weq-input,",
  );
  expect(blockIdx).toBeGreaterThan(-1);
  const slice = s4u.slice(blockIdx, blockIdx + 1200);

  const inputNotIdx = slice.indexOf('input:not(');
  expect(inputNotIdx).toBeGreaterThan(-1);
  const inputExcluded = extractClasses(extractBalanced(slice, slice.indexOf('(', inputNotIdx)));

  const textareaIdx = slice.indexOf('textarea:where(');
  expect(textareaIdx).toBeGreaterThan(-1);
  const textareaExcluded = extractClasses(
    extractBalanced(slice, slice.indexOf('(', textareaIdx + 'textarea:where'.length)),
  );

  return { inputExcluded, textareaExcluded };
}

/**
 * 收集 TSX 中所有 `<input>` / `<textarea>` 的自身类名及其祖先类名集合，
 * 用于确认纯子类名样式（如 `.redpacket-input`）是否始终嵌套在已登记的复合容器中。
 */
function indexFieldAncestors(): Map<string, Set<string>[]> {
  const byClass = new Map<string, Set<string>[]>();
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9_.-]*)((?:[^>"']|"[^"]*"|'[^']*'|\{[^}]*\})*?)(\/?)>/g;

  for (const file of collectFiles(RENDERER_ROOT, '.tsx')) {
    const content = readFileSync(file, 'utf8');
    const stack: Array<{ name: string; classes: string[] }> = [];
    for (const m of content.matchAll(tagRe)) {
      const closing = m[1] === '/';
      const name = m[2]!;
      const attrs = m[3] ?? '';
      const selfClose = m[4] === '/';
      if (closing) {
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          if (stack[i]!.name === name) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const clsMatch = attrs.match(/\bclassName=(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\}|\{([^}]*)\})/);
      const raw = clsMatch ? (clsMatch[1] ?? clsMatch[2] ?? clsMatch[3] ?? clsMatch[4] ?? '') : '';
      const classes = raw.match(/[a-zA-Z][a-zA-Z0-9_-]+/g) ?? [];
      if (name === 'input' || name === 'textarea') {
        const ancestors = new Set<string>();
        for (const item of stack) {
          for (const cls of item.classes) ancestors.add(cls);
        }
        for (const cls of classes) {
          const list = byClass.get(cls);
          if (list) list.push(ancestors);
          else byClass.set(cls, [ancestors]);
        }
      }
      if (!selfClose && !['input', 'img', 'br', 'hr', 'meta', 'link'].includes(name)) {
        stack.push({ name, classes });
      }
    }
  }
  return byClass;
}

describe('form-controls composite nesting & frameless input guard', () => {
  it('keeps outer composite containers synced with inner field reset', () => {
    const { outerContainers, innerContainers } = parseFormControlsMeta();
    const missingFromInner = [...outerContainers].filter((sel) => !innerContainers.has(sel));
    expect(missingFromInner).toEqual([]);
  });

  it('keeps s4u-appearance frameless exclusions synced with form-controls', () => {
    const fc = parseFormControlsMeta();
    const s4u = parseS4uExclusions();
    expect([...fc.inputExcluded].sort()).toEqual([...s4u.inputExcluded].sort());
    expect([...fc.textareaExcluded].sort()).toEqual([...s4u.textareaExcluded].sort());
  });

  it('prevents borderless/frameless input rules from being clobbered into double borders', () => {
    const { inputExcluded, textareaExcluded, innerContainerClasses } = parseFormControlsMeta();
    const fieldAncestors = indexFieldAncestors();
    const skippedFiles = new Set([
      'styles/form-controls.css',
      'styles/form-focus.css',
      'styles/s4u-appearance.css',
      'styles/starrail-appearance.css',
      'styles/liuli-appearance.css',
      'styles/qqnt-appearance.css',
      'styles/retro-appearance.css',
      'styles/telegram-appearance.css',
      'styles/yunli-appearance.css',
      'styles/component-appearance.css',
      'styles/mobile-web.css',
    ]);
    // 标准托管输入框：自身带底座样式，但由 form-controls 统一接管边框与状态色。
    const intentionalManagedFields = new Set(['weq-input', 'weq-cache-sql-input']);
    // 非 input/textarea 元素的同名结构容器。
    const nonFieldElements = new Set([
      'weq-wtools-rv-input',
      'composer-editor',
      'weq-mail-rich-editor',
    ]);
    const violations: string[] = [];

    for (const file of collectFiles(RENDERER_ROOT, '.css')) {
      const rel = relative(RENDERER_ROOT, file).replace(/\\/g, '/');
      if (skippedFiles.has(rel)) continue;
      const rules = parseFlatRules(readFileSync(file, 'utf8'));
      for (const { selector, body } of rules) {
        if (!hasBorderlessDecl(body)) continue;

        for (const part of splitTopLevelCommas(selector)) {
          if (/::?(?:before|after|placeholder|webkit-)/i.test(part)) continue;
          if (
            /type=['"](?:checkbox|radio|range|file|color|hidden|button|submit|reset)['"]/i.test(
              part,
            )
          ) {
            continue;
          }
          const leaf = part.split(/\s+|>/).filter(Boolean).at(-1) ?? '';
          const targetsElement = /^(?:input|textarea)(?:[:.#[]|$)/.test(leaf);
          const targetsFieldClass =
            /\.(?:[a-z0-9_-]*-(?:input|textarea|editor|search-input|title-input|byte-input|pb-input))(?:[:.[]|$)/.test(
              leaf,
            ) &&
            !/\.(?:[a-z0-9_-]*-(?:wrap|box|head|row|bar|clear|btn|button|icon|toggle|label|shell|panel|dialog|modal|card|list|item|group|hint|err|empty|result|preview|actions))/.test(
              leaf,
            );
          if (!targetsElement && !targetsFieldClass) continue;

          const leafClasses = extractClasses(leaf);
          if ([...leafClasses].some((cls) => innerContainerClasses.has(cls))) continue;
          if ([...leafClasses].some((cls) => intentionalManagedFields.has(cls))) continue;
          if ([...leafClasses].some((cls) => nonFieldElements.has(cls))) continue;

          const allClasses = extractClasses(part);
          const coveredBySelectorContainer = [...allClasses].some((cls) =>
            innerContainerClasses.has(cls),
          );
          const coveredByExclusion = [...leafClasses].some(
            (cls) => inputExcluded.has(cls) || textareaExcluded.has(cls),
          );
          const coveredByTsxContainer = [...leafClasses].some((cls) => {
            const usages = fieldAncestors.get(cls);
            return (
              Boolean(usages && usages.length > 0) &&
              usages!.every((anc) => [...anc].some((a) => innerContainerClasses.has(a)))
            );
          });

          if (!coveredBySelectorContainer && !coveredByExclusion && !coveredByTsxContainer) {
            violations.push(`${rel} :: ${part}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
