import type { inferRouterOutputs } from '@trpc/server';
import { UsersRound, X } from 'lucide-react';
import { useId, useMemo } from 'react';
import type { AppRouter } from '../../../shared/router';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { trpc } from '../trpc/client';
import { AutoPageSentinel } from './AutoPageSentinel';
import { Modal } from './Dialog';
import { EmptyState } from './EmptyState';
import { PanelLoading } from './LoadingIndicator';
import { QqAvatar } from './QqAvatar';
import '../styles/guild-members.css';

type MemberPage = inferRouterOutputs<AppRouter>['account']['guild']['memberPage'];

export function GuildMembersDialog({
  binding,
  guildId,
  guildName,
  channelId,
  channelName,
  enabled,
  onClose,
}: {
  binding: QQWriteBinding;
  guildId: string;
  guildName: string;
  channelId?: string | undefined;
  channelName?: string | undefined;
  enabled: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const query = trpc.account.guild.memberPage.useInfiniteQuery(
    { ...binding, guild: guildId, channelId },
    {
      enabled,
      retry: false,
      staleTime: Infinity,
      cacheTime: 0,
      trpc: { abortOnUnmount: true },
      getNextPageParam: (page) => page.next ?? undefined,
    },
  );
  const members = useMemo(() => {
    if (!query.data?.pages.length) return undefined;
    // 服务端可能在后续页重复返回已列出的成员。
    const seen = new Set<string>();
    const list: MemberPage['items'] = [];
    for (const page of query.data.pages) {
      for (const member of page.items) {
        if (seen.has(member.tinyId)) continue;
        seen.add(member.tinyId);
        list.push(member);
      }
    }
    return list;
  }, [query.data]);
  const fetchedPages = query.data?.pages ?? [];
  const lastPage = fetchedPages.at(-1);
  const next = lastPage?.next;
  const repeatedCursor =
    !!next &&
    fetchedPages
      .slice(0, -1)
      .some((page) => page.next?.index === next.index && page.next?.transBuf === next.transBuf);

  const loadMore = () => {
    if (enabled && next && !repeatedCursor && !query.isFetching)
      void query.fetchNextPage({ cancelRefetch: false });
  };

  return (
    <Modal
      width={480}
      labelledBy={titleId}
      onClose={onClose}
      className="weq-guild-members-modal"
      focusContainerOnOpen
    >
      <header className="weq-guild-members-header">
        <span className="weq-guild-members-icon" aria-hidden>
          <UsersRound size={19} />
        </span>
        <div className="weq-guild-members-heading">
          <h2 id={titleId}>频道成员</h2>
          <p>{channelName ? `${guildName} / ${channelName}` : guildName}</p>
        </div>
        <button
          type="button"
          className="weq-set-btn weq-guild-members-close"
          aria-label="关闭成员列表"
          onClick={onClose}
        >
          <X size={17} aria-hidden />
        </button>
      </header>
      <div className="weq-guild-members-body">
        {members?.length ? (
          <ul className="weq-guild-members-list" aria-label="频道成员列表">
            {members.map((member) => (
              <MemberRow key={member.tinyId} member={member} />
            ))}
            <AutoPageSentinel
              as="li"
              active={enabled && !repeatedCursor}
              hasMore={Boolean(next)}
              loading={query.isFetchingNextPage}
              error={query.isError}
              loadingText="正在加载更多成员…"
              onLoad={loadMore}
              resetKey={next ? `${next.index}:${next.transBuf}` : ''}
            />
          </ul>
        ) : query.isInitialLoading ? (
          <PanelLoading>正在加载成员…</PanelLoading>
        ) : query.isError && !members ? (
          <EmptyState
            title="成员加载失败"
            body={query.error.message}
            action={
              <button
                type="button"
                className="weq-set-btn"
                disabled={!enabled || query.isFetching}
                onClick={() => void query.refetch()}
              >
                重试
              </button>
            }
            role="status"
          />
        ) : (
          <EmptyState
            title={members ? '暂无成员' : '频道暂不可用'}
            icon={<UsersRound />}
            role="status"
          />
        )}
      </div>
      {members && (repeatedCursor || query.isError) && (
        <footer className="weq-guild-members-footer">
          <p role="status">
            {repeatedCursor ? 'QQ 返回了重复的分页游标。' : '更多成员加载失败，请重试。'}
          </p>
          {query.isError && !repeatedCursor && (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              disabled={!enabled || query.isFetching}
              onClick={loadMore}
            >
              重试加载更多
            </button>
          )}
        </footer>
      )}
    </Modal>
  );
}

function MemberRow({ member }: { member: MemberPage['items'][number] }) {
  const name = member.name || '未命名成员';
  return (
    <li className="weq-guild-member">
      <QqAvatar url={member.avatarUrl} size={34} className="weq-guild-member-avatar" />
      <span className="weq-guild-member-name" title={name}>
        {name}
      </span>
      <span
        className="weq-guild-member-identity"
        data-kind={member.identity.kind}
        title={member.identity.name}
      >
        {member.identity.name}
      </span>
    </li>
  );
}
