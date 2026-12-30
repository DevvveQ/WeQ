/**
 * Node / 服务端二维码与条码解码引擎入口。
 *
 * 运行期（Desktop / Web 已打包 `computeWorker.mjs`）通过按需主计算线程执行全套
 * 多阶段像素预处理与 `zxing-wasm/reader` 扫描，经 `TransferList` 零拷贝移交
 * RGBA 缓冲区，并支持 `AbortSignal` 实时中止；单测尚未生成 `.mjs` 产物时回退至
 * 同构进程内核心函数 {@link decodeQrFromRgbaDirect}。
 */

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureComputeWorkerPath, getComputeWorkerClient } from '@weq/service/compute-worker';
import type { QrDecodeResult } from '../shared/qr_decode';
import { decodeQrFromRgbaDirect } from './qr_decode_core';
import { resolveComputeWorkerPath } from './worker_path';

let defaultPathRegistered = false;

function ensureDefaultComputeWorkerPath(): void {
  if (defaultPathRegistered) return;
  defaultPathRegistered = true;
  const client = getComputeWorkerClient();
  if (client.resolveWorkerPath()) return;
  configureComputeWorkerPath(() => {
    const here = dirname(fileURLToPath(import.meta.url));
    return resolveComputeWorkerPath(here);
  });
}

/**
 * 从 RGBA 像素缓冲区中异步识别一个或多个二维码 / 条码。
 *
 * 传原始 RGBA（未提前压白底），以便透明底上的白色反色码也能在回退阶段被黑底合成救回。
 * 当调用方确定不再复用传入的 `rgba` 缓冲区时，可传 `transferRgba: true` 零拷贝移交其 `ArrayBuffer`。
 */
export async function decodeQrFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: { signal?: AbortSignal; transferRgba?: boolean } = {},
): Promise<QrDecodeResult> {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return { codes: [], imageWidth: Math.max(0, width), imageHeight: Math.max(0, height) };
  }
  const { signal, transferRgba = false } = options;
  signal?.throwIfAborted();

  ensureDefaultComputeWorkerPath();
  const client = getComputeWorkerClient();
  if (client.isAvailable()) {
    let payloadRgba: Uint8ClampedArray;
    let payloadBuffer: ArrayBuffer;
    if (
      transferRgba &&
      rgba.buffer instanceof ArrayBuffer &&
      rgba.byteOffset === 0 &&
      rgba.byteLength === rgba.buffer.byteLength
    ) {
      payloadRgba = rgba;
      payloadBuffer = rgba.buffer;
    } else {
      const copy = new Uint8ClampedArray(rgba.byteLength);
      copy.set(rgba);
      payloadRgba = copy;
      payloadBuffer = copy.buffer;
    }
    return client.call<QrDecodeResult>(
      'qr:decode',
      { rgba: payloadRgba, width, height },
      { signal, transferList: [payloadBuffer] },
    );
  }

  return decodeQrFromRgbaDirect(rgba, width, height, { signal });
}
