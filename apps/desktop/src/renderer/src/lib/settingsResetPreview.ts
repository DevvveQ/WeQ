import { thinkingLevelLabel } from '@weq/agentlab/thinking';
import type { AiImageMode } from '@weq/agentlab/images';
import type { QqSigningMode } from '@weq/platform';
import type {
  AntiRecallConfig,
  AntiRecallMethod,
  AppSettings,
  CallRecordingMode,
  ExportSaveMode,
  IntentSenseConfig,
  WindowCloseBehavior,
} from '@weq/service';
import type { AssistantSendMode } from '@weq/service/assistant-config';
import type {
  BubbleAvatarAlign,
  BubbleAvatarScope,
  BubbleSenderNamePlacement,
  ChatJumpMode,
  ComposerLayout,
  InputStatusDisplayMode,
  MessageMetaDisplayMode,
  MessageTimePlacement,
  MultiImageLayout,
  QuoteBlockStyle,
  ReactionPlacement,
  StickerClickMode,
} from '@weq/service/client-preferences';
import type { DataSaverBehavior, DataSaverMode } from '@weq/service/data-saver';
import { isQqCapabilityMode, QQ_CAPABILITY_MODE_LABELS } from '@weq/service/qq-capability-mode';
import {
  COMIC_IMAGE_SIZE_LABELS,
  isComicImageSize,
  type GroupEventsAnalysisMode,
} from '@weq/service/group-events-tuning';
import { comicStyleLabel, isComicStyleId } from '@weq/service/group-event-styles';
import { DEFAULT_AI_PRIVACY_SETTINGS, normalizeAiPrivacySettings } from '@weq/service/ai-privacy';
import {
  CONTACT_CARD_FIELDS,
  CONTACT_GROUP_FIELDS,
  normalizeContactCard,
} from '@weq/service/contact-card';
import type { MailImageDisplayMode } from '@weq/service/mail-wire';
import type { MonitorSettings } from '@weq/service/performance';
import type { RecognitionPriority } from '@weq/service/recognition-priority';
import type { ToastDirection } from '@weq/service/toast-settings';
import { ENHANCEMENT_PACK_LABELS } from '../../../shared/enhancement_manifest';
import type { LogPrunePreview, SettingsResetItem } from '../../../shared/settings_reset';
import {
  NOTIFICATION_EVENTS,
  NOTIFICATION_LABELS,
  NOTIFICATION_SCOPE_OPTIONS,
  type NotificationEvents,
} from '@weq/service/notification-settings';
import { historyCapacityLabel } from '@weq/service/settings-catalog';
import { NOTIFICATION_METHODS, notificationMethodOf } from '../../../shared/notification_method';
import { CONTACT_CARD_SECTIONS, contactCardFieldGroup } from './contactCardSections';

const BUBBLE_PLACEMENT_LABELS = {
  outside: '气泡外',
  inside: '气泡内',
} as const satisfies Record<
  BubbleSenderNamePlacement & MessageTimePlacement & ReactionPlacement,
  string
>;

const MESSAGE_META_MODE_LABELS = {
  off: '关闭',
  hover: '悬停显示',
  always: '常驻显示',
} as const satisfies Record<MessageMetaDisplayMode, string>;

const MESSAGE_META_RESET_IDS = new Set([
  'message-content:showMessageDate',
  'message-content:showMessageTime',
  'message-content:showMessageSeq',
  'message-content:showMessageRoaming',
  'message-content:showMessageDevice',
]);

const CHAT_JUMP_LABELS = {
  off: '不显示',
  entry: '仅首次提示',
  keep: '切回后仍提示',
} as const satisfies Record<ChatJumpMode, string>;

const STICKER_CLICK_LABELS = {
  insert: '插入输入框',
  smart: '空框直发，有草稿插入',
  send: '直接发送',
} as const satisfies Record<StickerClickMode, string>;

const AI_ANALYSIS_MODE_LABELS = {
  auto: '自动',
  manual: '手动',
} as const satisfies Record<IntentSenseConfig['analysisMode'], string>;

const GROUP_EVENTS_ANALYSIS_MODE_LABELS = {
  auto: '自动',
  manual: '手动',
} as const satisfies Record<GroupEventsAnalysisMode, string>;

const AI_IMAGE_MODE_LABELS = {
  placeholder: '文字占位',
  ocr: 'OCR',
  vision: '视觉模型',
} as const satisfies Record<AiImageMode, string>;

