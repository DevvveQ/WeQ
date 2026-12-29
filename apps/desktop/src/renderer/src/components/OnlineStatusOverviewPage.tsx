import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowUpWideNarrow,
  RefreshCw,
  Search,
  Smartphone,
  Users,
} from 'lucide-react';
import { formatUnixTime } from '@weq/time';
import { client, trpc } from '../trpc/client';
import { resolveAvatar } from '../lib/avatarResolver';
import { AvatarPicture } from './AvatarPicture';
import { EmptyState } from './EmptyState';
import { PageShell } from './PageShell';
import { useToast } from './Toast.shared';
import { useRestrictedMode } from '../state/restrictedMode';
import '../styles/online-status-overview.css';

type SortKey = 'default' | 'name' | 'status' | 'statusUpdated' | 'lastOnline';
type Profile = Awaited<ReturnType<typeof client.account.getProfilesByUids.query>>[number];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultSortDirection(key: SortKey): 'asc' | 'desc' {
  return key === 'statusUpdated' || key === 'lastOnline' ? 'desc' : 'asc';
}

function statusDisplay(entry: { statusLabel: string; statusText?: string }): string {
  return entry.statusText?.trim() || entry.statusLabel;
}

function statusTone(status: number, text?: string): 'online' | 'away' | 'offline' {
  const value = text?.trim() ?? '';
  if (/离开|忙碌|请勿打扰|隐身/.test(value)) return 'away';
  if (status === 0 || status === 20 || value === '离线') return 'offline';
  if (status === 10 || status === 11) return 'online';
  return 'away';
}

function formatSeconds(value: number | undefined): string {
  return value ? formatUnixTime(value) : '—';
}

