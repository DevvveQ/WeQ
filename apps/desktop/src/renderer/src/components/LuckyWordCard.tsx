import type { ReactNode } from 'react';

function CornerFan({ className }: { className: string }) {
  return (
    <svg
      className={`weq-lucky-word-card-corner ${className}`}
      viewBox="0 0 52 52"
      fill="none"
      aria-hidden="true"
    >
      {/* 扇形底色微光 */}
      <path d="M2 2 L44 2 A42 42 0 0 1 2 44 Z" fill="var(--weq-lw-fan-fill)" />
      {/* 双层同心四分之一圆弧 */}
      <path
        d="M44 2 A42 42 0 0 1 2 44"
        stroke="var(--weq-lw-gold)"
        strokeWidth="1.15"
        strokeLinecap="round"
      />
      <path
        d="M35 2 A33 33 0 0 1 2 35"
        stroke="var(--weq-lw-gold-soft)"
        strokeWidth="0.85"
        strokeDasharray="2.5 3.5"
      />
      <path d="M16 2 A14 14 0 0 1 2 16" stroke="var(--weq-lw-gold)" strokeWidth="0.95" />
      {/* 装饰艺术放射扇骨 */}
      <g stroke="var(--weq-lw-gold)" strokeWidth="0.85" strokeLinecap="round" opacity="0.85">
        <line x1="2" y1="2" x2="41.5" y2="9.2" />
        <line x1="2" y1="2" x2="38.2" y2="17.8" />
        <line x1="2" y1="2" x2="32.2" y2="25.6" />
        <line x1="2" y1="2" x2="25.6" y2="32.2" />
        <line x1="2" y1="2" x2="17.8" y2="38.2" />
        <line x1="2" y1="2" x2="9.2" y2="41.5" />
      </g>
      {/* 内角星点 */}
      <circle cx="5.2" cy="5.2" r="2.1" fill="var(--weq-lw-gold)" />
      <circle cx="24" cy="24" r="1.35" fill="var(--weq-lw-gold)" opacity="0.72" />
    </svg>
  );
}

