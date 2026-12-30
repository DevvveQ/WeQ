// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rgbaToI420 } from '../src/renderer/src/lib/i420';
import { rgbaToI420 as reExportedRgbaToI420 } from '../src/renderer/src/hooks/useVideoCapture';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('rgbaToI420 转换', () => {
  it('导出兼容原路径，且输出平面尺寸与 BT.601 像素值正确', () => {
    expect(reExportedRgbaToI420).toBe(rgbaToI420);

    // 4x2 纯白 RGBA（255, 255, 255, 255）-> Y≈255, U=128, V=128
    const white = new Uint8ClampedArray(4 * 2 * 4).fill(255);
    const outWhite = rgbaToI420(white, 4, 2);
    expect(outWhite.y.length).toBe(8);
    expect(outWhite.u.length).toBe(2);
    expect(outWhite.v.length).toBe(2);
    expect(Array.from(outWhite.y)).toEqual(new Array(8).fill(255));
    expect(Array.from(outWhite.u)).toEqual([128, 128]);
    expect(Array.from(outWhite.v)).toEqual([128, 128]);

    // 2x2 纯黑 -> Y=0, U=128, V=128
    const black = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
    const outBlack = rgbaToI420(black, 2, 2);
    expect(Array.from(outBlack.y)).toEqual([0, 0, 0, 0]);
    expect(Array.from(outBlack.u)).toEqual([128]);
    expect(Array.from(outBlack.v)).toEqual([128]);

    // 2x2 纯红（255, 0, 0）-> Y=77, U=85, V=255
    const red = new Uint8ClampedArray([
      255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
    ]);
    const outRed = rgbaToI420(red, 2, 2);
    expect(Array.from(outRed.y)).toEqual([77, 77, 77, 77]);
    expect(outRed.u[0]).toBe(85);
    expect(outRed.v[0]).toBe(255);
  });
});

describe('videoCapture.worker 离线行为', () => {
  it('处理 i420、i420-rgba 与 scale-dual 并在 finally 中释放传入帧', async () => {
    const posted: Array<{ message: unknown; transfer: unknown[] }> = [];
    const fakeSelf = {
      onmessage: null as null | ((event: { data: unknown }) => void),
      postMessage(message: unknown, transfer: unknown[] = []) {
        posted.push({ message, transfer });
      },
    };

    const drawCalls: unknown[][] = [];
    class FakeOffscreenCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return {
          fillStyle: '',
          fillRect: vi.fn(),
          drawImage: (...args: unknown[]) => drawCalls.push(args),
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(w * h * 4).fill(255),
          }),
        };
      }
    }

    class FakeVideoFrame {
      readonly source: unknown;
      readonly timestamp: number;
      closed = false;
      constructor(source: unknown, init?: { timestamp?: number }) {
        this.source = source;
        this.timestamp = init?.timestamp ?? 0;
      }
      close() {
        this.closed = true;
      }
    }

    vi.stubGlobal('self', fakeSelf);
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
    vi.stubGlobal('VideoFrame', FakeVideoFrame);

    vi.resetModules();
    await import('../src/renderer/src/lib/videoCapture.worker');
    expect(typeof fakeSelf.onmessage).toBe('function');

    // 1. i420 + 裁剪路径：必须释放输入 VideoFrame 并转移 3 个平面缓冲。
    const inputFrame = { displayWidth: 640, displayHeight: 360, close: vi.fn() };
    fakeSelf.onmessage!({
      data: {
        type: 'i420',
        captureId: 'cap-1',
        width: 4,
        height: 2,
        crop: { sx: 10, sy: 0, sw: 480, sh: 360 },
        frame: inputFrame,
      },
    });
    expect(inputFrame.close).toHaveBeenCalledOnce();
    expect(drawCalls[0]).toEqual([inputFrame, 10, 0, 480, 360, 0, 0, 4, 2]);
    expect(posted).toHaveLength(1);
    const i420Msg = posted[0]!.message as {
      type: string;
      captureId: string;
      y: Uint8Array;
      u: Uint8Array;
      v: Uint8Array;
    };
    expect(i420Msg.type).toBe('i420');
    expect(i420Msg.captureId).toBe('cap-1');
    expect(posted[0]!.transfer).toHaveLength(3);

    // 2. i420-rgba 路径。
    fakeSelf.onmessage!({
      data: {
        type: 'i420-rgba',
        captureId: 'cap-rgba',
        width: 2,
        height: 2,
        rgba: new Uint8ClampedArray(16).fill(0),
      },
    });
    expect(posted).toHaveLength(2);
    expect((posted[1]!.message as { captureId: string }).captureId).toBe('cap-rgba');

    // 3. scale-dual 路径：关闭输入帧并转移主/辅两路 VideoFrame。
    const dualInput = { displayWidth: 1280, displayHeight: 720, close: vi.fn() };
    fakeSelf.onmessage!({
      data: {
        type: 'scale-dual',
        timestamp: 12345,
        keyFrame: true,
        primary: { width: 640, height: 360 },
        secondary: { width: 192, height: 144 },
        frame: dualInput,
      },
    });
    expect(dualInput.close).toHaveBeenCalledOnce();
    expect(posted).toHaveLength(3);
    const dualMsg = posted[2]!.message as {
      type: string;
      timestamp: number;
      keyFrame: boolean;
      primary: FakeVideoFrame;
      secondary: FakeVideoFrame;
    };
    expect(dualMsg.type).toBe('scale-dual');
    expect(dualMsg.timestamp).toBe(12345);
    expect(dualMsg.keyFrame).toBe(true);
    expect(posted[2]!.transfer).toEqual([dualMsg.primary, dualMsg.secondary]);

    // 4. scale-dual 中第二个 VideoFrame 构造抛错时，必须关闭已创建的 primaryFrame 和输入帧，防止 GPU 句柄泄漏。
    const createdFrames: FakeVideoFrame[] = [];
    let constructCount = 0;
    vi.stubGlobal(
      'VideoFrame',
      class extends FakeVideoFrame {
        constructor(source: unknown, init?: { timestamp?: number }) {
          super(source, init);
          constructCount++;
          if (constructCount === 2) throw new Error('secondary VideoFrame alloc failed');
          createdFrames.push(this);
        }
      },
    );
    const failingInput = { displayWidth: 1280, displayHeight: 720, close: vi.fn() };
    fakeSelf.onmessage!({
      data: {
        type: 'scale-dual',
        timestamp: 99999,
        keyFrame: false,
        primary: { width: 640, height: 360 },
        secondary: { width: 192, height: 144 },
        frame: failingInput,
      },
    });
    expect(failingInput.close).toHaveBeenCalledOnce();
    expect(createdFrames).toHaveLength(1);
    expect(createdFrames[0]!.closed).toBe(true);
    expect(posted[3]!.message).toEqual({
      type: 'error',
      message: 'secondary VideoFrame alloc failed',
    });
  });
});
