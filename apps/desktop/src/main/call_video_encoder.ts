/**
 * 视频通话的**本端编码**（主进程半边）。
 *
 * 摄像头默认由渲染层的 WebCodecs 输出 H.264。协商到 H.265 后，
 * 渲染层改送 I420，主进程用 QQ 的 T265 编码。屏幕共享沿用 WebCodecs。
 * 原生队列只留最近两帧，避免采集速度超过编码速度时累积延迟。
 */

import { appendFileSync, writeFileSync } from 'node:fs';
import type { NtHelperBinding } from '@weq/native';
import type { CallVideoEncoder, VideoStreamInfo } from '@weq/service';
import { getLogger } from '@weq/service';
import {
  CAMERA_PROFILE,
  type VideoProfile,
  type VideoSource,
  profileFor,
} from '../shared/call_video_profile';

const logger = getLogger().child({ scope: 'call-video-encoder' });

/**
 * 调试开关：把送进编码器的 I420 和编码结果落盘。
 *
 * ```bash
 * WEQ_CALL_VIDEO_DUMP=/tmp/vdump pnpm --filter @weq/desktop dev
 * # 通话后：
 * ffplay -f rawvideo -pix_fmt yuv420p -s 320x184 /tmp/vdump/i420-0.raw  # 输入
 * ffplay /tmp/vdump/encoded.h265                                       # 输出
 * ```
 *
 * 两份对照看就知道问题在采集/转换（I420 就不对）还是编码（I420 对但 h265 不对）。
 * 2026-10-25 的「彩色竖纹」就是靠它定位的：I420 正常、编码输出行方差为 0。
 */
const DUMP_DIR = process.env.WEQ_CALL_VIDEO_DUMP ?? '';
const DUMP_FRAMES = Number.parseInt(process.env.WEQ_CALL_VIDEO_DUMP_FRAMES ?? '5', 10);

/** 队列上限：2 帧（约 160 ms @ 12 fps 摄像头档 / 约 130 ms @ 15 fps 共享档）。 */
const MAX_QUEUED = 2;

export const H264_CAMERA_PROFILE: VideoProfile = {
  width: 320,
  height: 240,
  fps: 10,
  bitrateKbps: 200,
  keyint: 10,
  allIntra: false,
  captureWidth: 320,
  captureHeight: 240,
};

/** H.264 由渲染层编码，摄像头协商到 HEVC 时启用进程内的 T265。 */
export class WebVideoEncoder implements CallVideoEncoder {
  private native?: NativeVideoEncoder;
  // T265 是进程单例，上一通挂断时异步 open 可能仍未返回。
  private static owner?: WebVideoEncoder;
  private releaseNative(): void {
    this.native?.close();
    this.native = undefined;
    if (WebVideoEncoder.owner === this) WebVideoEncoder.owner = undefined;
  }
  private wantsHevc = false;
  private closed = false;
  private changed?: () => void;

  constructor(private readonly createNative?: (profile: VideoProfile) => NativeVideoEncoder) {}

  get externalFrames(): boolean {
    return !this.native;
  }

  selectCodec(
    codec: 'hevc' | 'h264',
    changed: () => void,
    config?: { width?: number; height?: number; fps?: number; bitrateKbps?: number },
  ): void {
    const previous = this.currentProfile;
    if (this.source === 'camera') {
      const { width, height, fps, bitrateKbps } = config ?? {};
      const validSize =
        width &&
        height &&
        width >= 16 &&
        height >= 16 &&
        !(width % 2 || height % 2) &&
        width <= (codec === 'hevc' ? 640 : 1920) &&
        height <= (codec === 'hevc' ? 480 : 1200);
      this.currentProfile = {
        ...H264_CAMERA_PROFILE,
        ...(validSize ? { width, height, captureWidth: width, captureHeight: height } : {}),
        ...(fps && fps <= 15 ? { fps } : {}),
        ...(bitrateKbps && bitrateKbps <= 5120 ? { bitrateKbps } : {}),
      };
    }
    const profile = this.currentProfile;
    const reconfigure =
      profile.width !== previous.width ||
      profile.height !== previous.height ||
      profile.fps !== previous.fps ||
      profile.bitrateKbps !== previous.bitrateKbps;
    this.changed = changed;
    this.wantsHevc = codec === 'hevc' && this.source === 'camera';
    if (!this.wantsHevc) {
      const notify = this.native || reconfigure;
      if (this.native) this.releaseNative();
      if (notify) changed();
      return;
    }
    if (reconfigure && this.native) this.releaseNative();
    if (!this.createNative || (WebVideoEncoder.owner && WebVideoEncoder.owner !== this)) {
      if (reconfigure) changed();
      return;
    }
    this.openNative();
  }

