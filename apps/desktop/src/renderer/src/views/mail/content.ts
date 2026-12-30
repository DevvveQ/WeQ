import * as timeFormat from '@weq/time';
import DOMPurify from 'dompurify';
import { validMailAddress } from '@weq/service/mail-wire';
import type { MailAddress, MailDetail } from '@weq/service/mail';

import { adaptMailFragmentDarkTheme } from './bodyTheme';

const mailImageData = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i;
const absoluteLength = /^([0-9]+(?:\.[0-9]+)?)(px|pt|pc|in|cm|mm|em|rem)?$/i;

function parsePixelLength(raw: string | null | undefined, allowUnitless: boolean): number | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/\s*!important\s*$/i, '')
    .trim();
  const match = absoluteLength.exec(cleaned);
  if (!match) return null;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value < 0) return null;
  if (!match[2] && !allowUnitless && value !== 0) return null;
  const unit = (match[2] ?? 'px').toLowerCase();
  if (unit === 'px') return value;
  if (unit === 'pt') return (value * 96) / 72;
  if (unit === 'pc') return value * 16;
  if (unit === 'in') return value * 96;
  if (unit === 'cm') return (value * 96) / 2.54;
  if (unit === 'mm') return (value * 96) / 25.4;
  return value * 16;
}

function effectiveAxisPixels(element: Element, axis: 'width' | 'height'): number | null {
  const style = (element as HTMLElement).style;
  const candidates = [
    parsePixelLength(element.getAttribute(axis), true),
    parsePixelLength(style?.getPropertyValue(axis), false),
    parsePixelLength(style?.getPropertyValue(`max-${axis}`), false),
  ].filter((value): value is number => value !== null);
  return candidates.length ? Math.min(...candidates) : null;
}

function dataImageDimensions(src: string): { width: number; height: number } | null {
  const match = /^data:image\/(gif|png);base64,([A-Za-z0-9+/=]+)/i.exec(src);
  if (!match) return null;
  const kind = match[1]!.toLowerCase();
  const encoded = match[2]!.slice(0, kind === 'png' ? 36 : 16);
  const padded = encoded.slice(0, encoded.length - (encoded.length % 4));
  try {
    const binary = atob(padded);
    if (kind === 'gif' && binary.length >= 10 && binary.startsWith('GIF8')) {
      return {
        width: binary.charCodeAt(6) | (binary.charCodeAt(7) << 8),
        height: binary.charCodeAt(8) | (binary.charCodeAt(9) << 8),
      };
    }
    if (
      kind === 'png' &&
      binary.length >= 24 &&
      binary.slice(0, 8) === '\x89PNG\r\n\x1a\n' &&
      binary.slice(12, 16) === 'IHDR'
    ) {
      const read = (offset: number): number =>
        ((binary.charCodeAt(offset) << 24) |
          (binary.charCodeAt(offset + 1) << 16) |
          (binary.charCodeAt(offset + 2) << 8) |
          binary.charCodeAt(offset + 3)) >>>
        0;
      return { width: read(16), height: read(20) };
    }
  } catch {
    return null;
  }
  return null;
}

function isHiddenMailElement(element: Element, isImage: boolean): boolean {
  if (element.hasAttribute('hidden')) return true;
  const style = (element as HTMLElement).style;
  if (!style) return false;
  const display = style.getPropertyValue('display').trim().toLowerCase();
  if (display === 'none') return true;
  const visibility = style.getPropertyValue('visibility').trim().toLowerCase();
  if (visibility === 'hidden' || visibility === 'collapse') return true;
  const opacityRaw = style.getPropertyValue('opacity').trim();
  if (opacityRaw && Number.parseFloat(opacityRaw) === 0) return true;
  if (!isImage) {
    const overflow = style.getPropertyValue('overflow').trim().toLowerCase();
    const overflowY = style.getPropertyValue('overflow-y').trim().toLowerCase();
    if (overflow === 'hidden' || overflowY === 'hidden') {
      const maxH = parsePixelLength(style.getPropertyValue('max-height'), false);
      const height = parsePixelLength(style.getPropertyValue('height'), false);
      if (maxH === 0 || height === 0) return true;
    }
  }
  return false;
}

function isHiddenMailImage(image: Element): boolean {
  let current: Element | null = image;
  while (current) {
    if (isHiddenMailElement(current, current === image)) return true;
    current = current.parentElement;
  }
  const width = effectiveAxisPixels(image, 'width');
  const height = effectiveAxisPixels(image, 'height');
  if (width === 0 || height === 0) return true;
  if (width !== null && height !== null && width <= 1 && height <= 1) return true;
  const src = image.getAttribute('src');
  if (src) {
    const dims = dataImageDimensions(src);
    if (dims && (dims.width === 0 || dims.height === 0 || (dims.width <= 1 && dims.height <= 1)))
      return true;
  }
  return false;
}

