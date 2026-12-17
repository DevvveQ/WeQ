export const GROUP_EVENTS_MAX_COMIC_EVENTS = 8;
export const COMIC_STYLE_IDS = [
  'japanese',
  'chibi',
  'monochrome',
  'american',
  'pixel',
  'handdrawn',
  'custom',
] as const;
export type ComicStyleId = (typeof COMIC_STYLE_IDS)[number];

export const COMIC_STYLES: Record<ComicStyleId, { label: string; prompt: string }> = {
  japanese: {
    label: '日系',
    prompt: '日系赛璐璐漫画，干净线稿，鲜明配色，分镜清晰，人物造型统一。',
  },
  chibi: {
    label: 'Q 版',
    prompt: 'Q 版二头身漫画，圆润可爱，表情夸张，配色柔和。',
  },
  monochrome: {
    label: '黑白',
    prompt: '黑白漫画，网点纸质感，高对比线稿，清晰对白气泡。',
  },
  american: {
    label: '美式',
    prompt: '美式漫画，粗线稿，块面阴影，动作张力强。',
  },
  pixel: {
    label: '像素',
    prompt: '像素画风连环漫画，有限色板，清晰像素描边。',
  },
  handdrawn: {
    label: '手绘',
    prompt: '手绘水彩与彩铅质感，柔和笔触，纸张纹理。',
  },
  custom: {
    label: '自定义',
    prompt: '',
  },
};
