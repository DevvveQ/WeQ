/**
 * 通话视频采集管线（渲染层）：`MediaStream → Worker OffscreenCanvas / WebCodecs → 主进程`。
 *
 * 摄像头（`useCallCamera`）与屏幕共享（`useCallScreen`）只有「怎么拿到 `MediaStream`」
 * 不一样，拿到之后的一切完全相同 —— 所以这一段抽在这里，两个 hook 共用。
 *
 * - H.264：直接由渲染层 `VideoEncoder` 编码后推给主进程；
 * - HEVC（T265）：优先把零拷贝 `VideoFrame` / `ImageBitmap` 转移给专用 Web Worker
 *   （`videoCapture.worker.ts`），在 Worker 的 `OffscreenCanvas` 内完成缩放、`getImageData`
 *   与 `rgbaToI420`，避免阻塞渲染层主线程；非 Chromium 环境自动回退主线程转换。
 *   Web 端 I420 上行改走原始二进制 HTTP POST（`/call-video-frame`），避开 superjson。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { trpc } from '../trpc/client';
import type { VideoProfile } from '../../../shared/call_video_profile';
import { fitWithin } from '../../../shared/call_video_profile';
import { h264EncoderConfig } from '../lib/callVideo';
import { rgbaToI420 } from '../lib/i420';
import { pushWebCallVideoFrame } from '../lib/callVideoTransport';
import { startRemoteMedia, needsNativeRemoteMedia } from '../lib/remoteMedia';
import type {
  CropRect,
  VideoCaptureWorkerRequest,
  VideoCaptureWorkerResponse,
} from '../lib/videoCapture.worker';

export { rgbaToI420 };

/** 单帧失败后最多连续报几次日志，避免刷屏。 */
const MAX_ERROR_LOGS = 5;

export interface CaptureState {
  /** 是否已拿到流并在推帧。 */
  active: boolean;
  /** 错误信息（权限拒绝 / 没有设备 / 用户取消）。 */
  error: string | null;
  /** 采集到的视频元素（界面画本端画面用；未打开时为 null）。 */
  video: HTMLVideoElement | HTMLCanvasElement | null;
  /** 实际编码尺寸（按源宽高比推导，可能小于 profile 的目标值）。 */
  width: number;
  height: number;
}

export interface CaptureOptions {
  /** 是否采集。false 时立即停止并关掉轨道（摄像头指示灯随之熄灭）。 */
  enabled: boolean;
  captureId: string;
  /** 编码档位。 */
  profile: VideoProfile;
  /**
   * 拿流的函数。**必须自己把约束带给采集端**，
   * 这里的 `width` / `height` / `fps` 是已经算好的目标尺寸与帧率。
   */
  openStream: (target: { width: number; height: number; fps: number }) => Promise<MediaStream>;
  /** 环境不支持时的错误文案（摄像头与屏幕共享说法不同）。 */
  unsupportedMessage: string;
  /**
   * 流被外部终止（用户在系统栏点「停止共享」、摄像头被拔掉）时回调。
   * 用于把界面状态同步回「已关闭」。
   */
  onEnded?: () => void;
  nativeCamera?: boolean;
  hevc?: boolean;
}

