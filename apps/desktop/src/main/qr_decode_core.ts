/**
 * Node / 计算线程二维码与条码解码核心 —— 基于 `zxing-wasm/reader`（本地 `.wasm`，零联网）。
 *
 * 设计要点：
 * - 延迟通过 `createRequire` 加载 `zxing-wasm/reader` 与 `.wasm`，保证主计算线程在仅跑
 *   ZIP/导出任务时不支付 WASM 初始化开销；
 * - 打包后 worker 位于 `resources/out/main/computeWorker.mjs`（asar 外），自动回退到
 *   `resources/app.asar/package.json` 解析 `zxing-wasm`；
 * - 多阶段兜底：静区补白 → 透明黑底反色 → 对比度拉伸与暗部膨胀（圆点/艺术码）→ 高质量局部切块补扫；
 * - 每个阶段检查 `AbortSignal`，取消时立即中止后续扫描。
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReadInputBarcodeFormat, ReadResult, ReaderOptions } from 'zxing-wasm/reader';
import {
  buildFallbackRegions,
  clamp,
  classifyQrContent,
  cropRgba,
  dilateDarkModules,
  flattenAlphaOnBlack,
  flattenAlphaOnWhite,
  hasTransparency,
  isDuplicateQrCode,
  maskRegion,
  MAX_QR_PER_IMAGE,
  padRgbaWhite,
  QUIET_ZONE_PAD,
  stretchContrastRgba,
  TILE_MAX_SIDE,
  type DecodedQrCode,
  type QrBounds,
  type QrDecodeResult,
} from '../shared/qr_decode';

type ZXingReaderModule = typeof import('zxing-wasm/reader');

/** 排除易在普通照片纹理上误报的极短/冷门一维格式（EAN-2/EAN-5/DXFilmEdge/OtherBarcode）。 */
const SUPPORTED_FORMATS: ReadInputBarcodeFormat[] = [
  'QRCode',
  'MicroQRCode',
  'RMQRCode',
  'DataMatrix',
  'Aztec',
  'PDF417',
  'CompactPDF417',
  'MicroPDF417',
  'MaxiCode',
  'EAN13',
  'EAN8',
  'UPCA',
  'UPCE',
  'ISBN',
  'Code128',
  'Code39',
  'Code93',
  'Codabar',
  'ITF',
  'ITF14',
  'DataBar',
  'DataBarExp',
];

const MATRIX_FORMATS: ReadInputBarcodeFormat[] = [
  'QRCode',
  'MicroQRCode',
  'RMQRCode',
  'DataMatrix',
  'Aztec',
  'PDF417',
  'CompactPDF417',
  'MicroPDF417',
  'MaxiCode',
];

const PREPROCESS_MAX_SIDE = 960;
const MAX_CONCURRENT_SCANS = 2;

let initPromise: Promise<ZXingReaderModule> | null = null;
let activeScans = 0;
const waitQueue: Array<() => void> = [];

function resolveZxingRequire(): NodeRequire {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const resources = join(here, '../..');
    const asarPkg = join(resources, 'app.asar', 'package.json');
    if (existsSync(asarPkg)) return createRequire(asarPkg);
  } catch {
    // 非 file: URL 时回退默认 createRequire
  }
  return createRequire(import.meta.url);
}

async function ensureZXingReady(): Promise<ZXingReaderModule> {
  if (!initPromise) {
    initPromise = (async () => {
      const req = resolveZxingRequire();
      const reader = req('zxing-wasm/reader') as ZXingReaderModule;
      const wasmPath = req.resolve('zxing-wasm/reader/zxing_reader.wasm');
      const wasmBytes = await readFile(wasmPath);
      const wasmBinary = wasmBytes.buffer.slice(
        wasmBytes.byteOffset,
        wasmBytes.byteOffset + wasmBytes.byteLength,
      );
      await reader.prepareZXingModule({
        overrides: { wasmBinary },
        fireImmediately: true,
      });
      return reader;
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

async function withScanSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (activeScans >= MAX_CONCURRENT_SCANS) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = waitQueue.indexOf(release);
        if (index >= 0) waitQueue.splice(index, 1);
        reject(signal?.reason ?? new Error('已取消识别'));
      };
      const release = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('已取消识别'));
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      waitQueue.push(release);
    });
  }
  activeScans += 1;
  try {
    return await fn();
  } finally {
    activeScans -= 1;
    const next = waitQueue.shift();
    if (next) next();
  }
}

