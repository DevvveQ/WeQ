/**
 * 群聊事件可调参数单源定义（与 `@weq/service/intent-context` 的 `INTENT_TUNING` 同尺度）：
 * 界面、输入校验、默认值、共享偏好归一化、备份校验与设置目录共用。
 */
import { GROUP_EVENTS_MAX_COMIC_EVENTS } from './group_event_styles';

export const GROUP_EVENTS_ANALYSIS_MODES = ['auto', 'manual'] as const;
export type GroupEventsAnalysisMode = (typeof GROUP_EVENTS_ANALYSIS_MODES)[number];

export const COMIC_IMAGE_SIZES = ['1024x1536', '1024x1024', '1536x1024'] as const;
export type ComicImageSize = (typeof COMIC_IMAGE_SIZES)[number];

export const DEFAULT_COMIC_IMAGE_SIZE: ComicImageSize = '1024x1536';

export const COMIC_IMAGE_SIZE_LABELS: Record<
  ComicImageSize,
  { label: string; short: string; orientationPrompt: string; englishLayout: string }
> = {
  '1024x1536': {
    label: '竖版（1024×1536）',
    short: '竖版',
    orientationPrompt: '竖版',
    englishLayout: 'vertical comic page for phone reading, ordered from top to bottom',
  },
  '1024x1024': {
    label: '方图（1024×1024）',
    short: '方图',
    orientationPrompt: '方形',
    englishLayout:
      'square comic page in a balanced grid layout, ordered left to right and top to bottom',
  },
  '1536x1024': {
    label: '横版（1536×1024）',
    short: '横版',
    orientationPrompt: '横版',
    englishLayout: 'horizontal landscape comic page, ordered from left to right and top to bottom',
  },
};

export function groupEventsTuningCardId(group: GroupEventsTuningGroup) {
  switch (group) {
    case 'range':
      return 'group-events-range' as const;
    case 'content':
      return 'group-events-content' as const;
    case 'model':
      return 'group-events-params' as const;
    case 'comic':
      return 'group-events-comic' as const;
    case 'request':
      return 'group-events-request' as const;
  }
}

export function effectiveMaxComicEvents(maxComicEvents: number, maxComicPanels: number): number {
  return Math.max(1, Math.min(maxComicEvents, maxComicPanels));
}

export function isGroupEventsAnalysisMode(value: unknown): value is GroupEventsAnalysisMode {
  return (
    typeof value === 'string' && (GROUP_EVENTS_ANALYSIS_MODES as readonly string[]).includes(value)
  );
}

export function normalizeGroupEventsAnalysisMode(value: unknown): GroupEventsAnalysisMode {
  return isGroupEventsAnalysisMode(value) ? value : 'manual';
}

export function isComicImageSize(value: unknown): value is ComicImageSize {
  return typeof value === 'string' && (COMIC_IMAGE_SIZES as readonly string[]).includes(value);
}

export function normalizeComicImageSize(value: unknown): ComicImageSize {
  return isComicImageSize(value) ? value : DEFAULT_COMIC_IMAGE_SIZE;
}

export const GROUP_EVENTS_TUNING = {
  autoCheckIntervalHours: {
    storageUnit: 'h',
    group: 'range',
    label: '自动检查间隔',
    default: 6,
    min: 1,
    max: 168,
  },
  firstWindowHours: {
    storageUnit: 'h',
    group: 'range',
    label: '首次整理窗口',
    default: 72,
    min: 1,
    max: 168,
  },
  autoBackfillDays: {
    storageUnit: 'd',
    group: 'range',
    label: '自动回补上限',
    default: 14,
    min: 1,
    max: 30,
  },
  maxReadMessages: {
    group: 'range',
    label: '单次读取上限（条）',
    default: 20000,
    min: 100,
    max: 50000,
  },
  recentMergeWindowHours: {
    storageUnit: 'h',
    group: 'range',
    label: '跨批延续合并窗口',
    default: 72,
    min: 6,
    max: 168,
  },
  maxEventsPerBatch: {
    group: 'content',
    label: '每批事件上限（条）',
    default: 50,
    min: 5,
    max: 100,
  },
  maxQuotesPerBatch: {
    group: 'content',
    label: '每批经典发言上限（条）',
    default: 8,
    min: 0,
    max: 30,
  },
  analysisTemperature: {
    group: 'model',
    label: '事件整理温度',
    default: 0.2,
    min: 0,
    max: 2,
    step: 0.1,
  },
  storyboardTemperature: {
    group: 'model',
    label: '漫画分镜温度',
    default: 0.7,
    min: 0,
    max: 2,
    step: 0.1,
  },
  maxBatchMessages: {
    group: 'model',
    label: '单批消息数（条）',
    default: 300,
    min: 10,
    max: 500,
  },
  maxBatchChars: {
    group: 'model',
    label: '单批文本上限（字）',
    default: 30000,
    min: 1500,
    max: 60000,
  },
  maxComicEvents: {
    group: 'comic',
    label: '单次可选事件上限（个）',
    default: GROUP_EVENTS_MAX_COMIC_EVENTS,
    min: 1,
    max: 16,
  },
  maxComicPanels: {
    group: 'comic',
    label: '分镜最大格数（格）',
    default: 12,
    min: 1,
    max: 24,
  },
  analysisTimeoutSeconds: {
    storageUnit: 's',
    group: 'request',
    label: '事件整理超时',
    default: 240,
    min: 15,
    max: 600,
  },
  storyboardTimeoutSeconds: {
    storageUnit: 's',
    group: 'request',
    label: '漫画分镜超时',
    default: 180,
    min: 15,
    max: 600,
  },
  maxConcurrentJobs: {
    group: 'request',
    label: '最大并发任务数',
    default: 4,
    min: 1,
    max: 8,
  },
} as const;

