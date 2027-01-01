import { useShallow } from 'zustand/react/shallow';
import type { PreferenceKey } from '@weq/service/client-preferences';
import { preferenceValue, useClientPreferences } from './clientPreferences';

export type BubbleSenderNamePlacement = 'outside' | 'inside';
export type MessageTimePlacement = 'outside' | 'inside';
export type BubbleAvatarScope = 'all' | 'others' | 'group-others';
export type BubbleAvatarAlign = 'top' | 'bottom';
export type QuoteBlockStyle = 'standard' | 'accent-bar';
export type ReactionPlacement = 'outside' | 'inside';

export interface BubbleLayoutPreferenceValues {
  bubbleSenderNamePlacement: BubbleSenderNamePlacement;
  coloredGroupSenderName: boolean;
  messageTimePlacement: MessageTimePlacement;
  bubbleAvatarScope: BubbleAvatarScope;
  bubbleAvatarAlign: BubbleAvatarAlign;
  quoteBlockStyle: QuoteBlockStyle;
  reactionPlacement: ReactionPlacement;
}

export type BubbleLayoutPreferenceKey = keyof BubbleLayoutPreferenceValues;

export const BUBBLE_LAYOUT_PREFERENCE_DEFAULTS: Readonly<BubbleLayoutPreferenceValues> = {
  bubbleSenderNamePlacement: 'outside',
  coloredGroupSenderName: false,
  messageTimePlacement: 'outside',
  bubbleAvatarScope: 'all',
  bubbleAvatarAlign: 'top',
  quoteBlockStyle: 'standard',
  reactionPlacement: 'outside',
};

function normalizeBubbleLayoutPreference<K extends BubbleLayoutPreferenceKey>(
  key: K,
  raw: unknown,
): BubbleLayoutPreferenceValues[K] {
  switch (key) {
    case 'bubbleSenderNamePlacement':
      return (raw === 'inside' ? 'inside' : 'outside') as BubbleLayoutPreferenceValues[K];
    case 'coloredGroupSenderName':
      return (typeof raw === 'boolean' ? raw : false) as BubbleLayoutPreferenceValues[K];
    case 'messageTimePlacement':
      return (raw === 'inside' ? 'inside' : 'outside') as BubbleLayoutPreferenceValues[K];
    case 'bubbleAvatarScope':
      return (
        raw === 'others' || raw === 'group-others' ? raw : 'all'
      ) as BubbleLayoutPreferenceValues[K];
    case 'bubbleAvatarAlign':
      return (raw === 'bottom' ? 'bottom' : 'top') as BubbleLayoutPreferenceValues[K];
    case 'quoteBlockStyle':
      return (raw === 'accent-bar' ? 'accent-bar' : 'standard') as BubbleLayoutPreferenceValues[K];
    case 'reactionPlacement':
      return (raw === 'inside' ? 'inside' : 'outside') as BubbleLayoutPreferenceValues[K];
  }
}

/**
 * 读取单个气泡排布偏好（兼容并行分支尚未合入新 key 的场景，缺失或非法值回退默认值）。
 */
export function bubbleLayoutPreferenceValue<K extends BubbleLayoutPreferenceKey>(
  key: K,
): BubbleLayoutPreferenceValues[K] {
  const fallback = BUBBLE_LAYOUT_PREFERENCE_DEFAULTS[key];
  const raw = preferenceValue(key as unknown as PreferenceKey, fallback as never);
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
