/**
 * 舞台高清 WebM 视频录制 & 舞台 PNG 截图导出器。
 *
 * 采用高分辨率 Offscreen Canvas 舞台渲染 + `canvas.captureStream(30)` + `MediaRecorder`：
 * - 读取当前主题/皮肤的 `--weq-*` 计算色值，浅色/深色与各皮肤视觉一致；
 * - 完整演绎气泡滑入、贴表情弹出、冷场压缩闪示、防撤回 1.2s 彩蛋淡出变灰条；
 * - 实时回报录制进度并支持中止；
 * - 在不支持 `MediaRecorder` / `captureStream` 的 Web/Remote 环境中优雅探测并提示使用离线 HTML 或 PNG。
 */

import { formatClock as formatBeijingClock } from '@weq/time';
import { buildTheaterSchedule } from './coldGap';
import type { TheaterMessageItem, TheaterPacket, TheaterPrivacyMode } from './types';

export interface WebmSupportStatus {
  supported: boolean;
  mimeType: string;
  reason?: string;
}

export function checkWebmExportSupport(): WebmSupportStatus {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { supported: false, mimeType: '', reason: '当前运行环境不支持浏览器视频录制' };
  }
  if (typeof MediaRecorder === 'undefined') {
    return {
      supported: false,
      mimeType: '',
      reason: '当前浏览器不支持 MediaRecorder，建议使用「离线互动 HTML」或「舞台 PNG 截图」',
    };
  }
  const probe = document.createElement('canvas');
  if (typeof probe.captureStream !== 'function') {
    return {
      supported: false,
      mimeType: '',
      reason: '当前浏览器不支持 Canvas 视频流录制，建议使用「离线互动 HTML」或「舞台 PNG 截图」',
    };
  }
  const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return { supported: true, mimeType: mime };
    }
  }
  return {
    supported: false,
    mimeType: '',
    reason: '当前浏览器未提供 WebM 编码器，建议使用「离线互动 HTML」或「舞台 PNG 截图」',
  };
}

interface StagePalette {
  bgTop: string;
  bgBottom: string;
  headerBg: string;
  border: string;
  fg: string;
  fgMuted: string;
  accent: string;
  bubbleOther: string;
  bubbleMine: string;
  bubbleMineFg: string;
  pillBg: string;
}

export function readStagePalette(): StagePalette {
  const isDark =
    typeof document !== 'undefined' &&
    (document.documentElement.getAttribute('data-theme') === 'dark' ||
      document.documentElement.classList.contains('dark'));
  const style =
    typeof window !== 'undefined' ? window.getComputedStyle(document.documentElement) : null;
  const pick = (name: string, fallback: string) => style?.getPropertyValue(name).trim() || fallback;

  return {
    bgTop: isDark ? '#121822' : '#f8fbff',
    bgBottom: isDark ? '#0e131a' : '#f2f7fd',
    headerBg: isDark ? 'rgba(24, 31, 42, 0.92)' : 'rgba(255, 255, 255, 0.92)',
    border: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.12)',
    fg: pick('--weq-fg-primary', isDark ? '#edf2f7' : '#182230'),
    fgMuted: pick('--weq-fg-muted', isDark ? '#94a3b8' : '#64748b'),
    accent: pick('--weq-accent-effective', isDark ? '#3aa0ff' : '#0099ff'),
    bubbleOther: pick('--weq-chat-bubble-other', isDark ? '#1e2736' : '#ffffff'),
    bubbleMine: pick('--weq-chat-bubble-mine', isDark ? '#2578d8' : '#0099ff'),
    bubbleMineFg: pick(
      '--weq-chat-mine-ink',
      isDark
        ? pick('--weq-fg-primary', '#edf2f7')
        : pick('--weq-accent-solid-foreground', '#ffffff'),
    ),
    pillBg: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.06)',
  };
}

const AVATAR_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316'];

function hashAvatarColor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 8,
): string[] {
  const paragraphs = text.split('\n');
  const lines: string[] = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const ch of para) {
      const next = current + ch;
      if (ctx.measureText(next).width > maxWidth && current) {
        lines.push(current);
        current = ch;
        if (lines.length >= maxLines) {
          lines[maxLines - 1] = `${lines[maxLines - 1]!.slice(0, -1)}…`;
          return lines;
        }
      } else {
        current = next;
      }
    }
    if (current) lines.push(current);
    if (lines.length >= maxLines) return lines.slice(0, maxLines);
  }
  return lines.length > 0 ? lines : ['[消息]'];
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function formatClock(sec: number): string {
  if (!sec) return '--:--';
  return formatBeijingClock(sec * 1000, 'second') || '--:--';
}

