import { useState } from 'react';
import {
  VOICE_TRANSCRIBE_BUTTON_MODES,
  type VoiceTranscribeButtonMode,
} from '@weq/service/client-preferences';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import { changePreference, usePreferenceValue } from '../../lib/clientPreferences';
import { FormSelect } from '../FormSelect';
import { SegmentedControl } from '../SegmentedControl';
import { Row, Toggle } from './controls';

const voiceTranscribeButtonOptions = [
  { value: 'off', label: '关闭' },
  { value: 'hover', label: '悬停显示' },
  { value: 'always', label: '常驻显示' },
] as const satisfies readonly { value: VoiceTranscribeButtonMode; label: string }[];

export function VoiceAutoTranscribeSetting() {
  const active = useTabActive();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, { enabled: active });
  const mutation = trpc.bootstrap.setAutoTranscribeVoice.useMutation();
  const utils = trpc.useUtils();
  const [error, setError] = useState<string | null>(null);
  async function save(enabled: boolean) {
    setError(null);
    try {
      await mutation.mutateAsync({ enabled });
      await utils.bootstrap.getSettings.invalidate();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }
  const toggle = (
    <Toggle
      label="语音消息自动转文字"
      checked={settings.data?.voiceTranscribe?.autoTranscribe ?? true}
      disabled={!settings.data || mutation.isLoading}
      onChange={(enabled) => void save(enabled)}
    />
  );
  return (
    <>
      <Row settingId="auto-transcribe-voice" control={toggle} />
      {error ? <p role="alert">{error}</p> : null}
    </>
  );
}

export function VoiceTranscribeButtonSetting() {
  const compact = useMobileWebLayout();
  const raw = usePreferenceValue('voiceTranscribeButtonMode');
  const value: VoiceTranscribeButtonMode = VOICE_TRANSCRIBE_BUTTON_MODES.includes(raw)
    ? raw
    : 'hover';
  const control = compact ? (
    <FormSelect
      className="weq-set-input weq-chat-jump-select"
      aria-label="语音转文字按钮"
      value={value}
      onChange={(event) => {
        const option = voiceTranscribeButtonOptions.find(
          (entry) => entry.value === event.target.value,
        );
        if (option) void changePreference('voiceTranscribeButtonMode', option.value);
      }}
    >
      {voiceTranscribeButtonOptions.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </FormSelect>
  ) : (
    <SegmentedControl<VoiceTranscribeButtonMode>
      label="语音转文字按钮"
      options={voiceTranscribeButtonOptions}
      value={value}
      onChange={(next) => void changePreference('voiceTranscribeButtonMode', next)}
    />
  );
  return (
    <Row
      settingId="voice-transcribe-button"
      label="语音转文字按钮"
      desc="控制语音气泡外侧转文字快捷按钮的显示方式；关闭后仍可使用自动转文字或右键菜单转换。"
      control={control}
    />
  );
}
