import { useEffect, useRef, type FormEvent } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  ExternalLink,
  Hash,
  MessageSquareText,
  MessagesSquare,
  PenLine,
  Plus,
  RefreshCw,
  Search,
  UsersRound,
  Volume2,
  X,
} from 'lucide-react';
import { EmptyState } from '../components/EmptyState';
import { QqAvatar } from '../components/QqAvatar';
import { APP_NAVIGATION } from '../lib/appNavigation';
import {
  groupGuildSubchannels,
  resolveSubchannelKind,
  subchannelKindMeta,
  type GuildInfo,
  type GuildMembership,
  type GuildSubchannel,
  type PortraitChannelScreen,
  type SubchannelKind,
} from './channelView.shared';

const ChannelHeaderIcon = APP_NAVIGATION.channel.icon;

export function SubchannelIcon({ kind, size = 16 }: { kind: SubchannelKind; size?: number }) {
  if (kind === 'voice') return <Volume2 size={size} aria-hidden />;
  if (kind === 'forum') return <MessageSquareText size={size} aria-hidden />;
  return <Hash size={size} aria-hidden />;
}

export function PortraitChannelHeader({
  screen,
  searchOpen,
  keyword,
  enabled,
  onlineError,
  guild,
  guildInfo,
  joinedGuild,
  subchannel,
  subchannelKind,
  refreshing,
  onKeywordChange,
  onSubmitSearch,
  onOpenSearch,
  onCloseSearch,
  onClearSearch,
  onBack,
  onOpenDirect,
  onOpenMembers,
  onOpenComposer,
  onRefreshSubchannel,
}: {
  screen: PortraitChannelScreen;
  searchOpen: boolean;
  keyword: string;
  enabled: boolean;
  onlineError: boolean;
  guild: string | undefined;
  guildInfo: GuildInfo | undefined;
  joinedGuild: GuildMembership | undefined;
  subchannel: GuildSubchannel | undefined;
  subchannelKind: SubchannelKind | null;
  refreshing: boolean;
  onKeywordChange: (value: string) => void;
  onSubmitSearch: (event: FormEvent) => void;
  onOpenSearch: () => void;
  onCloseSearch: () => void;
  onClearSearch: () => void;
  onBack: () => void;
  onOpenDirect: () => void;
  onOpenMembers: () => void;
  onOpenComposer: () => void;
  onRefreshSubchannel: () => void;
}) {
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  if (searchOpen || screen === 'search') {
    return (
      <header className="weq-channel-bar is-portrait-search">
        <form className="weq-channel-search" role="search" onSubmit={onSubmitSearch}>
          <Search size={15} aria-hidden />
          <input
            ref={searchInputRef}
            aria-label="搜索频道内容"
            placeholder="搜索频道、帖子或用户"
            maxLength={64}
            disabled={!enabled}
            value={keyword}
            onChange={(event) => onKeywordChange(event.currentTarget.value)}
          />
          {keyword && (
            <button
              type="button"
              className="weq-channel-search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={onClearSearch}
            >
              <X size={14} aria-hidden />
            </button>
          )}
        </form>
        <button type="button" className="weq-channel-portrait-cancel" onClick={onCloseSearch}>
          取消
        </button>
      </header>
    );
  }

  if (screen === 'subchannel') {
    const kind = subchannelKind ?? 'other';
    const meta = subchannelKindMeta(kind);
    const guildLabel = guildInfo?.name ?? joinedGuild?.name ?? guild ?? '频道';
    return (
      <header className="weq-channel-bar is-portrait-drilldown">
        <button
          type="button"
          className="weq-channel-portrait-back"
          aria-label="返回频道"
          title="返回频道"
          onClick={onBack}
        >
          <ChevronLeft size={20} aria-hidden />
        </button>
        <div className="weq-channel-portrait-title">
          <div className="weq-channel-portrait-title-row">
            <SubchannelIcon kind={kind} size={15} />
            <h1>{subchannel?.name ?? '子频道'}</h1>
          </div>
          <span>
            {guildLabel} · {meta.subtitleLabel}
          </span>
        </div>
        <div className="weq-channel-portrait-actions">
          {kind === 'forum' && guildInfo && (
            <button
              type="button"
              className="weq-channel-icon-button"
              aria-label="发帖"
              title="发布帖子"
              disabled={!enabled}
              onClick={onOpenComposer}
            >
              <PenLine size={16} aria-hidden />
            </button>
          )}
          {(kind === 'text' || kind === 'forum' || kind === 'voice') && (
            <button
              type="button"
              className="weq-channel-icon-button"
              aria-label={kind === 'text' ? '刷新消息' : '刷新频道'}
              title={kind === 'text' ? '刷新消息' : '刷新频道'}
              disabled={refreshing || !enabled}
              onClick={onRefreshSubchannel}
            >
              <RefreshCw size={16} aria-hidden className={refreshing ? 'weq-spin' : undefined} />
            </button>
          )}
          {guildInfo && (
            <button
              type="button"
              className="weq-channel-icon-button"
              aria-label="成员"
              aria-haspopup="dialog"
              title="查看成员列表"
              disabled={!enabled}
              onClick={onOpenMembers}
            >
              <UsersRound size={16} aria-hidden />
            </button>
          )}
        </div>
      </header>
    );
  }

  if (screen === 'guild') {
    const guildAvatar = joinedGuild?.avatarUrl || guildInfo?.avatarUrl;
    const guildLabel = guildInfo?.name ?? joinedGuild?.name ?? guild ?? '频道';
    return (
      <header className="weq-channel-bar is-portrait-drilldown">
        <button
          type="button"
          className="weq-channel-portrait-back"
          aria-label="返回频道列表"
          title="返回频道列表"
          onClick={onBack}
        >
          <ChevronLeft size={20} aria-hidden />
        </button>
        <div className="weq-channel-portrait-guild-head">
          {(guildAvatar || guildInfo || joinedGuild) && (
            <QqAvatar
              url={guildAvatar}
              size={28}
              className="weq-channel-avatar weq-channel-guild-avatar"
            />
          )}
          <div className="weq-channel-portrait-title">
            <h1>{guildLabel}</h1>
            {guildInfo && (
              <span>
                {guildInfo.channels.length > 0
                  ? `${guildInfo.channels.length} 个子频道`
                  : '频道动态'}
              </span>
            )}
          </div>
        </div>
        <div className="weq-channel-portrait-actions">
          {guildInfo && (
            <>
              <button
                type="button"
                className="weq-channel-icon-button"
                aria-label="发帖"
                title="发布帖子"
                disabled={!enabled}
                onClick={onOpenComposer}
              >
                <PenLine size={16} aria-hidden />
              </button>
              <button
                type="button"
                className="weq-channel-icon-button"
                aria-label="成员"
                aria-haspopup="dialog"
                title="查看成员列表"
                disabled={!enabled}
                onClick={onOpenMembers}
              >
                <UsersRound size={16} aria-hidden />
              </button>
            </>
          )}
        </div>
      </header>
    );
  }

  return (
    <header className="weq-channel-bar is-portrait-root">
      <div className="weq-channel-identity">
        <ChannelHeaderIcon size={20} strokeWidth={1.9} aria-hidden />
        <div>
          <h1>{APP_NAVIGATION.channel.label}</h1>
        </div>
      </div>
      <div className="weq-channel-portrait-actions">
        <button
          type="button"
          className="weq-channel-icon-button"
          aria-label="搜索频道内容"
          title="搜索频道内容"
          disabled={!enabled}
          onClick={onOpenSearch}
        >
          <Search size={16} aria-hidden />
        </button>
        <button
          type="button"
          className="weq-channel-button weq-channel-portrait-direct"
          aria-label="频道私聊"
          disabled={onlineError}
          onClick={onOpenDirect}
        >
          <MessagesSquare size={15} aria-hidden />
          <span>私聊</span>
        </button>
      </div>
    </header>
  );
}

