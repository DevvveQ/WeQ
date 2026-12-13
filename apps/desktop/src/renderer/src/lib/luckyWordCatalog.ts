import index from '../../../../../../resources/lucky-words.json';
import { dressUrl } from './resourceUrl';

// 混用资源的后续图片属于其他词，只展示从 pic-0 开始的主段。
export const luckyWordCatalog = index.items.map(({ x, primaryY }) => ({
  id: x,
  charCount: primaryY,
}));

export function luckyWordImageSrc(wordId: string | number, index: number): string {
  return dressUrl(
    `https://tianquan.gtimg.cn/groupluckyword/item/${wordId}/pic-${Math.max(0, Math.trunc(index))}.png`,
  );
}
