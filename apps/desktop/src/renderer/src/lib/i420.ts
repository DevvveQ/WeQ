/**
 * RGBA → I420 纯函数。
 *
 * 独立模块，供 Renderer Web Worker（`videoCapture.worker.ts`）与主线程降级路径共同复用。
 * 用 BT.601 整数近似（与 x265 默认的 `colorprim=bt709` 略有差异，但通话场景下肉眼无感）。
 */

export interface I420Planes {
  y: Uint8Array<ArrayBuffer>;
  u: Uint8Array<ArrayBuffer>;
  v: Uint8Array<ArrayBuffer>;
}

export function rgbaToI420(rgba: Uint8ClampedArray, width: number, height: number): I420Planes {
  const ySize = width * height;
  const halfW = width >> 1;
  const halfH = height >> 1;
  const cSize = halfW * halfH;
  const yPlane = new Uint8Array(ySize);
  const uPlane = new Uint8Array(cSize);
  const vPlane = new Uint8Array(cSize);

  for (let i = 0, p = 0; i < ySize; i++, p += 4) {
    const r = rgba[p]!;
    const g = rgba[p + 1]!;
    const b = rgba[p + 2]!;
    // Y = 0.299R + 0.587G + 0.114B
    yPlane[i] = (77 * r + 150 * g + 29 * b + 128) >> 8;
  }

  // 色度平面按 2×2 块取平均。
  const rowStride = width * 4;
  for (let by = 0; by < halfH; by++) {
    const row0 = by * 2 * rowStride;
    const row1 = row0 + rowStride;
    const cRow = by * halfW;
    for (let bx = 0; bx < halfW; bx++) {
      const p00 = row0 + bx * 8;
      const p01 = p00 + 4;
      const p10 = row1 + bx * 8;
      const p11 = p10 + 4;
      const r = (rgba[p00]! + rgba[p01]! + rgba[p10]! + rgba[p11]!) * 0.25;
      const g = (rgba[p00 + 1]! + rgba[p01 + 1]! + rgba[p10 + 1]! + rgba[p11 + 1]!) * 0.25;
      const b = (rgba[p00 + 2]! + rgba[p01 + 2]! + rgba[p10 + 2]! + rgba[p11 + 2]!) * 0.25;
      const idx = cRow + bx;
      // U = -0.169R - 0.331G + 0.5B + 128
      uPlane[idx] = (-43 * r - 85 * g + 128 * b + 32768) >> 8;
      // V = 0.5R - 0.419G - 0.081B + 128
      vPlane[idx] = (128 * r - 107 * g - 21 * b + 32768) >> 8;
    }
  }

  return { y: yPlane, u: uPlane, v: vPlane };
}
