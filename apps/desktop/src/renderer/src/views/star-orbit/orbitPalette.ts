/**
 * 自适应深浅色、主题色（`--weq-accent-effective`）与多皮肤（经典/琉璃/S4U/星穹铁道/云离）
 * 的星盘 Canvas 2D 动态色板生成器。
 *
 * 绝不写死纯黑底色：浅色主题下呈现通透的「浅空天文星图」，深色主题下呈现柔和的
 * 「深空星云观测台」，透明/琉璃类皮肤自动降低画布底色不透明度以透出底层壁纸。
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface OrbitPalette {
  isDark: boolean;
  isGlassSkin: boolean;
  accent: Rgb;
  friendColor: Rgb;
  groupColor: Rgb;
  selfColor: Rgb;
  bgInner: string;
  bgMid: string;
  bgOuter: string;
  nebulaA: string;
  nebulaB: string;
  nebulaC: string;
  ringStroke: string;
  ringMajorStroke: string;
  ringLabel: string;
  axisStroke: string;
  dustRgb: Rgb;
  labelBg: string;
  labelBorder: string;
  labelText: string;
  labelSubText: string;
  tetherColor: string;
  nodeFallbackBg: string;
  nodeFallbackFg: string;
  selfCoreInner: string;
  selfFallbackFg: string;
  trailBlendMode: GlobalCompositeOperation;
  exportBgSolid: string;
}

const DEFAULT_ACCENT: Rgb = { r: 0, g: 153, b: 255 };

let probeCtx: CanvasRenderingContext2D | null = null;

function getProbeContext(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (!probeCtx) {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    probeCtx = canvas.getContext('2d', { willReadFrequently: true });
  }
  return probeCtx;
}

/** 将任意合法 CSS 颜色（hex / rgb / hsl / oklch / color-mix）解析为 RGBA。 */
export function parseCssColor(
  cssColor: string,
  fallback: Rgb = DEFAULT_ACCENT,
): Rgb & { a: number } {
  const trimmed = cssColor.trim();
  if (!trimmed) return { ...fallback, a: 1 };

  const hex = /^#([0-9a-f]{3,8})$/i.exec(trimmed);
  if (hex) {
    const raw = hex[1]!;
    if (raw.length === 3 || raw.length === 4) {
      return {
        r: parseInt(raw[0]! + raw[0]!, 16),
        g: parseInt(raw[1]! + raw[1]!, 16),
        b: parseInt(raw[2]! + raw[2]!, 16),
        a: raw.length === 4 ? parseInt(raw[3]! + raw[3]!, 16) / 255 : 1,
      };
    }
    if (raw.length === 6 || raw.length === 8) {
      return {
        r: parseInt(raw.slice(0, 2), 16),
        g: parseInt(raw.slice(2, 4), 16),
        b: parseInt(raw.slice(4, 6), 16),
        a: raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1,
      };
    }
  }

  const rgbMatch =
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbMatch) {
    let a = 1;
    if (rgbMatch[4]) {
      a = rgbMatch[4].endsWith('%') ? parseFloat(rgbMatch[4]) / 100 : parseFloat(rgbMatch[4]);
    }
    return {
      r: Math.round(Number(rgbMatch[1])),
      g: Math.round(Number(rgbMatch[2])),
      b: Math.round(Number(rgbMatch[3])),
      a: Number.isFinite(a) ? Math.min(1, Math.max(0, a)) : 1,
    };
  }

  const ctx = getProbeContext();
  if (ctx) {
    try {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = trimmed;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      if (data[3]! > 0) {
        return { r: data[0]!, g: data[1]!, b: data[2]!, a: data[3]! / 255 };
      }
    } catch {
      /* fallback */
    }
  }
  return { ...fallback, a: 1 };
}

function rgbToHsl({ r, g, b }: Rgb): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: (h / 6) * 360, s, l };
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const hn = (((h % 360) + 360) % 360) / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return {
    r: Math.round(hue2rgb(hn + 1 / 3) * 255),
    g: Math.round(hue2rgb(hn) * 255),
    b: Math.round(hue2rgb(hn - 1 / 3) * 255),
  };
}

