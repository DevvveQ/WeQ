/**
 * 合并转发（合成聊天记录）缺失序号的确定性生成器。
 *
 * 协议里未显式填写 `msgSeq` / `clientSeq` 时，底层 `send-forward.ts` 会回落到
 * `randomUint32()`，导致每条消息都是互不连续的大随机数。这里在导出 `SendForwardNodeInput[]`
 * 之前按目标会话类型补齐：
 *   - **不覆盖**任何已存在的真实正整数 `msgSeq` / `clientSeq`（真实消息作为锚点保留）；
 *   - **确定性**：按 `draftId + scene + 嵌套路径` 播种 PRNG，同一份草稿重复发送或预览结果稳定；
 *   - **数量级贴合实际**：群聊 `40003` 取对数均匀区间 `[3_000, 600_000]`，不填 `clientSeq`；
 *     私聊 `40003` (`ntMsgSeq`) 取 `[100, 5_000]`，`40005` (`clientSeq`) 按发送者独立维护
 *     `1..65_535` 的 16 位递增计数并在长间隔后模拟重登/换端重抽起点；
 *   - **断点分布贴合时间差**：短间隔几乎恒 `+1`，拉长间隔后才按经验概率出现小空洞；
 *   - **引用序号自洽**：未手填的 `reply.origMsgSeq` 优先指向同层早先匹配的正文节点，
 *     否则生成严格早于当前节点的合理序号与时间。
 */

export type ForwardSeqScene = 'group' | 'c2c';

export interface SeqNodeInput {
  time: number;
  msgSeq?: number;
  clientSeq?: number;
  senderKey: string;
}

export interface AssignedNodeSeq {
  msgSeq: number;
  clientSeq?: number;
}

export interface AutoReplyResult {
  origMsgSeq: number;
  origMsgTime?: number;
}

const MAX_UINT32 = 0xffff_ffff;
const MAX_CLIENT_SEQ = 0xffff;

function isValidUint32(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_UINT32;
}

function isValidClientSeq(value: number | undefined): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_CLIENT_SEQ
  );
}

/** FNV-1a 32-bit 字符串哈希，用来从草稿 id / 场景 / 层级派生稳定种子。 */
function hashSeed(input: string): number {
  let hash = 0x811c_9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x0100_0193);
  }
  return hash >>> 0 || 1;
}

