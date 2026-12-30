/**
 * 通话实时音频的 AudioWorklet 处理器（采集 + 环形缓冲播放）。
 *
 * 以独立纯 JS 模块发布，通过 `new URL('./callAudio.worklet.js', import.meta.url)` 加载，
 * 满足严格 CSP `script-src 'self'`（不使用 blob: / data: / eval）。
 *
 * 注册两个处理器：
 *   - `weq-call-capture`：16 kHz 单声道 320 采样（20 ms / 640 字节 PCM16）切帧 + ~15 Hz 响度汇报；
 *   - `weq-call-playback`：按发言人（uin）维护有界环形缓冲（上限 200 ms）、实时混音 + ~15 Hz 响度汇报。
 */

const FRAME_SAMPLES = 320;
const MAX_PENDING_SAMPLES = 16000;
const MAX_PLAY_SAMPLES = FRAME_SAMPLES * 10; // 200 ms @ 16 kHz
const LEVEL_FLOOR_DB = -50;
const LEVEL_CEILING_DB = -24;
const LEVEL_SPAN_DB = LEVEL_CEILING_DB - LEVEL_FLOOR_DB;
// ~15 Hz UI 响度节流：16 kHz 下约 64 ms 汇报一次（采集每 3 帧 = 60 ms，播放每 8 量子 = 64 ms）。
const CAPTURE_LEVEL_STRIDE_FRAMES = 3;
const PLAYBACK_LEVEL_STRIDE_QUANTA = 8;

function rmsToLevel(sumSquares, count) {
  if (count <= 0) return 0;
  const rms = Math.sqrt(sumSquares / count);
  const db = 20 * Math.log10(Math.max(rms, 1e-7));
  const norm = (db - LEVEL_FLOOR_DB) / LEVEL_SPAN_DB;
  return norm <= 0 ? 0 : norm >= 1 ? 1 : norm;
}

class CallCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const init = options?.processorOptions || {};
    this.muted = Boolean(init.muted);
    this.keepWhenMuted = Boolean(init.keepWhenMuted);
    this.emitLevel = init.emitLevel !== false;

    // 预分配环形写缓冲，避免每个 128-sample 音频量子分配临时 Float32Array。
    this.ring = new Float32Array(MAX_PENDING_SAMPLES);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.queued = 0;

    this.levelSum = 0;
    this.levelCount = 0;
    this.levelFrames = 0;
    this.mutedQuanta = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'config') {
        if (typeof msg.muted === 'boolean') this.muted = msg.muted;
        if (typeof msg.keepWhenMuted === 'boolean') this.keepWhenMuted = msg.keepWhenMuted;
        if (typeof msg.emitLevel === 'boolean') this.emitLevel = msg.emitLevel;
      } else if (msg.type === 'reset') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.queued = 0;
        this.levelSum = 0;
        this.levelCount = 0;
        this.levelFrames = 0;
        this.mutedQuanta = 0;
      }
    };
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    const silent = this.muted;
    if (silent) {
      if (this.emitLevel) {
        this.mutedQuanta += 1;
        if (this.mutedQuanta >= PLAYBACK_LEVEL_STRIDE_QUANTA) {
          this.mutedQuanta = 0;
          this.levelSum = 0;
          this.levelCount = 0;
          this.levelFrames = 0;
          this.port.postMessage({ type: 'level', level: 0 });
        }
      }
      if (!this.keepWhenMuted) {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.queued = 0;
        return true;
      }
    } else {
      this.mutedQuanta = 0;
    }

    const len = channel.length;
    if (this.queued + len > MAX_PENDING_SAMPLES) {
      // 主线程积压时直接丢弃过期采集数据，保持实时。
      this.readIdx = 0;
      this.writeIdx = 0;
      this.queued = 0;
    }

    for (let i = 0; i < len; i++) {
      const sample = channel[i];
      this.ring[this.writeIdx] = sample;
      this.writeIdx += 1;
      if (this.writeIdx === MAX_PENDING_SAMPLES) this.writeIdx = 0;
      if (!silent && this.emitLevel) {
        this.levelSum += sample * sample;
        this.levelCount += 1;
      }
    }
    this.queued += len;

    while (this.queued >= FRAME_SAMPLES) {
      const int16 = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        let v = this.ring[this.readIdx];
        this.readIdx += 1;
        if (this.readIdx === MAX_PENDING_SAMPLES) this.readIdx = 0;
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        int16[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
      }
      this.queued -= FRAME_SAMPLES;
      const bytes = new Uint8Array(int16.buffer);
      this.port.postMessage({ type: 'frame', pcm: bytes, muted: silent }, [bytes.buffer]);

      if (!silent && this.emitLevel) {
        this.levelFrames += 1;
        if (this.levelFrames >= CAPTURE_LEVEL_STRIDE_FRAMES) {
          const level = rmsToLevel(this.levelSum, this.levelCount);
          this.levelSum = 0;
          this.levelCount = 0;
          this.levelFrames = 0;
          this.port.postMessage({ type: 'level', level });
        }
      }
    }

    return true;
  }
}

