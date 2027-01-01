/**
 * 「表情包身份证」浏览器端高清 Canvas PNG 渲染兜底（用于独立 Web 端无 Electron 隐藏窗口时）。
 * 桌面端与连接桌面端的 Web 端优先走 `analyticsShot.ts` / `apps/desktop/src/main/analytics_export.ts`。
 */

import { buildMemeImageUrls } from './memeMedia';
import {
  MEME_SUBTYPE_LABELS,
  formatBeijingDateShort,
  formatBeijingDateTime,
  formatElapsedDelta,
  memeDisplayTitle,
  type MemeIdCardExportData,
} from './types';

function readThemeColor(varName: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return val || fallback;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export async function renderMemeIdCardCanvasPng(data: MemeIdCardExportData): Promise<Blob> {
  const { item, spreadChain } = data;
  const width = 840;
  const trailRows = spreadChain.slice(0, 6);
  const height = 560 + (trailRows.length > 0 ? 72 + trailRows.length * 64 : 0);
  const dpr = 2;

  const canvas = document.createElement('canvas');
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D 上下文不可用');
  ctx.scale(dpr, dpr);

  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const bg = readThemeColor('--weq-bg-surface', isDark ? '#17191f' : '#ffffff');
  const elevated = readThemeColor('--weq-bg-elevated', isDark ? '#20242d' : '#f6f7f9');
  const fg = readThemeColor('--weq-fg-primary', isDark ? '#f1f5f9' : '#18181b');
  const fgSec = readThemeColor('--weq-fg-secondary', isDark ? '#94a3b8' : '#52525b');
  const accent = readThemeColor('--weq-accent-effective', '#0099ff');
  const border = readThemeColor(
    '--weq-border-strong',
    isDark ? 'rgba(255,255,255,0.16)' : 'rgba(15,23,42,0.16)',
  );

  // 外框卡片
  drawRoundedRect(ctx, 16, 16, width - 32, height - 32, 24);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = border;
  ctx.stroke();

  // 页眉
  ctx.fillStyle = accent;
  ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText('WEQ MEME MUSEUM · 馆藏文物身份证', 48, 66);

  ctx.fillStyle = fg;
  ctx.font = '700 26px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  const title = memeDisplayTitle(item).slice(0, 22);
  ctx.fillText(title, 48, 102);

  // 右上档案号
  ctx.fillStyle = elevated;
  drawRoundedRect(ctx, width - 220, 48, 172, 36, 10);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.font = '600 14px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(item.archiveCode, width - 134, 71);
  ctx.textAlign = 'left';

  // 左图展框
  const stageX = 48;
  const stageY = 132;
  const stageW = 300;
  const stageH = 300;
  drawRoundedRect(ctx, stageX, stageY, stageW, stageH, 18);
  ctx.fillStyle = elevated;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.stroke();

  const urls = buildMemeImageUrls(item, 'full');
  let loaded: HTMLImageElement | null = null;
  for (const url of urls) {
    loaded = await loadImage(url);
    if (loaded) break;
  }
  if (loaded && loaded.naturalWidth > 0 && loaded.naturalHeight > 0) {
    const pad = 18;
    const maxW = stageW - pad * 2;
    const maxH = stageH - pad * 2;
    const scale = Math.min(maxW / loaded.naturalWidth, maxH / loaded.naturalHeight);
    const dw = loaded.naturalWidth * scale;
    const dh = loaded.naturalHeight * scale;
    ctx.drawImage(loaded, stageX + (stageW - dw) / 2, stageY + (stageH - dh) / 2, dw, dh);
  } else {
    ctx.fillStyle = fgSec;
    ctx.font = '500 15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(
      item.kind === 'superface' ? `超级表情 #${item.faceId}` : '本地原图暂缺',
      stageX + stageW / 2,
      stageY + stageH / 2 + 5,
    );
    ctx.textAlign = 'left';
  }

  // 右侧档案栏
  const rightX = 376;
  const rightW = width - rightX - 48;
  ctx.fillStyle = accent;
  ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText(MEME_SUBTYPE_LABELS[item.subtype] ?? '馆藏藏品', rightX, 152);

  // 三大核心指标
  const metrics = [
    { label: '累计出场', value: String(item.msgCount) },
    { label: '使用人数', value: String(item.uniqueSenders) },
    { label: '跨会话传播', value: String(item.spreadConvCount) },
  ];
  const cardW = (rightW - 24) / 3;
  metrics.forEach((m, idx) => {
    const mx = rightX + idx * (cardW + 12);
    drawRoundedRect(ctx, mx, 170, cardW, 76, 12);
    ctx.fillStyle = elevated;
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.font = '700 24px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(m.value, mx + 14, 206);
    ctx.fillStyle = fgSec;
    ctx.font = '500 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(m.label, mx + 14, 230);
  });

  // 起源详情框
  drawRoundedRect(ctx, rightX, 266, rightW, 166, 14);
  ctx.fillStyle = elevated;
  ctx.fill();
  const originRows = [
    ['首次现身', formatBeijingDateTime(item.firstTime)],
    ['首发考据人', item.firstSenderName],
    ['首发起源地', item.firstConvName],
  ];
  originRows.forEach(([k, v], i) => {
    const ry = 304 + i * 44;
    ctx.fillStyle = fgSec;
    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(k!, rightX + 18, ry);
    ctx.fillStyle = fg;
    ctx.font = '600 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText((v ?? '').slice(0, 26), rightX + 108, ry);
  });

  // 跨群扩散链
  if (trailRows.length > 0) {
    const secY = 472;
    ctx.fillStyle = fgSec;
    ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText('跨群扩散考古链 · DIFFUSION TRAIL', 48, secY);

    trailRows.forEach((node, idx) => {
      const ny = secY + 24 + idx * 62;
      drawRoundedRect(ctx, 48, ny, width - 96, 50, 12);
      ctx.fillStyle = elevated;
      ctx.fill();

      ctx.fillStyle = node.isOrigin ? accent : fgSec;
      ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillText(node.isOrigin ? '源头' : `#${idx + 1}`, 66, ny + 30);

      ctx.fillStyle = fg;
      ctx.font = '600 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillText(node.convName.slice(0, 24), 116, ny + 24);

      ctx.fillStyle = fgSec;
      ctx.font = '400 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillText(
        `${node.senderName} · ${formatBeijingDateTime(node.firstTime)} · ${node.useCount} 次`,
        116,
        ny + 42,
      );

      ctx.textAlign = 'right';
      ctx.fillStyle = node.isOrigin ? accent : fgSec;
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      ctx.fillText(
        node.isOrigin ? '首发源头' : formatElapsedDelta(item.firstTime, node.firstTime),
        width - 66,
        ny + 30,
      );
      ctx.textAlign = 'left';
    });
  }

  // 页脚
  ctx.fillStyle = fgSec;
  ctx.font = '500 12px ui-monospace, SFMono-Regular, Menlo, monospace';
  const fp = item.md5
    ? `MD5 ${item.md5.slice(0, 16).toUpperCase()}`
    : item.marketHash
      ? `MFACE #${item.packId}`
      : `SUPERFACE #${item.faceId}`;
  ctx.fillText(fp, 48, height - 42);
  ctx.textAlign = 'right';
  ctx.fillText(
    `建档日期 ${formatBeijingDateShort(Math.floor(data.exportedAt / 1000))} · WeQ 表情包博物馆`,
    width - 48,
    height - 42,
  );
  ctx.textAlign = 'left';

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('生成 PNG 失败'));
    }, 'image/png');
  });
}