const RECOGNITION_PRIORITY_LABELS = {
  local: '本地模型',
  qq: 'QQ 在线',
} as const satisfies Record<RecognitionPriority, string>;

const LOCAL_INTENT_MODEL_LABELS = {
  auto: '自动选择',
  'laya-multilingual': 'Laya 多语言 ONNX',
  'QWeQ-NineBird-v1': 'QWeQ-NineBird-v1',
} as const satisfies Record<IntentSenseConfig['profileLocalModelId'], string>;

const ASSISTANT_PERMISSION_LABELS = {
  sandbox: '沙箱模式',
  unrestricted: '任意权限',
} as const;

const ASSISTANT_SEND_MODE_LABELS = {
  interrupt: '立即补充',
  boundary: '下一步补充',
  queue: '排队发送',
} as const satisfies Record<AssistantSendMode, string>;

const DATA_SAVER_MODE_LABELS = {
  auto: '跟随系统',
  always: '开启',
  never: '关闭',
} as const satisfies Record<DataSaverMode, string>;

const DATA_SAVER_IMAGE_LOADING_LABELS = {
  none: '不自动加载',
  thumbnail: '仅小图',
  original: '原图',
} as const satisfies Record<DataSaverBehavior['dataSaverImageLoading'], string>;

/** 按设置项 ID 精确映射枚举文案，避免跨字段共用扁平字典造成串味或漏译。 */
export const RESET_ENUM_VALUE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'startup-page:startupPage': {
    home: '主页',
    messages: '消息',
    last: '上次退出时所在页面',
  } satisfies Record<AppSettings['startupPage'], string>,
  'window:windowCloseBehavior': {
    ask: '每次询问',
    tray: '最小化到托盘',
    quit: '直接退出',
  } satisfies Record<WindowCloseBehavior, string>,
  'file-saving:exportSaveMode': {
    before: '每次询问',
    preset: '自动保存',
  } satisfies Record<ExportSaveMode, string>,
  'message-content:showMessageDate': MESSAGE_META_MODE_LABELS,
  'message-content:showMessageTime': MESSAGE_META_MODE_LABELS,
  'message-content:showMessageSeq': MESSAGE_META_MODE_LABELS,
  'message-content:showMessageRoaming': MESSAGE_META_MODE_LABELS,
  'message-content:showMessageDevice': MESSAGE_META_MODE_LABELS,
  'message-send-font:defaultMessageFont': {
    plain: '普通字体',
    account: '账号使用的字体',
  } satisfies Record<AppSettings['defaultMessageFont'], string>,
  'qzone-person:qzonePersonClickAction': {
    profile: '显示名片',
    space: '进入对方空间',
  } satisfies Record<AppSettings['qzonePersonClickAction'], string>,
  'qzone-person:qzoneNamePriority': {
    remark: '备注优先',
    nickname: '昵称优先',
  } satisfies Record<AppSettings['qzoneNamePriority'], string>,
  'attach:qqCapabilityMode': QQ_CAPABILITY_MODE_LABELS,
  'qq-signing:qqSigningMode': {
    vm: 'VM',
    sign_core: 'sign_core',
  } satisfies Record<QqSigningMode, string>,
  'theme-mode:preference': {
    system: '跟随系统',
    light: '浅色',
    dark: '深色',
  },
  'theme-background:background': {
    plain: '纯净',
    paper: '纸感',
    grid: '细网格',
    dots: '微点阵',
    wash: '淡洗染',
    telegram: '电报墙',
  },
  'theme-components:style': {
    qqnt: 'QQ NT',
    yunli: '云离',
    classic: '简约',
    minimal: '简约',
    retro: '立体',
    liuli: '琉璃',
    s4u: 'S4U',
    starrail: '星穹铁道',
    telegram: '电报',
  },
  'toast:toastDirection': {
    'top-to-bottom': '从上到下',
    'bottom-to-top': '从下到上',
  } satisfies Record<ToastDirection, string>,
  'conversation-order:density': {
    comfortable: '关闭',
    compact: '开启',
  },
  'unread-jumps:firstUnreadJumpMode': CHAT_JUMP_LABELS,
  'unread-jumps:importantJumpMode': CHAT_JUMP_LABELS,
  'unread-jumps:combinedChatJumpMode': CHAT_JUMP_LABELS,
  'reading:readingPositionJumpMode': CHAT_JUMP_LABELS,
  'message-content:showInputStatusEvents': {
    off: '不显示',
    unsent: '仅未发送',
    all: '全部',
  } satisfies Record<InputStatusDisplayMode, string>,
  'message-content:multiImageLayout': {
    grid: '九宫格',
    sequence: '逐张顺序',
  } satisfies Record<MultiImageLayout, string>,
  'message-content:bubbleSenderNamePlacement': BUBBLE_PLACEMENT_LABELS,
  'message-content:messageTimePlacement': BUBBLE_PLACEMENT_LABELS,
  'message-content:bubbleAvatarScope': {
    all: '全部显示',
    others: '隐藏自己',
    'group-others': '仅群聊他人',
  } satisfies Record<BubbleAvatarScope, string>,
  'message-content:bubbleAvatarAlign': {
    top: '贴顶',
    bottom: '贴底',
  } satisfies Record<BubbleAvatarAlign, string>,
  'message-content:quoteBlockStyle': {
    standard: '默认样式',
    'accent-bar': '彩色竖条',
  } satisfies Record<QuoteBlockStyle, string>,
  'message-content:reactionPlacement': BUBBLE_PLACEMENT_LABELS,
  'chat-composer:composerLayout': {
    classic: '经典',
    compact: '单行紧凑',
  } satisfies Record<ComposerLayout, string>,
  'emoji-shortcuts:stickerClickModeWide': STICKER_CLICK_LABELS,
  'emoji-shortcuts:stickerClickModeNarrow': STICKER_CLICK_LABELS,
  'intent-basic:analysisMode': AI_ANALYSIS_MODE_LABELS,
  'intent-basic:engine': {
    api: 'API 模型',
    local: '本地模型',
  } satisfies Record<IntentSenseConfig['engine'], string>,
  'suggestion-basic:suggestionMode': AI_ANALYSIS_MODE_LABELS,
  'profile-basic:profileMode': AI_ANALYSIS_MODE_LABELS,
  'profile-basic:profileEngine': {
    api: 'API 模型',
    local: '本地模型',
    heuristic: '本地统计',
  } satisfies Record<IntentSenseConfig['profileEngine'], string>,
  'profile-basic:profileLocalModelId': LOCAL_INTENT_MODEL_LABELS,
  'intent-basic:localResource': LOCAL_INTENT_MODEL_LABELS,
  'group-events-model:analysisMode': GROUP_EVENTS_ANALYSIS_MODE_LABELS,
  'app-lock:method': {
    totp: 'WeQ 验证器',
    system: 'Windows Hello / Touch ID',
  } satisfies Record<AppSettings['appLock']['method'], string>,
  'typing:mode': {
    off: '关闭',
    selected: '按会话勾选',
    all: '永久全选',
  } satisfies Record<AppSettings['typingStatus']['mode'], string>,
  'call-content:mode': {
    self: '仅本端',
    peer: '仅对方',
    mixed: '双方混合',
  } satisfies Record<CallRecordingMode, string>,
  'assistant-images:mode': AI_IMAGE_MODE_LABELS,
  'intent-basic:imageMode': AI_IMAGE_MODE_LABELS,
  'suggestion-basic:imageMode': AI_IMAGE_MODE_LABELS,
  'profile-basic:imageMode': AI_IMAGE_MODE_LABELS,
  'performance-recording:mode': {
    off: '关闭',
    light: '轻量记录',
    full: '完整记录',
  } satisfies Record<MonitorSettings['mode'], string>,
  'voice-online:priority': RECOGNITION_PRIORITY_LABELS,
  'ocr-online:priority': RECOGNITION_PRIORITY_LABELS,
  'ocr-online:autoMode': {
    off: '关闭',
    preview: '预览时',
    cached: '缓存时',
    received: '收到时',
  } satisfies Record<AppSettings['ocr']['autoMode'], string>,
  'mail:image-display': {
    manual: '手动显示',
    inline: '仅内嵌',
    all: '全部显示',
  } satisfies Record<MailImageDisplayMode, string>,
  'recall-scope:method': {
    off: '关闭',
    weq: '仅在 WeQ 中保留',
    proxy: '在 WeQ 和本机 QQ 中保留（代理拦截）',
    database: '在 WeQ 和本机 QQ 中保留（数据库触发器拦截）',
  } satisfies Record<'off' | AntiRecallMethod, string>,
  'recall-scope:scope': {
    selected: '指定会话',
    all: '全部会话',
  } satisfies Record<AntiRecallConfig['mode'], string>,
};