export function mailError(error: unknown): string {
  return error instanceof Error ? error.message : '邮箱操作失败，请重试。';
}

export function formatMailTime(time: number, short = false): string {
  if (!time) return '-';
  return short
    ? timeFormat.formatListTimestamp(timeFormat.unixDate(time))
    : timeFormat.formatUnixTime(time);
}

export function formatMailSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function parseMailRecipients(value: string): MailAddress[] {
  const result: MailAddress[] = [];
  for (const part of value
    .split(/[,;\n]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)) {
    const bracket = /^(.*?)<([^<>]+)>$/.exec(part);
    const email = (bracket?.[2] ?? part).trim();
    const name = (bracket?.[1] ?? '').trim().replace(/^"|"$/g, '');
    if (name.length > 256) throw new Error('收件人名称过长。');
    if (!validMailAddress(email)) throw new Error('请填写有效的邮箱地址。');
    if (!result.some((entry) => entry.email.toLowerCase() === email.toLowerCase()))
      result.push({ email, name });
  }
  return result;
}

export function addressText(addresses: readonly MailAddress[]): string {
  return addresses.map((entry) => entry.email).join(', ');
}

export function sanitizeMailEditorHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'p',
      'br',
      'div',
      'span',
      'b',
      'strong',
      'i',
      'em',
      'u',
      's',
      'ul',
      'ol',
      'li',
      'blockquote',
      'pre',
      'code',
      'a',
    ],
    ALLOWED_ATTR: ['href'],
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: ['style', 'script', 'template'],
  });
}

export function plainMailText(html: string): string {
  const fragment = DOMPurify.sanitize(html.replace(/<(?:br|\/p|\/div|\/li)>/gi, '$&\n'), {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'script', 'img', 'template'],
    FORBID_ATTR: ['src', 'srcset'],
  });
  return fragment?.textContent ?? '';
}

export function textMailHtml(text: string): string {
  const node = document.createElement('div');
  node.textContent = text;
  return node.innerHTML.replace(/\n/g, '<br>');
}

export function mailExternalLink(value: string): string | null {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export type MailImagePolicy = 'none' | 'inline' | 'all';

export interface MailBodyImages {
  ids: string[];
  inlineIds: string[];
  externalIds: string[];
  hasData: boolean;
  hasInline: boolean;
  hasExternal: boolean;
  hasImages: boolean;
}

const mailInlineUuid = /^[0-9a-f-]{36}$/i;

function isInlineMailImage(image: Element): boolean {
  return image.getAttribute('data-mail-image-source') === 'inline';
}

export function mailBodyFragment(
  html: string,
  images: boolean | MailImagePolicy,
): DocumentFragment {
  const policy: MailImagePolicy = typeof images === 'boolean' ? (images ? 'all' : 'none') : images;
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { html: true },
    SANITIZE_NAMED_PROPS: true,
    FORBID_TAGS: [
      'style',
      'script',
      'form',
      'iframe',
      'object',
      'embed',
      'link',
      'meta',
      'base',
      'template',
      'input',
      'button',
      'textarea',
      'video',
      'audio',
      'source',
    ],
    FORBID_ATTR:
      policy === 'none'
        ? ['src', 'srcset', 'ping', 'target', 'download', 'autofocus', 'contenteditable']
        : ['srcset', 'ping', 'target', 'download', 'autofocus', 'contenteditable'],
  });
  if (!fragment) return document.createDocumentFragment();
  for (const link of fragment.querySelectorAll('a')) {
    const value = link.getAttribute('href') ?? '';
    if (!value.startsWith('#') && !mailExternalLink(value)) link.removeAttribute('href');
    link.setAttribute('rel', 'noreferrer noopener');
  }
  for (const image of fragment.querySelectorAll('img')) {
    const value = image.getAttribute('src') ?? '';
    if (!mailImageData.test(value)) image.removeAttribute('src');
  }
  return fragment;
}

export function mailBodyImages(html: string): MailBodyImages {
  const fragment = mailBodyFragment(html, 'all');
  const visible = [...fragment.querySelectorAll('img')].filter(
    (image) => !isHiddenMailImage(image),
  );
  const inlineIds: string[] = [];
  const externalIds: string[] = [];
  const seenInline = new Set<string>();
  const seenExternal = new Set<string>();
  for (const image of visible) {
    const id = image.getAttribute('data-mail-inline') ?? '';
    if (!mailInlineUuid.test(id)) continue;
    // 未带来源标记的旧缓存令牌保守归为外链，避免「仅内嵌」误发外部请求。
    if (isInlineMailImage(image)) {
      if (!seenInline.has(id)) {
        seenInline.add(id);
        inlineIds.push(id);
      }
    } else if (!seenExternal.has(id)) {
      seenExternal.add(id);
      externalIds.push(id);
    }
  }
  const hasData = visible.some((image) => image.hasAttribute('src'));
  const hasInline = inlineIds.length > 0 || hasData;
  const hasExternal = externalIds.length > 0;
  return {
    ids: [...new Set([...inlineIds, ...externalIds])],
    inlineIds,
    externalIds,
    hasData,
    hasInline,
    hasExternal,
    hasImages: hasInline || hasExternal,
  };
}

