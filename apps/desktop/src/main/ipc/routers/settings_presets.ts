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
  preferenceDefaults,
  readingPositionJumpModeFallback,
  type PreferenceValues,
} from '@weq/service/client-preferences';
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
import { SETTINGS_PRESETS, type SettingsPresetId } from '../../../shared/settings_presets';
import type { SettingsResetItem } from '../../../shared/settings_reset';
import { normalizeHex } from '../../../shared/theme_colors';
import { requireBootstrap } from '../../context/app_context';
import { procedure } from '../trpc';

type PresetValues<T> = { [K in keyof T]?: readonly [T[K], T[K]] };

// 预设只覆盖两套预设取值不同的设置项；默认配置与「极客」预设保持同步（单源核对见 settings_scoped_reset.test.ts）。
// 通知渠道分别复用 FRIENDLY_NOTIFICATION_EVENTS 与 DEFAULT_NOTIFICATION_EVENTS；
// 两边取值相同的项属于普通设置：修改它们不影响预设匹配，应用预设时也不改写它们。
const appValues = {
  startupPage: ['messages', 'home'],
  showContactUnreadCount: [false, true],
  showAvatarPendant: [false, true],
  showMessageFont: [false, true],
  showMessageTime: ['off', 'always'],
  showMessageDevice: ['off', 'always'],
  showMessageSeq: ['off', 'hover'],
  showMessageRoaming: ['off', 'hover'],
  defaultMessageFont: ['plain', 'account'],
} as const satisfies PresetValues<AppSettings>;
const clientValues = {
  accent: ['', '#8b5cf6'],
  background: ['plain', 'dots'],
  componentStyle: ['qqnt', 'yunli'],
  showInteractionBadge: [false, true],
  showTypingBadge: [false, true],
  groupConsecutiveMessages: [false, true],
  stickyMessageAvatar: [false, true],
  collapseConsecutiveGrayTips: [false, true],
  showReactionEvents: [false, true],
  showInputStatusEvents: ['off', 'unsent'],
  voiceTranscribeButtonMode: ['off', 'hover'],
  multiImageLayout: ['sequence', 'grid'],
  collapseLongMessages: [false, true],
  showUnreadDivider: [false, true],
  readingPositionJumpMode: ['off', 'entry'],
  keepConversationPositionOnHover: [false, true],
  closeConversationOutsideView: [true, false],
  autoFetchMissingContext: [false, true],
  autoMentionOnQuote: [true, false],
  sendBareReply: [false, true],
  slashEmojiAutoReplace: [true, false],
  stickerClickModeWide: ['insert', 'smart'],
  stickerClickModeNarrow: ['send', 'smart'],
} as const satisfies PresetValues<PreferenceValues>;
const intentValues = {
  enabled: [false, true],
  persistentDisplay: [false, true],
  profileEnabled: [false, true],
  suggestionsEnabled: [false, true],
} as const satisfies PresetValues<IntentSenseConfig>;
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

