interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

type BgState = { kind: 'dark-base' } | { kind: 'opaque'; lum: number };

const namedColors: Record<string, RgbaColor> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  snow: { r: 255, g: 250, b: 250, a: 1 },
  ivory: { r: 255, g: 255, b: 240, a: 1 },
  whitesmoke: { r: 245, g: 245, b: 245, a: 1 },
  ghostwhite: { r: 248, g: 248, b: 255, a: 1 },
  aliceblue: { r: 240, g: 248, b: 255, a: 1 },
  azure: { r: 240, g: 255, b: 255, a: 1 },
  mintcream: { r: 245, g: 255, b: 250, a: 1 },
  honeydew: { r: 240, g: 255, b: 240, a: 1 },
  linen: { r: 250, g: 240, b: 230, a: 1 },
  oldlace: { r: 253, g: 245, b: 230, a: 1 },
  seashell: { r: 255, g: 245, b: 238, a: 1 },
  beige: { r: 245, g: 245, b: 220, a: 1 },
  cornsilk: { r: 255, g: 248, b: 220, a: 1 },
  floralwhite: { r: 255, g: 250, b: 240, a: 1 },
  lavender: { r: 230, g: 230, b: 250, a: 1 },
  lavenderblush: { r: 255, g: 240, b: 245, a: 1 },
  mistyrose: { r: 255, g: 228, b: 225, a: 1 },
  papayawhip: { r: 255, g: 239, b: 213, a: 1 },
  antiquewhite: { r: 250, g: 235, b: 215, a: 1 },
  bisque: { r: 255, g: 228, b: 196, a: 1 },
  blanchedalmond: { r: 255, g: 235, b: 205, a: 1 },
  lemonchiffon: { r: 255, g: 250, b: 205, a: 1 },
  lightyellow: { r: 255, g: 255, b: 224, a: 1 },
  lightcyan: { r: 224, g: 255, b: 255, a: 1 },
  gainsboro: { r: 220, g: 220, b: 220, a: 1 },
  lightgray: { r: 211, g: 211, b: 211, a: 1 },
  lightgrey: { r: 211, g: 211, b: 211, a: 1 },
  silver: { r: 192, g: 192, b: 192, a: 1 },
  darkgray: { r: 169, g: 169, b: 169, a: 1 },
  darkgrey: { r: 169, g: 169, b: 169, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
  dimgray: { r: 105, g: 105, b: 105, a: 1 },
  dimgrey: { r: 105, g: 105, b: 105, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  navy: { r: 0, g: 0, b: 128, a: 1 },
  darkblue: { r: 0, g: 0, b: 139, a: 1 },
  maroon: { r: 128, g: 0, b: 0, a: 1 },
  purple: { r: 128, g: 0, b: 128, a: 1 },
  teal: { r: 0, g: 128, b: 128, a: 1 },
  brown: { r: 165, g: 42, b: 42, a: 1 },
  orange: { r: 255, g: 165, b: 0, a: 1 },
  yellow: { r: 255, g: 255, b: 0, a: 1 },
  pink: { r: 255, g: 192, b: 203, a: 1 },
};

const borderColorProps = [
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
] as const;

const colorTokenPattern = /#[0-9a-f]{3,8}\b|(?:rgba?|hsla?)\([^)]*\)|\b[a-z]+\b/gi;

const safeBgKeywords = new Set([
  'none',
  'repeat',
  'repeat-x',
  'repeat-y',
  'no-repeat',
  'space',
  'round',
  'scroll',
  'fixed',
  'local',
  'top',
  'right',
  'bottom',
  'left',
  'center',
  'border-box',
  'padding-box',
  'content-box',
  'cover',
  'contain',
  'auto',
]);

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function parseAlpha(raw: string | undefined): number | null {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const value = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(value) ? clamp01(value / 100) : null;
  }
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) ? clamp01(value) : null;
}

function parseRgbChannel(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const value = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(value) ? Math.round(clamp01(value / 100) * 255) : null;
  }
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) ? Math.round(Math.min(255, Math.max(0, value))) : null;
}

function parseHue(raw: string): number | null {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|grad|rad|turn)?$/i.exec(raw.trim());
  if (!match) return null;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value)) return null;
  const unit = (match[2] ?? 'deg').toLowerCase();
  const degrees =
    unit === 'turn'
      ? value * 360
      : unit === 'rad'
        ? (value * 180) / Math.PI
        : unit === 'grad'
          ? value * 0.9
          : value;
  return ((degrees % 360) + 360) % 360;
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0,
    g1 = 0,
    b1 = 0;
  if (h < 60) [r1, g1, b1] = [c, x, 0];
  else if (h < 120) [r1, g1, b1] = [x, c, 0];
  else if (h < 180) [r1, g1, b1] = [0, c, x];
  else if (h < 240) [r1, g1, b1] = [0, x, c];
  else if (h < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const r1 = r / 255;
  const g1 = g / 255;
  const b1 = b / 255;
  const max = Math.max(r1, g1, b1);
  const min = Math.min(r1, g1, b1);
  const d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === r1) h = ((g1 - b1) / d) % 6;
  else if (max === g1) h = (b1 - r1) / d + 2;
  else h = (r1 - g1) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