interface RenderItem {
  kind: 'message' | 'cold-gap';
  label?: string;
  msg?: TheaterMessageItem;
  appearedAt: number;
  recalledAt?: number;
}

interface MeasuredBlock {
  item: RenderItem;
  height: number;
  lines: string[];
  bubbleW: number;
  bubbleH: number;
  showAsGrayTip: boolean;
  recallFading: boolean;
}

function measureBlocks(
  ctx: CanvasRenderingContext2D,
  items: readonly RenderItem[],
  width: number,
  nowMs: number,
  antiRecallEasterEgg: boolean,
): MeasuredBlock[] {
  const maxBubbleW = Math.min(width * 0.66, 520);
  ctx.font = '15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';

  return items.map((item) => {
    if (item.kind === 'cold-gap') {
      return {
        item,
        height: 40,
        lines: [item.label ?? ''],
        bubbleW: 0,
        bubbleH: 0,
        showAsGrayTip: true,
        recallFading: false,
      };
    }
    const msg = item.msg!;
    const hasEasterEggOriginal = Boolean(msg.recall?.hasOriginal && antiRecallEasterEgg);
    const elapsedSinceAppear = nowMs - item.appearedAt;
    const morphedToTip = hasEasterEggOriginal && elapsedSinceAppear >= 1520;
    const recallFading =
      hasEasterEggOriginal && elapsedSinceAppear >= 1200 && elapsedSinceAppear < 1520;
    const showAsGrayTip =
      msg.isGrayTip || (Boolean(msg.recall) && (!hasEasterEggOriginal || morphedToTip));

    if (showAsGrayTip) {
      return {
        item,
        height: 36,
        lines: [msg.grayTipText || msg.plainText || '撤回了一条消息'],
        bubbleW: 0,
        bubbleH: 0,
        showAsGrayTip: true,
        recallFading: false,
      };
    }

    const lines = wrapTextLines(ctx, msg.plainText || '[消息]', maxBubbleW - 28, 7);
    let maxLineW = 0;
    for (const l of lines) maxLineW = Math.max(maxLineW, ctx.measureText(l).width);
    const replyExtra = msg.reply ? 34 : 0;
    const recallBadgeExtra = hasEasterEggOriginal ? 20 : 0;
    const bubbleW = Math.max(88, Math.min(maxBubbleW, Math.ceil(maxLineW) + 30));
    const bubbleH = lines.length * 22 + 20 + replyExtra + recallBadgeExtra;
    const reactionsH = msg.reactions.length > 0 ? 28 : 0;
    const height = 22 + bubbleH + reactionsH + 14;
    return {
      item,
      height,
      lines,
      bubbleW,
      bubbleH,
      showAsGrayTip: false,
      recallFading,
    };
  });
}

function drawStageFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  palette: StagePalette,
  packet: TheaterPacket,
  privacyMode: TheaterPrivacyMode,
  items: readonly RenderItem[],
  avatars: Map<string, HTMLImageElement>,
  nowMs: number,
  antiRecallEasterEgg: boolean,
  progressIndex: number,
) {
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, palette.bgTop);
  grad.addColorStop(1, palette.bgBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const headerH = 64;
  const footerH = 44;
  const viewportH = height - headerH - footerH;
  const blocks = measureBlocks(ctx, items, width, nowMs, antiRecallEasterEgg);
  const totalContentH = blocks.reduce((acc, b) => acc + b.height, 24);
  const scrollY = Math.max(0, totalContentH - viewportH + 16);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, headerH, width, viewportH);
  ctx.clip();

  let y = headerH + 16 - scrollY;
  for (const block of blocks) {
    if (y + block.height < headerH - 20) {
      y += block.height;
      continue;
    }
    const age = Math.max(0, nowMs - block.item.appearedAt);
    const t = Math.min(1, age / 240);
    const ease = 1 - (1 - t) ** 3;
    const slideOffset = (1 - ease) * 14;

    ctx.save();
    ctx.globalAlpha = ease * (block.recallFading ? 0.35 : 1);

    if (block.showAsGrayTip) {
      const text = block.lines[0] ?? '';
      ctx.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      const tw = ctx.measureText(text).width;
      const pw = Math.min(width - 64, tw + 26);
      const px = (width - pw) / 2;
      const py = y + 4 + slideOffset;
      ctx.fillStyle = palette.pillBg;
      drawRoundedRect(ctx, px, py, pw, 26, 13);
      ctx.fill();
      if (block.item.kind === 'cold-gap') {
        ctx.strokeStyle = palette.border;
        ctx.setLineDash([4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.fillStyle = palette.fgMuted;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, width / 2, py + 13);
      ctx.textAlign = 'left';
    } else {
      const msg = block.item.msg!;
      const mine = msg.isSelf;
      const avatarSize = 40;
      const padX = 24;
      const avatarX = mine ? width - padX - avatarSize : padX;
      const avatarY = y + 6 + slideOffset;

      // Avatar
      const avKey = msg.senderUid || msg.senderUin || msg.senderName;
      const img = privacyMode === 'original' ? avatars.get(avKey) : undefined;
      ctx.save();
      ctx.beginPath();
      ctx.arc(avatarX + avatarSize / 2, avatarY + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();
      if (img?.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, avatarX, avatarY, avatarSize, avatarSize);
      } else {
        ctx.fillStyle = hashAvatarColor(avKey);
        ctx.fillRect(avatarX, avatarY, avatarSize, avatarSize);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 16px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          (msg.senderName || '友').slice(0, 1),
          avatarX + avatarSize / 2,
          avatarY + avatarSize / 2,
        );
        ctx.textAlign = 'left';
      }
      ctx.restore();

      // Sender name + time
      const metaY = y + 6 + slideOffset;
      ctx.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillStyle = palette.fgMuted;
      const metaText = `${msg.senderName}  ${formatClock(msg.sendTime)}`;
      const bubbleX = mine
        ? width - padX - avatarSize - 12 - block.bubbleW
        : padX + avatarSize + 12;
      if (mine) {
        ctx.textAlign = 'right';
        ctx.fillText(metaText, bubbleX + block.bubbleW, metaY + 11);
        ctx.textAlign = 'left';
      } else {
        ctx.fillText(metaText, bubbleX, metaY + 11);
      }

      // Bubble
      const bubbleY = metaY + 20;
      drawRoundedRect(ctx, bubbleX, bubbleY, block.bubbleW, block.bubbleH, 16);
      ctx.fillStyle = mine ? palette.bubbleMine : palette.bubbleOther;
      ctx.fill();
      if (!mine) {
        ctx.strokeStyle = palette.border;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      if (msg.recall?.hasOriginal && antiRecallEasterEgg) {
        ctx.strokeStyle = palette.accent;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      let textY = bubbleY + 12;
      if (msg.reply) {
        ctx.save();
        if (mine) {
          ctx.globalAlpha = 0.14;
          ctx.fillStyle = palette.bubbleMineFg;
        } else {
          ctx.fillStyle = 'rgba(127,127,127,0.12)';
        }
        drawRoundedRect(ctx, bubbleX + 10, textY, block.bubbleW - 20, 26, 8);
        ctx.fill();
        ctx.restore();
        ctx.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.save();
        if (mine) {
          ctx.globalAlpha = 0.88;
          ctx.fillStyle = palette.bubbleMineFg;
        } else {
          ctx.fillStyle = palette.fgMuted;
        }
        const repStr = `${msg.reply.origSenderName ? `${msg.reply.origSenderName}: ` : ''}${msg.reply.summary}`;
        ctx.fillText(repStr.slice(0, 34), bubbleX + 18, textY + 17);
        ctx.restore();
        textY += 32;
      }

      ctx.font = '15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillStyle = mine ? palette.bubbleMineFg : palette.fg;
      for (const line of block.lines) {
        ctx.fillText(line, bubbleX + 14, textY + 15);
        textY += 22;
      }

      if (msg.recall?.hasOriginal && antiRecallEasterEgg) {
        ctx.font = '11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        ctx.save();
        if (mine) {
          ctx.globalAlpha = 0.85;
          ctx.fillStyle = palette.bubbleMineFg;
        } else {
          ctx.fillStyle = palette.accent;
        }
        ctx.fillText('撤回前原文（即将撤回）', bubbleX + 14, textY + 12);
        ctx.restore();
      }

      // Reactions
      if (msg.reactions.length > 0) {
        let rx = bubbleX;
        const ry = bubbleY + block.bubbleH + 6;
        ctx.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        for (const r of msg.reactions.slice(0, 6)) {
          const label = `#${r.emojiId} ×${r.count}`;
          const rw = ctx.measureText(label).width + 16;
          drawRoundedRect(ctx, rx, ry, rw, 22, 11);
          ctx.fillStyle = palette.headerBg;
          ctx.fill();
          ctx.strokeStyle = palette.border;
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = palette.fg;
          ctx.fillText(label, rx + 8, ry + 15);
          rx += rw + 6;
        }
      }
    }

    ctx.restore();
    y += block.height;
  }

  ctx.restore();

  // Header bar
  ctx.fillStyle = palette.headerBg;
  ctx.fillRect(0, 0, width, headerH);
  ctx.strokeStyle = palette.border;
  ctx.beginPath();
  ctx.moveTo(0, headerH);
  ctx.lineTo(width, headerH);
  ctx.stroke();

  ctx.font = 'bold 17px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillStyle = palette.fg;
  const titleText = privacyMode === 'original' ? packet.title : '聊天实况剧场';
  ctx.fillText(titleText.slice(0, 32), 24, 38);

  const badgeText =
    privacyMode === 'original' ? '实况回放' : privacyMode === 'alias' ? '代号脱敏' : '彻底匿名';
  ctx.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillStyle = palette.fgMuted;
  ctx.textAlign = 'right';
  ctx.fillText(`${badgeText}  ${progressIndex}/${packet.messages.length} 条`, width - 24, 37);
  ctx.textAlign = 'left';

  // Footer progress bar
  ctx.fillStyle = palette.headerBg;
  ctx.fillRect(0, height - footerH, width, footerH);
  const pct = packet.messages.length > 0 ? progressIndex / packet.messages.length : 1;
  ctx.fillStyle = palette.pillBg;
  drawRoundedRect(ctx, 24, height - 24, width - 48, 6, 3);
  ctx.fill();
  ctx.fillStyle = palette.accent;
  drawRoundedRect(ctx, 24, height - 24, Math.max(6, (width - 48) * pct), 6, 3);
  ctx.fill();
}

async function preloadAvatarImages(
  entries: ReadonlyArray<{ key: string; url: string | null | undefined }>,
): Promise<Map<string, HTMLImageElement>> {
  const map = new Map<string, HTMLImageElement>();
  const unique = new Map<string, string>();
  for (const e of entries) {
    if (e.key && e.url && !unique.has(e.key)) unique.set(e.key, e.url);
  }
  await Promise.all(
    [...unique.entries()].map(
      ([key, url]) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            map.set(key, img);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = url;
        }),
    ),
  );
  return map;
}

