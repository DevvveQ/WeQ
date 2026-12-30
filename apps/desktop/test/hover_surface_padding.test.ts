import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

interface ParsedRule {
  selector: string;
  decls: Map<string, string>;
}

function parseCssRules(path: string): ParsedRule[] {
  const raw = readFileSync(path, 'utf8');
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

function splitCssTokens(value: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (const ch of value.trim()) {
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
  return out.filter((token) => token !== '!important');
}

function normalizePaddingToken(token: string | null): string | null {
  if (token === null) return null;
  const s = token
    .replace(/\s*!important\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return /^0(?:px|rem|em|%)$/.test(s) ? '0' : s;
}

function extractPaddingSides(decls: Map<string, string>) {
  let top: string | null = null;
  let right: string | null = null;
  let bottom: string | null = null;
  let left: string | null = null;

  const pad = decls.get('padding');
  if (pad) {
    const t = splitCssTokens(pad);
    if (t.length === 1) {
      top = right = bottom = left = normalizePaddingToken(t[0]!);
    } else if (t.length === 2) {
      top = bottom = normalizePaddingToken(t[0]!);
      right = left = normalizePaddingToken(t[1]!);
    } else if (t.length === 3) {
      top = normalizePaddingToken(t[0]!);
      right = left = normalizePaddingToken(t[1]!);
      bottom = normalizePaddingToken(t[2]!);
    } else if (t.length >= 4) {
      top = normalizePaddingToken(t[0]!);
      right = normalizePaddingToken(t[1]!);
      bottom = normalizePaddingToken(t[2]!);
      left = normalizePaddingToken(t[3]!);
    }
  }
  const block = decls.get('padding-block');
  if (block) {
    const t = splitCssTokens(block);
    if (t.length === 1) top = bottom = normalizePaddingToken(t[0]!);
    else if (t.length >= 2) {
      top = normalizePaddingToken(t[0]!);
      bottom = normalizePaddingToken(t[1]!);
    }
  }
  const inline = decls.get('padding-inline');
  if (inline) {
    const t = splitCssTokens(inline);
    if (t.length === 1) left = right = normalizePaddingToken(t[0]!);
    else if (t.length >= 2) {
      left = normalizePaddingToken(t[0]!);
      right = normalizePaddingToken(t[1]!);
    }
  }
  if (decls.has('padding-top') || decls.has('padding-block-start')) {
    top = normalizePaddingToken(decls.get('padding-top') ?? decls.get('padding-block-start')!);
  }
  if (decls.has('padding-right') || decls.has('padding-inline-end')) {
    right = normalizePaddingToken(decls.get('padding-right') ?? decls.get('padding-inline-end')!);
  }
  if (decls.has('padding-bottom') || decls.has('padding-block-end')) {
    bottom = normalizePaddingToken(decls.get('padding-bottom') ?? decls.get('padding-block-end')!);
  }
  if (decls.has('padding-left') || decls.has('padding-inline-start')) {
    left = normalizePaddingToken(decls.get('padding-left') ?? decls.get('padding-inline-start')!);
  }
  return { top, right, bottom, left };
}

function parseLengthPx(token: string): number | 'var' | null {
  if (token.startsWith('var(') || token.startsWith('calc(')) return 'var';
  if (/^0(?:px|rem|em)?$/.test(token)) return 0;
  const m = token.match(/^(\d+(?:\.\d+)?)px$/);
  return m ? Number(m[1]) : null;
}

function inlinePaddingSides(decls: Map<string, string>): Array<number | 'var'> {
  const { left, right } = extractPaddingSides(decls);
  const out: Array<number | 'var'> = [];
  for (const val of [left, right]) {
    if (val === null) continue;
    const parsed = parseLengthPx(val);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function expectInlinePaddingAtLeast(decls: Map<string, string>, minPx: number, label: string) {
  const sides = inlinePaddingSides(decls);
  expect(sides.length, `${label} 缺少横向 padding`).toBeGreaterThan(0);
  for (const side of sides) {
    if (side !== 'var') {
      expect(side, `${label} 横向 padding 过窄`).toBeGreaterThanOrEqual(minPx);
    }
  }
}

function expectConcentricPill(decls: Map<string, string>, label: string, expectedToken?: string) {
  const { top, right, bottom, left } = extractPaddingSides(decls);
  expect(top, `${label} 缺少 top padding`).not.toBeNull();
  expect(bottom, `${label} 缺少 bottom padding`).not.toBeNull();
  expect(left, `${label} 缺少 left padding`).not.toBeNull();
  expect(right, `${label} 缺少 right padding`).not.toBeNull();
  expect(top, `${label} 上下边距必须一致`).toBe(bottom);
  expect(left, `${label} 左侧头像边距必须与上下严格等距同心`).toBe(top);
  if (expectedToken) {
    expect(top, `${label} 应复用 ${expectedToken}`).toContain(expectedToken);
  }
  expect(decls.get('border-radius') ?? '', `${label} 应复用 --weq-radius-pill`).toContain(
    '--weq-radius-pill',
  );
}

function expectSymmetricPadding(decls: Map<string, string>, label: string) {
  const { top, right, bottom, left } = extractPaddingSides(decls);
  if (top !== null && bottom !== null) {
    expect(top, `${label} 上下 padding 应对称`).toBe(bottom);
  }
  if (left !== null && right !== null) {
    expect(left, `${label} 左右 padding 应对称`).toBe(right);
  }
}

function listFilesByExt(dir: string, exts: readonly string[], out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listFilesByExt(full, exts, out);
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function listCssFiles(dir: string, out: string[] = []): string[] {
  return listFilesByExt(dir, ['.css'], out);
}

function extractInlineMarginTokens(decls: Map<string, string>): {
  left: string | null;
  right: string | null;
} {
  let left: string | null = null;
  let right: string | null = null;
  const margin = decls.get('margin');
  if (margin) {
    const t = splitCssTokens(margin);
    if (t.length === 1) left = right = t[0]!;
    else if (t.length === 2 || t.length === 3) left = right = t[1]!;
    else if (t.length >= 4) {
      right = t[1]!;
      left = t[3]!;
    }
  }
  const marginInline = decls.get('margin-inline');
  if (marginInline) {
    const t = splitCssTokens(marginInline);
    if (t.length === 1) left = right = t[0]!;
    else if (t.length >= 2) {
      left = t[0]!;
      right = t[1]!;
    }
  }
  if (decls.has('margin-left')) left = decls.get('margin-left')!;
  if (decls.has('margin-inline-start')) left = decls.get('margin-inline-start')!;
  if (decls.has('margin-right')) right = decls.get('margin-right')!;
  if (decls.has('margin-inline-end')) right = decls.get('margin-inline-end')!;
  return { left, right };
}

function resolveCssVars(expr: string, vars: ReadonlyMap<string, string>): string {
  let cur = expr.trim();
  for (let pass = 0; pass < 6; pass += 1) {
    const idx = cur.indexOf('var(');
    if (idx === -1) break;
    let depth = 0;
    let end = -1;
    let comma = -1;
    for (let i = idx + 4; i < cur.length; i += 1) {
      const ch = cur[i]!;
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        if (depth === 0) {
          end = i;
          break;
        }
        depth -= 1;
      } else if (ch === ',' && depth === 0 && comma === -1) {
        comma = i;
      }
    }
    if (end === -1) break;
    const name = (comma === -1 ? cur.slice(idx + 4, end) : cur.slice(idx + 4, comma)).trim();
    const fallback = comma === -1 ? '' : cur.slice(comma + 1, end).trim();
    const replacement = vars.get(name) ?? fallback;
    if (!replacement) return expr;
    cur = `${cur.slice(0, idx)}(${replacement})${cur.slice(end + 1)}`;
  }
  return cur;
}

/** 将纯长度/calc 表达式求值为 px（1rem/1em 按 16px 计），无法静态求值时返回 null。 */
function evalCssLengthPx(raw: string, vars: ReadonlyMap<string, string>): number | null {
  const cleaned = resolveCssVars(raw, vars)
    .replace(/\s*!important\s*$/, '')
    .trim();
  if (!cleaned || cleaned === 'auto' || cleaned === 'none') return null;
  if (/^0(?:px|rem|em|%)?$/.test(cleaned)) return 0;

  // 词法切分：数字带单位、运算符、括号
  const tokens: Array<{ kind: 'num' | 'op' | 'lparen' | 'rparen'; value: string; num?: number }> =
    [];
  const src = cleaned.replace(/\bcalc\s*\(/gi, '(');
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' });
      i += 1;
      continue;
    }
    if ('+-*/'.includes(ch)) {
      // 处理一元正负号紧贴数字（如 -6px、-0.3rem）
      const prev = tokens[tokens.length - 1];
      const unary = !prev || prev.kind === 'op' || prev.kind === 'lparen';
      if (unary && (ch === '-' || ch === '+')) {
        const rest = src.slice(i);
        const m = rest.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(px|rem|em)?\b/i);
        if (m) {
          const base = Number(m[1]);
          const unit = (m[2] ?? '').toLowerCase();
          const scale = unit === 'rem' || unit === 'em' ? 16 : 1;
          tokens.push({ kind: 'num', value: m[0], num: base * scale });
          i += m[0].length;
          continue;
        }
      }
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }
    const rest = src.slice(i);
    const m = rest.match(/^((?:\d+(?:\.\d+)?|\.\d+))(px|rem|em)?(?=$|[\s)+*/-])/i);
    if (!m) return null;
    const base = Number(m[1]);
    const unit = (m[2] ?? '').toLowerCase();
    const scale = unit === 'rem' || unit === 'em' ? 16 : 1;
    tokens.push({ kind: 'num', value: m[0], num: base * scale });
    i += m[0].length;
  }
  if (tokens.length === 0) return null;

  let pos = 0;
  const parseExpr = (): number | null => {
    let lhs = parseTerm();
    if (lhs === null) return null;
    while (pos < tokens.length && tokens[pos]!.kind === 'op' && '+-'.includes(tokens[pos]!.value)) {
      const op = tokens[pos]!.value;
      pos += 1;
      const rhs = parseTerm();
      if (rhs === null) return null;
      lhs = op === '+' ? lhs + rhs : lhs - rhs;
    }
    return lhs;
  };
  const parseTerm = (): number | null => {
    let lhs = parseFactor();
    if (lhs === null) return null;
    while (pos < tokens.length && tokens[pos]!.kind === 'op' && '*/'.includes(tokens[pos]!.value)) {
      const op = tokens[pos]!.value;
      pos += 1;
      const rhs = parseFactor();
      if (rhs === null || (op === '/' && rhs === 0)) return null;
      lhs = op === '*' ? lhs * rhs : lhs / rhs;
    }
    return lhs;
  };
  const parseFactor = (): number | null => {
    const tok = tokens[pos];
    if (!tok) return null;
    if (tok.kind === 'op' && (tok.value === '-' || tok.value === '+')) {
      pos += 1;
      const val = parseFactor();
      if (val === null) return null;
      return tok.value === '-' ? -val : val;
    }
    if (tok.kind === 'num') {
      pos += 1;
      return tok.num!;
    }
    if (tok.kind === 'lparen') {
      pos += 1;
      const inner = parseExpr();
      if (inner === null || tokens[pos]?.kind !== 'rparen') return null;
      pos += 1;
      return inner;
    }
    return null;
  };

  const result = parseExpr();
  return result !== null && pos === tokens.length && Number.isFinite(result) ? result : null;
}

/** 解析形如 `100%` 或 `calc(100% + X)` 的横向宽限，返回相对 100% 的正补偿像素；非 100% 宽限返回 null。 */
function parsePercent100CompensationPx(
  raw: string | undefined,
  vars: ReadonlyMap<string, string>,
): number | null {
  if (!raw) return null;
  const value = raw.replace(/\s*!important\s*$/, '').trim();
  if (value === '100%') return 0;
  if (!value.includes('100%')) return null;
  // 将 100% 替换为 0px 后求值，即得 calc(100% + offset) 中的 offset。
  const replaced = value.replace(/\b100%/g, '0px');
  return evalCssLengthPx(replaced, vars);
}

function selectorSubjectClasses(selector: string): string[] {
  const out = new Set<string>();
  for (const part of selector.split(',')) {
    const tail =
      part
        .trim()
        .split(/[\s>+~]+/)
        .pop() ?? '';
    // 跳过仅修饰伪元素（::before / ::after / ::-webkit-scrollbar）的规则
    if (/::/.test(tail)) continue;
    const withoutNot = tail.replace(/:not\([^)]*\)/g, '');
    for (const m of withoutNot.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
      out.add(m[1]!);
    }
  }
  return [...out];
}

describe('透明悬停面与全站同心胶囊边距一致性', () => {
  it('样式入口已引入共享悬停与胶囊变量并声明全部统一 token', () => {
    const indexCss = readFileSync('src/renderer/src/styles/index.css', 'utf8');
    expect(indexCss).toContain("@import './hover-surface.css';");

    const hoverCss = readFileSync('src/renderer/src/styles/hover-surface.css', 'utf8');
    for (const token of [
      '--weq-radius-pill',
      '--weq-pill-sm-pad',
      '--weq-pill-sm-end',
      '--weq-pill-md-pad',
      '--weq-pill-md-end',
      '--weq-pill-lg-pad',
      '--weq-pill-lg-end',
      '--weq-ghost-pad-compact-y',
      '--weq-ghost-pad-compact-x',
      '--weq-ghost-pad-pill-y',
      '--weq-ghost-pad-pill-x',
      '--weq-ghost-pad-row-x',
      '--weq-ghost-pad-media',
      '--weq-icon-btn-optical-inset',
    ]) {
      expect(hoverCss).toContain(token);
    }
    expect(hoverCss).not.toContain('--weq-ghost-pad-identity-start');
    expect(hoverCss).not.toContain('--weq-ghost-pad-identity-end');
  });

  it('顶栏我的名片、在线状态与全站图文身份链接统一采用同心胶囊与对称悬停留白', () => {
    const identityRules = parseCssRules('src/renderer/src/styles/identity-links.css');

    const titleSelf = identityRules.find(
      (rule) => rule.selector === '.weq-title-profile-avatar.weq-self-identity-link',
    );
    expect(titleSelf).toBeDefined();
    expectConcentricPill(titleSelf!.decls, '顶栏我的名片', '--weq-pill-lg-pad');
    expect(titleSelf!.decls.get('height')).toBe('auto');

    // 顶栏可点击在线状态与个性签名胶囊具备一致的对称悬停态与圆角。
    const selfProfileRules = parseCssRules('src/renderer/src/styles/self-profile.css');
    const titleStatus = selfProfileRules.find(
      (rule) =>
        rule.selector ===
        '.app-title-bar-user > .weq-self-online-status.weq-title-online-status:not(.is-readonly)',
    );
    expect(titleStatus).toBeDefined();
    expectSymmetricPadding(titleStatus!.decls, '顶栏在线状态胶囊');
    expect(titleStatus!.decls.get('border-radius')).toContain('--weq-radius-pill');

    const titleSignature = selfProfileRules.find(
      (rule) =>
        rule.selector === '.app-title-bar-user > .app-title-bar-signature:not(.is-readonly)',
    );
    expect(titleSignature).toBeDefined();
    expectSymmetricPadding(titleSignature!.decls, '顶栏个性签名胶囊');
    expect(titleSignature!.decls.get('min-height')).toBe(titleStatus!.decls.get('min-height'));
    expect(titleSignature!.decls.get('padding')).toBe(titleStatus!.decls.get('padding'));
    expect(titleSignature!.decls.get('border-radius')).toBe(
      titleStatus!.decls.get('border-radius'),
    );

    // 窄屏持久搜索与非持久展开搜索在隐藏昵称时均同步恢复 36×36 同心纯头像。
    for (const [file, marker] of [
      ['src/renderer/src/styles/titlebar-search.css', 'is-persistent'],
      ['src/renderer/src/styles/workspace-tools.css', 'is-expanded:not(.is-persistent)'],
    ] as const) {
      const reset = parseCssRules(file).find(
        (rule) =>
          rule.selector.includes(marker) &&
          rule.selector.includes('.weq-title-profile-avatar.weq-self-identity-link'),
      );
      expect(reset, `${file} 缺少窄屏纯头像重置`).toBeDefined();
      expect(reset!.decls.get('width')).toBe('36px');
      expect(reset!.decls.get('height')).toBe('36px');
      expect(reset!.decls.get('padding')).toContain('--weq-pill-lg-pad');
    }

    const qznIdentity = identityRules.find(
      (rule) =>
        rule.selector.includes('.weq-qzn-identity-link') &&
        rule.selector.includes('.weq-number-lookup-identity'),
    );
    expect(qznIdentity).toBeDefined();
    // 需显式覆盖 .weq-qzn / .weq-qzn-forward-dialog / .weq-profile-interactions 通用 button 规则。
    expect(qznIdentity!.selector).toContain('.weq-qzn button.weq-qzn-identity-link');
    expect(qznIdentity!.selector).toContain('.weq-qzn-forward-dialog button.weq-qzn-identity-link');
    expect(qznIdentity!.selector).toContain(
      '.weq-profile-interactions button.weq-qzn-identity-link',
    );
    expectConcentricPill(qznIdentity!.decls, '图文身份链接', '--weq-pill-md-pad');

    // 通知卡片身份区同样遵守同心胶囊规范，不再出现 0 / 4 / 0 / 0 贴边。
    const noticeIdentity = parseCssRules('src/renderer/src/styles/contact-notices.css').find(
      (rule) => rule.selector === '.weq-notice-dialog .notice-avatar-button.notice-identity',
    );
    expect(noticeIdentity).toBeDefined();
    expectConcentricPill(noticeIdentity!.decls, '通知卡片身份区', '--weq-pill-md-pad');

    // 纯文本 .weq-qzn-person-link 才清零 padding，不得覆盖带头像的 .weq-qzn-identity-link。
    const zeroPersonRules = identityRules.filter(
      (rule) => rule.selector.includes('.weq-qzn-person-link') && rule.decls.get('padding') === '0',
    );
    expect(zeroPersonRules.length).toBeGreaterThan(0);
    for (const rule of zeroPersonRules) {
      expect(rule.selector).toContain(':not(.weq-qzn-identity-link)');
    }

    // QQ 空间与资料页互动区的通用 button:hover 排除纯文本链接与头像，post-head 不覆写身份链接 padding。
    const qzoneRules = parseCssRules('src/renderer/src/styles/qzone.css');
    const postHeadZero = qzoneRules.find(
      (rule) =>
        rule.selector.includes('.weq-qzn-post-head button') && rule.decls.get('padding') === '0',
    );
    expect(postHeadZero?.selector).toContain(':not(.weq-qzn-identity-link)');

    const qzoneHover = qzoneRules.find(
      (rule) => rule.selector.includes('.weq-qzn button') && rule.selector.includes(':hover'),
    );
    expect(qzoneHover?.selector).toContain('.weq-qzn-mention');
    expect(qzoneHover?.selector).toContain('.weq-qzn-profile-avatar');

    const interactionRules = parseCssRules('src/renderer/src/styles/qzone-interactions.css');
    const interactionHover = interactionRules.find(
      (rule) =>
        rule.selector.includes('.weq-profile-interactions button') &&
        rule.selector.includes(':hover'),
    );
    expect(interactionHover?.selector).toContain('.weq-qzn-mention');

    const commentLikes = interactionRules.find(
      (rule) => rule.selector === '.weq-qzn-comment-meta .weq-qzn-comment-likes',
    );
    expect(commentLikes).toBeDefined();
    expectInlinePaddingAtLeast(commentLikes!.decls, 4, '.weq-qzn-comment-likes');

    const qzoneActionRules = parseCssRules('src/renderer/src/styles/qzone-actions.css');
    const likePopoverButton = qzoneActionRules.find(
      (rule) =>
        rule.selector === '.weq-qzn-like-popover .weq-qzn-like-users > span > button:last-child',
    );
    expect(likePopoverButton).toBeDefined();
    expect(likePopoverButton!.decls.get('padding')).toBeUndefined();
  });

  it('全站头像胶囊严格同心、返回按钮与轻徽章严格双轴对称', () => {
    const concentricCases: Array<[string, string, string | undefined, string]> = [
      [
        'src/renderer/src/styles/friend-clue.css',
        '.weq-friend-source-group',
        '--weq-pill-md-pad',
        '资料卡来源群',
      ],
      [
        'src/renderer/src/styles/merge-forward-editor.css',
        '.weq-mf-sender-chip',
        '--weq-pill-md-pad',
        '合并转发发送人胶囊',
      ],
      [
        'src/renderer/src/styles/index.css',
        '.group-keyword-member',
        '--weq-pill-md-pad',
        '群关键词成员胶囊',
      ],
      [
        'src/renderer/src/styles/group-events.css',
        '.weq-group-events-participant',
        '--weq-pill-sm-pad',
        '群活动参与者胶囊',
      ],
      [
        'src/renderer/src/styles/guild-compose.css',
        '.weq-guild-compose-mention',
        '--weq-pill-sm-pad',
        '频道 @ 提及胶囊',
      ],
      [
        'src/renderer/src/im-template/styles/emoji.css',
        '.msg-reaction',
        '--weq-pill-sm-pad',
        '消息贴表情胶囊',
      ],
      [
        'src/renderer/src/im-template/styles/chat.css',
        '.weq-group-join-effect',
        undefined,
        '进群特效胶囊',
      ],
    ];

    for (const [file, selector, token, label] of concentricCases) {
      const rule = parseCssRules(file).find((item) => item.selector === selector);
      expect(rule, `${label} (${file}) 未命中`).toBeDefined();
      expectConcentricPill(rule!.decls, label, token);
    }

    // 返回按钮与轻徽章统一采用 --weq-radius-pill + 双轴对称 padding。
    const symmetricPillCases: Array<[string, string, string]> = [
      ['src/renderer/src/styles/index.css', '.weq-mface-detail-back', '表情详情返回钮'],
      ['src/renderer/src/styles/cache.css', '.weq-clean-back', '清理向导返回钮'],
      ['src/renderer/src/styles/gift-mall.css', '.weq-gift-detail-back', '礼物详情返回钮'],
      ['src/renderer/src/styles/db-repair-maintenance.css', '.weq-dbm-back', '数据库报告返回钮'],
      ['src/renderer/src/im-template/styles/base.css', '.direct-relation-badge', '亲密关系徽章'],
      ['src/renderer/src/styles/yundong.css', '.weq-yundong-title-badge', 'QQ 运动称号徽章'],
      ['src/renderer/src/styles/gray-tip-message.css', '.weq-graytip-fold-action', '灰条折叠操作'],
      ['src/renderer/src/styles/group-events.css', '.weq-ge-quote-toggle', '群事件引用开关'],
    ];

    for (const [file, selector, label] of symmetricPillCases) {
      const rule = parseCssRules(file).find((item) => item.selector === selector);
      expect(rule, `${label} (${file}) 未命中`).toBeDefined();
      expectSymmetricPadding(rule!.decls, label);
      expect(rule!.decls.get('border-radius') ?? '', `${label} 应复用 --weq-radius-pill`).toContain(
        '--weq-radius-pill',
      );
    }

    // 皮肤层与全局元数据变量不得静默遮蔽或覆写胶囊圆角。
    const msgMetaRoot = parseCssRules('src/renderer/src/styles/message-metadata.css').find(
      (rule) => rule.selector === ':root',
    );
    expect(msgMetaRoot?.decls.get('--weq-msg-chip-radius')).toContain('--weq-radius-pill');

    const compAppearanceRules = parseCssRules('src/renderer/src/styles/component-appearance.css');
    const compRadiusRule = compAppearanceRules.find(
      (rule) =>
        rule.selector.includes("[class*='-chip']") &&
        rule.decls.get('border-radius')?.includes('--weq-control-radius'),
    );
    expect(compRadiusRule?.selector).toContain('.weq-mf-sender-chip');
    expect(compRadiusRule?.selector).toContain('.weq-graytip-fold-action');

    const compBorderRule = compAppearanceRules.find(
      (rule) =>
        rule.selector.includes("[class*='-chip']") && rule.decls.get('border-style') === 'solid',
    );
    expect(compBorderRule?.selector).toContain('.weq-mf-sender-chip');
    expect(compBorderRule?.selector).toContain('.weq-graytip-fold-action');

    const yunliRadiusRule = parseCssRules('src/renderer/src/styles/yunli-appearance.css').find(
      (rule) =>
        rule.selector.includes('.weq-qzn button') &&
        rule.decls.get('border-radius')?.includes('--weq-radius-control'),
    );
    expect(yunliRadiusRule?.selector).toContain('.weq-qzn-identity-link');
  });

  it('资料卡自己名片编辑字段、媒体徽章与群成员预览均保留悬停留白', () => {
    const selfField = parseCssRules('src/renderer/src/styles/self-profile-card.css').find(
      (rule) => rule.selector === '.weq-self-field-display > button.weq-self-field-value',
    );
    expect(selfField).toBeDefined();
    expectInlinePaddingAtLeast(selfField!.decls, 4, '.weq-self-field-value');

    const baseRules = parseCssRules('src/renderer/src/im-template/styles/base.css');
    for (const selector of ['.lucky-char-badge-button', '.direct-lucky-word-badge']) {
      const badgeBtn = baseRules.find((rule) => rule.selector === selector);
      expect(badgeBtn, selector).toBeDefined();
      expectInlinePaddingAtLeast(badgeBtn!.decls, 3, selector);
    }

    const previewBtn = parseCssRules('src/renderer/src/styles/group-card.css').find(
      (rule) => rule.selector === '.weq-group-preview-avatars > button',
    );
    expect(previewBtn).toBeDefined();
    expectInlinePaddingAtLeast(previewBtn!.decls, 2, '.weq-group-preview-avatars > button');
    expect(previewBtn!.decls.get('border-radius')).toBe('50%');
  });

  it('跨文件局部样式不再把带悬停底色的列表行或操作按钮横向边距覆写为 0', () => {
    const groupProfileRules = parseCssRules('src/renderer/src/styles/group-profile.css');
    const memberRow = groupProfileRules.find(
      (rule) =>
        rule.selector === '.weq-group-page .weq-group-profile-members .group-info-member-row',
    );
    expect(memberRow).toBeDefined();
    expectInlinePaddingAtLeast(memberRow!.decls, 6, '群资料页成员行');

    const popoverRules = parseCssRules('src/renderer/src/styles/group-feature-popover.css');
    const essenceItem = popoverRules.find(
      (rule) => rule.selector === '.weq-group-feature-layer .group-essence-item',
    );
    expect(essenceItem).toBeDefined();
    expectInlinePaddingAtLeast(essenceItem!.decls, 6, '群精华浮层条目');

    const contactWorkspaceRules = parseCssRules('src/renderer/src/styles/contact-workspace.css');
    const nameDateAction = contactWorkspaceRules.find(
      (rule) => rule.selector === '.weq-profile-message-name-dates .weq-profile-section-action',
    );
    expect(nameDateAction).toBeDefined();
    expectInlinePaddingAtLeast(nameDateAction!.decls, 6, '历史昵称日期操作');
  });

  it('紧凑控件、嵌套云璃皮肤与列表行均满足最小横向悬停留白', () => {
    const cases: Array<[string, (selector: string) => boolean, number, string]> = [
      [
        'src/renderer/src/styles/group-sidebar-sections.css',
        (s) => s === '.weq-group-summary > button',
        6,
        '群侧栏摘要行',
      ],
      [
        'src/renderer/src/styles/group-sidebar-sections.css',
        (s) => s === '.weq-group-sections > .weq-group-content-actions button',
        4,
        '群侧栏工具按钮',
      ],
      [
        'src/renderer/src/styles/group-sidebar-sections.css',
        (s) =>
          s.includes("data-component-style='yunli'") &&
          s.endsWith('>> & > .weq-group-content-actions button'),
        4,
        '云璃群侧栏工具按钮',
      ],
      [
        'src/renderer/src/styles/flash-transfer.css',
        (s) => s === '.weq-ft-crumb-link, .weq-ft-crumb-current',
        6,
        '闪传面包屑',
      ],
      [
        'src/renderer/src/styles/guild-comments.css',
        (s) => s === '.weq-guild-comment-link',
        6,
        '频道评论链接',
      ],
      [
        'src/renderer/src/styles/channel.css',
        (s) => s === '.weq-channel-post-action',
        6,
        '频道帖子操作',
      ],
      [
        'src/renderer/src/styles/person-history.css',
        (s) => s === '.weq-history-expand',
        6,
        '历史展开按钮',
      ],
      [
        'src/renderer/src/im-template/styles/chat.css',
        (s) => s === '.message-code-copy',
        6,
        '代码块复制按钮',
      ],
      [
        'src/renderer/src/styles/merge-forward-editor.css',
        (s) => s === '.weq-mf-row',
        6,
        '合并转发条目',
      ],
      [
        'src/renderer/src/styles/merge-forward-editor.css',
        (s) => s === '.weq-mf-record-msg',
        6,
        '合并转发记录消息',
      ],
      [
        'src/renderer/src/styles/contact-history.css',
        (s) => s === '.contact-history-entry',
        6,
        '联系人历史条目',
      ],
      [
        'src/renderer/src/styles/help-settings.css',
        (s) => s === 'html[data-theme] .weq-settings-dialog .weq-help-bug-action',
        6,
        '帮助反馈操作行',
      ],
      [
        'src/renderer/src/styles/conversation-overview-calendar.css',
        (s) => s === '.weq-overview-calendar-row',
        6,
        '总览日历行',
      ],
      [
        'src/renderer/src/styles/remote.css',
        (s) => s === '.weq-remote-pairing-account',
        6,
        '远程配对账号行',
      ],
      [
        'src/renderer/src/styles/contact-card.css',
        (s) => s === '.weq-contact-sort-item',
        6,
        '联系人排序行',
      ],
    ];

    for (const [file, match, minPx, label] of cases) {
      const rule = parseCssRules(file).find((item) => match(item.selector));
      expect(rule, `${label} (${file}) 未命中`).toBeDefined();
      expectInlinePaddingAtLeast(rule!.decls, minPx, label);
    }
  });

  it('全仓样式不新增裸左右不等 padding，仅放行同心胶囊、安全区与结构性让位', () => {
    // 已知结构性布局让位（绝对定位角标/关闭钮、树形/层级缩进、分栏边沟、左色条补偿、滚动条让位、双按钮联体胶囊）。
    const structuralAllowlist = new Set([
      'im-template/styles/chat.css::.message-scroll',
      'im-template/styles/composer-media-tray.css::.composer-media-tray',
      'im-template/styles/composer-media-tray.css::.composer-media-tray > .composer-single-card',
      'im-template/styles/composer-media.css::.ai-voice-chip-pick',
      "im-template/styles/responsive.css:::where(html[data-weq-layout='single']) .message-scroll",
      "im-template/styles/responsive.css:::where(html[data-weq-layout='single']) .mobile-composer-expanded-editor",
      "im-template/styles/responsive.css:::where(html[data-weq-layout='single']) .chat-pane.mobile-composer-long .mobile-composer-expanded-editor",
      "im-template/styles/responsive.css:::where(html[data-weq-layout='single']) .mobile-sidebar-actions .sidebar-add-menu button",
      'styles/annual-report.css::.weq-ov-band-cell',
      'styles/annual-report.css::.weq-sp-band-cell',
      'styles/annual-report.css::.weq-dev-band-cell',
      'styles/annual-report.css::.weq-qzshare-pages',
      'styles/annual-report.css::.weq-qzshare-page',
      'styles/annual-report.css::.weq-qzshare-compose',
      'styles/bootstrap-select.css::.weq-account-workspace .weq-account-section-head',
      'styles/bootstrap-select.css::.weq-account-section-head',
      'styles/bootstrap-select.css::.weq-account-detail',
      'styles/cache.css::.weq-clean-variants',
      'styles/cache.css::.weq-pb-row',
      'styles/cache.css::.weq-pb-add',
      'styles/channel.css::.weq-channel-sidebar-heading',
      'styles/channel.css::.weq-channel-subchannels',
      'styles/contact-card.css::.weq-member-pop.weq-contact-card:not(.weq-group-page) > .weq-contact-card-body, .weq-member-pop.weq-contact-card:not(.weq-group-page) > .weq-group-page-content > .weq-contact-card-body',
      'styles/contact-notices.css::.app-shell .weq-notice-dialog .notice-card-request, .weq-notice-dialog .notice-card-request',
      'styles/conversation-settings.css::.weq-conversation-settings-pane .weq-cvs-body-head',
      'styles/conversation-settings.css::.weq-conversation-settings-pane .weq-cvs-nav',
      'styles/database-maintenance-progress.css::.weq-db-progress-stage .weq-db-progress-entry',
      'styles/database-maintenance-progress.css::.weq-db-progress-substeps .weq-db-progress-entry',
      'styles/db-repair-maintenance.css::.weq-dbm-metrics > div',
      'styles/db-repair-maintenance.css::.weq-dbm-report-metrics > div',
      "styles/desktop-panes.css::html[data-theme][data-component-style='yunli']:not([data-weq-layout='single']) .app-shell-root > .app-shell",
      'styles/export.css::.weq-exp-kinds-wrap',
      'styles/external-rkey-servers.css::.weq-set-about-list',
      'styles/favorite-emoji-import.css::.weq-favorite-import-body ul',
      'styles/forward-records.css::.weq-forward-row-diff',
      'styles/frozen-lists.css::.weq-cap-hexdump-body .weq-cap-hx-off',
      'styles/group-call.css::.weq-group-call-stage-column',
      'styles/index.css::.app-shell .notice-card-request',
      'styles/index.css::.weq-asst-notes-body',
      'styles/index.css::.weq-asst-compaction-body',
      'styles/index.css::.weq-compose-reply-card',
      'styles/index.css::.group-keyword-search input',
      'styles/index.css::.weq-cvs-body-head',
      "styles/liuli-appearance.css::html[data-theme][data-component-style='liuli']:not([data-weq-layout='single']) .app-shell-root > .app-shell",
      'styles/market-face-popover.css::.weq-mface-popover .weq-mface-lb-head',
      'styles/message-batch-action.css::.weq-message-batch-reply-excerpt',
      "styles/message-metadata.css::html:not([data-weq-layout='single']) .message-line.mine .weq-message-side:has( > :is(.weq-message-repeat, .weq-message-sending, .qq-voice-transcribe-btn.is-always) ):not(:has(> .weq-message-provenance.is-side:not(.is-hover-only)))",
      'styles/message-structure.css::.weq-structure-search-input',
      'styles/page-chrome.css::html[data-theme] .weq-workspace-page .weq-wtools-brand',
      'styles/person-history.css::.weq-history-scroll',
      'styles/qzone.css::.weq-qzn-related-detail',
      "styles/responsive-layout.css::html[data-weq-mobile-client='true'][data-weq-layout='wide'] :where(.app-shell-root[data-weq-compact-viewport]) .chat-pane:not( .composer-collapsed, .selection-mode, .without-composer, .has-composer-media, .has-composer-extensions, .has-composer-panel-replaces-editor ) >> & > .composer:has(> .composer-send-controls) > .composer-editor",
      'styles/search-scope.css::.weq-search-contact-groups',
      'styles/settings-navigation.css::.weq-settings-nav-heading',
      'styles/settings-services.css::.weq-rkey-settings .weq-set-about-list',
      'styles/udp-capture.css::.weq-udp-kv th',
    ]);

    const violations: string[] = [];
    const matchedAllowlist = new Set<string>();
    const rootDir = 'src/renderer/src';
    for (const file of listCssFiles(rootDir)) {
      const rel = relative(rootDir, file).replace(/\\/g, '/');
      for (const rule of parseCssRules(file)) {
        const { top, right, bottom, left } = extractPaddingSides(rule.decls);
        if (left === null || right === null || left === right) continue;
        // 放行安全区、滚动条宽度与消息侧边元数据动态变量。
        const combined = `${left} ${right}`;
        if (
          /safe-|window-chrome-|scrollbar-width|msg-meta-side-gap|composer-side-inset/.test(
            combined,
          )
        ) {
          continue;
        }
        // 放行同心胶囊：要求上下与左侧严格等距，且若使用 --weq-pill-* 则同档位配对并挂 --weq-radius-pill。
        const padTier = left.match(/--weq-pill-(sm|md|lg)-pad/)?.[1];
        const endTier = right.match(/--weq-pill-(sm|md|lg)-end/)?.[1];
        const hasConcentricGeometry = top !== null && top === bottom && top === left;
        const hasPillRadius = (rule.decls.get('border-radius') ?? '').includes('--weq-radius-pill');
        const isConcentricToken =
          padTier !== undefined &&
          padTier === endTier &&
          hasConcentricGeometry &&
          (hasPillRadius || rule.selector.includes('.weq-qzn-identity-link'));
        const isConcentricPill = hasPillRadius && hasConcentricGeometry;
        if (isConcentricToken || isConcentricPill) continue;
        // 放行已登记的结构性让位。
        const key = `${rel}::${rule.selector}`;
        if (structuralAllowlist.has(key)) {
          matchedAllowlist.add(key);
          continue;
        }
        violations.push(`${key} (T:${top} R:${right} B:${bottom} L:${left})`);
      }
    }

    expect(
      violations,
      '发现未登记的左右不等 padding；请改为对称 padding: Y X（末端图标按钮用 --weq-icon-btn-optical-inset 补偿），或按同心胶囊规范使用 --weq-pill-* + --weq-radius-pill',
    ).toEqual([]);

    const staleAllowlist = [...structuralAllowlist].filter((key) => !matchedAllowlist.has(key));
    expect(staleAllowlist, '发现未命中的过期 structuralAllowlist 条目，请及时清理').toEqual([]);
  });

  it('在线状态胶囊与同类负外边距控件均按横向负边距之和补偿 100% 宽限', () => {
    const hoverRoot = parseCssRules('src/renderer/src/styles/hover-surface.css').find((r) =>
      r.selector.includes(':root'),
    );
    const rootVars = new Map<string, string>();
    for (const [k, v] of hoverRoot?.decls ?? []) {
      if (k.startsWith('--')) rootVars.set(k, v);
    }

    const expectCompensated = (file: string, selector: string, label: string) => {
      const rule = parseCssRules(file).find((item) => item.selector === selector);
      expect(rule, `${label} (${file}) 未命中`).toBeDefined();
      const vars = new Map(rootVars);
      for (const [k, v] of rule!.decls) {
        if (k.startsWith('--')) vars.set(k, v);
      }
      const { left, right } = extractInlineMarginTokens(rule!.decls);
      const lPx = left ? (evalCssLengthPx(left, vars) ?? 0) : 0;
      const rPx = right ? (evalCssLengthPx(right, vars) ?? 0) : 0;
      const negTotal = Math.max(0, -lPx) + Math.max(0, -rPx);
      expect(negTotal, `${label} 应存在横向负外边距`).toBeGreaterThan(0);

      const maxWidthRaw = rule!.decls.get('max-width') ?? rule!.decls.get('max-inline-size');
      const comp = parsePercent100CompensationPx(maxWidthRaw, vars);
      expect(comp, `${label} 缺少 calc(100% + ...) 宽限补偿`).not.toBeNull();
      expect(
        comp!,
        `${label} 宽限补偿(${comp}px)小于横向负边距之和(${negTotal}px)`,
      ).toBeGreaterThanOrEqual(negTotal - 0.01);
      return rule!;
    };

    const statusBtn = expectCompensated(
      'src/renderer/src/styles/online-status.css',
      '.weq-online-status-button',
      '私聊顶栏在线状态胶囊',
    );
    expect(statusBtn.decls.get('border-radius')).toContain('--weq-radius-pill');
    expect(statusBtn.decls.get('max-width')).toBeDefined();
    expect(statusBtn.decls.get('max-inline-size')).toBeDefined();
    // 不得再由 .chat-status-desktop > .weq-online-status-button 覆写回裸 100%。
    const desktopStatusBtnOverride = parseCssRules(
      'src/renderer/src/styles/online-status.css',
    ).find((r) => r.selector === '.chat-status-desktop > .weq-online-status-button');
    expect(desktopStatusBtnOverride?.decls.get('max-inline-size')).not.toBe('100%');

    expectCompensated(
      'src/renderer/src/styles/online-status-overview.css',
      '.weq-os-friend-button',
      '在线状态总览好友胶囊',
    );
    expectCompensated(
      'src/renderer/src/styles/identity-links.css',
      '.weq-title-profile-avatar.weq-self-identity-link',
      '顶栏我的名片胶囊',
    );
    expectCompensated(
      'src/renderer/src/styles/identity-links.css',
      '.weq-qzn-identity-link, .weq-qzn button.weq-qzn-identity-link, .weq-qzn-forward-dialog button.weq-qzn-identity-link, .weq-profile-interactions button.weq-qzn-identity-link, .weq-number-lookup-identity',
      '空间与号码查找身份链接',
    );
    expectCompensated(
      'src/renderer/src/styles/identity-links.css',
      '.weq-qzn-comment-with-avatar > .weq-qzn-identity-link',
      '空间带头像评论身份链接',
    );
    expectCompensated(
      'src/renderer/src/styles/identity-links.css',
      '.weq-qzn-comment-with-avatar > .weq-identity-link',
      '空间带头像评论基础身份链接',
    );
    expectCompensated('src/renderer/src/styles/index.css', '.weq-stats-path-btn', '存储路径按钮');
  });

  it('全仓横向负外边距与 100% 宽限（含跨规则覆写与 TSX 多类组合）不得形成 border-box 自裁切', () => {
    const rootDir = 'src/renderer/src';
    const hoverRoot = parseCssRules('src/renderer/src/styles/hover-surface.css').find((r) =>
      r.selector.includes(':root'),
    );
    const rootVars = new Map<string, string>();
    for (const [k, v] of hoverRoot?.decls ?? []) {
      if (k.startsWith('--')) rootVars.set(k, v);
    }

    const allRules: Array<{ rel: string; rule: ParsedRule }> = [];
    for (const file of listCssFiles(rootDir)) {
      const rel = relative(rootDir, file).replace(/\\/g, '/');
      for (const rule of parseCssRules(file)) {
        allRules.push({ rel, rule });
      }
    }

    const sizeProps = ['width', 'inline-size', 'max-width', 'max-inline-size'] as const;
    const violations: string[] = [];

    // 记录每个单类在“无前置组合约束的自身规则”中是否带横向负外边距，以及是否带裸 100% max-width/max-inline-size。
    interface NegClassInfo {
      rel: string;
      selector: string;
      negTotal: number;
      hasOwnSafeCap: boolean;
    }
    const baseNegByClass = new Map<string, NegClassInfo[]>();
    const bareCapByClass = new Map<
      string,
      Array<{ rel: string; selector: string; prop: string }>
    >();

    for (const { rel, rule } of allRules) {
      const pos = rule.decls.get('position');
      if (pos === 'absolute' || pos === 'fixed') continue;

      const vars = new Map(rootVars);
      for (const [k, v] of rule.decls) {
        if (k.startsWith('--')) vars.set(k, v);
      }

      const { left, right } = extractInlineMarginTokens(rule.decls);
      const lPx = left ? evalCssLengthPx(left, vars) : null;
      const rPx = right ? evalCssLengthPx(right, vars) : null;
      const negTotal = (lPx !== null && lPx < 0 ? -lPx : 0) + (rPx !== null && rPx < 0 ? -rPx : 0);

      // 1) 同规则检查：设了横向负外边距的规则，若同时出现 100% 宽限，必须补足 >= negTotal。
      let ownCompensatedOrFixedMax = false;
      if (negTotal > 0) {
        for (const prop of sizeProps) {
          const val = rule.decls.get(prop);
          if (!val) continue;
          const comp = parsePercent100CompensationPx(val, vars);
          if (comp !== null) {
            if (comp + 0.01 < negTotal) {
              violations.push(
                `[同规则宽限不足] ${rel}::${rule.selector} -> ${prop}: ${val} (仅补偿 ${comp}px，小于横向负外边距之和 ${negTotal}px)`,
              );
            } else if (prop === 'max-width' || prop === 'max-inline-size') {
              ownCompensatedOrFixedMax = true;
            }
          } else if ((prop === 'max-width' || prop === 'max-inline-size') && val !== 'none') {
            ownCompensatedOrFixedMax = true;
          }
        }
      }

      // 收集目标类名索引（仅针对直接描述该类自身默认形态的单类选择器，避免把特定容器后代规则误作全局默认）。
      for (const part of rule.selector.split(',')) {
        const trimmed = part.trim();
        if (trimmed.includes('::')) continue;
        const subjects = selectorSubjectClasses(trimmed);
        if (subjects.length === 0) continue;

        const isStandaloneClass = /^\.[a-zA-Z0-9_-]+$/.test(trimmed);
        if (negTotal > 0 && isStandaloneClass) {
          const cls = subjects[0]!;
          const list = baseNegByClass.get(cls) ?? [];
          list.push({
            rel,
            selector: rule.selector,
            negTotal,
            hasOwnSafeCap: ownCompensatedOrFixedMax,
          });
          baseNegByClass.set(cls, list);
        }

        // 记录任何对某目标类写入裸 100% 宽限且未清零负边距的规则。
        const resetsMargin = left !== null && (lPx ?? 0) >= 0 && right !== null && (rPx ?? 0) >= 0;
        if (!resetsMargin) {
          for (const prop of ['max-width', 'max-inline-size'] as const) {
            const val = rule.decls.get(prop);
            if (val?.replace(/\s*!important\s*$/, '').trim() === '100%') {
              for (const cls of subjects) {
                const list = bareCapByClass.get(cls) ?? [];
                list.push({ rel, selector: trimmed, prop });
                bareCapByClass.set(cls, list);
              }
            }
          }
        }
      }
    }

    // 2) 跨规则覆写检查：基础类带横向负外边距时，其他规则命中该类不得再把它覆写回裸 100%（除非同步清零 margin）。
    for (const [cls, negInfos] of baseNegByClass) {
      const bareCaps = bareCapByClass.get(cls) ?? [];
      for (const cap of bareCaps) {
        // 避免与同规则检查重复报告同一条规则
        if (negInfos.some((info) => info.rel === cap.rel && info.selector.includes(cap.selector))) {
          continue;
        }
        const need = Math.max(...negInfos.map((i) => i.negTotal));
        violations.push(
          `[跨规则覆写回裸 100%] ${cap.rel}::${cap.selector} -> ${cap.prop}: 100% (类 .${cls} 带 ${need}px 横向负外边距，应改为 calc(100% + ...) 或先清零 margin)`,
        );
      }
    }

    // 3) TSX 多类组合检查：同一元素同时挂了「裸 max-width: 100% 基础类」与「横向负外边距修饰类」时，
    //    负外边距类必须自带足够补偿的 max-width / max-inline-size（如 .weq-online-status + .weq-online-status-button、
    //    .weq-os-friend + .weq-os-friend-button）。
    const standaloneBareCapClasses = new Set<string>();
    for (const [cls, caps] of bareCapByClass) {
      if (caps.some((c) => c.selector === `.${cls}`)) {
        standaloneBareCapClasses.add(cls);
      }
    }
    const tsxFiles = listFilesByExt(rootDir, ['.tsx', '.ts']);
    const reportedCombos = new Set<string>();
    for (const file of tsxFiles) {
      const content = readFileSync(file, 'utf8');
      for (const line of content.split('\n')) {
        if (!line.includes('className') && !line.includes('cn(')) continue;
        const tokens = new Set(line.match(/[a-zA-Z0-9_-]+/g) ?? []);
        const matchedNeg = [...tokens].filter((t) => baseNegByClass.has(t));
        const matchedBare = [...tokens].filter((t) => standaloneBareCapClasses.has(t));
        if (matchedNeg.length === 0 || matchedBare.length === 0) continue;
        for (const negCls of matchedNeg) {
          const infos = baseNegByClass.get(negCls)!;
          if (infos.every((i) => i.hasOwnSafeCap)) continue;
          for (const bareCls of matchedBare) {
            if (bareCls === negCls) continue;
            const comboKey = `${bareCls}+${negCls}`;
            if (reportedCombos.has(comboKey)) continue;
            reportedCombos.add(comboKey);
            const rel = relative(rootDir, file).replace(/\\/g, '/');
            violations.push(
              `[组合类名缺补偿] ${rel} 同时使用 .${bareCls}（带 max-width: 100%）与 .${negCls}（带横向负外边距但未补偿 max-width）`,
            );
          }
        }
      }
    }

    expect(
      violations,
      '发现横向负外边距与 100% 宽限冲突（border-box 会反噬内容区并导致短文案意外截断）；请使用 calc(100% + <横向负外边距之和>) 补偿',
    ).toEqual([]);
  });
});
