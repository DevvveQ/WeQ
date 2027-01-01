/**
 * 单会话按分钟密度聚类的高能刷屏探测引擎（纯函数、离线可测）。
 *
 * 综合指标：
 * - 分钟消息密度（messageCount）
 * - 同时参与人数（senderCount）
 * - 贴表情 / 回应活跃度（reactionCount）
 * - 撤回活跃度（recallCount）
 * - 表情包 / 刷图活跃度（stickerCount）
 */

import { segmentWords } from '../text_segment';
import type { ChatTheaterConvKind, ChatTheaterHighlightClip, MinuteBucket } from './types';

export interface MinuteScanRow {
  msgId: string;
  sendTime: number;
  senderKey: string;
  reactionCount: number;
  isRecalled: boolean;
  isSticker: boolean;
  isGrayTip: boolean;
}

export interface ClipCandidate {
  id: string;
  startMinuteTs: number;
  endMinuteTs: number;
  startTime: number;
  endTime: number;
  durationSec: number;
  messageCount: number;
  peakPerMinute: number;
  peakMinuteTs: number;
  participantCount: number;
  reactionCount: number;
  recallCount: number;
  stickerCount: number;
  energyScore: number;
  sparkline: number[];
  sparklineStartMinute: number;
}

export interface BurstDetectionOptions {
  kind: ChatTheaterConvKind;
  conv: string;
  maxClips?: number;
  minBurstMessages?: number;
  /** 相邻高能分钟之间允许桥接的最大冷却分钟数（默认 2 分钟）。 */
  maxBridgeGapMinutes?: number;
  /** 单段高能片段最长持续分钟数，超过则在局部低谷切分（默认 20 分钟）。 */
  maxClipMinutes?: number;
}

export interface BurstDetectionOutput {
  totalMessages: number;
  activeMinutes: number;
  baselinePerMinute: number;
  buckets: MinuteBucket[];
  candidates: ClipCandidate[];
}

const MAX_SPARKLINE_BARS = 24;

function percentile(sortedAsc: readonly number[], p: number): number {
  if (!sortedAsc.length) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((sortedAsc.length - 1) * p)));
  return sortedAsc[idx]!;
}

/** 计算单分钟的能量值。 */
export function computeMinuteEnergy(bucket: {
  messageCount: number;
  senderCount: number;
  reactionCount: number;
  recallCount: number;
  stickerCount: number;
}): number {
  const multiSpeakerBoost = 1 + Math.min(Math.max(0, bucket.senderCount - 1), 8) * 0.22;
  const raw =
    bucket.messageCount * multiSpeakerBoost +
    bucket.reactionCount * 1.4 +
    bucket.recallCount * 2.2 +
    bucket.stickerCount * 0.35;
  return Math.round(raw * 100) / 100;
}

interface InternalBucket {
  minuteTs: number;
  messageCount: number;
  senders: Set<string>;
  reactionCount: number;
  recallCount: number;
  stickerCount: number;
  minTime: number;
  maxTime: number;
  energyScore: number;
}

function buildSparkline(
  bucketMap: Map<number, InternalBucket>,
  startMinuteTs: number,
  endMinuteTs: number,
): { sparkline: number[]; sparklineStartMinute: number } {
  // 左右各带 2 分钟上下文，便于一眼看出刷屏陡升陡降曲线。
  const paddedStart = startMinuteTs - 120;
  const paddedEnd = endMinuteTs + 120;
  const raw: number[] = [];
  for (let ts = paddedStart; ts <= paddedEnd; ts += 60) {
    raw.push(bucketMap.get(ts)?.messageCount ?? 0);
  }
  if (raw.length <= MAX_SPARKLINE_BARS) {
    return { sparkline: raw, sparklineStartMinute: paddedStart };
  }
  // 过长片段均匀折叠成 24 柱，每柱取区间峰值保留尖峰感。
  const resampled: number[] = [];
  const step = raw.length / MAX_SPARKLINE_BARS;
  for (let i = 0; i < MAX_SPARKLINE_BARS; i += 1) {
    const from = Math.floor(i * step);
    const to = Math.max(from + 1, Math.floor((i + 1) * step));
    let peak = 0;
    for (let j = from; j < to && j < raw.length; j += 1) {
      if (raw[j]! > peak) peak = raw[j]!;
    }
    resampled.push(peak);
  }
  return { sparkline: resampled, sparklineStartMinute: paddedStart };
}

