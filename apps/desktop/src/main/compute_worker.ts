/**
 * 单一按需空闲自毁主计算线程入口（`computeWorker.mjs`）。
 *
 * 统一承载：
 * 1. QR / 条码 `zxing-wasm/reader` 多阶段解码（按需懒加载 WASM）；
 * 2. ZIP 打包与解压；
 * 3. 聊天与正式归档导出序列化、HTML/ChatLab 渲染、原生 Proto 提取与哈希。
 *
 * 硬约束：绝不导入 `nt_helper.node`、`@weq/native` 或 `sharp`。
 */

import { createServiceComputeHandlers } from '@weq/service/compute-worker-handlers';
import { startComputeWorker } from '@weq/service/compute-worker-runtime';
import { decodeQrFromRgbaDirect } from './qr_decode_core';

const handlers = {
  ...createServiceComputeHandlers(),
  'qr:decode': async (rawPayload: unknown, { signal }: { signal: AbortSignal }) => {
    const payload = rawPayload as {
      rgba: Uint8ClampedArray | Uint8Array;
      width: number;
      height: number;
    };
    const rgba =
      payload.rgba instanceof Uint8ClampedArray
        ? payload.rgba
        : new Uint8ClampedArray(
            payload.rgba.buffer,
            payload.rgba.byteOffset,
            payload.rgba.byteLength,
          );
    return decodeQrFromRgbaDirect(rgba, payload.width, payload.height, { signal });
  },
};

startComputeWorker(handlers);
