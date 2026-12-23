/** 闪传卡片只使用独立缩略图。原文件在确认发送时才交给上传服务。 */
import { attachmentKindOf, classifyByName, readVideoMeta } from './composerMedia';
import { fileExtIcon } from '../../lib/groupFile';
import { fileIconUrl } from '../../lib/resourceUrl';
import { formatBytes } from '../../lib/format';
import { FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS } from '../../../../shared/flash_transfer';

/** 待发送的一个文件（渲染层只知道路径 / 名字 / 大小；字节在主进程读）。 */
export interface FlashDraftFile {
  /** 本机绝对路径（`window.weq.pathForFile`）。 */
  path: string;
  name: string;
  size: number;
  /** 相对所选文件夹根目录的路径（选择根由 `resolveFlashDraftPaths` 统一剥离）。 */
  relativePath?: string;
}

/**
 * 把一组闪传草稿的「选择时相对路径」整理成相对 fileset 根目录的路径。
 *
 * 规则：
 * - 所有文件都来自同一个顶层文件夹（例如 webkitRelativePath 都以 `test1/` 开头）：
 *   剥掉共同顶层文件夹，把它作为默认标题 `rootFolder`（与 QQ 抓包一致：选中的根文件夹
 *   作为 fileset 标题，不单独占一个目录条目）。
 * - 混入散文件、或多个顶层文件夹：保留完整相对路径，目录结构仍进 fileset。
 * - 单个文件 / 没有相对路径：保持扁平（不产生目录条目）。
 */
export function resolveFlashDraftPaths<T extends { relativePath?: string }>(
  files: T[],
): { files: T[]; rootFolder?: string } {
  if (files.length === 0) return { files };
  const segments = files.map((file) => {
    const raw = file.relativePath?.replace(/\\/g, '/') ?? '';
    const parts = raw.split('/').filter((part) => part !== '' && part !== '.');
    return parts;
  });
  if (segments.some((parts) => parts.length === 0)) {
    return {
      files: files.map((file, index) =>
        segments[index]!.length > 0 ? { ...file, relativePath: segments[index]!.join('/') } : file,
      ),
    };
  }
  const firstSegments = segments.map((parts) => parts[0]!);
  const rootFolder = firstSegments[0]!;
  const sameRoot = firstSegments.every((segment) => segment === rootFolder);
  if (sameRoot && segments.every((parts) => parts.length > 1)) {
    return {
      files: files.map((file, index) => ({
        ...file,
        relativePath: segments[index]!.slice(1).join('/'),
      })),
      rootFolder,
    };
  }
  return {
    files: files.map((file, index) => ({
      ...file,
      relativePath: segments[index]!.join('/'),
    })),
  };
}

// ── 卡片 JSON（与真机 richui 同构，解析见 QqFlashTransfer.parseFlashTransfer）──────

/**
 * 拼一段「闪传」markdownContent —— 乐观渲染时用它现画一张卡片，形状与真机一致：
 * `[闪传](mqqapi://markdown/node?nodeType=richui&json=<url-encoded JSON>)`，
 * JSON 里 `attributes.attributes` 是 viewId → 属性的列表。
 */
export function buildFlashCardMarkdown(params: {
  title: string;
  desc: string;
  /** 封面（本地 data URL 或 CDN 地址）。 */
  coverUrl?: string;
  /** 已知的 fileset id；乐观渲染时还不知道就给空串（点开时会提示缺少 id）。 */
  filesetId?: string;
}): string {
  const nodes: Record<string, unknown>[] = [{ viewId: 'title', text: params.title }];
  if (params.coverUrl) nodes.push({ viewId: 'image', src: params.coverUrl });
  nodes.push({ viewId: 'desc', text: params.desc });
  nodes.push({ viewId: 'tailText', text: 'QQ闪传' });
  if (params.filesetId) {
    nodes.push({ viewId: 'file', schema: `mqqrouter://flash?fileset_id=${params.filesetId}` });
  }
  const payload = { attributes: { attributes: nodes } };
  return `[闪传](mqqapi://markdown/node?nodeType=richui&json=${encodeURIComponent(
    JSON.stringify(payload),
  )})`;
}

/** 闪传卡片的人类可读描述行（`1.23 MB · 3 项 · 14 天后过期`）。 */
export function flashDescOf(
  files: { size: number }[],
  count = files.length,
  validityDays = FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS,
): string {
  return `${formatBytes(files.reduce((sum, file) => sum + (file.size || 0), 0))} · ${count} 项 · ${validityDays} 天后过期`;
}