export function OnlineStatusOverviewPage({ onClose }: { onClose?: () => void }) {
  const pushToast = useToast((state) => state.push);
  const utils = trpc.useUtils();
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [keyword, setKeyword] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  const access = trpc.account.getGroupAlbumAccessState.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 4000,
  });
  const capabilityMode = useRestrictedMode((state) => state.capabilityMode);
  const onlineAvailable = Boolean(
    access.data &&
      !access.data.accountIsStatic &&
      !access.data.safeMode &&
      access.data.qqOnline &&
      access.data.attachEnabled &&
      access.data.hasA2 &&
      access.data.hasD2 &&
      access.data.hasD2Key &&
      access.data.hasGuid &&
      access.data.hasUid !== false &&
      access.data.needsMemoryRead !== true &&
      access.data.ssoReady !== false &&
      !access.data.credentialsIssue,
  );
  const modeStatusText = useMemo(() => {
    const data = access.data;
    if (!data || onlineAvailable) return null;
    if (data.accountIsStatic) return '静态备份';
    if (data.safeMode) return '安全模式已暂停在线能力';
    if (!data.attachEnabled) {
      if (capabilityMode === 'read-only') return '只读模式';
      if (capabilityMode === 'local') return '本地模式';
      return '未启用 QQ 在线能力';
    }
    if (!data.qqOnline) return 'QQ 未在线';
    return '在线凭据未就绪';
  }, [access.data, capabilityMode, onlineAvailable]);
  const refreshBlockedTitle = useMemo(() => {
    if (onlineAvailable) return undefined;
    if (access.isError) return '暂时无法确认在线状态，当前显示本地记录';
    const data = access.data;
    if (!data) return undefined;
    if (data.accountIsStatic) return '静态备份不支持在线刷新，当前显示本地记录';
    if (data.safeMode) return '安全模式下已暂停在线能力，请正常重启 WeQ 后刷新';
    if (!data.attachEnabled) return '当前未启用 QQ 在线能力，请在「QQ 能力档位」切换后刷新';
    if (!data.qqOnline) return '当前账号未登录 QQ，暂时显示本地记录';
    return '在线凭据尚未就绪，暂时显示本地记录';
  }, [access.data, access.isError, onlineAvailable]);

  const overview = trpc.account.getOnlineStatusOverview.useQuery(undefined, { enabled: loaded });
  const profiles = trpc.account.listProfiles.useQuery({ limit: 2000 });
  const buddies = trpc.account.listBuddies.useQuery({ limit: 2000 });
  const [extraProfiles, setExtraProfiles] = useState<Profile[]>([]);

  const runRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await client.account.refreshOnlineStatusList.mutate();
      void utils.account.getContactOnlineStatusMeta.invalidate();
    } catch (error) {
      pushToast({ tone: 'warning', title: '刷新失败', message: errorMessage(error) });
    } finally {
      setRefreshing(false);
      setLoaded(true);
      void utils.account.getOnlineStatusOverview.invalidate();
    }
  }, [pushToast, utils]);

  const started = useRef(false);
  useEffect(() => {
    if (started.current || !access.isFetched) return;
    started.current = true;
    if (onlineAvailable) {
      void runRefresh();
    } else {
      setRefreshing(false);
      setLoaded(true);
    }
  }, [access.isFetched, onlineAvailable, runRefresh]);

  const overviewError = overview.error;
  useEffect(() => {
    if (!overviewError) return;
    pushToast({ tone: 'error', title: '读取在线状态失败', message: errorMessage(overviewError) });
  }, [overviewError, pushToast]);

  const profileByUid = useMemo(() => {
    const map = new Map<string, Profile>();
    for (const profile of profiles.data ?? []) map.set(profile.uid, profile);
    for (const profile of extraProfiles) map.set(profile.uid, profile);
    return map;
  }, [profiles.data, extraProfiles]);
  const buddyByUid = useMemo(
    () => new Map((buddies.data ?? []).map((buddy) => [buddy.uid, buddy])),
    [buddies.data],
  );

  const entryUidsKey = useMemo(
    () =>
      (overview.data?.entries ?? [])
        .map((entry) => entry.uid)
        .sort()
        .join('\n'),
    [overview.data],
  );
  useEffect(() => {
    if (!entryUidsKey || !profiles.isFetched) return;
    const missing = [...new Set(entryUidsKey.split('\n'))].filter(
      (uid) => uid && !profileByUid.has(uid),
    );
    if (!missing.length) return;
    let cancelled = false;
    void (async () => {
      const fetched: Profile[] = [];
      for (let index = 0; index < missing.length; index += 200) {
        try {
          const chunk = await client.account.getProfilesByUids.query({
            uids: missing.slice(index, index + 200),
          });
          fetched.push(...chunk);
        } catch {
          // 缺资料时仍按未命名展示，不影响列表读取。
        }
      }
      if (cancelled || !fetched.length) return;
      setExtraProfiles((current) => {
        const merged = new Map(current.map((profile) => [profile.uid, profile]));
        for (const profile of fetched) merged.set(profile.uid, profile);
        return [...merged.values()];
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [entryUidsKey, profileByUid, profiles.isFetched]);

  const rows = useMemo(() => {
    const entries = overview.data?.entries ?? [];
    return entries.map((entry) => {
      const profile = profileByUid.get(entry.uid);
      const buddy = buddyByUid.get(entry.uid);
      const uin =
        (profile?.uin && profile.uin !== '0' ? profile.uin : '') ||
        (buddy?.uin && buddy.uin !== '0' ? buddy.uin : '') ||
        entry.uin ||
        '';
      const name =
        [profile?.remark, profile?.nick].find((value) => value?.trim())?.trim() || '未命名';
      const avatarUrl = resolveAvatar({ uin, profileAvatarUrl: profile?.avatarUrl });
      const searchText = [
        name,
        profile?.nick,
        profile?.remark,
        profile?.qid,
        buddy?.qid,
        uin,
        entry.uid,
        entry.statusLabel,
        entry.statusText,
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase();
      return { entry, name, avatarUrl, searchText };
    });
  }, [overview.data, profileByUid, buddyByUid]);

  const visibleRows = useMemo(() => {
    const needle = keyword.trim().toLocaleLowerCase();
    const filtered = needle ? rows.filter((row) => row.searchText.includes(needle)) : rows;
    const compare = (a: (typeof rows)[number], b: (typeof rows)[number]): number => {
      const pinned =
        Number(Boolean(b.entry.sameScreenOnline)) - Number(Boolean(a.entry.sameScreenOnline));
      if (pinned) return pinned;
      let diff = 0;
      switch (sortKey) {
        case 'name':
          diff = a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
          break;
        case 'status':
          diff =
            Number(statusTone(a.entry.status, a.entry.statusText) !== 'online') -
            Number(statusTone(b.entry.status, b.entry.statusText) !== 'online');
          break;
        case 'statusUpdated':
          diff = (a.entry.statusUpdatedAt ?? 0) - (b.entry.statusUpdatedAt ?? 0);
          break;
        case 'lastOnline':
          diff = (a.entry.lastOnlineAt ?? 0) - (b.entry.lastOnlineAt ?? 0);
          break;
        default:
          diff =
            Number(statusTone(a.entry.status, a.entry.statusText) !== 'online') -
              Number(statusTone(b.entry.status, b.entry.statusText) !== 'online') ||
            (b.entry.lastOnlineAt ?? 0) - (a.entry.lastOnlineAt ?? 0);
          break;
      }
      if (!diff && sortKey !== 'default')
        diff = a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
      return sortDir === 'desc' ? -diff : diff;
    };
    return [...filtered].sort(compare);
  }, [rows, keyword, sortKey, sortDir]);

  const meta = overview.data
    ? overview.data.source === 'protocol' && overview.data.queriedAt
      ? modeStatusText
        ? `更新于 ${formatUnixTime(Math.floor(overview.data.queriedAt / 1000))}（${modeStatusText}）`
        : `更新于 ${formatUnixTime(Math.floor(overview.data.queriedAt / 1000))}`
      : modeStatusText
        ? `本地记录（${modeStatusText}）`
        : '本地记录'
    : modeStatusText
      ? `本地记录（${modeStatusText}）`
      : undefined;
  const loading = !loaded || (refreshing && !overview.data) || overview.isLoading;

  return (
    <div className="weq-os-page">
      <PageShell
        title="好友在线状态"
        icon={<Users size={17} />}
        meta={meta}
        onClose={onClose}
        actions={
          <button
            type="button"
            className="weq-os-refresh"
            onClick={() => void runRefresh()}
            disabled={refreshing || (access.isFetched && !onlineAvailable)}
            title={refreshing ? '正在刷新' : (refreshBlockedTitle ?? '刷新')}
            aria-label="刷新在线状态"
          >
            <RefreshCw size={15} className={refreshing ? 'weq-spin' : undefined} aria-hidden />
            <span>刷新</span>
          </button>
        }
      >
        <div className="weq-os-toolbar">
          <label className="weq-os-search">
            <Search size={15} aria-hidden />
            <input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索昵称或 QQ"
              aria-label="搜索好友在线状态"
            />
          </label>
          <div className="weq-os-sort">
            <select
              value={sortKey}
              onChange={(event) => {
                const next = event.target.value as SortKey;
                setSortKey(next);
                setSortDir(defaultSortDirection(next));
              }}
              aria-label="排序方式"
            >
              <option value="default">默认排序</option>
              <option value="name">昵称</option>
              <option value="status">在线状态</option>
              <option value="statusUpdated">状态更新时间</option>
              <option value="lastOnline">最后在线</option>
            </select>
            <button
              type="button"
              className="weq-os-sort-dir"
              onClick={() => setSortDir((current) => (current === 'asc' ? 'desc' : 'asc'))}
              disabled={sortKey === 'default'}
              title={sortDir === 'asc' ? '升序' : '降序'}
              aria-label={sortDir === 'asc' ? '升序' : '降序'}
            >
              {sortDir === 'asc' ? (
                <ArrowUpWideNarrow size={15} aria-hidden />
              ) : (
                <ArrowDownWideNarrow size={15} aria-hidden />
              )}
            </button>
          </div>
        </div>

        <div className="weq-os-body">
          {loading ? (
            <div className="weq-os-loading" role="status">
              <RefreshCw size={18} className="weq-spin" aria-hidden />
              <span>读取中…</span>
            </div>
          ) : overview.isError ? (
            <EmptyState
              icon={<Users />}
              title="读取失败"
              action={
                <button
                  type="button"
                  className="weq-os-retry"
                  onClick={() => void (onlineAvailable ? runRefresh() : overview.refetch())}
                >
                  重试
                </button>
              }
            />
          ) : visibleRows.length === 0 ? (
            <EmptyState
              compact
              icon={<Users />}
              title={keyword.trim() ? '没有匹配结果' : '暂无记录'}
              body={!keyword.trim() && refreshBlockedTitle ? refreshBlockedTitle : undefined}
            />
          ) : (
            <div className="weq-os-table-wrap">
              <table className="weq-os-table">
                <thead>
                  <tr>
                    <th>好友</th>
                    <th>在线状态</th>
                    <th>状态更新时间</th>
                    <th>最后在线</th>
                    <th>同屏在线</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((row, index) => {
                    const { entry } = row;
                    const status = statusDisplay(entry);
                    const tone = statusTone(entry.status, status);
                    const sameScreen = entry.sameScreenOnline;
                    return (
                      <tr
                        key={entry.uid}
                        className={sameScreen ? 'is-same-screen' : undefined}
                        style={{ animationDelay: `${Math.min(index, 12) * 18}ms` }}
                      >
                        <td>
                          <span className="weq-os-friend">
                            <AvatarPicture className="weq-os-avatar" src={row.avatarUrl} />
                            <span className="weq-os-name" title={row.name}>
                              {row.name}
                            </span>
                          </span>
                        </td>
                        <td title={status}>
                          <span className={`weq-os-status is-${tone}`}>
                            <i aria-hidden />
                            {status}
                          </span>
                        </td>
                        <td className="weq-number">{formatSeconds(entry.statusUpdatedAt)}</td>
                        <td className="weq-number">{formatSeconds(entry.lastOnlineAt)}</td>
                        <td>
                          {sameScreen === undefined ? (
                            '—'
                          ) : sameScreen ? (
                            <span className="weq-os-same">
                              <Smartphone size={13} strokeWidth={2.2} aria-hidden />是
                            </span>
                          ) : (
                            '否'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </PageShell>
    </div>
  );
}