const selections = new Set([
  'typing:selection',
  'recall-scope:targets',
  'recall-scope:notify-targets',
  'ocr-online:autoReceivedTargets',
]);

function isReasoningEffortField(id: string): boolean {
  if (id === 'vision-analysis:vision-effort') return true;
  const key = id.split(':').at(-1) ?? '';
  return key === 'reasoningEffort' || key.endsWith('ReasoningEffort');
}

function formatReasoningEffort(value: string): string {
  if (!value) return '跟随模型';
  return thinkingLevelLabel(value);
}

function notificationMethod(value: NotificationEvents[keyof NotificationEvents]): string {
  const method = notificationMethodOf(value);
  return NOTIFICATION_METHODS.find((option) => option.value === method)!.label;
}

export function describeLogPruneImpact({ expiredFiles, capacityFiles }: LogPrunePreview): string {
  const details = [];
  if (expiredFiles) details.push(`${expiredFiles} 份超过保存时长`);
  if (capacityFiles) details.push(`${capacityFiles} 份超出容量上限`);
  return `恢复应用日志的默认保存策略后，预计删除 ${expiredFiles + capacityFiles} 份日志（${details.join('、')}）。删除后无法恢复。`;
}

function enhancementPackLabel(id: string): string {
  return Object.hasOwn(ENHANCEMENT_PACK_LABELS, id)
    ? ENHANCEMENT_PACK_LABELS[id as keyof typeof ENHANCEMENT_PACK_LABELS]
    : id;
}

