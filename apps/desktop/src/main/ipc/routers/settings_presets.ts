import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod/v3';
import type {
  AppSettings,
  AppSettingsPatch,
  GroupEventsConfig,
  IntentSenseConfig,
} from '@weq/service';
import { SETTINGS_FIELDS } from '@weq/service/settings-catalog';
import {
  displayPreferenceKeys,
  preferenceDefaults,
  readingPositionJumpModeFallback,
  type PreferenceKey,
  type PreferencePatch,
  type PreferenceValues,
} from '@weq/service/client-preferences';
import {
  MAIN_NAVIGATION_PRESET_LAYOUTS,
  isMainNavigationLayoutEqual,
  isMainNavigationVisible,
  normalizeMainNavigationLayout,
} from '@weq/service/main-navigation';
import { CONTACT_CARD_FIELDS, CONTACT_GROUP_FIELDS } from '@weq/service/contact-card';
import {
  DEFAULT_NOTIFICATION_EVENTS,
  FRIENDLY_NOTIFICATION_EVENTS,
  NOTIFICATION_LABELS,
  PRESET_NOTIFICATION_EVENTS,
  type NotificationEventOverrides,
} from '@weq/service/notification-settings';
import {
  normalizeSharedGroupEventsPreferences,
  normalizeSharedIntentPreferences,
} from '@weq/service/shared-preferences';
import {
  SETTINGS_PRESETS,
  type SettingsPresetId,
  type SettingsPresetOptionalGroup,
  type SettingsPresetTier,
} from '../../../shared/settings_presets';
import type { SettingsResetItem } from '../../../shared/settings_reset';
import { normalizeHex } from '../../../shared/theme_colors';
import { requireBootstrap } from '../../context/app_context';
import { procedure } from '../trpc';

export interface SettingsPresetItem extends SettingsResetItem {
  tier: SettingsPresetTier;
  optionalGroup?: SettingsPresetOptionalGroup;
}

type PresetRecord<T> = { [K in keyof T]?: Record<SettingsPresetId, T[K]> };

const DISPLAY_PREF_SET = new Set<string>(displayPreferenceKeys);

// 核心项目（core）：决定预设本质，presetMatch 仅校验核心项目。
// 默认全局配置（DEFAULT_APP_SETTINGS / preferenceDefaults / DEFAULT_HOME_SETTINGS / DEFAULT_CONTACT_CARD）
// 始终与「实用平衡（balanced）」保持 0 差异同步（由 settings_scoped_reset.test.ts 强制核验）。
const coreAppValues = {
  startupPage: { balanced: 'home', qq: 'messages', tg: 'messages', dense: 'home' },
  showContactUnreadCount: { balanced: true, qq: false, tg: false, dense: true },
  showAvatarPendant: { balanced: true, qq: false, tg: false, dense: true },
  showMessageBubble: { balanced: true, qq: false, tg: false, dense: true },
  showMessageFont: { balanced: true, qq: false, tg: false, dense: true },
  showChatQqShow: { balanced: true, qq: false, tg: false, dense: true },
  showMessageTime: { balanced: 'always', qq: 'off', tg: 'always', dense: 'always' },
  showMessageDevice: { balanced: 'hover', qq: 'off', tg: 'off', dense: 'always' },
  showMessageSeq: { balanced: 'hover', qq: 'off', tg: 'off', dense: 'always' },
  showMessageRoaming: { balanced: 'hover', qq: 'off', tg: 'off', dense: 'always' },
  defaultMessageFont: { balanced: 'account', qq: 'plain', tg: 'plain', dense: 'account' },
} as const satisfies PresetRecord<AppSettings>;

