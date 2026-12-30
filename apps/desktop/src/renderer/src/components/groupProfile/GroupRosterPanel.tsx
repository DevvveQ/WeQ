import { resolveGroupBotPresentation } from '@weq/codec';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import type { inferRouterInputs } from '@trpc/server';
import type { AppRouter } from '../../../../shared/router';
import { useCallback, useContext, useEffect, useMemo, useState, type ComponentProps } from 'react';
import { useGroupReadScope, previewMemberView } from '../../hooks/useGroupProfile';
import { useTaskPage } from '../../hooks/useTaskPage';
import { GroupInfoPanel } from '../../im-template/template/groupInfoPanel';
import type { GroupMember } from '../../im-template/template/types';
import { displayUserName } from '../../im-template/template/user';
import { RelationshipDirectoryContext } from '../../lib/contactRelationship';
import { PROFILE_QUERY_OPTIONS } from '../../lib/profileQuery';
import { isMemberUin } from '../../lib/groupMemberRefresh';
import { useGroupMemberRosterOrder } from '../../lib/groupMemberRosterOrder';
import { client } from '../../trpc/client';
import type { GroupMemberWire } from '../../../../main/ipc/serde';
import {
  GROUP_MEMBER_SORTS,
  compareGroupMemberValues,
  displayGroupMemberName,
  groupMemberCollator,
  groupMemberDefaultDescending,
  isGroupMemberOnlineSort,
  type GroupMemberRelationshipFilter,
  type GroupMemberSort,
  type GroupMemberSortDetail,
} from '../../../../shared/group_member_order';

type FillInput = inferRouterInputs<AppRouter>['account']['fillGroupMemberSort'];
type PanelProps = ComponentProps<typeof GroupInfoPanel>;
type RosterProps = PanelProps & {
  ownerUid?: string;
  mapMember?: (row: GroupMemberWire) => GroupMember;
  initialRelationship?: GroupMemberRelationshipFilter;
  relationship?: GroupMemberRelationshipFilter;
  onRelationshipChange?: (relationship: GroupMemberRelationshipFilter) => void;
};
export function GroupRosterPanel(props: RosterProps) {
  const { active, binding, key } = useGroupReadScope(!props.conversation.generated);
  const rosterKey = JSON.stringify([
    key,
    props.conversation.id,
    Boolean(props.conversation.generated),
  ]);
  // 搜索和任务状态随群切换重置，排序保留在会话面板之外。
  return <ScopedGroupRosterPanel key={rosterKey} {...props} scope={{ active, binding, key }} />;
}

