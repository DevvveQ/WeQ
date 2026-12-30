import { useId } from 'react';
import '../styles/bot-card-backdrop.css';

/**
 * 机器人个性主页的原创矢量名片背景。
 *
 * 替代旧版固定浅蓝 PNG，在浅色（晴空冰蓝氛围）与深色（午夜曜石星图）两套主题下
 * 均可自然融合，并配合 `.is-onphoto` 遮罩保持卡内白色文字清晰可读。
 * 使用 `preserveAspectRatio="xMidYMid slice"`，在竖屏灯箱与宽幅内嵌面板中均不拉伸变形。
 */
export function BotCardBackdrop() {
  const id = useId().replace(/:/g, '');
  const orbitGradId = `weq-bot-orbit-${id}`;
  const circuitGradId = `weq-bot-circuit-${id}`;
  const emblemGradId = `weq-bot-emblem-${id}`;
  const haloGradId = `weq-bot-halo-${id}`;

  return (
    <div className="weq-chathome-backdrop weq-bot-backdrop" aria-hidden="true">
      <div className="weq-bot-backdrop-atmosphere" />
      <svg
        className="weq-bot-backdrop-art"
        viewBox="0 0 360 640"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <defs>
          <radialGradient id={haloGradId} cx="50%" cy="26%" r="48%">
            <stop offset="0%" stopColor="var(--weq-bot-halo-core)" stopOpacity="0.45" />
            <stop offset="55%" stopColor="var(--weq-bot-halo-mid)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--weq-bot-halo-mid)" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={orbitGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="var(--weq-bot-line-bright)" stopOpacity="0.42" />
            <stop offset="50%" stopColor="var(--weq-bot-line)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--weq-bot-line-bright)" stopOpacity="0.34" />
          </linearGradient>
          <linearGradient id={circuitGradId} x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="var(--weq-bot-line)" stopOpacity="0.06" />
            <stop offset="55%" stopColor="var(--weq-bot-line-bright)" stopOpacity="0.38" />
            <stop offset="100%" stopColor="var(--weq-bot-line)" stopOpacity="0.08" />
          </linearGradient>
          <linearGradient id={emblemGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="var(--weq-bot-emblem-hi)" stopOpacity="0.34" />
            <stop offset="100%" stopColor="var(--weq-bot-emblem-lo)" stopOpacity="0.06" />
          </linearGradient>
        </defs>

        {/* 头像舞台后方的柔光圆晕 */}
        <circle cx="180" cy="166" r="172" fill={`url(#${haloGradId})`} />

        {/* 同心轨道弧线（呼应科技感与星图秩序） */}
        <g stroke={`url(#${orbitGradId})`} strokeWidth="0.9">
          <circle cx="180" cy="166" r="118" strokeDasharray="3 7" opacity="0.72" />
          <circle cx="180" cy="166" r="168" opacity="0.46" />
          <circle cx="180" cy="166" r="236" strokeDasharray="1.5 9" opacity="0.42" />
          <ellipse
            cx="180"
            cy="190"
            rx="210"
            ry="88"
            transform="rotate(-22 180 190)"
            opacity="0.36"
          />
          <ellipse
            cx="180"
            cy="210"
            rx="224"
            ry="76"
            transform="rotate(18 180 210)"
            strokeDasharray="4 8"
            opacity="0.28"
          />
        </g>

        {/* 精密电路 / 星座连线 */}
        <g
          stroke={`url(#${circuitGradId})`}
          strokeWidth="1.05"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {/* 左上支路 */}
          <path d="M-12 108 H42 L68 134 H102" />
          <path d="M14 54 L54 94 V120" opacity="0.65" />
          {/* 右中支路 */}
          <path d="M372 268 H308 L280 296 H244" />
          <path d="M342 320 L306 320 L282 344" opacity="0.6" />
          {/* 左下星座折线 */}
          <path d="M-8 446 H56 L92 410 H138 L164 436" opacity="0.72" />
          <path d="M34 522 L84 472 H122" opacity="0.5" />
          {/* 右下支路 */}
          <path d="M372 518 H292 L256 482 H214" opacity="0.65" />
          <path d="M318 574 L276 532 V502" opacity="0.48" />
        </g>

        {/* 节点与星芒 */}
        <g fill="var(--weq-bot-node)">
          <circle cx="102" cy="134" r="2.6" opacity="0.75" />
          <circle cx="54" cy="94" r="2" opacity="0.55" />
          <circle cx="244" cy="296" r="2.4" opacity="0.7" />
          <circle cx="282" cy="344" r="1.8" opacity="0.5" />
          <circle cx="92" cy="410" r="2.5" opacity="0.65" />
          <circle cx="164" cy="436" r="2" opacity="0.55" />
          <circle cx="122" cy="472" r="1.8" opacity="0.45" />
          <circle cx="214" cy="482" r="2.4" opacity="0.62" />
          <circle cx="276" cy="532" r="1.9" opacity="0.48" />

          {/* 细微星点 */}
          <circle cx="76" cy="236" r="1.3" opacity="0.55" />
          <circle cx="302" cy="196" r="1.5" opacity="0.6" />
          <circle cx="58" cy="350" r="1.4" opacity="0.45" />
          <circle cx="318" cy="430" r="1.3" opacity="0.48" />
          <circle cx="198" cy="566" r="1.4" opacity="0.42" />
        </g>

        {/* 精致四角星芒点缀 */}
        <g fill="var(--weq-bot-node)" opacity="0.62">
          <path d="M64 176 L66 181 L71 183 L66 185 L64 190 L62 185 L57 183 L62 181 Z" />
          <path
            d="M294 388 L295.6 392 L299.6 393.6 L295.6 395.2 L294 399.2 L292.4 395.2 L288.4 393.6 L292.4 392 Z"
            opacity="0.72"
          />
          <path
            d="M116 544 L117.3 547.2 L120.5 548.5 L117.3 549.8 L116 553 L114.7 549.8 L111.5 548.5 L114.7 547.2 Z"
            opacity="0.55"
          />
        </g>

        {/* 右上象限：原创几何机器人徽章水印（半透明磨砂线条质感） */}
        <g transform="translate(264 128) rotate(-13)" opacity="var(--weq-bot-emblem-opacity)">
          {/* 信号外环 */}
          <path
            d="M-24 -66 A32 32 0 0 1 24 -66"
            stroke="var(--weq-bot-line-bright)"
            strokeWidth="1.2"
            strokeLinecap="round"
            opacity="0.55"
          />
          {/* 天线 */}
          <line
            x1="0"
            y1="-54"
            x2="0"
            y2="-36"
            stroke="var(--weq-bot-line-bright)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <circle
            cx="0"
            cy="-60"
            r="7.5"
            fill={`url(#${emblemGradId})`}
            stroke="var(--weq-bot-line-bright)"
            strokeWidth="1.8"
          />
          {/* 侧耳节点 */}
          <rect
            x="-60"
            y="-8"
            width="8"
            height="24"
            rx="4"
            fill={`url(#${emblemGradId})`}
            stroke="var(--weq-bot-line-bright)"
            strokeWidth="1.4"
          />
          <rect
            x="52"
            y="-8"
            width="8"
            height="24"
            rx="4"
            fill={`url(#${emblemGradId})`}
            stroke="var(--weq-bot-line-bright)"
            strokeWidth="1.4"
          />
          {/* 外壳圆角方盾 */}
          <rect
            x="-52"
            y="-36"
            width="104"
            height="80"
            rx="32"
            fill={`url(#${emblemGradId})`}
            stroke="var(--weq-bot-line-bright)"
            strokeWidth="2"
          />
          {/* 内面罩 */}
          <rect
            x="-36"
            y="-18"
            width="72"
            height="44"
            rx="18"
            stroke="var(--weq-bot-line-bright)"
            strokeWidth="1.25"
            opacity="0.72"
          />
          {/* 双眼胶囊 */}
          <rect
            x="-21"
            y="-6"
            width="12"
            height="20"
            rx="6"
            fill="var(--weq-bot-line-bright)"
            opacity="0.78"
          />
          <rect
            x="9"
            y="-6"
            width="12"
            height="20"
            rx="6"
            fill="var(--weq-bot-line-bright)"
            opacity="0.78"
          />
        </g>

        {/* 下半部柔和地平弧线，托住文字区 */}
        <path
          d="M-30 486 Q180 416 390 486"
          stroke={`url(#${orbitGradId})`}
          strokeWidth="1"
          opacity="0.48"
        />
      </svg>
      <div className="weq-chathome-backdrop-scrim weq-bot-backdrop-scrim" />
    </div>
  );
}