const coreClientValues = {
  componentStyle: { balanced: 'yunli', qq: 'qqnt', tg: 'telegram', dense: 'yunli' },
  density: { balanced: 'comfortable', qq: 'comfortable', tg: 'comfortable', dense: 'compact' },
  mainNavigationLayout: MAIN_NAVIGATION_PRESET_LAYOUTS,
  showGlobalSearch: { balanced: true, qq: true, tg: true, dense: true },
  groupConsecutiveMessages: { balanced: true, qq: false, tg: true, dense: true },
  stickyMessageAvatar: { balanced: true, qq: false, tg: true, dense: true },
  bubbleSenderNamePlacement: {
    balanced: 'outside',
    qq: 'outside',
    tg: 'inside',
    dense: 'outside',
  },
  coloredGroupSenderName: { balanced: false, qq: false, tg: true, dense: false },
  messageTimePlacement: { balanced: 'outside', qq: 'outside', tg: 'inside', dense: 'outside' },
  bubbleAvatarScope: { balanced: 'all', qq: 'all', tg: 'group-others', dense: 'all' },
  bubbleAvatarAlign: { balanced: 'top', qq: 'top', tg: 'bottom', dense: 'top' },
  quoteBlockStyle: {
    balanced: 'standard',
    qq: 'standard',
    tg: 'accent-bar',
    dense: 'standard',
  },
  reactionPlacement: { balanced: 'outside', qq: 'outside', tg: 'inside', dense: 'outside' },
  composerLayout: { balanced: 'classic', qq: 'classic', tg: 'compact', dense: 'classic' },
  collapseConsecutiveGrayTips: { balanced: true, qq: false, tg: true, dense: true },
  showMessageTimeSeconds: { balanced: false, qq: false, tg: false, dense: true },
  showGroupMemberLevel: { balanced: true, qq: true, tg: false, dense: true },
  showGroupMemberTitle: { balanced: true, qq: true, tg: false, dense: true },
  multiImageLayout: { balanced: 'grid', qq: 'sequence', tg: 'grid', dense: 'grid' },
  collapseLongMessages: { balanced: true, qq: false, tg: false, dense: false },
  showUnreadDivider: { balanced: true, qq: false, tg: true, dense: true },
  readingPositionJumpMode: { balanced: 'entry', qq: 'off', tg: 'entry', dense: 'entry' },
  showInteractionBadge: { balanced: true, qq: false, tg: false, dense: true },
  showTypingBadge: { balanced: true, qq: false, tg: true, dense: true },
  showReactionEvents: { balanced: true, qq: false, tg: false, dense: true },
  showInputStatusEvents: { balanced: 'unsent', qq: 'off', tg: 'off', dense: 'all' },
} as const satisfies PresetRecord<PreferenceValues>;

const coreHomeOnThisDay: Record<SettingsPresetId, boolean> = {
  balanced: true,
  qq: false,
  tg: false,
  dense: true,
};

const coreContactCardAllVisible: Record<SettingsPresetId, boolean> = {
  balanced: true,
  qq: false,
  tg: false,
  dense: true,
};

// 可选一键覆盖项目（optional）：不参与 presetMatch 灭灯，应用预设时由用户在弹窗按需勾选。
const optionalClientValues: {
  [K in keyof PreferenceValues]?: {
    group: SettingsPresetOptionalGroup;
    values: Record<SettingsPresetId, PreferenceValues[K]>;
  };
} = {
  accent: {
    group: 'appearance',
    values: {
      balanced: SETTINGS_PRESETS.balanced.accent,
      qq: SETTINGS_PRESETS.qq.accent,
      tg: SETTINGS_PRESETS.tg.accent,
      dense: SETTINGS_PRESETS.dense.accent,
    },
  },
  background: {
    group: 'appearance',
    values: { balanced: 'dots', qq: 'plain', tg: 'telegram', dense: 'dots' },
  },
  showMessageHoverActions: {
    group: 'interaction',
    values: { balanced: true, qq: true, tg: true, dense: true },
  },
  keepConversationPositionOnHover: {
    group: 'interaction',
    values: { balanced: true, qq: false, tg: true, dense: true },
  },
  closeConversationOutsideView: {
    group: 'interaction',
    values: { balanced: false, qq: true, tg: false, dense: false },
  },
  autoFetchMissingContext: {
    group: 'interaction',
    values: { balanced: true, qq: false, tg: true, dense: true },
  },
  autoMentionOnQuote: {
    group: 'interaction',
    values: { balanced: false, qq: true, tg: false, dense: false },
  },
  sendBareReply: {
    group: 'interaction',
    values: { balanced: true, qq: false, tg: false, dense: true },
  },
  slashEmojiAutoReplace: {
    group: 'interaction',
    values: { balanced: false, qq: false, tg: false, dense: false },
  },
  stickerClickModeWide: {
    group: 'interaction',
    values: { balanced: 'smart', qq: 'insert', tg: 'send', dense: 'smart' },
  },
  stickerClickModeNarrow: {
    group: 'interaction',
    values: { balanced: 'smart', qq: 'send', tg: 'send', dense: 'smart' },
  },
};

