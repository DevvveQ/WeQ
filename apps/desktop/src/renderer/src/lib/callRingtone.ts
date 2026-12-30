/**
 * 通话外呼 / 振铃提示音合成器（纯 Web Audio API，零外部音频资源）。
 *
 * 采用温和的纯五度和弦风铃乐句（C5 → G5，正弦基频叠加轻柔三角波八度泛音，经低通滤波与
 * 柔顺起音/释音包络消除爆音），单组乐句约 1.2s、间隔 ~2.6s 静音（总周期 3.8s）。
 * 在无 AudioContext 或被自动播放策略阻断时安全静默降级。
 */

export interface CallRingtoneHandle {
  /** 停止铃声并释放定时器和音频上下文（幂等）。 */
  stop: () => void;
  /** 是否已启动且尚未停止。 */
  readonly active: boolean;
}

export interface CallRingtoneOptions {
  /** 注入自定义 AudioContext 构造器（测试用）。 */
  AudioContextCtor?: typeof AudioContext;
  /** 两次响铃乐句的起音间隔（ms），默认 3800ms（约 1.2s 铃声 + 2.6s 静默）。 */
  intervalMs?: number;
  /** 主增益，默认 0.14（柔和不刺耳）。 */
  gain?: number;
}

interface ChimeNote {
  /** 相对本轮乐句起点的延迟（秒）。 */
  offsetSec: number;
  /** 基频（Hz）。 */
  frequency: number;
  /** 包络总时长（秒，含起音与释音）。 */
  durationSec: number;
  /** 相对主增益的力度系数。 */
  velocity: number;
}

/** 单次响铃循环周期（ms）：约 1.2s 乐句 + 2.6s 间隔静音。 */
export const DEFAULT_RING_INTERVAL_MS = 3800;
/** 默认舒适主增益。 */
export const DEFAULT_RING_GAIN = 0.14;

/** 柔和双音风铃乐句：C5 (523.25 Hz) → G5 (783.99 Hz)。 */
const CHIME_PHRASE: readonly ChimeNote[] = [
  { offsetSec: 0, frequency: 523.25, durationSec: 0.85, velocity: 0.9 },
  { offsetSec: 0.24, frequency: 783.99, durationSec: 0.98, velocity: 1.0 },
];

const ATTACK_SEC = 0.025;
const OVERTONE_RATIO = 2;
const OVERTONE_WEIGHT = 0.18;
const LOWPASS_CUTOFF_HZ = 2400;
const GAIN_FLOOR = 0.0001;

type AudioContextConstructor = typeof AudioContext;

function resolveAudioContextCtor(
  explicit?: AudioContextConstructor,
): AudioContextConstructor | null {
  if (explicit) return explicit;
  const scope = globalThis as typeof globalThis & {
    webkitAudioContext?: AudioContextConstructor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

function safeDisconnect(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    // 节点可能已断开或上下文已关闭。
  }
}

export function startCallRingtone(options: CallRingtoneOptions = {}): CallRingtoneHandle {
  const Ctor = resolveAudioContextCtor(options.AudioContextCtor);
  if (!Ctor) {
    return { active: false, stop() {} };
  }

  let ctx: AudioContext;
  try {
    ctx = new Ctor();
  } catch {
    return { active: false, stop() {} };
  }

  const intervalMs = Math.max(1400, options.intervalMs ?? DEFAULT_RING_INTERVAL_MS);
  const masterLevel = Math.max(0, Math.min(1, options.gain ?? DEFAULT_RING_GAIN));

  let stopped = false;
  let timer: ReturnType<typeof globalThis.setInterval> | null = null;
  const activeOscillators = new Set<OscillatorNode>();
  const activeNodes = new Set<AudioNode>();

  const masterGain = ctx.createGain();
  masterGain.gain.setValueAtTime(masterLevel, ctx.currentTime);
  activeNodes.add(masterGain);

  let busInput: AudioNode = masterGain;
  if (typeof ctx.createBiquadFilter === 'function') {
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(LOWPASS_CUTOFF_HZ, ctx.currentTime);
    filter.connect(masterGain);
    activeNodes.add(filter);
    busInput = filter;
  }
  masterGain.connect(ctx.destination);

  function scheduleVoice(
    type: OscillatorType,
    frequency: number,
    startTime: number,
    durationSec: number,
    peakGain: number,
  ): void {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(frequency, startTime);

    // 柔顺包络：极低底噪起步 → 短起音消除咔嗒声 → 指数自然衰减。
    const attackEnd = startTime + Math.min(ATTACK_SEC, durationSec * 0.25);
    const releaseEnd = startTime + durationSec;
    env.gain.setValueAtTime(GAIN_FLOOR, startTime);
    env.gain.linearRampToValueAtTime(Math.max(GAIN_FLOOR, peakGain), attackEnd);
    env.gain.exponentialRampToValueAtTime(GAIN_FLOOR, releaseEnd);

    osc.connect(env);
    env.connect(busInput);

    activeOscillators.add(osc);
    activeNodes.add(osc);
    activeNodes.add(env);

    osc.onended = () => {
      activeOscillators.delete(osc);
      activeNodes.delete(osc);
      activeNodes.delete(env);
      safeDisconnect(osc);
      safeDisconnect(env);
    };

    osc.start(startTime);
    osc.stop(releaseEnd + 0.02);
  }

  function playPhrase(): void {
    if (stopped) return;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void Promise.resolve(ctx.resume()).catch(() => {});
    }
    const baseTime = ctx.currentTime + 0.01;
    for (const note of CHIME_PHRASE) {
      const startTime = baseTime + note.offsetSec;
      // 温暖基频（正弦）
      scheduleVoice('sine', note.frequency, startTime, note.durationSec, note.velocity);
      // 轻柔八度泛音（三角波，衰减更快以呈现风铃木槌质感）
      scheduleVoice(
        'triangle',
        note.frequency * OVERTONE_RATIO,
        startTime,
        note.durationSec * 0.62,
        note.velocity * OVERTONE_WEIGHT,
      );
    }
  }

  playPhrase();
  timer = globalThis.setInterval(playPhrase, intervalMs);

  return {
    get active() {
      return !stopped;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        globalThis.clearInterval(timer);
        timer = null;
      }
      try {
        masterGain.gain.cancelScheduledValues?.(ctx.currentTime);
        masterGain.gain.setValueAtTime(GAIN_FLOOR, ctx.currentTime);
      } catch {
        // 上下文已关闭时忽略。
      }
      for (const osc of activeOscillators) {
        osc.onended = null;
        try {
          osc.stop();
        } catch {
          // 已停止的振荡器再次 stop 在标准实现中会抛错。
        }
      }
      activeOscillators.clear();
      for (const node of activeNodes) {
        safeDisconnect(node);
      }
      activeNodes.clear();
      if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
        void Promise.resolve(ctx.close()).catch(() => {});
      }
    },
  };
}
