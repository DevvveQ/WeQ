import { useEffect, useState } from 'react';
import { useNumericSettingDraft } from './useNumericSettingDraft';
import { Bell } from 'lucide-react';
import { AutoSave } from './AutoSave';
import {
  DEFAULT_TOAST_DURATIONS,
  isToastDuration,
  MAX_TOAST_DURATION_SECONDS,
  normalizeToastDirection,
  TOAST_TIMED_KINDS,
  type ToastDirection,
  type ToastTimedKind,
} from '@weq/service/toast-settings';
import { trpc } from '../../trpc/client';
import {
  changePreference,
  preferenceValue,
  useClientPreferences,
} from '../../lib/clientPreferences';
import { useToast } from '../Toast.shared';
import { SegmentedControl } from '../SegmentedControl';
import { Card, Row } from './controls';
import { DurationInput } from '../DurationInput';
import { useTabActive } from '../RetainedTabs.shared';
import '../../styles/notification-settings.css';

const durationLabels: Record<ToastTimedKind, string> = {
  success: '成功通知停留时长',
  failure: '失败通知停留时长',
  message: '消息通知停留时长',
};

const DIRECTION_OPTIONS: { value: ToastDirection; label: string }[] = [
  { value: 'top-to-bottom', label: '从上到下' },
  { value: 'bottom-to-top', label: '从下到上' },
];

export function ToastSettingsCard() {
  const active = useTabActive();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: active,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const mutation = trpc.bootstrap.setToastDuration.useMutation();
  const utils = trpc.useUtils();
  const direction = useClientPreferences(() =>
    normalizeToastDirection(preferenceValue('toastDirection')),
  );
  const [savingDirection, setSavingDirection] = useState(false);
  const [directionError, setDirectionError] = useState('');
  const saved = settings.data?.toastDurations ?? DEFAULT_TOAST_DURATIONS;
  useEffect(() => {
    if (settings.data?.toastDurations) useToast.getState().setDurations(saved);
  }, [saved, settings.data?.toastDurations]);
  return (
    <Card title="应用内横幅提醒" icon={<Bell size={15} />} resetId="toast">
      <Row
        settingId="toast-direction"
        label="横幅排列方向"
        desc="右上角：新横幅在上，旧的向下排列；右下角：新横幅在下，旧的向上排列"
        control={
          <SegmentedControl
            label="横幅排列方向"
            value={direction}
            options={DIRECTION_OPTIONS}
            disabled={savingDirection}
            onChange={(next) => {
              if (next === direction) return;
              setSavingDirection(true);
              setDirectionError('');
              void changePreference('toastDirection', next)
                .catch((reason: unknown) =>
                  setDirectionError(reason instanceof Error ? reason.message : String(reason)),
                )
                .finally(() => setSavingDirection(false));
            }}
          />
        }
      />
      {directionError && <p role="alert">{directionError}</p>}
      {TOAST_TIMED_KINDS.map((kind) => (
        <DurationRow
          key={kind}
          kind={kind}
          initial={saved[`${kind}Seconds`]}
          disabled={settings.isLoading || settings.isError}
          save={async (seconds) => {
            const durations = await mutation.mutateAsync({ kind, seconds });
            useToast.getState().setDurations(durations);
            await utils.bootstrap.getSettings.invalidate();
          }}
        />
      ))}
      {settings.error && <p role="alert">{settings.error.message}</p>}
    </Card>
  );
}

function DurationRow({
  kind,
  initial,
  disabled,
  save,
}: {
  kind: ToastTimedKind;
  initial: number;
  disabled: boolean;
  save: (seconds: number) => Promise<void>;
}) {
  const label = durationLabels[kind];
  const [value, setValue] = useNumericSettingDraft(
    `toast:${label}`,
    disabled ? undefined : initial,
    initial,
  );
  const seconds = value.trim() === '' ? NaN : Number(value);
  return (
    <AutoSave
      resetKeys={[`${kind}Seconds`]}
      value={value.trim() ? Number(value) : ''}
      saved={initial}
      ready={!disabled}
      valid={isToastDuration(seconds)}
      save={(text) => save(Number(text))}
      reset={() => setValue(String(initial))}
    >
      <Row
        settingId={`toast-${kind}`}
        label={label}
        desc="可点选预设或直接输入如 6s、2m（范围 1 秒至 24 小时）。"
        control={
          <div className="weq-toast-duration-control">
            <DurationInput
              ariaLabel={label}
              value={Number.isFinite(seconds) ? seconds : initial}
              storageUnit="s"
              allowedUnits={['s', 'm', 'h']}
              min={1}
              max={MAX_TOAST_DURATION_SECONDS}
              offValue={-1}
              offLabel="不自动关闭"
              presets={[3, 6, 10, 30, 60]}
              disabled={disabled}
              onChange={(next) => setValue(String(next))}
            />
          </div>
        }
      />
    </AutoSave>
  );
}
