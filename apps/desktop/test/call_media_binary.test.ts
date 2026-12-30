// @vitest-environment node
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as Socket } from 'ws';
import type { GroupCallAudioListener, GroupCallListener } from '@weq/service';
import {
  CALL_AUDIO_WEB_PATH,
  CALL_VIDEO_FRAME_WEB_PATH,
  decodeCallAudioDelivery,
  decodeCallAudioUpload,
  decodeCallVideoI420Wire,
  encodeC2cMicAudioFrame,
  encodeC2cPeerAudioDelivery,
  encodeC2cSystemAudioFrame,
  encodeCallVideoI420Wire,
  encodeGroupMemberAudioDelivery,
  encodeGroupMicAudioFrame,
} from '../src/shared/call_media_wire';
import { CALL_AUDIO_FRAME_BYTES } from '../src/shared/call_audio_ipc';
import {
  createCallAudioWebUpgrade,
  handleCallVideoFrameUpload,
  type CallAudioManager,
} from '../src/main/web/call_audio';
import {
  createC2cCallAudioTransport,
  createGroupCallAudioTransport,
  pushC2cSystemAudioBinary,
} from '../src/renderer/src/lib/callAudioTransport';
import { pushWebCallVideoFrame } from '../src/renderer/src/lib/callVideoTransport';

const legacy = vi.hoisted(() => ({
  c2cPushAudio: vi.fn(async () => ({ ok: true })),
  c2cPushSystem: vi.fn(async () => ({ ok: true })),
  c2cSub: vi.fn(() => ({ unsubscribe: vi.fn() })),
  c2cPushVideo: vi.fn(async () => ({ ok: true })),
  groupPushAudio: vi.fn(async () => {}),
  groupSub: vi.fn(() => ({ unsubscribe: vi.fn() })),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    call: {
      pushAudio: { mutate: legacy.c2cPushAudio },
      pushSystemAudio: { mutate: legacy.c2cPushSystem },
      onCallAudio: { subscribe: legacy.c2cSub },
      pushVideoFrame: { mutate: legacy.c2cPushVideo },
    },
    groupCall: {
      pushAudio: { mutate: legacy.groupPushAudio },
      audio: { subscribe: legacy.groupSub },
    },
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const fn of Object.values(legacy)) fn.mockClear();
});

describe('通话媒体二进制线协议编解码', () => {
  it('往返编解码 C2C / 群音频帧并拒绝非法载荷', () => {
    const pcm = new Uint8Array(CALL_AUDIO_FRAME_BYTES).fill(0x5a);

    const mic = decodeCallAudioUpload(encodeC2cMicAudioFrame(pcm, true));
    expect(mic).toEqual({ kind: 'c2c-mic', muted: true, pcm });

    const sys = decodeCallAudioUpload(encodeC2cSystemAudioFrame(pcm));
    expect(sys).toEqual({ kind: 'c2c-system', pcm });

    const grp = decodeCallAudioUpload(encodeGroupMicAudioFrame(pcm));
    expect(grp).toEqual({ kind: 'group-mic', pcm });

    const peer = decodeCallAudioDelivery(encodeC2cPeerAudioDelivery(pcm));
    expect(peer).toEqual({ kind: 'c2c-peer', pcm });

    const member = decodeCallAudioDelivery(encodeGroupMemberAudioDelivery({ uin: 123456, pcm }));
    expect(member).toEqual({ kind: 'group-member', uin: 123456, pcm });

    // 截断或非法 opcode / muted 标志被拒绝。
    expect(decodeCallAudioUpload(new Uint8Array(10))).toBeUndefined();
    const badMuted = encodeC2cMicAudioFrame(pcm, false);
    badMuted[1] = 2;
    expect(decodeCallAudioUpload(badMuted)).toBeUndefined();
    expect(decodeCallAudioDelivery(new Uint8Array(CALL_AUDIO_FRAME_BYTES + 1))).toBeUndefined();
  });

  it('往返编解码 I420 视频帧并校验长度边界', () => {
    const frame = {
      captureId: 'cap-42',
      y: new Uint8Array(16).fill(1),
      u: new Uint8Array(4).fill(2),
      v: new Uint8Array(4).fill(3),
    };
    const wire = encodeCallVideoI420Wire(frame);
    const decoded = decodeCallVideoI420Wire(wire);
    expect(decoded).toBeDefined();
    expect(decoded!.captureId).toBe('cap-42');
    expect(Array.from(decoded!.y)).toEqual(Array.from(frame.y));
    expect(Array.from(decoded!.u)).toEqual(Array.from(frame.u));
    expect(Array.from(decoded!.v)).toEqual(Array.from(frame.v));

    // 截断一字节即判非法。
    expect(decodeCallVideoI420Wire(wire.subarray(0, wire.length - 1))).toBeUndefined();
  });
});

