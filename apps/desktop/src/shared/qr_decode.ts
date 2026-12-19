/**
 * 二维码与条码的共享类型、内容分类与像素预处理工具（零依赖、可安全被渲染进程复用）。
 *
 * 实际识别引擎（`zxing-wasm/reader`）仅在主进程 / 服务端 `main/qr_decode_engine.ts` 中加载，
 * 避免放宽渲染层 CSP（保持 `script-src 'self'`）并避免把 `.wasm` 打进浏览器与移动端产物。
 */

export interface QrBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface QrWifiPayload {
  ssid: string;
  password: string;
  security: string;
  hidden: boolean;
}

export interface QrContactPayload {
  name: string;
  org?: string;
  phone?: string;
  email?: string;
}

export interface QrSmsPayload {
  phone: string;
  body?: string;
}

export interface QrGeoPayload {
  lat: number;
  lng: number;
}

export interface QrAppPayload {
  scheme: string;
  appName: string;
}

export type QrContentKind =
  | 'url'
  | 'wifi'
  | 'vcard'
  | 'sms'
  | 'geo'
  | 'mailto'
  | 'tel'
  | 'app'
  | 'text';

export interface DecodedQrCode {
  data: string;
  /** 码制规范名（如 `QRCode`、`MicroQRCode`、`RMQRCode`、`DataMatrix`、`Aztec`、`PDF417`、`EAN13`、`Code128`）。 */
  format?: string;
  kind: QrContentKind;
  /** 仅当 kind === 'url' 时存在，确保是合法的 http/https 链接。 */
  url?: string;
  /** 仅当 kind === 'wifi' 时存在。 */
  wifi?: QrWifiPayload;
  /** 仅当 kind === 'vcard' 时存在。 */
  contact?: QrContactPayload;
  /** 仅当 kind === 'sms' 时存在。 */
  sms?: QrSmsPayload;
  /** 仅当 kind === 'geo' 时存在。 */
  geo?: QrGeoPayload;
  /** 仅当 kind === 'app' 时存在（仅用于展示提示与复制，不自动唤起未知协议）。 */
  app?: QrAppPayload;
  /** 二维码/条码在解码所用图像坐标系里的包围框。 */
  bounds: QrBounds;
}

export interface QrDecodeResult {
  codes: DecodedQrCode[];
  imageWidth: number;
  imageHeight: number;
  /** 仅本地探测（`localOnly`）未命中本地缓存、未执行实际像素解码时为 `true`。 */
  skipped?: boolean;
}

export const MAX_QR_PER_IMAGE = 8;
/** 局部网格扫描单格最大边长，保持高密度/细线/圆点码定位符清晰。 */
export const TILE_MAX_SIDE = 896;
/** 扫描前补白边静区像素，避免紧贴边缘裁切导致定位失败。 */
export const QUIET_ZONE_PAD = 12;

const FORMAT_LABELS: Record<string, string> = {
  QRCode: 'QR 码',
  QRCodeModel1: 'QR 码 (Model 1)',
  QRCodeModel2: 'QR 码',
  MicroQRCode: 'Micro QR',
  RMQRCode: 'rMQR',
  DataMatrix: 'DataMatrix',
  Aztec: 'Aztec',
  AztecCode: 'Aztec',
  AztecRune: 'Aztec Rune',
  PDF417: 'PDF417',
  CompactPDF417: 'Compact PDF417',
  MicroPDF417: 'MicroPDF417',
  MaxiCode: 'MaxiCode',
  EAN13: 'EAN-13',
  EAN8: 'EAN-8',
  UPCA: 'UPC-A',
  UPCE: 'UPC-E',
  ISBN: 'ISBN',
  Code128: 'Code 128',
  Code39: 'Code 39',
  Code39Std: 'Code 39',
  Code39Ext: 'Code 39',
  Code32: 'Code 32',
  Code93: 'Code 93',
  Codabar: 'Codabar',
  ITF: 'ITF',
  ITF14: 'ITF-14',
  DataBar: 'DataBar',
  DataBarOmni: 'DataBar',
  DataBarStk: 'DataBar',
  DataBarStkOmni: 'DataBar',
  DataBarLtd: 'DataBar Ltd',
  DataBarExp: 'DataBar Exp',
  DataBarExpStk: 'DataBar Exp',
};

export function qrFormatLabel(format?: string): string {
  if (!format) return 'QR 码';
  return FORMAT_LABELS[format] ?? format;
}