  private openNative(): void {
    if (this.closed || WebVideoEncoder.owner || !this.createNative) return;
    const profile = this.currentProfile;
    const candidate = this.createNative(profile);
    WebVideoEncoder.owner = this;
    void candidate.open().then(
      () => {
        this.native = candidate;
        if (this.closed || !this.wantsHevc) {
          this.releaseNative();
          return;
        }
        if (profile !== this.currentProfile) {
          this.releaseNative();
          this.openNative();
          return;
        }
        this.changed?.();
      },
      (error: unknown) => {
        this.releaseNative();
        if (!this.closed && this.wantsHevc) this.changed?.();
        logger.warn('T265 初始化失败，继续使用 H.264', { error });
      },
    );
  }
  private source: VideoSource = 'camera';
  private currentProfile = H264_CAMERA_PROFILE;

  async open(): Promise<void> {}

  async next(): Promise<Uint8Array | null> {
    if (!this.native) return null;
    try {
      return await this.native.next();
    } catch (error) {
      logger.warn('T265 编码失败，回退到 H.264', { error });
      this.releaseNative();
      this.changed?.();
      return null;
    }
  }

  pushFrame(frame: I420Frame): boolean {
    if (!this.native) return false;
    this.native.pushFrame(frame);
    return true;
  }

  info(): VideoStreamInfo {
    if (this.native) return this.native.info();
    const { width, height, fps, bitrateKbps, keyint, allIntra } = this.currentProfile;
    return { width, height, fps, bitrateKbps, keyint, allIntra, profile: 100, codec: 'h264' };
  }

  get currentSource(): VideoSource {
    return this.source;
  }

  async setSource(source: VideoSource): Promise<VideoProfile> {
    if (source === this.source) return this.currentProfile;
    this.source = source;
    this.currentProfile =
      source === 'camera' ? H264_CAMERA_PROFILE : { ...profileFor('screen'), allIntra: false };
    return this.currentProfile;
  }

  async resize(width: number, height: number): Promise<void> {
    const w = width - (width % 2);
    const h = height - (height % 2);
    if (w > 0 && h > 0) this.currentProfile = { ...this.currentProfile, width: w, height: h };
  }

  clearFrames(): void {
    this.native?.clearFrames();
  }

  close(): void {
    this.closed = true;
    if (this.native) this.releaseNative();
    this.changed = undefined;
  }
}

interface I420Frame {
  y: Uint8Array;
  u: Uint8Array;
  v: Uint8Array;
}

/**
 * 用 native `t265` 编码。
 *
 * `next()` 被 `CallSession` 的发送循环按 10 ms 轮询；队列空时返回 null，
 * 调用方不发包。
 */
export class NativeVideoEncoder implements CallVideoEncoder {
  private readonly queue: I420Frame[] = [];
  private width: number;
  private height: number;

  constructor(
    private readonly nt: NtHelperBinding,
    private readonly modulesDir: string,
    options: {
      width?: number;
      height?: number;
      fps?: number;
      bitrateKbps?: number;
      keyint?: number;
      allIntra?: boolean;
    } = {},
  ) {
    this.width = options.width ?? CAMERA_PROFILE.width;
    this.height = options.height ?? CAMERA_PROFILE.height;
    this.fps = options.fps ?? CAMERA_PROFILE.fps;
    // 码率取 {@link CAMERA_PROFILE}，数值来由见 `shared/call_video_profile.ts`。
    this.bitrateKbps = options.bitrateKbps ?? CAMERA_PROFILE.bitrateKbps;
    this.keyint = options.keyint ?? CAMERA_PROFILE.keyint;
    this.allIntra = options.allIntra ?? CAMERA_PROFILE.allIntra;
  }