function parseCssColor(raw: string): RgbaColor | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value in namedColors) return namedColors[value]!;
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (/^[0-9a-f]{3,4}$/.test(hex)) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return { r, g, b, a };
    }
    if (/^[0-9a-f]{6}$|^[0-9a-f]{8}$/.test(hex)) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }
  const fn = /^(rgba?|hsla?)\(([^)]+)\)$/.exec(value);
  if (!fn) return null;
  const kind = fn[1]!;
  const [body, slashAlpha] = fn[2]!.split('/');
  const parts = body!.includes(',')
    ? body!.split(',').map((item) => item.trim())
    : body!.trim().split(/\s+/);
  if (parts.length < 3 || parts.length > 4) return null;
  const a = parseAlpha(slashAlpha ?? parts[3]);
  if (a === null) return null;
  if (kind.startsWith('rgb')) {
    const r = parseRgbChannel(parts[0]!);
    const g = parseRgbChannel(parts[1]!);
    const b = parseRgbChannel(parts[2]!);
    if (r === null || g === null || b === null) return null;
    return { r, g, b, a };
  }
  const h = parseHue(parts[0]!);
  const s = parts[1]!.endsWith('%') ? Number.parseFloat(parts[1]!.slice(0, -1)) / 100 : Number.NaN;
  const l = parts[2]!.endsWith('%') ? Number.parseFloat(parts[2]!.slice(0, -1)) / 100 : Number.NaN;
  if (h === null || !Number.isFinite(s) || !Number.isFinite(l)) return null;
  return { ...hslToRgb(h, clamp01(s), clamp01(l)), a };
}

function channelLuminance(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: RgbaColor): number {
  return (
    0.2126 * channelLuminance(color.r) +
    0.7152 * channelLuminance(color.g) +
    0.0722 * channelLuminance(color.b)
  );
}

function colorChroma(color: RgbaColor): number {
  return Math.max(color.r, color.g, color.b) - Math.min(color.r, color.g, color.b);
}

function formatHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.min(255, Math.max(0, v)).toString(16).padStart(2, '0')).join('')}`;
}

function formatRgba(r: number, g: number, b: number, a: number): string {
  return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
}

/** 将浅色背景转换为适配深色主题的表面或柔和底色；保留深色和饱和按钮底色。 */
function adaptBackgroundColor(
  color: RgbaColor,
  parentBg: BgState,
): { value: string | null; childBg: BgState } {
  if (color.a < 0.1) return { value: null, childBg: parentBg };
  const lum = relativeLuminance(color);
  const chroma = colorChroma(color);
  // 已保留的深色或鲜艳底色（如按钮）内部的浅色徽章保持原样，避免破坏对比度。
  if (parentBg.kind === 'opaque') {
    return { value: null, childBg: { kind: 'opaque', lum } };
  }
  const lightNeutralThreshold = chroma <= 32 ? 0.62 : 0.72;
  if (lum < lightNeutralThreshold) {
    return { value: null, childBg: { kind: 'opaque', lum } };
  }
  if (chroma <= 32) {
    if (color.a < 0.85) {
      return {
        value: formatRgba(255, 255, 255, Math.min(0.08, color.a * 0.12)),
        childBg: parentBg,
      };
    }
    if (lum >= 0.94) {
      return { value: 'transparent', childBg: { kind: 'dark-base' } };
    }
    const alpha = Math.min(0.14, Math.max(0.05, 0.05 + (0.95 - lum) * 0.35));
    return { value: formatRgba(255, 255, 255, alpha), childBg: { kind: 'dark-base' } };
  }
  // 浅色提示底（如浅红/浅蓝/浅黄/浅绿）保留色相并压暗为柔和深色底。
  const { h, s } = rgbToHsl(color.r, color.g, color.b);
  const tinted = hslToRgb(h, Math.min(s, 0.45), 0.18);
  const alpha = color.a < 0.95 ? Math.max(0.2, Math.min(0.85, color.a)) : 0.85;
  return {
    value: formatRgba(tinted.r, tinted.g, tinted.b, alpha),
    childBg: { kind: 'dark-base' },
  };
}

function adaptForegroundColor(color: RgbaColor): string | null {
  if (color.a < 0.1) return null;
  if (relativeLuminance(color) >= 0.4) return null;
  const chroma = colorChroma(color);
  const { h, s, l } = rgbToHsl(color.r, color.g, color.b);
  if (chroma <= 28) {
    // 保留正文、次要说明与弱文字之间的明暗层级。
    const targetL = Math.max(0.64, Math.min(0.9, 0.9 - l * 0.42));
    const adjusted = hslToRgb(h, Math.min(s, 0.1), targetL);
    return color.a < 0.99
      ? formatRgba(adjusted.r, adjusted.g, adjusted.b, color.a)
      : formatHex(adjusted.r, adjusted.g, adjusted.b);
  }
  const minL = h >= 200 && h <= 265 ? 0.72 : 0.68;
  const adjusted = hslToRgb(h, Math.min(s, 0.88), Math.max(l, minL));
  return color.a < 0.99
    ? formatRgba(adjusted.r, adjusted.g, adjusted.b, color.a)
    : formatHex(adjusted.r, adjusted.g, adjusted.b);
}

function adaptBorderColor(color: RgbaColor): string | null {
  if (color.a < 0.1) return null;
  if (colorChroma(color) <= 32 && relativeLuminance(color) >= 0.62) {
    return formatRgba(255, 255, 255, 0.16);
  }
  return null;
}

function extractSolidBackgroundColor(raw: string): RgbaColor | null {
  const lower = raw.toLowerCase();
  if (!raw.trim() || lower.includes('gradient(') || lower.includes('url(')) return null;
  const matches = raw.match(colorTokenPattern);
  if (!matches) return null;
  let found: RgbaColor | null = null;
  for (const token of matches) {
    if (safeBgKeywords.has(token.toLowerCase())) continue;
    const parsed = parseCssColor(token);
    if (!parsed) return null;
    if (found) return null;
    found = parsed;
  }
  return found;
}

function adaptBorderDeclaration(
  style: CSSStyleDeclaration,
  prop: (typeof borderColorProps)[number],
): void {
  const raw = style.getPropertyValue(prop);
  if (!raw) return;
  const priority = style.getPropertyPriority(prop);
  let changed = false;
  const next = raw.replace(colorTokenPattern, (token) => {
    const parsed = parseCssColor(token);
    if (!parsed) return token;
    const adapted = adaptBorderColor(parsed);
    if (!adapted) return token;
    changed = true;
    return adapted;
  });
  if (changed) style.setProperty(prop, next, priority);
}

function adaptElement(element: Element, parentBg: BgState): BgState {
  const style = (element as HTMLElement).style;
  const hasStyle = element.hasAttribute('style');
  const legacyBg = element.getAttribute('bgcolor');
  const legacyFontColor = element.tagName === 'FONT' ? element.getAttribute('color') : null;
  let childBg: BgState = parentBg;

  if (style && (hasStyle || legacyBg)) {
    const rawBgColor = hasStyle ? style.getPropertyValue('background-color') : '';
    const bgColorPriority = hasStyle ? style.getPropertyPriority('background-color') : '';
    const rawBgShorthand = !rawBgColor && hasStyle ? style.getPropertyValue('background') : '';
    const bgShorthandPriority = hasStyle ? style.getPropertyPriority('background') : '';
    const parsedBg = rawBgColor
      ? parseCssColor(rawBgColor)
      : rawBgShorthand
        ? extractSolidBackgroundColor(rawBgShorthand)
        : legacyBg
          ? parseCssColor(legacyBg)
          : null;
    if (parsedBg) {
      const adapted = adaptBackgroundColor(parsedBg, parentBg);
      childBg = adapted.childBg;
      if (adapted.value !== null) {
        if (rawBgShorthand) style.setProperty('background', adapted.value, bgShorthandPriority);
        else style.setProperty('background-color', adapted.value, bgColorPriority);
        if (legacyBg) element.removeAttribute('bgcolor');
      }
    }
  }

  const onDarkBg = childBg.kind === 'dark-base' || childBg.lum < 0.35;
  if (style && onDarkBg && (hasStyle || legacyFontColor)) {
    const rawFg = hasStyle ? style.getPropertyValue('color') : '';
    const fgPriority = hasStyle ? style.getPropertyPriority('color') : '';
    const parsedFg = rawFg
      ? parseCssColor(rawFg)
      : legacyFontColor
        ? parseCssColor(legacyFontColor)
        : null;
    if (parsedFg) {
      const adaptedFg = adaptForegroundColor(parsedFg);
      if (adaptedFg !== null) {
        style.setProperty('color', adaptedFg, fgPriority);
        if (legacyFontColor) element.removeAttribute('color');
      }
    }
  }

  if (style && hasStyle) {
    for (const prop of borderColorProps) {
      adaptBorderDeclaration(style, prop);
    }
  }

  return childBg;
}

function walkFragment(node: Element, parentBg: BgState): void {
  const childBg = adaptElement(node, parentBg);
  for (const child of node.children) {
    walkFragment(child, childBg);
  }
}

/** 仅在深色模式下就地调整净化后的邮件正文片段，保留深色/彩色按钮与可读对比度。 */
export function adaptMailFragmentDarkTheme(fragment: DocumentFragment): void {
  const base: BgState = { kind: 'dark-base' };
  for (const child of fragment.children) {
    walkFragment(child, base);
  }
}
