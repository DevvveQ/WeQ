import { useState } from 'react';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { Row, Toggle, QueryError } from './controls';

export function MailNotificationSettings({ kind: _kind }: { kind: 'unread' }) {
  const active = useTabActive();
  const query = trpc.settings.mail.get.useQuery(undefined, {
    enabled: active,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const mutation = trpc.settings.mail.patch.useMutation();
  const utils = trpc.useUtils();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const label = '邮箱导航未读角标';
  return (
    <>
      <Row
        settingId="mail-unread-badge"
        label={label}
        control={
          <Toggle
            label={label}
            checked={query.data?.showUnread ?? true}
            disabled={!query.data || Boolean(query.error) || saving}
            onChange={(enabled) => {
              setError('');
              setSaving(true);
              void mutation
                .mutateAsync({ showUnread: enabled })
                .then(() => utils.settings.mail.get.invalidate())
                .catch((reason: unknown) =>
                  setError(reason instanceof Error ? reason.message : String(reason)),
                )
                .finally(() => setSaving(false));
            }}
          />
        }
      />
      {query.error && (
        <QueryError
          message={query.error.message}
          retryLabel="重试读取邮件提醒设置"
          onRetry={() => void query.refetch()}
        />
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
