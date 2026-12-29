/**
 * 确定性伪随机数发生器（Mulberry32），供大库造数工厂生成可复现的测试数据。
 */

const UID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/** 将数字或字符串种子归一为非零 32 位无符号整数（FNV-1a 哈希）。 */
export function normalizeSeed(seed: number | string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    const u32 = seed >>> 0;
    return u32 === 0 ? 0x9e3779b9 : u32;
  }
  const text = String(seed);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash === 0 ? 0x9e3779b9 : hash;
}

export class SeededPrng {
  private state: number;

  constructor(seed: number | string) {
    this.state = normalizeSeed(seed);
  }

  /** 返回 [0, 1) 区间内确定性浮点数。 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** 返回 [min, max] 闭区间整数。 */
  int(min: number, max: number): number {
    if (max <= min) return min;
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** 以概率 `prob` 返回 true。 */
  bool(prob: number): boolean {
    if (prob <= 0) return false;
    if (prob >= 1) return true;
    return this.next() < prob;
  }

  /** 从非空数组中确定性挑选一项。 */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('SeededPrng.pick() requires a non-empty array');
    return items[this.int(0, items.length - 1)]!;
  }

  /**
   * 幂律/长尾偏斜索引（返回 [0, size - 1]）。
   * `exponent > 1` 时头部会话（热门群 / 密友）拿到大部分消息，其余会话形成长尾。
   */
  skewedIndex(size: number, exponent = 2.4): number {
    if (size <= 1) return 0;
    const u = this.next();
    const index = Math.floor(u ** exponent * size);
    return Math.min(size - 1, Math.max(0, index));
  }

  /** 生成合法的 QQ NT UID（`u_` 前缀 + 22 位 URL-safe 字符，符合生产正则与 GLOB 约定）。 */
  uid(length = 22): string {
    let out = 'u_';
    for (let i = 0; i < length; i++) {
      out += UID_ALPHABET[this.int(0, UID_ALPHABET.length - 1)]!;
    }
    return out;
  }
}
