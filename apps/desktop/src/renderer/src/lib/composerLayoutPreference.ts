import type { PreferenceKey } from '@weq/service/client-preferences';
import { preferenceValue, usePreferenceValue } from './clientPreferences';

export type ComposerLayout = 'classic' | 'compact';

export const DEFAULT_COMPOSER_LAYOUT: ComposerLayout = 'classic';

// 与 schema-settings 共享的偏好 key 契约（合入 client_preferences.ts 后直接无缝接轨）。
const COMPOSER_LAYOUT_PREFERENCE_KEY = 'composerLayout' as unknown as PreferenceKey;

export function normalizeComposerLayout(value: unknown): ComposerLayout {
  return value === 'compact' ? 'compact' : DEFAULT_COMPOSER_LAYOUT;
}

export function composerLayoutPreference(): ComposerLayout {
  return normalizeComposerLayout(
    preferenceValue(COMPOSER_LAYOUT_PREFERENCE_KEY, DEFAULT_COMPOSER_LAYOUT as never),
  );
}

export function useComposerLayoutPreference(): ComposerLayout {
  return normalizeComposerLayout(
    usePreferenceValue(COMPOSER_LAYOUT_PREFERENCE_KEY, DEFAULT_COMPOSER_LAYOUT as never),
  );
}
