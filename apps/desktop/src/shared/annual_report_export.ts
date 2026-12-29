import { isAllTimeYear, reportPeriodLabel } from '@weq/service/report-time';

/** 常见社交软件容易对超高长图二次压缩的像素高度阈值。 */
export const LONG_IMAGE_COMPRESS_HEIGHT_THRESHOLD = 20_000;

/** A4 竖页在 96 DPI 下的 CSS 像素高度（297mm）。 */
const A4_SLIDE_CSS_HEIGHT_PX = (297 / 25.4) * 96;
/** 与 html_shot.ts 的 LONG_SCALE 保持一致。 */
const LONG_IMAGE_CAPTURE_SCALE = 1.5;

/** 估算单张完整长图导出后的总像素高度，用于超长时的温和提示（不强拆）。 */
export function estimateLongImageHeightPx(slideCount: number, devicePixelRatio = 1): number {
  const count = Math.max(0, Math.floor(slideCount));
  if (count === 0) return 0;
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.round(count * A4_SLIDE_CSS_HEIGHT_PX * LONG_IMAGE_CAPTURE_SCALE * dpr);
}

export function annualReportExportOutput(year: number, extension: 'html' | 'pdf' | 'png') {
  const prefix = isAllTimeYear(year) ? 'QQ聊天报告' : 'QQ年度报告';
  return {
    kind: 'file' as const,
    name: `${prefix}_${reportPeriodLabel(year)}${extension === 'png' ? '_长图' : ''}`,
    extension,
  };
}
