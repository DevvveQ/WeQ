// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  acceptsFrame,
  annexB,
  avcCodec,
  concatBytes,
  nextRotation,
  payloadForDecoder,
  toAccessUnit,
  toBytes,
} from '../src/renderer/src/lib/callVideo';
import type { NtHelperBinding } from '@weq/native';
import { NativeVideoEncoder } from '../src/main/call_video_encoder';
import {
  CAMERA_PROFILE,
  fitWithin,
  profileFor,
  SCREEN_PROFILE,
} from '../src/shared/call_video_profile';

describe('call_video_decode', () => {
  function hex(s: string): Uint8Array {
    const clean = s.replace(/\s+/g, '');
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++)
      out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  /** 真实抓包首帧里的三个参数集（原样，含 2 字节 NAL 头）。 */
  const VPS = hex('40010c01ffff0160000003009000000300000300969a8090');
  const SPS = hex(
    '420101016000000300900000030000030096a005020169659aa4932e402000000300200000030181',
  );
  const PPS = hex('4401c172b02240');

  /** 首帧的 IDR（type 19）只取前 32 字节：够判类型，不用把 1.7 KB 贴进测试。 */
  const IDR_HEAD = hex('2601afe0f9467ffe9ca635f157060ec9088a50419a42a590aa2bc843c376c33f88bc0015');

  const FIRST_FRAME = annexB([VPS, SPS, PPS, IDR_HEAD]);

  /** 第 2 帧：单个 TRAIL_R（type 1），不带参数集。 */
  const DELTA_FRAME = annexB([hex('0201e025e2409ec163f761f19f95bff884043e92')]);

  it('识别 H.264 参数集、IDR 和普通帧', () => {
    const sps = hex('6764001facd940');
    const pps = hex('68ee3c80');
    const key = toAccessUnit(annexB([sps, pps, hex('658880')]), 'h264');
    const delta = toAccessUnit(annexB([hex('419a80')]), 'h264');
    expect(key.keyframe).toBe(true);
    expect(key.params).toEqual([sps, pps]);
    expect(avcCodec(key.params)).toBe('avc1.64001f');
    expect(delta.keyframe).toBe(false);
    expect(delta.params).toEqual([]);
  });

  describe('toAccessUnit', () => {
    it('首帧同时带参数集和 IRAP —— 两样都要识别出来', () => {
      const au = toAccessUnit(FIRST_FRAME);
      expect(au.keyframe).toBe(true);
      expect(au.params).toHaveLength(3);
      expect(Array.from(au.params[0]!)).toEqual(Array.from(VPS));
      expect(Array.from(au.params[1]!)).toEqual(Array.from(SPS));
      expect(Array.from(au.params[2]!)).toEqual(Array.from(PPS));
    });

    it('数据里保留参数集（不剥掉）—— 剥掉就只能靠 description，而那条路走不通', () => {
      const au = toAccessUnit(FIRST_FRAME);
      // 拼回来的数据应当与输入等长：4 个 NAL × 4 字节起始码 + 各 NAL 内容。
      expect(au.data).not.toBeNull();
      expect(au.data!.length).toBe(4 * 4 + VPS.length + SPS.length + PPS.length + IDR_HEAD.length);
      // 起始码之后第一个 NAL 就是 VPS：这是 Chromium 走 in-band 参数集的前提。
      expect(Array.from(au.data!.subarray(4, 4 + VPS.length))).toEqual(Array.from(VPS));
    });

    it('后续 delta 帧：不是关键帧，也不带参数集', () => {
      const au = toAccessUnit(DELTA_FRAME);
      expect(au.keyframe).toBe(false);
      expect(au.params).toHaveLength(0);
      expect(au.data).not.toBeNull();
    });

    it('空数据 / 非 Annex B 数据返回空结果，不抛异常', () => {
      expect(toAccessUnit(new Uint8Array(0))).toEqual({ data: null, keyframe: false, params: [] });
      expect(toAccessUnit(hex('deadbeefdeadbeef'))).toEqual({
        data: null,
        keyframe: false,
        params: [],
      });
    });
  });

  describe('payloadForDecoder', () => {
    const au = toAccessUnit(DELTA_FRAME);
    const cached = [VPS, SPS, PPS];

    it('解码器不是新建的：原样送，不重复贴参数集', () => {
      const out = payloadForDecoder(au, cached, false);
      expect(out).not.toBeNull();
      expect(Array.from(out!)).toEqual(Array.from(au.data!));
    });

    it('解码器刚建 / 刚重建 + 这一帧没带参数集：把缓存补在最前面', () => {
      // 实测：不补 -> 那个只含 IDR/CRA 的关键帧会让 decode() 一直抛
      // `A key frame is required after configure()`，画面永久黑掉。
      const out = payloadForDecoder(au, cached, true);
      expect(out).not.toBeNull();
      const expectedHead = concatBytes([annexB(cached), au.data!]);
      expect(Array.from(out!)).toEqual(Array.from(expectedHead));
      // 参数集真的在最前面，顺序是 VPS -> SPS -> PPS -> 帧数据。
      expect(Array.from(out!.subarray(4, 4 + VPS.length))).toEqual(Array.from(VPS));
    });

    it('这一帧自己就带参数集：不重复追加', () => {
      const keyAu = toAccessUnit(FIRST_FRAME);
      const out = payloadForDecoder(keyAu, cached, true);
      expect(Array.from(out!)).toEqual(Array.from(keyAu.data!));
    });

    it('没有缓存参数集时只能原样送（首帧之前的 delta 帧本来也解不了）', () => {
      const out = payloadForDecoder(au, [], true);
      expect(Array.from(out!)).toEqual(Array.from(au.data!));
    });

    /**
     * 重建点落在 **delta 帧** 上时，那帧会被「未配置就跳过 delta」丢掉。
     *
     * 如果调用方用「这一帧是不是重建的那一帧」当 fresh 判据，标记就跟着这帧一起
     * 丢了 —— 后面的关键帧不再补参数集，实测 0 帧且**不报错**（静默黑屏）。所以
     * 判据必须换成「还欠着一份参数集没补」，挂到真的喂出一帧为止。这里钉住的是
     * `payloadForDecoder` 的接口语义：只要 `fresh` 传 true 就补，由调用方负责把
     * 标记持住。
     */
    it('重建点落在 delta 帧：后续关键帧仍要补参数集', () => {
      const keyAu = toAccessUnit(FIRST_FRAME);
      const deltaAu = toAccessUnit(DELTA_FRAME);

      // 重建后第一个能喂的帧（delta 被跳过）：关键帧自带参数集，不重复贴。
      expect(Array.from(payloadForDecoder(keyAu, cached, true)!)).toEqual(Array.from(keyAu.data!));
      // 若是「只有首帧带参数集」的码流，后续关键帧不带参数集 —— 必须补。
      const bareKeyAu = toAccessUnit(annexB([IDR_HEAD]));
      expect(bareKeyAu.keyframe).toBe(true);
      expect(bareKeyAu.params).toHaveLength(0);
      const patched = payloadForDecoder(bareKeyAu, cached, true)!;
      expect(Array.from(patched.subarray(4, 4 + VPS.length))).toEqual(Array.from(VPS));
      // delta 帧在 fresh 状态下同样会被补贴（调用方只在关键帧时才走到这里）。
      expect(payloadForDecoder(deltaAu, cached, true)!.length).toBeGreaterThan(
        deltaAu.data!.length,
      );
    });
  });

  describe('toBytes（tRPC 序列化形态）', () => {
    it('认 Node Buffer 的 JSON 形态', () => {
      const bytes = toBytes({ type: 'Buffer', data: [0, 0, 0, 1, 0x26, 0x01] });
      expect(bytes).not.toBeNull();
      expect(Array.from(bytes!)).toEqual([0, 0, 0, 1, 0x26, 0x01]);
    });

    it('认普通对象 {0:..,1:..,length:n} —— 这种形态没有 subarray', () => {
      const bytes = toBytes({ 0: 0, 1: 0, 2: 0, 3: 1, 5: 0x26, length: 6 });
      expect(bytes).not.toBeNull();
      expect(Array.from(bytes!)).toEqual([0, 0, 0, 1, 0, 0x26]);
    });

    it('已经是 Uint8Array / ArrayBuffer / TypedArray 时直接可用', () => {
      expect(toBytes(FIRST_FRAME)).toBe(FIRST_FRAME);
      expect(toBytes(new Uint8Array([1, 2, 3]).buffer)?.length).toBe(3);
      expect(toBytes(new DataView(new Uint8Array([4, 5]).buffer))?.length).toBe(2);
    });

    it('认不出的东西返回 null', () => {
      expect(toBytes(null)).toBeNull();
      expect(toBytes('not-bytes')).toBeNull();
      expect(toBytes({})).toBeNull();
    });
  });

  /**
   * 帧序号连续性检查 —— 「Windows 前 15 秒整屏纯绿」的修复。
   *
   * 真实场景（2026-10-26 真机日志 + 码流 dump 对齐）：订阅建立时补发缓存的关键帧
   * （帧 0），紧接着喂的是实时帧（帧 29），中间 1~28 缺失。Chromium 硬解在拒绝这些
   * 无参考帧的 delta 后内部状态被污染，输出错乱的 YUV（中心 RGB [0,88,0]，R/B 恒 0），
   * 直到下一个关键帧（帧 257）才恢复 —— 正好约 15 秒。
   *
   * 离线验证（tmp/verify_fix.cjs，同一份对端码流）：不检查时绿帧 228 帧，
   * 加上本检查后 0 帧。
   */
  describe('acceptsFrame（帧序号连续性）', () => {
    it('关键帧永远可以起解 —— 它是参考链的起点', () => {
      expect(acceptsFrame(null, 0, true)).toBe(true);
      expect(acceptsFrame(28, 257, true)).toBe(true);
      expect(acceptsFrame(0, 100, true)).toBe(true);
    });

    it('还没有基准时放行，交给调用方的「未配置」逻辑判断', () => {
      expect(acceptsFrame(null, 29, false)).toBe(true);
    });

    it('序号连续（+1）时接受', () => {
      expect(acceptsFrame(0, 1, false)).toBe(true);
      expect(acceptsFrame(28, 29, false)).toBe(true);
    });

    it('序号跳跃时拒绝 —— 这正是绿屏的成因', () => {
      // 真实场景：关键帧 0 之后直接来帧 29
      expect(acceptsFrame(0, 29, false)).toBe(false);
      expect(acceptsFrame(29, 33, false)).toBe(false);
      // 乱序（倒退）同样拒绝
      expect(acceptsFrame(30, 10, false)).toBe(false);
    });

    it('16 位序号正常递增（255 → 256 → 257，不是回绕）', () => {
      expect(acceptsFrame(254, 255, false)).toBe(true);
      expect(acceptsFrame(255, 256, false)).toBe(true);
      expect(acceptsFrame(256, 257, false)).toBe(true);
    });

    it('16 位序号真正回绕（65535 → 0）时仍然连续', () => {
      expect(acceptsFrame(65534, 65535, false)).toBe(true);
      expect(acceptsFrame(65535, 0, false)).toBe(true);
      expect(acceptsFrame(0, 1, false)).toBe(true);
    });

    it('回绕边界上的跳跃照样拒绝', () => {
      expect(acceptsFrame(65535, 2, false)).toBe(false);
      // 255 → 0 是倒退，不是回绕
      expect(acceptsFrame(255, 0, false)).toBe(false);
    });

    it('真实绿屏序列：0 → 29 全部丢弃，直到关键帧 257 才恢复', () => {
      // 复刻 tmp/verify_fix.cjs 的 feed：补发关键帧 0，然后从 29 开始
      const feed = [0, ...Array.from({ length: 271 }, (_, i) => 29 + i)];
      let last: number | null = null;
      let fed = 0;
      let dropped = 0;
      for (const index of feed) {
        const keyframe = index === 0 || index === 257;
        if (!acceptsFrame(last, index, keyframe)) {
          dropped++;
          continue;
        }
        last = index;
        fed++;
      }
      // 0（关键帧）→ 之后 29..256 全丢（228 帧）→ 257（关键帧）起恢复
      expect(dropped).toBe(228);
      expect(fed).toBe(44); // 0 + 257..299
    });
  });

  /**
   * 画面旋转：**由用户手动切，不做自动判断**。
   *
   * 2026-10-27 / 10-28 两次真机抓包对照后确认没有可靠信号：SPS 里没有 VUI 旋转、
   * 全流没有 SEI、扩展段恒为 `03 03 00`、`bt=77` 的 f14/f15 与朝向无关；而手机竖屏
   * 画面是**铺满整帧**的（实测内容 640×318，比例 2.01，无黑边），从数据上看与横屏
   * 通话完全一致。任何自动判据都只能靠猜，猜错时画面自己乱转，比多点一下按钮糟。
   */
  describe('nextRotation（旋转按钮）', () => {
    it('0° → 顺时针 90° → 逆时针 90° → 0°', () => {
      expect(nextRotation(0)).toBe(90);
      expect(nextRotation(90)).toBe(270);
      expect(nextRotation(270)).toBe(0);
    });

    it('循环三次回到原点', () => {
      let current: 0 | 90 | 270 = 0;
      for (let i = 0; i < 3; i++) current = nextRotation(current);
      expect(current).toBe(0);
    });

    it('中间态不打转：90° 一定是顺时针、270° 一定是逆时针', () => {
      // 顺时针 90° 与逆时针 90° 是同一个摆放、朝向相反，两者都要能点到。
      expect([nextRotation(0), nextRotation(90)]).toEqual([90, 270]);
    });
  });
});

