import type { SVGProps } from 'react';

/**
 * 原创几何 WeQ 品牌水印（空聊天画布占位）：
 * 透明背景 + 纯 `currentColor` 矢量，随明暗主题与任意界面背景（plain/paper/grid/dots/wash/telegram）自然融合，
 * 不遮挡、不压暗、不染色底层 `--chat-surface`。
 */
export function WeqEmptyWatermark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 160 160" fill="none" aria-hidden="true" focusable="false" {...props}>
      {/* 柔和内盘：在纯色与纹理底面上提供轻微层次，同时保持底纹清晰透出 */}
      <circle cx="80" cy="79" r="43.5" fill="currentColor" fillOpacity="0.24" />
      {/* 开放式几何 Q 环（右下 45° 留出切口，与斜尾保持清晰间距） */}
      <path
        d="M 102.5 121.4 A 48 48 0 1 1 122.4 101.5"
        stroke="currentColor"
        strokeWidth="9"
        strokeLinecap="round"
      />
      {/* 几何 Q 短斜尾（对称横跨环缘，保持清晰 Q 字形而非放大镜比例） */}
      <path d="M 105 104 L 122 121" stroke="currentColor" strokeWidth="9" strokeLinecap="round" />
      {/* 环内几何 W 折线 */}
      <path
        d="M 54 65 L 64.5 91 L 80 71 L 95.5 91 L 106 65"
        stroke="currentColor"
        strokeWidth="8.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 环境诊断与版本卡片徽标内的原创 WeQ 几何图标。
 * 在 56×56 卡片与 36×36 诊断弹窗两种尺寸下均保持清晰比例，颜色跟随主题变量。
 */
export function WeqInstallEmblem(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 40 40" fill="none" aria-hidden="true" focusable="false" {...props}>
      <circle cx="20" cy="19.5" r="11" fill="currentColor" fillOpacity="0.16" />
      <path
        d="M 25.8 30.3 A 12.2 12.2 0 1 1 30.8 25.3"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <path
        d="M 26.2 25.7 L 30.6 30.1"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <path
        d="M 13.3 15.9 L 16.1 22.6 L 20 17.4 L 23.9 22.6 L 26.7 15.9"
        stroke="currentColor"
        strokeWidth="2.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