export interface RecordTheaterWebmOptions {
  packet: TheaterPacket;
  privacyMode: TheaterPrivacyMode;
  speed: number;
  antiRecallEasterEgg: boolean;
  compressColdGaps: boolean;
  coldGapThresholdSec: number;
  avatarEntries: ReadonlyArray<{ key: string; url: string | null | undefined }>;
  onProgress?: (progress: { percent: number; current: number; total: number }) => void;
  signal?: AbortSignal;
}

/** 自动跑完整场并录制为高清 WebM Blob（支持取消与实时进度）。 */
export async function recordTheaterWebm(options: RecordTheaterWebmOptions): Promise<Blob> {
  const support = checkWebmExportSupport();
  if (!support.supported) {
    throw new Error(support.reason || '当前环境不支持 WebM 录制');
  }

  const width = 820;
  const height = 1080;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建 Canvas 2D 渲染上下文');

  const palette = readStagePalette();
  const avatars =
    options.privacyMode === 'original'
      ? await preloadAvatarImages(options.avatarEntries)
      : new Map<string, HTMLImageElement>();

  const schedule = buildTheaterSchedule(options.packet.messages, {
    compressColdGaps: options.compressColdGaps,
    thresholdSec: options.coldGapThresholdSec,
  });

  const stream = canvas.captureStream(30);
  const recorder = new MediaRecorder(stream, {
    mimeType: support.mimeType,
    videoBitsPerSecond: 3_500_000,
  });
  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => {
      resolve(new Blob(chunks, { type: support.mimeType || 'video/webm' }));
    };
    recorder.onerror = () => reject(new Error('WebM 视频录制失败'));
  });

  const items: RenderItem[] = [];
  const total = options.packet.messages.length;
  const effectiveSpeed = Math.max(0.5, Math.min(3, options.speed));
  let rafId = 0;
  let progressIdx = 0;

  const drawLoop = () => {
    drawStageFrame(
      ctx,
      width,
      height,
      palette,
      options.packet,
      options.privacyMode,
      items,
      avatars,
      performance.now(),
      options.antiRecallEasterEgg,
      progressIdx,
    );
    rafId = window.requestAnimationFrame(drawLoop);
  };

  recorder.start(250);
  drawLoop();

  const sleep = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new DOMException('已取消录制', 'AbortError'));
        return;
      }
      const onAbort = () => {
        clearTimeout(id);
        reject(new DOMException('已取消录制', 'AbortError'));
      };
      const id = window.setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });

  try {
    options.onProgress?.({ percent: 0, current: 0, total });
    for (let i = 0; i < total; i += 1) {
      if (options.signal?.aborted) throw new DOMException('已取消录制', 'AbortError');
      const step = schedule[i]!;
      const waitMs = Math.max(120, Math.round(step.delayMs / effectiveSpeed));
      await sleep(waitMs);
      const now = performance.now();
      if (step.coldGap) {
        items.push({ kind: 'cold-gap', label: step.coldGap.label, appearedAt: now });
      }
      items.push({ kind: 'message', msg: options.packet.messages[i]!, appearedAt: now });
      progressIdx = i + 1;
      options.onProgress?.({
        percent: Math.min(96, Math.round((progressIdx / Math.max(1, total)) * 96)),
        current: progressIdx,
        total,
      });
    }
    // 尾帧停留，让最后一条撤回彩蛋与贴表情完整播完。
    const lastHasRecall = Boolean(
      options.antiRecallEasterEgg && options.packet.messages[total - 1]?.recall?.hasOriginal,
    );
    await sleep(lastHasRecall ? 1900 : 900);
    options.onProgress?.({ percent: 100, current: total, total });
  } finally {
    window.cancelAnimationFrame(rafId);
    if (recorder.state !== 'inactive') recorder.stop();
    for (const track of stream.getTracks()) {
      track.stop();
    }
  }

  return stopPromise;
}