  private fps: number;
  private bitrateKbps: number;
  private keyint: number;
  private allIntra: boolean;
  private opened = false;
  /** 每次打开 / 关闭递增，避免异步编码返回时把旧一轮的帧写进新一轮。 */
  private generation = 0;
  /** 当前采集源（摄像头 / 屏幕共享）。只用于日志与重配判断。 */
  private source: VideoSource = 'camera';

  /** 打开 native 编码器。 */
  async open(): Promise<void> {
    await this.nt.openVideoEncoder(
      this.modulesDir,
      this.width,
      this.height,
      this.fps,
      this.bitrateKbps,
      this.keyint,
      this.allIntra,
    );
    this.generation++;
    this.opened = true;
    logger.info('视频编码器已打开', {
      width: this.width,
      height: this.height,
      fps: this.fps,
      bitrate: this.bitrateKbps,
      keyint: this.keyint,
      allIntra: this.allIntra,
      source: this.source,
    });
  }

  /**
   * 切换采集源并**重开**编码器。
   *
   * 摄像头与屏幕共享的分辨率 / 码率不同（320×184@300kbps ↔ 960×540@1.2Mbps），
   * 而 native 的 t265 是进程级单例、打开后不能改参数 —— 只能关掉重建。
   *
   * 实测重建很便宜：`openVideoEncoder` 在 1080p 下也只要 ~10 ms，而且这里只在
   * 用户点「共享屏幕 / 停止共享」时发生，不必为它做增量更新。
   *
   * 关键帧问题：新编码器从第一个 I 帧开始，对端本来就要等关键帧才能起解，
   * 所以这次重建不会让对端画面比平时更糟。发送侧的帧序号由 `CallSession` 维护，
   * 不受这里影响（序号连续，对端不会当成丢包）。
   *
   * 返回实际生效的档位，调用方据此告诉渲染层按什么尺寸采集。
   */
  async setSource(source: VideoSource): Promise<VideoProfile> {
    if (this.source === source) return this.profile();
    const target = profileFor(source);
    const wasOpen = this.opened;
    if (wasOpen) this.close();

    this.source = source;
    this.width = target.width;
    this.height = target.height;
    this.fps = target.fps;
    this.bitrateKbps = target.bitrateKbps;
    this.keyint = target.keyint;
    this.allIntra = target.allIntra;
    if (wasOpen) {
      await this.open();
    }
    logger.info('切换视频采集源', {
      source,
      width: this.width,
      height: this.height,
      fps: this.fps,
      bitrate: this.bitrateKbps,
    });
    return this.profile();
  }

  /**
   * 按**实际采集尺寸**重开编码器。
   *
   * 屏幕共享的源宽高比不一定是 16:9（超宽屏 21:9、4:3 显示器），渲染层会按源比例
   * 推导出一个不超过档位上限的尺寸再推帧。编码器必须用同一个尺寸，否则
   * `pushFrame` 会因平面长度对不上而静默丢帧 —— 表现为「共享了但对方什么都看不到」。
   *
   * 尺寸与当前一致、且编码器已打开时是空操作。
   */
  async resize(width: number, height: number): Promise<void> {
    // 对齐到偶数：I420 的色度平面按 2×2 采样，奇数会越界。
    const w = width % 2 === 0 ? width : width - 1;
    const h = height % 2 === 0 ? height : height - 1;
    if (w <= 0 || h <= 0) return;
    if (this.width === w && this.height === h && this.opened) return;
    const wasOpen = this.opened;
    if (wasOpen) this.close();
    this.width = w;
    this.height = h;
    if (wasOpen) await this.open();
    logger.info('重设视频编码尺寸', { width: this.width, height: this.height });
  }

  /** 当前档位。 */
  profile(): VideoProfile {
    return {
      width: this.width,
      height: this.height,
      fps: this.fps,
      bitrateKbps: this.bitrateKbps,
      keyint: this.keyint,
      allIntra: this.allIntra,
      captureWidth: this.width,
      captureHeight: this.height,
    };
  }

