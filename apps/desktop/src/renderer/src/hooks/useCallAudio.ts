/**
 * 通话的实时音频链路（采集 + 播放）。
 *
 *   上行 —— `getUserMedia` → `AudioContext`（16 kHz）→ `AudioWorklet`（`weq-call-capture`）
 *          攒 20 ms（320 采样 / 640 字节 PCM16）→ 二进制 IPC（Electron）或二进制 WS（Web）
 *   下行 —— 二进制 IPC MessagePort / 二进制 WS → `AudioWorklet`（`weq-call-playback`）
 *          按发言人独立有界环形缓冲（上限 200 ms）实时混音播放
 *
 * 波形响度在 AudioWorklet 线程内按 ~15 Hz 节流汇报，避免 50 Hz React 重渲染。
 * `AudioWorklet` 不可用的环境（如非安全上下文或单测）保留轻量降级路径。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { trpc } from '../trpc/client';
import { callLevel, smoothLevel } from '../lib/callWave';
import {
  createC2cCallAudioTransport,
  createGroupCallAudioTransport,
} from '../lib/callAudioTransport';
import { pcm16Samples, startRemoteMedia, needsNativeRemoteMedia } from '../lib/remoteMedia';

const CALL_RATE = 16_000;
const FRAME_SAMPLES = 320;
const FALLBACK_BUFFER_SAMPLES = 256;
const MAX_PENDING_SAMPLES = CALL_RATE;
/** 播放队列积压上限：200 ms（降级路径使用；AudioWorklet 侧同样限制为 200 ms）。 */
const MAX_PLAY_FRAMES = 10;
/** ~15 Hz UI 响度更新最小间隔（ms），用于原生 Remote 采集回调。 */
const UI_LEVEL_INTERVAL_MS = 66;

const CALL_AUDIO_WORKLET_URL = new URL('../lib/callAudio.worklet.js', import.meta.url).href;

export interface CallAudioOptions {
  /** 通话是否已接通（未接通不采集、不播放）。 */
  live: boolean;
  /** 本端静音：不累计响度、不发帧。 */
  muted: boolean;
  /** 关闭对方声音：不播、不累计对端响度。 */
  speakerOff: boolean;
  /** 是否在麦克风采集时就静音（录音仍需要麦克风，见 `micEnabled`）。 */
  micEnabled?: boolean;
  /** 录音期间即使静音也要保持采集（否则录到的是空轨）。 */
  keepMicForRecording?: boolean;
  onMicError?: (error: unknown) => void;
}

/** 麦克风采集 + 对端播放。返回两端实时响度（0..1，画波形用）。 */
export function useCallAudio(options: CallAudioOptions): { level: number; peerLevel: number } {
  const pushAudioFallback = trpc.call.pushAudio.useMutation();
  const pushFallbackRef = useRef(pushAudioFallback.mutate);
  pushFallbackRef.current = pushAudioFallback.mutate;

  const transport = useMemo(
    () =>
      createC2cCallAudioTransport({
        pushAudio: (input) => pushFallbackRef.current(input),
      }),
    [],
  );

  const { enqueue, level, peerLevel } = useCallAudioStream(options, ({ pcm, muted }) =>
    transport.pushAudio(pcm, muted),
  );
  const enqueueRef = useRef(enqueue);
  enqueueRef.current = enqueue;

  useEffect(() => {
    return transport.subscribe(
      (pcm) => enqueueRef.current(0, pcm),
      (error) => console.error('[call] audio subscription error', error),
    );
  }, [transport]);

  return { level, peerLevel };
}

export function useGroupCallAudio(
  options: CallAudioOptions & { id: string; silentMembers: ReadonlySet<number> },
): void {
  const pushAudioFallback = trpc.groupCall.pushAudio.useMutation();
  const pushFallbackRef = useRef(pushAudioFallback.mutateAsync);
  pushFallbackRef.current = pushAudioFallback.mutateAsync;

  const transport = useMemo(
    () =>
      createGroupCallAudioTransport(options.id, {
        pushAudio: (input) => pushFallbackRef.current(input),
      }),
    [options.id],
  );

  const { enqueue } = useCallAudioStream(options, ({ pcm, muted }) => {
    if (muted) return;
    transport.pushAudio(pcm);
  });
  const enqueueRef = useRef(enqueue);
  enqueueRef.current = enqueue;

  useEffect(() => {
    if (!options.live) return;
    return transport.subscribe(({ uin, pcm }) => enqueueRef.current(uin, pcm));
  }, [transport, options.live]);
}