function ScopedGroupRosterPanel({
  conversation,
  mapMember,
  ownerUid,
  initialRelationship,
  relationship: controlledRelationship,
  onRelationshipChange,
  scope,
  ...props
}: RosterProps & {
  scope: Pick<ReturnType<typeof useGroupReadScope>, 'active' | 'binding' | 'key'>;
}) {
  const { active, binding, key } = scope;
  const directory = useContext(RelationshipDirectoryContext);
  const [visible, setVisible] = useState(false);
  const onVisibilityChange = useCallback((_group: string, value: boolean) => setVisible(value), []);
  const [keyword, setKeyword] = useState('');
  const [needle, setNeedle] = useState('');
  const [innerRelationship, setInnerRelationship] = useState<GroupMemberRelationshipFilter>(
    initialRelationship ?? 'all',
  );
  const relationship = controlledRelationship ?? innerRelationship;
  const handleRelationshipChange = useCallback(
    (next: GroupMemberRelationshipFilter) => {
      if (controlledRelationship === undefined) setInnerRelationship(next);
      onRelationshipChange?.(next);
    },
    [controlledRelationship, onRelationshipChange],
  );
  const { order, changeOrder } = useGroupMemberRosterOrder(
    key,
    conversation.id,
    Boolean(conversation.generated),
  );
  const { sort, descending, prioritizeAdmins } = order;
  const [startedTask, setStartedTask] = useState<{ id: string; sort: GroupMemberSort }>();
  const pendingSearch = !conversation.generated && keyword.trim() !== needle;
  useEffect(() => {
    const timer = setTimeout(() => setNeedle(keyword.trim()), 250);
    return () => clearTimeout(timer);
  }, [keyword]);

  const friendsReady =
    Boolean(conversation.generated) ||
    relationship === 'all' ||
    !directory ||
    directory.friendsComplete === true;
  const enabled =
    active &&
    visible &&
    !props.hidden &&
    !props.closing &&
    Boolean(binding) &&
    !conversation.generated;
  const taskPage = useTaskPage(enabled && isGroupMemberOnlineSort(sort), sort);
  const query = useInfiniteQuery({
    ...PROFILE_QUERY_OPTIONS,
    queryKey: [
      'group-member-roster',
      key,
      conversation.id,
      needle,
      relationship,
      sort,
      descending,
      prioritizeAdmins,
    ],
    enabled: enabled && friendsReady && !pendingSearch,
    queryFn: ({ pageParam = 0 }) =>
      client.account.groupMemberRoster.query({
        ...binding!,
        groupCode: conversation.id,
        keyword: needle,
        ...(relationship !== 'all' ? { relationship } : {}),
        sort,
        descending,
        prioritizeAdmins,
        limit: 100,
        offset: pageParam,
      }),
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((count, page) => count + page.members.length, 0);
      return last.members.length && loaded < last.total ? loaded : undefined;
    },
    refetchInterval: (data) => (data?.pages[0]?.preparing ? 500 : false),
  });
  const knownFirstLevel = conversation.group.levelConfigs?.find(({ level }) => level === 1);
  const knownFirstLevelName = knownFirstLevel?.name.trim();
  const levelInfo = useQuery({
    ...PROFILE_QUERY_OPTIONS,
    queryKey: ['group-member-level-info', key, conversation.id],
    queryFn: () =>
      client.account.getGroupMemberLevelInfo.query({ ...binding!, groupCode: conversation.id }),
    enabled:
      enabled &&
      !knownFirstLevelName &&
      Boolean(
        query.data?.pages.some((page) => page.members.some(({ member }) => !member.memberLevel)),
      ),
  });
  const firstLevelName =
    knownFirstLevelName ||
    levelInfo.data?.levelConfigs.find(({ level }) => level === 1)?.levelName.trim() ||
    'Lv1';
  const status = useQuery({
    queryKey: ['group-member-order-task', key, startedTask?.id],
    queryFn: () =>
      client.backgroundTasks.status.query({
        id: startedTask!.id,
        scope: { uin: binding!.expectedAccountUin, configId: binding!.expectedAccountConfigId },
      }),
    enabled: enabled && startedTask?.sort === sort,
    refetchInterval: (task) => (task?.status === 'running' ? 1000 : false),
  });
  const task = status.data;
  const fill = useMutation({
    mutationFn: async (input: FillInput) =>
      client.account.fillGroupMemberSort.mutate({ ...input, pageId: await taskPage() }),
  });
  const usingTask = startedTask?.sort === sort;
  const fillError = fill.variables?.sort === sort ? fill.error : null;
  const fillErrorMessage =
    fillError instanceof Error ? fillError.message : fillError ? '补取成员资料失败' : undefined;
  const taskRunning = usingTask && (status.isLoading || task?.status === 'running');
  const taskFinished = Boolean(task && task.status !== 'running');
  const { refetch } = query;
  useEffect(() => {
    if (taskFinished && usingTask) void refetch();
  }, [taskFinished, usingTask, refetch]);
  const generatedMembers = conversation.generated ? conversation.members : undefined;
  const rows = useMemo(() => {
    if (generatedMembers) {
      const matches = generatedMembers.filter((member) =>
        `${displayUserName(member)} ${member.username} ${member.identityValue}`
          .toLowerCase()
          .includes(keyword.trim().toLowerCase()),
      );
      return matches
        .map((member) => {
          const displayName = displayUserName(member);
          const value =
            sort === 'displayName'
              ? displayName
              : sort === 'nick'
                ? member.nick?.trim() || null
                : null;
          return {
            member,
            value,
            sortDetail:
              sort === 'nick'
                ? value
                  ? value === displayName
                    ? null
                    : { text: `昵称：${value}` }
                  : { text: '未读取' }
                : null,
          };
        })
        .sort(
          (a, b) =>
            compareGroupMemberValues(a.value, b.value, descending) ||
            groupMemberCollator.compare(displayUserName(a.member), displayUserName(b.member)) ||
            a.member.id.localeCompare(b.member.id),
        );
    }
    const result = new Map<
      string,
      {
        member: GroupMember;
        sortDetail: GroupMemberSortDetail | null;
      }
    >();
    const owner = query.data?.pages[0]?.ownerUid ?? ownerUid;
    for (const page of query.data?.pages ?? []) {
      for (const {
        member: row,
        remark,
        nick,
        botProfileType,
        sortDetail,
        profileMismatch,
      } of page.members) {
        if (result.has(row.uid)) continue;
        // 资料库已确认号码不符时，也不能从工作区缓存补回旧备注或机器人标志。
        const member = (!profileMismatch && mapMember?.(row)) || previewMemberView(row, owner);
        const botUin = isMemberUin(row.uin)
          ? row.uin
          : member.uin && isMemberUin(member.uin)
            ? member.uin
            : undefined;
        result.set(row.uid, {
          member: {
            ...member,
            remark: remark ?? member.remark,
            displayName:
              relationship === 'friend'
                ? remark?.trim() || nick?.trim() || ''
                : displayGroupMemberName(row.card, remark, nick, ''),
            kind:
              botProfileType !== undefined
                ? resolveGroupBotPresentation({
                    profileType: botProfileType,
                    titleDisplay: row.titleDisplay ?? member.titleDisplay ?? null,
                    ...(botUin ? { uin: botUin } : {}),
                  }).isBot
                  ? 'bot'
                  : 'human'
                : member.kind,
            botProfileType: botProfileType ?? member.botProfileType,
            role: owner === row.uid ? 'owner' : member.role,
            levelName: row.memberLevel ? member.levelName : firstLevelName,
          },
          sortDetail,
        });
      }
    }
    return [...result.values()];
  }, [
    generatedMembers,
    keyword,
    relationship,
    query.data,
    mapMember,
    ownerUid,
    sort,
    descending,
    firstLevelName,
  ]);
  const visibleRows = pendingSearch ? [] : rows;
  const members = useMemo(() => visibleRows.map((row) => row.member), [visibleRows]);
  const details = useMemo(
    () => new Map(visibleRows.map(({ member, sortDetail }) => [member.id, sortDetail])),
    [visibleRows],
  );
  const onLoadMore = useCallback(() => {
    if (enabled && !pendingSearch && query.hasNextPage && !query.isFetching && !query.isError)
      void query.fetchNextPage({ cancelRefetch: false });
  }, [
    enabled,
    pendingSearch,
    query.hasNextPage,
    query.isFetching,
    query.isError,
    query.fetchNextPage,
  ]);
  const error = query.error instanceof Error ? query.error.message : null;
  const firstPage = query.data?.pages[0];
  const loading =
    friendsReady &&
    (pendingSearch ||
      (!conversation.generated && (!binding || (enabled && query.isFetching && !query.data))));
  const total = !friendsReady || pendingSearch ? 0 : (firstPage?.total ?? members.length);
  const filterTotal =
    !friendsReady || pendingSearch
      ? undefined
      : (firstPage?.total ?? (query.isSuccess ? members.length : undefined));
  const setSortField = (field: GroupMemberSort) => {
    fill.reset();
    changeOrder({ sort: field, descending: groupMemberDefaultDescending(field) });
  };

  return (
    <GroupInfoPanel
      {...props}
      conversation={{ ...conversation, members }}
      onMemberVisibilityChange={onVisibilityChange}
      memberSearch={{
        keyword,
        members,
        loading,
        loadingMore: query.isFetchingNextPage,
        total,
        hasMore: Boolean(query.hasNextPage),
        error,
      }}
      memberFilter={
        conversation.generated
          ? undefined
          : {
              relationship,
              onChange: handleRelationshipChange,
              friendsReady,
              total: filterTotal,
              rosterComplete: firstPage?.rosterComplete,
            }
      }
      onMemberSearchChange={setKeyword}
      onLoadMoreMembers={onLoadMore}
      onLoadMoreSearch={onLoadMore}
      loadingMoreMembers={loading || query.isFetchingNextPage}
      loadingError={error}
      rosterEmpty={friendsReady && query.isSuccess && !keyword.trim() && !members.length}
      onRetryMembers={() => void refetch()}
      memberOrder={{
        options: conversation.generated
          ? { displayName: GROUP_MEMBER_SORTS.displayName, nick: GROUP_MEMBER_SORTS.nick }
          : GROUP_MEMBER_SORTS,
        sort,
        descending,
        details,
        onSort: setSortField,
        onDirection: (descending) => changeOrder({ descending }),
        prioritizeAdmins,
        onPrioritizeAdmins: conversation.generated
          ? undefined
          : (prioritizeAdmins) => changeOrder({ prioritizeAdmins }),
        preparing: query.data?.pages[0]?.preparing,
        fill:
          !conversation.generated && binding && isGroupMemberOnlineSort(sort)
            ? {
                running: taskRunning || fill.isLoading,
                message:
                  fillErrorMessage ??
                  (usingTask ? (taskRunning ? task?.statusLabel : task?.note) : undefined),
                failed: Boolean(fillError || (usingTask && task?.status === 'failed')),
                start: () => {
                  fill.mutate(
                    { ...binding, groupCode: conversation.id, sort, descending, prioritizeAdmins },
                    { onSuccess: (id) => setStartedTask({ id, sort }) },
                  );
                },
              }
            : undefined,
      }}
    />
  );
}