function createVideoCaptureWorker(): Worker | null {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  try {
    return new Worker(new URL('../lib/videoCapture.worker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
}

export function useVideoCapture(options: CaptureOptions): CaptureState {
  const {
    enabled,
    captureId,
    profile,
    openStream,
    unsupportedMessage,
    onEnded,
    nativeCamera = false,
    hevc = false,
  } = options;
  const [state, setState] = useState<CaptureState>({
    active: false,
    error: null,
    video: null,
    width: 0,
    height: 0,
  });

  const streamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const timerRef = useRef<number | null>(null);
  /** 每帧都要用的尺寸，放 ref 里免得闭包读到旧值。 */
  const sizeRef = useRef({ width: 0, height: 0 });

  const push = trpc.call.pushEncodedVideoFrame.useMutation();
  const pushRef = useRef(push);
  pushRef.current = push;
  const openStreamRef = useRef(openStream);
  openStreamRef.current = openStream;
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const pushCount = useRef(0);
  const generation = useRef(0);
  const nativeController = useRef<AbortController | null>(null);
  const encoderRef = useRef<VideoEncoder | null>(null);
  const workerRef = useRef<Worker | null>(null);

  /** 停掉采集、Worker 与定时器。 */
  const stop = useCallback(() => {
    generation.current++;
    if (encoderRef.current?.state !== 'closed') encoderRef.current?.close();
    encoderRef.current = null;
    if (workerRef.current) {
      workerRef.current.onmessage = null;
      workerRef.current.onerror = null;
      workerRef.current.terminate();
      workerRef.current = null;
    }
    nativeController.current?.abort();
    nativeController.current = null;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) for (const track of stream.getTracks()) track.stop();
    videoRef.current = null;
    canvasRef.current = null;
    ctxRef.current = null;
    sizeRef.current = { width: 0, height: 0 };
    setState({ active: false, error: null, video: null, width: 0, height: 0 });
  }, []);

  useEffect(() => {
    if (!enabled) {
      stop();
      return;
    }

    const current = ++generation.current;
    const cancelled = () => generation.current !== current;
    let encoder: VideoEncoder | null = null;
    let worker: Worker | null = null;
    let workerBusy = false;
    let sending = false;
    let encoding = false;
    let frameIndex = 0;

    const fail = (error: unknown) => {
      if (cancelled()) return;
      stop();
      setState({
        active: false,
        error: error instanceof Error ? error.message : String(error),
        video: null,
        width: 0,
        height: 0,
      });
    };

    const deliverI420 = (frame: {
      captureId: string;
      y: Uint8Array<ArrayBuffer>;
      u: Uint8Array<ArrayBuffer>;
      v: Uint8Array<ArrayBuffer>;
    }) => {
      if (cancelled()) return;
      const bridge = window.weq?.callVideo;
      if (bridge) {
        bridge.pushFrame(frame);
        return;
      }
      if (sending) return;
      sending = true;
      void pushWebCallVideoFrame(frame)
        .catch(fail)
        .finally(() => {
          sending = false;
        });
    };

    const disableWorker = () => {
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;
        worker = null;
      }
      workerBusy = false;
    };

    if (hevc) {
      worker = createVideoCaptureWorker();
      if (worker) {
        workerRef.current = worker;
        worker.onmessage = (event: MessageEvent<VideoCaptureWorkerResponse>) => {
          workerBusy = false;
          if (cancelled()) return;
          const msg = event.data;
          if (!msg) return;
          if (msg.type === 'i420') {
            deliverI420({ captureId: msg.captureId, y: msg.y, u: msg.u, v: msg.v });
          } else if (msg.type === 'error') {
            // Worker 环境下 OffscreenCanvas 不可用时平滑退回主线程转换。
            disableWorker();
          }
        };
        worker.onerror = () => {
          disableWorker();
        };
      }
    }

    const startEncoder = async (width: number, height: number) => {
      if (hevc) return;
      if (typeof VideoEncoder === 'undefined') throw new Error('当前设备不支持 H.264 编码');
      const config = h264EncoderConfig(width, height, profile.fps, profile.bitrateKbps * 1000);
      if (!(await VideoEncoder.isConfigSupported(config)).supported)
        throw new Error('当前设备不支持 H.264 编码');
      if (cancelled()) return;
      encoder = new VideoEncoder({
        output: (chunk) => {
          encoding = false;
          if (cancelled()) return;
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          const frame = { data, keyframe: chunk.type === 'key', captureId, width, height };
          sending = true;
          const bridge = window.weq?.callVideo;
          const result = bridge?.pushEncodedFrame
            ? bridge.pushEncodedFrame(frame)
            : pushRef.current.mutateAsync(frame).then((value) => value.ok);
          void result
            .then((ok) => {
              if (!ok) frameIndex = 0;
            })
            .catch((error: unknown) => {
              frameIndex = 0;
              if (!cancelled()) setState((previous) => ({ ...previous, error: String(error) }));
            })
            .finally(() => {
              sending = false;
            });
        },
        error: (error) => {
          fail(error);
        },
      });
      encoderRef.current = encoder;
      encoder.configure(config);
    };

    const encodeCanvas = (canvas: HTMLCanvasElement) => {
      if (hevc) {
        if (sending || workerBusy) return;
        const { width, height } = canvas;
        const pixels = canvas.getContext('2d')?.getImageData(0, 0, width, height);
        if (!pixels) return;
        if (worker) {
          workerBusy = true;
          const rgba = new Uint8ClampedArray(pixels.data);
          const req: VideoCaptureWorkerRequest = {
            type: 'i420-rgba',
            captureId,
            width,
            height,
            rgba,
          };
          worker.postMessage(req, [rgba.buffer]);
          return;
        }
        deliverI420({ ...rgbaToI420(pixels.data, width, height), captureId });
        return;
      }
      if (encoder?.state !== 'configured' || sending || encoding || encoder.encodeQueueSize) return;
      const frame = new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) });
      try {
        encoding = true;
        encoder.encode(frame, { keyFrame: frameIndex++ % profile.keyint === 0 });
      } catch (error) {
        encoding = false;
        fail(error);
      } finally {
        frame.close();
      }
    };

    const computeCrop = (
      video: HTMLVideoElement,
      width: number,
      height: number,
    ): CropRect | undefined => {
      if (!nativeCamera || !video.videoWidth || !video.videoHeight) return undefined;
      const scale = Math.min(video.videoWidth / width, video.videoHeight / height);
      const sw = width * scale;
      const sh = height * scale;
      return {
        sx: (video.videoWidth - sw) / 2,
        sy: (video.videoHeight - sh) / 2,
        sw,
        sh,
      };
    };

    void (async () => {
      try {
        if (nativeCamera && needsNativeRemoteMedia()) {
          const controller = new AbortController();
          nativeController.current = controller;
          const preview = document.createElement('canvas');
          preview.width = profile.width;
          preview.height = profile.height;
          const context = preview.getContext('2d', { willReadFrequently: hevc });
          if (!context) throw new Error('无法创建摄像头预览');
          await startEncoder(preview.width, preview.height);
          if (cancelled()) return;
          const source = document.createElement('canvas');
          const sourceContext = source.getContext('2d');
          if (!sourceContext) throw new Error('无法读取摄像头画面');
          await startRemoteMedia(
            {
              video: {
                width: profile.captureWidth,
                height: profile.captureHeight,
                fps: profile.fps,
              },
            },
            {
              video: (bytes, width, height) => {
                if (cancelled()) return;
                source.width = width;
                source.height = height;
                const pixels = sourceContext.createImageData(width, height);
                pixels.data.set(bytes);
                sourceContext.putImageData(pixels, 0, 0);
                context.drawImage(source, 0, 0, preview.width, preview.height);
                encodeCanvas(preview);
              },
              error: (error) => {
                fail(error);
              },
            },
            controller.signal,
          );
          if (!cancelled())
            setState({
              active: true,
              error: null,
              video: preview,
              width: profile.width,
              height: profile.height,
            });
          return;
        }
        if (!navigator.mediaDevices?.getUserMedia) {
          fail(unsupportedMessage);
          return;
        }
        const stream = await openStreamRef.current({
          width: profile.captureWidth,
          height: profile.captureHeight,
          fps: profile.fps,
        });
        if (cancelled()) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;

        for (const track of stream.getTracks()) {
          track.addEventListener('ended', () => {
            if (cancelled()) return;
            stop();
            onEndedRef.current?.();
          });
        }

        const video = document.createElement('video');
        video.srcObject = stream;
        video.muted = true;
        video.playsInline = true;
        await video.play().catch(() => {});
        if (cancelled()) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        videoRef.current = video;

        const size =
          !nativeCamera && video.videoWidth
            ? fitWithin(video.videoWidth, video.videoHeight, profile.width, profile.height)
            : { width: profile.width, height: profile.height };
        sizeRef.current = size;

        const canvas = document.createElement('canvas');
        canvas.width = size.width;
        canvas.height = size.height;
        canvasRef.current = canvas;
        ctxRef.current = canvas.getContext('2d', { willReadFrequently: true });
        await startEncoder(size.width, size.height);
        if (cancelled()) return;

        setState({ active: true, error: null, video, ...size });
        scheduleNext();
      } catch (error) {
        fail(error);
      }
    })();

    const period = 1000 / profile.fps;
    let nextAt = performance.now() + period;

    function scheduleNext(): void {
      const now = performance.now();
      if (now - nextAt > period) nextAt = now;
      const delay = Math.max(0, nextAt - now);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (cancelled()) return;
        try {
          captureOnce();
        } catch (error) {
          if (pushCount.current <= MAX_ERROR_LOGS) {
            console.warn('[call] 采集一帧失败', error);
          }
        }
        nextAt += period;
        if (!cancelled() && streamRef.current) scheduleNext();
      }, delay);
    }

    /** 抓一帧交给 Worker（HEVC）或当前编码器（H.264 / 降级）。 */
    function captureOnce(): void {
      const video = videoRef.current;
      if (!video || video.readyState < 2) return;

      const { width, height } = sizeRef.current;
      if (width <= 0 || height <= 0) return;

      const crop = computeCrop(video, width, height);

      // HEVC 热路径：直接转移零拷贝 VideoFrame / ImageBitmap 到 Worker + OffscreenCanvas，
      // 不在主线程执行 drawImage / getImageData / rgbaToI420。
      if (hevc && worker) {
        if (workerBusy || sending) return;
        if (typeof VideoFrame !== 'undefined') {
          const vf = new VideoFrame(video);
          workerBusy = true;
          try {
            const req: VideoCaptureWorkerRequest = {
              type: 'i420',
              captureId,
              width,
              height,
              crop,
              frame: vf,
            };
            worker.postMessage(req, [vf]);
            pushCount.current++;
            return;
          } catch {
            vf.close();
            disableWorker();
          }
        } else if (typeof createImageBitmap === 'function') {
          workerBusy = true;
          void createImageBitmap(video).then(
            (bitmap) => {
              if (cancelled() || !worker) {
                bitmap.close();
                workerBusy = false;
                return;
              }
              try {
                const req: VideoCaptureWorkerRequest = {
                  type: 'i420',
                  captureId,
                  width,
                  height,
                  crop,
                  frame: bitmap,
                };
                worker.postMessage(req, [bitmap]);
                pushCount.current++;
              } catch {
                bitmap.close();
                disableWorker();
              }
            },
            () => {
              workerBusy = false;
              disableWorker();
            },
          );
          return;
        }
      }

      const canvas = canvasRef.current;
      const ctx = ctxRef.current;
      if (!canvas || !ctx) return;

      if (crop) {
        ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);
      } else {
        ctx.drawImage(video, 0, 0, width, height);
      }
      encodeCanvas(canvas);
      pushCount.current++;
    }

    return () => {
      nativeController.current?.abort();
      nativeController.current = null;
      generation.current++;
      if (encoder && encoder.state !== 'closed') encoder.close();
      if (encoderRef.current === encoder) encoderRef.current = null;
      disableWorker();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const stream = streamRef.current;
      streamRef.current = null;
      if (stream) for (const track of stream.getTracks()) track.stop();
      videoRef.current = null;
      canvasRef.current = null;
      ctxRef.current = null;
    };
  }, [
    enabled,
    captureId,
    profile.width,
    profile.height,
    profile.fps,
    profile.bitrateKbps,
    profile.keyint,
    profile.captureWidth,
    profile.captureHeight,
    stop,
    unsupportedMessage,
    nativeCamera,
    hevc,
  ]);

  return state;
}
