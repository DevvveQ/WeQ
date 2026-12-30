/**
 * 纯 HTML 渲染与流式落盘会话（零 DB / 原生依赖，可在主计算线程或进程内直接执行）。
 */

import { stat } from 'node:fs/promises';
import { isPlaceholderForwardSender, type MsgDecoration } from '@weq/codec';
import { marked } from 'marked';
import { systemFaceLabel } from '../../common/system_face_text';
import { normalizeBotMarkdownElements } from '../../common/bot_markdown';
import { grayTipGroupText, grayTipText, grayTipXmlToText } from '../../common/gray_tip_text';
import { isChatImageFileCandidate } from '../message_filter';
import type { ForwardMessage, RenderElement } from '../msg_view';
import type { DressBubbleManifest, DressExportManifest, DressWidgetManifest } from './dress_export';
import { elementsToText, formatTime } from './element_text';
import { createExportWriter } from './stream_utils';
import type { ResolvedSender } from './sender_resolve';
import type { ConvKind, ExportedMessage } from './types';
import { resolveUnicodeFaceGlyph } from './unicode_face_map';

const SYSFACE_SUBDIR = 'face';
const MFACE_SUBDIR = 'mface';

function isSyntheticForwardSenderKey(uid: string | undefined): boolean {
  return Boolean(uid?.startsWith('forward:'));
}

function avatarUrlForUin(uin: string): string {
  return `https://thirdqq.qlogo.cn/g?b=sdk&s=0&nk=${uin}`;
}