export function rgba(c: Rgb, alpha: number): string {
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${Math.min(1, Math.max(0, alpha)).toFixed(3)})`;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.min(1, Math.max(0, t));
  return {
    r: Math.round(a.r + (b.r - a.r) * k),
    g: Math.round(a.g + (b.g - a.g) * k),
    b: Math.round(a.b + (b.b - a.b) * k),
  };
}

function luminance({ r, g, b }: Rgb): number {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/**
 * 从当前 DOM 主题/皮肤 token 实时调配星盘色板。
 */
export function resolveOrbitPalette(hostElement?: HTMLElement | null): OrbitPalette {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const style =
    typeof window !== 'undefined'
      ? window.getComputedStyle(hostElement ?? root ?? document.body)
      : null;

  const themeAttr = root?.getAttribute('data-theme') ?? '';
  const skinAttr = (root?.getAttribute('data-component-style') ?? '').toLowerCase();
  const isGlassSkin =
    skinAttr === 'liuli' ||
    skinAttr === 's4u' ||
    skinAttr === 'starrail' ||
    skinAttr === 'yunli' ||
    Boolean(style?.getPropertyValue('--weq-liuli-on-glass').trim());

  const accentCss =
    style?.getPropertyValue('--weq-accent-effective').trim() ||
    style?.getPropertyValue('--weq-accent').trim() ||
    '#0099ff';
  const canvasCss =
    style?.getPropertyValue('--weq-chat-bg').trim() ||
    style?.getPropertyValue('--weq-bg-app').trim() ||
    style?.getPropertyValue('--weq-bg-surface').trim() ||
    (themeAttr === 'dark' ? '#141720' : '#f4f7fb');
  const fgCss =
    style?.getPropertyValue('--weq-fg-primary').trim() ||
    (themeAttr === 'dark' ? '#f3f5fa' : '#162030');

  const accentParsed = parseCssColor(accentCss, DEFAULT_ACCENT);
  const canvasParsed = parseCssColor(
    canvasCss,
    themeAttr === 'dark' ? { r: 18, g: 22, b: 34 } : { r: 244, g: 247, b: 251 },
  );
  const fgParsed = parseCssColor(
    fgCss,
    themeAttr === 'dark' ? { r: 240, g: 244, b: 252 } : { r: 22, g: 32, b: 48 },
  );

  const isDark =
    themeAttr === 'dark' ? true : themeAttr === 'light' ? false : luminance(canvasParsed) < 0.45;

  const accentHsl = rgbToHsl(accentParsed);
  const baseHue = accentHsl.s < 0.08 ? 210 : accentHsl.h;

  // 好友偏暖星金/珊瑚辉光，群聊取主题色偏青蓝/星紫，中心恒星取高光主题金白，天然可区分。
  const friendColor = hslToRgb((baseHue + 148) % 360, isDark ? 0.84 : 0.72, isDark ? 0.68 : 0.44);
  const groupColor = hslToRgb((baseHue + 12) % 360, isDark ? 0.86 : 0.76, isDark ? 0.66 : 0.45);
  const selfColor = hslToRgb((baseHue + 36) % 360, isDark ? 0.9 : 0.75, isDark ? 0.74 : 0.48);
  const nebulaHueC = hslToRgb((baseHue + 260) % 360, isDark ? 0.68 : 0.56, isDark ? 0.56 : 0.58);

  if (isDark) {
    const deepBase = mixRgb(canvasParsed, hslToRgb(baseHue, 0.42, 0.11), 0.55);
    const outerBase = mixRgb(canvasParsed, hslToRgb((baseHue + 24) % 360, 0.35, 0.07), 0.65);
    const alphaScale = isGlassSkin ? 0.76 : 0.94;
    return {
      isDark: true,
      isGlassSkin,
      accent: accentParsed,
      friendColor,
      groupColor,
      selfColor,
      bgInner: rgba(mixRgb(deepBase, accentParsed, 0.14), alphaScale * 0.92),
      bgMid: rgba(deepBase, alphaScale * 0.96),
      bgOuter: rgba(outerBase, alphaScale),
      nebulaA: rgba(accentParsed, 0.19),
      nebulaB: rgba(friendColor, 0.13),
      nebulaC: rgba(nebulaHueC, 0.15),
      ringStroke: rgba(fgParsed, 0.11),
      ringMajorStroke: rgba(accentParsed, 0.24),
      ringLabel: rgba(fgParsed, 0.42),
      axisStroke: rgba(fgParsed, 0.06),
      dustRgb: mixRgb({ r: 255, g: 255, b: 255 }, accentParsed, 0.22),
      labelBg: rgba(mixRgb(outerBase, { r: 16, g: 20, b: 32 }, 0.5), 0.78),
      labelBorder: rgba(fgParsed, 0.16),
      labelText: rgba(fgParsed, 0.94),
      labelSubText: rgba(fgParsed, 0.62),
      tetherColor: rgba(accentParsed, 0.65),
      nodeFallbackBg: rgba(mixRgb(deepBase, accentParsed, 0.35), 0.92),
      nodeFallbackFg: '#ffffff',
      selfCoreInner: '#ffffff',
      selfFallbackFg: '#121826',
      trailBlendMode: 'lighter',
      exportBgSolid: `rgb(${outerBase.r}, ${outerBase.g}, ${outerBase.b})`,
    };
  }

  // 浅色主题：澄澈的「天文星图」画布，随主题色泛出柔和星云光晕，文字与轨道清晰利落
  const lightBase = mixRgb(canvasParsed, { r: 248, g: 250, b: 254 }, 0.45);
  const lightTint = mixRgb(lightBase, accentParsed, 0.06);
  const lightEdge = mixRgb(lightBase, hslToRgb((baseHue + 18) % 360, 0.28, 0.92), 0.45);
  const alphaScale = isGlassSkin ? 0.64 : 0.92;
  return {
    isDark: false,
    isGlassSkin,
    accent: accentParsed,
    friendColor,
    groupColor,
    selfColor,
    bgInner: rgba(mixRgb(lightTint, { r: 255, g: 255, b: 255 }, 0.35), alphaScale),
    bgMid: rgba(lightTint, alphaScale),
    bgOuter: rgba(lightEdge, alphaScale),
    nebulaA: rgba(accentParsed, 0.13),
    nebulaB: rgba(friendColor, 0.1),
    nebulaC: rgba(nebulaHueC, 0.09),
    ringStroke: rgba(fgParsed, 0.1),
    ringMajorStroke: rgba(accentParsed, 0.24),
    ringLabel: rgba(fgParsed, 0.46),
    axisStroke: rgba(fgParsed, 0.055),
    dustRgb: mixRgb(accentParsed, fgParsed, 0.4),
    labelBg: rgba({ r: 255, g: 255, b: 255 }, 0.86),
    labelBorder: rgba(fgParsed, 0.13),
    labelText: rgba(fgParsed, 0.92),
    labelSubText: rgba(fgParsed, 0.56),
    tetherColor: rgba(accentParsed, 0.55),
    nodeFallbackBg: rgba(mixRgb(lightBase, accentParsed, 0.2), 0.95),
    nodeFallbackFg: `rgb(${fgParsed.r}, ${fgParsed.g}, ${fgParsed.b})`,
    selfCoreInner: rgba(selfColor, 0.94),
    selfFallbackFg: luminance(selfColor) > 0.56 ? '#121826' : '#ffffff',
    trailBlendMode: 'source-over',
    exportBgSolid: `rgb(${lightBase.r}, ${lightBase.g}, ${lightBase.b})`,
  };
}

/** 为单颗星体基于稳定 seed 在所属色相附近微调出独特星光色调。 */
export function starAccentColor(kind: 'c2c' | 'group', seed: number, palette: OrbitPalette): Rgb {
  const base = kind === 'c2c' ? palette.friendColor : palette.groupColor;
  const hsl = rgbToHsl(base);
  const hueShift = (seed - 0.5) * 42;
  const lightShift = (seed - 0.5) * (palette.isDark ? 0.1 : 0.08);
  return hslToRgb(hsl.h + hueShift, hsl.s, Math.min(0.84, Math.max(0.32, hsl.l + lightShift)));
}
