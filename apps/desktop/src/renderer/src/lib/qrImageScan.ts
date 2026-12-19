import type { QrDecodeResult } from '../../../shared/qr_decode';
import { client } from '../trpc/client';

const MAX_CACHE_ENTRIES = 128;
const MAX_BLOB_BYTES = 16 * 1024 * 1024;

type CacheEntry = {
  result: QrDecodeResult;
  /** `local` = 仅本地探测结果（未触发网络下载）；`full` = 完整识别结果。 */
  mode: 'local' | 'full';
};

const resultCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<QrDecodeResult>>();

function cacheKey(src: string): string {
  try {
    const parsed = new URL(src, 'http://weq.local');
    if (parsed.protocol === 'weq-media:' || parsed.pathname.startsWith('/_media/')) {
      parsed.searchParams.delete('intent');
      parsed.searchParams.delete('localOnly');
      parsed.searchParams.delete('autoOriginal');
      parsed.searchParams.sort();
      return parsed.protocol === 'weq-media:' ? parsed.href : `${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // 非 URL 字符串按原样作为缓存键。
  }
  return src;
}

function getCache(key: string, localOnly: boolean): QrDecodeResult | null {
  const entry = resultCache.get(key);
  if (!entry) return null;
  if (entry.result.skipped) return null;
  // 命中结果可同时复用给自动探测与手动点击；
  // 未命中结果若只是 localOnly 探测，仍允许后续手动完整扫描（以防缓存刚落盘或需走网络）。
  if (!localOnly && entry.mode === 'local' && entry.result.codes.length === 0) return null;
  // LRU 刷新位置。
  resultCache.delete(key);
  resultCache.set(key, entry);
  return entry.result;
}

function setCache(key: string, result: QrDecodeResult, mode: 'local' | 'full'): void {
  if (result.skipped) return;
  if (resultCache.has(key)) resultCache.delete(key);
  resultCache.set(key, { result, mode });
  while (resultCache.size > MAX_CACHE_ENTRIES) {
    const oldest = resultCache.keys().next().value;
    if (oldest === undefined) break;
    resultCache.delete(oldest);
  }
}

export function clearQrScanCache(): void {
  resultCache.clear();
  inflight.clear();
}

export function getCachedQrResult(src: string, localOnly = false): QrDecodeResult | null {
  return getCache(cacheKey(src), localOnly);
}

async function blobUrlToDataUrl(src: string): Promise<string> {
  const response = await fetch(src);
  if (!response.ok) throw new Error('图片读取失败');
  const blob = await response.blob();
  if (blob.size > MAX_BLOB_BYTES) throw new Error('图片超过大小上限');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('图片读取失败'));
    };
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 识别一张图片里的二维码 / 条码。
 *
 * 统一走服务端 `qrScan.scanImage`（底层为本地 `zxing-wasm/reader`），避免放宽渲染层 CSP
 * （保持 `script-src 'self'`）或向浏览器/移动端分发 `.wasm`。
 *
 * - `localOnly: true` 用于灯箱与右键菜单的静默自动探测：仅读取本地缓存像素，不下载原图/远程图；
 * - 内置 LRU 缓存与并发去重，切换图片或右键复查已扫图零重复开销。
 */
export async function scanImageQrCodes(source: {
  src: string;
  localOnly?: boolean;
  /** @deprecated 服务端统一解码，保留可选参数兼容既有调用方。 */
  previewImage?: HTMLImageElement | null;
  /** @deprecated 服务端统一解码，保留可选参数兼容既有调用方。 */
  ownerDocument?: Document;
}): Promise<QrDecodeResult> {
  const localOnly = source.localOnly === true;
  if (source.src.startsWith('blob:') && localOnly) {
    return { codes: [], imageWidth: 0, imageHeight: 0, skipped: true };
  }

  const key = cacheKey(source.src);
  const cached = getCache(key, localOnly);
  if (cached) return cached;

  const flightKey = `${localOnly ? 'local' : 'full'}:${key}`;
  const existing = inflight.get(flightKey);
  if (existing) return existing;

  const work = (async (): Promise<QrDecodeResult> => {
    const scanMutation = client.qrScan?.scanImage?.mutate;
    if (!scanMutation) throw new Error('二维码识别服务暂不可用');
    const payloadSrc = source.src.startsWith('blob:')
      ? await blobUrlToDataUrl(source.src)
      : source.src;
    const result = await scanMutation(
      localOnly ? { src: payloadSrc, localOnly: true } : { src: payloadSrc },
    );
    if (result && !result.skipped) {
      setCache(key, result, localOnly ? 'local' : 'full');
    }
    return result;
  })();

  inflight.set(flightKey, work);
  try {
    return await work;
  } finally {
    if (inflight.get(flightKey) === work) inflight.delete(flightKey);
  }
}
