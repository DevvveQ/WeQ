import { useEffect, useMemo, useState } from 'react';
import { BellRing, UserRoundPlus, UserX, UsersRound } from 'lucide-react';
import type { GroupMemberRelationshipFilter } from '../../../../shared/group_member_order';
import { useGroupFriendSources } from '../../hooks/useGroupFriendSources';
import { useGroupMemberNotices } from '../../hooks/useGroupMemberNotices';
import type { GroupConversation, GroupMember } from '../../im-template/template/types';
import { ConversationActionsMenu, type ConversationMenuAction } from '../ConversationActionsMenu';
import { NumericText } from '../NumericText';
import { GroupCardMemberList } from './GroupCardMemberList';
import { MemberNoticeList } from './MemberNoticeList';

export function GroupMemberActionsMenu({
  conversation,
  menu,
  actions,
  onClose,
  onOpenMember,
  onSelectRelationship,
}: {
  conversation: GroupConversation;
  menu: { x: number; y: number; anchor: HTMLElement };
  actions: ConversationMenuAction[];
  onClose: () => void;
  onOpenMember?: (member: GroupMember, anchor: { x: number; y: number }) => void;
  onSelectRelationship?: (relationship: GroupMemberRelationshipFilter) => void;
}) {
  const sources = useGroupFriendSources(conversation.id);
  const { data, scope } = sources;
  const notices = useGroupMemberNotices(conversation.id);
  const noticeSummary = useMemo(() => {
    let focus = 0;
    let shield = 0;
    for (const mode of notices.values()) {
      if (mode === 'focus') focus += 1;
      else if (mode === 'shield') shield += 1;
    }
    const parts: string[] = [];
    if (focus > 0) parts.push(`关注 ${focus}`);
    if (shield > 0) parts.push(`屏蔽 ${shield}`);
    return parts.join(' · ');
  }, [notices]);
  const ownerUid = conversation.members.find((member) => member.role === 'owner')?.id;
  const [list, setList] = useState<'friends' | 'nonfriends' | 'addedFriends' | 'notices' | null>(
    null,
  );
  useEffect(() => setList(null), [scope]);

  if (list === 'notices')
    return (
      <MemberNoticeList
        groupCode={conversation.id}
        anchor={menu.anchor}
        ownerUid={ownerUid}
        onClose={onClose}
        onOpenMember={onOpenMember}
      />
    );

  if (list) {
    return (
      <GroupCardMemberList
        conversation={conversation}
        anchor={menu.anchor}
        ownerUid={ownerUid}
        kind={list}
        includedUids={list === 'addedFriends' && data ? new Set(data.addedUids) : undefined}
        notice={list === 'addedFriends' ? sources.partialNotice : undefined}
        onClose={onClose}
        onOpenMember={onOpenMember}
      />
    );
  }

  return (
    <ConversationActionsMenu
      x={menu.x}
      y={menu.y}
      dropdown
      label="成员操作"
      onClose={onClose}
      actions={[
        {
          label: '群内好友',
          icon: <UsersRound size={15} />,
          detail: data ? (
            <NumericText>{`${data.friendUids.length}${data.rosterComplete ? '' : '+'}`}</NumericText>
          ) : undefined,
          keepOpen: !onSelectRelationship,
          action: () =>
            onSelectRelationship ? onSelectRelationship('friend') : setList('friends'),
        },
        {
          label: '非好友成员',
          icon: <UserX size={15} />,
          detail: data ? (
            <NumericText>{`${data.nonFriendCount}${data.rosterComplete ? '' : '+'}`}</NumericText>
          ) : undefined,
          keepOpen: !onSelectRelationship,
          action: () =>
            onSelectRelationship ? onSelectRelationship('nonfriend') : setList('nonfriends'),
        },
        {
          label: '在本群添加的好友',
          icon: <UserRoundPlus size={15} />,
          detail: <NumericText>{sources.text}</NumericText>,
          disabled: sources.disabled,
          reason: sources.reason,
          keepOpen: true,
          action: () => sources.activate(() => setList('addedFriends')),
        },
        {
          label: '特别关注与屏蔽',
          icon: <BellRing size={15} />,
          detail: noticeSummary ? <NumericText>{noticeSummary}</NumericText> : undefined,
          separatorBefore: true,
          keepOpen: true,
          action: () => setList('notices'),
        },
        ...actions,
      ]}
    />
  );
}