/**
 * 乐观渲染的一条闪传消息元素（`{type:'markdown', data}`，与真实消息的 `qqElements`
 * 同形 —— 走与真消息**同一条渲染通路**，所以卡片长得一模一样）。
 */
export function buildFlashOptimisticElement(params: {
  title: string;
  desc: string;
  coverUrl?: string;
  fileBytes: number;
  filesetId?: string;
  /** 有效期天数；缺省 14 天，与 `flashTransferInfo.createTime`（到期时间）一致。 */
  validityDays?: number;
}): unknown {
  return {
    type: 'markdown',
    data: {
      markdownContent: buildFlashCardMarkdown({
        title: params.title,
        desc: params.desc,
        ...(params.coverUrl ? { coverUrl: params.coverUrl } : {}),
        ...(params.filesetId ? { filesetId: params.filesetId } : {}),
      }),
      markdownTextSummary: '[QQ闪传]',
      flashTransferInfo: {
        fileSetId: params.filesetId ?? '',
        fileBytes: params.fileBytes,
        // 与实卡一致，该字段表示到期时间。
        createTime:
          Math.floor(Date.now() / 1000) +
          (params.validityDays ?? FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS) * 86400,
      },
    },
  };
}

// ── 封面合成（canvas）──────────────────────────────────────────────────────────

const COVER_W = 960;
const COVER_H = 540;

function themeColors(): {
  bg: string;
  fg: string;
  muted: string;
  accent: string;
  line: string;
} {
  if (typeof document === 'undefined') {
    return { bg: '#ffffff', fg: '#111111', muted: '#858585', accent: '#0099ff', line: '#dedede' };
  }
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string): string =>
    style.getPropertyValue(name).trim() || fallback;
  return {
    bg: read('--popover', '#ffffff'),
    fg: read('--weq-fg-primary', '#111111'),
    muted: read('--weq-fg-muted', '#858585'),
    accent: read('--weq-accent-effective', '#0099ff'),
    line: read('--im-color-line', '#dedede'),
  };
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    const finish = (value: HTMLImageElement | null) => {
      clearTimeout(timeout);
      image.onload = null;
      image.onerror = null;
      resolve(value);
    };
    const timeout = window.setTimeout(() => finish(null), 6000);
    image.onload = () => finish(image);
    image.onerror = () => finish(null);
    image.src = src;
  });
}

/**
 * 拿 `resources/fileicon` 里的一枚图标。
 *
 * 先 fetch 成 blob 再画：直接把 `weq-asset://` 塞进 `<img>` 再画进 canvas 会污染画布
 * （另一个源），`toDataURL()` 会直接抛 SecurityError；blob 是同源的，没有这个问题。
 * fetch 不通（自定义协议没开 CORS）就返回 null，由调用方退回色块画法。
 */
