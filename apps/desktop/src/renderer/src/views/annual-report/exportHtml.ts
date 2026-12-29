import * as timeFormat from '@weq/time';
/**
 * 年度报告 → 自包含 HTML。一份产物三种用途：
 *   - 直接保存为 .html 在浏览器里看；
 *   - 主进程 `printToPDF` 把它按 A4 逐页转成 .pdf；
 *   - 深色/浅色由 `prefers-color-scheme` 自适应（PDF 以当前系统主题为准）。
 *
 * 全部样式内联、无外部依赖、无远程图片 —— 离线可看可打。
 * 视觉与屏幕上的报告同一套语言：巨型衬线数字、发丝线分隔、出血描边幽灵字，
 * 不用卡片与面板底；每张卡片一页 A4 竖版，与 satori 长图共用同一份 JSON。
 */
import type { ReportPageManifest } from '@weq/service';
import {
  isAllTimeYear,
  reportCalendarParts,
  reportDocumentTitle,
  reportEraLabel,
  reportKindLabel,
  reportNarrativeEra,
  reportPeriodLabel,
  reportSinceLabel,
  reportTimePhrase,
  reportWholeSpanLabel,
} from '@weq/service/report-time';
import {
  createReportAssetUrls,
  REPORT_POKE_FIGURE_ID,
  type ReportAssetUrlPrefixes,
} from '@weq/service/report-assets';
import {
  MATE_MOOD,
  mateAnalysisText,
  mateHeadline,
  mateRankLabel,
  type MateCopyCandidate,
} from '@weq/service/report-mate';

/** 桌面走自定义协议；web 构建时同一份 HTML 的图片先经 tRPC 拉成 data URI。 */
const REPORT_URL_PREFIXES: ReportAssetUrlPrefixes =
  import.meta.env.VITE_WEQ_TARGET === 'web'
    ? { mediaPrefix: '/_media/', assetPrefix: '/_asset/' }
    : { mediaPrefix: 'weq-media://', assetPrefix: 'weq-asset://' };

const {
  reportAvatarUrl,
  reportGroupAvatarUrl,
  collectReportAssetUrls,
  reportCustomPicUrl,
  reportDressBubbleUrl,
  reportDressPendantUrl,
  reportEmojiFaceUrl,
  reportPokeFigureUrl,
} = createReportAssetUrls(REPORT_URL_PREFIXES);

function reportMediaUrl(kind: string, params: Record<string, string | number>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) q.set(k, String(v));
  return `${REPORT_URL_PREFIXES.mediaPrefix}${kind}?${q.toString()}`;
}

/** 装扮字体 ttf 的协议 URL（桌面走 weq-media://，Web 走 /_media/）。 */
export function reportDressFontUrl(itemId: number): string {
  return reportMediaUrl('dressfont', { id: itemId, v: 0 });
}

/** QQ 空间配图代理 URL（附带空间 Referer，由主进程拉取并内联成 data URI）。 */
export function reportAlbumMediaUrl(src: string): string {
  return src ? reportMediaUrl('album', { src, kind: 'image' }) : '';
}

function exportFontFamily(itemId: number): string {
  return `weq-export-font-${itemId}`;
}

export type ReportHtmlBubbleSkin = {
  itemId: number;
  textColor?: string;
  slice: { left: number; top: number; right: number; bottom: number };
  animationFrameCount?: number;
};

export type ReportHtmlOptions = {
  /** 用户在装扮页选中的报告主字体 itemId（0 或省略 = 默认排印）。 */
  reportFontId?: number;
  /** 用户自己的 QQ 号（优先按报告统一协议生成头像 URL，用于装扮页补齐用户头像）。 */
  selfUin?: string;
  /** 用户自己的头像 URL（显式传入时优先于 selfUin）。 */
  selfAvatarUrl?: string;
  /** 用户自己的昵称（头像缺失时的首字兜底）。 */
  selfNick?: string;
  /** 装扮气泡的 9-slice 切片元数据（可选，缺席时用安全默认比例）。 */
  bubbleSkins?: ReadonlyMap<number, ReportHtmlBubbleSkin>;
};

export type ExportSlide = {
  page: ReportPageManifest;
  data: unknown;
};

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmt(n: number): string {
  return new Intl.NumberFormat('zh-CN').format(n);
}

/** 与屏幕版 OverviewPage 的 `formatPerDay` 同一口径，含「<0.1」低值档。 */
function formatPerDay(perDay: number): string {
  if (perDay >= 10) return fmt(Math.round(perDay));
  if (perDay >= 1) return perDay.toFixed(1);
  if (perDay >= 0.1) return perDay.toFixed(2);
  return perDay > 0 ? '&lt;0.1' : '0';
}

