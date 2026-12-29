import { useState } from 'react';
import { formatDateTime } from '@weq/time';
import { TimeLabel } from '../TimeLabel';
import { BellRing } from 'lucide-react';
import { trpc } from '../../trpc/client';
import { Card, Row, SectionHeader } from './controls';
import { SETTINGS_PAGE_BADGES } from './pageHeader';
import { DurationInput } from '../DurationInput';
import { SegmentedControl } from '../SegmentedControl';
import { MailNotificationSettings } from './MailNotificationSettings';
import { NotificationMethodSelect } from './NotificationMethodSelect';
import { useTabActive } from '../RetainedTabs.shared';
import {
  DEFAULT_MAIL_IMAGE_DISPLAY_MODE,
  DEFAULT_MAIL_POLL_INTERVAL_MINUTES,
  MAX_MAIL_POLL_INTERVAL_MINUTES,
  type MailImageDisplayMode,
} from '@weq/service/mail-wire';
import { AutoSave } from './AutoSave';
import { useNumericSettingDraft } from './useNumericSettingDraft';

const imageDisplayDescriptions: Record<MailImageDisplayMode, string> = {
  manual: '默认隐藏全部正文图片，点击「显示图片」后再加载。',
  inline:
    '自动显示无需联网的本地内联图与 QQ 邮箱内嵌图，拦截第三方外链图片；点击「显示外链图片」后再加载。',
  all: '打开邮件自动加载全部可见图片（含外链，可能向发件方暴露打开时间与 IP）；仍跳过隐藏与 1×1 追踪像素。',
};

function lastSyncText(lastSync: number | null | undefined): string | null {
  if (!lastSync) return null;
  return formatDateTime(lastSync);
}

export function MailSettingsSection() {
  const active = useTabActive();
  const utils = trpc.useUtils();
  const preferences = trpc.settings.mail.get.useQuery(undefined, {
    enabled: active,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const pollInterval = trpc.settings.mail.patch.useMutation();
  const [imageError, setImageError] = useState('');
  const savedInterval = preferences.data?.pollIntervalMinutes;
  const savedImageMode = preferences.data?.imageDisplayMode ?? DEFAULT_MAIL_IMAGE_DISPLAY_MODE;
  const [minutes, setMinutes] = useNumericSettingDraft(
    'mail:poll-interval',
    savedInterval,
    DEFAULT_MAIL_POLL_INTERVAL_MINUTES,
  );
  const interval = Number(minutes);
  const validInterval =
    minutes.trim() !== '' &&
    Number.isInteger(interval) &&
    interval >= 1 &&
    interval <= MAX_MAIL_POLL_INTERVAL_MINUTES;
  const lastSync = lastSyncText(preferences.data?.lastSync);

  async function saveImageDisplayMode(mode: MailImageDisplayMode) {
    setImageError('');
    try {
      await pollInterval.mutateAsync({ imageDisplayMode: mode });
      await utils.settings.mail.get.invalidate();
    } catch (error) {
      setImageError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <div className="weq-set">
      <SectionHeader page="mail" title="QQ 邮箱" badge={SETTINGS_PAGE_BADGES.mail} />
      <Card title="同步与阅读" icon={<BellRing size={15} strokeWidth={1.8} />} resetId="mail">
        <AutoSave
          value={minutes.trim() ? interval : ''}
          saved={savedInterval ?? DEFAULT_MAIL_POLL_INTERVAL_MINUTES}
          ready={savedInterval !== undefined}
          valid={validInterval}
          resetKeys={['poll-interval']}
          reset={() => setMinutes(String(savedInterval ?? DEFAULT_MAIL_POLL_INTERVAL_MINUTES))}
          save={async (value) => {
            await pollInterval.mutateAsync({ pollIntervalMinutes: Number(value) });
            await utils.settings.mail.get.invalidate();
          }}
        >
          <Row
            settingId="mail-poll-interval"
            desc={
              <>
                默认 1 分钟，可设 1–{MAX_MAIL_POLL_INTERVAL_MINUTES}{' '}
                分钟。按这个间隔在后台查询新邮件， 与是否已有未读无关；改动后立即生效。
                {lastSync ? (
                  <>
                    上次查询：
                    <TimeLabel value={preferences.data?.lastSync} precision="millisecond">
                      {lastSync}
                    </TimeLabel>
                    。
                  </>
                ) : (
                  '还没有查询过。'
                )}
              </>
            }
            control={
              <DurationInput
                ariaLabel="邮件查询间隔"
                value={minutes.trim() ? Number(minutes) : savedInterval}
                storageUnit="m"
                allowedUnits={['m', 'h']}
                min={1}
                max={MAX_MAIL_POLL_INTERVAL_MINUTES}
                presets={[1, 5, 10, 30, 60]}
                disabled={savedInterval === undefined}
                onChange={(next) => setMinutes(String(next))}
              />
            }
          />
        </AutoSave>
        <Row label="新邮件提醒" control={<NotificationMethodSelect event="mail" />} />
        <MailNotificationSettings kind="unread" />
        <Row
          settingId="mail-image-display"
          label="自动显示图片"
          desc={imageDisplayDescriptions[savedImageMode]}
          control={
            <SegmentedControl<MailImageDisplayMode>
              label="自动显示图片"
              value={savedImageMode}
              disabled={preferences.data === undefined || pollInterval.isLoading}
              onChange={(mode) => void saveImageDisplayMode(mode)}
              options={[
                { value: 'manual', label: '手动显示', title: '默认隐藏全部正文图片' },
                { value: 'inline', label: '仅内嵌', title: '自动显示本地与 QQ 邮箱内嵌图' },
                {
                  value: 'all',
                  label: '全部显示',
                  title: '自动加载全部可见图片（含第三方外链）',
                },
              ]}
            />
          }
        />
      </Card>
      {imageError || preferences.error ? (
        <p className="weq-set-note" role="alert">
          {imageError || preferences.error?.message}
        </p>
      ) : null}
    </div>
  );
}
