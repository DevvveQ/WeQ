export const SETTINGS_PRESETS = {
  balanced: {
    label: '实用平衡',
    description: '默认配置，平衡信息展示与界面简洁',
    accent: '#8b5cf6',
  },
  qq: {
    label: '还原 QQ',
    description: '贴合 QQ NT 原生布局与消息流',
    accent: '#0099ff',
  },
  tg: {
    label: '还原 TG',
    description: '贴近 Telegram 的消息流与精简导航',
    accent: '#2aabee',
  },
  dense: {
    label: '展示最大信息量',
    description: '紧凑排布，常驻时间、序号与来源信息',
    accent: '#10b981',
  },
} as const;

export type SettingsPresetId = keyof typeof SETTINGS_PRESETS;
export type SettingsPresetTier = 'core' | 'optional';
export type SettingsPresetOptionalGroup =
  | 'appearance'
  | 'ai'
  | 'recognition'
  | 'notifications'
  | 'interaction';

export const SETTINGS_PRESET_OPTIONAL_GROUP_LABELS: Record<SettingsPresetOptionalGroup, string> = {
  appearance: '主题色与背景',
  ai: 'AI 功能入口',
  recognition: '识别与转写',
  notifications: '通知渠道策略',
  interaction: '聊天交互习惯',
};
