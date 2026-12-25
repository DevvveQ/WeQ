import { createContext } from 'react';

/** 外层无外链/交互的富卡片向内部 CardPreviewImage 开放点击查看大图。 */
export const CardImagePreviewContext = createContext(false);
