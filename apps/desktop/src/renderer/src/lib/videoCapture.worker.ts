/**
 * 通话视频像素处理 Web Worker（`OffscreenCanvas` + `rgbaToI420` + 双路 2D 缩放）。
 *
 * 把渲染层主线程的 `drawImage` + `getImageData` + `rgbaToI420` 以及群通话双分辨率
 * 缩放全部移出主线程：主线程只转移零拷贝 `VideoFrame` / `ImageBitmap`。
 */

import { rgbaToI420 } from './i420';

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export type VideoCaptureWorkerRequest =
  | {
      type: 'i420';
      captureId: string;
      width: number;
      height: number;
      crop?: CropRect;
      frame: VideoFrame | ImageBitmap;
    }
  | {
      type: 'i420-rgba';
      captureId: string;
      width: number;
      height: number;
      rgba: Uint8ClampedArray;
    }
  | {
      type: 'scale-dual';
      timestamp: number;
      keyFrame: boolean;
      primary: { width: number; height: number };
      secondary: { width: number; height: number };
      frame: VideoFrame | ImageBitmap;
    };

export type VideoCaptureWorkerResponse =
  | {
      type: 'i420';
      captureId: string;
      y: Uint8Array<ArrayBuffer>;
      u: Uint8Array<ArrayBuffer>;
      v: Uint8Array<ArrayBuffer>;
    }
  | {
      type: 'scale-dual';
      timestamp: number;
      keyFrame: boolean;
      primary: VideoFrame;
      secondary: VideoFrame;
    }
  | {
      type: 'error';
      message: string;
    };

let i420Canvas: OffscreenCanvas | null = null;
let i420Ctx: OffscreenCanvasRenderingContext2D | null = null;

let dualPrimaryCanvas: OffscreenCanvas | null = null;
let dualPrimaryCtx: OffscreenCanvasRenderingContext2D | null = null;
let dualSecondaryCanvas: OffscreenCanvas | null = null;
let dualSecondaryCtx: OffscreenCanvasRenderingContext2D | null = null;

function ensureI420Context(
  width: number,
  height: number,
): OffscreenCanvasRenderingContext2D | null {
  if (!i420Canvas) {
    i420Canvas = new OffscreenCanvas(width, height);
    i420Ctx = i420Canvas.getContext('2d', { willReadFrequently: true });
  } else if (i420Canvas.width !== width || i420Canvas.height !== height) {
    i420Canvas.width = width;
    i420Canvas.height = height;
  }
  return i420Ctx;
}

function drawLetterboxed(
  canvas: OffscreenCanvas,
  ctx: OffscreenCanvasRenderingContext2D,
  source: VideoFrame | ImageBitmap,
  srcW: number,
  srcH: number,
): void {
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (srcW <= 0 || srcH <= 0) return;
  const scale = Math.min(canvas.width / srcW, canvas.height / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  ctx.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
}

function sourceDimensions(frame: VideoFrame | ImageBitmap): { width: number; height: number } {
  if ('displayWidth' in frame) {
    return {
      width: frame.displayWidth || frame.codedWidth,
      height: frame.displayHeight || frame.codedHeight,
    };
  }
  return { width: frame.width, height: frame.height };
}

function post(response: VideoCaptureWorkerResponse, transfer: Transferable[] = []): void {
  (self as unknown as { postMessage(msg: unknown, transfer: Transferable[]): void }).postMessage(
    response,
    transfer,
  );
}

self.onmessage = (event: MessageEvent<VideoCaptureWorkerRequest>) => {
  const req = event.data;
  if (!req) return;

  if (req.type === 'i420') {
    const { captureId, width, height, crop, frame } = req;
    try {
      const ctx = ensureI420Context(width, height);
      if (!ctx) {
        post({ type: 'error', message: 'OffscreenCanvas 2D 上下文不可用' });
        return;
      }
      if (crop) {
        ctx.drawImage(frame, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);
      } else {
        ctx.drawImage(frame, 0, 0, width, height);
      }
      const pixels = ctx.getImageData(0, 0, width, height);
      const { y, u, v } = rgbaToI420(pixels.data, width, height);
      post({ type: 'i420', captureId, y, u, v }, [y.buffer, u.buffer, v.buffer]);
    } catch (error) {
      post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      frame.close();
    }
    return;
  }

  if (req.type === 'i420-rgba') {
    try {
      const { y, u, v } = rgbaToI420(req.rgba, req.width, req.height);
      post({ type: 'i420', captureId: req.captureId, y, u, v }, [y.buffer, u.buffer, v.buffer]);
    } catch (error) {
      post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (req.type === 'scale-dual') {
    const { timestamp, keyFrame, primary, secondary, frame } = req;
    try {
      if (!dualPrimaryCanvas) {
        dualPrimaryCanvas = new OffscreenCanvas(primary.width, primary.height);
        dualPrimaryCtx = dualPrimaryCanvas.getContext('2d');
      } else if (
        dualPrimaryCanvas.width !== primary.width ||
        dualPrimaryCanvas.height !== primary.height
      ) {
        dualPrimaryCanvas.width = primary.width;
        dualPrimaryCanvas.height = primary.height;
      }
      if (!dualSecondaryCanvas) {
        dualSecondaryCanvas = new OffscreenCanvas(secondary.width, secondary.height);
        dualSecondaryCtx = dualSecondaryCanvas.getContext('2d');
      } else if (
        dualSecondaryCanvas.width !== secondary.width ||
        dualSecondaryCanvas.height !== secondary.height
      ) {
        dualSecondaryCanvas.width = secondary.width;
        dualSecondaryCanvas.height = secondary.height;
      }
      if (!dualPrimaryCtx || !dualSecondaryCtx) {
        post({ type: 'error', message: 'OffscreenCanvas 2D 上下文不可用' });
        return;
      }
      const { width: srcW, height: srcH } = sourceDimensions(frame);
      drawLetterboxed(dualPrimaryCanvas, dualPrimaryCtx, frame, srcW, srcH);
      drawLetterboxed(dualSecondaryCanvas, dualSecondaryCtx, frame, srcW, srcH);
      let primaryFrame: VideoFrame | null = null;
      let secondaryFrame: VideoFrame | null = null;
      try {
        primaryFrame = new VideoFrame(dualPrimaryCanvas, { timestamp });
        secondaryFrame = new VideoFrame(dualSecondaryCanvas, { timestamp });
        post(
          {
            type: 'scale-dual',
            timestamp,
            keyFrame,
            primary: primaryFrame,
            secondary: secondaryFrame,
          },
          [primaryFrame, secondaryFrame],
        );
        primaryFrame = null;
        secondaryFrame = null;
      } finally {
        primaryFrame?.close();
        secondaryFrame?.close();
      }
    } catch (error) {
      post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      frame.close();
    }
  }
};