function planSettingsPreset(current: AppSettings, preset: SettingsPresetId) {
  const column = preset === 'friendly' ? 0 : 1;
  const geek = column === 1;
  const items: SettingsResetItem[] = [];
  function change(id: string, label: string, before: unknown, after: unknown) {
    if (before === after) return false;
    items.push({ id, label, scope: '全局', current: before, defaultValue: after });
    return true;
  }
  function fields<T extends object>(
    source: 'app' | 'client' | 'intent',
    values: Partial<T>,
    pairs: PresetValues<T>,
  ): Partial<T> {
    const changed: Partial<T> = {};
    for (const key of Object.keys(pairs) as (keyof T & string)[]) {
      const field = SETTINGS_FIELDS.find((entry) => entry.source === source && entry.key === key);
      if (!field) throw new Error(`预设设置未登记：${key}`);
      const next = pairs[key]![column];
      if (change(field.id, field.label, values[key], next)) changed[key] = next;
    }
    return changed;
  }
  const patch: AppSettingsPatch = fields<AppSettings>('app', current, appValues);
  const shared = current.sharedPreferences;
  const { accent, componentStyle } = shared.client ?? {};
  const client = fields<PreferenceValues>(
    'client',
    {
      ...preferenceDefaults,
      readingPositionJumpMode: readingPositionJumpModeFallback(
        shared.client?.showReadingPositionButton,
      ),
      ...shared.client,
      accent: accent === '' ? '' : (normalizeHex(accent) ?? preferenceDefaults.accent),
      componentStyle:
        componentStyle === 'minimal'
          ? 'classic'
          : (componentStyle ?? preferenceDefaults.componentStyle),
    },
    clientValues,
  );
  const effectiveIntent = normalizeSharedIntentPreferences(
    shared.intent,
    current.modelResources.intent,
  );
  const intent = fields<IntentSenseConfig>('intent', effectiveIntent, intentValues);
  if (geek) {
    // 极客预设开启 AI 入口时一并钉回安全默认值，避免旧配置保留自动模式、动画或 API 画像在切换后立即消耗额度。
    const applyIntentGuard = <K extends keyof IntentSenseConfig>(
      key: K,
      next: IntentSenseConfig[K],
    ) => {
      const field = SETTINGS_FIELDS.find((entry) => entry.source === 'intent' && entry.key === key);
      if (!field) throw new Error(`预设设置未登记：${key}`);
      if (change(field.id, field.label, effectiveIntent[key], next)) intent[key] = next;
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
  if (Object.keys(client).length) patch.sharedPreferences = { client };
  if (Object.keys(intent).length) {
    const {
      conversationOverrides: _rules,
      suggestionOverrides: _suggestionRules,
      profileOverrides: _profileRules,
      ...legacy
    } = effectiveIntent;
    patch.sharedPreferences = {
      ...patch.sharedPreferences,
      intent: { ...(shared.intent?.featureSettingsVersion === 2 ? {} : legacy), ...intent },
    };
  }
  const effectiveGroupEvents = normalizeSharedGroupEventsPreferences(shared.groupEvents);
  const groupEvents: Partial<GroupEventsConfig> = {};
  const setGroupEvent = <K extends 'enabled' | 'analysisMode' | 'textReasoningEffort'>(
    id: string,
    key: K,
    next: GroupEventsConfig[K],
  ) => {
    const field = SETTINGS_FIELDS.find((entry) => entry.id === id);
    if (!field) throw new Error(`预设设置未登记：${id}`);
    if (change(field.id, field.label, effectiveGroupEvents[key], next)) groupEvents[key] = next;
  };
  setGroupEvent('group-events-model:enabled', 'enabled', geek);
  if (geek) {
    setGroupEvent('group-events-model:analysisMode', 'analysisMode', 'manual');
    setGroupEvent('group-events-model:textReasoningEffort', 'textReasoningEffort', 'balanced');
  }
  if (Object.keys(groupEvents).length) {
    patch.sharedPreferences = { ...patch.sharedPreferences, groupEvents };
  }
  if (
    change(
      'message-content:autoTranscribe',
      '语音消息自动转文字',
      current.voiceTranscribe.autoTranscribe,
      geek,
    )
  )
    patch.voiceTranscribe = { autoTranscribe: geek };

  const targetAutoOcrMode = geek ? 'cached' : 'off';
  if (change('ocr-online:autoMode', '图片消息自动 OCR', current.ocr.autoMode, targetAutoOcrMode))
    patch.ocr = { autoMode: targetAutoOcrMode };

  const visible = Object.fromEntries(
    contactFields.flatMap((key) =>
      change(
        `contact-card:${key}`,
        `名片：${contactLabels.get(key)}`,
        current.contactCard.visible[key],
        geek,
      )
        ? [[key, geek]]
        : [],
    ),
  );
  if (Object.keys(visible).length) patch.contactCard = { visible };

  const notifications: NotificationEventOverrides = {};
  for (const event of PRESET_NOTIFICATION_EVENTS) {
    for (const channel of ['banner', 'system'] as const) {
      const targets = [
        FRIENDLY_NOTIFICATION_EVENTS[event][channel],
        DEFAULT_NOTIFICATION_EVENTS[event][channel],
      ] as const;
      // 两边同为开启的渠道是共同项，不属于预设。
      if (targets[0] === targets[1]) continue;
      const target = targets[column];
      const label = `${NOTIFICATION_LABELS[event]}（${channel === 'banner' ? '应用内横幅' : '系统通知'}）`;
      if (
        change(
          `notification-events:${event}:${channel}`,
          label,
          current.notificationEvents[event][channel],
          target,
        )
      )
        notifications[event] = { ...notifications[event], [channel]: target };
    }
  }
  if (Object.keys(notifications).length) patch.notificationEvents = notifications;
  const revision = createHash('sha256')
    .update(JSON.stringify([preset, items]))
    .digest('hex');
  return { items, patch, revision };
}

const presetId = z.enum(['geek', 'friendly']);
export const settingsPresetProcedures = {
  presetMatch: procedure.query(() => {
    const current = requireBootstrap().userConfig.getSettings();
    return (
      (Object.keys(SETTINGS_PRESETS) as SettingsPresetId[]).find(
        (preset) => !planSettingsPreset(current, preset).items.length,
      ) ?? null
    );
  }),
  previewPreset: procedure.input(presetId).query(({ input }) => {
    const { items, revision } = planSettingsPreset(
      requireBootstrap().userConfig.getSettings(),
      input,
    );
    return { items, revision };
  }),
  applyPreset: procedure
    .input(z.object({ preset: presetId, revision: z.string() }))
    .mutation(({ input }) => {
      requireBootstrap().userConfig.updateSettings((current) => {
        const { items, patch, revision } = planSettingsPreset(current, input.preset);
        if (input.revision !== revision)
          throw new TRPCError({
            code: 'CONFLICT',
            message: '设置已变化，请重新确认要应用的预设。',
          });
        return items.length ? patch : undefined;
      });
      return true;
    }),
};