const PLACEHOLDER: Record<string, string> = {
  ark: '[卡片消息]',
  multiMsg: '[合并转发]',
  call: '[通话]',
  wallet: '[红包/转账]',
  onlineFolder: '[文件夹]',
  mface: '[表情]',
  shareLocation: '[位置共享]',
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeMultiline(s: string): string {
  return escapeHtml(s).replace(/\r\n?|\n/g, '<br>');
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function renderGrayTipContent(el: RenderElement): string {
  const d = el.data as Record<string, unknown>;
  switch (el.type) {
    case 'grayTipRevoke': {
      const text = (d.recallDisplayText as string) || '撤回了一条消息';
      return text;
    }
    case 'grayTipPoke': {
      return grayTipText(d) || '戳一戳';
    }
    case 'grayTipGroup':
      return grayTipGroupText(d) || '群提示';
    case 'grayTipXml': {
      const xml = (d.grayTipXmlContent as string) || '';
      if (xml) {
        const text = grayTipXmlToText(xml);
        if (text) return text;
      }
      return '群提示';
    }
    case 'grayTipFileRecv': {
      const name = (d.fileName as string) || '';
      return name ? `文件传输完成: ${name}` : '文件传输完成';
    }
    case 'grayTipTempSession': {
      const code = (d.tempSessionGroupCode as string) || '';
      return code ? `该用户通过群 ${code} 向你发起临时会话` : '临时会话';
    }
    default:
      return '';
  }
}

marked.use({
  gfm: true,
  breaks: true,
  pedantic: false,
});

function renderMarkdownHtml(src: string): string {
  if (!src) return '';
  return marked.parse(src) as string;
}

function fmtBytes(bytes: number): string {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const v = bytes / 1024 ** i;
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const SYSTEM_KINDS = new Set([
  'grayTipRevoke',
  'grayTipPoke',
  'grayTipGroup',
  'grayTipXml',
  'grayTipFileRecv',
  'grayTipTempSession',
  'emojiBounce',
  'qqDynamic',
  'call',
]);

function isSystemOnly(elements: RenderElement[]): boolean {
  return elements.length > 0 && elements.every((e) => SYSTEM_KINDS.has(e.type));
}

function bundlePath(el: RenderElement): string | undefined {
  return (el.data as { exportPath?: string }).exportPath;
}

function mediaBoxStyle(width: number, height: number, maxWidth: number, maxHeight: number): string {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    return '';
  const displayWidth = Math.max(
    1,
    Math.round(Math.min(width, maxWidth, (maxHeight * width) / height)),
  );
  return ` style="width:min(${displayWidth}px,100%);aspect-ratio:auto ${width}/${height}"`;
}

function renderFace(el: RenderElement, collectFaces?: Set<string>): string {
  const data = el.data as { faceId?: number; faceText?: string };
  const faceId = data.faceId;
  const label = systemFaceLabel(faceId, data.faceText);

  if (typeof faceId === 'number') {
    const glyph = resolveUnicodeFaceGlyph(faceId);
    if (glyph)
      return `<span class="face-glyph" title="${escapeHtml(label)}">${escapeHtml(glyph)}</span>`;
    if (Number.isInteger(faceId) && faceId >= 0) {
      const idStr = String(faceId);
      collectFaces?.add(idStr);
      const alt = escapeHtml(label);
      return (
        `<img class="face-emoji" loading="lazy" src="media/${SYSFACE_SUBDIR}/${idStr}.png"` +
        ` alt="${alt}" title="${alt}"` +
        ` onerror="this.replaceWith(document.createTextNode(this.alt))">`
      );
    }
  }
  return `<span class="face">${escapeHtml(label)}</span>`;
}

function renderElement(
  el: RenderElement,
  collectFaces?: Set<string>,
  ocrAnchors?: boolean,
): string {
  switch (el.type) {
    case 'text':
      return escapeMultiline(el.data.textContent ?? '');
    case 'at':
      return `<span class="at">${escapeHtml(el.data.textContent ?? '')}</span>`;
    case 'face':
      return renderFace(el, collectFaces);
    case 'mface': {
      const data = el.data as { emojiPackId?: number; marketEmoticonIdHex?: string };
      const pack = data.emojiPackId;
      const hash = data.marketEmoticonIdHex;
      const label = escapeHtml(PLACEHOLDER.mface ?? '[表情]');
      if (pack !== undefined && hash !== undefined) {
        const packNum = typeof pack === 'number' ? pack : Number(pack);
        if (packNum > 0 && /^[0-9a-f]+$/i.test(hash)) {
          collectFaces?.add(`${packNum}:${hash}`);
          return (
            `<img class="face-emoji mface" loading="lazy" src="media/${MFACE_SUBDIR}/${hash}.gif"` +
            ` alt="${label}" title="${label}"` +
            ` onerror="this.replaceWith(document.createTextNode(this.alt))">`
          );
        }
      }
      return `<span class="face">${label}</span>`;
    }
    case 'pic': {
      const p = bundlePath(el);
      const isEmoji = el.data.subType === 1;
      const cls = isEmoji ? 'media emoji' : 'media';
      const cap =
        ocrAnchors && !isEmoji && el.data.fileName
          ? `<small class="cap">${escapeHtml(el.data.fileName)}</small>`
          : '';
      const img = p
        ? `<img class="${cls}"${mediaBoxStyle(el.data.imgWidth, el.data.imgHeight, isEmoji ? 90 : 240, isEmoji ? 90 : 280)} loading="lazy" src="${escapeHtml(p)}" alt="${isEmoji ? '表情' : '图片'}">`
        : `<span class="ph">${isEmoji ? '[表情]' : '[图片]'}</span>`;
      return cap ? `<span class="pic-wrap">${img}${cap}</span>` : img;
    }
    case 'video': {
      const p = bundlePath(el);
      if (p)
        return `<video class="media"${mediaBoxStyle(el.data.videoWidth, el.data.videoHeight, 240, 280)} controls preload="none" src="${escapeHtml(p)}"></video>`;
      return '<span class="ph">[视频]</span>';
    }
    case 'ptt': {
      const p = bundlePath(el);
      const name = el.data.fileName
        ? `<small class="cap">${escapeHtml(el.data.fileName)}</small>`
        : '';
      if (p)
        return `<span class="voice"><audio controls preload="none" src="${escapeHtml(p)}"></audio>${name}</span>`;
      return `<span class="ph">[语音]${name}</span>`;
    }
    case 'file':
    case 'onlineFile': {
      const p = bundlePath(el);
      const name = escapeHtml(el.data.fileName || '文件');
      const size = el.data.fileSize ? `<small>${fmtBytes(el.data.fileSize)}</small>` : '';
      if (!p) return `<span class="file ph">📎 ${name} ${size}</span>`;
      const link = `<a class="file" href="${escapeHtml(p)}" download>📎 ${name} ${size}</a>`;
      if (el.type !== 'file' || !isChatImageFileCandidate(el)) return link;
      const img = `<img class="media"${mediaBoxStyle(el.data.imgWidth ?? 0, el.data.imgHeight ?? 0, 240, 280)} loading="lazy" src="${escapeHtml(p)}" alt="${name}" onerror="this.remove()">`;
      return `<span class="pic-wrap">${img}${link}</span>`;
    }
    case 'reply': {
      const summary = truncate(elementsToText(el.data.origElements ?? []).trim(), 120);
      return summary ? `<div class="quote">${escapeMultiline(summary)}</div>` : '';
    }
    case 'markdown': {
      const mdSrc = el.data.markdownContent || el.data.markdownTextSummary || '';
      if (mdSrc) {
        return `<div class="md-wrap">${renderMarkdownHtml(mdSrc)}</div>`;
      }
      return '<span class="ph">[Markdown]</span>';
    }
    case 'multiMsg':
      return renderForward(el.data.forwardMessages, collectFaces, ocrAnchors);
    case 'grayTipRevoke':
    case 'grayTipPoke':
    case 'grayTipGroup':
    case 'grayTipXml':
    case 'grayTipFileRecv':
    case 'grayTipTempSession': {
      const text = renderGrayTipContent(el);
      return text
        ? `<span class="graytip-text">${escapeHtml(text)}</span>`
        : '<span class="ph">[提示]</span>';
    }
    case 'emojiBounce': {
      const summary = el.data.emojiBounceTextSummary || el.data.emojiBouncePcText || '';
      return `<span class="graytip-text">${escapeHtml(summary || '[表情]')}</span>`;
    }
    case 'qqDynamic': {
      const main = el.data.dynamicDesc?.mainDesc || el.data.dynamicDesc2?.mainDesc || '';
      return `<span class="graytip-text">${main ? escapeHtml(main) : '[动态]'}</span>`;
    }
    case 'call': {
      const summary = Array.isArray(el.data.callSummary)
        ? el.data.callSummary.filter((s) => typeof s === 'string' && s).join(' ')
        : '';
      return summary
        ? `<span class="graytip-text">${escapeHtml(summary)}</span>`
        : '<span class="ph">[通话]</span>';
    }
    case 'unknown':
      return '';
    default:
      return PLACEHOLDER[el.type] ? `<span class="ph">${PLACEHOLDER[el.type]}</span>` : '';
  }
}

function renderBody(
  elements: RenderElement[],
  collectFaces?: Set<string>,
  ocrAnchors?: boolean,
): string {
  const normalized = normalizeBotMarkdownElements(elements);
  const quotes = normalized
    .filter((e) => e.type === 'reply')
    .map((e) => renderElement(e, collectFaces, ocrAnchors))
    .join('');
  const rest = normalized
    .filter((e) => e.type !== 'reply')
    .map((e) => renderElement(e, collectFaces, ocrAnchors))
    .join('');
  return quotes + rest;
}

function renderForward(
  messages: ForwardMessage[] | undefined,
  collectFaces?: Set<string>,
  ocrAnchors?: boolean,
): string {
  if (!messages || messages.length === 0) return '<span class="ph">[合并转发]</span>';
  const rows = messages
    .map((msg) => {
      const name = escapeHtml(msg.senderName || '匿名');
      const time = msg.sendTime
        ? `<span class="fwd-time">${escapeHtml(formatTime(msg.sendTime))}</span>`
        : '';
      const body = renderBody(msg.elements, collectFaces, ocrAnchors);
      return `<div class="fwd-msg"><div class="fwd-meta"><span class="fwd-name">${name}</span>${time}</div><div class="fwd-body">${body}</div></div>`;
    })
    .join('');
  return `<div class="fwd"><div class="fwd-head">合并转发的聊天记录</div>${rows}</div>`;
}

function renderMessage(
  m: ExportedMessage,
  sender: ResolvedSender,
  selfId: string | undefined,
  collectFaces?: Set<string>,
  dec?: MsgDecoration,
  widgets?: Map<number, DressWidgetManifest>,
  ocrAnchors?: boolean,
): string {
  if (isSystemOnly(m.elements)) {
    const parts = m.elements
      .map((el) => {
        if (SYSTEM_KINDS.has(el.type)) {
          return renderGrayTipContent(el) || escapeHtml(elementsToText([el]).replace(/[[\]]/g, ''));
        }
        return escapeHtml(elementsToText([el]).replace(/[[\]]/g, ''));
      })
      .filter(Boolean);
    const text = parts.join('\n') || escapeHtml(elementsToText(m.elements).replace(/[[\]]/g, ''));
    return `<div class="sys">${escapeMultiline(text)}</div>\n`;
  }
  const platformId =
    isSyntheticForwardSenderKey(sender.platformId) ||
    isPlaceholderForwardSender(sender.platformId, sender.platformId)
      ? ''
      : sender.platformId;
  const isSelf = Boolean(selfId) && Boolean(platformId) && platformId === selfId;
  const name = escapeHtml(sender.groupNickname || sender.accountName);
  const numeric = /^\d+$/.test(platformId) && !isPlaceholderForwardSender(undefined, platformId);
  const avaSrc = sender.avatar ?? (numeric ? avatarUrlForUin(platformId) : null);
  const ava = avaSrc
    ? `<img class="ava" loading="lazy" src="${escapeHtml(avaSrc)}" alt="">`
    : `<span class="ava ava-none">${escapeHtml((sender.accountName || '?').slice(0, 1))}</span>`;
  const role =
    sender.role === 'owner'
      ? '<span class="role owner">群主</span>'
      : sender.role === 'admin'
        ? '<span class="role">管理员</span>'
        : '';
  const body = renderBody(m.elements, collectFaces, ocrAnchors);
  const attrs = dec
    ? ` data-bubble="${dec.bubbleId}" data-font="${dec.fontId}" data-widget="${dec.widgetId}"`
    : '';
  const widgetImg =
    dec && dec.widgetId > 0 && widgets?.get(dec.widgetId)
      ? `<img class="widget" src="${escapeHtml(widgets.get(dec.widgetId)!.file)}" alt="">`
      : '';
  return (
    `<div class="msg${isSelf ? ' me' : ''}"${attrs}>${widgetImg}${ava}` +
    `<div class="col"><div class="meta"><span class="name">${name}</span>${role}` +
    `<span class="time">${escapeHtml(formatTime(m.sendTime))}</span></div>` +
    `<div class="bubble">${body}</div></div></div>\n`
  );
}

const BUBBLE_SCALE = 0.5;
const PAD_RATIO = 0.6;

function dressPx(v: number): string {
  return `${Math.round(v * 100) / 100}px`;
}

function buildDressCss(manifest: DressExportManifest): string {
  const rules: string[] = [];

  for (const font of manifest.fonts) {
    rules.push(
      `@font-face{font-family:"${font.family}";src:url("${font.file}") format("truetype");font-display:swap}`,
      `.msg[data-font="${font.itemId}"] .bubble{` +
        `font-family:"${font.family}",-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}`,
    );
  }

  for (const b of manifest.bubbles) {
    rules.push(...bubbleRules(b));
  }

  if (manifest.widgets.length > 0) {
    rules.push(
      `.msg{position:relative}`,
      `.msg .widget{position:absolute;z-index:2;width:45px;height:53.1px;left:-4.5px;top:-12.6px;` +
        `pointer-events:none;object-fit:contain;filter:drop-shadow(0 1px 2px rgba(0,0,0,.25))}`,
      `.msg.me .widget{left:auto;right:-4.5px}`,
    );
  }

  return rules.join('\n');
}

function bubbleRules(skin: DressBubbleManifest): string[] {
  const { left, top, right, bottom } = skin.slice;
  const wTop = top * BUBBLE_SCALE;
  const wRight = right * BUBBLE_SCALE;
  const wBottom = bottom * BUBBLE_SCALE;
  const wLeft = left * BUBBLE_SCALE;
  const slice = `${top} ${right} ${bottom} ${left} fill`;
  const width = `${dressPx(wTop)} ${dressPx(wRight)} ${dressPx(wBottom)} ${dressPx(wLeft)}`;
  const avgSlice = (top + bottom) / 2;
  const topDiff = avgSlice - top;
  const bottomDiff = avgSlice - bottom;
  const topPad = wTop * PAD_RATIO + topDiff * BUBBLE_SCALE * 0.5;
  const bottomPad = wBottom * PAD_RATIO + bottomDiff * BUBBLE_SCALE * 0.5;

  const sel = `.msg[data-bubble="${skin.itemId}"] .bubble`;
  const theirsSel = `.msg:not(.me)[data-bubble="${skin.itemId}"] .bubble`;
  return [
    `${sel}{`,
    `  position:relative;isolation:isolate;background:transparent;color:${skin.textColor};`,
    `  border-style:solid;border-width:0;`,
    `  border-image-source:url("${skin.staticPng}");`,
    `  border-image-slice:${slice};`,
    `  border-image-width:${width};`,
    `  border-image-repeat:stretch;border-radius:0;`,
    `  padding:${dressPx(topPad)} ${dressPx(Math.max(wLeft, wRight) * PAD_RATIO)} ${dressPx(bottomPad)};`,
    `  min-width:${dressPx((left + right) * BUBBLE_SCALE)};`,
    `  min-height:${dressPx((top + bottom) * BUBBLE_SCALE)};`,
    `}`,
    `${theirsSel}{border-image-source:none}`,
    `${theirsSel}::before{`,
    `  content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;`,
    `  border-style:solid;border-width:0;`,
    `  border-image-source:url("${skin.staticPng}");`,
    `  border-image-slice:${slice};`,
    `  border-image-width:${width};`,
    `  border-image-repeat:stretch;border-radius:0;`,
    `  transform:scaleX(-1);`,
    `}`,
  ];
}

function dayKey(unixSec: number): string {
  return formatTime(unixSec).slice(0, 10);
}

const STYLE = `
:root{--accent:#0099ff;--bg:#e9eaee;--panel:#fff;--bubble:#fff;--me:#d2ebff;--text:#1f2329;--sub:#8a9099;--line:#e6e8eb}
@media(prefers-color-scheme:dark){:root{--bg:#141518;--panel:#1f2023;--bubble:#2a2c30;--me:#10456b;--text:#e8eaed;--sub:#8a9099;--line:#34373c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
.frame{max-width:900px;margin:0 auto;min-height:100vh;background:var(--panel);border-left:1px solid var(--line);border-right:1px solid var(--line);box-shadow:0 0 24px rgba(0,0,0,.06)}
.head{position:sticky;top:0;z-index:5;background:var(--panel);border-bottom:1px solid var(--line);padding:11px 18px}
.head-top strong{font-size:16px}.head-top small{color:var(--sub);margin-left:10px}
.search{position:relative;margin-top:9px;display:flex;align-items:center;gap:9px}
.search input{flex:1;min-width:0;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:7px 11px;color:var(--text);font:inherit;font-size:13px;outline:none}
.search input::placeholder{color:color-mix(in srgb,var(--sub) 65%,var(--text));opacity:1}
.search input:focus{border-color:var(--accent)}
#qinfo{color:var(--sub);font-size:12px;white-space:nowrap}
.results{position:absolute;left:0;right:0;top:calc(100% + 6px);max-height:54vh;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:10px;box-shadow:0 10px 26px rgba(0,0,0,.2);z-index:6}
.ritem{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid var(--line);background:none;color:var(--text);padding:8px 13px;cursor:pointer;font:inherit}
.ritem:last-child{border-bottom:0}.ritem:hover{background:rgba(0,153,255,.08)}
.rmeta{display:block;color:var(--sub);font-size:11px;margin-bottom:2px}
.rsnip{display:block;font-size:13px;line-height:1.4;word-break:break-word}
.rsnip mark{background:rgba(245,166,35,.5);color:inherit;border-radius:2px;padding:0 1px}
.rmore{padding:7px 13px;color:var(--sub);font-size:12px;text-align:center}
.log{padding:16px 18px 64px}
/* 行距用 padding 而不是 margin：虚拟滚动按边框盒测高，外边距不计入行高，
   换成 padding 后每行实际高度包含行距，定位才准确。 */
.day{text-align:center;padding:6px 0 18px}.day span{background:rgba(140,140,140,.18);color:var(--sub);font-size:12px;padding:2px 10px;border-radius:10px}
.sys{text-align:center;color:var(--sub);font-size:12px;padding:0 0 18px}
#log-viewport{overflow-anchor:none}
.msg{display:flex;gap:10px;padding:0 0 18px;border-radius:8px;transition:background .2s}
.msg.me{flex-direction:row-reverse}
.flash{animation:flash 1.7s ease}
@keyframes flash{0%,18%{background:rgba(245,166,35,.32)}100%{background:transparent}}
.ava{width:36px;height:36px;border-radius:50%;flex:0 0 36px;object-fit:cover;background:var(--line)}
.ava-none{display:flex;align-items:center;justify-content:center;color:#fff;background:var(--accent);font-size:15px}
.col{min-width:0;max-width:76%;display:flex;flex-direction:column}
.msg.me .col{align-items:flex-end}
.meta{display:flex;gap:6px;align-items:center;font-size:12px;color:var(--sub);margin:0 2px 4px}
.msg.me .meta{flex-direction:row-reverse}
.role{background:var(--accent);color:#fff;border-radius:3px;padding:0 4px;font-size:11px}
.role.owner{background:#f5a623}
.bubble{background:var(--bubble);border-radius:10px;padding:8px 11px;word-break:break-word;white-space:normal;box-shadow:0 1px 1px rgba(0,0,0,.04)}
.msg.me .bubble{background:var(--me)}
.at{color:var(--accent)}
.face-emoji{display:inline-block;width:1.4em;height:1.4em;vertical-align:-0.28em;margin:0 1px;object-fit:contain}
.face-emoji.mface{width:96px;height:96px;vertical-align:top;max-width:38%;margin:2px 0}
@media(max-width:560px){.face-emoji.mface{width:72px;height:72px}}
.face-glyph{font-size:1.25em;line-height:1;vertical-align:-0.15em}
.media{width:auto;height:auto;max-width:min(240px,100%);max-height:280px;object-fit:contain;align-self:flex-start;border-radius:6px;display:block;margin:3px 0}
.media.emoji{max-width:90px;max-height:90px}
.voice{display:inline-flex;flex-direction:column;gap:2px}.voice audio{height:34px}
.pic-wrap{display:inline-flex;flex-direction:column;align-items:flex-start;max-width:100%;gap:2px}
.cap{color:var(--sub)}
.file{display:inline-flex;align-items:center;gap:6px;color:var(--accent);text-decoration:none;background:rgba(0,153,255,.08);border-radius:6px;padding:6px 9px}
.file small{color:var(--sub)}
.quote{border-left:3px solid var(--accent);background:rgba(140,140,140,.1);color:var(--sub);font-size:13px;border-radius:0 6px 6px 0;padding:3px 8px;margin-bottom:5px}
.fwd{border:1px solid var(--line);border-radius:8px;background:rgba(140,140,140,.06);margin:3px 0;overflow:hidden;max-width:340px}
.fwd-head{background:rgba(140,140,140,.12);color:var(--sub);font-size:12px;padding:5px 9px;border-bottom:1px solid var(--line)}
.fwd-msg{padding:6px 9px;border-bottom:1px solid var(--line)}
.fwd-msg:last-child{border-bottom:0}
.fwd-meta{display:flex;gap:6px;align-items:baseline;margin-bottom:2px}
.fwd-name{color:var(--accent);font-size:12px;font-weight:600}
.fwd-time{color:var(--sub);font-size:11px}
.fwd-body{font-size:13px;word-break:break-word}
.fwd .media{max-width:min(180px,100%);max-height:180px}
.ph{color:var(--sub)}
.graytip-text{color:var(--sub);font-size:12px}
.foot{text-align:center;color:var(--sub);font-size:12px;padding:16px}
/* Markdown rendering inside bubbles */
.md-wrap{line-height:1.6}
.md-wrap h1,.md-wrap h2,.md-wrap h3,.md-wrap h4,.md-wrap h5,.md-wrap h6{margin:8px 0 4px;font-weight:600;line-height:1.3}
.md-wrap h1{font-size:1.3em}
.md-wrap h2{font-size:1.15em}
.md-wrap h3{font-size:1.05em}
.md-wrap p{margin:4px 0}
.md-wrap ul,.md-wrap ol{margin:4px 0;padding-left:1.5em}
.md-wrap li{margin:1px 0}
.md-wrap code{background:rgba(140,140,140,.15);padding:1px 4px;border-radius:3px;font-family:"SF Mono",Consolas,"Liberation Mono",Menlo,monospace;font-size:.9em}
.md-wrap pre{background:rgba(140,140,140,.12);border-radius:6px;padding:8px 10px;overflow-x:auto;margin:6px 0}
.md-wrap pre code{background:none;padding:0;font-size:.85em}
.md-wrap blockquote{border-left:3px solid var(--accent);color:var(--sub);padding:2px 8px;margin:6px 0}
.md-wrap a{color:var(--accent);text-decoration:none}
.md-wrap a:hover{text-decoration:underline}
.md-wrap img{width:auto;height:auto;max-width:min(240px,100%);max-height:280px;object-fit:contain;border-radius:6px;display:block;margin:3px 0}
.md-wrap table{border-collapse:collapse;margin:6px 0;font-size:13px}
.md-wrap th,.md-wrap td{border:1px solid var(--line);padding:4px 8px;text-align:left}
.md-wrap th{background:rgba(140,140,140,.1);font-weight:600}
.md-wrap hr{border:none;border-top:1px solid var(--line);margin:8px 0}
`;

const SCRIPT = `
(function(){
  var ds=document.getElementById('log-data');
  var ROWS=ds?(function(){try{return JSON.parse(ds.textContent)||[];}catch(e){return[];}})():[];
  var N=ROWS.length;
  var vp=document.getElementById('log-viewport');
  var tsp=document.getElementById('log-spacer-top');
  var rows=document.getElementById('log-rows');
  var bsp=document.getElementById('log-spacer-bottom');
  if(!vp||!rows)return;
  /* 默认行高估计 + 视口缓冲（viewport 的倍数）。 */
  var EST=84,BUF=3;
  var heights=[],deltas=new Float64Array(N+1),topBit=1;
  while(topBit*2<=N)topBit*=2;
  /* 树状数组只记录实测高度与估算的差，单行重测不重扫剩余记录。 */
  function setHeight(k,height){
    var delta=height-(heights[k]||EST);
    if(delta===0)return;
    heights[k]=height;
    for(var i=k+1;i<=N;i+=i&-i)deltas[i]+=delta;
  }
  function offset(count){
    var pixels=count*EST;
    for(var i=count;i>0;i-=i&-i)pixels+=deltas[i];
    return pixels;
  }
  /* 找到第一个行底超过 y 的行。 */
  function idxAt(y){
    var count=0,delta=0;
    for(var bit=topBit;bit>=1;bit>>=1){
      var next=count+bit;
      if(next<=N&&next*EST+delta+deltas[next]<=y){count=next;delta+=deltas[next];}
    }
    return count;
  }
  var start=0,end=0,nodes={};
  function make(h){var t=document.createElement('div');t.innerHTML=h;var c=t.firstChild;return c||document.createElement('div');}
  var raf=0;
  function render(){
    if(N===0){tsp.style.height='0px';bsp.style.height='0px';return;}
    var vh=window.innerHeight||500;
    var rel=-vp.getBoundingClientRect().top;
    var y0=rel-BUF*vh;if(y0<0)y0=0;
    var y1=rel+(BUF+1)*vh;
    var a=idxAt(y0),b=Math.min(N,idxAt(y1)+1);
    var anchor=idxAt(rel),anchorTop=offset(anchor);
    var preserve=rel>=0&&anchor>=start&&anchor<end;
    var atEnd=window.scrollY>0&&window.scrollY+vh>=document.documentElement.scrollHeight-1;
    /* 移除窗口外的节点。 */
    for(var k=start;k<end;k++){if(k<a||k>=b){var n=nodes[k];if(n&&n.parentNode){n.parentNode.removeChild(n);}delete nodes[k];}}
    /* 补齐窗口内缺失节点，保持文档顺序。 */
    var ref=rows.firstChild;
    for(k=a;k<b;k++){
      if(nodes[k]){ref=nodes[k].nextSibling;}
      else {var el=make(ROWS[k].h);rows.insertBefore(el,ref);nodes[k]=el;}
    }
    for(k=a;k<b;k++)setHeight(k,nodes[k].getBoundingClientRect().height||EST);
    var top=offset(a)+'px',bottom=(offset(N)-offset(b))+'px';
    if(tsp.style.height!==top)tsp.style.height=top;
    if(bsp.style.height!==bottom)bsp.style.height=bottom;
    start=a;end=b;
    var adjustment=preserve?offset(anchor)-anchorTop:0;
    if(atEnd&&window.scrollY+vh<document.documentElement.scrollHeight-1)
      window.scrollTo(0,document.documentElement.scrollHeight);
    else if(adjustment)window.scrollBy(0,adjustment);
  }
  function schedule(){if(raf)return;raf=requestAnimationFrame(function(){raf=0;render();});}
  window.addEventListener('scroll',schedule,{passive:true});
  window.addEventListener('resize',schedule);
  rows.addEventListener('load',schedule,true);
  rows.addEventListener('toggle',schedule,true);
  if(document.fonts)document.fonts.addEventListener('loadingdone',schedule);
  if(N){render();window.scrollTo(0,document.documentElement.scrollHeight);render();}
  /* ---- search（索引懒构建，扫描 JSON payload） ---- */
  var q=document.getElementById('q'),results=document.getElementById('results'),qinfo=document.getElementById('qinfo');
  if(!q)return;
  var index=null,timer=0,flashed=null;
  function clearFlash(){if(flashed){flashed.classList.remove('flash');flashed=null;}}
  function build(){index=[];for(var k=0;k<N;k++){var d=document.createElement('div');d.innerHTML=ROWS[k].h;
      var t=d.textContent||'',n=d.querySelector('.name'),tm=d.querySelector('.time');
      index.push({i:k,t:t,low:t.toLowerCase(),name:n?n.textContent:'',time:tm?tm.textContent:''});}}
  function jump(it){results.hidden=true;clearFlash();
    var y=offset(it.i)+vp.getBoundingClientRect().top+window.scrollY-window.innerHeight/2;if(y<0)y=0;
    window.scrollTo(0,y);
    requestAnimationFrame(function(){render();var el=nodes[it.i];if(el){el.scrollIntoView({block:'center'});el.classList.add('flash');flashed=el;}});}
  function snip(text,low,term){var i2=low.indexOf(term);if(i2<0)i2=0;var s=Math.max(0,i2-18);
    var f=document.createDocumentFragment();
    f.appendChild(document.createTextNode((s>0?'…':'')+text.slice(s,i2)));
    var m=document.createElement('mark');m.textContent=text.slice(i2,i2+term.length);f.appendChild(m);
    var e=i2+term.length;f.appendChild(document.createTextNode(text.slice(e,e+44)+(text.length>e+44?'…':'')));return f;}
  function run(){var term=q.value.trim().toLowerCase();results.innerHTML='';
    if(!term){results.hidden=true;qinfo.textContent='';return;}
    if(!index)build();var hits=[],total=0;
    for(var i3=0;i3<index.length;i3++){if(index[i3].low.indexOf(term)!==-1){total++;if(hits.length<300)hits.push(index[i3]);}}
    qinfo.textContent=total?total+' 条结果':'无结果';
    if(!total){results.hidden=true;return;}
    var frag=document.createDocumentFragment();
    hits.forEach(function(it){var b2=document.createElement('button');b2.type='button';b2.className='ritem';
      var mt=document.createElement('span');mt.className='rmeta';mt.textContent=(it.name?it.name+'  ':'')+it.time;
      var sn=document.createElement('span');sn.className='rsnip';sn.appendChild(snip(it.t,it.low,term));
      b2.appendChild(mt);b2.appendChild(sn);b2.addEventListener('click',function(){jump(it);});frag.appendChild(b2);});
    if(total>hits.length){var mo=document.createElement('div');mo.className='rmore';mo.textContent='仅显示前 '+hits.length+' 条，请输入更精确的关键词';frag.appendChild(mo);}
    results.appendChild(frag);results.hidden=false;}
  q.addEventListener('input',function(){clearTimeout(timer);timer=setTimeout(run,150);});
  q.addEventListener('keydown',function(e){if(e.key==='Enter'){var f=results.querySelector('.ritem');if(f)f.click();}else if(e.key==='Escape'){results.hidden=true;q.blur();}});
  document.addEventListener('click',function(e){if(!results.contains(e.target)&&e.target!==q)results.hidden=true;});
})();
`;

export interface HtmlWriteSessionInit {
  outputPath: string;
  convName: string;
  kind: ConvKind;
  selfId?: string;
  dressOn: boolean;
  dressManifest?: DressExportManifest | null;
  ocrAnchors?: boolean;
  collectFaces: boolean;
}

export interface HtmlRenderItem {
  exported: ExportedMessage;
  sender: ResolvedSender;
  dec?: MsgDecoration;
}

export interface HtmlWriteSession {
  append(items: readonly HtmlRenderItem[]): Promise<void>;
  finish(): Promise<{ fileSize: number; collectedFaces: string[] }>;
  abort(): Promise<void>;
}

/** 启动 HTML 流式渲染写盘会话（用于工作线程或进程内回退）。 */
export async function createHtmlWriteSession(
  init: HtmlWriteSessionInit,
): Promise<HtmlWriteSession> {
  const widgetById = new Map<number, DressWidgetManifest>();
  if (init.dressOn && init.dressManifest) {
    for (const w of init.dressManifest.widgets) widgetById.set(w.itemId, w);
  }
  const dressCss = init.dressOn && init.dressManifest ? buildDressCss(init.dressManifest) : '';
  const collectFaces = init.collectFaces ? new Set<string>() : undefined;

  const writer = createExportWriter(init.outputPath);
  const kindLabel =
    init.kind === 'group'
      ? '群聊'
      : init.kind === 'official'
        ? '公众号'
        : init.kind === 'service'
          ? '服务号'
          : '私聊';
  const title = escapeHtml(init.convName || kindLabel);
  const exportedAt = escapeHtml(formatTime(Math.floor(Date.now() / 1000)));

  let closed = false;
  let count = 0;
  let lastDay = '';
  let rowFirst = true;

  const closeOnce = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await writer.end();
  };

  try {
    await writer.write(
      `<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n` +
        `<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${title} - 聊天记录</title>\n` +
        `<style>${STYLE}</style>\n` +
        (dressCss ? `<style id="dress-css">${dressCss}</style>\n` : '') +
        `</head>\n<body>\n<div class="frame">\n` +
        `<header class="head">\n` +
        `<div class="head-top"><strong>${title}</strong><small>${kindLabel}，导出于 ${exportedAt}</small></div>\n` +
        `<div class="search"><input id="q" type="search" placeholder="搜索消息内容…" autocomplete="off" spellcheck="false"><span id="qinfo"></span><div id="results" class="results" hidden></div></div>\n` +
        `</header>\n<main class="log"><div id="log-viewport"><div id="log-spacer-top"></div><div id="log-rows"></div><div id="log-spacer-bottom"></div></div></main>\n` +
        `<script type="application/json" id="log-data">\n[\n`,
    );
  } catch (error) {
    await closeOnce().catch(() => undefined);
    throw error;
  }

  return {
    async append(items: readonly HtmlRenderItem[]): Promise<void> {
      if (!items.length) return;
      const parts: string[] = [];
      for (const item of items) {
        const day = dayKey(item.exported.sendTime);
        if (day !== lastDay) {
          const dayHtml = `<div class="day"><span>${escapeHtml(day)}</span></div>`;
          parts.push(`${rowFirst ? '' : ',\n'}${JSON.stringify({ h: dayHtml })}`);
          rowFirst = false;
          lastDay = day;
        }
        const msgHtml = renderMessage(
          item.exported,
          item.sender,
          init.selfId,
          collectFaces,
          item.dec,
          widgetById,
          init.ocrAnchors,
        );
        parts.push(`${rowFirst ? '' : ',\n'}${JSON.stringify({ h: msgHtml })}`);
        rowFirst = false;
        count += 1;
      }
      await writer.write(parts.join(''));
    },
    async finish(): Promise<{ fileSize: number; collectedFaces: string[] }> {
      try {
        await writer.write(
          `\n]\n</script>\n<footer class="foot">共 ${count} 条消息，顶部搜索框可检索并点击跳转</footer>\n</div>\n` +
            `<script>${SCRIPT}</script>\n</body>\n</html>\n`,
        );
      } finally {
        await closeOnce();
      }
      return {
        fileSize: (await stat(init.outputPath)).size,
        collectedFaces: collectFaces ? [...collectFaces] : [],
      };
    },
    async abort(): Promise<void> {
      await closeOnce().catch(() => undefined);
    },
  };
}
