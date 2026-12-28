import { readFileSync } from 'node:fs';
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
        if (/^@(media|supports|layer|container)\b/.test(header)) {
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
  return out;
}

function parseLengthPx(token: string): number | 'var' | null {
  if (token.startsWith('var(') || token.startsWith('calc(')) return 'var';
  if (/^0(?:px|rem|em)?$/.test(token)) return 0;
  const m = token.match(/^(\d+(?:\.\d+)?)px$/);
  return m ? Number(m[1]) : null;
}

function inlinePaddingSides(decls: Map<string, string>): Array<number | 'var'> {
  const sides: Array<number | 'var'> = [];
  const pad = decls.get('padding');
  if (pad) {
    const tokens = splitCssTokens(pad);
    const horizontal =
      tokens.length === 1
        ? [tokens[0]!, tokens[0]!]
        : tokens.length === 2 || tokens.length === 3
          ? [tokens[1]!, tokens[1]!]
          : [tokens[1]!, tokens[3]!];
    for (const token of horizontal) {
      const parsed = parseLengthPx(token);
      if (parsed !== null) sides.push(parsed);
    }
  }
  const inline = decls.get('padding-inline');
  if (inline) {
    sides.length = 0;
    const tokens = splitCssTokens(inline);
    const horizontal = tokens.length === 1 ? [tokens[0]!, tokens[0]!] : [tokens[0]!, tokens[1]!];
    for (const token of horizontal) {
      const parsed = parseLengthPx(token);
      if (parsed !== null) sides.push(parsed);
    }
  }
  for (const prop of [
    'padding-left',
    'padding-right',
    'padding-inline-start',
    'padding-inline-end',
  ]) {
    const val = decls.get(prop);
    if (val) {
      const parsed = parseLengthPx(val);
      if (parsed !== null) sides.push(parsed);
    }
  }
  return sides;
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

describe('透明悬停面呼吸边距一致性', () => {
  it('样式入口已引入共享悬停底色变量并声明全部边距 token', () => {
    const indexCss = readFileSync('src/renderer/src/styles/index.css', 'utf8');
    expect(indexCss).toContain("@import './hover-surface.css';");

    const hoverCss = readFileSync('src/renderer/src/styles/hover-surface.css', 'utf8');
    for (const token of [
      '--weq-ghost-pad-compact-y',
      '--weq-ghost-pad-compact-x',
      '--weq-ghost-pad-identity-y',
      '--weq-ghost-pad-identity-start',
      '--weq-ghost-pad-identity-end',
      '--weq-ghost-pad-row-x',
      '--weq-ghost-pad-media',
    ]) {
      expect(hoverCss).toContain(token);
    }
  });

  it('顶栏我的名片与图文身份链接在悬停态均有内边距，且跨文件特异性不被通用按钮覆写', () => {
    const identityRules = parseCssRules('src/renderer/src/styles/identity-links.css');

    const titleSelf = identityRules.find(
      (rule) => rule.selector === '.weq-title-profile-avatar.weq-self-identity-link',
    );
    expect(titleSelf).toBeDefined();
    expect(titleSelf!.decls.get('padding-block')).toContain('--weq-ghost-pad-identity-y');
    expectInlinePaddingAtLeast(titleSelf!.decls, 4, '顶栏我的名片');

    // 窄屏持久搜索与非持久展开搜索在隐藏昵称时均同步恢复纯头像 36×36 居中。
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
    expect(qznIdentity!.decls.get('padding-block')).toContain('--weq-ghost-pad-identity-y');
    expectInlinePaddingAtLeast(qznIdentity!.decls, 4, '图文身份链接');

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

  it('资料卡来源群、自己名片编辑字段、媒体徽章与群成员预览均保留悬停留白', () => {
    const friendClue = parseCssRules('src/renderer/src/styles/friend-clue.css').find(
      (rule) => rule.selector === '.weq-friend-source-group',
    );
    expect(friendClue).toBeDefined();
    expectInlinePaddingAtLeast(friendClue!.decls, 4, '.weq-friend-source-group');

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
});