export function formatResetModalTitle(label: string): string {
  const leading = /^[A-Za-z0-9]/.test(label) ? ' ' : '';
  const trailing = /[A-Za-z0-9]$/.test(label) ? ' ' : '';
  return `恢复${leading}${label}${trailing}默认设置？`;
}

function diffObjectFields(
  currentValue: unknown,
  defaultValue: unknown,
  fields: ReadonlyArray<readonly [string, string]>,
  format: (key: string, value: unknown) => string,
  emptyText: string,
): ResetPreviewLine[] {
  const current = (currentValue && typeof currentValue === 'object' ? currentValue : {}) as Record<
    string,
    unknown
  >;
  const defaults = (defaultValue && typeof defaultValue === 'object' ? defaultValue : {}) as Record<
    string,
    unknown
  >;
  const lines = fields
    .filter(
      ([key]) =>
        (current[key] !== undefined || defaults[key] !== undefined) &&
        JSON.stringify(current[key]) !== JSON.stringify(defaults[key]),
    )
    .map(([key, label]) => ({
      label,
      text: `${format(key, current[key])} → ${format(key, defaults[key])}`,
    }));
  return lines.length ? lines : [{ label: '已是默认', text: emptyText }];
}

/** 只显示产品用语，不把未知配置序列化后交给用户阅读。 */
export function formatResetValue(value: unknown, id = ''): string {
  if (MESSAGE_META_RESET_IDS.has(id)) {
    const normalized = value === false ? 'off' : value === true ? 'always' : value;
    const table = RESET_ENUM_VALUE_LABELS[id]!;
    if (typeof normalized === 'string' && Object.hasOwn(table, normalized))
      return table[normalized]!;
  }
  if (typeof value === 'string' && Object.hasOwn(RESET_ENUM_VALUE_LABELS, id)) {
    const table = RESET_ENUM_VALUE_LABELS[id]!;
    if (Object.hasOwn(table, value)) return table[value]!;
    return value;
  }
  if (id === 'attach:qqCapabilityMode' && isQqCapabilityMode(value))
    return QQ_CAPABILITY_MODE_LABELS[value];
  if (id === 'startup-system:autostart' && value === 'requiresApproval') return '等待系统批准';
  if (id === 'onebot:config' && typeof value === 'number') return `${value} 个启用的连接`;
  if (selections.has(id) && Array.isArray(value))
    return value.length ? `已选择 ${value.length} 个会话` : '未选择会话';
  if (isReasoningEffortField(id) && typeof value === 'string') return formatReasoningEffort(value);
  if (value === undefined) return '当前状态未知';
  if (id === 'group-events-comic:comicStyle' && isComicStyleId(value))
    return comicStyleLabel(value);
  if (id === 'group-events-comic:comicImageSize' && isComicImageSize(value))
    return COMIC_IMAGE_SIZE_LABELS[value].label;
  if (id === 'damage-reminder:suppressDbDamageReminder' && typeof value === 'boolean')
    return value ? '不再提醒' : '显示提醒';
  if (value === true) return '开启';
  if (value === false) return '关闭';
  if (value === '' || value === null) {
    if (id === 'theme-accent:accent') return '预设主题色';
    if (id === 'api-default:model') return '未设置默认聊天模型';
    if (id === 'api-default:vision-model') return '未设置默认视觉模型';
    if (id === 'api-default:embedding-model') return '未设置默认向量模型';
    if (id === 'api-default:image-model') return '未设置默认生图模型';
    if (id === 'group-events-model:imageProviderRef') return '使用默认生图模型';
    if (id.endsWith('ProviderRef') || id.endsWith(':providerRef')) return '使用默认聊天模型';
    if (id === 'auto-enter:account') return '不自动进入账号';
    if (id === 'call-directory:dir') return 'WeQ 默认录音目录';
    if (id === 'file-saving:dir') return '未设置';
    if (id === 'external-chatpic:dir') return '未选择目录';
    if (id === 'rkey:enabled' || id === 'sse-targets:enabled') return '未启用';
    return '默认／未设置';
  }
  if (id === 'enhancement-updates:autoUpdatePacks' && Array.isArray(value))
    return value.length
      ? value
          .map((entry) =>
            typeof entry === 'string' ? enhancementPackLabel(entry) : formatResetValue(entry),
          )
          .join('、')
      : '全部关闭';
  if (Array.isArray(value))
    return value.length
      ? value
          .map((entry) => (typeof entry === 'string' ? entry : formatResetValue(entry)))
          .join('、')
      : '空列表';
  if (typeof value === 'object') {
    const data = value as Record<string, unknown>;
    if (id.startsWith('notification-scopes:')) {
      const mode = NOTIFICATION_SCOPE_OPTIONS.find((option) => option.value === data.mode);
      const scope =
        mode?.value === 'selected'
          ? `${mode.label}（${data.count} 个）`
          : (mode?.label ?? '默认范围');
      return typeof data.overrides === 'number' && data.overrides > 0
        ? `${scope}，有 ${data.overrides} 个会话单独设置`
        : scope;
    }
    if (typeof data.banner === 'boolean' && typeof data.system === 'boolean')
      return notificationMethod({ banner: data.banner, system: data.system });
    if ('windowSeconds' in data && 'maxPages' in data)
      return `${data.windowSeconds} 秒内最多 ${data.maxPages} 页`;
    if ('debounceMs' in data)
      return `合并等待 ${data.debounceMs} 毫秒，批量推送阈值 ${data.massThreshold} 条`;
    if ('enabled' in data && 'screenshot' in data)
      return `链接预览：${formatResetValue(data.enabled)}；联网补全：${formatResetValue(data.autoFetch)}；网页截图：${formatResetValue(data.screenshot)}`;
    if (data.useDefault)
      return id === 'group-events-model:imageProviderRef' ? '使用默认生图模型' : '使用默认聊天模型';
    if (typeof data.model === 'string')
      return (
        data.model ||
        (id === 'group-events-model:imageProviderRef' ? '使用默认生图模型' : '使用默认聊天模型')
      );
    if (typeof data.name === 'string') return data.name;
    if (typeof data.uin === 'string') return `QQ ${data.uin}`;
    return '自定义配置';
  }
  if (typeof value === 'number') {
    if (id === 'qzone-public-refresh:qzonePublicRefreshCooldownMinutes' && value === 0)
      return '不冷却';
    if (id === 'logs:logRetentionDays' && value === 0) return '不限时长';
    if (
      (id === 'chat-image-preview:autoDownloadPreviewOriginalMaxMiB' ||
        id === 'data-saver:dataSaverPreviewOriginalMaxMiB') &&
      value === 0
    )
      return '不限大小';
    if (id === 'logs:logCapacityMiB') return historyCapacityLabel(value);
    if (id === 'app-lock:autoLockMinutes' && value === 0) return '不自动锁定';
    if (id === 'update:interval' && value === -1) return '不自动检查';
    if (id.startsWith('toast:') && value === -1) return '不自动关闭';
    if (id === 'suggestion-cache:suggestionExpiryMinutes') {
      if (value === -1) return '永不过期';
      if (value === 0) return '立即过期';
    }
    const key = id.split(':').at(-1) ?? '';
    if (/Seconds$/.test(key) || id === 'toast:successSeconds' || id === 'toast:failureSeconds')
      return `${value} 秒`;
    if (/Minutes$/.test(key) || id === 'update:interval' || id === 'mail:poll-interval')
      return `${value} 分钟`;
    if (/Hours$/.test(key)) return `${value} 小时`;
    if (/Days$/.test(key)) return `${value} 天`;
    if (/MiB$/.test(key)) return `${value} MiB`;
  }
  if (typeof value === 'string' && (id === 'rkey:enabled' || id === 'sse-targets:enabled'))
    return '已启用一个目标';
  return String(value);
}