function toImageDataLike(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Parameters<ZXingReaderModule['readBarcodes']>[0] {
  return {
    data: rgba,
    width,
    height,
    colorSpace: 'srgb',
  } as Parameters<ZXingReaderModule['readBarcodes']>[0];
}

function boundsFromReadResult(
  result: ReadResult,
  width: number,
  height: number,
  padOffset: number,
  origWidth: number,
  origHeight: number,
): QrBounds {
  const pos = result.position;
  const xs = [pos.topLeft.x, pos.topRight.x, pos.bottomRight.x, pos.bottomLeft.x];
  const ys = [pos.topLeft.y, pos.topRight.y, pos.bottomRight.y, pos.bottomLeft.y];
  const minX = clamp(Math.floor(Math.min(...xs)) - padOffset, 0, Math.max(0, origWidth - 1));
  const minY = clamp(Math.floor(Math.min(...ys)) - padOffset, 0, Math.max(0, origHeight - 1));
  const maxX = clamp(
    Math.ceil(Math.max(...xs)) - padOffset,
    minX + 1,
    Math.min(origWidth, width - padOffset * 2 || origWidth),
  );
  const maxY = clamp(
    Math.ceil(Math.max(...ys)) - padOffset,
    minY + 1,
    Math.min(origHeight, height - padOffset * 2 || origHeight),
  );
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

function pushReadResults(
  target: DecodedQrCode[],
  hits: readonly ReadResult[],
  paddedWidth: number,
  paddedHeight: number,
  padOffset: number,
  origWidth: number,
  origHeight: number,
  mapBounds?: (local: QrBounds) => QrBounds,
): number {
  let added = 0;
  for (const hit of hits) {
    if (target.length >= MAX_QR_PER_IMAGE) break;
    if (!hit.isValid || !hit.text) continue;
    const rawBounds = boundsFromReadResult(
      hit,
      paddedWidth,
      paddedHeight,
      padOffset,
      origWidth,
      origHeight,
    );
    const bounds = mapBounds ? mapBounds(rawBounds) : rawBounds;
    const format = hit.format && hit.format !== 'None' ? hit.format : undefined;
    if (isDuplicateQrCode(target, hit.text, bounds, format)) continue;
    target.push({
      data: hit.text,
      ...(format ? { format } : {}),
      ...classifyQrContent(hit.text),
      bounds,
    });
    added += 1;
  }
  return added;
}

async function scanBuffer(
  reader: ZXingReaderModule,
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: ReaderOptions,
): Promise<ReadResult[]> {
  return reader.readBarcodes(toImageDataLike(rgba, width, height), {
    tryHarder: true,
    tryRotate: true,
    tryInvert: true,
    tryDownscale: true,
    downscaleThreshold: 600,
    downscaleFactor: 2,
    minLineCount: 3,
    maxNumberOfSymbols: MAX_QR_PER_IMAGE,
    returnErrors: false,
    ...options,
  });
}

function coversMostly(codes: readonly DecodedQrCode[], width: number, height: number): boolean {
  const totalArea = Math.max(1, width * height);
  return codes.some((code) => (code.bounds.width * code.bounds.height) / totalArea >= 0.45);
}

/**
 * 在当前线程（主计算线程或测试回退进程内）执行全套多阶段二维码/条码识别。
 */
export async function decodeQrFromRgbaDirect(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: { signal?: AbortSignal } = {},
): Promise<QrDecodeResult> {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return { codes: [], imageWidth: Math.max(0, width), imageHeight: Math.max(0, height) };
  }
  const { signal } = options;
  signal?.throwIfAborted();
  const reader = await ensureZXingReady();
  signal?.throwIfAborted();

  return withScanSlot(async () => {
    const codes: DecodedQrCode[] = [];
    const transparent = hasTransparency(rgba);
    const whiteRgba = transparent ? flattenAlphaOnWhite(rgba) : rgba;

    // 1. 全图直扫（附带白边静区，避免紧贴边缘裁切的二维码失灵）
    const padded = padRgbaWhite(whiteRgba, width, height, QUIET_ZONE_PAD);
    const primaryHits = await scanBuffer(reader, padded.data, padded.width, padded.height, {
      formats: SUPPORTED_FORMATS,
    });
    pushReadResults(codes, primaryHits, padded.width, padded.height, padded.pad, width, height);
    signal?.throwIfAborted();

    // 2. 透明图在白底未命中时，换黑底合成以识别白色/浅色反色码
    if (codes.length === 0 && transparent) {
      const blackRgba = flattenAlphaOnBlack(rgba);
      const blackHits = await scanBuffer(reader, blackRgba, width, height, {
        formats: SUPPORTED_FORMATS,
        tryDenoise: true,
      });
      pushReadResults(codes, blackHits, width, height, 0, width, height);
      signal?.throwIfAborted();
    }

    // 3. 仍未命中：在降采样副本（960px）上做去噪闭运算、对比度拉伸与暗部膨胀（拯救圆点/圆角/低对比度码）
    if (codes.length === 0) {
      const scaled = cropRgba(whiteRgba, width, { x: 0, y: 0, width, height }, PREPROCESS_MAX_SIDE);
      const mapBack = (local: QrBounds): QrBounds => ({
        x: clamp(Math.floor(local.x * scaled.scaleX), 0, Math.max(0, width - 1)),
        y: clamp(Math.floor(local.y * scaled.scaleY), 0, Math.max(0, height - 1)),
        width: Math.max(1, Math.round(local.width * scaled.scaleX)),
        height: Math.max(1, Math.round(local.height * scaled.scaleY)),
      });

      const scaledPad = padRgbaWhite(scaled.data, scaled.width, scaled.height, QUIET_ZONE_PAD);
      const denoiseHits = await scanBuffer(
        reader,
        scaledPad.data,
        scaledPad.width,
        scaledPad.height,
        {
          formats: MATRIX_FORMATS,
          tryDenoise: true,
          binarizer: 'GlobalHistogram',
        },
      );
      pushReadResults(
        codes,
        denoiseHits,
        scaledPad.width,
        scaledPad.height,
        scaledPad.pad,
        scaled.width,
        scaled.height,
        mapBack,
      );
      signal?.throwIfAborted();

      if (codes.length === 0) {
        const stretched = stretchContrastRgba(scaled.data, scaled.width, scaled.height);
        const stretchedPad = padRgbaWhite(stretched, scaled.width, scaled.height, QUIET_ZONE_PAD);
        const stretchedHits = await scanBuffer(
          reader,
          stretchedPad.data,
          stretchedPad.width,
          stretchedPad.height,
          { formats: MATRIX_FORMATS, tryDenoise: true },
        );
        pushReadResults(
          codes,
          stretchedHits,
          stretchedPad.width,
          stretchedPad.height,
          stretchedPad.pad,
          scaled.width,
          scaled.height,
          mapBack,
        );
        signal?.throwIfAborted();

        if (codes.length === 0) {
          const dilated1 = dilateDarkModules(stretched, scaled.width, scaled.height);
          const dilated1Pad = padRgbaWhite(dilated1, scaled.width, scaled.height, QUIET_ZONE_PAD);
          const dilated1Hits = await scanBuffer(
            reader,
            dilated1Pad.data,
            dilated1Pad.width,
            dilated1Pad.height,
            { formats: MATRIX_FORMATS, tryDenoise: true },
          );
          pushReadResults(
            codes,
            dilated1Hits,
            dilated1Pad.width,
            dilated1Pad.height,
            dilated1Pad.pad,
            scaled.width,
            scaled.height,
            mapBack,
          );
          signal?.throwIfAborted();

          // 间距更大的高分辨率圆点码再做一次 3×3 暗部膨胀，桥接点阵缝隙。
          if (codes.length === 0) {
            const dilated2 = dilateDarkModules(dilated1, scaled.width, scaled.height);
            const dilated2Pad = padRgbaWhite(dilated2, scaled.width, scaled.height, QUIET_ZONE_PAD);
            const dilated2Hits = await scanBuffer(
              reader,
              dilated2Pad.data,
              dilated2Pad.width,
              dilated2Pad.height,
              { formats: MATRIX_FORMATS, tryDenoise: true },
            );
            pushReadResults(
              codes,
              dilated2Hits,
              dilated2Pad.width,
              dilated2Pad.height,
              dilated2Pad.pad,
              scaled.width,
              scaled.height,
              mapBack,
            );
            signal?.throwIfAborted();
          }
        }
      }
    }

    // 4. 局部重叠切块补扫
    const longest = Math.max(width, height);
    const aspect = longest / Math.max(1, Math.min(width, height));
    const shouldTile =
      longest >= 240 &&
      codes.length < MAX_QR_PER_IMAGE &&
      (codes.length === 0 ||
        ((longest >= 720 || aspect >= 1.25) && !coversMostly(codes, width, height)));

    if (shouldTile) {
      let tileBase = whiteRgba;
      if (codes.length > 0) {
        const masked = new Uint8ClampedArray(whiteRgba);
        for (const code of codes) maskRegion(masked, width, height, code.bounds);
        tileBase = masked;
      }
      for (const region of buildFallbackRegions(width, height)) {
        if (codes.length >= MAX_QR_PER_IMAGE) break;
        signal?.throwIfAborted();
        const cropped = cropRgba(tileBase, width, region, TILE_MAX_SIDE);
        const tilePad = padRgbaWhite(cropped.data, cropped.width, cropped.height, QUIET_ZONE_PAD);
        const hits = await scanBuffer(reader, tilePad.data, tilePad.width, tilePad.height, {
          formats: MATRIX_FORMATS,
          tryDownscale: false,
        });
        pushReadResults(
          codes,
          hits,
          tilePad.width,
          tilePad.height,
          tilePad.pad,
          cropped.width,
          cropped.height,
          (local) => ({
            x: clamp(Math.floor(region.x + local.x * cropped.scaleX), 0, width - 1),
            y: clamp(Math.floor(region.y + local.y * cropped.scaleY), 0, height - 1),
            width: Math.max(1, Math.round(local.width * cropped.scaleX)),
            height: Math.max(1, Math.round(local.height * cropped.scaleY)),
          }),
        );
      }
    }

    return { codes, imageWidth: width, imageHeight: height };
  }, signal);
}
