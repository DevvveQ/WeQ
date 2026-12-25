// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { MailDetail } from '@weq/service/mail';
import {
  draftFromMail,
  mailBodyImages,
  mailBodyFragment,
  mailDocument,
  mailExternalLink,
  parseMailRecipients,
  sanitizeMailEditorHtml,
  textMailHtml,
} from '../src/renderer/src/views/mail/content';

const detail: MailDetail = {
  id: 'fixture',
  folderId: 1,
  messageId: '',
  subject: '主题',
  snippet: '',
  sender: { name: '发件人', email: 'sender@example.invalid' },
  to: [
    { name: '', email: 'self@example.invalid' },
    { name: '', email: 'other@example.invalid' },
  ],
  cc: [
    { name: '', email: 'other@example.invalid' },
    { name: '', email: 'cc@example.invalid' },
  ],
  bcc: [],
  time: 1,
  size: 10,
  unread: false,
  starred: false,
  hasAttachments: true,
  draft: false,
  html: '<p>正文</p>',
  replyTo: null,
  attachments: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'a.txt',
      size: 10,
      big: false,
      available: true,
    },
  ],
};

describe('原生邮箱界面逻辑', () => {
  it('收件人去重并保留名字，拒绝无效地址与头注入', () => {
    expect(
      parseMailRecipients('小林 <a@example.invalid>, a@example.invalid; b@example.invalid'),
    ).toEqual([
      { name: '小林', email: 'a@example.invalid' },
      { name: '', email: 'b@example.invalid' },
    ]);
    expect(() => parseMailRecipients('a@example.invalid\nBcc:evil@example.invalid')).toThrow(
      '有效',
    );
    expect(() => parseMailRecipients('invalid')).toThrow('有效');
  });
  it('回复全部排除自己和重复收件人，转发引用附件而不复制凭据', () => {
    const reply = draftFromMail(detail, 'all', 'self@example.invalid');
    expect(reply.to).toBe('sender@example.invalid, other@example.invalid');
    expect(reply.cc).toBe('cc@example.invalid');
    expect(reply.replyId).toBe(detail.id);
    expect(reply.attachments).toEqual([]);
    const forward = draftFromMail(detail, 'forward', 'self@example.invalid');
    expect(forward.forwardId).toBe(detail.id);
    expect(forward.attachments).toEqual(detail.attachments);
    expect(forward.content).toContain('blockquote');
  });
  it('文本转富文本不会把尖括号当成标签，编辑器净化移除活动内容', () => {
    expect(textMailHtml('<script>test</script>\nnext')).toBe(
      '&lt;script&gt;test&lt;/script&gt;<br>next',
    );
    const html = sanitizeMailEditorHtml(
      '<b>正文</b><script>window.attack=1</script><a href="javascript:alert(1)">链接</a><img src="https://tracker.invalid">',
    );
    expect(html).toContain('<b>正文</b>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<img');
  });
  it('正文默认阻断图片，保留不透明图片令牌并隔离脚本和表单', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const input = `<img src="https://tracker.invalid/a" data-mail-inline="${id}"><script>window.attack=1</script><form><input></form><a href="https://example.invalid" target="_top" ping="https://tracker.invalid">链接</a>`;
    const fragment = mailBodyFragment(input, false);
    expect(fragment.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(fragment.querySelector('script,form,input')).toBeNull();
    expect(fragment.querySelector('a')?.hasAttribute('target')).toBe(false);
    expect(fragment.querySelector('a')?.hasAttribute('ping')).toBe(false);
    expect(mailBodyImages(input)).toEqual({
      ids: [id],
      inlineIds: [],
      externalIds: [id],
      hasData: false,
      hasInline: false,
      hasExternal: true,
      hasImages: true,
    });
    const html = mailDocument(input, false, {});
    expect(html).toContain("script-src 'none'");
    expect(html).toContain('no-referrer');
    expect(html).not.toContain('src="https://tracker.invalid');
  });
  it('正文区分本地、QQ 内嵌与第三方外链图片并按策略渲染', () => {
    const inlineId = '44444444-4444-4444-8444-444444444444';
    const externalId = '55555555-5555-4555-8555-555555555555';
    const legacyId = '66666666-6666-4666-8666-666666666666';
    const sample = `<img src="data:image/png;base64,AAAA"><img data-mail-inline="${inlineId}" data-mail-image-source="inline"><img data-mail-inline="${externalId}" data-mail-image-source="external"><img data-mail-inline="${legacyId}">`;
    expect(mailBodyImages(sample)).toEqual({
      ids: [inlineId, externalId, legacyId],
      inlineIds: [inlineId],
      externalIds: [externalId, legacyId],
      hasData: true,
      hasInline: true,
      hasExternal: true,
      hasImages: true,
    });
    const sources = {
      [inlineId]: 'data:image/png;base64,BBBB',
      [externalId]: 'data:image/png;base64,CCCC',
      [legacyId]: 'data:image/png;base64,DDDD',
    };
    const noneDoc = mailDocument(sample, 'none', sources);
    expect(noneDoc).not.toContain('base64,AAAA');
    expect(noneDoc).not.toContain('base64,BBBB');
    expect(noneDoc).not.toContain('base64,CCCC');
    expect(noneDoc).not.toContain('base64,DDDD');
    const inlineDoc = mailDocument(sample, 'inline', sources);
    expect(inlineDoc).toContain('base64,AAAA');
    expect(inlineDoc).toContain('base64,BBBB');
    expect(inlineDoc).not.toContain('base64,CCCC');
    expect(inlineDoc).not.toContain('base64,DDDD');
    const allDoc = mailDocument(sample, 'all', sources);
    expect(allDoc).toContain('base64,AAAA');
    expect(allDoc).toContain('base64,BBBB');
    expect(allDoc).toContain('base64,CCCC');
    expect(allDoc).toContain('base64,DDDD');
  });
  it('正文只将实际可加载且可见的图片列为可显示', () => {
    const beaconId = '22222222-2222-4222-8222-222222222222';
    const iconId = '33333333-3333-4333-8333-333333333333';
    const spacerGif =
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const spacerPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    expect(mailBodyImages('<p>正文</p><img alt="占位">').hasImages).toBe(false);
    expect(mailBodyImages('<img src="data:image/png;base64,AAAA">').hasImages).toBe(true);
    expect(
      mailBodyImages(`<p>正文</p><img width="1" height="1" alt="" data-mail-inline="${beaconId}">`),
    ).toMatchObject({ ids: [], hasImages: false });
    expect(
      mailBodyImages(
        `<img style="width:1px !important;height:1px !important" data-mail-inline="${beaconId}">`,
      ).hasImages,
    ).toBe(false);
    expect(
      mailBodyImages(`<img width="0" height="20" data-mail-inline="${beaconId}">`).hasImages,
    ).toBe(false);
    expect(
      mailBodyImages(`<img style="display:none" data-mail-inline="${beaconId}">`).hasImages,
    ).toBe(false);
    expect(mailBodyImages(`<div hidden><img data-mail-inline="${beaconId}"></div>`).hasImages).toBe(
      false,
    );
    expect(
      mailBodyImages(
        `<div style="max-height:0;overflow:hidden"><img data-mail-inline="${beaconId}"></div>`,
      ).hasImages,
    ).toBe(false);
    expect(mailBodyImages(`<img src="${spacerGif}">`).hasImages).toBe(false);
    expect(mailBodyImages(`<img src="${spacerPng}">`).hasImages).toBe(false);
    expect(
      mailBodyImages(`<img width="600" height="1" data-mail-inline="${iconId}">`),
    ).toMatchObject({ ids: [iconId], externalIds: [iconId], hasImages: true });
    expect(
      mailBodyImages(
        `<img width="1" height="1" data-mail-inline="${beaconId}"><img width="16" height="16" data-mail-inline="${iconId}">`,
      ),
    ).toMatchObject({ ids: [iconId], externalIds: [iconId], hasImages: true });
  });
  it('深色模式正文声明 color-scheme 并适配浅色背景、深色文字与边框，保留彩色按钮与浅色模式', () => {
    const githubSample = `<div style="background-color:#ffffff"><h1 style="color:#1f2328">CI workflow run</h1><div style="background-color:#f6f8fa;border:1px solid #d0d7de"><p style="color:#57606a">Some jobs failed</p><a href="https://github.com/org/repo" style="background-color:#1f883d;color:#ffffff">View workflow run</a><a href="https://github.com/org/repo" style="color:#0969da">Details</a></div><table><tr><td bgcolor="#ffebe9" style="color:#cf222e">Failed</td><td style="background-color:#facc15;color:#24292f">Warn</td></tr></table><font color="#333333">Legacy</font></div>`;
    const darkHtml = mailDocument(githubSample, false, {}, 'dark');
    expect(darkHtml).toContain('<meta name="color-scheme" content="dark">');
    expect(darkHtml).toContain('color-scheme:dark');
    const doc = new DOMParser().parseFromString(darkHtml, 'text/html');
    const outer = doc.querySelector('body > div') as HTMLElement;
    const heading = doc.querySelector('h1') as HTMLElement;
    const card = outer.querySelector('div') as HTMLElement;
    const muted = card.querySelector('p') as HTMLElement;
    const [greenBtn, blueLink] = [...card.querySelectorAll('a')] as HTMLElement[];
    const [failedCell, warnCell] = [...doc.querySelectorAll('td')] as HTMLElement[];
    const font = doc.querySelector('font') as HTMLElement;

    expect(outer.style.backgroundColor).toBe('transparent');
    expect(heading.style.color).not.toBe('rgb(31, 35, 40)');
    expect(card.style.backgroundColor).toContain('rgba(255, 255, 255,');
    expect(card.style.borderTopColor).toContain('rgba(255, 255, 255,');
    expect(muted.style.color).not.toBe('rgb(87, 96, 106)');
    expect(greenBtn.style.backgroundColor).toBe('rgb(31, 136, 61)');
    expect(greenBtn.style.color).toBe('rgb(255, 255, 255)');
    expect(blueLink.style.color).not.toBe('rgb(9, 105, 218)');
    expect(failedCell.hasAttribute('bgcolor')).toBe(false);
    expect(failedCell.style.backgroundColor).toContain('rgba(');
    expect(failedCell.style.color).not.toBe('rgb(207, 34, 46)');
    expect(warnCell.style.backgroundColor).toBe('rgb(250, 204, 21)');
    expect(warnCell.style.color).toBe('rgb(36, 41, 47)');
    expect(font.hasAttribute('color')).toBe(false);
    expect(font.style.color).not.toBe('');

    const lightHtml = mailDocument(githubSample, false, {}, 'light');
    expect(lightHtml).toContain('<meta name="color-scheme" content="light">');
    expect(lightHtml).toContain('background-color:#ffffff');
    expect(lightHtml).toContain('bgcolor="#ffebe9"');
  });
  it('外部链接只接受 HTTP(S)，不允许带身份信息或脚本协议', () => {
    expect(mailExternalLink('https://example.invalid/path')).toBe('https://example.invalid/path');
    expect(mailExternalLink('javascript:alert(1)')).toBeNull();
    expect(mailExternalLink('https://user:secret@example.invalid')).toBeNull();
    expect(mailExternalLink('file:///etc/passwd')).toBeNull();
  });
});