export type GroupEventsTuningKey = keyof typeof GROUP_EVENTS_TUNING;
export type GroupEventsTuning = Record<GroupEventsTuningKey, number>;
export type GroupEventsTuningGroup = (typeof GROUP_EVENTS_TUNING)[GroupEventsTuningKey]['group'];

export const GROUP_EVENTS_TUNING_HELP: Record<GroupEventsTuningKey, string> = {
  autoCheckIntervalHours:
    '进入已启用且开启自动整理的群时，距上次成功检查满此时长才会再次触发；手动整理不受限制。',
  firstWindowHours: '群尚无成功检查记录时，首次自动整理向前读取的时长。',
  autoBackfillDays: '自动整理最多向前补齐的天数；超出部分会标记为待补整理区间。',
  maxReadMessages: '单次整理最多读取的去重消息条数；超过时请缩短时间范围分段整理。',
  recentMergeWindowHours: '仅把此时长内仍有活动的已有事件作为延续候选，避免把同名旧话题误合并。',
  maxEventsPerBatch: '单批模型返回的事件数超过此上限时视为异常并中断该批。',
  maxQuotesPerBatch: '开启「提炼经典/逆天发言」时每批最多保留的金句数；0 表示跳过提炼。',
  analysisTemperature: '控制事件整理的发散度；若模型不支持 temperature，请求时会自动省略。',
  storyboardTemperature: '控制漫画分镜创意度；若模型不支持 temperature，请求时会自动省略。',
  maxBatchMessages: '单批发送给文本模型的消息条数上限；与字符上限同时生效，先达到者切批。',
  maxBatchChars: '单批发送给文本模型的约略字符数上限，用于控制单次上下文体积。',
  maxComicEvents: '自动与手动生成漫画时一次最多包含的事件数量；超出时需缩减或分次生成。',
  maxComicPanels: '分镜阶段允许生成的最大总格数。',
  analysisTimeoutSeconds: '事件整理单次模型请求的超时时间；与服务商超时取较短值。',
  storyboardTimeoutSeconds: '漫画分镜单次模型请求的超时时间；与服务商超时取较短值。',
  maxConcurrentJobs: '同时进行的群聊事件整理任务上限；超出的任务会排队等待。',
};

export const GROUP_EVENTS_TUNING_KEYS = Object.keys(GROUP_EVENTS_TUNING) as GroupEventsTuningKey[];

export const DEFAULT_GROUP_EVENTS_TUNING = Object.fromEntries(
  GROUP_EVENTS_TUNING_KEYS.map((key) => [key, GROUP_EVENTS_TUNING[key].default]),
) as GroupEventsTuning;

export function isGroupEventsTuningValue(
  key: GroupEventsTuningKey,
  value: unknown,
): value is number {
  const rule = GROUP_EVENTS_TUNING[key];
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    ('step' in rule || Number.isSafeInteger(value)) &&
    value >= rule.min &&
    value <= rule.max
  );
}

export function normalizeGroupEventsTuning(
  input: Partial<Record<string, unknown>>,
): GroupEventsTuning {
  return Object.fromEntries(
    GROUP_EVENTS_TUNING_KEYS.map((key) => [
      key,
      isGroupEventsTuningValue(key, input[key]) ? input[key] : GROUP_EVENTS_TUNING[key].default,
    ]),
  ) as GroupEventsTuning;
}