const optionalIntentValues = {
  enabled: { balanced: true, qq: false, tg: false, dense: true },
  persistentDisplay: { balanced: true, qq: false, tg: false, dense: true },
  profileEnabled: { balanced: true, qq: false, tg: false, dense: true },
  suggestionsEnabled: { balanced: true, qq: false, tg: false, dense: true },
} as const satisfies PresetRecord<IntentSenseConfig>;

const optionalAiEnabled: Record<SettingsPresetId, boolean> = {
  balanced: true,
  qq: false,
  tg: false,
  dense: true,
};

const optionalAutoTranscribe: Record<SettingsPresetId, boolean> = {
  balanced: true,
  qq: false,
  tg: false,
  dense: true,
};

const optionalAutoOcr: Record<SettingsPresetId, 'cached' | 'off'> = {
  balanced: 'cached',
  qq: 'off',
  tg: 'off',
  dense: 'cached',
};

const optionalNotificationStyle: Record<SettingsPresetId, 'full' | 'quiet'> = {
  balanced: 'full',
  qq: 'quiet',
  tg: 'quiet',
  dense: 'full',
};

const contactFields = [
  'pendant',
  'friendRelationship',
  'category',
  'signatureUpdated',
  'qid',
  'uid',
  'qqShow',
  'zodiac',
  'bloodType',
  'relationshipStatus',
  'school',
  'occupation',
  'labels',
  'photos',
  'common',
  'intimacy',
  'intimacyScore',
  'relations',
  'marks',
  'energy',
  'likes',
  'sports',
  'company',
  'companyRegion',
  'companyAddress',
  'email',
  'qzoneName',
  'qzoneDescription',
  'description',
  'friendClue',
  'groupTitle',
  'groupRole',
  'leftGroup',
  'groupLevel',
  'groupHonors',
  'globalGroupLevel',
  'globalGroupPoint',
  'joinedAt',
  'groupInvitations',
  'lastSpeakAt',
  'muteUntil',
  'senderNameHistory',
  'clientHistory',
] as const satisfies readonly (keyof AppSettings['contactCard']['visible'])[];

const contactLabels = new Map(
  [...CONTACT_CARD_FIELDS, ...CONTACT_GROUP_FIELDS].map(([key, label]) => [key, label]),
);

function valuesEqual(id: string, a: unknown, b: unknown): boolean {
  if (id === 'main-navigation-layout:mainNavigationLayout') {
    return isMainNavigationLayoutEqual(
      normalizeMainNavigationLayout(a),
      normalizeMainNavigationLayout(b),
    );
  }
  return Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);
}

