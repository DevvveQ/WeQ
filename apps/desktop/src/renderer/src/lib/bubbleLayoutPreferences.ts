import { useShallow } from 'zustand/react/shallow';
import {
  BUBBLE_AVATAR_ALIGNS,
  BUBBLE_AVATAR_SCOPES,
  BUBBLE_SENDER_NAME_PLACEMENTS,
  MESSAGE_TIME_PLACEMENTS,
  QUOTE_BLOCK_STYLES,
  REACTION_PLACEMENTS,
  preferenceDefaults,
  type BubbleAvatarAlign,
  type BubbleAvatarScope,
  type BubbleSenderNamePlacement,
  type MessageTimePlacement,
  type PreferenceKey,
  type PreferenceValues,
  type QuoteBlockStyle,
  type ReactionPlacement,
} from '@weq/service/client-preferences';
import { preferenceValue, useClientPreferences } from './clientPreferences';

export type {
  BubbleAvatarAlign,
  BubbleAvatarScope,
  BubbleSenderNamePlacement,
  MessageTimePlacement,
  QuoteBlockStyle,
  ReactionPlacement,
};

export const BUBBLE_LAYOUT_PREFERENCE_KEYS = [
  'bubbleSenderNamePlacement',
  'coloredGroupSenderName',
  'messageTimePlacement',
  'bubbleAvatarScope',
  'bubbleAvatarAlign',
  'quoteBlockStyle',
  'reactionPlacement',
] as const satisfies readonly PreferenceKey[];

export type BubbleLayoutPreferenceKey = (typeof BUBBLE_LAYOUT_PREFERENCE_KEYS)[number];
export type BubbleLayoutPreferenceValues = Pick<PreferenceValues, BubbleLayoutPreferenceKey>;

export const BUBBLE_LAYOUT_PREFERENCE_DEFAULTS: Readonly<BubbleLayoutPreferenceValues> = {
  bubbleSenderNamePlacement: preferenceDefaults.bubbleSenderNamePlacement,
  coloredGroupSenderName: preferenceDefaults.coloredGroupSenderName,
  messageTimePlacement: preferenceDefaults.messageTimePlacement,
  bubbleAvatarScope: preferenceDefaults.bubbleAvatarScope,
  bubbleAvatarAlign: preferenceDefaults.bubbleAvatarAlign,
  quoteBlockStyle: preferenceDefaults.quoteBlockStyle,
  reactionPlacement: preferenceDefaults.reactionPlacement,
};

function isOneOf<const T extends readonly string[]>(
  options: T,
  value: unknown,
): value is T[number] {
  return typeof value === 'string' && (options as readonly string[]).includes(value);
}

function normalizeBubbleLayoutPreference<K extends BubbleLayoutPreferenceKey>(
  key: K,
  raw: unknown,
): BubbleLayoutPreferenceValues[K] {
  switch (key) {
    case 'bubbleSenderNamePlacement':
      return (
        isOneOf(BUBBLE_SENDER_NAME_PLACEMENTS, raw)
          ? raw
          : BUBBLE_LAYOUT_PREFERENCE_DEFAULTS.bubbleSenderNamePlacement
      ) as BubbleLayoutPreferenceValues[K];
    case 'coloredGroupSenderName':
      return (
        typeof raw === 'boolean' ? raw : BUBBLE_LAYOUT_PREFERENCE_DEFAULTS.coloredGroupSenderName
      ) as BubbleLayoutPreferenceValues[K];
    case 'messageTimePlacement':
      return (
        isOneOf(MESSAGE_TIME_PLACEMENTS, raw)
          ? raw
          : BUBBLE_LAYOUT_PREFERENCE_DEFAULTS.messageTimePlacement
      ) as BubbleLayoutPreferenceValues[K];
    case 'bubbleAvatarScope':
      return (
        isOneOf(BUBBLE_AVATAR_SCOPES, raw)
          ? raw
          : BUBBLE_LAYOUT_PREFERENCE_DEFAULTS.bubbleAvatarScope
      ) as BubbleLayoutPreferenceValues[K];
    case 'bubbleAvatarAlign':
      return (
        isOneOf(BUBBLE_AVATAR_ALIGNS, raw)
          ? raw
          : BUBBLE_LAYOUT_PREFERENCE_DEFAULTS.bubbleAvatarAlign
      ) as BubbleLayoutPreferenceValues[K];
    case 'quoteBlockStyle':
      return (
        isOneOf(QUOTE_BLOCK_STYLES, raw) ? raw : BUBBLE_LAYOUT_PREFERENCE_DEFAULTS.quoteBlockStyle
      ) as BubbleLayoutPreferenceValues[K];
    case 'reactionPlacement':
      return (
        isOneOf(REACTION_PLACEMENTS, raw)
          ? raw
          : BUBBLE_LAYOUT_PREFERENCE_DEFAULTS.reactionPlacement
      ) as BubbleLayoutPreferenceValues[K];
  }
}

/** 读取单个气泡排布偏好（缺失或非法值回退共享默认值）。 */
export function bubbleLayoutPreferenceValue<K extends BubbleLayoutPreferenceKey>(
  key: K,
): BubbleLayoutPreferenceValues[K] {
  const raw = preferenceValue(key, BUBBLE_LAYOUT_PREFERENCE_DEFAULTS[key]);
  return normalizeBubbleLayoutPreference(key, raw);
}

export function bubbleLayoutPreferencesSnapshot(): BubbleLayoutPreferenceValues {
  return {
    bubbleSenderNamePlacement: bubbleLayoutPreferenceValue('bubbleSenderNamePlacement'),
    coloredGroupSenderName: bubbleLayoutPreferenceValue('coloredGroupSenderName'),
    messageTimePlacement: bubbleLayoutPreferenceValue('messageTimePlacement'),
    bubbleAvatarScope: bubbleLayoutPreferenceValue('bubbleAvatarScope'),
    bubbleAvatarAlign: bubbleLayoutPreferenceValue('bubbleAvatarAlign'),
    quoteBlockStyle: bubbleLayoutPreferenceValue('quoteBlockStyle'),
    reactionPlacement: bubbleLayoutPreferenceValue('reactionPlacement'),
  };
}

/** 细粒度订阅单个气泡排布偏好，仅目标 key 变更时重渲染。 */
export function useBubbleLayoutPreference<K extends BubbleLayoutPreferenceKey>(
  key: K,
): BubbleLayoutPreferenceValues[K] {
  return useClientPreferences(() => bubbleLayoutPreferenceValue(key));
}

/** 批量订阅全部 7 项气泡排布偏好（浅比较）。 */
export function useBubbleLayoutPreferences(): BubbleLayoutPreferenceValues {
  return useClientPreferences(useShallow(bubbleLayoutPreferencesSnapshot));
}

/**
 * 判定当前消息在给定 `bubbleAvatarScope` 下是否应显示头像（同步用于气泡行、粘性头像层与滚动预览）。
 */
export function shouldShowBubbleAvatar({
  scope,
  mine,
  conversationType,
}: {
  scope: BubbleAvatarScope;
  mine: boolean;
  conversationType?: string;
}): boolean {
  if (scope === 'all') return true;
  if (mine) return false;
  if (scope === 'others') return true;
  return conversationType === 'group';
}