function splitLongCluster(cluster: InternalBucket[], maxClipMinutes: number): InternalBucket[][] {
  if (cluster.length === 0) return [];
  const spanMin =
    Math.floor((cluster[cluster.length - 1]!.minuteTs - cluster[0]!.minuteTs) / 60) + 1;
  if (spanMin <= maxClipMinutes || cluster.length <= 3) return [cluster];

  // 在中间 60% 区域找能量最低点切开，避免拦腰截断峰值瞬间。
  const lowIdxStart = Math.max(1, Math.floor(cluster.length * 0.25));
  const lowIdxEnd = Math.min(cluster.length - 1, Math.ceil(cluster.length * 0.75));
  let splitAt = lowIdxStart;
  let lowest = Infinity;
  for (let i = lowIdxStart; i < lowIdxEnd; i += 1) {
    if (cluster[i]!.energyScore < lowest) {
      lowest = cluster[i]!.energyScore;
      splitAt = i;
    }
  }
  const left = cluster.slice(0, splitAt);
  const right = cluster.slice(splitAt);
  return [...splitLongCluster(left, maxClipMinutes), ...splitLongCluster(right, maxClipMinutes)];
}

/** 从轻量化消息扫描行聚类出 Top 高能刷屏片段候选。 */
export function detectBurstClips(
  rows: readonly MinuteScanRow[],
  options: BurstDetectionOptions,
): BurstDetectionOutput {
  const maxClips = Math.max(1, Math.min(30, options.maxClips ?? 12));
  const minBurstMessages = Math.max(2, options.minBurstMessages ?? 4);
  const maxBridgeGapMinutes = Math.max(0, options.maxBridgeGapMinutes ?? 2);
  const maxClipMinutes = Math.max(5, options.maxClipMinutes ?? 20);

  const bucketMap = new Map<number, InternalBucket>();
  let totalMessages = 0;

  for (const row of rows) {
    if (!Number.isFinite(row.sendTime) || row.sendTime <= 0) continue;
    if (row.isGrayTip && !row.isRecalled) continue;
    totalMessages += 1;
    const minuteTs = Math.floor(row.sendTime / 60) * 60;
    let bucket = bucketMap.get(minuteTs);
    if (!bucket) {
      bucket = {
        minuteTs,
        messageCount: 0,
        senders: new Set(),
        reactionCount: 0,
        recallCount: 0,
        stickerCount: 0,
        minTime: row.sendTime,
        maxTime: row.sendTime,
        energyScore: 0,
      };
      bucketMap.set(minuteTs, bucket);
    }
    bucket.messageCount += 1;
    if (row.senderKey) bucket.senders.add(row.senderKey);
    bucket.reactionCount += Math.max(0, row.reactionCount);
    if (row.isRecalled) bucket.recallCount += 1;
    if (row.isSticker) bucket.stickerCount += 1;
    if (row.sendTime < bucket.minTime) bucket.minTime = row.sendTime;
    if (row.sendTime > bucket.maxTime) bucket.maxTime = row.sendTime;
  }

  const sortedBuckets = [...bucketMap.values()].sort((a, b) => a.minuteTs - b.minuteTs);
  for (const b of sortedBuckets) {
    b.energyScore = computeMinuteEnergy({
      messageCount: b.messageCount,
      senderCount: b.senders.size,
      reactionCount: b.reactionCount,
      recallCount: b.recallCount,
      stickerCount: b.stickerCount,
    });
  }

  const publicBuckets: MinuteBucket[] = sortedBuckets.map((b) => ({
    minuteTs: b.minuteTs,
    messageCount: b.messageCount,
    senderCount: b.senders.size,
    reactionCount: b.reactionCount,
    recallCount: b.recallCount,
    stickerCount: b.stickerCount,
    energyScore: b.energyScore,
  }));

  if (sortedBuckets.length === 0) {
    return {
      totalMessages: 0,
      activeMinutes: 0,
      baselinePerMinute: 0,
      buckets: [],
      candidates: [],
    };
  }

  const countsAsc = sortedBuckets.map((b) => b.messageCount).sort((a, b) => a - b);
  const energiesAsc = sortedBuckets.map((b) => b.energyScore).sort((a, b) => a - b);
  const baselinePerMinute = Math.round(percentile(countsAsc, 0.5) * 100) / 100;
  const medianEnergy = percentile(energiesAsc, 0.5);
  const p75Energy = percentile(energiesAsc, 0.75);

  // 自适应高能阈值：既能在大群里挑出真正刷屏，也能在安静私聊里发现密集对话波峰。
  const hotThreshold = Math.max(
    Math.min(minBurstMessages, 4),
    p75Energy * 1.55,
    medianEnergy * 2.1,
  );
  // 延续波峰的次级阈值（避免高潮中间喘口气的一分钟被硬截断）。
  const warmThreshold = Math.max(2, hotThreshold * 0.55);

  const buildClusters = (threshold: number, warm: number): InternalBucket[][] => {
    const rawClusters: InternalBucket[][] = [];
    let current: InternalBucket[] = [];
    for (const bucket of sortedBuckets) {
      const isHot = bucket.energyScore >= threshold;
      const isWarm = bucket.energyScore >= warm;
      if (current.length === 0) {
        if (isHot) current.push(bucket);
        continue;
      }
      const last = current[current.length - 1]!;
      const gapMinutes = Math.floor((bucket.minuteTs - last.minuteTs) / 60) - 1;
      if (gapMinutes <= maxBridgeGapMinutes && (isHot || isWarm)) {
        current.push(bucket);
      } else {
        rawClusters.push(current);
        current = isHot ? [bucket] : [];
      }
    }
    if (current.length > 0) rawClusters.push(current);
    return rawClusters;
  };

  let rawClusters = buildClusters(hotThreshold, warmThreshold);
  // 兜底：若整段历史较平缓、没有任何分钟超过严格阈值，则放宽到活跃度前 25% 以便仍有看点。
  if (rawClusters.length === 0 && totalMessages >= minBurstMessages) {
    const fallbackThreshold = Math.max(2, p75Energy);
    rawClusters = buildClusters(fallbackThreshold, Math.max(1.5, fallbackThreshold * 0.5));
  }

  const expandedClusters: InternalBucket[][] = [];
  for (const cluster of rawClusters) {
    // 补全集群中间桥接的普通消息分钟（让回放不缺中间过渡句）。
    const startMin = cluster[0]!.minuteTs;
    const endMin = cluster[cluster.length - 1]!.minuteTs;
    const filled: InternalBucket[] = [];
    for (let ts = startMin; ts <= endMin; ts += 60) {
      const b = bucketMap.get(ts);
      if (b) filled.push(b);
    }
    // 左右各尝试顺带 1 分钟相邻铺垫/收尾（仅当该相邻分钟本身有消息）。
    const lead = bucketMap.get(startMin - 60);
    if (lead && lead.messageCount >= 1) filled.unshift(lead);
    const tail = bucketMap.get(endMin + 60);
    if (tail && tail.messageCount >= 1) filled.push(tail);

    for (const part of splitLongCluster(filled, maxClipMinutes)) {
      expandedClusters.push(part);
    }
  }

  const candidates: ClipCandidate[] = [];
  for (const part of expandedClusters) {
    let messageCount = 0;
    let peakPerMinute = 0;
    let peakMinuteTs = part[0]!.minuteTs;
    let peakEnergy = 0;
    let totalEnergy = 0;
    let reactionCount = 0;
    let recallCount = 0;
    let stickerCount = 0;
    let startTime = Infinity;
    let endTime = 0;
    const senders = new Set<string>();

    for (const b of part) {
      messageCount += b.messageCount;
      reactionCount += b.reactionCount;
      recallCount += b.recallCount;
      stickerCount += b.stickerCount;
      totalEnergy += b.energyScore;
      if (b.messageCount > peakPerMinute) {
        peakPerMinute = b.messageCount;
        peakMinuteTs = b.minuteTs;
      }
      if (b.energyScore > peakEnergy) peakEnergy = b.energyScore;
      if (b.minTime < startTime) startTime = b.minTime;
      if (b.maxTime > endTime) endTime = b.maxTime;
      for (const s of b.senders) senders.add(s);
    }

    if (messageCount < minBurstMessages) continue;
    const participantCount = Math.max(1, senders.size);
    const startMinuteTs = part[0]!.minuteTs;
    const endMinuteTs = part[part.length - 1]!.minuteTs;
    const durationSec = Math.max(1, endTime - startTime);
    const clipScore =
      Math.round(
        (peakEnergy * 0.45 +
          totalEnergy * 0.35 +
          Math.min(participantCount, 15) * 1.8 +
          reactionCount * 1.2 +
          recallCount * 2.5) *
          100,
      ) / 100;

    const { sparkline, sparklineStartMinute } = buildSparkline(
      bucketMap,
      startMinuteTs,
      endMinuteTs,
    );

    candidates.push({
      id: `${options.kind}:${options.conv}:${startTime}-${endTime}`,
      startMinuteTs,
      endMinuteTs,
      startTime,
      endTime,
      durationSec,
      messageCount,
      peakPerMinute,
      peakMinuteTs,
      participantCount,
      reactionCount,
      recallCount,
      stickerCount,
      energyScore: clipScore,
      sparkline,
      sparklineStartMinute,
    });
  }

  // 按综合能量降序排序，去除时间重叠的次优片段。
  candidates.sort(
    (a, b) =>
      b.energyScore - a.energyScore || b.peakPerMinute - a.peakPerMinute || b.endTime - a.endTime,
  );

  const selected: ClipCandidate[] = [];
  for (const cand of candidates) {
    const overlaps = selected.some(
      (kept) => cand.startTime <= kept.endTime + 60 && cand.endTime >= kept.startTime - 60,
    );
    if (overlaps) continue;
    selected.push(cand);
    if (selected.length >= maxClips) break;
  }

  return {
    totalMessages,
    activeMinutes: sortedBuckets.length,
    baselinePerMinute,
    buckets: publicBuckets,
    candidates: selected,
  };
}