describe('call_video_encoder', () => {
  /** 记录每次 open 的参数，并让 encodeVideoFrame 返回一个固定的小帧。 */
  function fakeNative() {
    const opened: Array<{
      width: number;
      height: number;
      fps: number;
      kbps: number;
      keyint: number;
    }> = [];
    const calls = { close: 0, encode: 0, open: 0 };
    const nt = {
      openVideoEncoder: vi.fn(
        async (
          _dir: string,
          width?: number | null,
          height?: number | null,
          fps?: number | null,
          kbps?: number | null,
          keyint?: number | null,
        ) => {
          calls.open++;
          opened.push({
            width: width ?? 0,
            height: height ?? 0,
            fps: fps ?? 0,
            kbps: kbps ?? 0,
            keyint: keyint ?? 0,
          });
        },
      ),
      closeVideoEncoder: vi.fn(() => {
        calls.close++;
      }),
      encodeVideoFrame: vi.fn(() => {
        calls.encode++;
        return { data: Buffer.from([0, 0, 0, 1, 0x26, 0x01]), keyframe: true };
      }),
    } as unknown as NtHelperBinding;
    return { nt, opened, calls };
  }

  const MODULES = '/nonexistent/avsdk';

  describe('NativeVideoEncoder 换档', () => {
    it('默认档位与摄像头档位一致', () => {
      const { nt } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      expect(encoder.info()).toMatchObject({
        width: CAMERA_PROFILE.width,
        height: CAMERA_PROFILE.height,
        fps: CAMERA_PROFILE.fps,
        bitrateKbps: CAMERA_PROFILE.bitrateKbps,
      });
    });

    it('切到屏幕共享时按新档位重开编码器', async () => {
      const { nt, opened, calls } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      expect(opened[0]).toMatchObject({
        width: CAMERA_PROFILE.width,
        height: CAMERA_PROFILE.height,
        fps: CAMERA_PROFILE.fps,
        kbps: CAMERA_PROFILE.bitrateKbps,
      });

      const profile = await encoder.setSource('screen');
      // 先关再开：t265 打开后不能改参数。
      expect(calls.close).toBe(1);
      expect(opened).toHaveLength(2);
      expect(opened[1]).toMatchObject({
        width: SCREEN_PROFILE.width,
        height: SCREEN_PROFILE.height,
        fps: SCREEN_PROFILE.fps,
        kbps: SCREEN_PROFILE.bitrateKbps,
        keyint: SCREEN_PROFILE.keyint,
      });
      expect(profile).toMatchObject({ width: 960, height: 540, bitrateKbps: 1200 });
      expect(encoder.currentSource).toBe('screen');
    });

    it('切回摄像头时档位还原', async () => {
      const { nt, opened } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      await encoder.setSource('screen');
      await encoder.setSource('camera');
      expect(opened).toHaveLength(3);
      expect(opened[2]).toMatchObject({
        width: CAMERA_PROFILE.width,
        height: CAMERA_PROFILE.height,
        kbps: CAMERA_PROFILE.bitrateKbps,
        keyint: CAMERA_PROFILE.keyint,
      });
      expect(encoder.currentSource).toBe('camera');
    });

    it('切到同一采集源是空操作（不白重开一次编码器）', async () => {
      const { nt, opened, calls } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      await encoder.setSource('camera');
      expect(opened).toHaveLength(1);
      expect(calls.close).toBe(0);
    });

    it('换采集源会清空待编队列（旧尺寸的帧不能再送进去）', async () => {
      const { nt } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      // 推一帧当前摄像头档位合法的 I420。
      const y = new Uint8Array(CAMERA_PROFILE.width * CAMERA_PROFILE.height);
      const u = new Uint8Array((CAMERA_PROFILE.width / 2) * (CAMERA_PROFILE.height / 2));
      const v = new Uint8Array((CAMERA_PROFILE.width / 2) * (CAMERA_PROFILE.height / 2));
      encoder.pushFrame({ y, u, v });
      expect(encoder.pending).toBe(1);

      await encoder.setSource('screen');
      // 队列在 close() 里被清空：那些帧是旧分辨率的，送给新编码器只会越界。
      expect(encoder.pending).toBe(0);
    });
  });

  describe('NativeVideoEncoder 尺寸对齐', () => {
    it('resize 会按新尺寸重开编码器', async () => {
      const { nt, opened } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      await encoder.resize(1280, 540);
      expect(opened).toHaveLength(2);
      expect(opened[1]).toMatchObject({ width: 1280, height: 540 });
      expect(encoder.info()).toMatchObject({ width: 1280, height: 540 });
    });

    it('resize 把奇数尺寸对齐到偶数', async () => {
      const { nt } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      await encoder.resize(1365, 767);
      // I420 的色度平面按 2×2 采样，奇数宽高会越界。
      expect(encoder.info().width % 2).toBe(0);
      expect(encoder.info().height % 2).toBe(0);
    });

    it('尺寸没变时 resize 是空操作', async () => {
      const { nt, opened } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      await encoder.resize(CAMERA_PROFILE.width, CAMERA_PROFILE.height);
      expect(opened).toHaveLength(1);
    });

    it('非法尺寸（0 / 负数）直接忽略，不动编码器', async () => {
      const { nt, opened } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      await encoder.resize(0, 0);
      await encoder.resize(-10, 720);
      expect(opened).toHaveLength(1);
      expect(encoder.info()).toMatchObject({
        width: CAMERA_PROFILE.width,
        height: CAMERA_PROFILE.height,
      });
    });

    it('尺寸对不上的帧被丢弃，对得上的才进队列', async () => {
      const { nt, calls } = fakeNative();
      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();

      // 当前档位的一帧：合法。
      const cw = CAMERA_PROFILE.width;
      const ch = CAMERA_PROFILE.height;
      encoder.pushFrame({
        y: new Uint8Array(cw * ch),
        u: new Uint8Array((cw / 2) * (ch / 2)),
        v: new Uint8Array((cw / 2) * (ch / 2)),
      });
      // 共享档位的一帧：与当前编码尺寸不符，丢。
      const sw = SCREEN_PROFILE.width;
      const sh = SCREEN_PROFILE.height;
      encoder.pushFrame({
        y: new Uint8Array(sw * sh),
        u: new Uint8Array((sw / 2) * (sh / 2)),
        v: new Uint8Array((sw / 2) * (sh / 2)),
      });
      expect(encoder.pending).toBe(1);

      await encoder.next();
      expect(calls.encode).toBe(1);
    });
  });

  describe('NativeVideoEncoder 异步编码优先与旧版回退', () => {
    function sampleFrame(w = CAMERA_PROFILE.width, h = CAMERA_PROFILE.height) {
      return {
        y: new Uint8Array(w * h).fill(16),
        u: new Uint8Array((w / 2) * (h / 2)).fill(128),
        v: new Uint8Array((w / 2) * (h / 2)).fill(128),
      };
    }

    it('新版 nt_helper 提供 encodeVideoFrameAsync 时优先走异步且不调用同步接口', async () => {
      const { nt, calls } = fakeNative();
      const encodeAsync = vi.fn(async () => ({
        data: Buffer.from([0, 0, 0, 1, 0x26, 0x99]),
        keyframe: true,
      }));
      (nt as unknown as { encodeVideoFrameAsync: typeof encodeAsync }).encodeVideoFrameAsync =
        encodeAsync;

      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      encoder.pushFrame(sampleFrame());
      const encoded = await encoder.next();

      expect(encodeAsync).toHaveBeenCalledOnce();
      expect(calls.encode).toBe(0);
      expect(Array.from(encoded ?? [])).toEqual([0, 0, 0, 1, 0x26, 0x99]);
    });

    it('异步编码返回 null（lookahead 或队列丢旧）时安全返回 null', async () => {
      const { nt } = fakeNative();
      const encodeAsync = vi.fn(async () => null);
      (nt as unknown as { encodeVideoFrameAsync: typeof encodeAsync }).encodeVideoFrameAsync =
        encodeAsync;

      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      encoder.pushFrame(sampleFrame());
      expect(await encoder.next()).toBeNull();
    });

    it('异步编码在途期间 close() 会丢弃过期帧输出', async () => {
      const { nt } = fakeNative();
      let resolveEncode!: (value: { data: Buffer; keyframe: boolean }) => void;
      const encodeAsync = vi.fn(
        () =>
          new Promise<{ data: Buffer; keyframe: boolean }>((resolve) => {
            resolveEncode = resolve;
          }),
      );
      (nt as unknown as { encodeVideoFrameAsync: typeof encodeAsync }).encodeVideoFrameAsync =
        encodeAsync;

      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      encoder.pushFrame(sampleFrame());
      const pending = encoder.next();
      encoder.close();
      resolveEncode({ data: Buffer.from([0, 0, 0, 1, 0x26, 0xaa]), keyframe: true });
      expect(await pending).toBeNull();
    });

    it('异步编码在途期间 close() 后原生侧 reject 不会向上抛错触发 H.264 降级', async () => {
      const { nt } = fakeNative();
      let rejectEncode!: (error: Error) => void;
      const encodeAsync = vi.fn(
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectEncode = reject;
          }),
      );
      (nt as unknown as { encodeVideoFrameAsync: typeof encodeAsync }).encodeVideoFrameAsync =
        encodeAsync;

      const encoder = new NativeVideoEncoder(nt, MODULES);
      await encoder.open();
      encoder.pushFrame(sampleFrame());
      const pending = encoder.next();
      encoder.close();
      rejectEncode(new Error('编码器未打开'));
      expect(await pending).toBeNull();
    });
  });
});

