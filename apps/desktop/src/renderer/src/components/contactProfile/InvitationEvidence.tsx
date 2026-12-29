import { useContext } from 'react';
import { formatJoinTime } from './invitationFormat';
import type { GroupInvitationPerson } from '@weq/service';
import { Avatar } from '../../im-template/template/primitives';
import { avatarFromUin } from '../../lib/avatarResolver';
import { CalendarNavigationContext } from '../../lib/calendarNavigation';
import { ProfileAvatar } from '../ProfileAvatar';
import { NumericText } from '../NumericText';

export function InvitationPersonLink({
  person,
  groupCode,
  groupName,
  showAvatar = false,
}: {
  person: GroupInvitationPerson;
  groupCode: string;
  groupName?: string;
  showAvatar?: boolean;
}) {
  const avatarUrl = person.uin ? avatarFromUin(person.uin) : undefined;
  const identity = /^u_[\w-]+$/.test(person.uid) ? person.uid : person.uin;
  if (!identity) {
    return <span className="weq-invitation-person-name">{person.displayName}</span>;
  }
  return (
    <ProfileAvatar
      className="weq-invitation-person-btn"
      target={{
        identity,
        uin: person.uin || undefined,
        name: person.displayName,
        avatarUrl,
        group: { code: groupCode, name: groupName || groupCode },
      }}
    >
      {showAvatar ? (
        <Avatar name={person.displayName} avatarUrl={avatarUrl} seed={person.uin || identity} />
      ) : null}
      <span className="weq-invitation-person-name">{person.displayName}</span>
    </ProfileAvatar>
  );
}

type MessageTime = { joinedAt: number; msgId?: string; msgSeq?: string };

export function InvitationMessageTime({
  record,
  groupCode,
  groupName,
  onNavigate,
}: {
  record: MessageTime;
  groupCode: string;
  groupName?: string;
  onNavigate: () => void;
}) {
  const navigate = useContext(CalendarNavigationContext);
  const { joinedAt: time, msgId: id, msgSeq: seq } = record;
  const text = formatJoinTime(time);
  // 群聊窗口按序号拉取上下文，再以原始消息 ID 定位。同秒不允许按时间近似跳转。
  if (!navigate || !id || !seq || !/^-?[1-9]\d*$/.test(id) || !/^[1-9]\d*$/.test(seq) || time <= 1)
    return <NumericText>{text}</NumericText>;
  return (
    <button
      type="button"
      className="weq-profile-data-action weq-invitation-time-link"
      aria-label={`定位到 ${text} 的入群消息`}
      title="定位到入群消息"
      onClick={() => {
        onNavigate();
        navigate(
          {
            kind: 'group',
            conv: groupCode,
            name: groupName || groupCode,
            avatar: null,
            ancestors: [],
          },
          { id, seq, time },
        );
      }}
    >
      <NumericText>{text}</NumericText>
    </button>
  );
}
export function InvitationTimes({
  item,
  ...props
}: {
  item: { latestJoinedAt: number; messages?: MessageTime[]; joinTimes: number[] };
  groupCode: string;
  groupName?: string;
  onNavigate: () => void;
}) {
  const rows = item.messages?.length ? item.messages : [{ joinedAt: item.latestJoinedAt }];
  const latest = <InvitationMessageTime {...props} record={rows[0]!} />;
  if (rows.length === 1) return latest;
  return (
    <div className="weq-invitation-repeats">
      {latest}
      <details>
        <summary>另有 {rows.length - 1} 次</summary>
        {rows.slice(1).map((record) => (
          <div key={`${record.joinedAt}:${record.msgId ?? ''}:${record.msgSeq ?? ''}`}>
            <InvitationMessageTime {...props} record={record} />
          </div>
        ))}
      </details>
    </div>
  );
}
