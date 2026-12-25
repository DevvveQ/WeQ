// @vitest-environment node
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import type { NtHelperBinding } from '@weq/native';
import type { Platform } from '@weq/platform';
import {
  AUDIO_STX,
  CallEvent,
  GcsBodyType,
  VIDEO_CTRL_SUB_TYPE,
  VideoFrameAssembler,
  VideoSubType,
  buildGcsHead,
  buildGcsPacket,
  parseGcsPacket,
  parseVideoPacket,
  pbBytes,
  pbGetVarint,
  pbVarint,
} from '@weqbot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallManager } from '../src/main/call';
import { WebVideoEncoder } from '../src/main/call_video_encoder';

const SELF_UIN = 10001;
const PEER_UIN = 10002;
const ROOM_ID = 777n;
const SERVER = { ip: '192.0.2.1', port: 8000, type: 1 };
const IPV6_SERVER = { ip: '2001:db8::1', port: 8000, type: 2 };

vi.mock('@weq/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@weq/service')>()),
  protocolSignaling: () => ({
    start: async ({ peerUid }: { peerUid: string }) => ({
      room: {
        roomId: ROOM_ID,
        sessionId: 88n,
        relationId: 1,
        authKey: new Uint8Array(80).fill(1),
        servers: peerUid === 'u_ipv4_fallback' ? [IPV6_SERVER, SERVER] : [SERVER],
      },
      authToken: 1234,
    }),
    end: async () => {},
  }),
}));

class OfflineSocket extends EventEmitter {
  readonly sent: Uint8Array[] = [];

  bind(_port: number, callback: () => void): void {
    callback();
  }

  address() {
    return { address: '::', port: 51348 };
  }

  send(
    data: Uint8Array,
    _offset: number,
    _length: number,
    _port: number,
    _address: string,
    _callback: (error: Error) => void,
  ): void {
    this.sent.push(data);
  }

  close(): void {
    this.removeAllListeners();
  }

  deliver(bodyType: number, body: Uint8Array): void {
    const head = buildGcsHead({
      roomId: ROOM_ID,
      selfUin: SELF_UIN,
      sessionTs: 999,
      typeId: bodyType,
      bodyType,
    });
    this.emit('message', buildGcsPacket(head, body), { address: SERVER.ip, port: SERVER.port });
  }

  media(subType: number): Uint8Array[] {
    return this.sent.filter((packet) => packet[0] === AUDIO_STX && packet[3] === subType);
  }
}

const callParams = {
  pid: 1,
  selfUin: String(SELF_UIN),
  selfUid: 'u_self',
  peerUin: String(PEER_UIN),
  peerUid: 'u_peer',
};
const keyframe = Uint8Array.from([
  0,
  0,
  0,
  1,
  0x67,
  0x64,
  0,
  0x1f,
  0,
  0,
  0,
  1,
  0x68,
  0x80,
  0,
  0,
  0,
  1,
  0x65,
  ...new Array(2200).fill(0x81),
]);
const followingFrame = Uint8Array.from([0, 0, 0, 1, 0x41, ...new Array(2200).fill(0x81)]);
let activeManager: CallManager | undefined;

function setup() {
  vi.useFakeTimers();
  const open = vi.spyOn(WebVideoEncoder.prototype, 'open');
  const close = vi.spyOn(WebVideoEncoder.prototype, 'close');
  const control = new OfflineSocket();
  const createSocket = vi
    .spyOn(dgram, 'createSocket')
    .mockImplementation(() => new OfflineSocket() as unknown as dgram.Socket);
  const nt = {
    openCallCodec: vi.fn(async () => {}),
    closeCallCodec: vi.fn(),
    encodeCallFrame: vi.fn(() => Buffer.from([1])),
    openVideoEncoder: vi.fn(async () => {}),
    encodeVideoFrame: vi.fn(() => ({
      data: Buffer.from([0, 0, 0, 1, 0x26, 1, 1]),
      keyframe: true,
    })),
    closeVideoEncoder: vi.fn(),
  };
  const platform = { qqWrapperNodePath: () => '/fixture/qq/wrapper.node' } as Platform;
  const manager = new CallManager(nt as unknown as NtHelperBinding, platform);
  activeManager = manager;

  async function connect(media: 'audio' | 'video' = 'audio') {
    createSocket.mockReturnValueOnce(control as unknown as dgram.Socket);
    await manager.start({ ...callParams, media });
    control.deliver(GcsBodyType.authRsp, pbVarint(1, 1));
    const peer = new Uint8Array([...pbVarint(1, PEER_UIN), ...pbVarint(3, CallEvent.dataChange)]);
    control.deliver(
      GcsBodyType.notifyPush,
      new Uint8Array([...pbVarint(1, 1), ...pbBytes(2, peer)]),
    );
    expect(manager.current()?.state).toBe('connected');
  }

  function pushFrame(
    data: Uint8Array,
    key: boolean,
    captureId = manager.current()?.videoCaptureId ?? '',
  ) {
    return manager.pushEncodedVideoFrame(data, key, captureId);
  }

  return { nt, manager, open, close, control, createSocket, connect, pushFrame };
}