function planSettingsPreset(
  current: AppSettings,
  preset: SettingsPresetId,
  selectedOptionalKeys?: readonly string[],
) {
  const allowOptional = (id: string) =>
    selectedOptionalKeys === undefined || selectedOptionalKeys.includes(id);

  const coreItems: SettingsPresetItem[] = [];
  const optionalItems: SettingsPresetItem[] = [];

  function recordDiff(
    tier: SettingsPresetTier,
    id: string,
    label: string,
    before: unknown,
    after: unknown,
    optionalGroup?: SettingsPresetOptionalGroup,
  ): boolean {
    if (valuesEqual(id, before, after)) return false;
    const entry: SettingsPresetItem = {
      id,
      label,
      scope: '全局',
      current: before,
      defaultValue: after,
      tier,
      ...(optionalGroup ? { optionalGroup } : {}),
    };
    if (tier === 'core') {
      coreItems.push(entry);
      return true;
    }
    optionalItems.push(entry);
    return allowOptional(id);
  }

  const shared = current.sharedPreferences;
  const { accent, componentStyle } = shared.client ?? {};
  const effectiveClient: PreferenceValues = {
    ...preferenceDefaults,
    readingPositionJumpMode: readingPositionJumpModeFallback(
      shared.client?.showReadingPositionButton,
    ),
    ...shared.client,
    mainNavigationLayout: normalizeMainNavigationLayout(shared.client?.mainNavigationLayout, {
      legacyShowHome: current.home?.showHome,
    }),
    accent: accent === '' ? '' : (normalizeHex(accent) ?? preferenceDefaults.accent),
    componentStyle:
      componentStyle === 'minimal'
        ? 'classic'
        : (componentStyle ?? preferenceDefaults.componentStyle),
  };

  const patch: AppSettingsPatch = {};
  const clientPatch: PreferencePatch = {};

  // 1. Core app values (同步写入 displayPreferenceKeys 对应共享偏好，防止两端脱节)
  for (const key of Object.keys(coreAppValues) as (keyof typeof coreAppValues)[]) {
    const field = SETTINGS_FIELDS.find((entry) => entry.source === 'app' && entry.key === key);
    if (!field) throw new Error(`预设设置未登记：${key}`);
    const before =
      DISPLAY_PREF_SET.has(key) && shared.client && key in shared.client
        ? shared.client[key as PreferenceKey]
        : current[key];
    const next = coreAppValues[key][preset];
    if (recordDiff('core', field.id, field.label, before, next)) {
      Object.assign(patch, { [key]: next });
      if (DISPLAY_PREF_SET.has(key)) {
        Object.assign(clientPatch, { [key]: next });
      }
    }
  }

  // 2. Core client values
  for (const key of Object.keys(coreClientValues) as (keyof typeof coreClientValues)[]) {
    const field = SETTINGS_FIELDS.find((entry) => entry.source === 'client' && entry.key === key);
    if (!field) throw new Error(`预设设置未登记：${key}`);
    const next = coreClientValues[key][preset];
    if (recordDiff('core', field.id, field.label, effectiveClient[key], next)) {
      Object.assign(clientPatch, { [key]: next });
    }
  }

  // 3. Core home settings (`showOnThisDay` + 兼容同步 `showHome`)
  const targetOnThisDay = coreHomeOnThisDay[preset];
  const targetShowHome = isMainNavigationVisible(MAIN_NAVIGATION_PRESET_LAYOUTS[preset], 'home');
  const homePatch: Partial<AppSettings['home']> = {};
  if (
    recordDiff(
      'core',
      'home:showOnThisDay',
      '主页：那年今日',
      current.home.showOnThisDay,
      targetOnThisDay,
    )
  ) {
    homePatch.showOnThisDay = targetOnThisDay;
  }
  if (current.home.showHome !== targetShowHome) {
    // 随 mainNavigationLayout.hidden 中的 home 幂等同步旧 home.showHome 字段
    homePatch.showHome = targetShowHome;
  }
  if (Object.keys(homePatch).length) {
    patch.home = { ...current.home, ...homePatch };
  }

  // 4. Core contact card visibility
  const targetContactVisible = coreContactCardAllVisible[preset];
  const visible = Object.fromEntries(
    contactFields.flatMap((key) =>
      recordDiff(
        'core',
        `contact-card:${key}`,
        `名片：${contactLabels.get(key)}`,
        current.contactCard.visible[key],
        targetContactVisible,
      )
        ? [[key, targetContactVisible]]
        : [],
    ),
  );
  if (Object.keys(visible).length) patch.contactCard = { visible };

  // 5. Optional client values
  for (const key of Object.keys(optionalClientValues) as (keyof typeof optionalClientValues)[]) {
    const spec = optionalClientValues[key];
    if (!spec) continue;
    const field = SETTINGS_FIELDS.find((entry) => entry.source === 'client' && entry.key === key);
    if (!field) throw new Error(`预设设置未登记：${key}`);
    const next = spec.values[preset];
    if (recordDiff('optional', field.id, field.label, effectiveClient[key], next, spec.group)) {
      Object.assign(clientPatch, { [key]: next });
    }
  }

  // 6. Optional AI intent / groupEvents
  const effectiveIntent = normalizeSharedIntentPreferences(
    shared.intent,
    current.modelResources.intent,
  );
  const intentPatch: Partial<IntentSenseConfig> = {};
  for (const key of Object.keys(optionalIntentValues) as (keyof typeof optionalIntentValues)[]) {
    const field = SETTINGS_FIELDS.find((entry) => entry.source === 'intent' && entry.key === key);
    if (!field) throw new Error(`预设设置未登记：${key}`);
    const next = optionalIntentValues[key][preset];
    if (recordDiff('optional', field.id, field.label, effectiveIntent[key], next, 'ai')) {
      Object.assign(intentPatch, { [key]: next });
    }
  }
  const enableAi = optionalAiEnabled[preset];
  if (enableAi) {
    // 开启 AI 入口时一并钉回安全默认值，避免旧配置保留自动模式、动画或 API 画像在切换后立即消耗额度。
    const applyIntentGuard = <K extends keyof IntentSenseConfig>(
      key: K,
      next: IntentSenseConfig[K],
    ) => {
      const field = SETTINGS_FIELDS.find((entry) => entry.source === 'intent' && entry.key === key);
      if (!field) throw new Error(`预设设置未登记：${key}`);
      if (recordDiff('optional', field.id, field.label, effectiveIntent[key], next, 'ai')) {
        intentPatch[key] = next;
      }
    };
    applyIntentGuard('analysisMode', 'manual');
    applyIntentGuard('suggestionMode', 'manual');
    applyIntentGuard('profileMode', 'manual');
    applyIntentGuard('profileEngine', 'heuristic');
    applyIntentGuard('loadingAnimation', false);
    applyIntentGuard('analysisReasoningEffort', 'prefer_off');
    applyIntentGuard('suggestionReasoningEffort', 'lowest');
    applyIntentGuard('profileReasoningEffort', 'lowest');
  }

  const effectiveGroupEvents = normalizeSharedGroupEventsPreferences(shared.groupEvents);
  const groupEventsPatch: Partial<GroupEventsConfig> = {};
  const setGroupEvent = <K extends 'enabled' | 'analysisMode' | 'textReasoningEffort'>(
    id: string,
    key: K,
    next: GroupEventsConfig[K],
  ) => {
    const field = SETTINGS_FIELDS.find((entry) => entry.id === id);
    if (!field) throw new Error(`预设设置未登记：${id}`);
    if (recordDiff('optional', field.id, field.label, effectiveGroupEvents[key], next, 'ai')) {
      groupEventsPatch[key] = next;
    }
  };
  setGroupEvent('group-events-model:enabled', 'enabled', enableAi);
  if (enableAi) {
    setGroupEvent('group-events-model:analysisMode', 'analysisMode', 'manual');
    setGroupEvent('group-events-model:textReasoningEffort', 'textReasoningEffort', 'balanced');
  }

  // 7. Optional recognition (voice autoTranscribe / OCR autoMode)
  const targetTranscribe = optionalAutoTranscribe[preset];
  if (
    recordDiff(
      'optional',
      'message-content:autoTranscribe',
      '语音消息自动转文字',
      current.voiceTranscribe.autoTranscribe,
      targetTranscribe,
      'recognition',
    )
  ) {
    patch.voiceTranscribe = { autoTranscribe: targetTranscribe };
  }

  const targetAutoOcrMode = optionalAutoOcr[preset];
  if (
    recordDiff(
      'optional',
      'ocr-online:autoMode',
      '图片消息自动 OCR',
      current.ocr.autoMode,
      targetAutoOcrMode,
      'recognition',
    )
  ) {
    patch.ocr = { autoMode: targetAutoOcrMode };
  }

  // 8. Optional notification channel strategy
  const notifFull = optionalNotificationStyle[preset] === 'full';
  const notifications: NotificationEventOverrides = {};
  for (const event of PRESET_NOTIFICATION_EVENTS) {
    for (const channel of ['banner', 'system'] as const) {
      const quietTarget = FRIENDLY_NOTIFICATION_EVENTS[event][channel];
      const fullTarget = DEFAULT_NOTIFICATION_EVENTS[event][channel];
      if (quietTarget === fullTarget) continue;
      const target = notifFull ? fullTarget : quietTarget;
      const label = `${NOTIFICATION_LABELS[event]}（${channel === 'banner' ? '应用内横幅' : '系统通知'}）`;
      if (
        recordDiff(
          'optional',
          `notification-events:${event}:${channel}`,
          label,
          current.notificationEvents[event][channel],
          target,
          'notifications',
        )
      ) {
        notifications[event] = { ...notifications[event], [channel]: target };
      }
    }
  }
  if (Object.keys(notifications).length) patch.notificationEvents = notifications;

  if (Object.keys(clientPatch).length) {
    patch.sharedPreferences = { ...patch.sharedPreferences, client: clientPatch };
  }
  if (Object.keys(intentPatch).length) {
    const {
      conversationOverrides: _rules,
      suggestionOverrides: _suggestionRules,
      profileOverrides: _profileRules,
      ...legacy
    } = effectiveIntent;
    patch.sharedPreferences = {
      ...patch.sharedPreferences,
      intent: { ...(shared.intent?.featureSettingsVersion === 2 ? {} : legacy), ...intentPatch },
    };
  }
  if (Object.keys(groupEventsPatch).length) {
    patch.sharedPreferences = { ...patch.sharedPreferences, groupEvents: groupEventsPatch };
  }

  const items = [...coreItems, ...optionalItems];
  const revision = createHash('sha256')
    .update(JSON.stringify([preset, items]))
    .digest('hex');
  return { items, coreItems, optionalItems, patch, revision };
}

