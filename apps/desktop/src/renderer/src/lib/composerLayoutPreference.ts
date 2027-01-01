import {
  COMPOSER_LAYOUTS,
  preferenceDefaults,
  type ComposerLayout,
} from '@weq/service/client-preferences';
import { preferenceValue, usePreferenceValue } from './clientPreferences';

export type { ComposerLayout };

export const DEFAULT_COMPOSER_LAYOUT: ComposerLayout = preferenceDefaults.composerLayout;

export function normalizeComposerLayout(value: unknown): ComposerLayout {
  return typeof value === 'string' && (COMPOSER_LAYOUTS as readonly string[]).includes(value)
    ? (value as ComposerLayout)
    : DEFAULT_COMPOSER_LAYOUT;
}

export function composerLayoutPreference(): ComposerLayout {
  return normalizeComposerLayout(preferenceValue('composerLayout', DEFAULT_COMPOSER_LAYOUT));
}

export function useComposerLayoutPreference(): ComposerLayout {
  return normalizeComposerLayout(usePreferenceValue('composerLayout', DEFAULT_COMPOSER_LAYOUT));
}
