/**
 * Device-line (数据线) avatar helper.
 *
 * Conversations of chatType `KCHATTYPEDATALINE` (8) / `KCHATTYPEDATALINEMQQ`
 * (134) are QQ's cross-device sync entries — 「我的手机」/「我的电脑」/「我的平板」. Their
 * uid is a fixed device pseudo-uid (see `@weq/codec` DATALINE_* ), not a real
 * friend uid, so the CDN avatar can't resolve. Instead of an empty
 * initial-letter fallback we render a self-drawn device glyph (picked by the
 * device type) on a QQ-blue gradient disc.
 *
 * The result is a `data:image/svg+xml,…` URI that flows straight through the
 * existing `Avatar` component (`<img src>`); `cachedAvatarUrl` leaves `data:`
 * URIs untouched, so no template change is needed.
 */

import { classifyChatType, datalineDevice, type DatalineDevice } from '@weq/codec';

/** True for device-line conversations (accepts the mapped enum string or the raw number). */
export function isDataline(chatType: string | number): boolean {
  return classifyChatType(chatType) === 'dataline';
}

/** Layered device glyphs (viewBox 0 0 64 64) using shared disc gradients. */
const GLYPHS: Record<DatalineDevice, string> = {
  // 手机：现代圆角全面屏机身 + 顶部灵动胶囊 + 屏幕玻璃斜光 + 底部指示条
  phone:
    '<ellipse cx="32" cy="52.6" rx="9.2" ry="1.9" fill="#00388c" opacity="0.26"/>' +
    '<rect x="20.5" y="12.5" width="23" height="39" rx="5.8" fill="url(#b)"/>' +
    '<rect x="23.2" y="15.4" width="17.6" height="33.2" rx="3.4" fill="url(#s)"/>' +
    '<path d="M23.2 18.8A3.4 3.4 0 0 1 26.6 15.4H36.6L23.2 35.2Z" fill="#fff" opacity="0.18"/>' +
    '<rect x="28.3" y="17.7" width="7.4" height="2.1" rx="1.05" fill="#fff" opacity="0.94"/>' +
    '<rect x="27.8" y="44.7" width="8.4" height="1.8" rx="0.9" fill="#fff" opacity="0.84"/>',
  // 电脑：宽屏极窄边显示器 + 玻璃斜光 + 底座支架
  pc:
    '<ellipse cx="32" cy="50.5" rx="13.2" ry="1.8" fill="#00388c" opacity="0.24"/>' +
    '<path d="M28.8 41.2h6.4l1.4 5.5H27.4z" fill="#cfe6ff"/>' +
    '<rect x="28.6" y="41.4" width="6.8" height="1.5" fill="#004eb8" opacity="0.2"/>' +
    '<rect x="21.8" y="46" width="20.4" height="3.1" rx="1.55" fill="url(#b)"/>' +
    '<rect x="12" y="14.5" width="40" height="27.5" rx="4.4" fill="url(#b)"/>' +
    '<rect x="14.8" y="17.3" width="34.4" height="20.2" rx="2.2" fill="url(#s)"/>' +
    '<path d="M14.8 19.5A2.2 2.2 0 0 1 17 17.3H34.8L14.8 34.2Z" fill="#fff" opacity="0.17"/>' +
    '<circle cx="32" cy="39.8" r="1.1" fill="#63aef7"/>',
  // 平板：清晰横向 4:3 窄边机身 + 顶部前摄点 + 屏幕玻璃斜光 + 底部横条
  pad:
    '<ellipse cx="32" cy="49.2" rx="17" ry="2" fill="#00388c" opacity="0.24"/>' +
    '<rect x="10.8" y="17" width="42.4" height="30" rx="5.4" fill="url(#b)"/>' +
    '<rect x="14" y="19.6" width="36" height="24.8" rx="2.8" fill="url(#s)"/>' +
    '<path d="M14 22.4A2.8 2.8 0 0 1 16.8 19.6H36.2L14 40.2Z" fill="#fff" opacity="0.17"/>' +
    '<circle cx="32" cy="18.3" r="0.85" fill="#77b7f7"/>' +
    '<rect x="26" y="41.4" width="12" height="1.7" rx="0.85" fill="#fff" opacity="0.88"/>',
};

// 未知设备（uid 不在映射表里）时的通用「设备同步」图标（上下对称双循环箭头）。
const SYNC_ARROW_HALF =
  '<path d="M19.2 28.8A13.2 13.2 0 0 1 42.6 24.0" fill="none" stroke="url(#b)" stroke-width="3.7" stroke-linecap="round"/>' +
  '<path d="M44.5 18.8l-.1 7.6-7.5-.7z" fill="url(#b)" stroke="url(#b)" stroke-width="1.3" stroke-linejoin="round"/>';

const SYNC_GLYPH =
  '<circle cx="32" cy="32" r="18" fill="#fff" opacity="0.1"/>' +
  `<g>${SYNC_ARROW_HALF}</g>` +
  `<g transform="rotate(180 32 32)">${SYNC_ARROW_HALF}</g>` +
  '<circle cx="32" cy="32" r="2.3" fill="#fff" opacity="0.9"/>';

/**
 * A QQ-blue disc + crisp layered device glyph, as a `data:image/svg+xml` URI.
 * Pass the conversation uid so the glyph matches the actual device; unknown
 * uids get a generic sync icon.
 */
export function deviceAvatarDataUri(uid: string): string {
  const device = datalineDevice(uid);
  const glyph = device ? GLYPHS[device] : SYNC_GLYPH;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<defs>` +
    `<linearGradient id="g" x1="0.15" y1="0" x2="0.85" y2="1">` +
    `<stop offset="0%" stop-color="#48c6ff"/><stop offset="52%" stop-color="#148eff"/><stop offset="100%" stop-color="#0062e3"/>` +
    `</linearGradient>` +
    `<radialGradient id="h" cx="0.28" cy="0.2" r="0.65">` +
    `<stop offset="0%" stop-color="#fff" stop-opacity="0.28"/><stop offset="100%" stop-color="#fff" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<linearGradient id="b" x1="0.5" y1="0" x2="0.5" y2="1">` +
    `<stop offset="0%" stop-color="#fff"/><stop offset="100%" stop-color="#e8f3ff"/>` +
    `</linearGradient>` +
    `<linearGradient id="s" x1="0.15" y1="0" x2="0.85" y2="1">` +
    `<stop offset="0%" stop-color="#2698ff"/><stop offset="100%" stop-color="#0654c4"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<rect width="64" height="64" fill="url(#g)"/>` +
    `<rect width="64" height="64" fill="url(#h)"/>` +
    glyph +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