  /** 当前采集源。 */
  get currentSource(): VideoSource {
    return this.source;
  }

  /** 渲染层推来一帧 I420。 */
  pushFrame(frame: I420Frame): void {
    if (!this.opened) return;
    // 尺寸不对直接丢：多半是渲染层缩放没对齐，硬塞会踩 native 的越界检查。
    const ySize = this.width * this.height;
    const cSize = (this.width / 2) * (this.height / 2);
    if (frame.y.length !== ySize || frame.u.length !== cSize || frame.v.length !== cSize) {
      return;
    }
    if (this.queue.length >= MAX_QUEUED) this.queue.shift();
    this.queue.push(frame);
    this.dumpI420(frame);
  }

  /** 调试用：把送进编码器的 I420 原样落盘。 */
  private dumpI420(frame: I420Frame): void {
    if (!DUMP_DIR || this.dumpedFrames >= DUMP_FRAMES) return;
    const index = this.dumpedFrames++;
    try {
      const all = new Uint8Array(frame.y.length + frame.u.length + frame.v.length);
      all.set(frame.y, 0);
      all.set(frame.u, frame.y.length);
      all.set(frame.v, frame.y.length + frame.u.length);
      writeFileSync(`${DUMP_DIR}/i420-${index}.raw`, all);
      logger.info('已写出 I420 帧', { index, bytes: all.length, dir: DUMP_DIR });
    } catch (error) {
      logger.warn('写出 I420 帧失败', { error });
    }
  }

  private dumpedFrames = 0;

  /** 调试用：把编码结果按帧追加进同一个 Annex B 文件。 */
  private dumpAnnexB(data: Uint8Array): void {
    if (!DUMP_DIR || this.dumpedEncoded >= DUMP_FRAMES) return;
    const index = this.dumpedEncoded++;
    try {
      appendFileSync(`${DUMP_DIR}/encoded.h265`, data);
      logger.info('已追加编码帧', { index, bytes: data.length });
    } catch (error) {
      logger.warn('写出编码帧失败', { error });
    }
  }

  private dumpedEncoded = 0;

  async next(): Promise<Uint8Array | null> {
    if (!this.opened) return null;
    const frame = this.queue.shift();
    if (!frame) return null;
    const gen = this.generation;
    const y = Buffer.from(frame.y);
    const u = Buffer.from(frame.u);
    const v = Buffer.from(frame.v);
    let result: Awaited<ReturnType<NtHelperBinding['encodeVideoFrame']>>;
    try {
      result =
        typeof this.nt.encodeVideoFrameAsync === 'function'
          ? await this.nt.encodeVideoFrameAsync(y, u, v)
          : this.nt.encodeVideoFrame(y, u, v);
    } catch (error) {
      if (!this.opened || gen !== this.generation) return null;
      throw error;
    }
    if (!this.opened || gen !== this.generation) return null;
    // 编码器还在 lookahead 里攒帧、或异步队列淘汰/关闭排空时是 null，下一拍再取。
    if (!result) return null;
    const out = new Uint8Array(result.data);
    this.dumpAnnexB(out);
    return out;
  }

  info(): VideoStreamInfo {
    return {
      width: this.width,
      height: this.height,
      profile: 1,
      codec: 'hevc',
      // `bt=77` 视频参数公告要用：对端按这里声明的规格准备解码。
      fps: this.fps,
      bitrateKbps: this.bitrateKbps,
      keyint: this.keyint,
      allIntra: this.allIntra,
    };
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    this.generation++;
    this.clearFrames();
    try {
      this.nt.closeVideoEncoder();
    } catch (error) {
      logger.warn('关闭视频编码器失败', { error });
    }
  }

  clearFrames(): void {
    this.queue.length = 0;
  }

  /** 当前队列深度（调试用）。 */
  get pending(): number {
    return this.queue.length;
  }

  /** `CallSession` 日志里读它，看渲染层到底有没有在推帧。 */
  get pendingFrameCount(): number {
    return this.queue.length;
  }
}
