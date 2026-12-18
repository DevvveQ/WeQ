import rawPresets from './group_comic_prompts.json';

export const GROUP_EVENTS_MAX_COMIC_EVENTS = 8;

/** 与参考插件内置漫画风格保持一致的 14 套主题 + 自定义。 */
export const COMIC_STYLE_IDS = [
  'classic',
  'scp_dossier',
  'noir_detective',
  'pixel_rpg',
  'cyberpunk_hud',
  'showa_kidan',
  'steampunk_blueprint',
  'alchemist_botanical',
  'wasteland_radio',
  'ukiyo_e',
  'golden_age_comic',
  'deep_sea_log',
  'phantom_thief',
  'scrapbook_diary',
  'custom',
] as const;

export type ComicStyleId = (typeof COMIC_STYLE_IDS)[number];

export interface ComicStylePreset {
  label: string;
  description: string;
  /** 简洁画风说明：用于回退生图提示词、摘要与设置页展示。 */
  drawingStyle: string;
  /** 内置风格的完整分镜规范模板（含 ${topic_count} / ${chat_content} 占位符）；自定义为空。 */
  prompt: string;
}

interface RawPreset {
  name: string;
  description: string;
  prompt: string;
}

const RAW_PRESETS = rawPresets as Record<string, RawPreset>;

const DRAWING_STYLES: Record<Exclude<ComicStyleId, 'custom'>, string> = {
  classic:
    '日系赛璐璐多格漫画，干净线稿与鲜明配色，柔和粉彩字幕条与圆润可爱对白气泡，人物造型统一。',
  scp_dossier:
    'SCP 异常调查档案拼贴，旧档案纸、CCTV 监控证物照片、暗红保密印章与黄黑警戒胶带，低饱和棕褐纸感。',
  noir_detective:
    '黑色电影侦探漫画，炭黑暗调、百叶窗光影与轻微胶片颗粒，复古手绘对白气泡和案件标题条。',
  pixel_rpg:
    '16-bit 日式 RPG 像素画风，Q 版像素角色、清晰像素阶梯边框、游戏对白窗口与黑金任务标题栏。',
  cyberpunk_hud: '赛博朋克义体 HUD 日志，深色底与青色霓虹全息对白框、半透明界面和窄幅系统日志条。',
  showa_kidan: '复古昭和怪谈画报风，泛黄新闻纸、四色半调网点、粗黑毛笔墨线与朱红双线标题签。',
  steampunk_blueprint: '蒸汽朋克发明家手稿，钢笔淡彩与黄铜铆钉边框、羊皮纸对白框和拉丝黄铜铭牌。',
  alchemist_botanical:
    '炼金术士魔导植物志，水彩手抄本、植物藤蔓与星轨细边框、象牙白对白框和火漆丝带横幅。',
  wasteland_radio:
    '废土生存广播电台日志，磨损金属框、荧光终端对白与压纹胶带标题，废土黄褐与警示色。',
  ukiyo_e: '浮世绘锦绘木版画，和纸纹理与沉稳套色、流云对白框和朱红短册标题。',
  golden_age_comic:
    '美式黄金时代超级英雄漫画，粗黑墨线、本戴网点与鲜明原色，对话气泡配明黄叙事盒。',
  deep_sea_log: '深海科考潜航器观测录，深海蓝调、舷窗分格、冰青声呐对白框与银灰金属标签。',
  phantom_thief: '怪盗团预告信剪报拼贴，红黑白波普配色、锐角对白框与 TARGET 预告横幅。',
  scrapbook_diary: '手账剪贴簿拍立得日记，暖色方格纸、和纸胶带、便利贴对白与 MEMO 拍立得白边。',
};

function builtInPreset(id: Exclude<ComicStyleId, 'custom'>): ComicStylePreset {
  const raw = RAW_PRESETS[id];
  return {
    label: raw?.name?.trim() || id,
    description: raw?.description?.trim() || '',
    drawingStyle: DRAWING_STYLES[id],
    prompt: raw?.prompt || '',
  };
}

export const COMIC_STYLES: Record<ComicStyleId, ComicStylePreset> = {
  classic: builtInPreset('classic'),
  scp_dossier: builtInPreset('scp_dossier'),
  noir_detective: builtInPreset('noir_detective'),
  pixel_rpg: builtInPreset('pixel_rpg'),
  cyberpunk_hud: builtInPreset('cyberpunk_hud'),
  showa_kidan: builtInPreset('showa_kidan'),
  steampunk_blueprint: builtInPreset('steampunk_blueprint'),
  alchemist_botanical: builtInPreset('alchemist_botanical'),
  wasteland_radio: builtInPreset('wasteland_radio'),
  ukiyo_e: builtInPreset('ukiyo_e'),
  golden_age_comic: builtInPreset('golden_age_comic'),
  deep_sea_log: builtInPreset('deep_sea_log'),
  phantom_thief: builtInPreset('phantom_thief'),
  scrapbook_diary: builtInPreset('scrapbook_diary'),
  custom: {
    label: '自定义',
    description: '用一句话描述画风、线条与配色。',
    drawingStyle: '',
    prompt: '',
  },
};

export const DEFAULT_COMIC_STYLE_ID: ComicStyleId = 'classic';

/** 旧版内置风格到新版主题风格的迁移映射。 */
export const LEGACY_COMIC_STYLE_MAP: Record<string, ComicStyleId> = {
  japanese: 'classic',
  chibi: 'pixel_rpg',
  monochrome: 'noir_detective',
  american: 'golden_age_comic',
  pixel: 'pixel_rpg',
  handdrawn: 'scrapbook_diary',
};

export function isComicStyleId(value: unknown): value is ComicStyleId {
  return typeof value === 'string' && (COMIC_STYLE_IDS as readonly string[]).includes(value);
}

export function normalizeComicStyleId(value: unknown): ComicStyleId {
  if (isComicStyleId(value)) return value;
  if (typeof value === 'string' && value in LEGACY_COMIC_STYLE_MAP) {
    return LEGACY_COMIC_STYLE_MAP[value]!;
  }
  return DEFAULT_COMIC_STYLE_ID;
}

export function comicStyleLabel(id: string): string {
  return isComicStyleId(id) ? COMIC_STYLES[id].label : id;
}
