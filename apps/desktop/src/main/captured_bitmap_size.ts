/**
 * 从 Electron `capturePage()` 产出的 `NativeImage` 与原始 BGRA 位图字节长度反推
 * 精确的物理像素尺寸 `(width, height)`。
 *
 * 在 Windows 分数缩放（如 1.25× / 1.5× / 1.75×）下，`image.getSize()` 返回的是 DIP，
 * 而 `toBitmap()` 是向上/四舍五入后的物理像素缓冲；单靠 `Math.sqrt` 会因高度取整
 * 偏差把宽度算错 1px，进而导致行跨距错位（斜条纹）或分段拼接宽度不一致。
 *
 * 本模块不依赖 Electron 运行时，只读取 `getSize()` / `getScaleFactors()`，确保
 * 可在纯 Node 单测中直接校验。
 */

export interface CapturedImageMeta {
  getSize(): { width: number; height: number };
  getScaleFactors?(): number[];
}

export function resolveCapturedBitmapSize(
  image: CapturedImageMeta,
  bitmapLength: number,
  preferredWidth?: number,
): { width: number; height: number } | null {
  if (!Number.isInteger(bitmapLength) || bitmapLength <= 0 || bitmapLength % 4 !== 0) return null;
  const pixels = bitmapLength / 4;
  const { width: dipWidth, height: dipHeight } = image.getSize();
  if (dipWidth <= 0 || dipHeight <= 0) return null;

  if (dipWidth * dipHeight === pixels) {
    return { width: dipWidth, height: dipHeight };
  }

  // 分段长图已有前段确定的物理像素宽时，优先按同一宽度整除并核对比例。
  if (
    preferredWidth !== undefined &&
    Number.isInteger(preferredWidth) &&
    preferredWidth > 0 &&
    pixels % preferredWidth === 0
  ) {
    const height = pixels / preferredWidth;
    const impliedScale = preferredWidth / dipWidth;
    if (height > 0 && Math.abs(height - dipHeight * impliedScale) <= 2) {
      return { width: preferredWidth, height };
    }
  }

  // 优先用 NativeImage 自身记录的 scaleFactors 做精确整除匹配。
  const scaleFactors = image.getScaleFactors?.() ?? [];
  let bestFromScale: { width: number; height: number; score: number } | null = null;
  for (const sf of scaleFactors) {
    if (!Number.isFinite(sf) || sf <= 0) continue;
    const rawW = dipWidth * sf;
    const rawH = dipHeight * sf;
    const candidates = new Set([Math.round(rawW), Math.floor(rawW), Math.ceil(rawW)]);
    for (const width of candidates) {
      if (width <= 0 || pixels % width !== 0) continue;
      const height = pixels / width;
      if (Math.abs(height - rawH) > 1.5) continue;
      const score = Math.abs(width - rawW) + Math.abs(height - rawH);
      if (!bestFromScale || score < bestFromScale.score) {
        bestFromScale = { width, height, score };
      }
    }
  }
  if (bestFromScale) {
    return { width: bestFromScale.width, height: bestFromScale.height };
  }

  // 回退：在估算缩放附近搜索满足 `width * height === pixels` 且纵横比最一致的精确因子。
  const scaleEst = Math.sqrt(pixels / (dipWidth * dipHeight));
  if (!Number.isFinite(scaleEst) || scaleEst <= 0) return null;
  const center = Math.round(dipWidth * scaleEst);
  const radius = Math.max(4, Math.ceil(scaleEst * 2));
  let best: { width: number; height: number; score: number } | null = null;
  for (let delta = -radius; delta <= radius; delta += 1) {
    const width = center + delta;
    if (width <= 0 || pixels % width !== 0) continue;
    const height = pixels / width;
    const impliedScale = width / dipWidth;
    if (Math.abs(height - dipHeight * impliedScale) > 2) continue;
    const score = Math.abs(width / dipWidth - height / dipHeight);
    if (!best || score < best.score) {
      best = { width, height, score };
    }
  }
  return best ? { width: best.width, height: best.height } : null;
}
