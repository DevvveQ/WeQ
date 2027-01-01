import type { SVGProps } from 'react';

/**
 * 与 `resources/brand/logo.png` 同源的单色镂空 WeQ 品牌矢量：
 * - 透明底 + 纯 `currentColor` + `fillRule="evenodd"` 镂空（企鹅剪影、锁梁内孔、钥匙孔与锁周切口均真正透底）
 * - 随明暗主题、强调色及任意界面底纹（plain/paper/grid/dots/wash/telegram）自然融合，不泛白、不压暗底层表面
 */
const RING_WITH_PENGUIN_CUTOUT =
  'M 138.94 91.02 A 18.83 18.83 0 0 0 113.36 108.59 L 113.36 114.43 A 12.89 12.89 0 0 0 105.23 126.41 L 105.23 133.33 A 67.88 67.88 0 1 1 138.94 91.02 Z ' +
  'M 72.66 29.38 C 96.05 29.38 106.44 47.97 105.08 70.16 C 110.66 76.48 115.59 84.01 115.94 92.81 C 116.03 94.83 115.83 97.55 113.44 97.81 C 110.58 97.67 108.46 95.41 106.33 93.98 C 102.82 110.39 89.7 119.53 72.66 119.53 C 55.61 119.53 42.49 110.39 38.98 93.98 C 36.86 95.41 34.73 97.67 31.88 97.81 C 29.48 97.55 29.29 94.83 29.38 92.81 C 29.73 84.01 34.65 76.48 40.23 70.16 C 38.87 47.97 49.26 29.38 72.66 29.38 Z';

const LOCK_WITH_KEYHOLE_CUTOUT =
  'M 118.44 118.59 L 118.44 108.59 A 13.75 13.75 0 0 1 145.94 108.59 L 145.94 118.59 L 146.25 118.59 A 7.81 7.81 0 0 1 154.06 126.41 L 154.06 145.47 A 7.81 7.81 0 0 1 146.25 153.28 L 118.12 153.28 A 7.81 7.81 0 0 1 110.31 145.47 L 110.31 126.41 A 7.81 7.81 0 0 1 118.12 118.59 Z ' +
  'M 125.55 118.59 L 125.55 108.59 A 6.64 6.64 0 0 1 138.83 108.59 L 138.83 118.59 Z ' +
  'M 134.61 137.98 L 134.61 143.98 A 2.42 2.42 0 0 1 129.77 143.98 L 129.77 137.98 A 5.08 5.08 0 1 1 134.61 137.98 Z';

/** 通用单色镂空 WeQ 品牌图形。 */
export function WeqBrandMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 160 160" fill="none" aria-hidden="true" focusable="false" {...props}>
      <path fill="currentColor" fillRule="evenodd" d={RING_WITH_PENGUIN_CUTOUT} />
      <path fill="currentColor" fillRule="evenodd" d={LOCK_WITH_KEYHOLE_CUTOUT} />
    </svg>
  );
}

/** 空聊天画布居中的单色 WeQ 品牌水印，完整透出底层 `--chat-surface`。 */
export function WeqEmptyWatermark(props: SVGProps<SVGSVGElement>) {
  return <WeqBrandMark {...props} />;
}

/** 环境诊断与版本卡片徽标内的单色 WeQ 品牌图标，颜色跟随主题变量。 */
export function WeqInstallEmblem(props: SVGProps<SVGSVGElement>) {
  return <WeqBrandMark {...props} />;
}