class SpeakerRing {
  constructor() {
    this.buf = new Int16Array(MAX_PLAY_SAMPLES);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
  }

  push(samples) {
    const n = samples.length;
    if (n <= 0) return;
    if (n >= MAX_PLAY_SAMPLES) {
      const start = n - MAX_PLAY_SAMPLES;
      this.buf.set(samples.subarray(start), 0);
      this.readIdx = 0;
      this.writeIdx = 0;
      this.count = MAX_PLAY_SAMPLES;
      return;
    }
    const overflow = this.count + n - MAX_PLAY_SAMPLES;
    if (overflow > 0) {
      this.readIdx = (this.readIdx + overflow) % MAX_PLAY_SAMPLES;
      this.count -= overflow;
    }
    const first = Math.min(n, MAX_PLAY_SAMPLES - this.writeIdx);
    this.buf.set(samples.subarray(0, first), this.writeIdx);
    const rest = n - first;
    if (rest > 0) this.buf.set(samples.subarray(first), 0);
    this.writeIdx = (this.writeIdx + n) % MAX_PLAY_SAMPLES;
    this.count += n;
  }

  readSample() {
    if (this.count === 0) return 0;
    const s = this.buf[this.readIdx];
    this.readIdx += 1;
    if (this.readIdx === MAX_PLAY_SAMPLES) this.readIdx = 0;
    this.count -= 1;
    return s / 0x8000;
  }
}

class CallPlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const init = options?.processorOptions || {};
    this.muted = Boolean(init.muted);
    this.speakers = new Map();
    this.levelSum = 0;
    this.levelCount = 0;
    this.quanta = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'push') {
        if (this.muted) return;
        const uin = msg.uin;
        const samples = msg.samples;
        if (typeof uin !== 'number' || !(samples instanceof Int16Array)) return;
        let ring = this.speakers.get(uin);
        if (!ring) {
          ring = new SpeakerRing();
          this.speakers.set(uin, ring);
        }
        ring.push(samples);
      } else if (msg.type === 'clear') {
        if (typeof msg.uin === 'number') {
          this.speakers.delete(msg.uin);
        } else {
          this.speakers.clear();
        }
      } else if (msg.type === 'config') {
        if (typeof msg.muted === 'boolean') {
          this.muted = msg.muted;
          if (this.muted) this.speakers.clear();
        }
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    const len = out.length;

    if (this.muted || this.speakers.size === 0) {
      out.fill(0);
      this.quanta += 1;
      if (this.quanta >= PLAYBACK_LEVEL_STRIDE_QUANTA) {
        this.quanta = 0;
        this.levelSum = 0;
        this.levelCount = 0;
        this.port.postMessage({ type: 'level', level: 0 });
      }
      return true;
    }

    for (let i = 0; i < len; i++) {
      let mixed = 0;
      for (const ring of this.speakers.values()) {
        if (ring.count > 0) mixed += ring.readSample();
      }
      if (mixed > 1) mixed = 1;
      else if (mixed < -1) mixed = -1;
      out[i] = mixed;
      this.levelSum += mixed * mixed;
    }
    this.levelCount += len;

    for (const [uin, ring] of this.speakers) {
      if (ring.count === 0) this.speakers.delete(uin);
    }

    this.quanta += 1;
    if (this.quanta >= PLAYBACK_LEVEL_STRIDE_QUANTA) {
      const level = rmsToLevel(this.levelSum, this.levelCount);
      this.quanta = 0;
      this.levelSum = 0;
      this.levelCount = 0;
      this.port.postMessage({ type: 'level', level });
    }

    return true;
  }
}

registerProcessor('weq-call-capture', CallCaptureProcessor);
registerProcessor('weq-call-playback', CallPlaybackProcessor);