export interface ResetPreviewLine {
  label: string;
  text: string;
}
export function describeSettingsReset(
  item: SettingsResetItem,
  afterLabel = '恢复后',
): ResetPreviewLine[] {
  if (item.id === 'notification-events:notificationEvents') {
    const current = item.current as NotificationEvents;
    const defaults = item.defaultValue as NotificationEvents;
    const lines = NOTIFICATION_EVENTS.filter(
      (event) => notificationMethodOf(current[event]) !== notificationMethodOf(defaults[event]),
    ).map((event) => ({
      label: NOTIFICATION_LABELS[event],
      text: `${notificationMethod(current[event])} → ${notificationMethod(defaults[event])}`,
    }));
    return lines.length ? lines : [{ label: '已是默认', text: '所有事件的通知方式均为默认设置' }];
  }
  if (item.id === 'home:home') {
    const current = item.current as Record<string, unknown>;
    const defaults = item.defaultValue as Record<string, unknown>;
    const fields = {
      showHome: '显示主页',
      preferQqShow: '优先展示 QQ 秀',
      showTags: '个性标签',
      showGreeting: '问候语',
      showHitokoto: '一言',
      showOnThisDay: '那年今日',
      blockedWords: '一言屏蔽词',
    };
    const format = (value: unknown) =>
      Array.isArray(value)
        ? value.length
          ? `${value.length} 个屏蔽词`
          : '无屏蔽词'
        : formatResetValue(value);
    const lines = Object.entries(fields)
      .filter(([key]) => JSON.stringify(current[key]) !== JSON.stringify(defaults[key]))
      .map(([key, label]) => ({
        label,
        text: `${format(current[key])} → ${format(defaults[key])}`,
      }));
    return lines.length ? lines : [{ label: '已是默认', text: '主页设置均为默认值' }];
  }
  if (item.id === 'main-navigation-layout:mainNavigationLayout') {
    const taskLabels: Record<string, string> = {
      'menu-expanded': '菜单内展开卡片',
      'menu-entry': '菜单工具入口',
      hidden: '隐藏',
    };
    const formatLayout = (value?: {
      top?: string[];
      bottom?: string[];
      menu?: string[];
      hidden?: string[];
      tasksPlacement?: string;
    }) =>
      `置顶 ${value?.top?.length ?? 0}、置底 ${value?.bottom?.length ?? 0}、菜单 ${value?.menu?.length ?? 0}、隐藏 ${value?.hidden?.length ?? 0}（任务：${taskLabels[value?.tasksPlacement ?? 'menu-entry'] ?? '菜单工具入口'}）`;
    return [
      {
        label: item.label,
        text: `${formatLayout(item.current as Record<string, never>)} → ${formatLayout(item.defaultValue as Record<string, never>)}`,
      },
    ];
  }
  if (item.id === 'assistant-config:config') {
    const current = item.current as Record<string, unknown>;
    const defaults = item.defaultValue as Record<string, unknown>;
    const fields = {
      model: '默认聊天模型',
      reasoningEffort: '默认思考强度',
      localLightweight: '本地模型轻量模式',
      permissionMode: '运行模式',
      customPrompt: '额外提示词',
      sendMode: '运行中默认发送方式',
    };
    const format = (key: string, value: unknown) => {
      if (key === 'customPrompt') return value ? '已配置' : '未设置';
      if (key === 'model' && (value === null || value === '')) return '使用默认聊天模型';
      if (key === 'reasoningEffort' && typeof value === 'string')
        return formatReasoningEffort(value);
      if (
        key === 'permissionMode' &&
        typeof value === 'string' &&
        Object.hasOwn(ASSISTANT_PERMISSION_LABELS, value)
      )
        return ASSISTANT_PERMISSION_LABELS[value as keyof typeof ASSISTANT_PERMISSION_LABELS];
      if (
        key === 'sendMode' &&
        typeof value === 'string' &&
        Object.hasOwn(ASSISTANT_SEND_MODE_LABELS, value)
      )
        return ASSISTANT_SEND_MODE_LABELS[value as keyof typeof ASSISTANT_SEND_MODE_LABELS];
      return formatResetValue(value);
    };
    const lines = Object.entries(fields)
      .filter(([key]) => JSON.stringify(current[key]) !== JSON.stringify(defaults[key]))
      .map(([key, label]) => ({
        label,
        text: `${format(key, current[key])} → ${format(key, defaults[key])}`,
      }));
    return lines.length ? lines : [{ label: '已是默认', text: '助手生成与执行设置均为默认值' }];
  }
  if (item.id === 'data-saver:preferences') {
    const current = item.current as Record<string, unknown>;
    const next = item.defaultValue as Record<string, unknown>;
    const names = {
      dataSaverMode: '省流量模式',
      dataSaverOnMetered: '使用流量时自动启用',
      dataSaverImageLoading: '聊天图片自动加载',
      dataSaverPreviewOriginal: '预览时自动获取原图',
      dataSaverPreviewOriginalMaxMiB: '预览原图大小上限',
      dataSaverAvatars: '自动加载未缓存的头像',
      dataSaverEmoji: '自动下载表情图片',
      dataSaverDress: '自动下载个性装扮',
      dataSaverVideoCovers: '自动加载视频封面',
      dataSaverPrefetch: '预加载屏幕外媒体',
      dataSaverLinkPreviews: '自动获取链接预览',
      dataSaverPauseAi: '暂停自动联网 AI',
      dataSaverPauseBatch: '暂停联网批量任务',
      dataSaverPauseLarge: '暂停大文件下载',
      dataSaverLargeMiB: '大文件暂停阈值',
      dataSaverAutoResume: '限制解除后自动继续任务',
    };
    const format = (key: string, value: unknown) => {
      if (
        key === 'dataSaverMode' &&
        typeof value === 'string' &&
        Object.hasOwn(DATA_SAVER_MODE_LABELS, value)
      )
        return DATA_SAVER_MODE_LABELS[value as keyof typeof DATA_SAVER_MODE_LABELS];
      if (
        key === 'dataSaverImageLoading' &&
        typeof value === 'string' &&
        Object.hasOwn(DATA_SAVER_IMAGE_LOADING_LABELS, value)
      )
        return DATA_SAVER_IMAGE_LOADING_LABELS[
          value as keyof typeof DATA_SAVER_IMAGE_LOADING_LABELS
        ];
      return formatResetValue(value, `data-saver:${key}`);
    };
    const lines = Object.entries(names)
      .filter(([key]) => current[key] !== next[key])
      .map(([key, label]) => ({
        label,
        text: `${format(key, current[key])} → ${format(key, next[key])}`,
      }));
    return lines.length ? lines : [{ label: '已是默认', text: '省流量模式与行为均为默认设置' }];
  }
  if (item.id === 'contact-card:contactCard') {
    const current = normalizeContactCard(item.current);
    const next = normalizeContactCard(item.defaultValue);
    const lines: ResetPreviewLine[] = [];
    const fields = [...CONTACT_CARD_FIELDS, ...CONTACT_GROUP_FIELDS];
    for (const [enabled, label] of [
      [true, '将显示'],
      [false, '将隐藏'],
    ] as const) {
      const changed = fields.filter(
        ([key]) => current.visible[key] !== next.visible[key] && next.visible[key] === enabled,
      );
      if (changed.length) lines.push({ label, text: changed.map(([, name]) => name).join('、') });
    }
    const fieldLabels = new Map<string, string>(fields.map(([key, label]) => [key, label]));
    for (const section of CONTACT_CARD_SECTIONS) {
      const before = current.order.filter((key) => contactCardFieldGroup(key) === section.key);
      const after = next.order.filter((key) => contactCardFieldGroup(key) === section.key);
      if (before.some((key, index) => key !== after[index]))
        lines.push({
          label: `${section.title}顺序`,
          text: after.map((key) => fieldLabels.get(key)).join(' → '),
        });
    }
    if (current.groupOrder.some((key, index) => key !== next.groupOrder[index]))
      lines.push({
        label: '群内资料顺序',
        text: next.groupOrder.map((key) => fieldLabels.get(key)).join(' → '),
      });
    return lines.length ? lines : [{ label: '已是默认', text: '字段显示与排列顺序均为默认设置' }];
  }
  if (item.id === 'ai-privacy-policy:aiPrivacy') {
    const defaults = normalizeAiPrivacySettings(
      item.defaultValue && typeof item.defaultValue === 'object' ? item.defaultValue : undefined,
      DEFAULT_AI_PRIVACY_SETTINGS,
    );
    const current = normalizeAiPrivacySettings(
      item.current && typeof item.current === 'object' ? item.current : undefined,
      defaults,
    );
    return diffObjectFields(
      current,
      defaults,
      [
        ['groupNamePriority', '群聊称呼优先'],
        ['allowRemarkInSuggestions', '推荐回复使用备注'],
        ['allowRemarkInGroupEvents', '群聊事件与漫画使用备注'],
        ['comicDefaultAnonymous', '生成漫画默认匿名'],
        ['anonymizeGroupEvents', '整理群聊事件时替换称呼'],
      ],
      (key, value) =>
        key === 'groupNamePriority'
          ? value === 'nickname'
            ? 'QQ 昵称优先'
            : '群名片优先'
          : formatResetValue(value),
      '称呼与匿名策略均为默认设置',
    );
  }
  if (item.id === 'message-content:linkPreview') {
    return diffObjectFields(
      item.current,
      item.defaultValue,
      [
        ['enabled', '链接预览卡片'],
        ['autoFetch', '自动联网补全链接预览'],
        ['screenshot', '无封面时网页截图'],
      ],
      (_key, value) => formatResetValue(value),
      '链接预览设置均为默认设置',
    );
  }
  if (item.id === 'qzone-pagination:qzonePagination') {
    return diffObjectFields(
      item.current,
      item.defaultValue,
      [
        ['windowSeconds', '翻页时间窗口'],
        ['maxPages', '最多翻页数'],
      ],
      (key, value) =>
        typeof value === 'number'
          ? key === 'windowSeconds'
            ? `${value} 秒`
            : `${value} 页`
          : formatResetValue(value),
      '在线翻页限速均为默认设置',
    );
  }
  if (item.id === 'sse-tuning:tuning') {
    return diffObjectFields(
      item.current,
      item.defaultValue,
      [
        ['debounceMs', '防抖时长'],
        ['massThreshold', '大量消息阈值'],
      ],
      (key, value) =>
        typeof value === 'number'
          ? key === 'debounceMs'
            ? `${value} 毫秒`
            : `${value} 条`
          : formatResetValue(value),
      'SSE 推送调优参数均为默认设置',
    );
  }
  if (item.id === 'enhancement-updates:autoUpdatePacks') {
    const current = Array.isArray(item.current)
      ? item.current.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const defaults = Array.isArray(item.defaultValue)
      ? item.defaultValue.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const currentSet = new Set(current);
    const defaultSet = new Set(defaults);
    const enable = [...new Set(defaults.filter((id) => !currentSet.has(id)))];
    const disable = [...new Set(current.filter((id) => !defaultSet.has(id)))];
    const lines: ResetPreviewLine[] = [];
    if (enable.length)
      lines.push({ label: '将开启', text: enable.map(enhancementPackLabel).join('、') });
    if (disable.length)
      lines.push({ label: '将关闭', text: disable.map(enhancementPackLabel).join('、') });
    if (lines.length) return lines;
    if (JSON.stringify(current) === JSON.stringify(defaults))
      return [{ label: '已是默认', text: '各增强包的自动更新均为默认设置' }];
  }
  const after = formatResetValue(item.defaultValue, item.id);
  return JSON.stringify(item.current) === JSON.stringify(item.defaultValue)
    ? [{ label: '已是默认', text: after }]
    : [
        { label: '当前', text: formatResetValue(item.current, item.id) },
        { label: afterLabel, text: after },
      ];
}
