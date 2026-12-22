import { useQuery } from '@tanstack/react-query';
import { formatDate } from '@weq/time';
import type { ProfilePerson } from '../../hooks/useContactCard';
import { useQQWriteSession } from '../../hooks/useQQWriteSession';
import { usePersonRelationship } from '../../lib/contactRelationship';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { client } from '../../trpc/client';
import { LoadingIndicator } from '../LoadingIndicator';
import { MessageDeviceIcon } from '../MessageDeviceIcon';
import { useTabActive } from '../RetainedTabs.shared';
import { ContactEmptyState, ContactInlineError } from './ContactRow';
import { ProfileDisclosure } from './ProfileDisclosure';

export function ContactDevices({ person }: { person: ProfilePerson }) {
  const relationship = usePersonRelationship(person);
  const uid = person.uid || person.id;
  if (
    person.clone ||
    person.kind === 'bot' ||
    person.extInfo?.isEnterprise ||
    relationship === 'self' ||
    !/^u_[\w-]+$/.test(uid)
  )
    return null;
  const groupCode = person.profileContext?.groupCode;
  return (
    <ProfileDisclosure title="使用过的客户端" key={uid}>
      <DeviceHistory uid={uid} groupCode={groupCode || undefined} />
    </ProfileDisclosure>
  );
}

function dates(first: number, last: number) {
  const start = formatDate(first * 1000);
  const end = formatDate(last * 1000);
  return start === end ? start : `${start} 至 ${end}`;
}

function DeviceHistory({ uid, groupCode }: { uid: string; groupCode?: string }) {
  const { binding } = useQQWriteSession(`contact-devices:${uid}`, true);
  const active = useTabActive();
  const query = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    queryKey: ['contact-devices', binding, uid, groupCode],
    queryFn: ({ signal }) =>
      client.account.contactDevices.query({ ...binding!, uid, groupCode }, { signal }),
    enabled: active && Boolean(binding),
  });
  if (query.isError)
    return <ContactInlineError message="读取设备记录失败" onRetry={() => void query.refetch()} />;
  if (!query.data) return <LoadingIndicator />;
  const { entries, hints } = query.data;
  if (!entries.length) return <ContactEmptyState>近期消息里没有可识别的客户端</ContactEmptyState>;
  return (
    <div className="weq-contact-devices" data-privacy-sensitive>
      {hints.map(({ platform, labels, start, end, groupCount }) => (
        <div key={platform + labels.join('/')}>
          <strong>{labels.length ? '同平台版本交替' : `${platform} 可能有多个客户端`}</strong>
          <small>
            {dates(start, end)}，
            {labels.length
              ? `${labels.join(' 和 ')} 交替发言`
              : `私聊中有${groupCount > 2 ? groupCount : '两'}组消息序号交替递增`}
            。分组只描述发言记录，应用分身也可能留下类似记录。
          </small>
        </div>
      ))}
      {entries.map(({ kind, form, label, first, last, count, inferred, supplemented }) => (
        <div key={`${kind}/${form ?? ''}/${label}`}>
          <MessageDeviceIcon
            kind={kind}
            form={form}
            inferred={inferred ? 'weak' : undefined}
            label={label}
          />{' '}
          {label}
          {inferred ? '（推测）' : ''}
          <small>
            {dates(first, last)} · {count} 条消息
            {supplemented ? `（含 ${supplemented} 条按前后消息推测）` : null}
          </small>
        </div>
      ))}
      <small>
        来自近期私聊{groupCode ? '、本群消息' : ''}
        和已记录的群消息。日期只覆盖样本，未识别版本的消息按平台汇总，同一台设备可能出现在多行。
      </small>
    </div>
  );
}