afterEach(async () => {
  try {
    await activeManager?.hangup();
  } finally {
    activeManager = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('桌面套接字通报 IPv6 不可达后，无需推进定时器即可向 IPv4 发送认证', async () => {
  const { manager, control, createSocket } = setup();
  createSocket.mockReturnValueOnce(control as unknown as dgram.Socket);
  const send = vi.spyOn(control, 'send');
  await manager.start({ ...callParams, peerUid: 'u_ipv4_fallback' });

  const auth = () =>
    send.mock.calls.filter(([packet]) => parseGcsPacket(packet)?.bodyType === GcsBodyType.authReq);
  expect(auth().map(([, , , , address]) => address)).toEqual([IPV6_SERVER.ip, IPV6_SERVER.ip]);
  const unavailable = Object.assign(new Error('send ENETUNREACH'), { code: 'ENETUNREACH' });
  for (const [, , , , , callback] of auth()) callback(unavailable);
  expect(auth().map(([, , , , address]) => address)).toEqual([
    IPV6_SERVER.ip,
    IPV6_SERVER.ip,
    `::ffff:${SERVER.ip}`,
    `::ffff:${SERVER.ip}`,
  ]);
});

describe('私聊摄像头发送', () => {
  it('语音接通后首次开启，编码器就绪再发控制包和连续视频帧', async () => {
    const { manager, open, close, control, connect, pushFrame } = setup();
    await connect();
    expect(open).not.toHaveBeenCalled();

    const ready = Promise.withResolvers<void>();
    open.mockReturnValueOnce(ready.promise);
    const opening = manager.setCamera(true);
    expect(manager.current()?.videoSending).toBe(false);
    expect(control.media(VIDEO_CTRL_SUB_TYPE)).toHaveLength(0);
    expect(pushFrame(keyframe, true)).toBe(false);

    ready.resolve();
    await expect(opening).resolves.toBe(true);
    const { width, height, fps } = { width: 320, height: 240, fps: 10 };
    expect(manager.current()).toMatchObject({
      videoSending: true,
      videoProfile: { width, height, fps },
    });
    expect(control.media(VIDEO_CTRL_SUB_TYPE)).toHaveLength(2);

    expect(pushFrame(followingFrame, false)).toBe(false);
    expect(pushFrame(keyframe, true)).toBe(true);
    expect(pushFrame(followingFrame, false)).toBe(true);
    expect(pushFrame(followingFrame, false)).toBe(true);
    expect(pushFrame(followingFrame, false)).toBe(true);
    expect(pushFrame(followingFrame, false)).toBe(true);
    const assembler = new VideoFrameAssembler();
    const frames = control.media(VideoSubType.max).flatMap((packet) => {
      const parsed = parseVideoPacket(packet);
      const frame = parsed && assembler.push(parsed, 0);
      return frame ? [frame] : [];
    });
    expect(frames).toHaveLength(5);
    expect(frames.map((frame) => frame.isKeyframe)).toEqual([true, false, false, false, false]);
    expect(frames.map(({ gidx, fidx }) => [gidx, fidx])).toEqual([
      [0, 1],
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 1],
    ]);
    expect(frames.map((frame) => frame.frameData[1])).toEqual([0, 0, 0, 0, 3]);
    expect(frames.every((frame) => frame.frameData[3] === 5)).toBe(true);
    expect(frames[0]!.frameData.subarray(20, 20 + keyframe.length)).toEqual(keyframe);
    expect(frames[1]!.frameData.subarray(20, 20 + followingFrame.length)).toEqual(followingFrame);
    const packets = control.media(VideoSubType.max);
    expect(packets.some((packet) => packet[4] === 2 && packet[19] === 0)).toBe(true);
    expect(packets.some((packet) => packet[4] === 3 && packet[19] === 1)).toBe(true);

    const oldCaptureId = manager.current()!.videoCaptureId;
    await manager.setCamera(false);
    await manager.setCamera(true);
    expect(pushFrame(keyframe, true, oldCaptureId)).toBe(false);
    expect(pushFrame(followingFrame, false)).toBe(false);
    expect(pushFrame(keyframe, true)).toBe(true);
    expect(parseVideoPacket(control.media(VideoSubType.max).at(-1)!)?.rtp.fidx).toBe(2);
    expect(open).toHaveBeenCalledTimes(1);
    await manager.hangup();
    expect(close).toHaveBeenCalled();
  });

  it('编码器打开失败时保持通话和摄像头关闭，随后可以重试', async () => {
    const { manager, open, control, connect } = setup();
    await connect();
    open.mockRejectedValueOnce(new Error('测试初始化失败'));
    await expect(manager.setCamera(true)).rejects.toThrow('测试初始化失败');
    expect(manager.current()).toMatchObject({ state: 'connected', videoSending: false });
    expect(control.media(VIDEO_CTRL_SUB_TYPE)).toHaveLength(0);
    await expect(manager.setCamera(true)).resolves.toBe(true);
    expect(manager.current()?.videoSending).toBe(true);
  });

  it('并发请求复用一次初始化，关闭可以取消尚未完成的开启', async () => {
    const { manager, open, close, control, connect } = setup();
    await connect();
    const ready = Promise.withResolvers<void>();
    open.mockReturnValueOnce(ready.promise);
    const first = manager.setCamera(true);
    const second = manager.setCamera(true);
    expect(open).toHaveBeenCalledTimes(1);
    await manager.setCamera(false);
    ready.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(manager.current()?.videoSending).toBe(false);
    expect(control.media(VIDEO_CTRL_SUB_TYPE)).toHaveLength(0);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(manager.setCamera(true)).resolves.toBe(true);
  });

  it('挂断后清理迟到的编码器，清理完成后可以发起新通话', async () => {
    const { manager, open, close, control, connect } = setup();
    await connect();
    const ready = Promise.withResolvers<void>();
    open.mockReturnValueOnce(ready.promise);
    const opening = manager.setCamera(true);
    await manager.hangup();
    expect(manager.current()).toBeNull();
    expect(manager.busy).toBe(true);
    await expect(manager.start(callParams)).rejects.toThrow('当前已有通话');
    ready.resolve();
    await expect(opening).resolves.toBe(false);
    expect(manager.busy).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(control.media(VIDEO_CTRL_SUB_TYPE)).toHaveLength(0);
    await connect();
    expect(manager.current()?.videoSending).toBe(false);
  });

  it('直接视频仍在拨号时打开编码器，接通后自动发送', async () => {
    const { manager, open, control, connect, pushFrame } = setup();
    await connect('video');
    expect(open).toHaveBeenCalledTimes(1);
    expect(manager.current()?.videoSending).toBe(true);
    expect(pushFrame(keyframe, true)).toBe(true);
    expect(control.media(VideoSubType.max).length).toBeGreaterThan(0);
  });
});

function mockElectron() {
  vi.stubGlobal(
    'process',
    Object.create(process, { versions: { value: { ...process.versions, electron: 'test' } } }),
  );
}

function videoConfig(id: number) {
  return pbBytes(
    2,
    pbBytes(
      1,
      new Uint8Array([
        ...pbVarint(1, id),
        ...pbVarint(2, 240),
        ...pbVarint(3, 320),
        ...pbVarint(4, id === 6 ? 8 : 10),
        ...pbVarint(5, 130),
      ]),
    ),
  );
}

it('按 bt=19 切换 T265 和 H.264，按周期报告实际发送的格式', async () => {
  mockElectron();
  const { nt, manager, control, connect, pushFrame } = setup();
  await connect('video');
  const old = manager.current()!.videoCaptureId;
  control.deliver(19, videoConfig(6));
  control.deliver(19, videoConfig(6));
  await vi.advanceTimersByTimeAsync(1);
  expect(nt.openVideoEncoder).toHaveBeenCalledTimes(1);
  expect(manager.current()?.videoProfile).toMatchObject({
    codec: 'hevc',
    fps: 8,
    bitrateKbps: 130,
  });
  expect(pushFrame(keyframe, true, old)).toBe(false);
  const id = manager.current()!.videoCaptureId;
  expect(
    manager.pushVideoFrame(new Uint8Array(76800), new Uint8Array(19200), new Uint8Array(19200), id),
  ).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  const reports = () =>
    control.sent.map((p) => parseGcsPacket(p)).filter((p) => p?.bodyType === 15);
  const format = () => [61, 62].map((n) => pbGetVarint(reports().at(-1)!.body, n));
  expect(format()).toEqual([6, 240 * 65536 + 320]);
  control.deliver(19, videoConfig(88));
  control.deliver(19, Uint8Array.of(18, 6, 1));
  expect(manager.current()?.videoCaptureId).toBe(id);
  control.deliver(19, videoConfig(5));
  expect(nt.closeVideoEncoder).toHaveBeenCalledTimes(1);
  expect(manager.current()?.videoProfile).toMatchObject({
    codec: 'h264',
    fps: 10,
    bitrateKbps: 130,
  });
  expect(pushFrame(followingFrame, false)).toBe(false);
  expect(pushFrame(keyframe, true, id)).toBe(false);
  expect(pushFrame(keyframe, true)).toBe(true);
  const frames = control
    .media(VideoSubType.max)
    .map((p) => parseVideoPacket(p)!)
    .filter((p) => p.rtp.pkgIdx === 0);
  expect(frames.map((p) => [p.rtp.gidx, p.rtp.fidx, p.payload[3]])).toEqual([
    [0, 1, 6],
    [0, 2, 5],
  ]);
  expect(control.sent.filter((p) => parseGcsPacket(p)?.bodyType === 20)).toHaveLength(5);
  await vi.advanceTimersByTimeAsync(2000);
  expect(format()).toEqual([5, 240 * 65536 + 320]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(format()).toEqual([0, 0]);
});

it('T265 不可用时仍发送并上报 H.264', async () => {
  mockElectron();
  const { nt, control, connect, pushFrame } = setup();
  nt.openVideoEncoder.mockRejectedValueOnce(new Error('不可用'));
  await connect('video');
  control.deliver(19, videoConfig(6));
  await vi.advanceTimersByTimeAsync(1);
  expect(pushFrame(keyframe, true)).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  const report = control.sent.map((p) => parseGcsPacket(p)).find((p) => p?.bodyType === 15);
  expect(pbGetVarint(report!.body, 61)).toBe(5);
});

it('T265 打开期间改回 H.264，迟到的打开结果立即释放', async () => {
  mockElectron();
  const { nt, manager, control, connect, pushFrame } = setup();
  const pending = Promise.withResolvers<void>();
  nt.openVideoEncoder.mockReturnValueOnce(pending.promise);
  await connect('video');
  const captureId = manager.current()?.videoCaptureId;
  control.deliver(19, videoConfig(6));
  control.deliver(19, videoConfig(5));
  const adjusted = manager.current()?.videoCaptureId;
  expect(adjusted).not.toBe(captureId);
  expect(manager.current()?.videoProfile).toMatchObject({
    codec: 'h264',
    fps: 10,
    bitrateKbps: 130,
  });
  pending.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(nt.closeVideoEncoder).toHaveBeenCalledTimes(1);
  expect(manager.current()?.videoCaptureId).toBe(adjusted);
  expect(pushFrame(keyframe, true)).toBe(true);
});
