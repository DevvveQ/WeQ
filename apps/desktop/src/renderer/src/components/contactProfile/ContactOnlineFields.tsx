import { occupationText } from '@weqbot/protocol/profile-values';
import type { ReactNode } from 'react';
import { trpc } from '../../trpc/client';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { educationDegree, educationRows } from '../../lib/profileEducation';
import { useTabActive } from '../RetainedTabs.shared';
import { ProfileDisplayEntry } from '../ProfileDisplaySettings';
import { useSelfProfileFields } from '../SelfProfileFields.shared';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import { ContactRow } from './ContactRow';

function useTarget(uin: string) {
  const session = useQQWriteSession(`contact-details:${uin}`, true);
  const active = useTabActive();
  return {
    input: {
      expectedAccountUin: session.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
      uin,
    },
    enabled: active && session.available,
  };
}
function useDetails(uin: string) {
  const target = useTarget(uin);
  const query = trpc.account.profileExtras.details.useQuery(target.input, {
    ...PROFILE_QUERY_OPTIONS,
    retryOnMount: false,
    enabled: target.enabled,
  });
  const data = query.data?.targetUin === uin ? query.data : null;
  return {
    ...target,
    ...query,
    usable: data,
    failure: query.error || (query.data && !data ? new Error('资料目标不匹配') : null),
  };
}
function ReadState({
  label,
  enabled,
  fetching,
  error,
  retry,
  fallbackValue,
  onActivate,
  activateTitle,
}: {
  label: string;
  enabled: boolean;
  fetching: boolean;
  error: unknown;
  retry: () => unknown;
  fallbackValue?: string;
  onActivate?: (anchor: HTMLElement) => void;
  activateTitle?: string;
}) {
  if (fallbackValue)
    return (
      <ContactRow
        label={label}
        value={fallbackValue}
        onActivate={onActivate}
        activateTitle={activateTitle}
        status={
          enabled && error ? (
            <AsyncFieldStatusIcon
              status="error"
              label={label}
              error={`${label}刷新失败`}
              retrying={fetching}
              onRetry={() => void retry()}
            />
          ) : null
        }
      />
    );
  if (!enabled) return null;
  if (fetching)
    return (
      <ContactRow label={label}>
        <AsyncFieldStatusIcon status="loading" label={label} />
      </ContactRow>
    );
  if (error)
    return (
      <ContactRow label={label}>
        <AsyncFieldStatusIcon
          status="error"
          label={label}
          error={`${label}读取失败`}
          retrying={fetching}
          onRetry={() => void retry()}
        />
      </ContactRow>
    );
  return null;
}
export function ContactOnlineOccupation({
  uin,
  fallbackValue,
}: {
  uin: string;
  fallbackValue?: string;
}) {
  const query = useDetails(uin);
  const value = occupationText(query.usable?.profession);
  return value ? (
    <ContactRow label="职业" value={value} />
  ) : (
    <ReadState
      label="职业"
      enabled={query.enabled}
      fetching={query.isFetching}
      error={query.failure || query.usable?.errors.profession}
      retry={query.refetch}
      fallbackValue={fallbackValue}
    />
  );
}
export function ContactOnlineRegion({
  uin,
  fallbackValue,
}: {
  uin: string;
  fallbackValue?: string;
}) {
  const target = useTarget(uin);
  const query = trpc.account.profileExtras.region.useQuery(target.input, {
    ...PROFILE_QUERY_OPTIONS,
    retryOnMount: false,
    enabled: target.enabled,
  });
  const data = query.data?.targetUin === uin ? query.data : null;
  return data?.regionText ? (
    <ContactRow label="所在地" value={data.regionText} />
  ) : (
    <ReadState
      label="所在地"
      enabled={target.enabled}
      fetching={query.isFetching}
      error={query.error || (query.data && !data ? new Error('资料目标不匹配') : null)}
      retry={query.refetch}
      fallbackValue={fallbackValue}
    />
  );
}
export function ContactSchoolRow({
  uin,
  value,
  onOpen,
}: {
  uin: string;
  value?: ReactNode;
  onOpen?: (anchor: HTMLElement) => void;
}) {
  const self = useSelfProfileFields();
  if (self?.uin !== uin)
    return (
      <ContactRow label="学校" value={value} onActivate={onOpen} activateTitle="查看教育经历" />
    );
  return (
    <ProfileDisplayEntry field="education" label="学校">
      {value && onOpen ? (
        <button
          type="button"
          className="weq-profile-data-action"
          title="查看教育经历"
          onClick={({ currentTarget }) => {
            const selection = currentTarget.ownerDocument.getSelection();
            if (!selection?.toString() || !currentTarget.contains(selection.anchorNode))
              onOpen(currentTarget);
          }}
        >
          {value}
        </button>
      ) : (
        value || '未设置'
      )}
    </ProfileDisplayEntry>
  );
}

export function ContactOnlineSchool({
  uin,
  cachedDegree,
  fallbackValue,
  onOpen,
}: {
  uin: string;
  cachedDegree?: string;
  fallbackValue?: string;
  onOpen: (anchor: HTMLElement) => void;
}) {
  const details = useDetails(uin);
  const legacySchool = details.usable?.school?.trim();
  const education = trpc.account.profileExtras.educationHistory.useQuery(details.input, {
    ...PROFILE_QUERY_OPTIONS,
    retryOnMount: false,
    enabled:
      details.enabled && !legacySchool && (details.data !== undefined || Boolean(details.failure)),
  });
  const history = education.data?.targetUin === uin ? education.data : null;
  const record = educationRows(history?.items ?? [], false).find((row) =>
    row.record.schoolName?.trim(),
  )?.record;
  const degree = cachedDegree?.trim();
  const value = legacySchool
    ? [legacySchool, degree].filter(Boolean).join(' · ')
    : record
      ? [record.schoolName?.trim(), degree || educationDegree(record.degree)]
          .filter(Boolean)
          .join(' · ')
      : fallbackValue || degree;
  if (value) return <ContactSchoolRow uin={uin} value={value} onOpen={onOpen} />;
  const fetching = details.isFetching || education.isFetching;
  const failure =
    education.error ||
    (education.data && !history ? new Error('教育经历目标不匹配') : null) ||
    details.failure ||
    details.usable?.errors.school;
  return (
    <ContactSchoolRow
      uin={uin}
      value={
        !details.enabled ? null : fetching ? (
          <AsyncFieldStatusIcon status="loading" label="学校" />
        ) : failure ? (
          <AsyncFieldStatusIcon
            status="error"
            label="学校"
            error="学校读取失败"
            retrying={fetching}
            onRetry={() => void Promise.all([details.refetch(), education.refetch()])}
          />
        ) : null
      }
    />
  );
}