const presetId = z.enum(['balanced', 'qq', 'tg', 'dense']);
export const settingsPresetProcedures = {
  presetMatch: procedure.query(() => {
    const current = requireBootstrap().userConfig.getSettings();
    return (
      (Object.keys(SETTINGS_PRESETS) as SettingsPresetId[]).find(
        (preset) => !planSettingsPreset(current, preset).coreItems.length,
      ) ?? null
    );
  }),
  previewPreset: procedure.input(presetId).query(({ input }) => {
    const { items, coreItems, optionalItems, revision } = planSettingsPreset(
      requireBootstrap().userConfig.getSettings(),
      input,
    );
    return { items, coreItems, optionalItems, revision };
  }),
  applyPreset: procedure
    .input(
      z.object({
        preset: presetId,
        revision: z.string(),
        selectedOptionalKeys: z.array(z.string()).optional(),
      }),
    )
    .mutation(({ input }) => {
      requireBootstrap().userConfig.updateSettings((current) => {
        const { patch, revision } = planSettingsPreset(
          current,
          input.preset,
          input.selectedOptionalKeys,
        );
        if (input.revision !== revision)
          throw new TRPCError({
            code: 'CONFLICT',
            message: '设置已变化，请重新确认要应用的预设。',
          });
        return Object.keys(patch).length ? patch : undefined;
      });
      return true;
    }),
};