async function loadIconImage(fileName: string): Promise<HTMLImageElement | null> {
  try {
    const response = await fetch(fileIconUrl(fileExtIcon(fileName)));
    if (!response.ok) return null;
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    try {
      return await loadImage(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

/** 扩展名（大写，最多 4 个字符）；没有扩展名给 `FILE`。 */
function extLabel(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot + 1) : '';
  return (ext || 'FILE').slice(0, 4).toUpperCase();
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** 单个文件格的色块画法（没有图标资源时的兜底）。 */
function drawExtTile(
  ctx: CanvasRenderingContext2D,
  file: Pick<FlashDraftFile, 'name'>,
  x: number,
  y: number,
  size: number,
  colors: ReturnType<typeof themeColors>,
): void {
  ctx.fillStyle = `${colors.accent}1f`;
  roundRect(ctx, x, y, size, size, 14);
  ctx.fill();
  ctx.strokeStyle = `${colors.accent}33`;
  ctx.lineWidth = 1;
  roundRect(ctx, x + 0.5, y + 0.5, size - 1, size - 1, 14);
  ctx.stroke();
  ctx.fillStyle = colors.accent;
  ctx.font = `700 ${Math.round(size * 0.26)}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(extLabel(file.name), x + size / 2, y + size / 2);
}

export interface FlashCover {
  url: string;
  previewDataUrl?: string;
  kind: '图片预览' | '视频首帧' | '拼图预览' | '文件图标';
}

function previewKind(file: File) {
  return file.type === 'application/octet-stream'
    ? classifyByName(file.name)
    : attachmentKindOf(file);
}

async function previewFor(file: File) {
  const kind = previewKind(file);
  if (kind === 'file') return null;
  const url = URL.createObjectURL(file);
  try {
    if (kind === 'video') {
      const frame = (await readVideoMeta(url)).coverDataUrl;
      return frame ? await loadImage(frame) : null;
    }
    return await loadImage(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 横图按卡片比例裁切，竖图保留完整主体，模糊背景仅使用同一张图。 */
function drawPhoto(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  const iw = image.naturalWidth,
    ih = image.naturalHeight;
  const fit = Math.min(w / iw, h / ih);
  const fill = Math.max(w / iw, h / ih);
  const draw = (scale: number) =>
    ctx.drawImage(
      image,
      x + (w - iw * scale) / 2,
      y + (h - ih * scale) / 2,
      iw * scale,
      ih * scale,
    );
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  if (fill > fit * 1.45) {
    ctx.filter = 'blur(20px) brightness(0.7)';
    draw(fill * 1.2);
    ctx.filter = 'none';
    draw(fit);
  } else draw(fill);
  ctx.restore();
}

/** 只读取最多四份本地预览。即使原图超过 1 MB，也按缩略图尺寸重新编码。 */
export async function composeFlashCover(
  files: readonly File[],
  iconsOnly = false,
  signal?: AbortSignal,
): Promise<FlashCover | null> {
  if (!files.length || typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = COVER_W;
  canvas.height = COVER_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const colors = themeColors();
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, COVER_W, COVER_H);
  const shown = files.slice(0, 4);
  const gap = 4;
  const splitWidth = (COVER_W - gap) / 2;
  const splitHeight = (COVER_H - gap) / 2;
  let previews = 0;
  let previewDataUrl: string | undefined;
  // 顺序解码避免同时保留多张相机原片。
  for (const [index, file] of shown.entries()) {
    signal?.throwIfAborted();
    const right = shown.length === 3 ? index > 0 : index % 2 === 1;
    const bottom = shown.length > 2 && index >= 2;
    const x = right ? splitWidth + gap : 0;
    const y = bottom ? splitHeight + gap : 0;
    const w = shown.length === 1 ? COVER_W : splitWidth;
    const h = shown.length <= 2 || (shown.length === 3 && !right) ? COVER_H : splitHeight;
    const image = iconsOnly ? null : await previewFor(file).catch(() => null);
    signal?.throwIfAborted();
    if (image?.naturalWidth && image.naturalHeight) {
      drawPhoto(ctx, image, x, y, w, h);
      // 详情使用未裁切的原图预览。共用已经解码的图像，避免再次读取原件。
      if (files.length === 1 && previewKind(file) === 'image') {
        const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
        const preview = document.createElement('canvas');
        preview.width = Math.max(1, Math.round(image.naturalWidth * scale));
        preview.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const target = preview.getContext('2d');
        if (!target) return null;
        target.fillStyle = '#fff';
        target.fillRect(0, 0, preview.width, preview.height);
        target.drawImage(image, 0, 0, preview.width, preview.height);
        previewDataUrl = preview.toDataURL('image/jpeg', 0.84);
        if (!previewDataUrl.startsWith('data:image/jpeg;base64,')) return null;
      }
      previews++;
    } else {
      const icon = await loadIconImage(file.name);
      const size = Math.round(Math.min(w, h) * 0.48);
      const left = x + (w - size) / 2,
        top = y + (h - size) / 2;
      ctx.fillStyle = colors.accent;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 1;
      if (icon) ctx.drawImage(icon, left, top, size, size);
      else drawExtTile(ctx, file, left, top, size, colors);
    }
  }
  if (files.length > 4) {
    ctx.fillStyle = 'rgba(0,0,0,.5)';
    roundRect(ctx, COVER_W - 130, COVER_H - 74, 110, 54, 18);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = '600 30px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`+${files.length - 4}`, COVER_W - 75, COVER_H - 47);
  }
  signal?.throwIfAborted();
  const url = canvas.toDataURL('image/jpeg', 0.86);
  if (!url.startsWith('data:image/jpeg;base64,') || url.length > 1398100) return null;
  return {
    url,
    ...(previewDataUrl ? { previewDataUrl } : {}),
    kind: !previews
      ? '文件图标'
      : shown.length > 1
        ? '拼图预览'
        : previewKind(shown[0]!) === 'video'
          ? '视频首帧'
          : '图片预览',
  };
}