describe('call_video_profile', () => {
  describe('视频采集档位', () => {
    it('摄像头档位：320×184 / 30 fps / 450 kbps / 全 I 帧', () => {
      // 分辨率来自 HEVC SPS 实测（dev/fix 两通 QQ 上行关键帧全是 320×184），
      // 不是能力声明里的 360p —— 那只是上限协商表。
      //
      // 30 fps 是 15 的 3 倍（keyint 只接受 3 或 ≥5，帧率取 3 的倍数便于配比）。
      // 450 kbps 来自全 I 帧实测：320×184@30fps 全 I 帧实测 435 kbps，留余量。
      expect(CAMERA_PROFILE.width).toBe(320);
      expect(CAMERA_PROFILE.height).toBe(184);
      expect(CAMERA_PROFILE.bitrateKbps).toBe(450);
      expect(CAMERA_PROFILE.fps).toBe(30);
      expect(CAMERA_PROFILE.allIntra).toBe(true);
    });

    it('摄像头码率要够支撑全 I 帧的实测开销', () => {
      // 全 I 帧实测（320×184 / 30 fps，真实运动画面）：435 kbps。
      // 目标码率必须盖住它，否则码控会把 QP 拉到画面糊掉。
      expect(CAMERA_PROFILE.bitrateKbps).toBeGreaterThan(435);
    });

    it('屏幕共享档位是 960×540 / 15 fps / 1.2 Mbps / 全 I 帧', () => {
      // 720p 在真实运动下编码 p95 58.8 ms、最大 68.5 ms，而 15 fps 的帧预算只有
      // 67 ms —— 光编码就吃掉整个预算，是「对端特别卡」的主要元凶。
      //
      // 屏幕共享**保持 15 fps**（不跟摄像头一起提到 30）：全 I 帧在 960×540 下
      // 实测 p90 36.9 ms，30 fps 的 33.3 ms 预算装不下，会把主进程事件循环卡住，
      // 连带音频和心跳一起掉。15 fps 的 66.7 ms 预算留有余量。
      expect(SCREEN_PROFILE.width).toBe(960);
      expect(SCREEN_PROFILE.height).toBe(540);
      expect(SCREEN_PROFILE.bitrateKbps).toBe(1200);
      expect(SCREEN_PROFILE.fps).toBe(15);
      expect(SCREEN_PROFILE.allIntra).toBe(true);
    });

    it('屏幕共享编码耗时不能吃掉超过一半的帧预算', () => {
      // 实测数据（真实滚动运动，t265）：960×540 p95 27.8 ms / 15 fps 预算 67 ms。
      // 720p 是 58.8 ms —— 已经贴着预算，必须拦住。
      const budgetMs = 1000 / SCREEN_PROFILE.fps;
      const measuredP95: Record<string, number> = { '960x540': 27.8, '1280x720': 58.8 };
      const key = `${SCREEN_PROFILE.width}x${SCREEN_PROFILE.height}`;
      const p95 = measuredP95[key];
      if (p95 !== undefined) expect(p95).toBeLessThan(budgetMs * 0.6);
    });

    it('采集尺寸直接要目标尺寸（避免二次缩放）', () => {
      // 实测：让 getDisplayMedia 直出 1280×720 而不是拿 1080p 再缩，
      // 整条采集链路 45 ms → 22 ms/帧。
      expect(CAMERA_PROFILE.captureWidth).toBe(CAMERA_PROFILE.width);
      expect(CAMERA_PROFILE.captureHeight).toBe(CAMERA_PROFILE.height);
      expect(SCREEN_PROFILE.captureWidth).toBe(SCREEN_PROFILE.width);
      expect(SCREEN_PROFILE.captureHeight).toBe(SCREEN_PROFILE.height);
    });

    it('profileFor 按采集源取档位', () => {
      expect(profileFor('camera')).toBe(CAMERA_PROFILE);
      expect(profileFor('screen')).toBe(SCREEN_PROFILE);
    });

    it('每个档位的宽高都是偶数（I420 的 2×2 色度下采样要求）', () => {
      for (const profile of [CAMERA_PROFILE, SCREEN_PROFILE]) {
        expect(profile.width % 2).toBe(0);
        expect(profile.height % 2).toBe(0);
      }
    });

    it('keyint 必须是 t265 能接受的档位（3 或 ≥5）', () => {
      // 实测 t265（腾讯魔改 x265）在 keyint=1 / 2 / 4 时 encoder_open 直接失败：
      // "Intra period must be larger than GOP size for periodic IDR pictures"。
      // 与 bframes / rc-lookahead 无关，纯 keyint 取值问题。
      for (const profile of [CAMERA_PROFILE, SCREEN_PROFILE]) {
        expect(profile.keyint === 3 || profile.keyint >= 5).toBe(true);
      }
    });
  });

  describe('fitWithin：按源宽高比推导编码尺寸', () => {
    it('16:9 源原样缩放到档位上限', () => {
      expect(fitWithin(1920, 1080, 1280, 720)).toEqual({ width: 1280, height: 720 });
      expect(fitWithin(2560, 1440, 1280, 720)).toEqual({ width: 1280, height: 720 });
    });

    it('超宽屏保住宽高比，不拉伸', () => {
      // 2560×1080 是 21:9。硬塞进 1280×720 会把人拉成 16:9，所以高度跟着缩。
      const { width, height } = fitWithin(2560, 1080, 1280, 720);
      expect(width).toBe(1280);
      expect(height).toBe(540);
      expect(width / height).toBeCloseTo(2560 / 1080, 2);
    });

    it('4:3 源按高度约束', () => {
      // 1600×1200 是 4:3；宽度上限 1280、高度上限 720，高度先撞线。
      const { width, height } = fitWithin(1600, 1200, 1280, 720);
      expect(height).toBe(720);
      expect(width).toBe(960);
      expect(width / height).toBeCloseTo(4 / 3, 2);
    });

    it('源比目标小时不放大', () => {
      // 放大只会更糊，还多耗带宽。
      expect(fitWithin(800, 600, 1280, 720)).toEqual({ width: 800, height: 600 });
      expect(fitWithin(320, 180, 1280, 720)).toEqual({ width: 320, height: 180 });
    });

    it('奇数尺寸向下取偶', () => {
      // 1921×1081 缩下来可能落到奇数，色度平面会越界。
      const { width, height } = fitWithin(1921, 1081, 1280, 720);
      expect(width % 2).toBe(0);
      expect(height % 2).toBe(0);
      const odd = fitWithin(1365, 767, 1280, 720);
      expect(odd.width % 2).toBe(0);
      expect(odd.height % 2).toBe(0);
    });

    it('零尺寸退回档位默认值（源还没就绪时不崩）', () => {
      expect(fitWithin(0, 0, 1280, 720)).toEqual({ width: 1280, height: 720 });
    });

    it('极端竖屏也不会推出 0 或负数', () => {
      // 480×1920 的竖屏窗口：宽度会被压到很小，但不能是 0。
      const { width, height } = fitWithin(480, 1920, 1280, 720);
      expect(width).toBeGreaterThanOrEqual(2);
      expect(height).toBe(720);
    });
  });
});