const CSS = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  :root {
    --paper: #f4f1ea;
    --paper-deep: #ebe6db;
    --ink: #16130d;
    --ink-soft: rgba(22,19,13,0.72);
    --ink-muted: rgba(22,19,13,0.46);
    --ink-faint: rgba(22,19,13,0.24);
    --hair: rgba(22,19,13,0.14);
    --accent: #1c5f8f;
    --ghost-stroke: rgba(22,19,13,0.10);
    --leaf: #2e7d55;
    --open: #6d4f93;
    --rhythm: #9a7440;
    --serif: "Playfair Display", Georgia, "Noto Serif CJK SC", "Noto Serif SC",
      "Source Han Serif SC", "Songti SC", SimSun, "Times New Roman", serif;
    --serif-base: "Playfair Display", Georgia, "Noto Serif CJK SC", "Noto Serif SC",
      "Source Han Serif SC", "Songti SC", SimSun, "Times New Roman", serif;
    --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC",
      "Microsoft YaHei", sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #0b0a09;
      --paper-deep: #060505;
      --ink: #f4f0e6;
      --ink-soft: rgba(244,240,230,0.76);
      --ink-muted: rgba(244,240,230,0.66);
      --ink-faint: rgba(244,240,230,0.48);
      --hair: rgba(244,240,230,0.18);
      --accent: #c9a227;
      --ghost-stroke: rgba(201,162,39,0.14);
      --leaf: #3fae70;
      --open: #d9a9cf;
      --rhythm: #e2bd79;
    }
  }
  @page { size: A4; margin: 0; }
  html, body { background: var(--paper); }
  body { font-family: var(--sans); color: var(--ink); -webkit-font-smoothing: antialiased; }
  .slide {
    position: relative;
    width: 210mm;
    height: 297mm;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    padding: 20mm 20mm 18mm;
    background: linear-gradient(168deg, var(--paper) 0%, var(--paper-deep) 100%);
    page-break-after: always;
  }
  .slide:last-child { page-break-after: auto; }
  /* 出血描边幽灵字。用 left/top 显式定位：nowrap 的超宽元素配 right 定位会
     被撑到画布左侧（宽度从右边界往左量），位置不可控。 */
  /* 头像（导出预热版）：真脸 img / 首字圆牌共用同一形状语言。 */
  .avatar {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    object-fit: cover;
    background: var(--paper-deep);
    outline: 0.25mm solid var(--hair);
    outline-offset: -0.25mm;
    font-family: var(--serif);
    color: var(--ink);
    flex: 0 0 auto;
  }
  .ghost {
    position: absolute;
    left: 120mm;
    top: 176mm;
    font-family: var(--serif);
    font-size: 130mm;
    font-weight: 600;
    line-height: 1;
    letter-spacing: -0.02em;
    color: transparent;
    -webkit-text-stroke: 0.5mm var(--ghost-stroke);
    white-space: nowrap;
  }
  .ghost.center {
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    font-size: 105mm;
  }
  .brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 4mm;
    border-bottom: 0.25mm solid var(--hair);
  }
  .brand-name { font-size: 8pt; letter-spacing: 4px; color: var(--accent); font-weight: 600; }
  .brand-tag { font-size: 7.5pt; letter-spacing: 3px; color: var(--ink-faint); font-family: var(--mono); }
  .body { position: relative; z-index: 1; flex: 1; display: flex; flex-direction: column; justify-content: center; }
  .eyebrow { font-size: 8pt; letter-spacing: 5px; font-weight: 600; color: var(--accent); }
  .lede { margin-top: 6mm; font-family: var(--serif); font-size: 14pt; letter-spacing: 2px; color: var(--ink-soft); }
  .hero { display: flex; align-items: baseline; gap: 5mm; margin-top: 2mm; }
  .hero-num {
    font-family: var(--serif);
    font-size: 68pt;
    font-weight: 600;
    letter-spacing: -2px;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .hero-unit { font-family: var(--serif); font-size: 16pt; letter-spacing: 3px; color: var(--ink-muted); }
  .rail { margin-top: 10mm; }
  .rail-track { display: flex; height: 1mm; background: var(--hair); }
  .rail-c2c { height: 1mm; background: var(--accent); }
  .rail-group { height: 1mm; background: color-mix(in srgb, var(--ink) 42%, transparent); }
  .rail-legend { display: flex; justify-content: space-between; margin-top: 4mm; }
  .rail-side { display: flex; align-items: baseline; gap: 3mm; }
  .rail-pct { font-family: var(--serif); font-size: 18pt; font-weight: 600; color: var(--accent); }
  .rail-side.right .rail-pct { color: var(--ink-soft); }
  .rail-name { font-size: 10pt; letter-spacing: 3px; color: var(--ink); }
  .rail-count { font-family: var(--mono); font-size: 8pt; color: var(--ink-faint); }
  .band { display: flex; margin-top: 13mm; border-top: 0.25mm solid var(--hair); }
  .band-cell { flex: 1; padding: 6mm 7mm 0 0; }
  .band-cell + .band-cell { padding-left: 7mm; border-left: 0.25mm solid var(--hair); }
  .band-dt { font-size: 7.5pt; letter-spacing: 3px; color: var(--ink-faint); }
  .band-dd { margin-top: 2mm; display: flex; align-items: baseline; gap: 1.5mm; }
  .band-num { font-family: var(--serif); font-size: 22pt; font-weight: 600; color: var(--ink); }
  .band-unit { font-size: 9pt; letter-spacing: 2px; color: var(--ink-muted); }
  /* 私聊火花页 */
  .sp-kicker { display: flex; justify-content: space-between; align-items: baseline; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .sp-kicker-date { font-family: var(--serif); font-size: 12pt; letter-spacing: 1px; color: var(--ink-faint); }
  .sp-say { margin-top: 5mm; font-family: var(--serif); font-size: 13pt; letter-spacing: 2px; color: var(--ink-soft); }
  .sp-say b { color: var(--ink); font-weight: 600; }
  .sp-hero { display: flex; align-items: baseline; gap: 3mm; margin-top: 2mm; }
  .sp-hero-num { font-family: var(--serif); font-size: 58pt; font-weight: 600; letter-spacing: -2px; color: var(--ink); }
  .sp-hero-unit { font-family: var(--serif); font-size: 15pt; letter-spacing: 4px; color: var(--ink-muted); }
  .sp-wordline { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4mm; margin-top: 2mm; font-family: var(--serif); font-size: 10pt; color: var(--ink-muted); letter-spacing: 1px; }
  .sp-wordline-word { font-family: var(--serif); font-size: 28pt; font-weight: 600; color: var(--leaf); letter-spacing: 1px; line-height: 0.9; }
  .sp-wall { margin-top: 8mm; }
  .sp-wall-head { display: flex; justify-content: space-between; align-items: baseline; }
  .sp-wall-title { font-family: var(--serif); font-size: 12pt; letter-spacing: 2px; color: var(--ink); }
  .sp-wall-sub { font-size: 7pt; letter-spacing: 2px; color: var(--ink-faint); }
  .sp-wall-months { position: relative; height: 4mm; margin-top: 2.5mm; font-family: var(--mono); font-size: 6.5pt; color: var(--ink-faint); }
  .sp-wall-months span { position: absolute; top: 0; line-height: 1; }
  .sp-cols { margin-top: 1.2mm; display: grid; grid-template-columns: repeat(var(--weeks, 53), minmax(0, 1fr)); gap: 0.65mm; width: 100%; }
  .sp-col { display: flex; flex-direction: column; gap: 0.65mm; min-width: 0; }
  .sp-cell { display: block; width: 100%; aspect-ratio: 1; border-radius: 0.25mm; background: transparent; outline: 0.2mm solid var(--hair); outline-offset: -0.2mm; }
  .sp-cell.is-pad { background: transparent; outline: none; }
  .sp-cell.is-1 { background: color-mix(in srgb, var(--leaf) 18%, transparent); }
  .sp-cell.is-2 { background: color-mix(in srgb, var(--leaf) 38%, transparent); }
  .sp-cell.is-3 { background: color-mix(in srgb, var(--leaf) 62%, transparent); }
  .sp-cell.is-4 { background: var(--leaf); outline: none; }
  .sp-wall-legend { display: flex; align-items: center; justify-content: flex-end; gap: 1.2mm; margin-top: 2mm; font-size: 6.5pt; color: var(--ink-faint); }
  .sp-wall-legend .sp-cell { width: 2.2mm; height: 2.2mm; flex: 0 0 auto; }
  .sp-band { display: flex; margin-top: 10mm; border-top: 0.25mm solid var(--hair); }
  .sp-cell-band { flex: 1; padding: 3mm 3mm 0 0; }
  .sp-cell-band + .sp-cell-band { padding-left: 3mm; border-left: 0.25mm solid var(--hair); }
  .sp-dt { font-size: 7pt; letter-spacing: 2px; color: var(--ink-faint); white-space: nowrap; }
  .sp-dd { margin-top: 1mm; display: flex; align-items: baseline; gap: 1mm; }
  .sp-num { font-family: var(--serif); font-size: 17pt; font-weight: 600; color: var(--ink); }
  .sp-unit { font-size: 8pt; color: var(--ink-muted); }
  .sp-note { margin-top: 1mm; font-size: 7pt; color: var(--leaf); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* 装扮页。A4 竖版上下排布：上方最爱的一身（头像+挂件+真九宫格气泡 + 巨数），
     下方三类单品展柜（全宽单行 5 格，不折行不溢出），底部单行款名与覆盖率注脚。 */
  .dr { display: flex; flex-direction: column; }
  .dr-kicker { margin-top: 1mm; display: flex; align-items: center; gap: 6mm; font-family: var(--serif); font-size: 13pt; letter-spacing: 3px; color: var(--ink-soft); }
  .dr-kicker-rule { flex: 1; height: 0.25mm; background: linear-gradient(90deg, var(--ink-faint), transparent); }
  .dr-window { display: flex; flex-direction: column; gap: 5mm; margin-top: 5mm; }
  .dr-hero-col { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr); align-items: center; gap: 6mm; min-width: 0; padding: 4mm 0 2mm; }
  .dr-bubble-line { display: flex; align-items: flex-end; gap: 4.5mm; min-width: 0; }
  .dr-face { position: relative; display: inline-grid; flex: 0 0 auto; place-items: center; width: 17mm; height: 17mm; overflow: visible; }
  .dr-face-img { width: 100%; height: 100%; font-size: 7.5mm; }
  .dr-face-pendant { position: absolute; top: -35%; left: -12.5%; width: 125%; height: 147.5%; max-width: none; max-height: none; object-fit: contain; pointer-events: none; }
  .dr-hero-stats { display: flex; flex-direction: column; align-items: flex-end; text-align: right; min-width: 0; }
  .dr-punch { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: flex-end; gap: 1.5mm 3mm; }
  .dr-hero-num { font-family: var(--serif-base); font-size: 44pt; font-weight: 600; line-height: 1; letter-spacing: -1px; color: var(--ink); font-variant-numeric: tabular-nums; }
  .dr-hero-unit { font-family: var(--serif); font-size: 10.5pt; letter-spacing: 2px; color: var(--ink-muted); white-space: nowrap; }
  .dr-hero-mini { margin-top: 2mm; font-size: 8.5pt; letter-spacing: 1px; color: var(--ink-faint); }
  .dr-hero-mini b { font-family: var(--serif-base); font-size: 11pt; font-weight: 600; color: var(--ink-soft); }
  .dr-showcase { min-width: 0; box-sizing: border-box; padding: 4.5mm 5.5mm 3mm; border: 0.25mm solid color-mix(in srgb, var(--accent) 30%, var(--hair)); background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 4%, transparent), transparent 38%), color-mix(in srgb, var(--paper-deep) 88%, transparent); }
  .dr-sh-head { display: flex; align-items: baseline; gap: 4mm; margin-bottom: 1.5mm; }
  .dr-sh-head b { font-family: var(--serif); font-size: 12pt; font-weight: 600; letter-spacing: 4px; color: var(--ink); }
  .dr-sh-head span { font-size: 7pt; letter-spacing: 3px; color: var(--ink-faint); }
  .dr-shelf { display: grid; grid-template-columns: 20mm minmax(0, 1fr); align-items: center; column-gap: 4mm; padding: 2.8mm 0; }
  .dr-shelf + .dr-shelf { border-top: 0.25mm solid var(--hair); }
  .dr-shelf-label { display: flex; flex-direction: column; gap: 0.8mm; }
  .dr-shelf-label b { font-size: 9pt; font-weight: 600; letter-spacing: 3px; color: var(--ink-soft); }
  .dr-shelf-count { display: flex; align-items: baseline; gap: 0.5mm; font-size: 7pt; letter-spacing: 1px; color: var(--ink-faint); }
  .dr-shelf-count i { font-family: var(--serif-base); font-size: 12.5pt; font-weight: 600; font-style: normal; color: var(--ink-soft); }
  .dr-shelf-more { margin-top: 0.5mm; font-size: 6.5pt; color: var(--ink-faint); }
  .dr-shelf-items { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 2.2mm; min-width: 0; }
  .dr-item { display: flex; min-width: 0; flex-direction: column; align-items: center; padding: 2mm 1.5mm 1.6mm; border: 0.2mm solid var(--hair); border-radius: 1.5mm; background: var(--paper); }
  .dr-item-art { display: flex; align-items: center; justify-content: center; width: 100%; height: 17mm; min-width: 0; overflow: hidden; }
  .dr-case-bubble { display: inline-flex; align-items: center; justify-content: center; width: 22mm; min-width: 18mm; min-height: 12.5mm; max-width: 100%; max-height: 16mm; box-sizing: border-box; padding: 3mm 4mm; border-style: solid; border-width: 0; border-image-slice: 36% 36% 36% 36% fill; border-image-width: 4.2mm 4.2mm 4.2mm 4.2mm; border-image-repeat: stretch; font-size: 8pt; color: #16130d; }
  .dr-font-sample { max-width: 100%; overflow: hidden; color: var(--ink); font-family: var(--serif-base); font-size: 11pt; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }
  .dr-pendant-art { height: 100%; display: flex; align-items: center; justify-content: center; }
  .dr-pendant-art img { width: auto; height: 100%; max-height: 16mm; max-width: 21mm; object-fit: contain; }
  .dr-item-meta { display: flex; flex-direction: column; align-items: center; gap: 0.3mm; margin-top: 1.2mm; width: 100%; min-width: 0; }
  .dr-item-name { max-width: 100%; overflow: hidden; font-size: 6.8pt; letter-spacing: 0.2px; color: var(--ink-muted); text-overflow: ellipsis; white-space: nowrap; }
  .dr-item-count { font-size: 6.2pt; letter-spacing: 0.5px; color: var(--ink-faint); white-space: nowrap; }
  .dr-item-empty { grid-column: 2; margin: 0; font-family: var(--serif); font-size: 9pt; color: var(--ink-faint); }
  .dr-foot { display: flex; justify-content: space-between; align-items: baseline; gap: 6mm; margin-top: 4.5mm; padding-top: 3mm; border-top: 0.25mm solid var(--hair); }
  .dr-foot-note { flex: 1; min-width: 0; overflow: hidden; font-size: 8pt; letter-spacing: 1.5px; color: var(--ink-faint); text-overflow: ellipsis; white-space: nowrap; }
  .dr-foot-sum { flex: 0 0 auto; font-size: 8.5pt; letter-spacing: 1.5px; color: var(--ink-soft); }
  .dr-foot-sum b { font-family: var(--serif-base); font-size: 12.5pt; font-weight: 600; color: var(--ink); }
  .dr-bubble {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    align-self: flex-start;
    min-width: 28mm;
    min-height: 15mm;
    max-width: 72mm;
    padding: 4mm 5.5mm;
    border-style: solid;
    border-width: 0;
    border-image-slice: 36% 36% 36% 36% fill;
    border-image-width: 4.5mm 4.5mm 4.5mm 4.5mm;
    border-image-repeat: stretch;
    font-family: var(--serif);
    font-size: 11pt;
    line-height: 1.55;
    letter-spacing: 0.8px;
    color: #16130d;
    word-break: break-word;
  }
  .dr-say {
    position: relative;
    padding-left: 8mm;
    font-family: var(--serif);
    font-size: 24pt;
    font-weight: 600;
    line-height: 1.5;
    color: var(--ink);
  }
  .dr-say::before {
    position: absolute;
    left: 0;
    top: -1mm;
    content: "“";
    font-family: var(--serif);
    font-size: 34pt;
    color: var(--accent);
  }
  /* 好友榜页。屏幕版头像走自定义本地缓存协议，导出必须自包含，所以这里
     一律不画脸。但**两幕的形状照旧分开**：火花是横向引线（长度 = 天数），
     消息量是纵向柱阵（高度 = 条数）—— 那才是这一页区别于其它页的地方，
     丢了形状就只剩两组数字。静态产物没有动画，引线和柱子直接画在终态。 */
  .fr-kicker { display: flex; justify-content: space-between; align-items: baseline; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .fr-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .fr-board { margin-top: 7mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .fr-board.spark { --tone: #c2703d; }
  .fr-board.msg { --tone: var(--accent); }
  .fr-head { display: flex; align-items: baseline; gap: 5mm; }
  .fr-eyebrow { font-size: 8pt; letter-spacing: 4px; font-weight: 600; color: var(--tone); }
  .fr-sub { font-size: 7.5pt; letter-spacing: 1px; color: var(--ink-faint); }
  .fr-empty { margin-top: 3mm; font-family: var(--serif); font-size: 10pt; color: var(--ink-faint); }
  .fr-num { font-family: var(--serif); font-weight: 600; letter-spacing: -2pt; color: var(--ink); }
  /* ── 火花幕：横向引线 ── */
  .fr-fuse-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6mm; margin-top: 2mm; }
  .fr-fuse-who { display: flex; flex-direction: column; position: relative; padding-left: 16mm; }
  .fr-fuse-who .avatar.fr-face-lg { position: absolute; left: 0; top: 50%; width: 13mm; height: 13mm; margin-top: -6.5mm; font-size: 6mm; }
  .fr-stack .avatar.fr-face-stack { width: 8mm; height: 8mm; font-size: 4mm; }
  .fr-fuse-name { font-family: var(--serif); font-size: 13pt; letter-spacing: 1px; color: var(--ink); }
  .fr-fuse-msgs { margin-top: 1mm; font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .fr-fuse-val { display: flex; align-items: baseline; gap: 2.5mm; }
  .fr-fuse-num { font-size: 42pt; }
  .fr-fuse-unit { font-family: var(--serif); font-size: 12pt; letter-spacing: 3px; color: var(--tone); }
  /* 冠军引线满格，末端一枚火种（静态产物里它不跳，只是一个实心圆头）。 */
  .fr-fuse-track { position: relative; height: 1.4mm; margin-top: 3mm; border-radius: 0.7mm; background: var(--hair); }
  .fr-fuse-burn {
    position: relative;
    display: block;
    height: 100%;
    border-radius: 0.7mm;
    background: linear-gradient(90deg, color-mix(in srgb, var(--tone) 14%, transparent), var(--tone));
  }
  .fr-fuse-ember { position: absolute; right: -1.6mm; top: -1.1mm; width: 3.6mm; height: 3.6mm; border-radius: 50%; background: var(--tone); }
  .fr-fuse-runner { display: flex; align-items: center; gap: 3mm; margin-top: 3mm; }
  .fr-fuse-rank { font-family: var(--serif); font-size: 9pt; font-weight: 600; color: var(--ink-faint); }
  .fr-fuse-rname { width: 26mm; overflow: hidden; font-size: 8.5pt; letter-spacing: 1px; color: var(--ink-soft); text-overflow: ellipsis; white-space: nowrap; }
  .fr-fuse-rtrack { flex: 1; height: 0.7mm; border-radius: 0.35mm; background: var(--hair); }
  .fr-fuse-rtrack span { display: block; height: 100%; border-radius: 0.35mm; background: color-mix(in srgb, var(--tone) 58%, transparent); }
  .fr-fuse-rnum { font-family: var(--serif); font-size: 13pt; font-weight: 600; color: var(--ink); }
  .fr-fuse-runit { font-size: 7pt; color: var(--ink-faint); }
  /* ── 消息幕：纵向柱阵。顶部冠军摘要，下方全宽 8 列等分柱阵，避免第 8 根柱子溢出右边界。 ── */
  .fr-vol { display: flex; flex-direction: column; gap: 4mm; margin-top: 2mm; }
  .fr-vol-champ { display: flex; align-items: baseline; justify-content: space-between; gap: 4mm; }
  .fr-vol-row { display: flex; align-items: baseline; gap: 2.5mm; }
  .fr-vol-num { font-size: 38pt; }
  .fr-vol-unit { font-family: var(--serif); font-size: 12pt; letter-spacing: 3px; color: var(--tone); }
  .fr-vol-name { font-family: var(--serif); font-size: 13pt; letter-spacing: 1px; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fr-stacks { display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); align-items: end; gap: 2mm; width: 100%; min-width: 0; }
  .fr-stack { min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 1.4mm; }
  .fr-stack-val { display: flex; align-items: baseline; justify-content: center; gap: 0.6mm; max-width: 100%; }
  .fr-stack-val b { font-family: var(--serif-base); font-size: 7.5pt; font-weight: 600; color: var(--ink-muted); white-space: nowrap; }
  .fr-stack.champ .fr-stack-val b { font-size: 10pt; color: var(--tone); }
  .fr-stack-val i { font-size: 6pt; font-style: normal; color: var(--ink-faint); }
  /* 八列并排时「条」字只会撑宽列、挤掉名字 —— 只有冠军那根保留。 */
  .fr-stack:not(.champ) .fr-stack-val i { display: none; }
  /* 柱身的横纹 = 一层层摞起来的消息。冠军那根更宽、更实。 */
  .fr-stack-bar {
    width: 100%;
    max-width: 8mm;
    border-radius: 0.6mm 0.6mm 0 0;
    background: repeating-linear-gradient(180deg, color-mix(in srgb, var(--tone) 42%, transparent) 0 0.8mm, transparent 0.8mm 1.6mm);
    outline: 0.2mm solid color-mix(in srgb, var(--tone) 24%, transparent);
    outline-offset: -0.2mm;
  }
  .fr-stack.champ .fr-stack-bar {
    max-width: 12mm;
    outline: none;
    background: repeating-linear-gradient(180deg, color-mix(in srgb, var(--tone) 82%, transparent) 0 0.8mm, color-mix(in srgb, var(--tone) 28%, transparent) 0.8mm 1.6mm);
  }
  .fr-stack-name { max-width: 100%; overflow: hidden; font-size: 6.5pt; letter-spacing: 0; color: var(--ink-muted); text-overflow: ellipsis; white-space: nowrap; }
  .fr-stack.champ .fr-stack-name { font-size: 7.5pt; color: var(--ink-soft); }
  /* 谁先开口页 */
  .op-kicker { display: flex; justify-content: space-between; align-items: baseline; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .op-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .op-kicker-meta b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .op-lede { margin-top: 10mm; font-family: var(--serif); font-size: 11.5pt; letter-spacing: 2px; color: var(--ink-soft); }
  .op-lede b { font-family: var(--serif); font-size: 1.1em; font-weight: 600; color: var(--ink); }
  .op-punch { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 6mm; margin-top: 1mm; }
  .op-num { font-family: var(--serif); font-size: 90pt; font-weight: 600; letter-spacing: -4px; color: var(--ink); line-height: 1; font-variant-numeric: tabular-nums; }
  .op-unit { font-family: var(--serif); font-size: 27pt; font-weight: 600; color: var(--open); }
  .op-word { font-family: var(--serif); font-size: 15pt; letter-spacing: 5px; color: var(--ink-soft); white-space: nowrap; }
  .op-mood { margin-top: 1mm; font-family: var(--serif); font-size: 12pt; letter-spacing: 2px; color: var(--ink-muted); }
  .op-beam { display: flex; align-items: center; gap: 6mm; margin-top: 10mm; }
  .op-side { font-size: 8pt; letter-spacing: 2px; color: var(--ink-faint); white-space: nowrap; }
  .op-side b { font-family: var(--serif); font-size: 12pt; font-weight: 600; color: var(--ink-soft); }
  .op-track { position: relative; flex: 1; height: 2mm; }
  .op-half-peer, .op-half-mine { position: absolute; top: 50%; height: 0.35mm; }
  .op-half-peer { left: 0; width: 50%; background: var(--hair); }
  .op-half-mine { right: 0; width: 50%; background: color-mix(in srgb, var(--open) 62%, transparent); }
  .op-mid { position: absolute; left: 50%; top: 0.35mm; width: 0.25mm; height: 1.3mm; background: var(--hair); }
  .op-dot { position: absolute; top: 0; width: 2mm; height: 2mm; margin-left: -1mm; border-radius: 50%; background: var(--open); box-shadow: 0 0 2mm color-mix(in srgb, var(--open) 55%, transparent); }
  .op-tales { margin-top: 10mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .op-tales-in { font-size: 7.5pt; letter-spacing: 4px; color: var(--ink-faint); }
  .op-line { margin-top: 3.5mm; font-family: var(--serif); font-size: 11pt; line-height: 1.75; letter-spacing: 1px; color: var(--ink-soft); }
  .op-line .avatar.op-face { width: 11mm; height: 11mm; margin-right: 3mm; vertical-align: middle; }
  .op-line-say { display: inline; }
  .op-line em { color: var(--open); font-weight: 600; font-style: normal; }
  .op-line-role { margin-right: 3mm; color: var(--open); font-family: var(--sans); font-size: 7.5pt; font-weight: 600; letter-spacing: 3px; }
  /* 我的作息页。人设词走墨色，曲线/墙面用 data-kind 各自的时间色。 */
  .rh-body { flex: 1; display: flex; flex-direction: column; justify-content: center; }
  .rh-kicker { display: flex; justify-content: space-between; align-items: baseline; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .rh-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .rh-kicker-meta b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .rh-lede { margin-top: 7mm; font-family: var(--serif); font-size: 11.5pt; letter-spacing: 2px; color: var(--ink-soft); }
  .rh-word { margin-top: 1mm; font-family: var(--serif); font-size: 62pt; font-weight: 600; line-height: 1; letter-spacing: 1px; color: var(--ink); }
  .rh-word.long { font-size: 48pt; }
  .rh-badge { display: flex; align-items: baseline; gap: 5mm; margin-top: 3mm; font-size: 8pt; letter-spacing: 3px; color: var(--ink-faint); }
  .rh-badge .rh-en { color: var(--rhythm); font-weight: 600; letter-spacing: 4px; }
  .rh-badge .rh-share { font-family: var(--serif); font-size: 20pt; font-weight: 600; letter-spacing: 0; color: var(--rhythm); }
  .rh-mood { margin-top: 3mm; max-width: 150mm; font-family: var(--serif); font-size: 11pt; line-height: 1.9; letter-spacing: 1px; color: var(--ink-soft); }
  .rh-pulse { margin-top: 7mm; }
  .rh-pulse-head { display: flex; justify-content: space-between; align-items: baseline; }
  .rh-pulse-title { font-size: 7.5pt; font-weight: 600; letter-spacing: 4px; color: var(--rhythm); }
  .rh-pulse-note { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .rh-pulse-note b { font-family: var(--serif); font-size: 11pt; font-weight: 600; color: var(--ink-soft); }
  .rh-pulse-svg { display: block; width: 100%; height: 34mm; margin-top: 1mm; overflow: visible; }
  .rh-pulse-floor { stroke: var(--hair); stroke-width: 1; vector-effect: non-scaling-stroke; }
  .rh-pulse-peak { stroke: var(--rhythm); stroke-width: 0.8; stroke-dasharray: 2 4; vector-effect: non-scaling-stroke; opacity: 0.55; }
  .rh-pulse-area { fill: url(#rh-fill); }
  .rh-fill-top { stop-color: var(--rhythm); stop-opacity: 0.28; }
  .rh-fill-bottom { stop-color: var(--rhythm); stop-opacity: 0; }
  .rh-pulse-line { fill: none; stroke: var(--rhythm); stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
  .rh-pulse-dot { fill: var(--rhythm); }
  .rh-pulse-axis { display: flex; justify-content: space-between; margin-top: 1.5mm; color: var(--ink-faint); font-family: var(--mono); font-size: 6.5pt; }
  .rh-week { margin-top: 6mm; padding-top: 3mm; border-top: 0.25mm solid var(--hair); }
  .rh-week-title { font-size: 7.5pt; font-weight: 600; letter-spacing: 4px; color: var(--rhythm); }
  .rh-week-rows { margin-top: 2mm; display: flex; flex-direction: column; gap: 0.6mm; }
  .rh-week-row { display: flex; align-items: center; gap: 2mm; }
  .rh-weekday { width: 4mm; text-align: right; font-family: var(--serif); font-size: 7pt; color: var(--ink-faint); }
  .rh-cells { flex: 1; display: grid; grid-template-columns: repeat(24, 1fr); gap: 0.7mm; }
  .rh-cell { display: block; height: 2.3mm; border-radius: 0.3mm; background: transparent; outline: 0.18mm solid var(--hair); outline-offset: -0.18mm; }
  .rh-cell.rhythm { outline-color: color-mix(in srgb, var(--rhythm) 76%, transparent); }
  .rh-cell.is-1 { background: color-mix(in srgb, var(--rhythm) 16%, transparent); }
  .rh-cell.is-2 { background: color-mix(in srgb, var(--rhythm) 38%, transparent); }
  .rh-cell.is-3 { background: color-mix(in srgb, var(--rhythm) 66%, transparent); }
  .rh-cell.is-4 { background: var(--rhythm); outline: none; }
  .rh-body.night { --rhythm: #66509f; }
  .rh-body.us { --rhythm: #4c668b; }
  .rh-body.early { --rhythm: #ab6d34; }
  .rh-body.afternoon { --rhythm: #3f7b61; }
  .rh-body.dusk { --rhythm: #b55349; }
  @media (prefers-color-scheme: dark) {
    .rh-body.night { --rhythm: #c3aae6; }
    .rh-body.us { --rhythm: #9db8da; }
    .rh-body.early { --rhythm: #e5ad68; }
    .rh-body.afternoon { --rhythm: #7bc29e; }
    .rh-body.dusk { --rhythm: #e29990; }
    .rh-body { --rhythm: #e2bd79; }
  }
  /* 我的话页。导出版画不了真实表情贴图（weq-asset / weq-media 不自包含），
     所以系统表情和自定义表情都退回排印：只保留名字与次数，表情的「画面感」
     只属于屏幕版。主角仍是那句说熟了的词——静态产物里它是整页的视觉重心。 */
  .vc { flex: 1; display: flex; flex-direction: column; justify-content: center; text-align: center; }
  .vc-kicker { display: flex; justify-content: space-between; align-items: baseline; text-align: left; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .vc-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .vc-kicker-meta b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .vc-lede { margin-top: 12mm; font-family: var(--serif); font-size: 11.5pt; letter-spacing: 3px; color: var(--ink-soft); }
  .vc-word { margin-top: 1mm; font-family: var(--serif); font-size: 86pt; font-weight: 600; line-height: 1.05; letter-spacing: -2px; color: var(--ink); }
  .vc-word.long { font-size: 62pt; letter-spacing: 1px; }
  .vc-count { display: flex; justify-content: center; align-items: center; gap: 5mm; margin-top: 2mm; font-family: var(--serif); font-size: 10.5pt; letter-spacing: 3px; color: var(--voice); }
  .vc-count b { margin: 0 1mm; font-family: var(--serif); font-size: 15pt; font-weight: 600; color: var(--ink); }
  .vc-count i { display: inline-block; width: 14mm; height: 0.25mm; background: color-mix(in srgb, var(--voice) 58%, transparent); }
  .vc-faves { margin-top: 12mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .vc-faves-in { font-size: 8pt; letter-spacing: 5px; color: var(--ink-faint); }
  .vc-faves-row { display: flex; justify-content: center; gap: 16mm; margin-top: 7mm; }
  /* 系统表情文字榜：第一名字最大，老朋友顺位缩小。 */
  .vc-faceband { display: flex; align-items: center; gap: 7mm; }
  .vc-faceband-tag {
    writing-mode: vertical-rl;
    font-size: 8pt;
    font-weight: 600;
    letter-spacing: 4px;
    color: var(--voice);
  }
  .vc-face-tiles { display: flex; align-items: flex-end; gap: 13mm; }
  .vc-face-tiles .vc-fave { min-width: 0; }
  /* 真实表情贴图（data URI 内联）按名次递减；名字退回一行小注。 */
  .vc-face-art { display: flex; align-items: center; justify-content: center; }
  .vc-face-art img { width: auto; height: 100%; object-fit: contain; }
  .vc-face.rank-0 .vc-face-art { height: 27mm; }
  .vc-face.rank-1 .vc-face-art { height: 20mm; }
  .vc-face.rank-2 .vc-face-art { height: 16mm; }
  .vc-face.rank-3 .vc-face-art { height: 14mm; }
  .vc-face .vc-fave-name { line-height: 1; font-size: 9pt; }
  .vc-face .vc-fave-count { font-size: 7.5pt; }
  .vc-faves-sep { width: 0.25mm; height: 30mm; background: var(--hair); }
  .vc-fave { display: flex; flex-direction: column; align-items: center; gap: 2mm; }
  .vc-fave-label { font-size: 7.5pt; font-weight: 600; letter-spacing: 4px; color: var(--voice); }
  .vc-fave-name { font-family: var(--serif); font-size: 16pt; font-weight: 600; letter-spacing: 2px; color: var(--ink); }
  .vc-fave-count { font-family: var(--mono); font-size: 8pt; letter-spacing: 1px; color: var(--ink-faint); }
  .vc-fave-count b { font-family: var(--serif); font-size: 13pt; font-weight: 600; color: var(--voice); }
  /* 自定义表情贴图 */
  .vc-pic .vc-pic-art { height: 34mm; display: flex; align-items: center; justify-content: center; }
  .vc-pic .vc-pic-art img { width: auto; height: 100%; max-width: 42mm; object-fit: contain; }
  .vc-mood { margin: 12mm auto 0; max-width: 150mm; font-family: var(--serif); font-size: 11pt; line-height: 2; letter-spacing: 2px; color: var(--ink-soft); }
  .vc { --voice: #9a4f3a; }
  @media (prefers-color-scheme: dark) {
    .vc { --voice: #e0a878; }
  }
  /* 我的主场页 —— 与屏幕版 8 群轮盘同步：冠军群在上方展开为聚焦卡片（群头像、巨数、
     占比、群签名与周曲线），第 2–8 群排成紧凑的 7 行榜单（头像 + 群名 + 周曲线 + 条数）。 */
  .hm { flex: 1; display: flex; flex-direction: column; justify-content: center; }
  .hm { --home: #9a6b21; }
  .hm-kicker { display: flex; justify-content: space-between; align-items: baseline; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .hm-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .hm-kicker-meta b { font-family: var(--serif-base); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .hm-lede { margin-top: 5mm; font-family: var(--serif); font-size: 11.5pt; letter-spacing: 2px; color: var(--ink-soft); }
  .hm-champ { margin-top: 4mm; padding: 5mm 6mm; border: 0.25mm solid color-mix(in srgb, var(--home) 38%, var(--hair)); border-radius: 2mm; background: linear-gradient(180deg, color-mix(in srgb, var(--home) 7%, transparent), transparent 55%), color-mix(in srgb, var(--paper-deep) 82%, transparent); }
  .hm-champ-top { display: flex; align-items: center; gap: 4mm; }
  .hm-champ-face { width: 13mm; height: 13mm; font-size: 5.8mm; }
  .hm-champ-title { flex: 1; min-width: 0; }
  .hm-champ-rank { font-family: var(--serif-base); font-size: 8pt; font-weight: 600; letter-spacing: 2px; color: var(--home); }
  .hm-champ-name { margin-top: 0.6mm; font-family: var(--serif); font-size: 20pt; font-weight: 600; line-height: 1.15; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hm-champ-numbox { display: flex; align-items: baseline; gap: 1.8mm; flex: 0 0 auto; }
  .hm-champ-num { font-family: var(--serif-base); font-size: 36pt; font-weight: 600; line-height: 1; letter-spacing: -1.5px; color: var(--home); font-variant-numeric: tabular-nums; }
  .hm-champ-unit { font-family: var(--serif); font-size: 9pt; color: var(--ink-muted); }
  .hm-champ-spark { display: flex; align-items: flex-end; gap: 0.6mm; height: 12mm; margin-top: 4mm; padding-top: 2mm; border-top: 0.2mm solid var(--hair); }
  .hm-spark-bar { flex: 1; min-width: 0.5mm; border-radius: 0.4mm 0.4mm 0 0; background: color-mix(in srgb, var(--home) 72%, transparent); }
  .hm-spark-bar.is-empty { background: var(--hair); }
  .hm-champ-meta { display: flex; justify-content: space-between; align-items: center; gap: 4mm; margin-top: 3mm; font-size: 7.8pt; color: var(--ink-muted); }
  .hm-champ-badges { display: flex; flex-wrap: wrap; gap: 1.5mm; }
  .hm-badge { padding: 0.5mm 2mm; border: 0.2mm solid color-mix(in srgb, var(--home) 36%, var(--hair)); border-radius: 999px; font-size: 7pt; color: var(--home); }
  .hm-list { margin: 4.5mm 0 0; padding: 0; list-style: none; border-top: 0.25mm solid var(--hair); }
  .hm-row { display: grid; grid-template-columns: 7mm 8.5mm minmax(0, 1fr) 26mm 24mm; align-items: center; gap: 3mm; padding: 2.6mm 0; border-bottom: 0.2mm solid var(--hair); }
  .hm-row-rank { font-family: var(--serif-base); font-size: 9pt; font-weight: 600; color: var(--ink-faint); }
  .hm-row-face { width: 7.5mm; height: 7.5mm; font-size: 3.4mm; }
  .hm-row-info { min-width: 0; display: flex; flex-direction: column; gap: 0.5mm; }
  .hm-row-name { font-family: var(--serif); font-size: 10.5pt; font-weight: 600; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hm-row-sub { font-size: 6.8pt; color: var(--ink-faint); }
  .hm-row-spark { display: flex; align-items: flex-end; gap: 0.35mm; height: 6.5mm; }
  .hm-row-stat { text-align: right; white-space: nowrap; }
  .hm-row-stat b { font-family: var(--serif-base); font-size: 12pt; font-weight: 600; color: var(--ink); }
  .hm-row-stat i { display: block; font-style: normal; font-size: 6.5pt; color: var(--home); }
  .hm-mood { margin: 5mm auto 0; max-width: 150mm; text-align: center; font-family: var(--serif); font-size: 9.5pt; line-height: 1.85; letter-spacing: 1.5px; color: var(--ink-soft); }
  @media (prefers-color-scheme: dark) {
    .hm { --home: #e6b866; }
  }
  /* 群聊互动拆成三页：@ 与被 @ / 戳一戳 / 复读。静态产物没有动画，三页各自
     保留屏幕版那条**独有的形状**：双弧喊话线、相向点阵、层叠回声 —— 都画在
     终态上，不靠动效也认得出来。 */
  .at, .pk, .ec { flex: 1; display: flex; flex-direction: column; justify-content: center; }
  .at { --call: #3d5a99; }
  .pk { --poke: #a8503c; }
  .ec { --echo: #2f7a7a; }
  @media (prefers-color-scheme: dark) {
    .at { --call: #8fb0e8; }
    .pk { --poke: #e79a74; }
    .ec { --echo: #6fc7c2; }
  }
  .at-kicker, .pk-kicker, .ec-kicker { display: flex; justify-content: space-between; align-items: baseline; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .at-kicker-meta, .pk-kicker-meta, .ec-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .at-kicker-meta b, .pk-kicker-meta b, .ec-kicker-meta b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .at-kicker-meta i, .pk-kicker-meta i, .ec-kicker-meta i { font-style: normal; margin: 0 1mm; opacity: 0.5; }
  .at-lede, .pk-lede, .ec-lede { margin-top: 7mm; font-family: var(--serif); font-size: 11.5pt; letter-spacing: 3px; color: var(--ink-soft); }
  .at-mood, .pk-mood, .ec-mood { margin: 5mm auto 0; font-family: var(--serif); font-size: 9.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  /* @ 与被 @：超大的 @ + 巨数，下面一道双弧喊话线。 */
  .at-main { display: flex; align-items: center; gap: 8mm; margin-top: 1mm; }
  .at-glyph { font-family: var(--serif); font-size: 118pt; font-weight: 600; line-height: 0.86; color: var(--call); }
  .at-divider { width: 0.25mm; height: 40mm; background: var(--call); opacity: 0.32; }
  .at-count { display: flex; flex-direction: column; }
  .at-countline { display: flex; align-items: baseline; gap: 3mm; }
  .at-num { font-family: var(--serif); font-size: 78pt; font-weight: 600; letter-spacing: -2px; line-height: 1; color: var(--call); }
  .at-unit { font-family: var(--serif); font-size: 17pt; letter-spacing: 4px; color: var(--ink-soft); }
  .at-count-label { margin-top: 1mm; font-family: var(--serif); font-size: 10pt; letter-spacing: 4px; color: var(--ink-muted); }
  .at-arcs { margin-top: 6mm; padding-top: 3mm; border-top: 0.25mm solid var(--hair); }
  .at-arcs-head { display: flex; justify-content: space-between; align-items: baseline; font-size: 7.5pt; font-weight: 600; letter-spacing: 3px; }
  .at-arcs-head .mine { color: var(--call); }
  .at-arcs-head .theirs { color: var(--ink-faint); }
  .at-arcs-svg { display: block; width: 100%; height: 32mm; margin-top: 1mm; }
  .at-arc-axis { stroke: var(--hair); stroke-width: 0.6; stroke-dasharray: 2 7; }
  .at-arc { fill: none; stroke-width: 2; stroke-linecap: round; }
  .at-arc.mine { stroke: var(--call); }
  .at-arc.theirs { stroke: var(--ink-faint); }
  .at-dot { fill: var(--call); }
  .at-dot.theirs { fill: var(--ink-faint); }
  .at-arcs-foot { display: flex; justify-content: space-between; gap: 4mm; margin-top: 1mm; font-family: var(--serif); font-size: 8pt; color: var(--ink-faint); }
  .at-arcs-foot em { color: var(--call); font-style: normal; font-weight: 600; }
  .at-facts { margin-top: 7mm; padding-top: 3mm; border-top: 0.25mm solid var(--hair); }
  .at-fact { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 5mm; row-gap: 1.5mm; padding: 2.4mm 0; }
  .at-fact-label { flex: 0 0 22mm; font-size: 8pt; font-weight: 700; letter-spacing: 3px; color: var(--call); }
  .at-fact-main { font-family: var(--serif); font-size: 12pt; letter-spacing: 1px; color: var(--ink); }
  .at-fact-main b { font-family: var(--serif); font-size: 15pt; font-weight: 600; color: var(--call); }
  .at-fact-main em { color: var(--call); font-style: normal; font-weight: 600; }
  .at-fact-sub { flex: 1 0 100%; margin-left: 27mm; font-family: var(--serif); font-size: 9pt; line-height: 1.7; letter-spacing: 1px; color: var(--ink-muted); }
  .at-fact-sub em { color: var(--call); font-style: normal; font-weight: 600; }
  .at-fact-sub b { font-family: var(--serif); font-size: 11pt; font-weight: 600; color: var(--ink-soft); }
  .at-fact-sub i { margin: 0 1mm; font-style: normal; opacity: 0.6; }
  /* 戳一戳：左右两个数字夹着一枚超大的「戳」，下面相向点阵。 */
  .pk-main { display: flex; align-items: center; justify-content: center; gap: 10mm; margin-top: 1mm; }
  .pk-side { display: flex; width: 48mm; flex-direction: column; align-items: center; }
  .pk-num { font-family: var(--serif); font-size: 56pt; font-weight: 600; letter-spacing: -2px; line-height: 1; color: var(--ink-muted); }
  .pk-side.hero .pk-num { color: var(--poke); }
  .pk-side-label { margin-top: 1mm; font-family: var(--serif); font-size: 10pt; letter-spacing: 4px; color: var(--ink-soft); }
  .pk-side-sub { margin-top: 2mm; font-family: var(--serif); font-size: 8pt; line-height: 1.7; text-align: center; color: var(--ink-muted); }
  .pk-side-sub em { color: var(--poke); font-style: normal; font-weight: 600; }
  .pk-side-sub b { color: var(--ink-soft); font-weight: 600; }
  .pk-glyph { font-family: var(--serif); font-size: 110pt; font-weight: 600; line-height: 0.9; color: var(--poke); }
  .pk-figure { width: 42mm; height: 38mm; object-fit: contain; }
  .pk-lanes { display: flex; align-items: center; gap: 5mm; margin-top: 9mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .pk-lane { display: flex; flex: 1; min-width: 0; align-items: center; gap: 4mm; }
  .pk-lane.out { justify-content: flex-end; }
  .pk-lane.in { justify-content: flex-start; }
  .pk-lane-label { font-family: var(--serif); font-size: 8pt; color: var(--ink-muted); white-space: nowrap; }
  .pk-lane-label b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .pk-lane-dots { display: flex; flex-wrap: wrap; align-items: center; gap: 1.4mm; }
  .pk-dot { width: 2.2mm; height: 2.2mm; border-radius: 50%; background: var(--poke); }
  .pk-dot.more { width: auto; height: auto; border-radius: 0; background: none; color: var(--ink-faint); font-family: var(--serif); font-size: 7pt; }
  .pk-spark { width: 1.2mm; height: 1.2mm; border-radius: 50%; background: var(--poke); }
  .pk-lanes-note { margin-top: 3mm; text-align: center; font-family: var(--serif); font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  /* 复读：同一句话一行行变小变淡 —— 层叠回声。 */
  .ec-where { margin-top: 6mm; font-family: var(--serif); font-size: 10pt; letter-spacing: 2px; color: var(--ink-muted); }
  .ec-where em { color: var(--ink-soft); font-style: normal; font-weight: 600; }
  .ec-line { margin: 0; font-family: var(--serif); font-weight: 600; line-height: 1.16; color: var(--echo); }
  .ec-line:nth-child(1) { font-size: 40pt; }
  .ec-line:nth-child(2) { font-size: 32pt; opacity: 0.87; }
  .ec-line:nth-child(3) { font-size: 25pt; opacity: 0.74; }
  .ec-line:nth-child(4) { font-size: 19pt; opacity: 0.61; }
  .ec-line:nth-child(5) { font-size: 14pt; opacity: 0.48; }
  .ec-line:nth-child(6) { font-size: 10pt; opacity: 0.35; }
  .ec-stack-more { margin-top: 1mm; font-family: var(--serif); font-size: 8pt; color: var(--ink-faint); }
  .ec-count { display: flex; align-items: baseline; gap: 3mm; margin-top: 4mm; font-family: var(--serif); font-size: 10pt; letter-spacing: 3px; color: var(--ink-soft); }
  .ec-count b { font-family: var(--serif); font-size: 26pt; font-weight: 600; color: var(--echo); }
  .ec-band { display: flex; margin-top: 9mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .ec-band-cell { flex: 1; min-width: 0; padding-right: 4mm; }
  .ec-band-cell + .ec-band-cell { padding-left: 4mm; border-left: 0.25mm solid var(--hair); }
  .ec-band-cell dt { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .ec-band-cell dd { display: flex; align-items: baseline; gap: 1mm; margin: 1mm 0 0; }
  .ec-band-cell dd b { font-family: var(--serif); font-size: 17pt; font-weight: 600; color: var(--ink); }
  .ec-band-cell dd i { font-family: var(--serif); font-size: 8pt; font-style: normal; color: var(--ink-muted); }
  .ec-band-note { margin: 1mm 0 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-family: var(--serif); font-size: 7.5pt; color: var(--echo); }
  /* 陪你走过 12 个月页。年度聊伴的头像在预热后内联（缺席退衬线首字）；
     月历六列两行，属于聊伴的月份染成胭脂色。 */
  .mo { flex: 1; display: flex; flex-direction: column; justify-content: center; text-align: center; }
  .mo { --mo: #a2435d; }
  .mo-kicker { display: flex; justify-content: space-between; align-items: baseline; text-align: left; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .mo-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .mo-kicker-meta b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .mo-lede { margin-top: 10mm; font-family: var(--serif); font-size: 11.5pt; letter-spacing: 3px; color: var(--ink-soft); }
  .mo-avatar { display: flex; align-items: center; justify-content: center; width: 32mm; height: 32mm; margin: 7mm auto 0; border-radius: 50%; border: 0.3mm solid color-mix(in srgb, var(--mo) 72%, transparent); box-shadow: 0 0 0 3mm color-mix(in srgb, var(--mo) 8%, transparent), 0 0 8mm color-mix(in srgb, var(--mo) 22%, transparent); font-family: var(--serif); font-size: 15mm; color: var(--ink); overflow: hidden; }
  .mo-avatar .avatar.mo-avatar-face { width: 100%; height: 100%; font-size: 15mm; border-radius: 50%; outline: none; }
  .mo-name { margin-top: 4mm; font-family: var(--serif); font-size: 46pt; font-weight: 600; line-height: 1.1; letter-spacing: 2px; color: var(--ink); white-space: nowrap; }
  .mo-name.long { font-size: 34pt; }
  .mo-name.xl { font-size: 28pt; }
  .mo-countline { display: flex; justify-content: center; align-items: center; gap: 5mm; margin-top: 1mm; }
  .mo-count { font-family: var(--serif); font-size: 86pt; font-weight: 600; line-height: 1; letter-spacing: -3px; color: var(--mo); }
  .mo-unit { display: flex; flex-direction: column; align-items: flex-start; gap: 1mm; text-align: left; }
  .mo-unit b { font-family: var(--serif); font-size: 15pt; font-weight: 600; letter-spacing: 1px; color: var(--ink); }
  .mo-unit i { font-size: 7pt; font-style: normal; letter-spacing: 4px; color: var(--ink-muted); }
  .mo-note { margin-top: 2mm; font-family: var(--serif); font-size: 10pt; letter-spacing: 2px; color: var(--ink-muted); }
  .mo-calendar { margin-top: 10mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .mo-calendar-head { font-size: 7.5pt; letter-spacing: 5px; color: var(--ink-faint); }
  .mo-months { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 6mm 5mm; margin-top: 4mm; padding: 0; list-style: none; }
  .mo-month { display: flex; flex-direction: column; align-items: center; gap: 1.2mm; padding-bottom: 2mm; border-bottom: 0.25mm solid var(--hair); }
  .mo-month-label { font-size: 7pt; font-weight: 600; letter-spacing: 3px; color: var(--ink-faint); }
  .mo-mini { display: flex; align-items: center; justify-content: center; width: 9mm; height: 9mm; border-radius: 50%; border: 0.2mm solid color-mix(in srgb, var(--mo) 38%, transparent); font-family: var(--serif); font-size: 4mm; color: var(--ink-muted); overflow: hidden; }
  .mo-mini .avatar.mo-mini-face { width: 100%; height: 100%; font-size: 4mm; border-radius: 50%; outline: none; }
  .mo-mini .avatar.is-empty, span.mo-mini.is-empty { border: none; }
  .mo-month-name { max-width: 100%; overflow: hidden; font-size: 7pt; color: var(--ink-muted); text-overflow: ellipsis; white-space: nowrap; }
  .mo-month-count { font-family: var(--serif); font-size: 8pt; font-weight: 600; color: var(--ink-faint); }
  .mo-month.ours { border-bottom-color: color-mix(in srgb, var(--mo) 58%, transparent); }
  .mo-month.ours .mo-mini { border-color: color-mix(in srgb, var(--mo) 78%, transparent); color: var(--mo); }
  .mo-month.ours .mo-month-count { color: var(--mo); }
  .mo-month.quiet { border-bottom-style: dashed; }
  .mo-month.quiet .mo-mini { border-color: var(--hair); }
  .mo-month.carried { opacity: 0.62; }
  .mo-month.carried .mo-mini { border-style: dashed; }
  .mo-year-tag { margin-right: 2mm; font-size: 5.5pt; font-style: normal; font-weight: 600; letter-spacing: 2px; color: var(--ink-faint); }
  .mo-mood { margin: 8mm auto 0; max-width: 150mm; font-family: var(--serif); font-size: 10pt; line-height: 2; letter-spacing: 2px; color: var(--ink-muted); }
  @media (prefers-color-scheme: dark) {
    .mo { --mo: #eba3b7; }
  }
  /* 还没加好友的同路人页。静态产物没有慢转粒子，光环退成两圈静置的衬线圆；
     主体是冠军的头像、名字和「N 个群」巨数；共同群出成一排群头像徽记
     （不出群名，与屏幕版同一套表达），前五里的其他四位排成 2×2 的名册条。
     文案与屏幕版同一份（report-mate），不在这里另写一版。 */
  .mt { flex: 1; display: flex; flex-direction: column; justify-content: center; position: relative; text-align: center; }
  .mt { --mt: #3f7f77; }
  .mt-kicker { display: flex; justify-content: space-between; align-items: baseline; text-align: left; font-size: 9pt; letter-spacing: 3px; color: var(--ink-soft); }
  .mt-kicker-meta { font-size: 8.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .mt-kicker-meta b { font-family: var(--serif); font-size: 11.5pt; font-weight: 600; color: var(--ink-soft); }
  .mt-orbit { position: absolute; left: 50%; top: 45%; z-index: 0; width: 178mm; height: 178mm; transform: translate(-50%, -50%); opacity: 0.9; pointer-events: none; }
  .mt-ring { position: absolute; inset: 0; border: 0.3mm solid color-mix(in srgb, var(--mt) 24%, transparent); border-radius: 50%; }
  .mt-ring.b { inset: 18mm; border-style: dashed; border-color: color-mix(in srgb, var(--mt) 16%, transparent); }
  .mt-dot { position: absolute; left: 50%; top: 50%; width: 1.2mm; height: 1.2mm; border-radius: 50%; background: color-mix(in srgb, var(--mt) 72%, transparent); box-shadow: 0 0 2mm color-mix(in srgb, var(--mt) 46%, transparent); }
  .mt-hero { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; }
  .mt-lede { font-family: var(--serif); font-size: 13pt; letter-spacing: 3px; color: var(--ink-soft); }
  .mt-avatar { display: flex; align-items: center; justify-content: center; width: 38mm; height: 38mm; margin-top: 6mm; border-radius: 50%; border: 0.3mm solid color-mix(in srgb, var(--mt) 76%, transparent); box-shadow: 0 0 0 3.5mm color-mix(in srgb, var(--mt) 8%, transparent), 0 0 9mm color-mix(in srgb, var(--mt) 22%, transparent); font-family: var(--serif); font-size: 17mm; color: var(--ink); overflow: hidden; }
  .mt-avatar .avatar.mt-avatar-face { width: 100%; height: 100%; font-size: 17mm; border-radius: 50%; outline: none; }
  .mt-name { margin-top: 4mm; font-family: var(--serif); font-size: 52pt; font-weight: 600; line-height: 1.08; letter-spacing: 2px; color: var(--ink); white-space: nowrap; }
  .mt-name.long { font-size: 41pt; }
  .mt-name.xl { font-size: 33pt; }
  .mt-countline { display: flex; justify-content: center; align-items: center; gap: 5mm; margin-top: 1mm; }
  .mt-count { font-family: var(--serif); font-size: 96pt; font-weight: 600; line-height: 1; letter-spacing: -3px; color: var(--mt); }
  .mt-unit { display: flex; flex-direction: column; align-items: flex-start; gap: 1mm; text-align: left; }
  .mt-unit b { font-family: var(--serif); font-size: 19pt; font-weight: 600; letter-spacing: 1px; color: var(--ink); }
  .mt-unit i { font-size: 8.5pt; font-style: normal; letter-spacing: 4px; color: var(--ink-muted); }
  .mt-cluster { position: relative; z-index: 1; margin-top: 7mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .mt-cluster-in { font-size: 9pt; letter-spacing: 5px; color: var(--ink-faint); }
  /* 共同群徽记：只出群头像，不出群名（群名进 title）。名次越靠前越大，一排
     看过去像一组由重到轻的音阶；比五段长群名安静得多，也不会抢掉名字与巨数。 */
  .mt-crest { display: flex; align-items: center; justify-content: center; gap: 2.4mm; margin-top: 4mm; }
  .mt-crest-item { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; }
  .mt-crest-face { display: block; width: 100%; height: 100%; font-family: var(--serif); font-size: 5mm; border-radius: 50%; outline: 0.25mm solid color-mix(in srgb, var(--mt) 34%, transparent); outline-offset: 0.5mm; }
  .mt-crest-item.r0 .mt-crest-face { width: 12mm; height: 12mm; font-size: 5mm; }
  .mt-crest-item.r1 .mt-crest-face { width: 10mm; height: 10mm; font-size: 4.2mm; }
  .mt-crest-item.r2 .mt-crest-face { width: 8.6mm; height: 8.6mm; font-size: 3.6mm; }
  .mt-crest-item.r3 .mt-crest-face { width: 7.6mm; height: 7.6mm; font-size: 3.2mm; }
  .mt-crest-item.r4 .mt-crest-face { width: 6.8mm; height: 6.8mm; font-size: 2.9mm; }
  .mt-crest-plus { display: inline-flex; align-items: center; justify-content: center; min-width: 7.2mm; height: 7.2mm; padding: 0 1.2mm; margin-left: 0.6mm; border: 0.25mm dashed color-mix(in srgb, var(--mt) 48%, transparent); border-radius: 999px; font-family: var(--serif-base); font-size: 7.5pt; font-weight: 600; color: var(--ink-muted); }
  .avatar.mt-mini { width: 6.4mm; height: 6.4mm; font-size: 3mm; border: 0.2mm solid color-mix(in srgb, var(--mt) 44%, transparent); outline: none; }
  .mt-mood { position: relative; z-index: 1; margin: 7mm auto 0; max-width: 150mm; font-family: var(--serif); font-size: 11.5pt; line-height: 2; letter-spacing: 2px; color: var(--ink-muted); }
  /* 同路人：排序说明与「其他四位」名册。PDF/HTML 点不了换人，所以剩下四位
     只能一次排开 —— 2×2 的窄条，每人只留名次、头像、名字和共同群数；
     「为什么是榜首」由上面那段说明统一交代，不比每人再写一段更重复。 */
  .mt-rankline { position: relative; z-index: 1; display: flex; align-items: center; justify-content: center; gap: 4mm; margin-top: 1.5mm; font-size: 9.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .mt-rankline b { font-family: var(--serif); font-size: 14pt; font-weight: 600; color: var(--mt); }
  .mt-rankline i { font-style: normal; opacity: 0.55; }
  .mt-why { position: relative; z-index: 1; margin: 5.5mm auto 0; max-width: 172mm; box-sizing: border-box; padding: 4.5mm 6mm; border: 0.25mm solid color-mix(in srgb, var(--mt) 28%, var(--hair)); background: color-mix(in srgb, var(--paper-deep) 86%, transparent); text-align: left; }
  .mt-why-title { font-family: var(--serif); font-size: 13pt; font-weight: 600; letter-spacing: 2px; color: var(--ink-soft); }
  .mt-why-copy { margin: 2mm 0 0; font-family: var(--serif); font-size: 11pt; line-height: 1.85; letter-spacing: 1px; color: var(--ink-muted); }
  .mt-roster { position: relative; z-index: 1; margin-top: 5mm; padding-top: 3mm; border-top: 0.25mm solid var(--hair); }
  .mt-roster-in { font-size: 9pt; letter-spacing: 4px; color: var(--ink-faint); }
  .mt-others { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3mm; margin: 3.5mm 0 0; padding: 0; list-style: none; text-align: left; }
  .mt-other { display: flex; align-items: center; gap: 2.4mm; min-width: 0; padding: 2.6mm 3.5mm; border: 0.2mm solid var(--hair); border-radius: 1mm; background: color-mix(in srgb, var(--paper-deep) 82%, transparent); }
  .mt-other-rank { font-family: var(--serif); font-size: 9pt; font-weight: 600; color: var(--ink-faint); }
  .mt-other-name { flex: 1 1 auto; min-width: 0; overflow: hidden; font-family: var(--serif); font-size: 12pt; letter-spacing: 1px; color: var(--ink-soft); text-overflow: ellipsis; white-space: nowrap; }
  .mt-other-val { font-family: var(--serif); font-size: 13pt; font-weight: 600; color: var(--mt); }
  .mt-other-unit { font-size: 8pt; font-style: normal; letter-spacing: 1px; color: var(--ink-faint); }
  @media (prefers-color-scheme: dark) {
    .mt { --mt: #77cfc2; }
  }
  /* QQ 空间回忆页。静态产物没有流动胶片与巨数轮播，主体仍是「N 条说说」的
     巨大数字；冠军回忆压缩成一行带引号的名句，脚下胶片退成一行条状帧 ——
     每帧是日期 + 文字摘录（含图/视频标记），不依赖远程图片也能离线读。 */
  .qz { flex: 1; display: flex; flex-direction: column; justify-content: center; text-align: center; }
  .qz { --qz: #2f6fa8; --qz-gold: #b07c38; }
  .qz-kicker { display: flex; justify-content: space-between; align-items: baseline; text-align: left; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .qz-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .qz-kicker-meta b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .qz-lede { margin-top: 9mm; font-family: var(--serif); font-size: 12pt; letter-spacing: 3px; color: var(--ink-soft); }
  .qz-countline { display: flex; justify-content: center; align-items: center; gap: 5mm; margin-top: 1mm; }
  .qz-count { font-family: var(--serif); font-size: 100pt; font-weight: 600; letter-spacing: -4px; line-height: 1; color: var(--qz); }
  .qz-unit { display: flex; flex-direction: column; align-items: flex-start; gap: 1mm; text-align: left; }
  .qz-unit b { font-family: var(--serif); font-size: 17pt; font-weight: 600; letter-spacing: 1px; color: var(--ink); }
  .qz-unit i { font-size: 7pt; font-style: normal; letter-spacing: 4px; color: var(--ink-muted); }
  .qz-mood { margin-top: 1mm; font-family: var(--serif); font-size: 9.5pt; letter-spacing: 2px; color: var(--ink-muted); }
  .qz-gem { display: grid; grid-template-columns: minmax(0, 1fr) 36mm; align-items: center; gap: 6mm; margin: 7mm auto 0; max-width: 168mm; padding-top: 4mm; border-top: 0.25mm solid var(--hair); text-align: left; }
  .qz-gem-copy { min-width: 0; }
  .qz-gem-eyebrow { font-size: 7.5pt; font-weight: 700; letter-spacing: 4px; color: var(--qz); }
  .qz-gem-quote { display: block; margin-top: 2mm; overflow: hidden; font-family: var(--serif); font-size: 14pt; line-height: 1.7; letter-spacing: 1px; color: var(--ink); text-overflow: ellipsis; white-space: nowrap; }
  .qz-gem-meta { margin-top: 1.5mm; font-size: 8pt; letter-spacing: 2px; color: var(--ink-faint); }
  .qz-gem-meta b { font-family: var(--serif); font-size: 12pt; font-weight: 600; color: var(--qz-gold); }
  /* 常用设备分布页 */
  .dv { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 7mm; }
  .dv-kicker { display: flex; justify-content: space-between; align-items: baseline; font-size: 8pt; letter-spacing: 3px; color: var(--ink-soft); }
  .dv-kicker-meta { font-size: 7.5pt; letter-spacing: 2px; color: var(--ink-faint); }
  .dv-kicker-meta b { font-family: var(--serif); font-size: 10pt; font-weight: 600; color: var(--ink-soft); }
  .dv-lede { margin-top: 3mm; font-family: var(--serif); font-size: 12pt; letter-spacing: 2px; color: var(--ink-soft); }
  .dv-word { margin-top: 1mm; font-family: var(--serif); font-size: 54pt; font-weight: 600; line-height: 1.05; color: var(--ink); }
  .dv-share-line { display: flex; align-items: baseline; gap: 4mm; margin-top: 2mm; }
  .dv-share { font-family: var(--serif); font-size: 28pt; font-weight: 600; color: var(--accent); }
  .dv-sub { font-size: 8.5pt; letter-spacing: 2px; color: var(--ink-muted); }
  .dv-note { margin-top: 2mm; max-width: 145mm; font-family: var(--serif); font-size: 9.5pt; line-height: 1.8; color: var(--ink-muted); }
  .dv-group { padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .dv-group-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 3mm; }
  .dv-group-head b { font-size: 7.5pt; font-weight: 600; letter-spacing: 3px; color: var(--accent); }
  .dv-group-head span { font-size: 7.5pt; color: var(--ink-muted); }
  .dv-row { display: grid; grid-template-columns: 36mm 1fr 14mm 18mm; align-items: center; gap: 3mm; margin-top: 2.5mm; }
  .dv-name { font-size: 9pt; color: var(--ink); }
  .dv-name em { display: block; font-style: normal; font-size: 7pt; color: var(--ink-muted); }
  .dv-track { height: 1mm; border-radius: 999px; background: var(--hair); overflow: hidden; }
  .dv-fill { display: block; height: 100%; background: var(--accent); border-radius: inherit; }
  .dv-fill.is-ios { background: color-mix(in srgb, var(--ink) 62%, transparent); }
  .dv-fill.is-desktop { background: color-mix(in srgb, var(--rhythm) 80%, var(--ink) 20%); }
  .dv-pct { text-align: right; font-family: var(--serif); font-size: 11pt; font-weight: 600; color: var(--ink); }
  .dv-cnt { text-align: right; font-family: var(--mono); font-size: 7.5pt; color: var(--ink-muted); }
  .dv-builds { display: flex; flex-wrap: wrap; gap: 1mm 3mm; margin-top: 3mm; font-size: 8pt; line-height: 1.6; color: var(--ink-soft); }
  .dv-build-item { white-space: nowrap; }
  .dv-band { display: flex; padding-top: 4mm; border-top: 0.25mm solid var(--hair); }
  .dv-cell { flex: 1; padding-right: 4mm; }
  .dv-cell + .dv-cell { padding-left: 4mm; border-left: 0.25mm solid var(--hair); }
  .dv-dt { display: block; font-size: 7pt; letter-spacing: 2px; color: var(--ink-muted); }
  .dv-dd { margin-top: 1mm; display: flex; align-items: baseline; gap: 1mm; }
  .dv-dd b { font-family: var(--serif); font-size: 18pt; font-weight: 600; color: var(--ink); }
  .dv-dd i { font-style: normal; font-size: 8pt; color: var(--ink-muted); }
  .qz-gem-mark { display: flex; align-items: center; justify-content: center; width: 36mm; height: 24mm; border: 0.3mm solid color-mix(in srgb, var(--qz) 58%, transparent); font-family: var(--serif); font-size: 14mm; color: color-mix(in srgb, var(--qz) 62%, transparent); }
  .qz-gem-cover { width: 36mm; height: 26mm; overflow: hidden; border: 0.3mm solid color-mix(in srgb, var(--qz) 45%, transparent); background: var(--paper-deep); }
  .qz-gem-cover img { display: block; width: 100%; height: 100%; object-fit: cover; }
  .qz-reel { margin-top: 6mm; padding-top: 3mm; border-top: 0.25mm solid var(--hair); }
  .qz-reel-in { font-size: 7pt; letter-spacing: 5px; color: var(--ink-faint); }
  .qz-frames { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 2.6mm; margin-top: 3mm; }
  .qz-frame { min-width: 0; display: flex; flex-direction: column; height: 32mm; background: color-mix(in srgb, var(--qz) 7%, var(--paper-deep)); border: 0.2mm solid color-mix(in srgb, var(--qz) 24%, var(--hair)); text-align: left; overflow: hidden; }
  .qz-frame-thumb { display: block; width: 100%; height: 17mm; flex: 0 0 auto; object-fit: cover; }
  .qz-frame-body { flex: 1; min-height: 0; padding: 1.4mm 1.8mm; overflow: hidden; }
  .qz-frame-date { font-family: var(--serif); font-size: 6.5pt; color: var(--qz); letter-spacing: 1px; }
  .qz-frame-tag { margin-left: 1mm; font-size: 5.5pt; letter-spacing: 1px; color: var(--qz-gold); }
  .qz-frame-text { display: -webkit-box; margin-top: 0.8mm; overflow: hidden; font-family: var(--serif); font-size: 6.8pt; line-height: 1.4; letter-spacing: 0.4px; color: var(--ink-muted); -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
  .qz-frame.is-text-only .qz-frame-text { -webkit-line-clamp: 5; }
  @media (prefers-color-scheme: dark) {
    .qz { --qz: #8fc0e8; --qz-gold: #e2ae74; }
  }
  /* 结尾页 */
  .end { text-align: center; }
  .end-line { font-family: var(--serif); font-size: 12pt; letter-spacing: 5px; color: var(--ink-muted); }
  .end-title { margin-top: 4mm; font-family: var(--serif); font-size: 52pt; font-weight: 600; letter-spacing: 4px; color: var(--ink); }
  .end-sub { margin-top: 8mm; font-family: var(--serif); font-size: 11.5pt; line-height: 2; color: var(--ink-soft); }
  /* 兜底页 */
  .title { margin-top: 6mm; font-family: var(--serif); font-size: 34pt; font-weight: 600; letter-spacing: 1px; color: var(--ink); }
  .desc { margin-top: 5mm; font-family: var(--serif); font-size: 11.5pt; line-height: 1.9; color: var(--ink-soft); }
  .note { margin-top: 12mm; padding-top: 5mm; border-top: 0.25mm solid var(--hair); font-size: 9pt; color: var(--ink-faint); }
  .foot {
    position: relative;
    z-index: 1;
    display: flex;
    justify-content: space-between;
    padding-top: 4mm;
    border-top: 0.25mm solid var(--hair);
    font-size: 7.5pt;
    letter-spacing: 2px;
    color: var(--ink-faint);
  }
`;

function slideOpen(ghost: string, year: number, ghostCenter = false): string {
  const ghostEl = ghost
    ? `<div class="ghost${ghostCenter ? ' center' : ''}">${escapeHtml(ghost)}</div>`
    : '';
  return `<section class="slide">${ghostEl}
    <div class="brand">
      <span class="brand-name">WEQ ${escapeHtml(reportKindLabel(year))}</span>
      <span class="brand-tag">QQ CHAT WRAPPED</span>
    </div>
    <div class="body">`;
}

/**
 * 导出 HTML 里的一颗头像。预热过（data URI 可用）就画真脸，否则退回首字
 * 圆牌 —— 与屏幕版同一种降级。`cls` 追加尺寸/修饰类。
 */
function avatarImg(inlinedAsset: AssetLookup, uin: unknown, name: string, cls: string): string {
  const initial = Array.from(name)[0] ?? '?';
  const url = reportAvatarUrl(uin);
  const src = url ? inlinedAsset(url) : null;
  if (!src) return `<span class="avatar ${cls}">${escapeHtml(initial)}</span>`;
  return `<img class="avatar ${cls}" src="${src}" alt="">`;
}

/** 同路人页的共同群徽记：群头像小圆牌（`groupCode` 走 group scope）。 */
function groupCrestImg(
  inlinedAsset: AssetLookup,
  groupCode: unknown,
  groupName: string,
  rank: number,
): string {
  const initial = Array.from(groupName)[0] ?? '群';
  const url = reportGroupAvatarUrl(groupCode);
  const src = url ? inlinedAsset(url) : null;
  const face = src
    ? `<img class="avatar mt-crest-face" src="${src}" alt="">`
    : `<span class="avatar mt-crest-face">${escapeHtml(initial)}</span>`;
  return `<span class="mt-crest-item r${rank}" title="${escapeHtml(groupName)}">${face}</span>`;
}

function slideFoot(right: string): string {
  return `</div>
    <div class="foot"><span>数据来自本机 QQ 聊天记录（私聊 + 群聊）</span><span>${escapeHtml(right)}</span></div>
  </section>`;
}

function overviewSlide(data: Record<string, unknown>): string {
  const year = Number(data.year ?? 0);
  const totalSent = Number(data.totalSent ?? 0);
  const totalReceived = Number(data.totalReceived ?? 0);
  const c2cSent = Number(data.c2cSent ?? 0);
  const groupSent = Number(data.groupSent ?? 0);
  const sum = Math.max(1, c2cSent + groupSent);
  const c2cPct = Math.round((c2cSent / sum) * 100);
  const groupPct = 100 - c2cPct;
  // 日均分母由服务端下发（自然年整年 / 历史以来从首条消息算起），屏幕与导出同源。
  const perDay = totalSent / Math.max(1, Number(data.spanDays ?? 1));
  const echo = totalSent > 0 ? Math.round((totalReceived / totalSent) * 100) : 0;
  const firstMessageTime = typeof data.firstMessageTime === 'number' ? data.firstMessageTime : null;
  const since = reportSinceLabel(year, firstMessageTime);
  const eraLabel = reportEraLabel(year) + (since ? `（${since}）` : '');

  return `${slideOpen(isAllTimeYear(year) ? 'ALL' : String(year), year)}
    <div class="lede">${escapeHtml(eraLabel)}，你把心事敲成了</div>
    <div class="hero">
      <span class="hero-num">${fmt(totalSent)}</span>
      <span class="hero-unit">句话</span>
    </div>
    <div class="rail">
      <div class="rail-track">
        <span class="rail-c2c" style="width:${c2cPct}%"></span>
        <span class="rail-group" style="width:${groupPct}%"></span>
      </div>
      <div class="rail-legend">
        <span class="rail-side">
          <span class="rail-pct">${c2cPct}%</span><span class="rail-name">私聊</span><span class="rail-count">${fmt(c2cSent)}</span>
        </span>
        <span class="rail-side right">
          <span class="rail-count">${fmt(groupSent)}</span><span class="rail-name">群聊</span><span class="rail-pct">${groupPct}%</span>
        </span>
      </div>
    </div>
    <div class="band">
      <div class="band-cell">
        <div class="band-dt">日均</div>
        <div class="band-dd"><span class="band-num">${formatPerDay(perDay)}</span><span class="band-unit">条</span></div>
      </div>
      <div class="band-cell">
        <div class="band-dt">收到</div>
        <div class="band-dd"><span class="band-num">${fmt(totalReceived)}</span><span class="band-unit">条</span></div>
      </div>
      <div class="band-cell">
        <div class="band-dt">你说 100 句，世界回了</div>
        <div class="band-dd"><span class="band-num">${fmt(echo)}</span><span class="band-unit">句</span></div>
      </div>
    </div>${slideFoot(`${reportPeriodLabel(year)} / OVERVIEW`)}`;
}

/** 装扮页示例文案筛选：跳过纯数字/长数字 ID、URL、纯符号与代码片段。 */
function isNoisyDressSample(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  if (/^[\d\s\-_#.:/+]+$/.test(s)) return true;
  if (/\d{8,}/.test(s)) return true;
  if (/https?:\/\/|www\.|[a-z0-9-]+\.(com|cn|net|org|io|gg|tv|me|app|top|xyz)\b/i.test(s))
    return true;
  if (/[{}[\];<>]{2,}/.test(s)) return true;
  if (!/[\p{Script=Han}A-Za-z]/u.test(s)) return true;
  return false;
}

function pickDressSample(samples: string[], year: number): string {
  const clean = samples.map((s) => s.trim()).filter((s) => !isNoisyDressSample(s));
  if (clean.length > 0) {
    const withHan = clean.filter((s) => /\p{Script=Han}/u.test(s));
    const pool = withHan.length > 0 ? withHan : clean;
    const preferred = pool.filter((s) => s.length >= 4 && s.length <= 42);
    const candidates = preferred.length > 0 ? preferred : pool;
    const best = candidates.reduce((acc, s) => (s.length > acc.length ? s : acc), '');
    return best.length > 48 ? `${best.slice(0, 48)}…` : best;
  }
  return isAllTimeYear(year) ? '一直最爱这身。' : '这一年，我最爱这身。';
}

/** 按九宫格切片元数据拼内联样式（与屏幕版 DressBubble 几何同源）；无元数据时走安全默认。 */
function exportBubbleStyle(
  uri: string,
  skin: ReportHtmlBubbleSkin | null,
  scale: number,
  extraFontFamily?: string | null,
  isCase = false,
): string {
  const parts: string[] = [`border-image-source:url('${uri}')`];
  if (skin) {
    const { left, top, right, bottom } = skin.slice;
    const px = (v: number): string => `${Math.round(v * 100) / 100}px`;
    const wTop = top * scale;
    const wRight = right * scale;
    const wBottom = bottom * scale;
    const wLeft = left * scale;
    const avg = (top + bottom) / 2;
    const padRatio = 0.6;
    const topPad = Math.max(2, wTop * padRatio + (avg - top) * scale * 0.5);
    const bottomPad = Math.max(2, wBottom * padRatio + (avg - bottom) * scale * 0.5);
    const sidePad = Math.max(4, Math.max(wLeft, wRight) * padRatio);
    parts.push(`border-image-slice:${top} ${right} ${bottom} ${left} fill`);
    parts.push(`border-image-width:${px(wTop)} ${px(wRight)} ${px(wBottom)} ${px(wLeft)}`);
    parts.push(`padding:${px(topPad)} ${px(sidePad)} ${px(bottomPad)}`);
    parts.push(`min-width:${px((left + right) * scale)}`);
    parts.push(`min-height:${px((top + bottom) * scale)}`);
    if (isCase) {
      parts.push('width:auto');
    }
    if (skin.textColor && isSafeCssColor(skin.textColor)) parts.push(`color:${skin.textColor}`);
  }
  if (extraFontFamily) {
    parts.push(`font-family:"${extraFontFamily}", var(--serif)`);
  }
  return parts.join(';');
}

function isSafeCssColor(color: string): boolean {
  const trimmed = color.trim();
  return /^#[0-9a-fA-F]{3,8}$|^rgba?\(\s*[\d.,\s%]+\)$|^hsla?\(\s*[\d.,\s%a-zA-Z]+\)$/.test(
    trimmed,
  );
}

/**
 * 装扮页的导出版。
 *
 * A4 竖版上下布局：上方最爱的一身（头像 + 挂件 + 真九宫格气泡 + 巨数），
 * 下方三类单品展柜（全宽单行 5 格，避免多行折行溢出裁切），页脚单次展示
 * 套装三件名与覆盖率。装扮编号一律不出现。
 */
function dressSlide(
  data: Record<string, unknown>,
  inlinedAsset: AssetLookup,
  options?: ReportHtmlOptions,
): string {
  const year = Number(data.year ?? 0);
  const decorated = Number(data.decorated ?? 0);
  const totalSent = Number(data.totalSent ?? 0);
  const coverageRaw = totalSent > 0 ? (decorated / totalSent) * 100 : 0;
  const coverage = Math.round(coverageRaw);
  const coverageText = coverage > 0 ? fmt(coverage) : coverageRaw > 0 ? '<1' : '0';

  type Outfit = {
    key: string;
    count: number;
    samples: string[];
    bubbleId?: number;
    fontId?: number;
    widgetId?: number;
    bubbleName: string;
    fontName: string;
    widgetName: string;
  };
  type KindItem = { itemId: number; name: string; count: number };
  const outfits = (data.outfits ?? []) as Outfit[];
  const hero = outfits[0];
  const heroBubble =
    hero?.bubbleId && hero.bubbleId > 0 ? inlinedAsset(reportDressBubbleUrl(hero.bubbleId)) : null;
  const heroBubbleSkin =
    hero?.bubbleId && hero.bubbleId > 0 ? (options?.bubbleSkins?.get(hero.bubbleId) ?? null) : null;
  const heroFontReady =
    hero?.fontId && hero.fontId > 0
      ? Boolean(inlinedAsset(reportDressFontUrl(hero.fontId)))
      : false;
  const heroFontFamily = heroFontReady && hero?.fontId ? exportFontFamily(hero.fontId) : null;
  const heroPendant =
    hero?.widgetId && hero.widgetId > 0
      ? inlinedAsset(reportDressPendantUrl(hero.widgetId, 1))
      : null;
  const resolvedSelfAvatarUrl = options?.selfAvatarUrl || reportAvatarUrl(options?.selfUin);
  const selfAvatarSrc = resolvedSelfAvatarUrl ? inlinedAsset(resolvedSelfAvatarUrl) : null;
  const selfInitial = Array.from(options?.selfNick || '我')[0] ?? '我';
  const outfitCount = Number(data.outfitCount ?? outfits.length);

  /** 那套的三件款名连成一行。都没记过元数据就是空串，整行不出现。 */
  const wornAs = (outfit: Outfit): string =>
    [
      outfit.bubbleName && `气泡「${outfit.bubbleName}」`,
      outfit.fontName && `字体「${outfit.fontName}」`,
      outfit.widgetName && `挂件「${outfit.widgetName}」`,
    ]
      .filter(Boolean)
      .join('、');

  const heroLine = hero ? pickDressSample(hero.samples ?? [], year) : '';

  /** 一个展柜的三种陈列（每类最多 5 件，单行排齐不折行不溢出）。 */
  const kindRows = (
    [
      ['bubble', '气泡', '款', '用过'],
      ['font', '字体', '款', '用过'],
      ['widget', '挂件', '款', '戴过'],
    ] as const
  ).map(([kindKey, title, unit, verb]) => {
    const kind = (data[kindKey] ?? {}) as {
      distinct?: number;
      items?: KindItem[];
      total?: number;
    };
    const items = (kind.items ?? []).slice(0, 5);
    const more = Math.max(0, Number(kind.distinct ?? items.length) - items.length);
    const itemHtml = items
      .map((item) => {
        let art = '';
        if (kindKey === 'bubble') {
          const itemId = Number(item.itemId);
          const uri = itemId > 0 ? inlinedAsset(reportDressBubbleUrl(itemId)) : null;
          const skin = itemId > 0 ? (options?.bubbleSkins?.get(itemId) ?? null) : null;
          art = uri
            ? `<div class="dr-item-art"><div class="dr-case-bubble" style="${exportBubbleStyle(
                uri,
                skin,
                0.28,
                null,
                true,
              )}"></div></div>`
            : `<div class="dr-item-art"><span class="dr-font-sample">气泡</span></div>`;
        } else if (kindKey === 'font') {
          const itemId = Number(item.itemId);
          const hasFont = itemId > 0 && Boolean(inlinedAsset(reportDressFontUrl(itemId)));
          const fontStyle = hasFont
            ? ` style="font-family:'${exportFontFamily(itemId)}', var(--serif-base)"`
            : '';
          art = `<div class="dr-item-art"><span class="dr-font-sample"${fontStyle}>${escapeHtml(
            item.name || '岁岁安暖',
          )}</span></div>`;
        } else {
          const uri =
            Number(item.itemId) > 0
              ? inlinedAsset(reportDressPendantUrl(Number(item.itemId), 1))
              : null;
          art = `<div class="dr-item-art">${
            uri
              ? `<span class="dr-pendant-art"><img src="${uri}" alt=""></span>`
              : `<span class="dr-font-sample">${escapeHtml(item.name || '挂件')}</span>`
          }</div>`;
        }
        return `<div class="dr-item">${art}
          <span class="dr-item-meta">
            <span class="dr-item-name">${escapeHtml(item.name || `这款${title}`)}</span>
            <span class="dr-item-count">${escapeHtml(verb)} ${fmt(Number(item.count ?? 0))} 次</span>
          </span>
        </div>`;
      })
      .join('');
    return `<div class="dr-shelf">
      <div class="dr-shelf-label">
        <b>${title}</b>
        <span class="dr-shelf-count"><i>${fmt(Number(kind.distinct ?? items.length))}</i>${unit}</span>
        ${more > 0 ? `<span class="dr-shelf-more">另有 ${fmt(more)} ${unit}</span>` : ''}
      </div>
      ${
        items.length > 0
          ? `<div class="dr-shelf-items">${itemHtml}</div>`
          : `<p class="dr-item-empty">${escapeHtml(reportTimePhrase(year))}没有换过新的${title}，一直保持原样。</p>`
      }
    </div>`;
  });

  const selfFaceHtml = `<span class="dr-face">${
    selfAvatarSrc
      ? `<img class="avatar dr-face-img" src="${selfAvatarSrc}" alt="">`
      : `<span class="avatar dr-face-img">${escapeHtml(selfInitial)}</span>`
  }${heroPendant ? `<img class="dr-face-pendant" src="${heroPendant}" alt="">` : ''}</span>`;

  const heroBlock = hero
    ? `<div class="dr-hero-col">
        <div class="dr-bubble-line">
          ${selfFaceHtml}
          ${
            heroBubble
              ? `<div class="dr-bubble" style="${exportBubbleStyle(
                  heroBubble,
                  heroBubbleSkin,
                  0.34,
                  heroFontFamily,
                  false,
                )}">${escapeHtml(heroLine)}</div>`
              : `<div class="dr-say"${
                  heroFontFamily ? ` style="font-family:'${heroFontFamily}', var(--serif)"` : ''
                }>${escapeHtml(heroLine)}</div>`
          }
        </div>
        <div class="dr-hero-stats">
          <div class="dr-punch">
            <span class="dr-hero-num">${fmt(Number(hero.count ?? 0))}</span>
            <span class="dr-hero-unit">条消息穿这身</span>
          </div>
          <p class="dr-hero-mini">${escapeHtml(reportWholeSpanLabel(year))} <b>${coverageText}%</b> 的发言带着装扮${
            outfitCount > 0 ? `，换过 <b>${fmt(outfitCount)}</b> 身` : ''
          }</p>
        </div>
      </div>`
    : '';

  const heroWornAs = hero ? wornAs(hero) : '';

  return `${slideOpen(isAllTimeYear(year) ? 'ALL' : String(year), year)}
    <div class="dr">
      <div class="dr-kicker">${escapeHtml(
        reportEraLabel(year),
      )}，我最爱这身装扮<span class="dr-kicker-rule" aria-hidden></span></div>
      ${
        hero
          ? `<div class="dr-window">${heroBlock}
              <aside class="dr-showcase">
                <p class="dr-sh-head"><b>装扮展柜</b><span>用过的，都值得收好</span></p>
                ${kindRows.join('')}
              </aside>
            </div>
            <div class="dr-foot">
              <span class="dr-foot-note">${escapeHtml(heroWornAs || '这套三件，陪你说了很多话。')}</span>
              <span class="dr-foot-sum">打扮了 <b>${fmt(decorated)}</b> 条消息（${escapeHtml(reportWholeSpanLabel(year))} ${
                coverageText
              }%）</span>
            </div>`
          : `<div class="dr-say">${escapeHtml(reportTimePhrase(year))}，你还没有记下可说的装扮故事。</div>`
      }
    </div>
    ${slideFoot(`${reportPeriodLabel(year)} / DRESS`)}`;
}

/**
 * 私聊火花页的导出版。屏幕版中间的绿墙可以在「历史以来」口径下逐年切换；
 * 导出是静态的，所以固定渲染服务端下发的默认墙年（自然年 = 该年，历史以来 =
 * 最近一个有私聊发言的年份），正文和巨数口径不变。
 */
function sparkSlide(data: Record<string, unknown>): string {
  const year = Number(data.year ?? 0);
  const top = (data.topDay ?? null) as {
    year: number;
    month: number;
    day: number;
    peerName: string;
    total: number;
    mine: number;
    words: string[];
  } | null;
  const wallYear = Number(data.wallYear ?? year);
  const wallWindow = (data.wallWindow ?? null) as {
    fromYear: number;
    fromMonth: number;
    toYear: number;
    toMonth: number;
  } | null;
  const wallDays = (data.wallDays ?? []) as Array<{
    year: number;
    month: number;
    day: number;
    count: number;
  }>;
  const spark = (data.spark ?? null) as {
    days: number;
    peerName: string;
  } | null;
  const sentTotal = Number(data.sentTotal ?? 0);
  const activeDays = Number(data.activeDays ?? 0);
  const longestSelfRun = Number(data.longestSelfRun ?? 0);
  const wall = wallWindow ? wallDays : wallDays.filter((day) => day.year === wallYear);
  const wallTitle = wallWindow
    ? `${timeFormat.formatPartialDate({ year: wallWindow.fromYear, month: wallWindow.fromMonth })} — ${timeFormat.formatPartialDate({ year: wallWindow.toYear, month: wallWindow.toMonth })}`
    : `${wallYear} 年`;

  const hero =
    top == null
      ? ''
      : `
    <div class="sp-kicker">
      <span>${escapeHtml(reportEraLabel(year))} / 全部私聊里，最滚烫的一天</span>
      <span class="sp-kicker-date">${timeFormat.formatPartialDate(top)}</span>
    </div>
    <div class="sp-say">你和 <b>${escapeHtml(top.peerName)}</b></div>
    <div class="sp-hero">
      <span class="sp-hero-num">${fmt(top.total)}</span>
      <span class="sp-hero-unit">条消息</span>
    </div>
    ${
      top.words?.[0]
        ? `<div class="sp-wordline"><span>那天你们说得最多的，是</span><b class="sp-wordline-word">${escapeHtml(top.words[0])}</b></div>`
        : ''
    }`;

  const bands = [
    { label: '私聊发出', value: fmt(sentTotal), unit: '条' },
    { label: '开口天数', value: fmt(activeDays), unit: '天' },
    { label: '最长连续发言', value: fmt(longestSelfRun), unit: '天' },
    {
      label: '最长火花',
      value: fmt(spark?.days ?? 0),
      unit: '天',
      note: spark?.peerName ?? '还没有人陪你连成一条线',
    },
  ];

  return `${slideOpen(isAllTimeYear(year) ? 'ALL' : String(year), year)}
    ${hero}
    <div class="sp-wall">
      <div class="sp-wall-head">
        <span class="sp-wall-title">${escapeHtml(wallTitle)}</span>
        <span class="sp-wall-sub">我发出的私聊</span>
      </div>
      ${exportWall(wallYear, wall, wallWindow)}
    </div>
    <div class="sp-band">
      ${bands
        .map(
          (band) => `
        <div class="sp-cell-band">
          <div class="sp-dt">${escapeHtml(band.label)}</div>
          <div class="sp-dd"><span class="sp-num">${band.value}</span><span class="sp-unit">${band.unit}</span></div>
          ${band.note ? `<div class="sp-note">${escapeHtml(band.note)}</div>` : ''}
        </div>`,
        )
        .join('')}
    </div>${slideFoot(`${reportPeriodLabel(year)} / SPARK`)}`;
}

/** GitHub 绿墙的静态 HTML：全宽铺满、带月份标尺与图例，非当年占位格与 0 发言格区分。 */
function exportWall(
  year: number,
  days: Array<{ year?: number; month: number; day: number; count: number }>,
  wallWindow?: { fromYear: number; fromMonth: number; toYear: number; toMonth: number } | null,
): string {
  const start = wallWindow
    ? new Date(Date.UTC(wallWindow.fromYear, wallWindow.fromMonth - 1, 1))
    : new Date(Date.UTC(year, 0, 1));
  const end = wallWindow
    ? new Date(Date.UTC(wallWindow.toYear, wallWindow.toMonth, 0))
    : new Date(Date.UTC(year, 11, 31));
  const totalDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1);
  const mondayOffset = (start.getUTCDay() + 6) % 7;
  const weekCount = Math.ceil((mondayOffset + totalDays) / 7);

  const countByDay = new Map<string, number>();
  for (const day of days) {
    const key = wallWindow
      ? `${day.year ?? year}-${day.month}-${day.day}`
      : `${day.month}-${day.day}`;
    countByDay.set(key, day.count);
  }
  const counts = [...countByDay.values()];
  const maxCount = counts.length ? Math.max(...counts) : 1;

  const marks: Array<{ label: string; left: number }> = [];
  if (wallWindow) {
    let cursorYear = wallWindow.fromYear;
    let cursorMonth = wallWindow.fromMonth;
    for (let i = 0; i < 14; i++) {
      if (
        cursorYear > wallWindow.toYear ||
        (cursorYear === wallWindow.toYear && cursorMonth > wallWindow.toMonth)
      )
        break;
      const dayOffset = Math.floor(
        (Date.UTC(cursorYear, cursorMonth - 1, 1) - start.getTime()) / 86_400_000,
      );
      const week = Math.floor((dayOffset + mondayOffset) / 7);
      marks.push({
        label: String(cursorMonth),
        left: (week / Math.max(1, weekCount)) * 100,
      });
      cursorMonth += 1;
      if (cursorMonth > 12) {
        cursorMonth = 1;
        cursorYear += 1;
      }
    }
  } else {
    for (let month = 1; month <= 12; month++) {
      const dayOffset = Math.floor((Date.UTC(year, month - 1, 1) - start.getTime()) / 86_400_000);
      const week = Math.floor((dayOffset + mondayOffset) / 7);
      marks.push({
        label: String(month),
        left: (week / Math.max(1, weekCount)) * 100,
      });
    }
  }

  const columns: string[] = [];
  for (let week = 0; week < weekCount; week++) {
    let column = '<div class="sp-col">';
    for (let dow = 0; dow < 7; dow++) {
      const dayOffset = week * 7 + dow - mondayOffset;
      if (dayOffset < 0 || dayOffset >= totalDays) {
        column += '<span class="sp-cell is-pad"></span>';
      } else {
        const date = new Date(start.getTime() + dayOffset * 86_400_000);
        const key = wallWindow
          ? `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}-${date.getUTCDate()}`
          : `${date.getUTCMonth() + 1}-${date.getUTCDate()}`;
        const count = countByDay.get(key) ?? 0;
        const level = count === 0 ? 0 : Math.min(4, 1 + Math.ceil((count / maxCount) * 3));
        column += `<span class="sp-cell is-${level}"></span>`;
      }
    }
    column += '</div>';
    columns.push(column);
  }
  const monthMarksHtml = `<div class="sp-wall-months">${marks
    .map((m) => `<span style="left:${m.left.toFixed(2)}%">${escapeHtml(m.label)}</span>`)
    .join('')}</div>`;
  const legendHtml = `<div class="sp-wall-legend"><span>少</span>${[0, 1, 2, 3, 4]
    .map((lvl) => `<span class="sp-cell is-${lvl}"></span>`)
    .join('')}<span>多</span></div>`;
  return `${monthMarksHtml}<div class="sp-cols" style="--weeks:${weekCount}">${columns.join('')}</div>${legendHtml}`;
}

/**
 * 好友榜页的导出版。
 *
 * 头像在预热后以 data URI 内联（缺席回首字圆牌）。两幕的形状是这一页的主角：
 * 火花横向引线 + 消息纵向柱阵 —— 静态产物没有动画，引线和柱子直接画在终态。
 */
function friendsSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const year = Number(data.year ?? 0);
  type Entry = { peerUin?: string; peerName: string; value: number; messages: number };
  const sparkTop = (data.sparkTop ?? []) as Entry[];
  const messageTop = (data.messageTop ?? []) as Entry[];
  const friendCount = Number(data.friendCount ?? 0);
  const totalMessages = Number(data.totalMessages ?? 0);

  /** 幕头：幕名 + 副题。色调由外层 `.fr-board.spark` / `.msg` 的 --tone 决定。 */
  const head = (eyebrow: string, sub: string): string =>
    `<div class="fr-head"><span class="fr-eyebrow">${escapeHtml(eyebrow)}</span><span class="fr-sub">${escapeHtml(sub)}</span></div>`;

  /** 以冠军为满格的百分比，与屏幕版同一个下限（4%）。 */
  const ratio = (value: number, top: number): number =>
    Math.max(4, Math.round((value / Math.max(1, top)) * 100));

  // ── 第一幕：横向引线 ──
  const champSpark = sparkTop[0];
  const fuse = champSpark
    ? `<div class="fr-fuse-head">
         <div class="fr-fuse-who">
           ${avatarImg(inlinedAsset, champSpark.peerUin, champSpark.peerName, 'fr-face fr-face-lg')}
           <span class="fr-fuse-name">${escapeHtml(champSpark.peerName)}</span>
           <span class="fr-fuse-msgs">${fmt(champSpark.messages)} 条私聊</span>
         </div>
         <div class="fr-fuse-val">
           <span class="fr-num fr-fuse-num">${fmt(champSpark.value)}</span>
           <span class="fr-fuse-unit">天</span>
         </div>
       </div>
       <div class="fr-fuse-track">
         <span class="fr-fuse-burn" style="width:100%"><span class="fr-fuse-ember"></span></span>
       </div>
       ${sparkTop
         .slice(1)
         .map(
           (entry, index) => `<div class="fr-fuse-runner">
             <span class="fr-fuse-rank">0${index + 2}</span>
             <span class="fr-fuse-rname">${escapeHtml(entry.peerName)}</span>
             <span class="fr-fuse-rtrack"><span style="width:${ratio(entry.value, champSpark.value)}%"></span></span>
             <span class="fr-fuse-rnum">${fmt(entry.value)}</span>
             <span class="fr-fuse-runit">天</span>
           </div>`,
         )
         .join('')}`
    : '<div class="fr-empty">还没有一段连续几天都舍不得断的聊天</div>';

  // ── 第二幕：纵向柱阵（前八名）。最高柱 30mm，最矮也留 3mm。 ──
  const topBars = messageTop.slice(0, 8);
  const champMsg = topBars[0];
  const vol = champMsg
    ? `<div class="fr-vol">
         <div class="fr-vol-champ">
           <div class="fr-vol-row">
             <span class="fr-num fr-vol-num">${fmt(champMsg.value)}</span>
             <span class="fr-vol-unit">条</span>
           </div>
           <div class="fr-vol-name">${escapeHtml(champMsg.peerName)}</div>
         </div>
         <div class="fr-stacks" style="grid-template-columns:repeat(${topBars.length}, minmax(0, 1fr))">
           ${topBars
             .map((entry, index) => {
               const h = Math.max(
                 3,
                 Math.round((entry.value / Math.max(1, champMsg.value)) * 30 * 10) / 10,
               );
               return `<div class="fr-stack${index === 0 ? ' champ' : ''}">
                 ${index === 0 ? avatarImg(inlinedAsset, entry.peerUin, entry.peerName, 'fr-face fr-face-stack') : ''}
                 <span class="fr-stack-val"><b>${fmt(entry.value)}</b><i>条</i></span>
                 <span class="fr-stack-bar" style="height:${h}mm"></span>
                 <span class="fr-stack-name">${escapeHtml(entry.peerName)}</span>
               </div>`;
             })
             .join('')}
         </div>
       </div>`
    : '<div class="fr-empty">还没有一个有来有往的人——第一条消息，随时可以发</div>';

  return `${slideOpen(isAllTimeYear(year) ? 'ALL' : String(year), year)}
    <div class="fr-kicker">
      <span>${escapeHtml(reportEraLabel(year))} / 和你来往最深的人</span>
      <span class="fr-kicker-meta">${fmt(friendCount)} 位好友 / ${fmt(totalMessages)} 条私聊</span>
    </div>
    <div class="fr-board spark">
      ${head('最长火花', '连续这么多天，你们谁都没舍得断')}
      ${fuse}
    </div>
    <div class="fr-board msg">
      ${head('聊得最多', '说不完的话，最后都堆成了这座小山')}
      ${vol}
    </div>
    ${slideFoot(`${reportPeriodLabel(year)} / FRIENDS`)}`;
}

/**
 * 谁先开口页的导出版。屏幕版的主角是巨数 + 一句裁决、轨上的星标自己会滑；
 * 静态产物里星标直接落在最终位置 —— 它把「主动」画成一枚指向 TA / 我之间的
 * 光点，数字和句子都只是这枚光点的注脚。
 */
function openersSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const year = Number(data.year ?? 0);
  const allTime = isAllTimeYear(year);
  const peerCount = Number(data.peerCount ?? 0);
  const totalStarts = Number(data.totalStarts ?? 0);
  const selfStarts = Number(data.selfStarts ?? 0);
  const peerStarts = Number(data.peerStarts ?? 0);
  const selfPct = Math.round(Number(data.selfRatio ?? 0) * 100);
  const mood =
    selfPct >= 60
      ? '原来，你一直是那个先想到别人的人。这份主动，很珍贵。'
      : selfPct <= 40
        ? '原来，你一直被人放在心上——有人总比你先一步想你。'
        : '原来，你们总在差不多的时刻，同时想起彼此。';

  type CastRole = { kind: 'mine' | 'peer' | 'balanced'; entry: Record<string, unknown> | null };
  const mostMine = (data.mostMine ?? null) as Record<string, unknown> | null;
  const mostPeer = (data.mostPeer ?? null) as Record<string, unknown> | null;
  const balanced = (data.balanced ?? null) as Record<string, unknown> | null;
  const cast: CastRole[] = [];
  const seen = new Set<string>();
  const push = (kind: CastRole['kind'], entry: Record<string, unknown> | null): void => {
    const uid = entry?.peerUid ? String(entry.peerUid) : '';
    if (entry && !seen.has(uid)) {
      seen.add(uid);
      cast.push({ kind, entry });
    }
  };
  if (selfPct >= 55) {
    push('mine', mostMine);
    push('balanced', balanced);
    push('peer', mostPeer);
  } else if (selfPct <= 45) {
    push('peer', mostPeer);
    push('balanced', balanced);
    push('mine', mostMine);
  } else {
    push('balanced', balanced);
    push('mine', mostMine);
    push('peer', mostPeer);
  }

  const line = (role: CastRole): string => {
    const entry = role.entry as {
      peerUid?: string;
      peerUin?: string;
      peerName: string;
      selfStarts: number;
      peerStarts: number;
      totalStarts: number;
    };
    const roleLabel =
      role.kind === 'mine'
        ? '你发起占比最高'
        : role.kind === 'peer'
          ? 'TA 发起占比最高'
          : '最接近 50%';
    const face = avatarImg(inlinedAsset, entry.peerUin, entry.peerName, 'op-face');
    if (role.kind === 'mine') {
      const minePct = Math.round((entry.selfStarts / entry.totalStarts) * 100);
      return `${face}<span class="op-line-say"><span class="op-line-role">${roleLabel}</span><em>${escapeHtml(
        entry.peerName,
      )}</em>，这 ${fmt(entry.totalStarts)} 场里你先发起 ${fmt(entry.selfStarts)} 次（发起率 ${minePct}%）—— 是你一直在把 TA 找回来。</span>`;
    }
    if (role.kind === 'peer') {
      const peerPct = Math.round((entry.peerStarts / entry.totalStarts) * 100);
      return `${face}<span class="op-line-say"><span class="op-line-role">${roleLabel}</span><em>${escapeHtml(
        entry.peerName,
      )}</em>，这 ${fmt(entry.totalStarts)} 场里 TA 先发起 ${fmt(entry.peerStarts)} 次（发起率 ${peerPct}%）—— 有人总比你早一步想你。</span>`;
    }
    const minePct = Math.round((entry.selfStarts / entry.totalStarts) * 100);
    const peerPct = 100 - minePct;
    return `${face}<span class="op-line-say"><span class="op-line-role">${roleLabel}</span><em>${escapeHtml(
      entry.peerName,
    )}</em>，开场 ${fmt(entry.selfStarts)} : ${fmt(
      entry.peerStarts,
    )}，发起率 ${minePct}% : ${peerPct}% —— 谁先想起谁，都不算抢先。</span>`;
  };

  return `${slideOpen(allTime ? 'ALL' : String(year), year)}
    <div class="op-kicker">
      <span>${escapeHtml(reportEraLabel(year))} / 谁先开口</span>
      <span class="op-kicker-meta">${fmt(peerCount)} 位朋友 / ${fmt(totalStarts)} 场开场</span>
    </div>
    <div class="op-lede">${escapeHtml(reportTimePhrase(year))}，你们一共开启了 <b>${fmt(
      totalStarts,
    )}</b> 场聊天，其中</div>
    <div class="op-punch">
      <span class="op-num">${selfPct}</span>
      <span class="op-unit">%</span>
      <span class="op-word">是你先开口</span>
    </div>
    <div class="op-mood">${escapeHtml(mood)}</div>
    <div class="op-beam">
      <span class="op-side"><span>TA 先开口 </span><b>${fmt(peerStarts)}</b></span>
      <div class="op-track">
        <span class="op-half-peer"></span>
        <span class="op-half-mine"></span>
        <span class="op-mid"></span>
        <span class="op-dot" style="left:${selfPct}%"></span>
      </div>
      <span class="op-side"><b>${fmt(selfStarts)}</b><span> 我先开口</span></span>
    </div>
    ${
      cast.length > 0
        ? `<div class="op-tales">
             <div class="op-tales-in">而这几位朋友，把「先开口」写成了不同的样子</div>
             ${cast.map((role) => `<p class="op-line">${line(role)}</p>`).join('')}
           </div>`
        : ''
    }
    ${slideFoot(`${reportPeriodLabel(year)} / OPENERS`)}`;
}

/** 作息页的导出版。动画在静态产物里没有，所以曲线直接落终态、墙面满色。 */
function rhythmSlide(data: Record<string, unknown>): string {
  const year = Number(data.year ?? 0);
  const allTime = isAllTimeYear(year);
  const sentTotal = Number(data.sentTotal ?? 0);
  const activeHours = Number(data.activeHours ?? 0);
  const peakHour = Number(data.peakHour ?? 0);
  const peakCount = Number(data.peakCount ?? 0);
  const label = (data.label ?? {}) as {
    kind?: string;
    word?: string;
    english?: string;
    span?: string;
  };
  const kind = String(label.kind ?? 'all');
  const word = String(label.word ?? '随缘上线');
  const english = String(label.english ?? 'WHENEVER');
  const span = String(label.span ?? '00:00 – 24:00');
  const hourly = (data.hourly ?? []) as number[];
  const matrix = (data.weekdayHourly ?? []) as number[][];
  const windows = (data.windows ?? []) as Array<Record<string, unknown>>;
  const main = windows.find((window) => String(window.kind) === kind) ?? null;
  const mainPct = main ? Math.round(Number(main.share ?? 0) * 100) : 0;
  const mood = exportRhythmMood({
    allTime,
    year,
    label: { kind, word, span },
    mainKind: kind,
    mainPct,
    peakHour,
    activeHours,
  });

  return `${slideOpen('24h', year)}
    <div class="rh-body ${escapeHtml(kind)}">
      <div class="rh-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 我的作息</span>
        <span class="rh-kicker-meta"><b>${fmt(sentTotal)}</b> 条发言 / 一天 <b>${activeHours}</b> 个小时在线</span>
      </div>
      <div class="rh-lede">${escapeHtml(reportNarrativeEra(year))}，你的话有它自己的时区——</div>
      <h2 class="rh-word${word.length >= 4 ? ' long' : ''}">${escapeHtml(word)}</h2>
      <div class="rh-badge">
        <span class="rh-en">${escapeHtml(english)}</span>
        <span>${escapeHtml(span)}</span>
        ${main ? `<span class="rh-share">${mainPct}%</span>` : ''}
      </div>
      <p class="rh-mood">${escapeHtml(mood)}</p>
      <div class="rh-pulse">
        <div class="rh-pulse-head">
          <span class="rh-pulse-title">一天的心率</span>
          <span class="rh-pulse-note"><b>${String(peakHour).padStart(2, '0')}:00</b>（${fmt(
            peakCount,
          )} 条）</span>
        </div>
        ${exportPulse(hourly, peakHour)}
      </div>
      <div class="rh-week">
        <span class="rh-week-title">一周 7×24</span>
        ${exportRhythmWeek(matrix, kind)}
      </div>
    </div>${slideFoot(`${reportPeriodLabel(year)} / RHYTHM`)}`;
}

/** 静态 SVG 曲线。坐标与屏幕版同一套 Catmull-Rom 平滑。 */
function exportPulse(hourly: number[], peakHour: number): string {
  const W = 800;
  const H = 220;
  const top = 14;
  const bottom = 12;
  const max = Math.max(1, ...hourly);
  const xs = (hour: number): number => ((hour + 0.5) / 24) * W;
  const ys = (count: number): number => H - bottom - (count / max) * (H - top - bottom);
  const points = hourly.map((count, hour) => [xs(hour), ys(count)] as const);
  const smooth = smoothExportPath(points);
  const line = `M ${smooth}`;
  const firstX = xs(0);
  const lastX = xs(Math.max(0, hourly.length - 1));
  const area = `M ${firstX} ${H - bottom} L ${firstX} ${ys(hourly[0] ?? 0)} ${smooth} L ${lastX} ${H - bottom} Z`;
  const peakX = xs(peakHour);
  const peakY = ys(hourly[peakHour] ?? 0);
  return `<svg class="rh-pulse-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="一天 24 小时发出的消息曲线">
      <defs>
        <linearGradient id="rh-fill" x1="0" y1="0" x2="0" y2="1">
          <stop class="rh-fill-top" offset="0%" />
          <stop class="rh-fill-bottom" offset="100%" />
        </linearGradient>
      </defs>
      <line class="rh-pulse-floor" x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}" />
      <line class="rh-pulse-peak" x1="${peakX}" y1="${top}" x2="${peakX}" y2="${H - bottom}" />
      <path class="rh-pulse-area" d="${area}" />
      <path class="rh-pulse-line" d="${line}" />
      <circle class="rh-pulse-dot" cx="${peakX}" cy="${peakY}" r="6" />
    </svg>
    <div class="rh-pulse-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>`;
}

function smoothExportPath(points: ReadonlyArray<readonly [number, number]>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `${points[0]![0]} ${points[0]![1]}`;
  let d = `${points[0]![0]} ${points[0]![1]}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[Math.min(points.length - 1, i + 2)]!;
    d += ` C ${p1[0] + (p2[0] - p0[0]) / 6} ${p1[1] + (p2[1] - p0[1]) / 6}, ${
      p2[0] - (p3[0] - p1[0]) / 6
    } ${p2[1] - (p3[1] - p1[1]) / 6}, ${p2[0]} ${p2[1]}`;
  }
  return d;
}

function exportRhythmWeek(matrix: number[][], kind: string): string {
  const max = Math.max(1, ...matrix.flat().map((count) => Number(count || 0)));
  const names: Record<number, string> = {
    0: '日',
    1: '一',
    2: '二',
    3: '三',
    4: '四',
    5: '五',
    6: '六',
  };
  const rows = [1, 2, 3, 4, 5, 6, 0];
  const rowHtml = rows
    .map(
      (dow) => `<div class="rh-week-row">
          <span class="rh-weekday">${names[dow]}</span>
          <div class="rh-cells">
            ${Array.from({ length: 24 }, (_, hour) => {
              const count = Number(matrix[dow]?.[hour] ?? 0);
              const level = count === 0 ? 0 : Math.min(4, 1 + Math.ceil((count / max) * 3));
              const rhythm = kind !== 'all' && exportInWindow(kind, hour);
              return `<i class="rh-cell is-${level}${rhythm ? ' rhythm' : ''}"></i>`;
            }).join('')}
          </div>
        </div>`,
    )
    .join('');
  return `<div class="rh-week-rows">${rowHtml}</div>`;
}

function exportInWindow(kind: string, hour: number): boolean {
  switch (kind) {
    case 'night':
      return hour >= 22 || hour < 2;
    case 'us':
      return hour >= 2 && hour < 8;
    case 'early':
      return hour >= 8 && hour < 12;
    case 'afternoon':
      return hour >= 12 && hour < 18;
    case 'dusk':
      return hour >= 18 && hour < 22;
    default:
      return false;
  }
}

/** 与屏幕版同源的煽情句。 */
function exportRhythmMood(input: {
  allTime: boolean;
  year: number;
  label: { kind: string; word: string; span: string };
  mainKind: string;
  mainPct: number;
  peakHour: number;
  activeHours: number;
}): string {
  const peak = `${String(input.peakHour).padStart(2, '0')}:00`;
  if (input.mainKind === 'night') {
    return `深夜 ${input.label.span.replace('–', '到')} 的发言占全天的 ${input.mainPct}%。别人按下晚安，你的话才刚说到一半；最醒着的那一小时，是 ${peak}。`;
  }
  if (input.mainKind === 'us') {
    return `凌晨 ${input.label.span.replace('–', '到')} 占了全天的 ${input.mainPct}%：那时你还在线，像隔着十二个小时时差，给还没睡的人留了一句言。`;
  }
  if (input.mainKind === 'early') {
    return `上午 ${input.label.span.replace('–', '到')} 就贡献了全天的 ${input.mainPct}%：天亮不久，你的消息已经把一天叫醒了，${peak} 是最忙的那一小时。`;
  }
  if (input.mainKind === 'afternoon') {
    return `午后 ${input.label.span.replace('–', '到')} 的 ${input.mainPct}% 发言是每天的续航：困意压不住话匣子，${peak} 前后的对话框最热闹。`;
  }
  if (input.mainKind === 'dusk') {
    return `黄昏 ${input.label.span.replace('–', '到')} 的发言占全天的 ${input.mainPct}%：下班、放学、吃完饭，所有人都上线了，${peak} 是这一天的社交高光。`;
  }
  return `你的一天没有固定的分时区，${input.activeHours}/24 个小时都可能说话；出现得最勤的是 ${peak}，但你的「收到」从来不挑时间。`;
}

/**
 * 我的话页的导出版。
 *
 * 屏幕版里那颗系统表情 / 自定义表情在预热后以 data URI 内联（weq-asset / weq-media
 * 经主进程读成字节），画得出来；某颗缺席时那一格退回名字与次数。词仍是主角。
 */
function voiceSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const year = Number(data.year ?? 0);
  const allTime = isAllTimeYear(year);
  const sentTotal = Number(data.sentTotal ?? 0);
  const faceTotal = Number(data.faceTotal ?? 0);
  const picTotal = Number(data.picTotal ?? 0);
  const word = (data.word ?? null) as { word?: string; count?: number } | null;
  const faces = (data.faces ?? []) as Array<{
    faceId?: number;
    name?: string;
    count?: number;
  }>;
  const pic = (data.pic ?? null) as {
    count?: number;
    sendTimeMs?: unknown;
    fileName?: unknown;
    fileToken?: unknown;
    md5?: unknown;
    originalUrl?: unknown;
    subType?: unknown;
  } | null;
  const heroWord = String(word?.word ?? '……');
  const heroCount = Number(word?.count ?? 0);
  const topFaces = faces.slice(0, 4);
  const hasFaves = topFaces.length > 0 || pic != null;
  const picImg = pic ? inlinedAsset(reportCustomPicUrl(pic)) : null;
  const faveHtml = hasFaves
    ? `<div class="vc-faves">
        <p class="vc-faves-in">而表情，是你说不出口的那部分——</p>
        <div class="vc-faves-row">
          ${
            topFaces.length > 0
              ? `<div class="vc-faceband">
                  <span class="vc-faceband-tag">系统表情</span>
                  <div class="vc-face-tiles">
                    ${topFaces
                      .map((face, rank) => {
                        const img =
                          Number(face.faceId) > 0
                            ? inlinedAsset(reportEmojiFaceUrl(Number(face.faceId)))
                            : null;
                        return `<div class="vc-fave vc-face rank-${rank}">
                            ${
                              img
                                ? `<span class="vc-face-art"><img src="${img}" alt=""></span>`
                                : ''
                            }
                            <span class="vc-fave-name">${escapeHtml(String(face.name ?? '表情'))}</span>
                            <span class="vc-fave-count"><b>${fmt(Number(face.count ?? 0))}</b> 次</span>
                          </div>`;
                      })
                      .join('')}
                  </div>
                </div>`
              : ''
          }
          ${topFaces.length > 0 && pic ? '<span class="vc-faves-sep"></span>' : ''}
          ${
            pic
              ? `<div class="vc-fave vc-pic">
                  <span class="vc-fave-label">自定义表情</span>
                  ${picImg ? `<span class="vc-pic-art"><img src="${picImg}" alt=""></span>` : ''}
                  <span class="vc-fave-name">这张图，替你说了很多次话</span>
                  <span class="vc-fave-count"><b>${fmt(Number(pic.count ?? 0))}</b> 次</span>
                </div>`
              : ''
          }
        </div>
      </div>`
    : '';

  return `${slideOpen('话', year)}
    <div class="vc">
      <div class="vc-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 我的话</span>
        <span class="vc-kicker-meta"><b>${fmt(sentTotal)}</b> 条发言 / <b>${fmt(
          faceTotal,
        )}</b> 个系统表情${picTotal > 0 ? ` / <b>${fmt(picTotal)}</b> 张自定义表情` : ''}</span>
      </div>
      <p class="vc-lede">${allTime ? '从有记录到现在' : `${year} 这一年`}，被你说得最烫的一个词是</p>
      <h2 class="vc-word${heroWord.length >= 5 ? ' long' : ''}">${escapeHtml(heroWord)}</h2>
      <p class="vc-count"><i aria-hidden></i>说了 <b>${fmt(heroCount)}</b> 次<i aria-hidden></i></p>
      ${hasFaves ? faveHtml : ''}
      <p class="vc-mood">${
        heroCount > 0
          ? `说了 ${fmt(heroCount)} 次。不是词穷——是这句话每次都刚好，接住了当时的心情。`
          : '这一页很安静。下一个被你说熟的词，还在路上。'
      }</p>
    </div>${slideFoot(`${reportPeriodLabel(year)} / VOICE`)}`;
}

/**
 * 群聊互动三页（@ 与被 @ / 戳一戳 / 复读）的导出版。
 *
 * 屏幕版三页各自那条独有的形状，在静态产物里照旧画成终态：双弧喊话线、相向点阵、
 * 层叠回声 —— 不依赖动画也认得出来。数据与屏幕版同源，不做二次统计。
 */
function interactionsEra(data: Record<string, unknown>): { year: number; era: string } {
  const year = Number(data.year ?? 0);
  return { year, era: reportNarrativeEra(year) };
}

/** 三次贝塞尔在 t 处的点 —— 弧线上的刻度点。 */
function cubicAt(
  t: number,
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
  p3: readonly [number, number],
): readonly [number, number] {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

/** 双弧喊话线的两条弧：上弧朝外（我喊出去），下弧朝内（喊我的名字）。 */
const AT_TOP: ReadonlyArray<readonly [number, number]> = [
  [80, 74],
  [360, 14],
  [760, 14],
  [1040, 74],
];
const AT_BOTTOM: ReadonlyArray<readonly [number, number]> = [
  [80, 102],
  [360, 162],
  [760, 162],
  [1040, 102],
];

/** 弧上的刻度点：每点一个人，冠军那枚更大。 */
function atArcDots(count: number, side: 'mine' | 'theirs'): string {
  const path = side === 'mine' ? AT_TOP : AT_BOTTOM;
  return Array.from({ length: count }, (_, i) => {
    const spread = count <= 1 ? 0.5 : 0.08 + (i / (count - 1)) * 0.84;
    const t = side === 'mine' ? spread : 1 - spread;
    const [cx, cy] = cubicAt(t, path[0]!, path[1]!, path[2]!, path[3]!);
    return `<circle class="at-dot ${side}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(
      1,
    )}" r="${i === 0 ? 5 : 3.2}" />`;
  }).join('');
}

/** 导出版相向点阵的一串点（点太多时收成 +N）。 */
function pokeDots(count: number): string {
  const max = 24;
  const dots = '<span class="pk-dot"></span>'.repeat(Math.min(max, count));
  const more = count > max ? `<b class="pk-dot more">+${fmt(count - max)}</b>` : '';
  return `${dots}${more}`;
}

/** 「@ 与被 @」页：超大 @ + 巨数 + 双弧喊话线。 */
function atSlide(data: Record<string, unknown>): string {
  const { year, era } = interactionsEra(data);
  const atTotal = Number(data.atTotal ?? 0);
  const atPeople = Number(data.atPeople ?? 0);
  const atMeTotal = Number(data.atMeTotal ?? 0);
  const atMePeople = Number(data.atMePeople ?? 0);
  const atTop = (data.atTop ?? null) as { name?: string; count?: number } | null;
  const atMeTop = (data.atMeTop ?? null) as { groupName?: string; count?: number } | null;

  const mineFirst = atTotal >= atMeTotal;
  const heroNum = mineFirst ? atTotal : atMeTotal;
  const heroLabel = mineFirst ? '我 @ 过别人' : '我被人点名过';
  const heroNote = mineFirst
    ? atTop
      ? `喊得最响的是 <em>${escapeHtml(String(atTop.name ?? ''))}</em>——名字被念出来，才不算淹没在人群里。`
      : '你喊得不多，但每一声都有人听见。'
    : atMeTop
      ? `最多发生在「<em>${escapeHtml(String(atMeTop.groupName ?? ''))}</em>」——被点名，是被人想起的最短路径。`
      : '名字被念起的次数不多，可每一次都有人记得你。';

  const maxDots = 30;
  const mineDots = Math.min(maxDots, atPeople);
  const theirDots = Math.min(maxDots, atMePeople);
  const mineHidden = Math.max(0, atPeople - mineDots);
  const theirHidden = Math.max(0, atMePeople - theirDots);
  const fact = (label: string, main: string, sub: string): string =>
    `<p class="at-fact"><span class="at-fact-label">${escapeHtml(label)}</span><span class="at-fact-main">${main}</span><span class="at-fact-sub">${sub}</span></p>`;

  return `${slideOpen('@', year)}
    <div class="at">
      <div class="at-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / @ 与被 @</span>
        <span class="at-kicker-meta"><b>${fmt(atPeople)}</b> 个名字喊出去<i>/</i><b>${fmt(
          atMePeople,
        )}</b> 个名字喊回来</span>
      </div>
      <p class="at-lede">${era}，你在人群里点过的名字——</p>
      <div class="at-main">
        <span class="at-glyph">@</span>
        <span class="at-divider"></span>
        <span class="at-count">
          <span class="at-countline"><span class="at-num">${fmt(
            heroNum,
          )}</span><span class="at-unit">次</span></span>
          <span class="at-count-label">${escapeHtml(heroLabel)}</span>
        </span>
      </div>
      <div class="at-arcs">
        <div class="at-arcs-head"><span class="mine">我喊出去</span><span class="theirs">喊我的名字</span></div>
        <svg class="at-arcs-svg" viewBox="0 0 1120 176" preserveAspectRatio="xMidYMid meet">
          <line class="at-arc-axis" x1="48" y1="88" x2="1072" y2="88" />
          <path class="at-arc mine" d="M ${AT_TOP[0]![0]} ${AT_TOP[0]![1]} C ${AT_TOP[1]![0]} ${
            AT_TOP[1]![1]
          }, ${AT_TOP[2]![0]} ${AT_TOP[2]![1]}, ${AT_TOP[3]![0]} ${AT_TOP[3]![1]}" />
          <path class="at-arc theirs" d="M ${AT_BOTTOM[0]![0]} ${AT_BOTTOM[0]![1]} C ${
            AT_BOTTOM[1]![0]
          } ${AT_BOTTOM[1]![1]}, ${AT_BOTTOM[2]![0]} ${AT_BOTTOM[2]![1]}, ${AT_BOTTOM[3]![0]} ${
            AT_BOTTOM[3]![1]
          }" />
          ${atArcDots(mineDots, 'mine')}
          ${atArcDots(theirDots, 'theirs')}
        </svg>
        <div class="at-arcs-foot">
          <span>每一点 = 一个名字${mineHidden > 0 ? `，另有 ${fmt(mineHidden)} 个` : ''}${
            atTop ? `，最常喊 <em>${escapeHtml(String(atTop.name ?? ''))}</em>` : ''
          }</span>
          <span>每一点 = 一个喊过你的人${theirHidden > 0 ? `，另有 ${fmt(theirHidden)} 个` : ''}</span>
        </div>
      </div>
      <div class="at-facts">
        ${fact(
          '喊出去',
          `<b>${fmt(atTotal)}</b> 次，落在 <em>${fmt(atPeople)}</em> 个名字上`,
          atTop
            ? `最常被点到：<em>${escapeHtml(String(atTop.name ?? ''))}</em>（<b>${fmt(
                Number(atTop.count ?? 0),
              )}</b> 次）`
            : `${escapeHtml(reportTimePhrase(year))}，你还没把谁的名字单独拎出来过。`,
        )}
        ${fact(
          '喊回来',
          `<b>${fmt(atMeTotal)}</b> 次，来自 <em>${fmt(atMePeople)}</em> 个人`,
          atMeTop
            ? `最多的一声在 <em>${escapeHtml(String(atMeTop.groupName ?? ''))}</em>（<b>${fmt(
                Number(atMeTop.count ?? 0),
              )}</b> 次）`
            : '还没有哪个群反复喊你的名字。',
        )}
      </div>
      <p class="at-mood">${heroNote}</p>
    </div>${slideFoot(`${reportPeriodLabel(year)} / MENTIONS`)}`;
}

/**
 * 版心那枚「戳」：预热到 `resources/pokeemoji` 的贴图就画贴图（APNG，浏览器里会
 * 动），没预热到（导出没带 assets / 读盘失败）就退回「戳」字排印版。
 */
function pokeFigureHtml(inlinedAsset: AssetLookup): string {
  const uri = inlinedAsset(reportPokeFigureUrl(REPORT_POKE_FIGURE_ID));
  if (!uri) return '<span class="pk-glyph">戳</span>';
  return `<img class="pk-figure" src="${uri}" alt="">`;
}

/** 「戳一戳」页：左右两个数字夹着一枚超大的「戳」，下面是相向点阵。 */
function pokeSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const { year, era } = interactionsEra(data);
  const pokeTotal = Number(data.pokeTotal ?? 0);
  const pokeMeTotal = Number(data.pokeMeTotal ?? 0);
  const pokeTop = (data.pokeTop ?? null) as { name?: string; count?: number } | null;
  const pokeMeTop = (data.pokeMeTop ?? null) as { name?: string; count?: number } | null;
  const hero = pokeTotal >= pokeMeTotal ? 'out' : 'in';

  const side = (
    which: 'out' | 'in',
    num: number,
    label: string,
    top: { name?: string; count?: number } | null,
    verb: string,
  ): string => `
        <div class="pk-side${hero === which ? ' hero' : ''}">
          <span class="pk-num">${fmt(num)}</span>
          <span class="pk-side-label">${escapeHtml(label)}</span>
          <span class="pk-side-sub">${
            top
              ? `${verb} <em>${escapeHtml(String(top.name ?? ''))}</em><br><b>${fmt(
                  Number(top.count ?? 0),
                )}</b> 次`
              : '还没留下可统计的名字'
          }</span>
        </div>`;

  const lane = (which: 'out' | 'in', num: number, label: string): string =>
    which === 'out'
      ? `<div class="pk-lane out"><span class="pk-lane-label">${label}</span><span class="pk-lane-dots">${pokeDots(
          num,
        )}</span></div>`
      : `<div class="pk-lane in"><span class="pk-lane-dots">${pokeDots(
          num,
        )}</span><span class="pk-lane-label">${label}</span></div>`;

  const mood =
    hero === 'out'
      ? pokeTop
        ? `最常被你戳到的是 ${escapeHtml(String(pokeTop.name ?? ''))}——戳一戳什么都不用说，只是告诉对方「我在」。`
        : '你伸出去的手不多，但每一下都先越过了屏幕。'
      : pokeMeTop
        ? `最常戳你的是 ${escapeHtml(String(pokeMeTop.name ?? ''))}——有人想你了，就先轻轻碰你一下。`
        : '被戳的次数不多，可每一次都是有人先想起你。';

  return `${slideOpen('戳', year)}
    <div class="pk">
      <div class="pk-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 戳一戳</span>
        <span class="pk-kicker-meta">我戳出去 <b>${fmt(pokeTotal)}</b> 次<i>/</i>被戳 <b>${fmt(
          pokeMeTotal,
        )}</b> 次</span>
      </div>
      <p class="pk-lede">${era}，隔着屏幕的那一下——</p>
      <div class="pk-main">
        ${side('out', pokeTotal, '我戳出去', pokeTop, '最常戳')}
        ${pokeFigureHtml(inlinedAsset)}
        ${side('in', pokeMeTotal, '别人戳我', pokeMeTop, '最常戳我')}
      </div>
      <div class="pk-lanes">
        ${lane('out', pokeTotal, `我伸出去的手 <b>${fmt(pokeTotal)}</b>`)}
        <span class="pk-spark"></span>
        ${lane('in', pokeMeTotal, `<b>${fmt(pokeMeTotal)}</b> 伸向我的手`)}
      </div>
      <p class="pk-lanes-note">每一点 = 一次戳一戳</p>
      <p class="pk-mood">${mood}</p>
    </div>${slideFoot(`${reportPeriodLabel(year)} / POKES`)}`;
}

/** 「复读」页：同一句话一行行变小变淡 —— 层叠回声。 */
function echoSlide(data: Record<string, unknown>): string {
  const { year, era } = interactionsEra(data);
  const runs = Number(data.runs ?? 0);
  const messages = Number(data.messages ?? 0);
  const participated = Number(data.participated ?? 0);
  type EchoRun = { groupName?: string; count?: number; text?: string } | null;
  const mineLongest = (data.mineLongest ?? null) as EchoRun;
  const longest = (data.longest ?? null) as EchoRun;
  const featured = mineLongest ?? longest;
  const mineFeatured = mineLongest != null;

  const clipped = (() => {
    const text = String(featured?.text ?? '');
    return text.length > 18 ? `${text.slice(0, 18)}…` : text;
  })();
  const lines = Math.max(2, Math.min(6, Number(featured?.count ?? 0)));

  const mood = mineFeatured
    ? '一句话被那么多人接住，就不再只是一个人的了——那一次的齐声里，有你。'
    : featured
      ? '你没有跟上那一次，但群里那么多人在同一秒说了同一句话——热闹是会传染的。'
      : `${escapeHtml(reportTimePhrase(year))}没有足够长的齐声——下一条被大家跟上的话，可能就由你开头。`;

  const body = featured
    ? `<p class="ec-where">在「<em>${escapeHtml(
        String(featured.groupName ?? ''),
      )}</em>」里${mineFeatured ? '，你在的那一轮，' : '，'}</p>
      <div class="ec-lines">${Array.from(
        { length: lines },
        () => `<p class="ec-line">「${escapeHtml(clipped)}」</p>`,
      ).join('')}</div>
      ${Number(featured.count ?? 0) > lines ? '<p class="ec-stack-more">… 后面的还没停，同一条声音继续往下接</p>' : ''}
      <p class="ec-count"><span>这句话连着响了</span><b>${fmt(
        Number(featured.count ?? 0),
      )}</b><span>次</span></p>`
    : `<p class="ec-where">${escapeHtml(reportTimePhrase(year))}，群里还没唱到同一句。</p>`;

  const band = (label: string, value: number, unit: string, note: string): string =>
    `<div class="ec-band-cell"><dt>${escapeHtml(label)}</dt><dd><b>${fmt(
      value,
    )}</b><i>${unit}</i></dd><p class="ec-band-note">${note}</p></div>`;

  return `${slideOpen('齐', year)}
    <div class="ec">
      <div class="ec-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 复读</span>
        <span class="ec-kicker-meta"><b>${fmt(runs)}</b> 场齐声<i>/</i><b>${fmt(
          messages,
        )}</b> 条重复</span>
      </div>
      <p class="ec-lede">${era}，${
        !featured
          ? '你们还没有聊到齐声。'
          : mineFeatured
            ? `有一轮齐声连着响了 ${fmt(Number(featured.count ?? 0))} 次，你也跟着接了一句——`
            : `群里有一句话被大家连着接了 ${fmt(Number(featured.count ?? 0))} 次——`
      }</p>
      ${body}
      <div class="ec-band">
        ${band('我跟上过', participated, '场', participated > 0 ? '至少一次，我在人群里' : `${escapeHtml(reportTimePhrase(year))}你没接上去`)}
        ${band('全群齐声', runs, '场', `被重复的消息共 ${fmt(messages)} 条`)}
        ${band('我参与的最长一轮', Number(mineLongest?.count ?? 0), '条', escapeHtml(String(mineLongest?.groupName ?? '还没有那一轮')))}
        ${band('全群最长一轮', Number(longest?.count ?? 0), '条', escapeHtml(String(longest?.groupName ?? '还没有那一轮')))}
      </div>
      <p class="ec-mood">${mood}</p>
    </div>${slideFoot(`${reportPeriodLabel(year)} / ECHO`)}`;
}

/** 群头像（静态产物内联版）：有图画群头像，否则首字圆牌。 */
function groupAvatarImg(
  inlinedAsset: AssetLookup,
  groupCode: unknown,
  groupName: string,
  cls: string,
): string {
  const initial = Array.from(groupName)[0] ?? '群';
  const url = reportGroupAvatarUrl(groupCode);
  const src = url ? inlinedAsset(url) : null;
  if (!src) return `<span class="avatar ${cls}">${escapeHtml(initial)}</span>`;
  return `<img class="avatar ${cls}" src="${src}" alt="">`;
}

/** 紧凑周曲线柱阵（最多 26/53 柱，用于我的主场卡片）。 */
function homeSparkHtml(weekly: number[], maxBars: number): string {
  if (!Array.isArray(weekly) || weekly.length === 0) return '';
  let series = weekly.map((n) => Math.max(0, Number(n) || 0));
  if (series.length > maxBars) {
    const step = series.length / maxBars;
    series = Array.from({ length: maxBars }, (_, i) => {
      const start = Math.floor(i * step);
      const end = Math.max(start + 1, Math.floor((i + 1) * step));
      let sum = 0;
      for (let j = start; j < end; j++) sum += series[j] ?? 0;
      return sum;
    });
  }
  const peak = Math.max(1, ...series);
  return series
    .map((count) => {
      const pct = count === 0 ? 8 : Math.round(16 + (count / peak) * 84);
      return `<span class="hm-spark-bar${count === 0 ? ' is-empty' : ''}" style="height:${pct}%"></span>`;
    })
    .join('');
}

/**
 * 我的主场页的导出版 —— 与屏幕版 8 群轮盘同步，消费 `data.groups`（最多 8 群），
 * 淘汰废弃的「单冠军群 + top.topics」旧模板。冠军群居首展开，其余 2–8 名排成紧凑榜单。
 */
function homeSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const year = Number(data.year ?? 0);
  const activeGroupCount = Number(data.activeGroupCount ?? 0);
  const groupSentTotal = Number(data.groupSentTotal ?? 0);
  const top = (data.top ?? null) as {
    groupCode?: string;
    groupName?: string;
    sentCount?: number;
    groupTotal?: number;
    memberCount?: number;
    memberLevel?: number;
    levelName?: string;
    customTitle?: string;
    role?: string;
  } | null;
  type GroupCard = {
    groupCode?: string;
    groupName?: string;
    sentCount?: number;
    totalCount?: number;
    memberCount?: number;
    weekly?: number[];
  };
  const rawGroups =
    Array.isArray(data.groups) && data.groups.length > 0
      ? (data.groups as GroupCard[])
      : top
        ? [
            {
              groupCode: top.groupCode ?? '',
              groupName: top.groupName,
              sentCount: top.sentCount ?? 0,
              totalCount: top.groupTotal ?? 0,
              memberCount: top.memberCount ?? 0,
              weekly: [],
            },
          ]
        : [];
  const cards = rawGroups.slice(0, 8).map((card) => ({
    groupCode: String(card.groupCode ?? ''),
    groupName: String(card.groupName || card.groupCode || '未命名群聊'),
    sentCount: Number(card.sentCount ?? 0),
    totalCount: Number(card.totalCount ?? 0),
    memberCount: Number(card.memberCount ?? 0),
    weekly: Array.isArray(card.weekly) ? card.weekly.map((n) => Number(n) || 0) : [],
  }));

  if (cards.length === 0) {
    return `${slideOpen('群', year)}
      <div class="hm">
        <div class="hm-kicker"><span>${escapeHtml(reportEraLabel(year))} / 我的主场</span></div>
        <p class="hm-mood">群聊记录还在，但本地没有足够的群资料，讲不出这座主场。</p>
      </div>${slideFoot(`${reportPeriodLabel(year)} / HOME`)}`;
  }

  const champ = cards[0]!;
  const champShare = groupSentTotal > 0 ? Math.round((champ.sentCount / groupSentTotal) * 100) : 0;
  const badges: string[] = [];
  if (top && (!champ.groupCode || top.groupCode === champ.groupCode)) {
    if (Number(top.memberLevel ?? 0) > 0) {
      badges.push(`LV.${Number(top.memberLevel)}${top.levelName ? ` · ${top.levelName}` : ''}`);
    }
    if (top.customTitle) badges.push(top.customTitle);
    else if (top.role === 'owner') badges.push('群主');
    else if (top.role === 'admin') badges.push('管理员');
  }
  const champSpark = homeSparkHtml(champ.weekly, 52);
  const restCards = cards.slice(1);
  const restHtml =
    restCards.length > 0
      ? `<ol class="hm-list">${restCards
          .map((card, index) => {
            const share =
              groupSentTotal > 0 ? Math.round((card.sentCount / groupSentTotal) * 100) : 0;
            const spark = homeSparkHtml(card.weekly, 24);
            return `<li class="hm-row">
              <span class="hm-row-rank">${String(index + 2).padStart(2, '0')}</span>
              ${groupAvatarImg(inlinedAsset, card.groupCode, card.groupName, 'hm-row-face')}
              <span class="hm-row-info">
                <span class="hm-row-name">${escapeHtml(card.groupName)}</span>
                <span class="hm-row-sub">${
                  card.memberCount > 0 ? `${fmt(card.memberCount)} 位成员` : '群聊主场'
                }</span>
              </span>
              <span class="hm-row-spark">${spark}</span>
              <span class="hm-row-stat"><b>${fmt(card.sentCount)} 条</b><i>占群聊 ${share}%</i></span>
            </li>`;
          })
          .join('')}</ol>`
      : '';

  return `${slideOpen('群', year)}
    <div class="hm">
      <div class="hm-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 我的主场</span>
        <span class="hm-kicker-meta"><b>${fmt(activeGroupCount)}</b> 个群说过话 / <b>${fmt(
          groupSentTotal,
        )}</b> 条群消息</span>
      </div>
      <p class="hm-lede">${escapeHtml(reportNarrativeEra(year))}，你把最多的话，留给了这些地方——</p>
      <div class="hm-champ">
        <div class="hm-champ-top">
          ${groupAvatarImg(inlinedAsset, champ.groupCode, champ.groupName, 'hm-champ-face')}
          <div class="hm-champ-title">
            <div class="hm-champ-rank">NO.01 主场群</div>
            <h2 class="hm-champ-name">${escapeHtml(champ.groupName)}</h2>
          </div>
          <div class="hm-champ-numbox">
            <span class="hm-champ-num">${fmt(champ.sentCount)}</span>
            <span class="hm-champ-unit">条发言</span>
          </div>
        </div>
        ${champSpark ? `<div class="hm-champ-spark">${champSpark}</div>` : ''}
        <div class="hm-champ-meta">
          <span>${
            champShare >= 95 ? '你的群消息，几乎都落在这里' : `占全部群发言的 ${champShare}%`
          }${champ.memberCount > 0 ? ` · ${fmt(champ.memberCount)} 位成员` : ''}</span>
          ${
            badges.length > 0
              ? `<span class="hm-champ-badges">${badges
                  .map((b) => `<span class="hm-badge">${escapeHtml(b)}</span>`)
                  .join('')}</span>`
              : ''
          }
        </div>
      </div>
      ${restHtml}
      <p class="hm-mood">热闹从来不是噪音——总有几个地方，把你的每一句开口稳稳接住。</p>
    </div>${slideFoot(`${reportPeriodLabel(year)} / HOME`)}`;
}

/**
 * 陪你走过 12 个月页的导出版。
 *
 * 与屏幕版同一主体结构：年度聊伴的名字与「N 个月」巨数占住版心，十二格月历
 * 收在页底。静态产物画不了头像，所以主角退回一枚衬线首字 + 描边圆；属于聊伴
 * 的月份在月历里染成胭脂色，一眼就能看出谁「一路都在」。
 */
function monthsSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const year = Number(data.year ?? 0);
  const champion = (data.champion ?? null) as {
    peerUid?: string;
    peerUin?: string;
    peerName?: string;
    messages?: number;
  } | null;
  const championCells = Number(data.championMonths ?? 0);
  const monthCount = Number(data.monthCount ?? 0);
  const months = (data.months ?? []) as Array<{
    month?: number;
    monthMessages?: number;
    top?: { peerUid?: string; peerUin?: string; peerName?: string; messages?: number } | null;
  }>;
  const carryover = (data.carryoverMonths ?? []) as Array<{
    month?: number;
    top?: { peerUid?: string; peerUin?: string; peerName?: string; messages?: number } | null;
  }>;
  const nearTwelve = carryover.length > 0;
  /** 去年尾部月份排在今年前面：9 月报告 = 去年 10/11/12 + 今年 1..9。 */
  const cells = [...carryover.map((cell) => ({ ...cell, carried: true as const })), ...months];
  const monthLabels = [
    '一月',
    '二月',
    '三月',
    '四月',
    '五月',
    '六月',
    '七月',
    '八月',
    '九月',
    '十月',
    '十一月',
    '十二月',
  ];
  const nameClass = (name: string): string => {
    const width = [...name].reduce(
      (sum, char) => sum + (/\p{Script=Han}/u.test(char) ? 1 : 0.6),
      0,
    );
    return width > 9 ? ' xl' : width > 6 ? ' long' : '';
  };

  const calendar = cells
    .map((cell) => {
      const top = cell.top ?? null;
      const label = monthLabels[Number(cell.month ?? 0) - 1] ?? `${cell.month} 月`;
      const ours = champion && top && top.peerUid === champion.peerUid ? ' ours' : '';
      const quiet = top ? '' : ' quiet';
      const carried = 'carried' in cell && cell.carried;
      const face = top
        ? avatarImg(inlinedAsset, top.peerUin, String(top.peerName ?? ''), 'mo-mini-face')
        : '<span class="mo-mini is-empty">—</span>';
      return `<li class="mo-month${ours}${quiet}${carried ? ' carried' : ''}">
        <span class="mo-month-label">${carried ? '<em class="mo-year-tag">去年</em>' : ''}${escapeHtml(label)}</span>
        <span class="mo-mini">${face}</span>
        ${top ? `<span class="mo-month-name">${escapeHtml(String(top.peerName ?? ''))}</span>` : ''}
        ${top ? `<span class="mo-month-count">${fmt(Number(top.messages ?? 0))}</span>` : ''}
      </li>`;
    })
    .join('');

  return `${slideOpen(isAllTimeYear(year) ? 'ALL' : String(year), year)}
    <div class="mo">
      <div class="mo-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 陪你走过 12 个月</span>
        <span class="mo-kicker-meta"><b>${fmt(Number(data.friendCount ?? 0))}</b> 位好友 / <b>${fmt(
          Number(data.totalMessages ?? 0),
        )}</b> 条私聊</span>
      </div>
      ${
        champion
          ? `<div class="mo-lede">${escapeHtml(reportEraLabel(year))}${
              carryover.length > 0 ? '（近 12 个月）' : ''
            }，每个月坐上聊天榜首的人一直在换，
            可回头一看，始终在的是——</div>
            <div class="mo-avatar">${avatarImg(
              inlinedAsset,
              champion.peerUin,
              String(champion.peerName ?? ''),
              'mo-avatar-face',
            )}</div>
            <h2 class="mo-name${nameClass(String(champion.peerName ?? ''))}">${escapeHtml(
              String(champion.peerName ?? ''),
            )}</h2>
            <div class="mo-countline">
              <span class="mo-count">${fmt(championCells)}</span>
              <span class="mo-unit"><b>个月</b><i>的聊天第一名</i></span>
            </div>
            <p class="mo-note">${
              championCells >= monthCount && !nearTwelve
                ? '一整年，十二个月，TA 从没把第一让给过任何人。'
                : `TA 拿下了 ${fmt(championCells)} 个月的榜首，${
                    nearTwelve ? '近 12 个月' : monthCount < 12 ? '今年' : '全年'
                  }和你聊了 ${fmt(Number(champion.messages ?? 0))} 句。`
            }</p>
            <div class="mo-calendar">
              <p class="mo-calendar-head">十二个月里的榜首</p>
              <ol class="mo-months">${calendar}</ol>
            </div>
            <p class="mo-mood">时间会替你筛人——留下来的，是那个总在对话框另一头、从未缺席的人。</p>`
          : `<div class="mo-lede">${escapeHtml(reportEraLabel(year))}还没有足够多的双向私聊，
              讲不出「谁陪你走过」的故事。</div>`
      }
    </div>${slideFoot(`${reportPeriodLabel(year)} / MONTHS`)}`;
}

/**
 * 还没加好友的同路人页的导出版。
 *
 * 静态产物同样把冠军顶成主体：衬线首字圆 + 大名字 + 「N 个群」巨数；共同群
 * 排成页底一排群头像徽记（与屏幕版同一种表达 —— 群名太长，不上画面），冠军
 * 之外的推荐收进发丝线以上的小卡。数据与屏幕版同源，不做二次统计。
 */
function mateSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const year = Number(data.year ?? 0);
  const top = (data.top ?? null) as {
    uid?: string;
    uin?: string;
    peerUin?: string;
    name?: string;
    sharedCount?: number;
    score?: number;
    groups?: Array<{ groupCode?: string; groupName?: string }>;
  } | null;
  const more = (data.more ?? []) as Array<{
    uid?: string;
    uin?: string;
    peerUin?: string;
    name?: string;
    sharedCount?: number;
    score?: number;
    groups?: Array<{ groupCode?: string; groupName?: string }>;
  }>;
  const fmtScore = (value: number): string =>
    value >= 100 ? fmt(Math.round(value)) : value.toFixed(value >= 10 ? 1 : 2);
  const nameClass = (name: string): string => {
    const width = [...name].reduce(
      (sum, char) => sum + (/\p{Script=Han}/u.test(char) ? 1 : 0.6),
      0,
    );
    return width > 9 ? ' xl' : width > 6 ? ' long' : '';
  };

  const dots = Array.from({ length: 8 }, (_, index) => {
    const angle = index * 45;
    return `<i class="mt-dot" style="transform: rotate(${angle}deg) translateY(-79mm) rotate(${-angle}deg)"></i>`;
  }).join('');
  const shownGroups = (top?.groups ?? []).slice(0, 5);
  const crests = shownGroups
    .map((group, index) =>
      groupCrestImg(inlinedAsset, group.groupCode, String(group.groupName ?? ''), index),
    )
    .join('');
  const extraGroups = Math.max(0, Number(top?.sharedCount ?? 0) - shownGroups.length);
  const crestsPlus =
    extraGroups > 0 ? `<span class="mt-crest-plus">+${fmt(extraGroups)}</span>` : '';
  const moreHtml = more
    .map(
      (candidate, index) => `<li class="mt-other">
        <span class="mt-other-rank">${String(index + 2).padStart(2, '0')}</span>
        ${avatarImg(inlinedAsset, candidate.uin ?? candidate.peerUin, String(candidate.name ?? ''), 'mt-mini')}
        <span class="mt-other-name">${escapeHtml(String(candidate.name ?? ''))}</span>
        <b class="mt-other-val">${fmt(Number(candidate.sharedCount ?? 0))}</b>
        <i class="mt-other-unit">个群</i>
      </li>`,
    )
    .join('');

  const allCopy: MateCopyCandidate[] = top
    ? [
        {
          name: String(top.name ?? ''),
          sharedCount: Number(top.sharedCount ?? 0),
          score: Number(top.score ?? 0),
        },
        ...more.map((item) => ({
          name: String(item.name ?? ''),
          sharedCount: Number(item.sharedCount ?? 0),
          score: Number(item.score ?? 0),
        })),
      ]
    : [];
  const topCopy: MateCopyCandidate | null = top
    ? {
        name: String(top.name ?? ''),
        sharedCount: Number(top.sharedCount ?? 0),
        score: Number(top.score ?? 0),
      }
    : null;

  return `${slideOpen('缘', year)}
    <div class="mt">
      <div class="mt-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 还没加好友的同路人</span>
        <span class="mt-kicker-meta"><b>${fmt(Number(data.groupCount ?? 0))}</b> 个群 / <b>${fmt(
          Number(data.personCount ?? 0),
        )}</b> 位未加好友的群友</span>
      </div>
      ${
        top
          ? `<div class="mt-orbit">
              <i class="mt-ring"></i>
              <i class="mt-ring b"></i>
              ${dots}
            </div>
            <div class="mt-hero">
              <p class="mt-lede">你们还不是好友，却总在同一个圈子里碰面。</p>
              <div class="mt-avatar">${avatarImg(
                inlinedAsset,
                top.uin ?? top.peerUin,
                String(top.name ?? ''),
                'mt-avatar-face',
              )}</div>
              <h2 class="mt-name${nameClass(String(top.name ?? ''))}">${escapeHtml(
                String(top.name ?? ''),
              )}</h2>
              <div class="mt-countline">
                <span class="mt-count">${fmt(Number(top.sharedCount ?? 0))}</span>
                <span class="mt-unit"><b>个群</b><i>里有 TA</i></span>
              </div>
              <p class="mt-rankline">
                <span>${escapeHtml(mateRankLabel(0))}</span><i>/</i>
                <span>同频指数 <b>${fmtScore(Number(top.score ?? 0))}</b></span>
              </p>
            </div>
            ${
              topCopy
                ? `<div class="mt-why">
                    <p class="mt-why-title">${escapeHtml(mateHeadline(topCopy, 0))}</p>
                    <p class="mt-why-copy">${escapeHtml(mateAnalysisText(topCopy, 0, allCopy))}</p>
                  </div>`
                : ''
            }
            <div class="mt-cluster">
              <p class="mt-cluster-in">你们这些共同出没的地方</p>
              <div class="mt-crest">${crests}${crestsPlus}</div>
            </div>
            ${
              more.length > 0
                ? `<div class="mt-roster">
                    <p class="mt-roster-in">前五里的其他同路人</p>
                    <ol class="mt-others">${moreHtml}</ol>
                  </div>`
                : ''
            }
            <p class="mt-mood">${escapeHtml(MATE_MOOD)}</p>`
          : `<p class="mt-lede">在这些群里，还没有一个值得专门加好友的「重逢」。</p>`
      }
    </div>${slideFoot(`${reportPeriodLabel(year)} / MATE`)}`;
}

function endSlide(data: Record<string, unknown>): string {
  const year = Number(data.year ?? 0);
  const allTime = isAllTimeYear(year);
  return `${slideOpen('FIN', year, true)}
    <div class="end">
      <div class="end-line">${allTime ? '你说过的话，全都替你收好了。' : '这一年的话，都说到这里了。'}</div>
      <div class="end-title">The End</div>
      <div class="end-sub">聊天记录只留在这台电脑上，哪儿也不去。<br>${
        allTime ? '往后的日子，我们继续写。' : '明年今天，愿你带着更好的故事再来。'
      }</div>
    </div>${slideFoot(`${reportPeriodLabel(year)} / FIN`)}`;
}

/** QQ 空间说说正文 → 一行可读的安全摘录（提及 / 表情 token 只做文本兜底）。 */
function qzoneQuote(value: unknown): string {
  const clean = String(value ?? '')
    .replace(/@\{uin:[^,]+,[^}]+\}/g, '@朋友')
    .replace(/\[em\]e\d+\[\/em\]/g, '[表情]')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean) return clean.length > 58 ? `${clean.slice(0, 58)}…` : clean;
  return '这条说说没有留下文字——那年那天的光，都藏在配图里。';
}

/** `N月M日` / `YYYY年N月M日` —— 与屏幕版时光胶片同一份时间语言。 */
function qzoneDay(sec: number, withYear: boolean): string {
  return sec ? timeFormat.formatChineseDate(timeFormat.unixDate(sec), withYear) : '';
}

/** QQ 空间回忆页的导出版。 */
function qzoneSlide(data: Record<string, unknown>, inlinedAsset: AssetLookup): string {
  const year = Number(data.year ?? 0);
  const allTime = isAllTimeYear(year);
  const gallery = (data.gallery ?? []) as Array<{
    tid?: string;
    time?: number;
    content?: string;
    images?: string[];
    videoCover?: string;
    hasVideo?: boolean;
    likeCount?: number | null;
    commentCount?: number;
    isPrivate?: boolean;
  }>;
  const highlight = (data.highlight ?? null) as {
    post?: (typeof gallery)[number];
    metric?: 'like' | 'comment';
    count?: number;
  } | null;
  const firstYear = Number(data.firstPostTime ?? 0)
    ? `${reportCalendarParts(new Date(Number(data.firstPostTime) * 1000)).year} 年`
    : '';
  const coverOf = (post: (typeof gallery)[number] | undefined): string =>
    post?.images?.[0] || post?.videoCover || '';
  const frames = gallery
    .slice(0, 8)
    .map((post) => {
      const cover = coverOf(post);
      const thumb = cover ? inlinedAsset(reportAlbumMediaUrl(cover)) : null;
      const tags: string[] = [];
      if (!thumb && (post.images?.length ?? 0) > 0) tags.push('图');
      if (post.hasVideo) tags.push('影');
      if (post.likeCount) tags.push(`♥${fmt(post.likeCount)}`);
      const date = qzoneDay(Number(post.time ?? 0), allTime);
      return `<div class="qz-frame${thumb ? '' : ' is-text-only'}">${
        thumb ? `<img class="qz-frame-thumb" src="${thumb}" alt="">` : ''
      }<div class="qz-frame-body"><span class="qz-frame-date">${escapeHtml(
        date,
      )}</span>${tags.length > 0 ? `<span class="qz-frame-tag">${tags.join(' ')}</span>` : ''}<p class="qz-frame-text">${escapeHtml(
        qzoneQuote(post.content),
      )}</p></div></div>`;
    })
    .join('');

  const gemCover = highlight?.post ? coverOf(highlight.post) : '';
  const gemThumb = gemCover ? inlinedAsset(reportAlbumMediaUrl(gemCover)) : null;
  const gem = highlight?.post
    ? `<div class="qz-gem">
        <div class="qz-gem-copy">
          <p class="qz-gem-eyebrow">${highlight.metric === 'like' ? '被赞得最多的一条' : '被评论最多的一条'}</p>
          <p class="qz-gem-quote">“${escapeHtml(qzoneQuote(highlight.post.content))}”</p>
          <p class="qz-gem-meta">${escapeHtml(
            qzoneDay(Number(highlight.post.time ?? 0), allTime),
          )}，<b>${fmt(Number(highlight.count ?? 0))}</b> ${highlight.metric === 'like' ? '次赞' : '条评论'}</p>
        </div>
        ${
          gemThumb
            ? `<div class="qz-gem-cover"><img src="${gemThumb}" alt=""></div>`
            : '<div class="qz-gem-mark" aria-hidden>”</div>'
        }
      </div>`
    : '';

  const moodText =
    highlight && Number(highlight.count ?? 0) > 0
      ? '每一条写下的瞬间，都替你收着那年那天的光景与回响。'
      : '无论热闹还是安静，它们都一直替你收着——那年那天的你。';

  return `${slideOpen('忆', year)}
    <div class="qz">
      <div class="qz-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / QQ 空间回忆</span>
        <span class="qz-kicker-meta">${allTime && firstYear ? `<b>${escapeHtml(firstYear.trim())}</b> 起 / ` : ''}<b>${fmt(
          Number(data.total ?? 0),
        )}</b> 条说说</span>
      </div>
      <p class="qz-lede">${allTime ? '这一路，你把生活一幕一幕寄存在空间里' : `${year} 这一年，你把生活的一部分，寄存在了空间里`}</p>
      <div class="qz-countline">
        <span class="qz-count">${fmt(Number(data.total ?? 0))}</span>
        <span class="qz-unit"><b>条</b><i>写下的说说</i></span>
      </div>
      <p class="qz-mood">${escapeHtml(moodText)}</p>
      ${gem}
      ${
        frames
          ? `<div class="qz-reel">
              <p class="qz-reel-in">时光胶片：${allTime ? '往回翻，每一帧都是你' : `这一年，你留在空间里的画面`}</p>
              <div class="qz-frames">${frames}</div>
            </div>`
          : ''
      }
    </div>${slideFoot(`${reportPeriodLabel(year)} / QZONE`)}`;
}

function devicesSlide(data: Record<string, unknown>): string {
  const year = Number(data.year ?? 0);
  const clusterTotal = Number(data.clusterTotal ?? 0);
  const c2cTotal = Number(data.c2cTotal ?? 0);
  const groupTotal = Number(data.groupTotal ?? 0);
  const botTotal = Number(data.botTotal ?? 0);
  const botBySource = (data.botBySource ?? null) as Record<string, unknown> | null;
  const botSourceSummary = botBySource
    ? [
        Number(botBySource['third-party'] ?? 0) > 0
          ? `第三方 ${fmt(Number(botBySource['third-party']))}`
          : '',
        Number(botBySource.xiaoq ?? 0) > 0 ? `小Q ${fmt(Number(botBySource.xiaoq))}` : '',
        Number(botBySource['ai-agent'] ?? 0) > 0
          ? `AI 智能体 ${fmt(Number(botBySource['ai-agent']))}`
          : '',
        Number(botBySource['official-other'] ?? 0) > 0
          ? `其他官方 ${fmt(Number(botBySource['official-other']))}`
          : '',
        Number(botBySource['unknown-bot'] ?? 0) > 0
          ? `未知来源 ${fmt(Number(botBySource['unknown-bot']))}`
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const friendTotal = Number(data.friendTotal ?? 0);
  const multiDeviceFriendCount = Number(data.multiDeviceFriendCount ?? 0);
  const clusters = Array.isArray(data.clusters)
    ? (data.clusters as Array<Record<string, unknown>>).filter(
        (item) => Number(item.count ?? 0) > 0,
      )
    : [];
  const live = (data.live ?? null) as Record<string, unknown> | null;
  const liveTotal = Number(live?.total ?? 0);
  const hasLiveRows =
    liveTotal > 0 || Number(live?.botCount ?? 0) > 0 || Number(live?.officialCount ?? 0) > 0;
  const livePlatforms = Array.isArray(live?.platforms)
    ? (live.platforms as Array<Record<string, unknown>>).slice(0, 6)
    : [];
  const liveBuilds = Array.isArray(live?.topBuilds)
    ? (live.topBuilds as Array<Record<string, unknown>>).slice(0, 6)
    : [];
  const topLive = livePlatforms[0];
  const topCluster = clusters[0];
  const heroLabel = String(topLive?.label ?? topCluster?.label ?? '暂无记录');
  const heroShareRaw = Number(topLive?.share ?? topCluster?.share ?? 0);
  const pct = (share: number) =>
    share <= 0 ? '0%' : Math.round(share * 100) > 0 ? `${Math.round(share * 100)}%` : '&lt;1%';
  const originText = (origin: string) =>
    origin === 'override'
      ? '手动标注'
      : origin === 'verified'
        ? '已核验'
        : origin === 'inferred'
          ? '按构建号推断'
          : '未收录';
  const liveSection = hasLiveRows
    ? `<div class="dv-group">
          <div class="dv-group-head">
            <b>实时记录的发送端</b>
            <span>${fmt(liveTotal)} 条${(() => {
              const extra = [
                Number(live?.botCount ?? 0) > 0
                  ? `${fmt(Number(live?.botCount ?? 0))} 条机器人候选（来源 3091）`
                  : '',
                Number(live?.officialCount ?? 0) > 0
                  ? `${fmt(Number(live?.officialCount ?? 0))} 条公众号`
                  : '',
              ].filter(Boolean);
              return extra.length > 0 ? `，另含 ${extra.join('、')}` : '';
            })()}</span>
          </div>
          ${livePlatforms
            .map((item) => {
              const share = Number(item.share ?? 0);
              return `<div class="dv-row">
                <span class="dv-name">${escapeHtml(item.label)}</span>
                <span class="dv-track"><i class="dv-fill" style="width:${Math.max(2, Math.round(share * 100))}%"></i></span>
                <span class="dv-pct">${pct(share)}</span>
                <span class="dv-cnt">${fmt(Number(item.count ?? 0))}</span>
              </div>`;
            })
            .join('')}
          ${
            liveBuilds.length > 0
              ? `<p class="dv-builds"><span>高频版本：</span>${liveBuilds
                  .map(
                    (b) =>
                      `<span class="dv-build-item">${escapeHtml(b.label)}（${fmt(Number(b.count ?? 0))}，${originText(String(b.origin ?? 'unknown'))}）</span>`,
                  )
                  .join('')}</p>`
              : ''
          }
        </div>`
    : '';
  const clusterSection =
    clusterTotal > 0
      ? `<div class="dv-group">
          <div class="dv-group-head">
            <b>私聊消息特征分布</b>
            <span>${fmt(c2cTotal)} 条私聊纯文本</span>
          </div>
          ${clusters
            .map((item) => {
              const key = String(item.key ?? 'android');
              const share = Number(item.share ?? 0);
              const friendCount = Number(item.friendCount ?? 0);
              return `<div class="dv-row">
                <span class="dv-name">${escapeHtml(item.label)}${friendCount > 0 ? `<em>${fmt(friendCount)} 位好友主力</em>` : ''}</span>
                <span class="dv-track"><i class="dv-fill is-${escapeHtml(key)}" style="width:${Math.max(2, Math.round(share * 100))}%"></i></span>
                <span class="dv-pct">${pct(share)}</span>
                <span class="dv-cnt">${fmt(Number(item.count ?? 0))}</span>
              </div>`;
            })
            .join('')}
        </div>`
      : '';
  return `${slideOpen('OS', year)}
    <div class="dv">
      <div class="dv-kicker">
        <span>${escapeHtml(reportEraLabel(year))} / 常用设备分布</span>
        <span class="dv-kicker-meta">${hasLiveRows ? `<b>${fmt(liveTotal)}</b> 条实时记录` : ''}${hasLiveRows && clusterTotal > 0 ? ' / ' : ''}${clusterTotal > 0 ? `<b>${fmt(friendTotal)}</b> 位私聊好友` : ''}</span>
      </div>
      <div>
        <p class="dv-lede">${escapeHtml(reportNarrativeEra(year))}，对面最常拿起的设备是——</p>
        <div class="dv-word">${escapeHtml(heroLabel)}</div>
        <div class="dv-share-line">
          <span class="dv-share">${pct(heroShareRaw)}</span>
          <span class="dv-sub">${liveTotal > 0 ? `完整模式实时记录（${fmt(liveTotal)} 条参与统计）` : `私聊特征参考（${fmt(clusterTotal)} 条消息）`}</span>
        </div>
        <p class="dv-note">${liveTotal > 0 ? '实时记录与私聊推测分开计算。群聊线索不计入私聊占比。' : '根据收到的私聊纯文本推测平台。群聊线索不计入占比。'}</p>
      </div>
      ${liveSection}
      ${clusterSection}
      ${
        clusterTotal > 0 || botTotal > 0
          ? `<div class="dv-band">
              ${clusterTotal > 0 ? `<div class="dv-cell"><span class="dv-dt">私聊参考</span><span class="dv-dd"><b>${fmt(c2cTotal)}</b><i>条</i></span></div><div class="dv-cell"><span class="dv-dt">群聊设备线索</span><span class="dv-dd"><b>${fmt(groupTotal)}</b><i>条</i></span></div><div class="dv-cell"><span class="dv-dt">多端活跃好友</span><span class="dv-dd"><b>${fmt(multiDeviceFriendCount)}</b><i>位</i></span></div>` : ''}
              ${botTotal > 0 ? `<div class="dv-cell"><span class="dv-dt">离线标记的机器人消息</span><span class="dv-dd"><b>${fmt(botTotal)}</b><i>条</i></span>${botSourceSummary ? `<span class="dv-sub">${escapeHtml(botSourceSummary)}</span>` : ''}</div>` : ''}
            </div>`
          : ''
      }
    </div>${slideFoot(`${reportPeriodLabel(year)} / DEVICES`)}`;
}

function genericSlide(slide: ExportSlide, year: number): string {
  return `${slideOpen(slide.page.category, year)}
    <div class="eyebrow">${escapeHtml(slide.page.category)}</div>
    <div class="title">${escapeHtml(slide.page.title)}</div>
    <div class="desc">${escapeHtml(slide.page.description)}</div>
    <div class="note">这张卡片的数据暂未适配导出视图，导出里只保留标题。</div>${slideFoot(slide.page.id)}`;
}

/**
 * 导出用的资源内联器：把屏幕版走 `weq-media://` / CDN 协议的图片在导出时
 * 拉成字节并转成 data URI，自包含 HTML 因此能带真实贴图（装扮气泡、头像）。
 *
 * 由调用方（EndPage）注入实现 —— renderer 通过 tRPC 让主进程读文件并返回
 * base64；解析失败返回 null，导出版退回原来的排印表达，不阻塞导出。
 */
export type AssetInliner = (url: string) => Promise<string | null>;

type AssetLookup = (url: string | null | undefined) => string | null;

/** 每次导出持有自己的图片与字体快照，并限制并发读取与 base64 解码。 */
export async function preloadReportAssets(
  slides: ExportSlide[],
  resolve: AssetInliner,
  isCurrent: () => boolean = () => true,
  options?: Pick<ReportHtmlOptions, 'reportFontId' | 'selfUin' | 'selfAvatarUrl'>,
): Promise<Map<string, string>> {
  const urls = collectAssetUrls(slides, options).values();
  const assets = new Map<string, string>();
  async function load() {
    while (isCurrent()) {
      const next = urls.next();
      if (next.done) return;
      try {
        const value = await resolve(next.value);
        if (value) assets.set(next.value, value);
      } catch {
        // 单张图片或单个字体失败时保留退化版。
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, load));
  return assets;
}

/** 收集本次导出需要内联的字体 ID（全局选中字体 + 装扮页主角/展柜字体）。 */
function collectExportFontIds(slides: ExportSlide[], reportFontId?: number): number[] {
  const ids = new Set<number>();
  if (reportFontId && reportFontId > 0) ids.add(reportFontId);
  for (const slide of slides) {
    if (slide.page.id !== 'dress') continue;
    const data = (slide.data ?? {}) as Record<string, unknown>;
    const outfits = (data.outfits ?? []) as Array<{ fontId?: number }>;
    if (Number(outfits[0]?.fontId) > 0) ids.add(Number(outfits[0]!.fontId));
    const fontItems = ((data.font as { items?: Array<{ itemId?: number }> } | undefined)?.items ??
      []) as Array<{ itemId?: number }>;
    for (const item of fontItems.slice(0, 5)) {
      if (Number(item.itemId) > 0) ids.add(Number(item.itemId));
    }
  }
  return [...ids];
}

function collectAssetUrls(
  slides: ExportSlide[],
  options?: Pick<ReportHtmlOptions, 'reportFontId' | 'selfUin' | 'selfAvatarUrl'>,
): string[] {
  const urls = new Set<string>(
    collectReportAssetUrls(slides.map((slide) => ({ pageId: slide.page.id, data: slide.data }))),
  );
  for (const fontId of collectExportFontIds(slides, options?.reportFontId)) {
    urls.add(reportDressFontUrl(fontId));
  }
  const resolvedSelfAvatar = options?.selfAvatarUrl || reportAvatarUrl(options?.selfUin);
  for (const slide of slides) {
    const data = (slide.data ?? {}) as Record<string, unknown>;
    if (slide.page.id === 'dress' && resolvedSelfAvatar) {
      urls.add(resolvedSelfAvatar);
    } else if (slide.page.id === 'home') {
      const groups = (data.groups ?? []) as Array<{ groupCode?: unknown }>;
      for (const group of groups.slice(0, 8)) {
        const url = reportGroupAvatarUrl(group.groupCode);
        if (url) urls.add(url);
      }
      const topCode = (data.top as { groupCode?: unknown } | null)?.groupCode;
      const topUrl = reportGroupAvatarUrl(topCode);
      if (topUrl) urls.add(topUrl);
    } else if (slide.page.id === 'mate') {
      const more = (data.more ?? []) as Array<{ uin?: unknown; peerUin?: unknown }>;
      for (const item of more) {
        const url = reportAvatarUrl(item.uin ?? item.peerUin);
        if (url) urls.add(url);
      }
    } else if (slide.page.id === 'qzone') {
      const gallery = (data.gallery ?? []) as Array<{
        images?: string[];
        videoCover?: string;
      }>;
      const highlightPost = (
        data.highlight as { post?: { images?: string[]; videoCover?: string } } | null
      )?.post;
      const addCover = (post?: { images?: string[]; videoCover?: string }) => {
        const cover = post?.images?.[0] || post?.videoCover || '';
        const url = cover ? reportAlbumMediaUrl(cover) : '';
        if (url) urls.add(url);
      };
      addCover(highlightPost);
      for (const post of gallery.slice(0, 8)) addCover(post);
    }
  }
  return [...urls];
}

/** 为所有已内联的自定义字体生成 @font-face 与全局主字体覆写样式。 */
function buildInlinedFontCss(
  slides: ExportSlide[],
  inlinedAsset: AssetLookup,
  reportFontId?: number,
): string {
  const fontIds = collectExportFontIds(slides, reportFontId);
  const rules: string[] = [];
  for (const id of fontIds) {
    const uri = inlinedAsset(reportDressFontUrl(id));
    if (!uri) continue;
    rules.push(
      `@font-face { font-family: "${exportFontFamily(id)}"; src: url("${uri}"); font-display: block; }`,
    );
  }
  if (reportFontId && reportFontId > 0 && inlinedAsset(reportDressFontUrl(reportFontId))) {
    const family = exportFontFamily(reportFontId);
    rules.push(`:root {
      --serif: "${family}", "Playfair Display", Georgia, "Noto Serif CJK SC", "Noto Serif SC",
        "Source Han Serif SC", "Songti SC", SimSun, "Times New Roman", serif;
      --sans: "${family}", ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC",
        "Microsoft YaHei", sans-serif;
    }`);
  }
  return rules.length > 0 ? `\n  ${rules.join('\n  ')}` : '';
}

/**
 * 由已加载的页面数据拼出自包含 HTML 文档。口径文案（历史以来 / xxxx 年）
 * 由每页数据里的 `year` 自证，与屏幕版共用 `@weq/service/report-time`。
 *
 * 传了 `assets`（先 preloadReportAssets 预热过）时，装扮页画真实气泡贴图、
 * 字体样本与用户选中的自定义字体、人物/群聊/空间画真实图片（data URI 内联）；
 * 否则维持纯排印的退化版。
 */
export function buildReportHtml(
  year: number,
  slides: ExportSlide[],
  assets?: ReadonlyMap<string, string>,
  options?: ReportHtmlOptions,
): string {
  const inlinedAsset: AssetLookup = (url) => (url ? (assets?.get(url) ?? null) : null);
  const fontCss = buildInlinedFontCss(slides, inlinedAsset, options?.reportFontId);
  const body = slides
    .map((slide) => {
      const data = (slide.data ?? {}) as Record<string, unknown>;
      if (slide.page.id === 'overview') return overviewSlide(data);
      if (slide.page.id === 'dress') return dressSlide(data, inlinedAsset, options);
      if (slide.page.id === 'spark') return sparkSlide(data);
      if (slide.page.id === 'friends') return friendsSlide(data, inlinedAsset);
      if (slide.page.id === 'openers') return openersSlide(data, inlinedAsset);
      if (slide.page.id === 'rhythm') return rhythmSlide(data);
      if (slide.page.id === 'voice') return voiceSlide(data, inlinedAsset);
      if (slide.page.id === 'home') return homeSlide(data, inlinedAsset);
      if (slide.page.id === 'at') return atSlide(data);
      if (slide.page.id === 'poke') return pokeSlide(data, inlinedAsset);
      if (slide.page.id === 'echo') return echoSlide(data);
      if (slide.page.id === 'months') return monthsSlide(data, inlinedAsset);
      if (slide.page.id === 'mate') return mateSlide(data, inlinedAsset);
      if (slide.page.id === 'qzone') return qzoneSlide(data, inlinedAsset);
      if (slide.page.id === 'devices') return devicesSlide(data);
      if (slide.page.id === 'end') return endSlide(data);
      return genericSlide(slide, year);
    })
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(reportDocumentTitle(year))}</title>
<style>${CSS}${fontCss}${INTERACTIVE_CSS}</style>
</head>
<body>
${body}
<script>${INTERACTIVE_JS}</script>
</body>
</html>`;
}

/**
 * 屏幕浏览专属的呈现层：居中纸面 + 滚动翻页动画。全部包在
 * `@media screen` 里 —— printToPDF 走 print 媒体，A4 分页与打印布局完全
 * 不受影响。翻页动画用 IntersectionObserver：翻到哪页哪页淡入上浮，
 * 无 JS 时（邮件附件预览等）优雅退化为普通滚动文档。
 */
const INTERACTIVE_CSS = `
  @media screen {
    body {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10mm;
      padding: 10mm 0 16mm;
    }
    .slide {
      box-shadow:
        0 1mm 3mm rgba(0, 0, 0, 0.18),
        0 12mm 32mm rgba(0, 0, 0, 0.22);
      opacity: 0;
      transform: translateY(26px) scale(0.985);
      transition:
        opacity 720ms cubic-bezier(0.22, 1, 0.36, 1),
        transform 720ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .slide.is-visible {
      opacity: 1;
      transform: none;
    }
    @media (prefers-reduced-motion: reduce) {
      .slide { opacity: 1; transform: none; transition: none; }
    }
  }
`;

const INTERACTIVE_JS = `
(function () {
  'use strict';
  var slides = document.querySelectorAll('.slide');
  if (!('IntersectionObserver' in window)) {
    for (var i = 0; i < slides.length; i++) slides[i].classList.add('is-visible');
    return;
  }
  var observer = new IntersectionObserver(
    function (entries) {
      for (var j = 0; j < entries.length; j++) {
        if (entries[j].isIntersecting) {
          entries[j].target.classList.add('is-visible');
          observer.unobserve(entries[j].target);
        }
      }
    },
    { threshold: 0.18 }
  );
  for (var k = 0; k < slides.length; k++) observer.observe(slides[k]);
})();
`;
