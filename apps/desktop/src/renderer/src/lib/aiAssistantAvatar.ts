/**
 * 小Q（QQ AI 助手）的头像。
 *
 * QQ 内置的是一个自家符号，没有可取的 CDN 图片；这里自绘一个与 QQ 品牌色
 * 协调的圆盘 + 对话气泡星芒，输出 `data:image/svg+xml`，直接交给 Avatar 组件
 * 当 `<img src>` 用（`cachedAvatarUrl` 对 data: URI 原样透传）。
 *
 * 同 deviceAvatar 的思路：不依赖外部资源，也不跟主题冲突。
 */

const AI_GLYPH =
  // 气泡底部柔和投影
  '<ellipse cx="32.5" cy="50.8" rx="15.5" ry="2.6" fill="#1e156e" opacity="0.24"/>' +
  // 珠光雕塑感对话气泡主体
  '<path d="M32 15.2C43.2 15.2 51.4 22.5 51.4 31.9C51.4 41.3 43.2 48.5 32.2 48.5C29.3 48.5 26.6 48.0 24.1 47.1C21.2 48.8 17.6 50.1 16.0 49.6C14.8 49.2 15.2 47.5 16.6 44.9C17.1 43.9 17.6 42.9 17.9 42.0C14.5 39.2 12.6 35.7 12.6 31.9C12.6 22.5 20.8 15.2 32 15.2Z" fill="url(#b)"/>' +
  // 气泡内主 AI 四芒星（青蓝靛渐变）
  '<path d="M29.4 22.2C30.4 28.0 33.1 30.8 39.0 31.8C33.1 32.8 30.4 35.5 29.4 41.4C28.4 35.5 25.7 32.8 19.8 31.8C25.7 30.8 28.4 28.0 29.4 22.2Z" fill="url(#s)"/>' +
  // 右上伴星四芒星
  '<path d="M41.3 20.6C41.8 23.2 43.1 24.5 45.7 25.0C43.1 25.5 41.8 26.8 41.3 29.4C40.8 26.8 39.5 25.5 36.9 25.0C39.5 24.5 40.8 23.2 41.3 20.6Z" fill="url(#s)" opacity="0.88"/>' +
  // 气泡内微光点缀
  '<circle cx="41.4" cy="36.8" r="1.65" fill="#6b52ff" opacity="0.65"/>' +
  // 气泡外右上悬浮白星芒，增添灵动 AI 光感
  '<path d="M50.2 12.2C50.6 14.3 51.7 15.4 53.8 15.8C51.7 16.2 50.6 17.3 50.2 19.4C49.8 17.3 48.7 16.2 46.6 15.8C48.7 15.4 49.8 14.3 50.2 12.2Z" fill="#fff" opacity="0.92"/>';

export function aiAssistantAvatarDataUri(): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<defs>` +
    `<linearGradient id="g" x1="0.1" y1="0" x2="0.9" y2="1">` +
    `<stop offset="0%" stop-color="#40e4ff"/><stop offset="48%" stop-color="#1d8cff"/><stop offset="100%" stop-color="#6e47f5"/>` +
    `</linearGradient>` +
    `<radialGradient id="h1" cx="0.24" cy="0.2" r="0.62">` +
    `<stop offset="0%" stop-color="#b8f8ff" stop-opacity="0.45"/><stop offset="100%" stop-color="#b8f8ff" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<radialGradient id="h2" cx="0.82" cy="0.84" r="0.52">` +
    `<stop offset="0%" stop-color="#c48aff" stop-opacity="0.38"/><stop offset="100%" stop-color="#c48aff" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<linearGradient id="b" x1="0.4" y1="0" x2="0.6" y2="1">` +
    `<stop offset="0%" stop-color="#fff"/><stop offset="100%" stop-color="#e5f1ff"/>` +
    `</linearGradient>` +
    `<linearGradient id="s" x1="0.15" y1="0.1" x2="0.85" y2="0.95">` +
    `<stop offset="0%" stop-color="#06b6ff"/><stop offset="48%" stop-color="#2774ff"/><stop offset="100%" stop-color="#7144f7"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<rect width="64" height="64" fill="url(#g)"/>` +
    `<rect width="64" height="64" fill="url(#h1)"/>` +
    `<rect width="64" height="64" fill="url(#h2)"/>` +
    AI_GLYPH +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