describe('Web 二进制通话音频 WS 与 I420 视频 HTTP', () => {
  it('校验会话鉴权、双向传输 C2C/群 PCM 与 I420 视频帧，撤销后回退 tRPC', async () => {
    let allowed = false;
    const revoked = new Set<() => void>();
    const emitter = new EventEmitter();
    const pushAudio = vi.fn();
    const pushSystemAudio = vi.fn();
    const pushVideoFrame = vi.fn(() => true);
    const manager: CallAudioManager = {
      on: emitter.on.bind(emitter),
      off: emitter.off.bind(emitter),
      pushAudio,
      pushSystemAudio,
      pushVideoFrame,
    };

    const groupAudios = new Set<GroupCallAudioListener>();
    const groupStates = new Set<GroupCallListener>();
    const groupPushAudio = vi.fn(async () => {});
    const groupSession = {
      pushAudio: groupPushAudio,
      onAudio: (cb: GroupCallAudioListener) => {
        groupAudios.add(cb);
        return () => groupAudios.delete(cb);
      },
      onUpdate: (cb: GroupCallListener) => {
        groupStates.add(cb);
        return () => groupStates.delete(cb);
      },
    };

    const upgrade = createCallAudioWebUpgrade(
      {
        isAuthed: () => allowed,
        watchSession: (_req, cb) => {
          revoked.add(cb);
          return () => revoked.delete(cb);
        },
      },
      {
        c2cManager: () => manager,
        groupSession: (id) => (id === 'grp-1' ? groupSession : undefined),
      },
    );

    const server = createServer((req, res) => {
      if ((req.url ?? '').split('?')[0] === CALL_VIDEO_FRAME_WEB_PATH) {
        void handleCallVideoFrameUpload(
          req,
          res,
          () => manager,
          () => allowed,
        );
        return;
      }
      res.writeHead(404).end();
    });
    server.on('upgrade', (req, socket, head) => {
      if (!upgrade.upgrade(req, socket, head)) socket.destroy();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    const authority = `127.0.0.1:${addr.port}`;
    const wsBase = `ws://${authority}${CALL_AUDIO_WEB_PATH}`;

    const denied = async (query: string, origin?: string) => {
      const ws = new Socket(`${wsBase}?${query}`, { origin });
      const [err] = await once(ws, 'error');
      return err.message as string;
    };

    let unsubC2c: (() => void) | undefined;
    let unsubGroup: (() => void) | undefined;
    try {
      expect(await denied('kind=c2c')).toContain('401');
      // 未授权时 POST /call-video-frame 直接 401 且不触达 manager。
      const unauthVideo = await fetch(`http://${authority}${CALL_VIDEO_FRAME_WEB_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: encodeCallVideoI420Wire({
          captureId: 'unauth',
          y: new Uint8Array(16).fill(1),
          u: new Uint8Array(4).fill(2),
          v: new Uint8Array(4).fill(3),
        }),
      });
      expect(unauthVideo.status).toBe(401);
      expect(pushVideoFrame).not.toHaveBeenCalled();

      allowed = true;
      expect(await denied('kind=c2c', 'https://evil.invalid')).toContain('401');
      expect(await denied('kind=group&id=missing')).toContain('404');

      vi.stubGlobal('window', {});
      vi.stubGlobal('location', new URL(`http://${authority}`));
      const sockets: WebSocket[] = [];
      vi.stubGlobal(
        'WebSocket',
        class extends WebSocket {
          constructor(url: URL) {
            super(url);
            sockets.push(this);
          }
        },
      );

      // 1:1 通话二进制音频双向 + 系统音频复用通道。
      const c2c = createC2cCallAudioTransport();
      const receivedPeer = vi.fn();
      unsubC2c = c2c.subscribe(receivedPeer);
      await vi.waitFor(() => expect(sockets[0]?.readyState).toBe(WebSocket.OPEN));

      const micPcm = new Uint8Array(CALL_AUDIO_FRAME_BYTES).fill(0x21);
      const sysPcm = new Uint8Array(CALL_AUDIO_FRAME_BYTES).fill(0x32);
      const peerPcm = new Uint8Array(CALL_AUDIO_FRAME_BYTES).fill(0x43);
      c2c.pushAudio(micPcm, true);
      pushC2cSystemAudioBinary(sysPcm, legacy.c2cPushSystem);
      await vi.waitFor(() => {
        expect(pushAudio).toHaveBeenCalledOnce();
        expect(pushSystemAudio).toHaveBeenCalledOnce();
      });
      expect(pushAudio.mock.calls[0]![1]).toBe(true);
      expect(pushAudio.mock.calls[0]![0][0]).toBe(0x21);
      expect(pushSystemAudio.mock.calls[0]![0][0]).toBe(0x32);

      emitter.emit('event', { type: 'audio', pcm: peerPcm });
      await vi.waitFor(() => expect(receivedPeer).toHaveBeenCalledOnce());
      expect(receivedPeer.mock.calls[0]![0][0]).toBe(0x43);

      // 群通话二进制音频双向。
      const grp = createGroupCallAudioTransport('grp-1');
      const receivedGroup = vi.fn();
      unsubGroup = grp.subscribe(receivedGroup);
      await vi.waitFor(() => expect(sockets[1]?.readyState).toBe(WebSocket.OPEN));

      grp.pushAudio(micPcm);
      await vi.waitFor(() => expect(groupPushAudio).toHaveBeenCalledOnce());
      expect(groupPushAudio.mock.calls[0]![0][0]).toBe(0x21);

      for (const listener of groupAudios) listener(peerPcm, 9988);
      await vi.waitFor(() => expect(receivedGroup).toHaveBeenCalledOnce());
      expect(receivedGroup.mock.calls[0]![0].uin).toBe(9988);
      expect(receivedGroup.mock.calls[0]![0].pcm[0]).toBe(0x43);

      // Web HEVC I420 视频帧二进制 HTTP POST。
      const ok = await pushWebCallVideoFrame({
        captureId: 'cap-web',
        y: new Uint8Array(64).fill(7),
        u: new Uint8Array(16).fill(8),
        v: new Uint8Array(16).fill(9),
      });
      expect(ok).toBe(true);
      expect(pushVideoFrame).toHaveBeenCalledOnce();
      expect(pushVideoFrame.mock.calls[0]![3]).toBe('cap-web');
      expect(legacy.c2cPushVideo).not.toHaveBeenCalled();

      // 均未走 tRPC。
      expect(legacy.c2cPushAudio).not.toHaveBeenCalled();
      expect(legacy.c2cPushSystem).not.toHaveBeenCalled();
      expect(legacy.groupPushAudio).not.toHaveBeenCalled();

      // 撤销授权：关闭 WS 并自动切到 tRPC 回退。
      allowed = false;
      for (const revoke of revoked) revoke();
      await vi.waitFor(() => {
        expect(legacy.c2cSub).toHaveBeenCalledOnce();
        expect(legacy.groupSub).toHaveBeenCalledOnce();
      });

      // 撤销后再次 POST /call-video-frame 返回 401，且请求流传输中途撤销同样 401。
      const revokedVideo = await fetch(`http://${authority}${CALL_VIDEO_FRAME_WEB_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: encodeCallVideoI420Wire({
          captureId: 'revoked',
          y: new Uint8Array(16).fill(1),
          u: new Uint8Array(4).fill(2),
          v: new Uint8Array(4).fill(3),
        }),
      });
      expect(revokedVideo.status).toBe(401);
      expect(pushVideoFrame).toHaveBeenCalledOnce();

      // 模拟 body 流读取中途撤销会话：入口通过但读取完成后二次鉴权拦截返回 401。
      let checks = 0;
      const midStreamServer = createServer((req, res) => {
        void handleCallVideoFrameUpload(
          req,
          res,
          () => manager,
          () => ++checks === 1,
        );
      });
      midStreamServer.listen(0, '127.0.0.1');
      await once(midStreamServer, 'listening');
      try {
        const midAddr = midStreamServer.address();
        if (!midAddr || typeof midAddr === 'string') throw new Error('missing port');
        const midRes = await fetch(`http://127.0.0.1:${midAddr.port}${CALL_VIDEO_FRAME_WEB_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: encodeCallVideoI420Wire({
            captureId: 'mid-revoke',
            y: new Uint8Array(16).fill(1),
            u: new Uint8Array(4).fill(2),
            v: new Uint8Array(4).fill(3),
          }),
        });
        expect(midRes.status).toBe(401);
        expect(checks).toBe(2);
        expect(pushVideoFrame).toHaveBeenCalledOnce();
      } finally {
        await new Promise<void>((done) => midStreamServer.close(() => done()));
      }

      // C2C 正常结束（state='ended'）：服务端 1000 正常关闭 WS，客户端不触发 tRPC 回退。
      legacy.c2cSub.mockClear();
      allowed = true;
      const c2cEnd = createC2cCallAudioTransport();
      const unsubEnd = c2cEnd.subscribe(vi.fn());
      try {
        await vi.waitFor(() => expect(sockets[2]?.readyState).toBe(WebSocket.OPEN));
        emitter.emit('event', { type: 'state', call: { state: 'ended' } });
        await vi.waitFor(() => expect(sockets[2]?.readyState).toBe(WebSocket.CLOSED));
        expect(emitter.listenerCount('event')).toBe(0);
        expect(legacy.c2cSub).not.toHaveBeenCalled();
      } finally {
        unsubEnd();
      }
    } finally {
      unsubC2c?.();
      unsubGroup?.();
      upgrade.close();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe('AudioWorklet 采集与环形缓冲播放处理器', () => {
  function loadWorkletProcessors() {
    const code = readFileSync(
      resolve(__dirname, '../src/renderer/src/lib/callAudio.worklet.js'),
      'utf8',
    );
    const registered = new Map<
      string,
      new (options?: {
        processorOptions?: Record<string, unknown>;
      }) => {
        port: { onmessage: ((event: { data: unknown }) => void) | null; posted: unknown[] };
        process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
      }
    >();

    class FakeAudioWorkletProcessor {
      port = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        posted: [] as unknown[],
        postMessage(data: unknown) {
          this.posted.push(data);
        },
      };
    }

    vm.runInNewContext(code, {
      AudioWorkletProcessor: FakeAudioWorkletProcessor,
      registerProcessor: (name: string, ctor: never) => registered.set(name, ctor),
      Float32Array,
      Int16Array,
      Uint8Array,
      Map,
      Math,
    });
    return registered;
  }

  it('weq-call-capture 按 320 采样切帧并按 ~15 Hz 节流响度汇报', () => {
    const processors = loadWorkletProcessors();
    const Capture = processors.get('weq-call-capture')!;
    const proc = new Capture({
      processorOptions: { muted: false, keepWhenMuted: false, emitLevel: true },
    });

    // 送入 8 个 128 采样量子（共 1024 采样 -> 产出 3 帧 320 采样 = 960，余 64 采样）。
    const quantum = new Float32Array(128).fill(0.25);
    for (let i = 0; i < 8; i++) {
      expect(proc.process([[quantum]], [])).toBe(true);
    }

    const frames = proc.port.posted.filter(
      (m) => (m as { type: string }).type === 'frame',
    ) as Array<{
      pcm: Uint8Array;
      muted: boolean;
    }>;
    const levels = proc.port.posted.filter(
      (m) => (m as { type: string }).type === 'level',
    ) as Array<{
      level: number;
    }>;
    expect(frames).toHaveLength(3);
    expect(frames[0]!.pcm.byteLength).toBe(CALL_AUDIO_FRAME_BYTES);
    expect(frames[0]!.muted).toBe(false);
    // 3 帧 = 60 ms，节流后恰好 1 次 level 汇报（~16.7 Hz，而非每帧一次 50 Hz）。
    expect(levels).toHaveLength(1);
    expect(levels[0]!.level).toBeGreaterThan(0);

    // 静音且不保活：不再产出 frame。
    proc.port.posted.length = 0;
    proc.port.onmessage?.({ data: { type: 'config', muted: true, keepWhenMuted: false } });
    for (let i = 0; i < 8; i++) proc.process([[quantum]], []);
    expect(proc.port.posted.filter((m) => (m as { type: string }).type === 'frame')).toHaveLength(
      0,
    );
    expect(proc.port.posted.filter((m) => (m as { type: string }).type === 'level')).toEqual([
      { type: 'level', level: 0 },
    ]);
  });

  it('weq-call-playback 支持多发言人混音、200 ms 有界丢旧与静音清空', () => {
    const processors = loadWorkletProcessors();
    const Playback = processors.get('weq-call-playback')!;
    const proc = new Playback({ processorOptions: { muted: false } });

    const s1 = new Int16Array(320).fill(0x2000); // +0.25
    const s2 = new Int16Array(320).fill(0x2000); // +0.25
    proc.port.onmessage?.({ data: { type: 'push', uin: 1, samples: s1 } });
    proc.port.onmessage?.({ data: { type: 'push', uin: 2, samples: s2 } });

    const out = new Float32Array(128);
    expect(proc.process([], [[out]])).toBe(true);
    expect(out[0]).toBeCloseTo(0.5, 3);

    // 推入 15 帧（超过 10 帧 = 3200 采样上限），最旧的应被淘汰、保留最新值。
    proc.port.onmessage?.({ data: { type: 'clear' } });
    for (let f = 1; f <= 15; f++) {
      proc.port.onmessage?.({
        data: { type: 'push', uin: 7, samples: new Int16Array(320).fill(f * 100) },
      });
    }
    const afterOverflow = new Float32Array(128);
    proc.process([], [[afterOverflow]]);
    // 15 - 10 + 1 = 第 6 帧的值（600 / 32768）。
    expect(afterOverflow[0]).toBeCloseTo(600 / 32768, 4);

    // 扬声器关闭后输出全 0。
    proc.port.onmessage?.({ data: { type: 'config', muted: true } });
    const silent = new Float32Array(128).fill(1);
    proc.process([], [[silent]]);
    expect(silent.every((v) => v === 0)).toBe(true);
  });
});