export function mailDocument(
  html: string,
  images: boolean | MailImagePolicy,
  sources: Record<string, string>,
  scheme: 'light' | 'dark' = 'light',
): string {
  const policy: MailImagePolicy = typeof images === 'boolean' ? (images ? 'all' : 'none') : images;
  const fragment = mailBodyFragment(html, policy);
  if (scheme === 'dark') adaptMailFragmentDarkTheme(fragment);
  if (policy !== 'none')
    for (const image of fragment.querySelectorAll('img[data-mail-inline]')) {
      if (policy === 'inline' && !isInlineMailImage(image)) continue;
      const value = sources[image.getAttribute('data-mail-inline') ?? ''];
      if (value && mailImageData.test(value)) image.setAttribute('src', value);
    }
  const holder = document.createElement('div');
  holder.append(fragment);
  const csp =
    "default-src 'none'; script-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
  const fallbackFg = scheme === 'dark' ? '#e8eaed' : '#1f2328';
  const divider = scheme === 'dark' ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.12)';
  const style = `html{color:var(--mail-fg,${fallbackFg});color-scheme:${scheme};background:transparent}
body{margin:0;padding:20px;font:14px/1.65 system-ui,sans-serif;overflow-wrap:anywhere;background:transparent}
img,table{max-width:100%}img{height:auto}img:not([src]){display:none}
a{color:var(--mail-accent)}a:not([href]){color:inherit;text-decoration:none}pre{white-space:pre-wrap}
hr{border:0;border-top:1px solid ${divider}}
blockquote{margin:12px 0;padding-inline-start:16px;border-inline-start:2px solid currentColor;opacity:.85}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="${scheme}"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><style>${style}</style></head><body>${holder.innerHTML}</body></html>`;
}

export interface MailDraft {
  unsaved?: boolean;
  key: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  content: string;
  plainText: boolean;
  attachments: MailDetail['attachments'];
  replyId?: string;
  forwardId?: string;
  draftId?: string;
}

export function newMailDraft(): MailDraft {
  return {
    key: crypto.randomUUID(),
    to: '',
    cc: '',
    bcc: '',
    subject: '',
    content: '',
    plainText: false,
    attachments: [],
  };
}

export function draftFromMail(
  mail: MailDetail,
  mode: 'reply' | 'all' | 'forward' | 'edit',
  selfEmail: string,
): MailDraft {
  const draft = newMailDraft();
  if (mode === 'edit')
    return {
      ...draft,
      draftId: mail.id,
      to: addressText(mail.to),
      cc: addressText(mail.cc),
      bcc: addressText(mail.bcc),
      subject: mail.subject,
      content: sanitizeMailEditorHtml(mail.html),
      attachments: mail.attachments.filter((item) => item.available),
    };
  const sender = mail.replyTo?.email ? mail.replyTo : mail.sender;
  const recipients =
    mode === 'forward'
      ? []
      : [sender, ...(mode === 'all' ? mail.to : [])].filter(
          (entry) => entry.email && entry.email.toLowerCase() !== selfEmail.toLowerCase(),
        );
  const unique = recipients.filter(
    (entry, index) =>
      recipients.findIndex(
        (candidate) => candidate.email.toLowerCase() === entry.email.toLowerCase(),
      ) === index,
  );
  return {
    ...draft,
    to: addressText(unique),
    cc:
      mode === 'all'
        ? addressText(
            mail.cc.filter(
              (entry) =>
                entry.email.toLowerCase() !== selfEmail.toLowerCase() &&
                !unique.some(
                  (candidate) => candidate.email.toLowerCase() === entry.email.toLowerCase(),
                ),
            ),
          )
        : '',
    subject: `${mode === 'forward' ? 'Fwd' : 'Re'}: ${mail.subject.replace(/^(?:Re|Fwd?):\s*/i, '')}`,
    content: `<p><br></p><blockquote>${textMailHtml(`发件人：${mail.sender.name || mail.sender.email}\n日期：${formatMailTime(mail.time)}\n主题：${mail.subject}`)}<br>${sanitizeMailEditorHtml(mail.html)}</blockquote>`,
    replyId: mode === 'forward' ? undefined : mail.id,
    forwardId: mode === 'forward' ? mail.id : undefined,
    attachments: mode === 'forward' ? mail.attachments.filter((item) => item.available) : [],
  };
}
