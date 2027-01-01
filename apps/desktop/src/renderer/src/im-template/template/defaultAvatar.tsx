import { useId } from 'react';
import { pickDefaultAvatarIndex, PALETTES } from './defaultAvatar.shared';

export function DefaultAvatar({ seed }: { seed: string }) {
  const index = pickDefaultAvatarIndex(seed);
  const palette = PALETTES[index]!;
  const expression = index % 3; // 0: 明朗微笑, 1: 弯眼开心, 2: 俏皮眨眼
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const bgId = `da-bg-${index}-${uid}`;
  const glowId = `da-glow-${index}-${uid}`;
  const bodyId = `da-body-${index}-${uid}`;

  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 96 96"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id={bgId} x1="0.14" y1="0" x2="0.86" y2="1">
          <stop offset="0%" stopColor={palette.bgTop} />
          <stop offset="100%" stopColor={palette.bgBottom} />
        </linearGradient>
        <radialGradient id={glowId} cx="0.28" cy="0.2" r="0.68">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.34" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={bodyId} x1="0.5" y1="0.1" x2="0.5" y2="1">
          <stop offset="0%" stopColor={palette.body} />
          <stop offset="72%" stopColor={palette.face} />
          <stop offset="100%" stopColor={palette.bodyBottom} />
        </linearGradient>
      </defs>

      {/* 全幅活力渐变底盘 + 柔和径向高光，形状由外层头像容器的 border-radius 裁切 */}
      <rect width="96" height="96" fill={`url(#${bgId})`} />
      <rect width="96" height="96" fill={`url(#${glowId})`} />
      {/* 右上轻盈氛围气泡，位于圆形/方形容器共同安全区内 */}
      <circle cx="74.5" cy="22.5" r="4.4" fill="#ffffff" opacity="0.28" />
      <circle cx="80.8" cy="30.5" r="2.1" fill="#ffffff" opacity="0.22" />

      {/* 柔和底部投影 */}
      <ellipse cx="49" cy="77.8" rx="22.5" ry="4.4" fill={palette.shadow} opacity="0.32" />

      {/* 圆润饱满的气泡精灵轮廓 */}
      <path
        d="M48 20.5C65.2 20.5 78 31.8 78 46.5C78 61.2 65.2 72.2 48.2 72.2C43.8 72.2 39.6 71.5 35.8 70.1C31.8 72.2 26.8 74.1 24.4 73.6C22.5 73.2 22.8 70.6 24.8 66.8C25.7 65.1 26.4 63.4 26.9 62.1C21.5 57.9 18 52.5 18 46.5C18 31.8 30.8 20.5 48 20.5Z"
        fill={`url(#${bodyId})`}
      />
      {/* 顶部柔润高光 */}
      <ellipse cx="43.5" cy="28.2" rx="14.5" ry="4.2" fill="#ffffff" opacity="0.72" />

      {/* 粉嫩腮红 */}
      <ellipse cx="30.2" cy="52.6" rx="5.2" ry="3.2" fill={palette.cheek} opacity="0.44" />
      <ellipse cx="65.8" cy="52.6" rx="5.2" ry="3.2" fill={palette.cheek} opacity="0.44" />

      {expression === 0 ? (
        <>
          {/* 明朗微笑：圆润亮眸 + 柔和弯唇 */}
          <ellipse cx="37.8" cy="45.2" rx="4.0" ry="4.8" fill={palette.eye} />
          <circle cx="39.3" cy="43.2" r="1.6" fill="#ffffff" />
          <circle cx="36.3" cy="46.9" r="0.8" fill="#ffffff" opacity="0.78" />
          <ellipse cx="58.2" cy="45.2" rx="4.0" ry="4.8" fill={palette.eye} />
          <circle cx="59.7" cy="43.2" r="1.6" fill="#ffffff" />
          <circle cx="56.7" cy="46.9" r="0.8" fill="#ffffff" opacity="0.78" />
          <path
            d="M42.8 54.4C45.3 58.4 50.7 58.4 53.2 54.4"
            fill="none"
            stroke={palette.eye}
            strokeWidth="2.9"
            strokeLinecap="round"
          />
        </>
      ) : expression === 1 ? (
        <>
          {/* 开心眯眼：上扬笑眼 + 甜蜜小笑口 */}
          <path
            d="M32.8 46.8C34.5 41.0 41.1 41.0 42.8 46.8"
            fill="none"
            stroke={palette.eye}
            strokeWidth="3.3"
            strokeLinecap="round"
          />
          <path
            d="M53.2 46.8C54.9 41.0 61.5 41.0 63.2 46.8"
            fill="none"
            stroke={palette.eye}
            strokeWidth="3.3"
            strokeLinecap="round"
          />
          <path
            d="M42.2 53.4C45.0 54.0 51.0 54.0 53.8 53.4C53.2 58.8 50.9 60.8 48.0 60.8C45.1 60.8 42.8 58.8 42.2 53.4Z"
            fill={palette.eye}
          />
          <path
            d="M44.5 57.5C46.0 56.1 50.0 56.1 51.5 57.5C50.7 59.5 49.5 60.3 48.0 60.3C46.5 60.3 45.3 59.5 44.5 57.5Z"
            fill={palette.cheek}
            opacity="0.92"
          />
        </>
      ) : (
        <>
          {/* 俏皮眨眼：单眼亮眸 + 弯眼 Wink + 轻快浅笑 */}
          <ellipse cx="37.8" cy="45.2" rx="4.0" ry="4.8" fill={palette.eye} />
          <circle cx="39.3" cy="43.2" r="1.6" fill="#ffffff" />
          <circle cx="36.3" cy="46.9" r="0.8" fill="#ffffff" opacity="0.78" />
          <path
            d="M53.4 46.6C55.1 41.5 61.1 41.5 62.8 46.6"
            fill="none"
            stroke={palette.eye}
            strokeWidth="3.2"
            strokeLinecap="round"
          />
          <path
            d="M42.8 54.8C45.8 58.8 51.2 58.2 53.8 53.8"
            fill="none"
            stroke={palette.eye}
            strokeWidth="2.9"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}
