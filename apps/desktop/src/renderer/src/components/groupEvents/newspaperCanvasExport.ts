/**
 * Web 端长图 PNG 导出自动降级方案：
 * 当桌面隐藏窗口渲染引擎（analytics_export.ts）不可用时，使用高清 2x Canvas
 * 将当前报纸稿与已加载真实群图绘制成可下载 PNG。
 */
import type { GroupNewspaperDraft, NewspaperEditionStyle } from '@weq/service';
import { buildGroupEventPhotoCandidates } from './photoUrl.shared';

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 20,
): string[] {
  const lines: string[] = [];
  let current = '';
  for (const ch of text) {
    if (ch === '\n') {
      lines.push(current);
      current = '';
      if (lines.length >= maxLines) return lines;
      continue;
    }
    const test = current + ch;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = ch;
      if (lines.length >= maxLines) {
        lines[lines.length - 1] = `${lines[lines.length - 1]!.slice(0, -1)}…`;
        return lines;
      }
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}

async function loadFirstImage(urls: readonly string[]): Promise<HTMLImageElement | null> {
  for (const url of urls) {
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      const timer = setTimeout(() => resolve(null), 5000);
      el.onload = () => {
        clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      el.src = url;
    });
    if (img && img.naturalWidth > 0) return img;
  }
  return null;
}