export function PortraitGuildDirectory({
  memberships,
  loading,
  errorMessage,
  findGuild,
  guildNumber,
  guildNumberInvalid,
  onToggleFindGuild,
  onGuildNumberChange,
  onSubmitFindGuild,
  onRetry,
  onSelectGuild,
}: {
  memberships: GuildMembership[] | undefined;
  loading: boolean;
  errorMessage: string | null;
  findGuild: boolean;
  guildNumber: string;
  guildNumberInvalid: boolean;
  onToggleFindGuild: () => void;
  onGuildNumberChange: (value: string) => void;
  onSubmitFindGuild: (event: FormEvent) => void;
  onRetry: () => void;
  onSelectGuild: (guildNumber: string) => void;
}) {
  return (
    <section className="weq-channel-portrait-directory" aria-label="我的频道">
      <div className="weq-channel-portrait-section-head">
        <h2>已加入的频道{memberships?.length ? `（${memberships.length}）` : ''}</h2>
        <button
          type="button"
          className="weq-set-btn weq-channel-portrait-join-btn"
          aria-expanded={findGuild}
          onClick={onToggleFindGuild}
        >
          <Plus size={15} aria-hidden />
          加入频道
        </button>
      </div>

      {findGuild && (
        <form
          className="weq-channel-portrait-card weq-channel-portrait-find"
          onSubmit={onSubmitFindGuild}
        >
          <div className="weq-channel-portrait-find-row">
            <input
              aria-label="频道号"
              placeholder="输入频道号查找并浏览"
              aria-invalid={guildNumberInvalid}
              required
              maxLength={128}
              value={guildNumber}
              onChange={(event) => onGuildNumberChange(event.currentTarget.value)}
            />
            <button className="weq-set-btn weq-set-btn-primary" type="submit">
              查找
            </button>
          </div>
          {guildNumberInvalid && <small role="status">请输入有效的频道号</small>}
        </form>
      )}

      {loading ? (
        <EmptyState title="正在加载我的频道…" role="status" />
      ) : errorMessage ? (
        <EmptyState
          title="频道列表加载失败"
          body={errorMessage}
          action={
            <button type="button" className="weq-set-btn" onClick={onRetry}>
              重试
            </button>
          }
        />
      ) : memberships && memberships.length === 0 ? (
        <EmptyState
          title="还没有加入频道"
          body="可点击上方「加入频道」按频道号查找浏览。"
          icon={<Compass />}
        />
      ) : (
        <ul className="weq-channel-portrait-card weq-channel-portrait-list">
          {memberships?.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="weq-channel-portrait-row weq-channel-portrait-guild-row"
                onClick={() => onSelectGuild(item.number)}
              >
                <QqAvatar
                  url={item.avatarUrl}
                  size={38}
                  className="weq-channel-avatar weq-channel-guild-avatar"
                />
                <span className="weq-channel-portrait-row-body">
                  <strong>{item.name}</strong>
                  {item.number && <small>频道号 {item.number}</small>}
                </span>
                <ChevronRight className="weq-channel-portrait-row-chevron" size={17} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function PortraitGuildSubchannels({
  info,
  joined,
  avatarUrl,
  onSelectChannel,
  onSwitchToFeed,
  onOpenOfficial,
}: {
  info: GuildInfo;
  joined: boolean;
  avatarUrl: string | undefined;
  onSelectChannel: (channelId: string) => void;
  onSwitchToFeed: () => void;
  onOpenOfficial: () => void;
}) {
  const groups = groupGuildSubchannels(info);

  return (
    <section className="weq-channel-portrait-guild-body" aria-label="子频道目录">
      <div className="weq-channel-portrait-card weq-channel-portrait-hero">
        <QqAvatar
          url={avatarUrl || info.avatarUrl}
          size={46}
          className="weq-channel-avatar weq-channel-guild-avatar"
        />
        <div className="weq-channel-portrait-hero-copy">
          <h2>{info.name}</h2>
          {info.profile ? <p>{info.profile}</p> : <p>共 {info.channels.length} 个子频道</p>}
        </div>
        {!joined && (
          <button
            type="button"
            className="weq-set-btn weq-set-btn-primary weq-channel-portrait-web-join"
            onClick={onOpenOfficial}
          >
            <ExternalLink size={14} aria-hidden />
            加入
          </button>
        )}
      </div>

      {groups.length === 0 ? (
        <EmptyState
          title="暂无可浏览的子频道"
          body="可以先看看这个频道的广场动态。"
          action={
            <button type="button" className="weq-set-btn" onClick={onSwitchToFeed}>
              查看频道动态
            </button>
          }
        />
      ) : (
        groups.map((group) => (
          <div className="weq-channel-portrait-group" key={group.id}>
            {group.name && <h3 className="weq-channel-portrait-group-title">{group.name}</h3>}
            <ul className="weq-channel-portrait-card weq-channel-portrait-list">
              {group.channels.map((channel) => {
                const kind = resolveSubchannelKind(channel.type);
                const meta = subchannelKindMeta(kind);
                return (
                  <li key={channel.id}>
                    <button
                      type="button"
                      className="weq-channel-portrait-row weq-channel-portrait-subchannel-row"
                      onClick={() => onSelectChannel(channel.id)}
                    >
                      <span className="weq-channel-portrait-subchannel-icon" data-kind={kind}>
                        <SubchannelIcon kind={kind} size={17} />
                      </span>
                      <span className="weq-channel-portrait-row-body">
                        <strong>{channel.name}</strong>
                      </span>
                      <span className="weq-channel-portrait-kind-pill">{meta.shortLabel}</span>
                      <ChevronRight
                        className="weq-channel-portrait-row-chevron"
                        size={16}
                        aria-hidden
                      />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
