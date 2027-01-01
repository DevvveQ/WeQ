/**
 * 社交星轨纯数学引擎：月度平滑插值、开普勒轨距/角速度映射、防重叠标签布局与格式化工具。
 */

import type { StarOrbitMonthlyCell, StarOrbitNode } from '@weq/service/star-orbit';

export interface InterpolatedStarState {
  node: StarOrbitNode;
  /** 0..1 归一化轨距热度（越大越靠近中心恒星）。 */
  orbitStrength: number;
  /** 0..1 可见度（休眠月份淡出至极微弱远景或隐藏）。 */
  visibility: number;
  /** 插值后的当月等效消息数。 */
  messages: number;
  /** 插值后的双向互动度（0..1）。 */
  reciprocity: number;
  /** 当前最近整月的原始数据（若该月活跃）。 */
  activeCell: StarOrbitMonthlyCell | null;
  /** 是否在当前月份首次入轨。 */
  isNewcomer: boolean;
}

/** Smoothstep 电影感缓动曲线（起止柔和无折角）。 */
export function smoothstep(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

/**
 * 计算单颗星体在浮点时间轴位置 `playhead ∈ [0, months.length - 1]` 处的平滑轨道状态。
 */
export function interpolateNodeAtPlayhead(
  node: StarOrbitNode,
  months: readonly string[],
  playhead: number,
): InterpolatedStarState {
  if (months.length === 0) {
    return {
      node,
      orbitStrength: 0,
      visibility: 0,
      messages: 0,
      reciprocity: 0,
      activeCell: null,
      isNewcomer: false,
    };
  }
  const clamped = Math.min(months.length - 1, Math.max(0, playhead));
  const idxA = Math.floor(clamped);
  const idxB = Math.min(months.length - 1, idxA + 1);
  const frac = smoothstep(clamped - idxA);

  const monthA = months[idxA]!;
  const monthB = months[idxB]!;
  const cellA = node.months[monthA] ?? null;
  const cellB = node.months[monthB] ?? null;

  const nearestIdx = Math.round(clamped);
  const nearestMonth = months[nearestIdx]!;
  const activeCell = node.months[nearestMonth] ?? null;

  // 若前后两月都无记录，检查是否在「已经认识但本月休眠」区间，给予极淡的远景幽灵星体
  const strA = cellA ? cellA.orbitStrength : 0;
  const strB = cellB ? cellB.orbitStrength : 0;
  const visA = cellA ? 1 : monthA >= node.firstMonth && monthA <= node.lastMonth ? 0.14 : 0;
  const visB = cellB ? 1 : monthB >= node.firstMonth && monthB <= node.lastMonth ? 0.14 : 0;

  const orbitStrength = strA + (strB - strA) * frac;
  const visibility = visA + (visB - visA) * frac;
  const messages = (cellA?.total ?? 0) + ((cellB?.total ?? 0) - (cellA?.total ?? 0)) * frac;
  const reciprocity =
    (cellA?.reciprocity ?? node.lifetimeReciprocity) +
    ((cellB?.reciprocity ?? node.lifetimeReciprocity) -
      (cellA?.reciprocity ?? node.lifetimeReciprocity)) *
      frac;

  return {
    node,
    orbitStrength,
    visibility,
    messages,
    reciprocity,
    activeCell,
    isNewcomer: nearestMonth === node.firstMonth && Boolean(activeCell),
  };
}

/**
 * 将归一化热度 `orbitStrength (0..1)` 映射为相对最大轨道半径的比例（0.18..0.92）。
 * 热度越高越靠近中心恒星「我」，叠加微小的个体轨道偏置避免同热星体重叠。
 */
export function orbitRadiusFraction(orbitStrength: number, seed: number): number {
  const s = Math.min(1, Math.max(0, orbitStrength));
  const curved = (1 - s) ** 0.82;
  const jitter = (seed - 0.5) * 0.045;
  return Math.min(0.95, Math.max(0.16, 0.18 + curved * 0.72 + jitter));
}

/**
 * 类开普勒角速度（弧度/秒）：内轨热星公转略快、外轨远星舒缓沉稳。
 */
export function orbitalAngularSpeed(orbitStrength: number, seed: number): number {
  const s = Math.min(1, Math.max(0, orbitStrength));
  const base = 0.09 + s * 0.24;
  const direction = seed >= 0.15 ? 1 : -1; // 大多数顺向公转，少量逆向增层次感
  return base * (0.85 + (seed % 0.3)) * direction;
}

/** 星体视觉半径（px），随当月热度与交互状态柔和缩放。 */
export function starVisualRadius(
  orbitStrength: number,
  visibility: number,
  selected: boolean,
  hovered: boolean,
): number {
  const base = 8.5 + Math.min(1, Math.max(0, orbitStrength)) ** 0.85 * 18.5;
  const visScale = visibility < 0.3 ? 0.58 : 0.78 + visibility * 0.22;
  const focusBoost = selected ? 1.24 : hovered ? 1.14 : 1;
  return base * visScale * focusBoost;
}

export interface LabelCandidate {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  priority: number;
}

/** 贪心防重叠标签筛选：优先保留选中、悬停与最亮核心星体，彻底避免文字糊成一团。 */
export function selectNonOverlappingLabels(
  candidates: readonly LabelCandidate[],
  maxLabels: number,
  padding = 6,
): Set<string> {
  const sorted = [...candidates].sort((a, b) => b.priority - a.priority);
  const placed: LabelCandidate[] = [];
  const accepted = new Set<string>();

  for (const cand of sorted) {
    if (accepted.size >= maxLabels) break;
    let collides = false;
    for (const box of placed) {
      if (
        Math.abs(cand.x - box.x) < (cand.width + box.width) * 0.5 + padding &&
        Math.abs(cand.y - box.y) < (cand.height + box.height) * 0.5 + padding
      ) {
        collides = true;
        break;
      }
    }
    if (!collides) {
      placed.push(cand);
      accepted.add(cand.id);
    }
  }
  return accepted;
}

export function formatMonthZh(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return month;
  return `${match[1]} 年 ${Number(match[2])} 月`;
}

export function formatMonthShort(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return month;
  return `${match[1]}.${match[2]}`;
}

export function formatCompactCount(count: number): string {
  const n = Math.round(count);
  if (n >= 10000) return `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万`;
  return n.toLocaleString('zh-CN');
}

/** 按北京时间（UTC+8）格式化单条采样消息时间，与服务端月度分组口径保持一致。 */
export function formatSampleTime(unixSec: number): string {
  const date = new Date((unixSec + 8 * 3600) * 1000);
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}