const NOISE_BRACKET_RE = /\[(?:图片|表情|语音|视频|文件|动画表情|撤回了一条消息|聊天记录|卡片)\]/g;
const STOPWORDS = new Set([
  '一个',
  '什么',
  '怎么',
  '这个',
  '那个',
  '不是',
  '可以',
  '就是',
  '真的',
  '感觉',
  '觉得',
  '还是',
  '但是',
  '因为',
  '所以',
  '如果',
  '已经',
  '现在',
  '知道',
  '没有',
  '不要',
  '一下',
  '有点',
  '应该',
  '其实',
  '我们',
  '你们',
  '他们',
  '自己',
  '时候',
  '今天',
  '明天',
  '昨天',
  '哈哈哈',
  '哈哈',
  '呵呵',
]);

function fallbackTokenize(text: string): string[] {
  const cleaned = text
    .replace(NOISE_BRACKET_RE, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@\S+/g, ' ');
  const tokens: string[] = [];
  // 英文/数字词
  const ascii = cleaned.match(/[A-Za-z][A-Za-z0-9_-]{1,16}/g);
  if (ascii) {
    for (const w of ascii) {
      const lower = w.toLowerCase();
      if (!STOPWORDS.has(lower)) tokens.push(lower);
    }
  }
  // 中文连续片段切 2~4 字词干（离线无结巴词典时的兜底提取）
  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]{2,}/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length <= 4) {
        if (!STOPWORDS.has(run)) tokens.push(run);
        continue;
      }
      for (let i = 0; i <= run.length - 2; i += 2) {
        const chunk = run.slice(i, Math.min(run.length, i + 2));
        if (chunk.length >= 2 && !STOPWORDS.has(chunk)) tokens.push(chunk);
      }
    }
  }
  return tokens;
}