/** 轻量确定性 PRNG（mulberry32），返回 `[0, 1)`。 */
export function createSeededRng(seed: string): () => number {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function randInt(min: number, max: number, rng: () => number): number {
  if (max <= min) return min;
  return min + Math.floor(rng() * (max - min + 1));
}

function wrapClientSeq(value: number): number {
  return ((((value - 1) % MAX_CLIENT_SEQ) + MAX_CLIENT_SEQ) % MAX_CLIENT_SEQ) + 1;
}

/** 对数均匀采样会话起步 `msgSeq`，避免扎堆在同一个量级。 */
export function sampleBaseSeq(scene: ForwardSeqScene, rng: () => number): number {
  const [lo, hi] = scene === 'group' ? [3_000, 600_000] : [100, 5_000];
  const raw = Math.round(Math.exp(Math.log(lo) + rng() * (Math.log(hi) - Math.log(lo))));
  return Math.max(2, Math.min(MAX_UINT32, raw));
}

/** 按相邻两条消息时间差采样 `msgSeq` 步长（经验分布：短间隔几乎恒 `+1`）。 */
export function sampleMsgSeqStep(dtSec: number, scene: ForwardSeqScene, rng: () => number): number {
  const u = rng();
  const dt = Math.max(0, Number.isFinite(dtSec) ? dtSec : 0);
  if (scene === 'group') {
    if (dt <= 5) return 1;
    if (dt <= 60) return u < 0.988 ? 1 : 2;
    if (dt <= 600) return u < 0.967 ? 1 : u < 0.985 ? 2 : randInt(3, 8, rng);
    if (dt <= 3_600) return u < 0.948 ? 1 : u < 0.975 ? randInt(2, 4, rng) : randInt(5, 18, rng);
    if (dt <= 86_400) return u < 0.865 ? 1 : u < 0.954 ? randInt(2, 5, rng) : randInt(6, 30, rng);
    return u < 0.546 ? 1 : u < 0.723 ? randInt(2, 5, rng) : randInt(6, 40, rng);
  }
  if (dt <= 5) return 1;
  if (dt <= 60) return u < 0.989 ? 1 : 2;
  if (dt <= 600) return u < 0.96 ? 1 : u < 0.992 ? 2 : randInt(3, 6, rng);
  if (dt <= 3_600) return u < 0.932 ? 1 : randInt(2, 5, rng);
  if (dt <= 86_400) return u < 0.946 ? 1 : u < 0.98 ? randInt(2, 5, rng) : randInt(6, 15, rng);
  return u < 0.885 ? 1 : u < 0.908 ? randInt(2, 5, rng) : randInt(6, 25, rng);
}

/** 私聊 `clientSeq`（40005）：按发送者独立递增并在长间隔后模拟重登/换端重抽起点。 */
function nextClientSeq(prev: number | undefined, dtSec: number, rng: () => number): number {
  if (prev === undefined) return randInt(1, MAX_CLIENT_SEQ, rng);
  const dt = Math.max(0, Number.isFinite(dtSec) ? dtSec : 0);
  const u = rng();
  if (dt <= 60) {
    if (u < 0.95) return wrapClientSeq(prev + 1);
    if (u < 0.99) return wrapClientSeq(prev + 2);
    return randInt(1, MAX_CLIENT_SEQ, rng);
  }
  if (dt <= 600) {
    if (u < 0.84) return wrapClientSeq(prev + 1);
    if (u < 0.92) return wrapClientSeq(prev + randInt(2, 4, rng));
    return randInt(1, MAX_CLIENT_SEQ, rng);
  }
  if (dt <= 3_600) {
    return u < 0.6 ? wrapClientSeq(prev + 1) : randInt(1, MAX_CLIENT_SEQ, rng);
  }
  if (dt <= 86_400) {
    return u < 0.25 ? wrapClientSeq(prev + 1) : randInt(1, MAX_CLIENT_SEQ, rng);
  }
  return u < 0.03 ? wrapClientSeq(prev + 1) : randInt(1, MAX_CLIENT_SEQ, rng);
}

function deltaSeconds(prevTime: number, nextTime: number): number {
  if (prevTime > 0 && nextTime > 0) return Math.max(0, nextTime - prevTime);
  return 10;
}

/**
 * 为一层合并转发节点分配单调、低断点、量级贴合实际的序号。
 *
 * - 已有合法正整数 `msgSeq` 作为锚点原样保留，在其前后/中间做保序插值或推进；
 * - 私聊场景额外按 `senderKey` 维护独立的 16 位 `clientSeq` 序列；
 * - 群聊场景不生成 `clientSeq`（与真实 `group_msg_table` 一致）。
 */
export function assignNodeSequences(
  items: readonly SeqNodeInput[],
  scene: ForwardSeqScene,
  seed: string,
): AssignedNodeSeq[] {
  const count = items.length;
  if (count === 0) return [];
  const rng = createSeededRng(seed);
  const msgSeqs = new Array<number>(count);
  const anchors: number[] = [];

  for (let i = 0; i < count; i += 1) {
    const raw = items[i]!.msgSeq;
    if (isValidUint32(raw)) {
      msgSeqs[i] = raw;
      anchors.push(i);
    }
  }

  if (anchors.length === 0) {
    let cursor = sampleBaseSeq(scene, rng);
    msgSeqs[0] = cursor;
    for (let i = 1; i < count; i += 1) {
      const step = sampleMsgSeqStep(deltaSeconds(items[i - 1]!.time, items[i]!.time), scene, rng);
      cursor = Math.min(MAX_UINT32, cursor + step);
      msgSeqs[i] = cursor;
    }
  } else {
    // 1. 首个锚点之前：从锚点往前倒推，保证不低于 1 且尽可能严格递增。
    const first = anchors[0]!;
    if (first > 0) {
      const firstSeq = msgSeqs[first]!;
      if (firstSeq > first) {
        const steps = new Array<number>(first).fill(1);
        let slack = firstSeq - 1 - first;
        for (let i = first - 1; i >= 0 && slack > 0; i -= 1) {
          const desired =
            sampleMsgSeqStep(deltaSeconds(items[i]!.time, items[i + 1]!.time), scene, rng) - 1;
          const extra = Math.min(slack, desired);
          steps[i]! += extra;
          slack -= extra;
        }
        let cursor = firstSeq;
        for (let i = first - 1; i >= 0; i -= 1) {
          cursor -= steps[i]!;
          msgSeqs[i] = cursor;
        }
      } else {
        for (let i = 0; i < first; i += 1) {
          msgSeqs[i] = Math.max(1, 1 + Math.floor((i * Math.max(0, firstSeq - 1)) / first));
        }
      }
    }

    // 2. 相邻锚点之间：空间足够则严格递增并按 Δt 分配额外空洞，不足则保序压缩。
    for (let a = 0; a < anchors.length - 1; a += 1) {
      const left = anchors[a]!;
      const right = anchors[a + 1]!;
      const span = right - left;
      if (span <= 1) continue;
      const leftSeq = msgSeqs[left]!;
      const rightSeq = msgSeqs[right]!;
      const gap = rightSeq - leftSeq;
      if (gap >= span) {
        const steps = new Array<number>(span).fill(1);
        let slack = gap - span;
        for (let offset = 0; offset < span && slack > 0; offset += 1) {
          const idx = left + offset;
          const desired =
            sampleMsgSeqStep(deltaSeconds(items[idx]!.time, items[idx + 1]!.time), scene, rng) - 1;
          const extra = Math.min(slack, desired);
          steps[offset]! += extra;
          slack -= extra;
        }
        let cursor = leftSeq;
        for (let offset = 0; offset < span - 1; offset += 1) {
          cursor += steps[offset]!;
          msgSeqs[left + 1 + offset] = cursor;
        }
      } else if (gap > 0) {
        for (let offset = 1; offset < span; offset += 1) {
          msgSeqs[left + offset] = leftSeq + Math.floor((offset * gap) / span);
        }
      } else {
        // 锚点本身倒挂时保持原锚点不动，中间槽位从左锚点起小幅推进。
        for (let offset = 1; offset < span; offset += 1) {
          msgSeqs[left + offset] = Math.min(MAX_UINT32, leftSeq + offset);
        }
      }
    }

    // 3. 最后一个锚点之后：向后按 Δt 递增。
    const last = anchors[anchors.length - 1]!;
    let cursor = msgSeqs[last]!;
    for (let i = last + 1; i < count; i += 1) {
      const step = sampleMsgSeqStep(deltaSeconds(items[i - 1]!.time, items[i]!.time), scene, rng);
      cursor = Math.min(MAX_UINT32, cursor + step);
      msgSeqs[i] = cursor;
    }
  }

  if (scene === 'group') {
    return msgSeqs.map((msgSeq) => ({ msgSeq }));
  }

  // 私聊：按发送者独立维护 16 位 clientSeq（40005），已有合法显式值不覆盖。
  const senderState = new Map<string, { seq: number; time: number }>();
  return items.map((item, i) => {
    const prev = senderState.get(item.senderKey);
    const explicit = isValidUint32(item.clientSeq) ? item.clientSeq : undefined;
    const seq =
      explicit ??
      nextClientSeq(
        prev && isValidClientSeq(prev.seq) ? prev.seq : undefined,
        prev ? deltaSeconds(prev.time, item.time) : 0,
        rng,
      );
    senderState.set(item.senderKey, { seq, time: item.time });
    return { msgSeq: msgSeqs[i]!, clientSeq: seq };
  });
}

/**
 * 为未手填 `origMsgSeq` 的引用段生成自洽的序号与时间：
 *   - 优先匹配同层更早、且正文完全一致（若填写了 `origSenderUin` 则同时核对 UIN）的节点；
 *   - 未命中（引用包外历史消息）则落在当前节点之前不久的合理位置。
 */
export function resolveAutoReply(
  nodeIndex: number,
  reply: { origSenderUin?: number; origMsgTime?: number; summary?: string },
  nodes: readonly { time: number; senderUin?: string; plainText: string }[],
  assigned: readonly AssignedNodeSeq[],
  scene: ForwardSeqScene,
  rng: () => number,
): AutoReplyResult {
  const targetSeqOf = (index: number): number => {
    const seq = assigned[index]!;
    return scene === 'group' ? seq.msgSeq : (seq.clientSeq ?? seq.msgSeq);
  };

  if (reply.summary && reply.summary.length > 0) {
    const expectedUin = reply.origSenderUin ? String(reply.origSenderUin) : '';
    for (let i = nodeIndex - 1; i >= 0; i -= 1) {
      const candidate = nodes[i]!;
      if (expectedUin && candidate.senderUin !== expectedUin) continue;
      if (candidate.plainText === reply.summary) {
        return {
          origMsgSeq: targetSeqOf(i),
          ...(reply.origMsgTime === undefined && candidate.time > 0
            ? { origMsgTime: candidate.time }
            : {}),
        };
      }
    }
  }

  const current = assigned[nodeIndex]!;
  const currentTime = nodes[nodeIndex]?.time ?? 0;
  const fallbackTime =
    reply.origMsgTime === undefined && currentTime > 0
      ? Math.max(1, currentTime - randInt(5, 180, rng))
      : undefined;

  if (scene === 'group') {
    const upperGap = Math.min(15, Math.max(1, current.msgSeq - 1));
    const origMsgSeq = current.msgSeq > 1 ? current.msgSeq - randInt(1, upperGap, rng) : 1;
    return {
      origMsgSeq,
      ...(fallbackTime !== undefined ? { origMsgTime: fallbackTime } : {}),
    };
  }

  // 私聊：若指定了被引用者且前序有其发言，从其最近一条 clientSeq 略往前退；否则从当前节点退。
  const expectedUin = reply.origSenderUin ? String(reply.origSenderUin) : '';
  let baseClientSeq = current.clientSeq ?? current.msgSeq;
  if (expectedUin) {
    for (let i = nodeIndex - 1; i >= 0; i -= 1) {
      if (nodes[i]?.senderUin === expectedUin) {
        baseClientSeq = assigned[i]!.clientSeq ?? assigned[i]!.msgSeq;
        break;
      }
    }
  }
  const offset = randInt(1, 10, rng);
  const origMsgSeq =
    baseClientSeq <= MAX_CLIENT_SEQ
      ? wrapClientSeq(baseClientSeq - offset)
      : Math.max(1, baseClientSeq - offset);
  return {
    origMsgSeq,
    ...(fallbackTime !== undefined ? { origMsgTime: fallbackTime } : {}),
  };
}