function useCallAudioStream(
  {
    live,
    muted,
    speakerOff,
    micEnabled = true,
    keepMicForRecording = false,
    silentMembers,
    onMicError,
  }: CallAudioOptions & { silentMembers?: ReadonlySet<number> },
  push: (input: { pcm: Uint8Array<ArrayBuffer>; muted: boolean }) => void,
) {
  const [level, setLevel] = useState(0);
  const [peerLevel, setPeerLevel] = useState(0);

  const micStream = useRef<MediaStream | null>(null);
  const micContext = useRef<AudioContext | null>(null);
  const micWorklet = useRef<AudioWorkletNode | null>(null);
  const micFallbackProcessor = useRef<ScriptProcessorNode | null>(null);

  const playWorklet = useRef<AudioWorkletNode | null>(null);
  const playBuffer = useRef(new Map<number, Int16Array[]>());
  const playTimer = useRef<number | null>(null);

  const mutedRef = useRef(muted);
  const speakerRef = useRef(speakerOff);
  // 走 ref 而不是 effect 依赖：录音开始/结束时若让采集重挂，会白白停掉一次麦克风
  // （每次重开都有几百毫秒的空白）。
  const keepMicRef = useRef(keepMicForRecording);

  mutedRef.current = muted;
  speakerRef.current = speakerOff;
  keepMicRef.current = keepMicForRecording;

  const micError = useRef(onMicError);
  micError.current = onMicError;
  const silentRef = useRef(silentMembers);
  silentRef.current = silentMembers;
  const pushRef = useRef(push);
  pushRef.current = push;

  // 同步静音 / 录音保活配置到采集 AudioWorklet（不重启麦克风）。
  useEffect(() => {
    micWorklet.current?.port.postMessage({
      type: 'config',
      muted,
      keepWhenMuted: keepMicForRecording,
    });
  }, [muted, keepMicForRecording]);

  // 同步扬声器开关到播放 AudioWorklet。
  useEffect(() => {
    playWorklet.current?.port.postMessage({ type: 'config', muted: speakerOff });
    if (speakerOff) {
      playBuffer.current.clear();
      setPeerLevel(0);
    }
  }, [speakerOff]);

  // 同步静音成员清单：立即清空被静音成员的环形缓冲。
  useEffect(() => {
    if (!silentMembers) return;
    for (const uin of silentMembers) {
      playBuffer.current.delete(uin);
      playWorklet.current?.port.postMessage({ type: 'clear', uin });
    }
  }, [silentMembers]);

  const enqueue = (uin: number, bytes: Uint8Array) => {
    if (speakerRef.current || silentRef.current?.has(uin)) return;
    const samples = toInt16(bytes);
    const node = playWorklet.current;
    if (node) {
      node.port.postMessage({ type: 'push', uin, samples }, [samples.buffer]);
      return;
    }
    const queue = playBuffer.current.get(uin) ?? [];
    queue.push(samples);
    if (queue.length > MAX_PLAY_FRAMES) queue.shift();
    playBuffer.current.set(uin, queue);
  };

  // ── 播放管线（优先 AudioWorklet 环形缓冲，不可用时回退定时器混音） ──
  useEffect(() => {
    const Context = window.AudioContext;
    if (!Context) return;
    let disposed = false;
    const context = new Context({ sampleRate: CALL_RATE });
    const resumePlayback = () => {
      if (context.state === 'suspended') void context.resume().catch(() => {});
    };
    resumePlayback();
    document.addEventListener('pointerdown', resumePlayback);

    const startFallbackPlayback = () => {
      let lastLevelAt = 0;
      const schedule = () => {
        if (disposed) return;
        playTimer.current = window.setTimeout(() => {
          if (disposed) return;
          const frames: Int16Array[] = [];
          for (const [uin, queue] of playBuffer.current) {
            if (speakerRef.current || silentRef.current?.has(uin)) {
              playBuffer.current.delete(uin);
              continue;
            }
            const frame = queue.shift();
            if (frame) frames.push(frame);
            if (!queue.length) playBuffer.current.delete(uin);
          }
          const now = performance.now();
          if (frames.length && context.state === 'running') {
            const length = frames.reduce((max, frame) => Math.max(max, frame.length), 0);
            const buffer = context.createBuffer(1, length, CALL_RATE);
            const channel = buffer.getChannelData(0);
            for (const frame of frames) {
              for (let i = 0; i < frame.length; i++) channel[i] = channel[i]! + frame[i]! / 0x8000;
            }
            for (let i = 0; i < length; i++) channel[i] = Math.max(-1, Math.min(1, channel[i]!));
            if (now - lastLevelAt >= UI_LEVEL_INTERVAL_MS) {
              lastLevelAt = now;
              const next = callLevel(channel);
              setPeerLevel((prev) => smoothLevel(prev, next));
            }
            const source = context.createBufferSource();
            source.buffer = buffer;
            source.connect(context.destination);
            source.start();
          } else if (now - lastLevelAt >= UI_LEVEL_INTERVAL_MS) {
            lastLevelAt = now;
            setPeerLevel((prev) => smoothLevel(prev, 0));
          }
          schedule();
        }, 20);
      };
      schedule();
    };

    const setupWorklet = async () => {
      if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') {
        startFallbackPlayback();
        return;
      }
      try {
        await context.audioWorklet.addModule(CALL_AUDIO_WORKLET_URL);
        if (disposed) return;
        const node = new AudioWorkletNode(context, 'weq-call-playback', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: { muted: speakerRef.current },
        });
        node.port.onmessage = (event: MessageEvent<{ type?: string; level?: number }>) => {
          if (disposed) return;
          if (event.data?.type === 'level' && typeof event.data.level === 'number') {
            const next = speakerRef.current ? 0 : event.data.level;
            setPeerLevel((prev) => smoothLevel(prev, next));
          }
        };
        node.connect(context.destination);
        playWorklet.current = node;
        // 把模块加载前短暂积压的几帧送进环形缓冲，不丢首句。
        for (const [uin, queue] of playBuffer.current) {
          for (const samples of queue) {
            node.port.postMessage({ type: 'push', uin, samples }, [samples.buffer]);
          }
        }
        playBuffer.current.clear();
      } catch (error) {
        if (!disposed) {
          console.warn('[call] AudioWorklet 播放不可用，回退到定时器混音', error);
          startFallbackPlayback();
        }
      }
    };
    void setupWorklet();

    return () => {
      disposed = true;
      if (playTimer.current !== null) {
        window.clearTimeout(playTimer.current);
        playTimer.current = null;
      }
      if (playWorklet.current) {
        playWorklet.current.port.onmessage = null;
        playWorklet.current.disconnect();
        playWorklet.current = null;
      }
      playBuffer.current.clear();
      document.removeEventListener('pointerdown', resumePlayback);
      void context.close();
    };
  }, []);

  // ── 麦克风采集（优先 AudioWorklet `weq-call-capture`，不可用或 file:// 加载失败时降级） ──
  const wantMic = live && micEnabled;
  useEffect(() => {
    if (!wantMic) return;
    let cancelled = false;
    let fallbackInterval: number | null = null;
    const nativeController = new AbortController();
    let stopNative: (() => void) | undefined;

    const releaseMic = () => {
      if (fallbackInterval !== null) {
        window.clearInterval(fallbackInterval);
        fallbackInterval = null;
      }
      if (micWorklet.current) {
        micWorklet.current.port.onmessage = null;
        micWorklet.current.disconnect();
        micWorklet.current = null;
      }
      if (micFallbackProcessor.current) {
        micFallbackProcessor.current.onaudioprocess = null;
        micFallbackProcessor.current.disconnect();
        micFallbackProcessor.current = null;
      }
      for (const track of micStream.current?.getTracks() ?? []) track.stop();
      micStream.current = null;
      void micContext.current?.close().catch(() => {});
      micContext.current = null;
    };

    const start = async () => {
      try {
        if (needsNativeRemoteMedia()) {
          let pending = new Uint8Array(0);
          let lastLevelAt = 0;
          stopNative = await startRemoteMedia(
            { audio: true },
            {
              audio: (bytes) => {
                if (cancelled) return;
                const now = performance.now();
                if (now - lastLevelAt >= UI_LEVEL_INTERVAL_MS) {
                  lastLevelAt = now;
                  setLevel((previous) =>
                    smoothLevel(previous, mutedRef.current ? 0 : callLevel(pcm16Samples(bytes))),
                  );
                }
                const next = new Uint8Array(pending.length + bytes.length);
                next.set(pending);
                next.set(bytes, pending.length);
                pending = next;
                while (pending.length >= FRAME_SAMPLES * 2) {
                  const pcm = pending.slice(0, FRAME_SAMPLES * 2);
                  pending = pending.slice(FRAME_SAMPLES * 2);
                  if (!mutedRef.current || keepMicRef.current) {
                    pushRef.current({ pcm, muted: mutedRef.current });
                  }
                }
              },
              error: (message) => {
                if (cancelled) return;
                if (micError.current) micError.current(new Error(message));
                else console.error('[call] 原生麦克风不可用', message);
              },
            },
            nativeController.signal,
          );
          if (cancelled) stopNative();
          return;
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
        });
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        micStream.current = stream;
        const context = new AudioContext({ sampleRate: CALL_RATE });
        micContext.current = context;
        if (context.state === 'suspended') await context.resume().catch(() => {});
        if (cancelled) {
          releaseMic();
          return;
        }
        if (context.state !== 'running') {
          console.warn('[call] 麦克风音频上下文未运行', context.state);
        }

        const source = context.createMediaStreamSource(stream);
        let workletNode: AudioWorkletNode | null = null;
        if (context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
          try {
            await context.audioWorklet.addModule(CALL_AUDIO_WORKLET_URL);
            if (cancelled) {
              releaseMic();
              return;
            }
            workletNode = new AudioWorkletNode(context, 'weq-call-capture', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              channelCount: 1,
              outputChannelCount: [1],
              processorOptions: {
                muted: mutedRef.current,
                keepWhenMuted: keepMicRef.current,
                emitLevel: true,
              },
            });
          } catch (workletError) {
            if (cancelled) {
              releaseMic();
              return;
            }
            console.warn('[call] AudioWorklet 采集不可用，回退到 ScriptProcessor', workletError);
          }
        }

        if (workletNode) {
          micWorklet.current = workletNode;
          workletNode.port.onmessage = (
            event: MessageEvent<
              | { type: 'frame'; pcm: Uint8Array<ArrayBuffer>; muted: boolean }
              | { type: 'level'; level: number }
            >,
          ) => {
            if (cancelled) return;
            const msg = event.data;
            if (!msg) return;
            if (msg.type === 'frame') {
              pushRef.current({ pcm: msg.pcm, muted: msg.muted });
            } else if (msg.type === 'level') {
              setLevel((prev) => smoothLevel(prev, msg.level));
            }
          };
          source.connect(workletNode);
          // 连接到 destination 让音频图保持拉取，处理器本身不向输出写入采样（恒静音）。
          workletNode.connect(context.destination);
          return;
        }

        // 兜底：打包环境 file:// 无法加载 worklet 模块或旧环境缺 AudioWorklet 时退回。
        const processor = context.createScriptProcessor(FALLBACK_BUFFER_SAMPLES, 1, 1);
        micFallbackProcessor.current = processor;
        let pending = new Float32Array(0);
        let lastLevelAt = 0;
        processor.onaudioprocess = (event) => {
          if (cancelled) return;
          const input = event.inputBuffer.getChannelData(0);
          const silent = mutedRef.current;
          const now = performance.now();
          if (!silent && now - lastLevelAt >= UI_LEVEL_INTERVAL_MS) {
            lastLevelAt = now;
            const next = callLevel(input);
            setLevel((prev) => smoothLevel(prev, next));
          }
          if (!silent || keepMicRef.current) {
            const merged = new Float32Array(pending.length + input.length);
            merged.set(pending, 0);
            merged.set(input, pending.length);
            pending = merged;
          }
          while (pending.length >= FRAME_SAMPLES) {
            const slice = pending.subarray(0, FRAME_SAMPLES);
            const frame = new Int16Array(FRAME_SAMPLES);
            for (let i = 0; i < FRAME_SAMPLES; i++) {
              const v = Math.max(-1, Math.min(1, slice[i] ?? 0));
              frame[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
            }
            pending = pending.subarray(FRAME_SAMPLES);
            pushRef.current({ pcm: new Uint8Array(frame.buffer), muted: silent });
          }
          if (pending.length > MAX_PENDING_SAMPLES) pending = new Float32Array(0);
        };
        source.connect(processor);
        processor.connect(context.destination);
        fallbackInterval = window.setInterval(() => {
          if (mutedRef.current) setLevel((prev) => smoothLevel(prev, 0));
        }, 100);
      } catch (error) {
        releaseMic();
        if (!cancelled) {
          if (micError.current) micError.current(error);
          else console.error('[call] 麦克风不可用', error);
        }
      }
    };
    void start();

    return () => {
      cancelled = true;
      nativeController.abort();
      stopNative?.();
      releaseMic();
      setLevel(0);
    };
  }, [wantMic]);

  return { enqueue, level, peerLevel };
}

function toInt16(bytes: Uint8Array): Int16Array<ArrayBuffer> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Int16Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}