export interface HighlightTextSample {
  text: string;
  senderName: string;
  sendTime: number;
  reactionCount: number;
  isRecalled?: boolean;
}

/** 为候选高能片段提取摘要关键词与最具代表性的一句话。 */
export function extractClipSummary(
  samples: readonly HighlightTextSample[],
  peakMinuteTs: number,
): Pick<ChatTheaterHighlightClip, 'keywords' | 'sampleQuote' | 'sampleSenderName'> {
  const freq = new Map<string, number>();
  let bestQuote = '';
  let bestSender = '';
  let bestQuoteScore = -1;

  for (const sample of samples) {
    const clean = sample.text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    // 优先复用结巴分词，未加载时无缝回退轻量分词器。
    const stripped = clean.replace(NOISE_BRACKET_RE, ' ').trim();
    if (stripped) {
      const words = segmentWords(stripped);
      const effectiveWords = words.length > 0 ? words : fallbackTokenize(stripped);
      for (const word of effectiveWords) {
        if (word.length < 2 || STOPWORDS.has(word)) continue;
        freq.set(word, (freq.get(word) ?? 0) + 1);
      }
    }

    // 代表句打分：靠近峰值分钟、长度适中、含情绪标点或贴表情加分，排除纯占位符。
    const contentWithoutBrackets = clean.replace(NOISE_BRACKET_RE, '').trim();
    if (contentWithoutBrackets.length < 3) continue;
    let score = 10;
    const distFromPeak = Math.abs(sample.sendTime - (peakMinuteTs + 30));
    if (distFromPeak <= 90) score += 8;
    else if (distFromPeak <= 240) score += 4;
    if (contentWithoutBrackets.length >= 6 && contentWithoutBrackets.length <= 48) score += 6;
    if (/[!！?？~…]|哈哈|卧槽|离谱|牛|笑死|绝了|草/.test(contentWithoutBrackets)) score += 5;
    score += Math.min(10, sample.reactionCount * 3);
    if (sample.isRecalled) score += 2;
    if (score > bestQuoteScore) {
      bestQuoteScore = score;
      bestQuote = clean.length > 68 ? `${clean.slice(0, 67)}…` : clean;
      bestSender = sample.senderName;
    }
  }

  const keywords = [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([word]) => word);

  if (!bestQuote && samples.length > 0) {
    const fallback = samples.find((s) => s.text.trim().length > 0);
    if (fallback) {
      const text = fallback.text.replace(/\s+/g, ' ').trim();
      bestQuote = text.length > 68 ? `${text.slice(0, 67)}…` : text;
      bestSender = fallback.senderName;
    }
  }

  return {
    keywords,
    sampleQuote: bestQuote || '（多媒体高能刷屏片段）',
    sampleSenderName: bestSender,
  };
}