/** 将当前舞台渲染为高清 PNG 快照（Web/Remote 不支持 WebM 时的优雅备选）。 */
export async function renderTheaterStagePng(options: {
  packet: TheaterPacket;
  privacyMode: TheaterPrivacyMode;
  antiRecallEasterEgg: boolean;
  compressColdGaps: boolean;
  coldGapThresholdSec: number;
  visibleCount: number;
  avatarEntries: ReadonlyArray<{ key: string; url: string | null | undefined }>;
}): Promise<Blob> {
  const width = 820;
  const height = 1080;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建 Canvas 2D 渲染上下文');

  const palette = readStagePalette();
  const avatars =
    options.privacyMode === 'original'
      ? await preloadAvatarImages(options.avatarEntries)
      : new Map<string, HTMLImageElement>();

  const schedule = buildTheaterSchedule(options.packet.messages, {
    compressColdGaps: options.compressColdGaps,
    thresholdSec: options.coldGapThresholdSec,
  });
  const count = Math.max(1, Math.min(options.packet.messages.length, options.visibleCount));
  const items: RenderItem[] = [];
  for (let i = 0; i < count; i += 1) {
    const step = schedule[i]!;
    if (step.coldGap) {
      items.push({ kind: 'cold-gap', label: step.coldGap.label, appearedAt: 0 });
    }
    items.push({ kind: 'message', msg: options.packet.messages[i]!, appearedAt: 0 });
  }

  drawStageFrame(
    ctx,
    width,
    height,
    palette,
    options.packet,
    options.privacyMode,
    items,
    avatars,
    5000,
    options.antiRecallEasterEgg,
    count,
  );

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('生成 PNG 失败'));
    }, 'image/png');
  });
}
