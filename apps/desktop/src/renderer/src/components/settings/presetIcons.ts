import { HeartHandshake, Rocket } from 'lucide-react';
import type { FeatureIcon } from '../../lib/featureIcons.shared';
import type { SettingsPresetId } from '../../../../shared/settings_presets';

export const SETTINGS_PRESET_ICONS = {
  friendly: HeartHandshake,
  geek: Rocket,
} satisfies Record<SettingsPresetId, FeatureIcon>;
