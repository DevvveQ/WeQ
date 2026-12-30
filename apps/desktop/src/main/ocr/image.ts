/**
 * 图片解码 —— 把字节 / 路径 / dataURL 解成 OCR 管线要的白底裸 RGB。
 *
 * 统一经由独立的 `imageWorker.mjs`（`child_process` + `sharp`）在子进程中完成解码与
 * 白底压平，避免在 Electron 主线程跑 `nativeImage` 同步解码与大数组 BGRA→RGB 循环，
 * 同时天然 Electron-free，桌面端与 `apps/web` 共用同一条链路。
 */

import { imageRgb } from '../image_processor';
import type { RgbImage } from './pipeline';

const OCR_IMAGE_MAX_BYTES = 32 * 1024 * 1024;
const OCR_IMAGE_MAX_PIXELS = 64 * 1024 * 1024;

function validateRgb(decoded: RgbImage): RgbImage | null {
  if (
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.data.byteLength < decoded.width * decoded.height * 3
  ) {
    return null;
  }
  return decoded;
}

/** 解码一份图片字节（jpg / png / webp / bmp / gif 首帧等）；解不开返回 null。 */
export async function decodeImageBytes(bytes: Uint8Array): Promise<RgbImage | null> {
  if (!bytes.byteLength || bytes.byteLength > OCR_IMAGE_MAX_BYTES) return null;
  try {
    return validateRgb(await imageRgb(bytes, OCR_IMAGE_MAX_PIXELS));
  } catch {
    return null;
  }
}

/** 直接在子进程按本机路径解码图片；解不开返回 null。 */
export async function decodeImageFile(filePath: string): Promise<RgbImage | null> {
  if (!filePath) return null;
  try {
    return validateRgb(await imageRgb(filePath, OCR_IMAGE_MAX_PIXELS));
  } catch {
    return null;
  }
}

/** 解码一个 `data:` URL（剪贴板截图之类）；解不开返回 null。 */
export async function decodeImageDataUrl(url: string): Promise<RgbImage | null> {
  if (!url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const header = url.slice(0, comma);
  const body = url.slice(comma + 1);
  if (body.length > Math.ceil(OCR_IMAGE_MAX_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(body, header.includes(';base64') ? 'base64' : 'utf8');
  if (!bytes.length || bytes.length > OCR_IMAGE_MAX_BYTES) return null;
  return decodeImageBytes(bytes);
}