function LuckyWordCardFrame() {
  return (
    <div className="weq-lucky-word-card-frame" aria-hidden="true">
      {/* 纸纹与柔和丝绸流线暗纹（slice 裁切，绝不拉伸变形） */}
      <svg
        className="weq-lucky-word-card-grain"
        viewBox="0 0 640 360"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <g stroke="var(--weq-lw-grain)" strokeWidth="1">
          <path d="M-40 96 C90 42 184 148 318 82 C446 20 538 118 680 62" />
          <path d="M-30 144 C116 98 202 214 342 146 C468 84 558 178 690 124" opacity="0.72" />
          <path d="M-40 248 C104 198 228 296 364 236 C496 178 564 268 684 222" opacity="0.65" />
          <path d="M-20 314 C132 264 246 346 392 292 C518 246 588 320 688 286" opacity="0.52" />
        </g>
        <g fill="var(--weq-lw-gold)" opacity="0.28">
          <circle cx="118" cy="74" r="1.3" />
          <circle cx="526" cy="84" r="1.5" />
          <circle cx="96" cy="272" r="1.2" />
          <circle cx="548" cy="264" r="1.4" />
        </g>
      </svg>

      {/* 双层细金线画框 */}
      <div className="weq-lucky-word-card-border" />

      {/* 顶部星芒铭牌饰条 */}
      <svg
        className="weq-lucky-word-card-crest"
        viewBox="0 0 184 24"
        fill="none"
        aria-hidden="true"
      >
        <rect
          x="18"
          y="3"
          width="148"
          height="18"
          rx="9"
          fill="var(--weq-lw-crest-bg)"
          stroke="var(--weq-lw-gold)"
          strokeWidth="1.05"
        />
        <rect
          x="22"
          y="6"
          width="140"
          height="12"
          rx="6"
          stroke="var(--weq-lw-gold-soft)"
          strokeWidth="0.7"
        />
        <line
          x1="44"
          y1="12"
          x2="78"
          y2="12"
          stroke="var(--weq-lw-gold-soft)"
          strokeWidth="0.85"
          strokeLinecap="round"
        />
        <line
          x1="106"
          y1="12"
          x2="140"
          y2="12"
          stroke="var(--weq-lw-gold-soft)"
          strokeWidth="0.85"
          strokeLinecap="round"
        />
        <circle cx="38" cy="12" r="1.4" fill="var(--weq-lw-gold)" opacity="0.75" />
        <circle cx="146" cy="12" r="1.4" fill="var(--weq-lw-gold)" opacity="0.75" />
        <path
          d="M92 6.6 L93.4 10.6 L97.4 12 L93.4 13.4 L92 17.4 L90.6 13.4 L86.6 12 L90.6 10.6 Z"
          fill="var(--weq-lw-gold)"
        />
      </svg>

      {/* 四角装饰艺术放射扇纹 */}
      <CornerFan className="is-tl" />
      <CornerFan className="is-tr" />
      <CornerFan className="is-bl" />
      <CornerFan className="is-br" />

      {/* 左侧新月徽章 */}
      <svg
        className="weq-lucky-word-card-emblem is-left"
        viewBox="0 0 34 34"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="17"
          cy="17"
          r="14.5"
          fill="var(--weq-lw-crest-bg)"
          stroke="var(--weq-lw-gold)"
          strokeWidth="1.05"
        />
        <circle cx="17" cy="17" r="11.5" stroke="var(--weq-lw-gold-soft)" strokeWidth="0.7" />
        <path
          d="M19.8 9.8 A7.6 7.6 0 1 0 19.8 24.2 A5.8 5.8 0 1 1 19.8 9.8 Z"
          fill="var(--weq-lw-emblem-fill)"
          stroke="var(--weq-lw-gold)"
          strokeWidth="1"
          strokeLinejoin="round"
        />
        <path
          d="M21.8 14.2 L22.4 15.8 L24 16.4 L22.4 17 L21.8 18.6 L21.2 17 L19.6 16.4 L21.2 15.8 Z"
          fill="var(--weq-lw-gold)"
        />
      </svg>

      {/* 右侧八芒星徽章 */}
      <svg
        className="weq-lucky-word-card-emblem is-right"
        viewBox="0 0 34 34"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="17"
          cy="17"
          r="14.5"
          fill="var(--weq-lw-crest-bg)"
          stroke="var(--weq-lw-gold)"
          strokeWidth="1.05"
        />
        <circle cx="17" cy="17" r="11.5" stroke="var(--weq-lw-gold-soft)" strokeWidth="0.7" />
        <path
          d="M17 6.8 L19.2 14.8 L27.2 17 L19.2 19.2 L17 27.2 L14.8 19.2 L6.8 17 L14.8 14.8 Z"
          fill="var(--weq-lw-emblem-fill)"
          stroke="var(--weq-lw-gold)"
          strokeWidth="0.95"
          strokeLinejoin="round"
        />
        <path
          d="M11.6 11.6 L15.2 15.2 M22.4 11.6 L18.8 15.2 M22.4 22.4 L18.8 18.8 M11.6 22.4 L15.2 18.8"
          stroke="var(--weq-lw-gold)"
          strokeWidth="0.85"
          strokeLinecap="round"
        />
        <circle cx="17" cy="17" r="1.7" fill="var(--weq-lw-gold)" />
      </svg>
    </div>
  );
}

export function LuckyWordCard({
  imageSrc,
  title,
  desc,
  meta,
  emptyHint,
  extra,
}: {
  imageSrc: string;
  title: string;
  desc: string;
  meta: string[];
  emptyHint: string;
  extra?: ReactNode;
}) {
  return (
    <div className="weq-lucky-word-card">
      <LuckyWordCardFrame />
      <div className="weq-lucky-word-card-image">
        {imageSrc ? (
          <img src={imageSrc} alt={title} referrerPolicy="no-referrer" />
        ) : (
          <span className="weq-lucky-word-card-empty">{emptyHint}</span>
        )}
      </div>
      <div className="weq-lucky-word-card-info">
        <strong>{title}</strong>
        {desc ? <p>{desc}</p> : null}
        {meta.length > 0 ? (
          <ul>
            {meta.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {extra}
      </div>
    </div>
  );
}