const KNOWN_APP_SCHEMES: ReadonlyArray<[RegExp, string]> = [
  [/^(?:weixin|wxp):\/\//i, '微信'],
  [/^(?:mqqapi|mqqopensdkapi|mqqwpa):\/\//i, 'QQ'],
  [/^(?:alipays|alipay):\/\//i, '支付宝'],
  [/^(?:taobao|tbopen):\/\//i, '淘宝'],
  [/^jdmobile:\/\//i, '京东'],
  [/^bilibili:\/\//i, '哔哩哔哩'],
  [/^snssdk\d*:\/\//i, '抖音 / 头条系'],
  [/^xhsdiscover:\/\//i, '小红书'],
  [/^zhihu:\/\//i, '知乎'],
  [/^orpheus:\/\//i, '网易云音乐'],
  [/^otpauth:\/\//i, '动态口令 (OTP)'],
  [/^upi:\/\//i, 'UPI'],
];

function unescapeWifiField(value: string): string {
  return value.replace(/\\([\\;,:"])/g, '$1');
}

export function parseWifiQr(raw: string): QrWifiPayload | null {
  if (!/^WIFI:/i.test(raw)) return null;
  const body = raw.slice(5);
  const fields: Record<string, string> = {};
  let key = '';
  let value = '';
  let inValue = false;
  let escaped = false;
  const flush = () => {
    if (key) fields[key.toUpperCase()] = unescapeWifiField(value);
    key = '';
    value = '';
    inValue = false;
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (escaped) {
      if (inValue) value += `\\${ch}`;
      else key += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inValue && ch === ':') {
      inValue = true;
      continue;
    }
    if (ch === ';') {
      flush();
      continue;
    }
    if (inValue) value += ch;
    else key += ch;
  }
  flush();
  const ssid = fields.S ?? '';
  if (!ssid) return null;
  return {
    ssid,
    password: fields.P ?? '',
    security: fields.T ?? '',
    hidden: /^(true|1)$/i.test(fields.H ?? ''),
  };
}

function unescapeVCardValue(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? ' ' : ch));
}

/** 解析 vCard (`BEGIN:VCARD`) 与 MECARD (`MECARD:...`) 电子名片。 */
export function parseVCardOrMeCard(raw: string): QrContactPayload | null {
  const trimmed = raw.trim();
  if (/^BEGIN:VCARD\b/i.test(trimmed)) {
    let fn = '';
    let n = '';
    let org = '';
    let phone = '';
    let email = '';
    const unfolded = trimmed.replace(/\r?\n[ \t]/g, '');
    for (const line of unfolded.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const head = line.slice(0, colon).toUpperCase();
      const key = head.split(';')[0]!;
      const value = unescapeVCardValue(line.slice(colon + 1)).trim();
      if (!value) continue;
      if (key === 'FN' && !fn) fn = value;
      else if (key === 'N' && !n) {
        const parts = value
          .split(';')
          .map((part) => part.trim())
          .filter(Boolean);
        n = parts.length >= 2 ? `${parts[1]} ${parts[0]}` : (parts[0] ?? '');
      } else if (key === 'ORG' && !org) org = value.replace(/;/g, ' · ').trim();
      else if (key === 'TEL' && !phone) phone = value;
      else if (key === 'EMAIL' && !email) email = value;
    }
    const name = fn || n || org;
    if (!name && !phone && !email) return null;
    return {
      name: name || '未命名联系人',
      ...(org && org !== name ? { org } : {}),
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
    };
  }
  if (/^MECARD:/i.test(trimmed)) {
    const body = trimmed.slice(7);
    const fields: Record<string, string> = {};
    let key = '';
    let value = '';
    let inValue = false;
    let escaped = false;
    const flush = () => {
      const k = key.toUpperCase();
      if (k && !(k in fields)) fields[k] = value.trim();
      key = '';
      value = '';
      inValue = false;
    };
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (escaped) {
        if (inValue) value += ch;
        else key += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (!inValue && ch === ':') {
        inValue = true;
        continue;
      }
      if (ch === ';') {
        flush();
        continue;
      }
      if (inValue) value += ch;
      else key += ch;
    }
    flush();
    const name = (fields.N ?? '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
    const org = fields.ORG || undefined;
    const phone = fields.TEL || undefined;
    const email = fields.EMAIL || undefined;
    if (!name && !phone && !email && !org) return null;
    return {
      name: name || org || '未命名联系人',
      ...(org && org !== name ? { org } : {}),
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
    };
  }
  return null;
}

export function parseSmsQr(raw: string): QrSmsPayload | null {
  const smsto = /^SMSTO:([^:\s]+)(?::([\s\S]*))?$/i.exec(raw);
  if (smsto) {
    const phone = smsto[1]!.trim();
    const body = smsto[2]?.trim();
    return phone ? { phone, ...(body ? { body } : {}) } : null;
  }
  const sms = /^sms:([^?\s]+)(?:\?([\s\S]*))?$/i.exec(raw);
  if (sms) {
    const phone = sms[1]!.trim();
    if (!phone) return null;
    let body: string | undefined;
    if (sms[2]) {
      const params = new URLSearchParams(sms[2]);
      const rawBody = params.get('body');
      if (rawBody) body = rawBody.trim() || undefined;
    }
    return { phone, ...(body ? { body } : {}) };
  }
  return null;
}

export function parseGeoQr(raw: string): QrGeoPayload | null {
  const match = /^geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:[,;?].*)?$/i.exec(raw);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

export function parseAppSchemeQr(raw: string): QrAppPayload | null {
  for (const [pattern, appName] of KNOWN_APP_SCHEMES) {
    if (pattern.test(raw)) {
      const scheme = raw.slice(0, raw.indexOf('://')).toLowerCase();
      return { scheme, appName };
    }
  }
  return null;
}

export function classifyQrContent(
  raw: string,
): Pick<DecodedQrCode, 'kind' | 'url' | 'wifi' | 'contact' | 'sms' | 'geo' | 'app'> {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { kind: 'url', url: parsed.href };
      }
    } catch {
      // 不是合法 URL，回退后续分类。
    }
  }
  const wifi = parseWifiQr(trimmed);
  if (wifi) return { kind: 'wifi', wifi };
  const contact = parseVCardOrMeCard(trimmed);
  if (contact) return { kind: 'vcard', contact };
  const sms = parseSmsQr(trimmed);
  if (sms) return { kind: 'sms', sms };
  const geo = parseGeoQr(trimmed);
  if (geo) return { kind: 'geo', geo };
  if (/^mailto:[^\s]+$/i.test(trimmed)) return { kind: 'mailto' };
  if (/^tel:[+\d().\-\s]+$/i.test(trimmed)) return { kind: 'tel' };
  const app = parseAppSchemeQr(trimmed);
  if (app) return { kind: 'app', app };
  return { kind: 'text' };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function hasTransparency(rgba: Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) return true;
  }
  return false;
}

function flattenAlphaOnColor(rgba: Uint8ClampedArray, bg: number): Uint8ClampedArray {
  if (!hasTransparency(rgba)) return rgba;
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3]!;
    if (a === 255) {
      out[i] = rgba[i]!;
      out[i + 1] = rgba[i + 1]!;
      out[i + 2] = rgba[i + 2]!;
      out[i + 3] = 255;
    } else if (a === 0) {
      out[i] = bg;
      out[i + 1] = bg;
      out[i + 2] = bg;
      out[i + 3] = 255;
    } else {
      const alpha = a / 255;
      const inv = bg * (1 - alpha);
      out[i] = clamp(Math.round(rgba[i]! * alpha + inv), 0, 255);
      out[i + 1] = clamp(Math.round(rgba[i + 1]! * alpha + inv), 0, 255);
      out[i + 2] = clamp(Math.round(rgba[i + 2]! * alpha + inv), 0, 255);
      out[i + 3] = 255;
    }
  }
  return out;
}

/** 透明像素在白底上合成，避免黑底透明二维码在二值化时完全丢失对比度。 */
export function flattenAlphaOnWhite(rgba: Uint8ClampedArray): Uint8ClampedArray {
  return flattenAlphaOnColor(rgba, 255);
}

/** 透明像素在黑底上合成，挽救透明背景上的白色/浅色反色二维码。 */
export function flattenAlphaOnBlack(rgba: Uint8ClampedArray): Uint8ClampedArray {
  return flattenAlphaOnColor(rgba, 0);
}

/** 在图像四周补一圈白色静区（quiet zone），避免紧贴边缘裁切的二维码失灵。 */
export function padRgbaWhite(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  pad = QUIET_ZONE_PAD,
): { data: Uint8ClampedArray; width: number; height: number; pad: number } {
  if (pad <= 0) return { data: rgba, width, height, pad: 0 };
  const outWidth = width + pad * 2;
  const outHeight = height + pad * 2;
  const data = new Uint8ClampedArray(outWidth * outHeight * 4);
  data.fill(255);
  const rowBytes = width * 4;
  for (let y = 0; y < height; y += 1) {
    const srcStart = y * rowBytes;
    const dstStart = ((y + pad) * outWidth + pad) * 4;
    data.set(rgba.subarray(srcStart, srcStart + rowBytes), dstStart);
  }
  return { data, width: outWidth, height: outHeight, pad };
}

/**
 * 裁剪子区域并在超过 `maxSide` 时做面积平均（box-area）降采样，
 * 避免最邻近采样破坏细线/高密度/圆点码的定位符比例。
 */
export function cropRgba(
  rgba: Uint8ClampedArray,
  width: number,
  region: QrBounds,
  maxSide = TILE_MAX_SIDE,
): { data: Uint8ClampedArray; width: number; height: number; scaleX: number; scaleY: number } {
  const longest = Math.max(region.width, region.height);
  const ratio = longest > maxSide ? maxSide / longest : 1;
  const outWidth = Math.max(1, Math.round(region.width * ratio));
  const outHeight = Math.max(1, Math.round(region.height * ratio));
  const data = new Uint8ClampedArray(outWidth * outHeight * 4);
  const scaleX = region.width / outWidth;
  const scaleY = region.height / outHeight;

  if (ratio >= 1) {
    const rowBytes = region.width * 4;
    for (let y = 0; y < region.height; y += 1) {
      const si = ((region.y + y) * width + region.x) * 4;
      data.set(rgba.subarray(si, si + rowBytes), y * rowBytes);
    }
    return { data, width: region.width, height: region.height, scaleX: 1, scaleY: 1 };
  }

  for (let y = 0; y < outHeight; y += 1) {
    const sy0 = region.y + Math.floor(y * scaleY);
    const sy1 = Math.max(sy0 + 1, region.y + Math.min(region.height, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < outWidth; x += 1) {
      const sx0 = region.x + Math.floor(x * scaleX);
      const sx1 = Math.max(sx0 + 1, region.x + Math.min(region.width, Math.ceil((x + 1) * scaleX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        let si = (sy * width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx += 1) {
          r += rgba[si]!;
          g += rgba[si + 1]!;
          b += rgba[si + 2]!;
          a += rgba[si + 3]!;
          count += 1;
          si += 4;
        }
      }
      const di = (y * outWidth + x) * 4;
      data[di] = Math.round(r / count);
      data[di + 1] = Math.round(g / count);
      data[di + 2] = Math.round(b / count);
      data[di + 3] = Math.round(a / count);
    }
  }
  return { data, width: outWidth, height: outHeight, scaleX, scaleY };
}

/**
 * 线性对比度拉伸（按 2% / 98% 分位截断）+ 灰度化，改善彩色/渐变/浅色低对比度二维码。
 */
export function stretchContrastRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8ClampedArray {
  const pixels = width * height;
  const hist = new Uint32Array(256);
  const gray = new Uint8Array(pixels);
  for (let i = 0, p = 0; i < pixels; i += 1, p += 4) {
    const luma = Math.round(rgba[p]! * 0.299 + rgba[p + 1]! * 0.587 + rgba[p + 2]! * 0.114);
    gray[i] = luma;
    hist[luma] = hist[luma]! + 1;
  }
  const lowTarget = Math.floor(pixels * 0.02);
  const highTarget = Math.floor(pixels * 0.98);
  let low = 0;
  let high = 255;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) {
    sum += hist[i]!;
    if (sum >= lowTarget) {
      low = i;
      break;
    }
  }
  sum = 0;
  for (let i = 0; i < 256; i += 1) {
    sum += hist[i]!;
    if (sum >= highTarget) {
      high = i;
      break;
    }
  }
  const span = Math.max(1, high - low);
  const out = new Uint8ClampedArray(pixels * 4);
  for (let i = 0, p = 0; i < pixels; i += 1, p += 4) {
    const v = clamp(Math.round(((gray[i]! - low) * 255) / span), 0, 255);
    out[p] = v;
    out[p + 1] = v;
    out[p + 2] = v;
    out[p + 3] = 255;
  }
  return out;
}

/**
 * 3×3 暗部膨胀（grayscale min filter），把圆点码/圆角艺术码之间的细小缝隙连回方块，
 * 显著提高非标准样式 QR 码的定位与采样成功率。
 */
export function dilateDarkModules(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8ClampedArray {
  const pixels = width * height;
  const gray = new Uint8Array(pixels);
  for (let i = 0, p = 0; i < pixels; i += 1, p += 4) {
    gray[i] = Math.round(rgba[p]! * 0.299 + rgba[p + 1]! * 0.587 + rgba[p + 2]! * 0.114);
  }
  const out = new Uint8ClampedArray(pixels * 4);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let minVal = 255;
      for (let ny = y0; ny <= y1; ny += 1) {
        const row = ny * width;
        for (let nx = x0; nx <= x1; nx += 1) {
          const val = gray[row + nx]!;
          if (val < minVal) minVal = val;
        }
      }
      const p = (y * width + x) * 4;
      out[p] = minVal;
      out[p + 1] = minVal;
      out[p + 2] = minVal;
      out[p + 3] = 255;
    }
  }
  return out;
}

/** 遮蔽已命中的二维码区域，避免重复命中并允许继续发现同一张图里的其他二维码。 */
export function maskRegion(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  bounds: QrBounds,
): void {
  const pad = Math.max(4, Math.round(Math.min(bounds.width, bounds.height) * 0.04));
  const x0 = clamp(bounds.x - pad, 0, width);
  const y0 = clamp(bounds.y - pad, 0, height);
  const x1 = clamp(bounds.x + bounds.width + pad, 0, width);
  const y1 = clamp(bounds.y + bounds.height + pad, 0, height);
  for (let y = y0; y < y1; y += 1) {
    let offset = (y * width + x0) * 4;
    for (let x = x0; x < x1; x += 1) {
      pixels[offset] = 255;
      pixels[offset + 1] = 255;
      pixels[offset + 2] = 255;
      pixels[offset + 3] = 255;
      offset += 4;
    }
  }
}

export function isDuplicateQrCode(
  codes: readonly DecodedQrCode[],
  data: string,
  bounds: QrBounds,
  format?: string,
): boolean {
  return codes.some((existing) => {
    if (existing.data !== data) return false;
    if (existing.format && format && existing.format !== format) return false;
    const cxA = existing.bounds.x + existing.bounds.width / 2;
    const cyA = existing.bounds.y + existing.bounds.height / 2;
    const cxB = bounds.x + bounds.width / 2;
    const cyB = bounds.y + bounds.height / 2;
    const tol = Math.max(16, Math.min(existing.bounds.width, bounds.width) * 0.45);
    return Math.abs(cxA - cxB) <= tol && Math.abs(cyA - cyB) <= tol;
  });
}

export function buildFallbackRegions(width: number, height: number): QrBounds[] {
  const regions: QrBounds[] = [];
  if (width >= height * 1.25) {
    // 横版图（如并排两张码）：左右半区 + 居中半区。
    const half = Math.ceil(width * 0.56);
    regions.push(
      { x: 0, y: 0, width: half, height },
      { x: Math.max(0, width - half), y: 0, width: half, height },
      { x: Math.floor((width - half) / 2), y: 0, width: half, height },
    );
  } else if (height >= width * 1.25) {
    // 竖版海报 / 长图：按上下重叠窗口切段，避免末尾产生高度重叠的冗余窗口，再补底部左右角。
    const slice = Math.min(height, Math.max(width, Math.ceil(height * 0.42)));
    const step = Math.max(1, Math.floor(slice * 0.65));
    let lastTop = -1;
    for (let y = 0; y < height && regions.length < 4; y += step) {
      const top = Math.min(y, Math.max(0, height - slice));
      if (lastTop >= 0 && top - lastTop < Math.floor(slice * 0.25)) break;
      regions.push({ x: 0, y: top, width, height: slice });
      lastTop = top;
      if (top + slice >= height) break;
    }
    const cornerSize = Math.ceil(Math.min(width * 0.55, height * 0.35));
    regions.push(
      {
        x: 0,
        y: Math.max(0, height - cornerSize),
        width: cornerSize,
        height: cornerSize,
      },
      {
        x: Math.max(0, width - cornerSize),
        y: Math.max(0, height - cornerSize),
        width: cornerSize,
        height: cornerSize,
      },
    );
  } else {
    // 近方形图：四象限（带少量重叠），覆盖并列多码或边角码。
    const halfW = Math.ceil(width * 0.58);
    const halfH = Math.ceil(height * 0.58);
    regions.push(
      { x: 0, y: 0, width: halfW, height: halfH },
      { x: Math.max(0, width - halfW), y: 0, width: halfW, height: halfH },
      { x: 0, y: Math.max(0, height - halfH), width: halfW, height: halfH },
      {
        x: Math.max(0, width - halfW),
        y: Math.max(0, height - halfH),
        width: halfW,
        height: halfH,
      },
    );
  }
  return regions;
}