export async function downloadNewspaperCanvasPng(
  draft: GroupNewspaperDraft,
  editionStyle: NewspaperEditionStyle,
  showPhotos: boolean,
  selectedPhotoIds: readonly string[],
): Promise<void> {
  const width = 840;
  const pad = 44;
  const inner = width - pad * 2;
  const isVintage = editionStyle === 'vintage';
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

  const palette = isVintage
    ? isDark
      ? {
          bg: '#211c17',
          card: '#2a241d',
          ink: '#efe4d2',
          muted: '#b6a58d',
          border: '#5a4c3c',
          accent: '#c98a4b',
        }
      : {
          bg: '#f6efe2',
          card: '#fcf7ec',
          ink: '#231b14',
          muted: '#6b5c4c',
          border: '#3a2d21',
          accent: '#8b3a2b',
        }
    : isDark
      ? {
          bg: '#14171f',
          card: '#1d222e',
          ink: '#f2f5fa',
          muted: '#9aa5b8',
          border: '#2e3648',
          accent: '#60a5fa',
        }
      : {
          bg: '#ffffff',
          card: '#f5f7fb',
          ink: '#121826',
          muted: '#5a6477',
          border: '#dce2ee',
          accent: '#2563eb',
        };

  const photoById = new Map(draft.allPhotos.map((p) => [p.id, p]));
  const pickedPhotos = showPhotos
    ? selectedPhotoIds
        .map((id) => photoById.get(id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p))
    : [];
  const loadedImages: Array<{ img: HTMLImageElement; caption: string; credit: string }> = [];
  for (const photo of pickedPhotos) {
    const img = await loadFirstImage(buildGroupEventPhotoCandidates(photo));
    if (img) {
      const matched = draft.photos.find((p) => p.photo.id === photo.id);
      loadedImages.push({
        img,
        caption: matched?.caption ?? photo.captionHint,
        credit: matched?.credit ?? `供图：${photo.senderName}`,
      });
    }
  }

  // 预测量总高度
  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = width;
  measureCanvas.height = 100;
  const mctx = measureCanvas.getContext('2d')!;
  const serif = '"Noto Serif SC", "Songti SC", "STSong", Georgia, serif';
  const sans = '"PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
  const titleFont = isVintage ? serif : sans;

  let y = 52;
  y += 92; // masthead
  mctx.font = `700 32px ${titleFont}`;
  const headlineLines = wrapLines(mctx, draft.headline, inner, 3);
  y += headlineLines.length * 42 + 16;

  mctx.font = `400 16px ${sans}`;
  const subLines = wrapLines(mctx, draft.subheadline, inner, 3);
  y += subLines.length * 25 + 24;

  if (loadedImages[0]) {
    const ratio = loadedImages[0].img.naturalHeight / loadedImages[0].img.naturalWidth;
    const h = Math.min(400, Math.max(220, Math.round(inner * ratio)));
    y += h + 54;
  }

  mctx.font = `400 15px ${titleFont}`;
  for (const para of draft.leadArticle.paragraphs) {
    y += wrapLines(mctx, para, inner, 12).length * 26 + 12;
  }
  if (draft.leadArticle.conclusion) {
    y += wrapLines(mctx, `结论：${draft.leadArticle.conclusion}`, inner - 24, 5).length * 24 + 34;
  }

  if (draft.featuredQuotes[0]) {
    y += 108;
  }

  for (const col of draft.columns.slice(0, 6)) {
    y += 38;
    mctx.font = `400 14px ${sans}`;
    const body = col.paragraphs.join(' ');
    y += wrapLines(mctx, body, inner - 28, 6).length * 22 + 34;
  }

  const extraImages = loadedImages.slice(1);
  if (extraImages.length > 0) {
    const rows = Math.ceil(extraImages.length / 2);
    y += 32 + rows * 212;
  }

  y += 130; // trivia + footer
  const totalHeight = Math.max(680, Math.min(y + 40, 12000));

  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = totalHeight * scale;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);

  // 背景
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, totalHeight);

  // 报头
  let curY = 48;
  ctx.fillStyle = palette.muted;
  ctx.font = `500 12px ${sans}`;
  ctx.fillText(`${draft.issueNumber}  ${draft.dateLabel}`, pad, curY);
  ctx.textAlign = 'right';
  ctx.fillText(draft.weatherTag, width - pad, curY);
  ctx.textAlign = 'left';

  curY += 40;
  ctx.fillStyle = palette.ink;
  ctx.font = `800 34px ${titleFont}`;
  ctx.fillText(draft.mastheadTitle, pad, curY);

  curY += 22;
  ctx.fillStyle = palette.muted;
  ctx.font = `400 13px ${sans}`;
  ctx.fillText(`${draft.mastheadSubtitle}（${draft.rangeLabel}）`, pad, curY);

  curY += 16;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = isVintage ? 2.5 : 1.5;
  ctx.beginPath();
  ctx.moveTo(pad, curY);
  ctx.lineTo(width - pad, curY);
  ctx.stroke();

  // 头条
  curY += 42;
  ctx.fillStyle = palette.ink;
  ctx.font = `700 30px ${titleFont}`;
  for (const line of headlineLines) {
    ctx.fillText(line, pad, curY);
    curY += 40;
  }

  ctx.fillStyle = palette.muted;
  ctx.font = `400 15.5px ${sans}`;
  for (const line of subLines) {
    ctx.fillText(line, pad, curY);
    curY += 24;
  }
  curY += 12;

  // 主图
  if (loadedImages[0]) {
    const { img, caption, credit } = loadedImages[0];
    const ratio = img.naturalHeight / img.naturalWidth;
    const drawH = Math.min(380, Math.max(200, Math.round(inner * ratio)));
    ctx.save();
    ctx.fillStyle = palette.card;
    ctx.fillRect(pad, curY, inner, drawH);
    const scaleCover = Math.max(inner / img.naturalWidth, drawH / img.naturalHeight);
    const sw = inner / scaleCover;
    const sh = drawH / scaleCover;
    const sx = (img.naturalWidth - sw) / 2;
    const sy = (img.naturalHeight - sh) / 2;
    ctx.drawImage(img, sx, sy, sw, sh, pad, curY, inner, drawH);
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(pad, curY, inner, drawH);
    ctx.restore();
    curY += drawH + 18;
    ctx.fillStyle = palette.muted;
    ctx.font = `400 12.5px ${sans}`;
    ctx.fillText(`${caption}（${credit}）`.slice(0, 68), pad, curY);
    curY += 26;
  }

  // 头条正文
  ctx.fillStyle = palette.ink;
  ctx.font = `400 15px ${titleFont}`;
  for (const para of draft.leadArticle.paragraphs) {
    for (const line of wrapLines(ctx, para, inner, 12)) {
      ctx.fillText(line, pad, curY);
      curY += 25;
    }
    curY += 10;
  }

  if (draft.leadArticle.conclusion) {
    const cLines = wrapLines(ctx, `结论：${draft.leadArticle.conclusion}`, inner - 24, 5);
    const boxH = cLines.length * 22 + 20;
    ctx.fillStyle = palette.card;
    ctx.fillRect(pad, curY, inner, boxH);
    ctx.fillStyle = palette.accent;
    ctx.fillRect(pad, curY, 4, boxH);
    ctx.fillStyle = palette.ink;
    ctx.font = `500 14px ${sans}`;
    let ty = curY + 24;
    for (const line of cLines) {
      ctx.fillText(line, pad + 14, ty);
      ty += 22;
    }
    curY += boxH + 18;
  }

  // 金句
  if (draft.featuredQuotes[0]) {
    const q = draft.featuredQuotes[0];
    ctx.fillStyle = palette.card;
    ctx.fillRect(pad, curY, inner, 82);
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad, curY, inner, 82);
    ctx.fillStyle = palette.ink;
    ctx.font = `600 15px ${serif}`;
    ctx.fillText(`“${q.text.slice(0, 48)}”`, pad + 16, curY + 34);
    ctx.fillStyle = palette.muted;
    ctx.font = `400 12.5px ${sans}`;
    ctx.fillText(`—— ${q.speaker}（${q.note}）`.slice(0, 62), pad + 16, curY + 62);
    curY += 100;
  }

  // 分栏快讯
  for (const col of draft.columns.slice(0, 6)) {
    ctx.fillStyle = palette.accent;
    ctx.font = `600 11.5px ${sans}`;
    ctx.fillText(`${col.kicker}  ${col.timeLabel}`, pad, curY);
    curY += 22;
    ctx.fillStyle = palette.ink;
    ctx.font = `700 17px ${titleFont}`;
    ctx.fillText(col.title.slice(0, 42), pad, curY);
    curY += 24;
    ctx.fillStyle = palette.muted;
    ctx.font = `400 14px ${sans}`;
    for (const line of wrapLines(ctx, col.paragraphs.join(' '), inner, 5)) {
      ctx.fillText(line, pad, curY);
      curY += 21;
    }
    curY += 16;
  }

  // 群内实拍图辑（渲染除主图外的所有已选图，与页面展示保持一致）
  if (extraImages.length > 0) {
    ctx.fillStyle = palette.ink;
    ctx.font = `700 14px ${sans}`;
    ctx.fillText(`群内实拍图辑（共附图 ${loadedImages.length} 帧）`, pad, curY);
    curY += 16;
    const gap = 14;
    const cellW = Math.floor((inner - gap) / 2);
    const cellImgH = 156;
    for (let i = 0; i < extraImages.length; i += 2) {
      const rowItems = extraImages.slice(i, i + 2);
      rowItems.forEach((item, colIdx) => {
        const x = pad + colIdx * (cellW + gap);
        ctx.save();
        ctx.fillStyle = palette.card;
        ctx.fillRect(x, curY, cellW, cellImgH);
        const scaleCover = Math.max(
          cellW / item.img.naturalWidth,
          cellImgH / item.img.naturalHeight,
        );
        const sw = cellW / scaleCover;
        const sh = cellImgH / scaleCover;
        const sx = (item.img.naturalWidth - sw) / 2;
        const sy = (item.img.naturalHeight - sh) / 2;
        ctx.drawImage(item.img, sx, sy, sw, sh, x, curY, cellW, cellImgH);
        ctx.strokeStyle = palette.border;
        ctx.lineWidth = 1;
        ctx.strokeRect(x, curY, cellW, cellImgH);
        ctx.restore();
        ctx.fillStyle = palette.muted;
        ctx.font = `400 11.5px ${sans}`;
        ctx.fillText(`${item.caption}（${item.credit}）`.slice(0, 32), x, curY + cellImgH + 18);
      });
      curY += cellImgH + 42;
    }
  }

  // 底部编者按
  ctx.strokeStyle = palette.border;
  ctx.beginPath();
  ctx.moveTo(pad, curY);
  ctx.lineTo(width - pad, curY);
  ctx.stroke();
  curY += 24;
  ctx.fillStyle = palette.muted;
  ctx.font = `400 13px ${sans}`;
  for (const line of wrapLines(ctx, `编者按：${draft.triviaCorner.editorNote}`, inner, 4)) {
    ctx.fillText(line, pad, curY);
    curY += 20;
  }
  curY += 14;
  ctx.font = `500 11.5px ${sans}`;
  ctx.fillText(`${draft.mastheadTitle}（本地生成）`, pad, curY);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('浏览器未能生成 PNG 图像');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = draft.groupName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 32) || draft.groupId;
  a.href = url;
  a.download = `${isVintage ? '群聊日报' : '群聊特刊'}_${safeName}_${draft.issueNumber}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
