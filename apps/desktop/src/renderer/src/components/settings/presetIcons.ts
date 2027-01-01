import { LayoutGrid, MessageCircle, Send, Sparkles } from 'lucide-react';
import type { FeatureIcon } from '../../lib/featureIcons.shared';
import type { SettingsPresetId } from '../../../../shared/settings_presets';

export const SETTINGS_PRESET_ICONS = {
  balanced: Sparkles,
  qq: MessageCircle,
  tg: Send,
  dense: LayoutGrid,
} satisfies Record<SettingsPresetId, FeatureIcon>;
