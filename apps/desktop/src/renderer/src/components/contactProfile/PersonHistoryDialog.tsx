import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, useMemo } from 'react';
import { useQuery, useInfiniteQuery } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, ListTodo, Search, User, Users, X } from 'lucide-react';
import { formatDate, formatDateTime } from '@weq/time';
import type { CalendarTarget } from '@weq/service/conversation-calendar';
import type {
  HistoryFilter,
  HistoryPoint,
  HistoryScanProgress,
  HistoryStat,
  HistoryTarget,
} from '../../../../shared/person_history';
import { useQQWriteSession, type QQWriteBinding } from '../../hooks/useQQWriteSession';
import { useStableAccountScopeKey } from '../../hooks/useStableAccountScopeKey';
import { useTaskPage } from '../../hooks/useTaskPage';
import {
  CalendarNavigationContext,
  CalendarPreviewContextProvider,
  type CalendarNavigate,
} from '../../lib/calendarNavigation';
import { client, trpc } from '../../trpc/client';
import { Modal } from '../Dialog';
import { AutoPageSentinel } from '../AutoPageSentinel';
import { QqAvatar } from '../QqAvatar';
import { groupAvatarSrc } from '../../views/workspace/identity';
import '../../styles/chat-records.css';
import { LoadingIndicator, PanelLoading } from '../LoadingIndicator';
import { MessageDeviceIcon } from '../MessageDeviceIcon';
import { SegmentedControl } from '../SegmentedControl';
import { useTabActive } from '../RetainedTabs.shared';
import { ContactEmptyState, ContactInlineError, ContactSection } from './ContactRow';
import { AsyncFieldStatusIcon } from '../AsyncFieldStatusIcon';
import { CalendarDayPreview } from '../CalendarDayPreview';
import '../../styles/conversation-overview-calendar.css';
import '../../styles/contact-workspace.css';
import '../../styles/person-history.css';

type Scope = HistoryTarget['scope'];
type Request = { target: HistoryTarget; binding: QQWriteBinding };
type Selection = Request & { filter: HistoryFilter };
const tabs = [
  { value: 'names', label: '历史称呼' },
  { value: 'devices', label: '使用过的客户端' },
] as const;
const scopes = [
  { value: 'all', label: '全部' },
  { value: 'c2c', label: '私聊' },
  { value: 'group', label: '群聊' },
] as const;
const queryOptions = { retry: false, refetchOnWindowFocus: false, cacheTime: 60000 } as const;
const actionClass = 'weq-set-btn weq-history-action';
const api = client.account.personHistory;

export default function PersonHistoryDialog({
  initial,
  onClose,
  onNavigate,
  namesOnly,
}: {
  initial: HistoryTarget;
  onClose: () => void;
  onNavigate?: () => void;
  namesOnly?: boolean;
}) {
  const { binding, bindingPending, scopeKey } = useQQWriteSession(
    `person-history:${initial.uid}`,
    true,
  );
  const fallbackScopeKey = useStableAccountScopeKey(
    binding?.expectedAccountUin,
    binding?.expectedAccountConfigId,
  );
  const stableScopeKey = scopeKey ?? fallbackScopeKey;
  const effectiveNamesOnly = Boolean(namesOnly || initial.namesOnly);
  const [target, setTarget] = useState<HistoryTarget>(() =>
    effectiveNamesOnly ? { ...initial, tab: 'names' } : initial,
  );
  const id = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const navigate = useContext(CalendarNavigationContext);
  const locate: CalendarNavigate = (conversation, anchor, record) => {
    if (!navigate) return;
    onClose();
    onNavigate?.();
    navigate(conversation, anchor, record);
  };
  return (
    <Modal
      onClose={onClose}
      labelledBy={id}
      width="min(920px, calc(100vw - 24px))"
      className="weq-person-history-modal"
      centered
    >
      <div className="weq-person-history">
        <header className="weq-person-history-head">
          <h3 id={id}>
            <span data-privacy-sensitive>{target.name}</span> 的
            {effectiveNamesOnly ? '历史称呼' : '历史记录'}
          </h3>
          <button type="button" className="weq-compose-x" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div className="weq-person-history-toolbar">
          {!effectiveNamesOnly ? (
            <div className="weq-history-tabs" role="tablist" aria-label="记录类型">
              {tabs.map((option, index) => {
                const selected = target.tab === option.value;
                return (
                  <button
                    key={option.value}
                    ref={(node) => {
                      tabRefs.current[index] = node;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    className="weq-history-tab"
                    onClick={() => setTarget({ ...target, tab: option.value })}
                    onKeyDown={(event) => {
                      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                      event.preventDefault();
                      const next =
                        event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? tabs.length - 1
                            : (index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) %
                              tabs.length;
                      const nextOption = tabs[next]!;
                      setTarget({ ...target, tab: nextOption.value });
                      tabRefs.current[next]?.focus();
                    }}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          ) : (
            <strong className="weq-history-tab-static">历史称呼</strong>
          )}
          <SegmentedControl<Scope>
            label="会话范围"
            value={target.scope}
            options={target.groupCode ? [...scopes, { value: 'current', label: '本群' }] : scopes}
            onChange={(scope) => setTarget({ ...target, scope })}
          />
        </div>
        {binding ? (
          <Results
            key={`${stableScopeKey}:${target.scope}`}
            binding={binding}
            target={target}
            locate={locate}
            onClose={onClose}
          />
        ) : bindingPending ? (
          <PanelLoading>正在读取历史记录…</PanelLoading>
        ) : (
          <ContactEmptyState>暂时无法读取历史记录</ContactEmptyState>
        )}
      </div>
    </Modal>
  );
}

function formatScanPosition(scanned: HistoryScanProgress[] | undefined, scope: Scope) {
  if (!scanned?.length) return '';
  const active = scanned.filter((item) => !item.done);
  const items = active.length ? active : scanned;
  const labelKinds = scope === 'all';
  const parts: string[] = [];
  for (const item of items) {
    const prefix = labelKinds ? (item.kind === 'c2c' ? '私聊' : '群聊') : '';
    if (item.scannedTime) parts.push(`${prefix}已扫到 ${formatDate(item.scannedTime * 1000)}`);
    else if (item.scanned > 0)
      parts.push(`${prefix}已扫 ${item.scanned.toLocaleString('zh-CN')} 条`);
  }
  return parts.join('，');
}

function Results({
  binding,
  target,
  locate,
  onClose,
}: Request & { locate: CalendarNavigate; onClose: () => void }) {
  const utils = trpc.useUtils?.();
  const active = useTabActive();
  const [confirmed, setConfirmed] = useState(false);
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState<string | null>(null);
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<HistoryFilter>();
  const [focus, setFocus] = useState<{ filter: HistoryFilter; point: HistoryPoint; seq: number }>();
  const focusSeq = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [size, setSize] = useState({ names: 50, devices: 50 });
  const tab = target.tab;
  const names = tab === 'names';
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  function toggle(id: string, open: boolean) {
    setFolds((prev) => ({ ...prev, [id]: open }));
  }
  const scroll = useRef<HTMLDivElement>(null);
  const offsets = useRef({ names: 0, devices: 0 });
  const getPage = useTaskPage(active);
  const owner = useRef<string | undefined>(undefined);
  const live = useRef(false);
  const foreground = useRef<(() => void) | undefined>(undefined);
  const autoStarted = useRef(false);
  const key = ['person-history', binding, target, confirmed && !names];
  const [sampled, setSampled] = useState(false);
  const cached = useQuery({
    ...queryOptions,
    queryKey: [...key, 'stored'],
    enabled: active && !sampled,
    queryFn: ({ signal }) =>
      api.summary.query(
        { ...binding, target, recent: false, confirmed: !names && confirmed },
        { signal },
      ),
  });
  const query = useQuery({
    ...queryOptions,
    queryKey: key,
    enabled: active && (sampled || cached.isFetched),
    queryFn: async ({ signal }) => {
      const update = !sampled;
      const data = await api.summary.query(
        { ...binding, target, recent: update, confirmed: !names && confirmed },
        { signal },
      );
      if (!signal?.aborted) setSampled(true);
      return data;
    },
    refetchInterval: (data) =>
      data?.task.status === 'running' ? 1200 : data?.task.status === 'paused' ? 3000 : false,
  });
  const data = query.data ?? (cached.data?.count ? cached.data : undefined);
  const task = data?.task;
  const running = task?.status === 'running';
  useEffect(() => {
    live.current = active;
    return () => {
      live.current = false;
      autoStarted.current = false;
      foreground.current?.();
      foreground.current = undefined;
    };
  }, [active]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el) el.scrollTop = offsets.current[tab];
    return () => {
      if (el) offsets.current[tab] = el.scrollTop;
    };
  }, [tab]);
  async function control(action: 'start' | 'restart' | 'pause' | 'background') {
    setBusy(true);
    setError('');
    try {
      if (action === 'start' || action === 'restart') {
        owner.current = await getPage();
        if (!live.current) return;
        foreground.current = () => {
          void api.control
            .mutate({ ...binding, target, action: 'close', pageId: owner.current })
            .catch(() => {});
        };
      }
      await api.control.mutate({ ...binding, target, action, pageId: owner.current });
      if (action === 'pause' || action === 'background') foreground.current = undefined;
      if (action === 'background') {
        void utils?.backgroundTasks?.list?.invalidate?.();
        if (live.current) onClose();
        return;
      }
      await query.refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }
  const controlRef = useRef(control);
  controlRef.current = control;
  const loaded = Boolean(query.data);
  const taskStatus = query.data?.task.status;
  const taskBackground = query.data?.task.background;
  const taskPausedByUser = query.data?.task.pausedByUser;
  useEffect(() => {
    if (!active || !loaded || autoStarted.current) return;
    autoStarted.current = true;
    if (
      taskStatus === 'idle' ||
      taskStatus === 'completed' ||
      (taskStatus === 'paused' && !taskBackground && !taskPausedByUser)
    ) {
      void controlRef.current('start');
    }
  }, [active, loaded, taskStatus, taskBackground, taskPausedByUser]);
  const filter =
    selected &&
    (names
      ? selected.field === 'card' || selected.field === 'nickname'
      : data?.rows.some(
          (p) =>
            matches(p, selected) ||
            p.children?.some(
              (d) => matches(d, selected) || d.children?.some((v) => matches(v, selected)),
            ),
        ))
      ? selected
      : undefined;
  const searching = names && Boolean(search.trim());
  const sourceGroups = useMemo(() => {
    if (!names) return [];
    const result = new Map<string, { id: string; isNick: boolean; name: string }>();
    for (const row of data?.rows ?? []) {
      const id = row.groupCode || '';
      if (result.has(id)) continue;
      const title =
        row.groupName ||
        (row.groupCode === target.groupCode ? target.groupName : undefined) ||
        row.groupCode ||
        'QQ 昵称';
      result.set(id, { id, isNick: !row.groupCode, name: title });
    }
    return [...result.values()];
  }, [data, target.groupCode, target.groupName, names]);
  const allGroups = useMemo(() => {
    if (!names)
      return data?.rows.length ? [{ id: '', isNick: false, name: '', entries: data.rows }] : [];
    const result = new Map<
      string,
      { id: string; isNick: boolean; name: string; entries: HistoryStat[] }
    >();
    const q = search.trim().toLocaleLowerCase();
    for (const row of data?.rows ?? []) {
      const title =
        row.groupName ||
        (row.groupCode === target.groupCode ? target.groupName : undefined) ||
        row.groupCode ||
        'QQ 昵称';
      if (q && ![title, row.value, row.groupCode].some((s) => s?.toLocaleLowerCase().includes(q)))
        continue;
      const id = row.groupCode || '';
      if (!result.has(id)) result.set(id, { id, isNick: !row.groupCode, name: title, entries: [] });
      result.get(id)!.entries.push(row);
    }
    return [...result.values()];
  }, [data, search, target.groupCode, target.groupName, names]);
  const activeGroup =
    names && groupFilter !== null && sourceGroups.some((group) => group.id === groupFilter)
      ? groupFilter
      : null;
  const groups = useMemo(
    () =>
      activeGroup === null ? allGroups : allGroups.filter((group) => group.id === activeGroup),
    [allGroups, activeGroup],
  );
  const count = data?.count ?? 0;
  const preview = useContext(CalendarPreviewContextProvider);
  function conversation(point: HistoryPoint): CalendarTarget {
    const { kind, conv } = point;
    const item = preview?.conversations.find((c) => c.id === conv);
    const name =
      item?.type === 'group'
        ? item.group.name
        : item?.type === 'direct'
          ? item.otherUser.displayName
          : kind === 'group'
            ? (target.groupCode === conv ? target.groupName : undefined) ||
              data?.rows.find((r) => r.groupCode === conv)?.groupName
            : conv === target.uid
              ? target.name
              : preview?.profileByUid.get(conv)?.nick;
    const avatar = item?.type === 'group' ? item.group.avatarUrl : item?.otherUser?.avatarUrl;
    return {
      kind,
      conv,
      name: name || conv,
      avatar: avatar || (kind === 'group' ? groupAvatarSrc(conv) : null),
      ancestors: [],
    };
  }
  function selectRow(nextFilter: HistoryFilter) {
    setSelected(nextFilter);
    setFocus(undefined);
  }
  function jump(nextFilter: HistoryFilter, point: HistoryPoint) {
    focusSeq.current += 1;
    setSelected(nextFilter);
    setFocus({ filter: nextFilter, point, seq: focusSeq.current });
  }
  const activeFocus = focus && filter && matchesFilter(focus.filter, filter) ? focus : undefined;
  const visibleTotal = groups.reduce((sum, g) => {
    const collapsed = names && !searching && Boolean(closedGroups[g.id]);
    return sum + (collapsed ? 0 : g.entries.length);
  }, 0);
  const more = visibleTotal > size[tab];
  let remaining = size[tab];
  const scanPos = formatScanPosition(task?.scanned, target.scope);
  const statusLabel = data
    ? running
      ? task.background
        ? '后台扫描中'
        : data.complete && !scanPos
          ? '正在检查新增消息'
          : '扫描中'
      : task?.status === 'paused'
        ? '已暂停'
        : task?.status === 'failed'
          ? '扫描中断'
          : data.complete
            ? '已扫描本地记录'
            : error
              ? '近期及已扫描记录'
              : '正在准备扫描'
    : '';
  const statusText = data
    ? [
        statusLabel,
        running || task?.status === 'paused' || task?.status === 'failed' ? scanPos : '',
        `${count.toLocaleString()} 条消息`,
      ]
        .filter(Boolean)
        .join('，')
    : '';
  return (
    <>
      <div className="weq-history-status">
        <span role="status" data-privacy-sensitive>
          {target.scope === 'current' ? `${target.groupName || target.groupCode}：` : null}
          {statusText}
        </span>
        {data?.complete && !running && task?.status !== 'paused' && task?.status !== 'failed' ? (
          <button
            className={actionClass}
            type="button"
            disabled={busy}
            title="按当前设备标注和本地消息重新统计所选范围"
            onClick={() => {
              setSelected(undefined);
              setFocus(undefined);
              void control('restart');
            }}
          >
            重新扫描
          </button>
        ) : null}
        {running && !task.background ? (
          <button
            className={actionClass}
            type="button"
            disabled={busy}
            onClick={() => void control('background')}
          >
            <ListTodo size={14} aria-hidden />
            后台进行
          </button>
        ) : null}
        {running ||
        task?.status === 'paused' ||
        task?.status === 'failed' ||
        data?.complete ||
        error ? (
          <button
            type="button"
            disabled={busy || !data}
            className={actionClass}
            onClick={() => void control(running ? 'pause' : 'start')}
          >
            {running
              ? '暂停'
              : task?.status === 'paused'
                ? '继续扫描'
                : task?.status === 'failed' || (!data?.complete && error)
                  ? '重试扫描'
                  : '扫描新增消息'}
          </button>
        ) : null}
      </div>
      {error || task?.error ? (
        <div className="weq-history-alert" role="alert">
          {error || task?.error}
        </div>
      ) : null}
      {query.isError ? (
        data ? (
          <AsyncFieldStatusIcon
            status="error"
            label="历史记录"
            error="历史记录读取失败"
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <ContactInlineError message="历史记录读取失败" onRetry={() => void query.refetch()} />
        )
      ) : null}
      <div className={`weq-history-body${filter ? ' has-preview' : ''}`}>
        <div className="weq-history-stats">
          {names ? (
            <>
              <input
                className="weq-set-input"
                type="search"
                aria-label="搜索群名或称呼"
                placeholder="搜索群名或称呼"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  if (scroll.current) scroll.current.scrollTop = 0;
                }}
              />
              {sourceGroups.length > 1 ? (
                <div
                  className="weq-history-group-chips"
                  role="group"
                  aria-label="按来源筛选"
                  data-privacy-sensitive
                >
                  <button
                    type="button"
                    aria-pressed={activeGroup === null}
                    className={`weq-history-group-chip${activeGroup === null ? ' is-active' : ''}`}
                    onClick={() => {
                      setGroupFilter(null);
                      if (scroll.current) scroll.current.scrollTop = 0;
                    }}
                  >
                    全部
                  </button>
                  {sourceGroups.map((group) => (
                    <button
                      key={group.id || 'nick'}
                      type="button"
                      aria-pressed={activeGroup === group.id}
                      title={group.name}
                      className={`weq-history-group-chip${activeGroup === group.id ? ' is-active' : ''}`}
                      onClick={() => {
                        setGroupFilter(group.id);
                        setClosedGroups((prev) => ({ ...prev, [group.id]: false }));
                        if (scroll.current) scroll.current.scrollTop = 0;
                      }}
                    >
                      {group.isNick ? (
                        <User size={12} aria-hidden />
                      ) : (
                        <Users size={12} aria-hidden />
                      )}
                      <span>{group.name}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </>
          ) : (
            <button
              type="button"
              role="checkbox"
              aria-checked={confirmed}
              className={`weq-history-filter-check${confirmed ? ' is-checked' : ''}`}
              onClick={() => {
                setConfirmed((prev) => !prev);
                setSelected(undefined);
                setFocus(undefined);
              }}
            >
              <span className="weq-history-filter-box" aria-hidden>
                {confirmed ? <Check size={11} strokeWidth={2.8} /> : null}
              </span>
              <span>仅看已确认</span>
            </button>
          )}
          <div ref={scroll} className="weq-history-scroll" data-privacy-sensitive>
            {!data && !query.isError ? <LoadingIndicator /> : null}
            {data && !groups.length ? (
              <ContactEmptyState>
                {names && search
                  ? '未找到匹配的群或称呼'
                  : names
                    ? '未找到保存的称呼'
                    : '未找到符合条件的客户端'}
              </ContactEmptyState>
            ) : null}
            {groups.map((group) => {
              const collapsed = names && !searching && Boolean(closedGroups[group.id]);
              const items = collapsed ? [] : group.entries.slice(0, Math.max(0, remaining));
              if (!collapsed) remaining -= group.entries.length;
              if (!names && !items.length) return null;
              if (names && !collapsed && !items.length) return null;
              const list = (
                <ul className="weq-history-list">
                  {items.map((row) => (
                    <Stat
                      key={row.value}
                      row={row}
                      binding={binding}
                      target={target}
                      confirmed={!names && confirmed}
                      selected={filter}
                      select={selectRow}
                      jump={jump}
                      revision={count}
                      folds={folds}
                      toggle={toggle}
                    />
                  ))}
                </ul>
              );
              if (!names) {
                return (
                  <ContactSection key="devices" title="" hideTitle>
                    {list}
                  </ContactSection>
                );
              }
              return (
                <section
                  key={group.id || 'nick'}
                  className={`weq-history-group${group.isNick ? ' is-nick' : ''}`}
                >
                  <button
                    type="button"
                    className="weq-history-group-head"
                    aria-expanded={!collapsed}
                    disabled={searching}
                    onClick={() => {
                      if (searching) return;
                      setClosedGroups((prev) => ({ ...prev, [group.id]: !collapsed }));
                    }}
                  >
                    {group.isNick ? (
                      <User size={13} aria-hidden />
                    ) : (
                      <Users size={13} aria-hidden />
                    )}
                    <span className="weq-history-group-name" title={group.name}>
                      {group.name}
                    </span>
                    <span className="weq-history-group-count">{group.entries.length} 个称呼</span>
                    {searching ? null : collapsed ? (
                      <ChevronRight size={14} aria-hidden />
                    ) : (
                      <ChevronDown size={14} aria-hidden />
                    )}
                  </button>
                  {!collapsed ? list : null}
                </section>
              );
            })}
            <AutoPageSentinel
              active={active}
              root={scroll}
              hasMore={more}
              loading={false}
              resetKey={`${tab}:${size[tab]}`}
              onLoad={() => setSize((s) => ({ ...s, [tab]: s[tab] + 50 }))}
            />
          </div>
        </div>
        <div className="weq-history-messages">
          {filter ? (
            <Messages
              key={JSON.stringify(filter)}
              revision={count}
              target={target}
              binding={binding}
              filter={filter}
              focus={activeFocus}
              onResetFocus={() => setFocus(undefined)}
              conversation={conversation}
              locate={locate}
              close={() => {
                setSelected(undefined);
                setFocus(undefined);
              }}
            />
          ) : (
            <div className="weq-history-messages-empty">
              <ContactEmptyState>选择左侧条目预览匹配消息</ContactEmptyState>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function matchesFilter(a: HistoryFilter, b: HistoryFilter) {
  return (
    a.field === b.field &&
    a.value === b.value &&
    a.groupCode === b.groupCode &&
    a.platform === b.platform &&
    a.device === b.device
  );
}

function matches(row: HistoryStat, selected: HistoryFilter) {
  return matchesFilter(row, selected);
}

type StatProps = Request & {
  row: HistoryStat;
  selected?: HistoryFilter;
  confirmed: boolean;
  revision: number;
  folds: Record<string, boolean>;
  toggle: (id: string, open: boolean) => void;
  select: (filter: HistoryFilter) => void;
  jump: (filter: HistoryFilter, point: HistoryPoint) => void;
};

function Stat(props: StatProps) {
  const { row, binding, target, select, selected, confirmed, jump, revision, folds, toggle } =
    props;
  const subId = useId();
  const name = row.field === 'nickname' || row.field === 'card';
  const child = row.field === 'device' || row.field === 'version';
  const { field, value, groupCode, platform, device } = row;
  const filter: HistoryFilter = { field, value, groupCode, platform, device, confirmed };
  const id = JSON.stringify(filter);
  const open = folds[id] ?? field === 'platform';
  const active = selected && matches(row, selected);
  const inference =
    row.inferred && row.icon !== 'unknown'
      ? row.inferred === row.count
        ? '推测'
        : `含 ${row.inferred} 条推测`
      : '';
  const expandable = name ? row.count > 1 : !!row.children?.length;
  const titleText =
    [row.detail, row.inferred < row.count && inference].filter(Boolean).join('。') || undefined;
  return (
    <li className={`weq-history-item${child ? ' is-child' : ''}${!name ? ' is-device' : ''}`}>
      <div className={`weq-history-line${!name ? ' is-device is-branch' : ''}`}>
        {!name && expandable ? (
          <button
            type="button"
            className="weq-history-toggle"
            aria-label={`${open ? '收起' : '展开'}${value}${field === 'platform' ? '的设备' : '的版本'}`}
            aria-expanded={open}
            onClick={() => toggle(id, !open)}
          >
            {open ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
          </button>
        ) : null}
        {name ? (
          <div className={`weq-history-select${active ? ' is-active' : ''}`}>
            <button
              type="button"
              className="weq-history-stat"
              aria-pressed={!!active}
              title={titleText}
              onClick={() => select(filter)}
            >
              {row.icon ? (
                <MessageDeviceIcon
                  kind={row.icon}
                  form={row.form === 'pad' ? 'pad' : undefined}
                  inferred={row.inferred === row.count ? 'weak' : undefined}
                  label={value}
                />
              ) : null}
              <span className="weq-history-stat-label">{value}</span>
              {row.field === 'nickname' && target.nickname === row.value ? (
                <span className="weq-history-current-tag">当前</span>
              ) : null}
              <span className="weq-history-count">{row.count.toLocaleString()} 条消息</span>
              <ChevronRight size={14} aria-hidden />
            </button>
          </div>
        ) : (
          <div
            className={`weq-history-select is-device${row.icon ? ' has-icon' : ''}${active ? ' is-active' : ''}`}
          >
            {row.icon ? (
              <span className="weq-history-stat-icon" aria-hidden>
                <MessageDeviceIcon
                  kind={row.icon}
                  form={row.form === 'pad' ? 'pad' : undefined}
                  inferred={row.inferred === row.count ? 'weak' : undefined}
                  label={value}
                />
              </span>
            ) : null}
            <button
              type="button"
              className={`weq-history-stat is-device${child ? ' is-child' : ''}`}
              aria-pressed={!!active}
              aria-describedby={subId}
              title={titleText}
              onClick={() => select(filter)}
            >
              <span className="weq-history-stat-label">{value}</span>
            </button>
            <span id={subId} className="weq-history-stat-sub">
              <span className="weq-history-count">{row.count.toLocaleString()} 条</span>
              {inference ? (
                <span className="weq-history-estimate" title={inference}>
                  {row.inferred === row.count ? '推测' : '含推测'}
                </span>
              ) : null}
            </span>
            <DeviceDates row={row} jump={(point) => jump(filter, point)} />
          </div>
        )}
      </div>
      {name ? (
        <div className="weq-history-meta">
          <Dates row={row} jump={(point) => jump(filter, point)} />
          {expandable ? (
            <button
              type="button"
              className="weq-history-expand"
              aria-expanded={open}
              onClick={() => toggle(id, !open)}
            >
              <span>{open ? '收起' : '查看使用时段'}</span>
              <ChevronDown size={13} aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}
      {open && expandable ? (
        <div className={`weq-history-children${!name ? ' is-device' : ''}`}>
          {name ? (
            <Periods
              binding={binding}
              target={target}
              filter={filter}
              jump={(point) => jump(filter, point)}
              revision={revision}
            />
          ) : (
            <ul className="weq-history-list">
              {row.children?.map((item) => (
                <Stat {...props} key={item.value} row={item} />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </li>
  );
}

type DateProps = { row: HistoryStat; jump: (point: HistoryPoint) => void };

function DeviceDates({ row, jump }: DateProps) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const id = useId();
  const from = formatDate(row.first.time * 1000);
  const to = formatDate(row.last.time * 1000);
  const year = formatDate(Date.now()).slice(0, 4);
  const omitYear = from.slice(0, 4) === year && to.slice(0, 4) === year;
  const short = (date: string) => date.slice(omitYear ? 5 : 2).replaceAll('-', '/');
  const range = from === to ? short(from) : `${short(from)}–${short(to)}`;
  const first = formatDateTime(row.first.time * 1000, 'second');
  const last = formatDateTime(row.last.time * 1000, 'second');
  const timeLabel = row.count === 1 ? `出现于 ${first}` : `首次 ${first}，末次 ${last}`;
  return (
    <>
      <button
        type="button"
        className="weq-history-compact-date"
        id={id}
        data-hover-delay="0"
        aria-label={`${row.value}，${timeLabel}`}
        aria-haspopup={row.count > 1 ? 'dialog' : undefined}
        aria-expanded={row.count > 1 ? !!anchor : undefined}
        title={anchor ? undefined : timeLabel}
        onClick={(e) => (row.count === 1 ? jump(row.first) : setAnchor(e.currentTarget))}
      >
        {range}
      </button>
      {anchor ? (
        <Modal
          presentation="popover"
          anchor={anchor}
          anchorPlacement="below"
          className="weq-history-jumps"
          width={240}
          labelledBy={id}
          onClose={() => setAnchor(null)}
        >
          <div data-privacy-sensitive>
            <button
              type="button"
              data-weq-autofocus
              onClick={() => {
                setAnchor(null);
                jump(row.first);
              }}
            >
              定位首次消息<span>{first}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setAnchor(null);
                jump(row.last);
              }}
            >
              定位末次消息<span>{last}</span>
            </button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

function Dates({ row, jump, showCount = false }: DateProps & { showCount?: boolean }) {
  const from = formatDate(row.first.time * 1000).replaceAll('-', '/');
  const to = formatDate(row.last.time * 1000).replaceAll('-', '/');
  const sameDay = from === to;
  return (
    <span className={`weq-history-range${showCount ? ' is-period' : ''}`}>
      <span className="weq-history-range-dates">
        <button
          className="weq-history-date-link"
          type="button"
          title={sameDay ? `在右侧定位该日消息（${from}）` : `在右侧定位首次消息（${from}）`}
          onClick={() => jump(row.first)}
        >
          {from}
        </button>
        {!sameDay ? (
          <>
            <span className="weq-history-range-sep" aria-hidden>
              ~
            </span>
            <button
              className="weq-history-date-link"
              type="button"
              title={`在右侧定位末次消息（${to}）`}
              onClick={() => jump(row.last)}
            >
              {to}
            </button>
          </>
        ) : null}
      </span>
      {showCount ? (
        <span className="weq-history-period-count">{row.count.toLocaleString()} 条</span>
      ) : null}
    </span>
  );
}

function Periods({
  binding,
  target,
  filter,
  jump,
  revision,
}: Selection & { jump: (p: HistoryPoint) => void; revision: number }) {
  const active = useTabActive();
  const query = useInfiniteQuery({
    enabled: active,
    ...queryOptions,
    queryKey: ['person-history-periods', binding, target, filter, revision],
    keepPreviousData: true,
    queryFn: ({ pageParam = 0, signal }) =>
      api.periods.query({ ...binding, target, filter, offset: pageParam }, { signal }),
    getNextPageParam: (p) => p.nextOffset,
  });
  return (
    <div className="weq-history-periods">
      {query.isInitialLoading ? <LoadingIndicator /> : null}
      {query.data?.pages
        .flatMap((p) => p.rows)
        .map((row) => (
          <Dates key={`${row.first.conv}:${row.first.id}`} row={row} jump={jump} showCount />
        ))}
      <AutoPageSentinel
        hasMore={!!query.hasNextPage}
        loading={query.isFetchingNextPage}
        active={!query.isFetching && !query.isPreviousData && active}
        error={query.isError}
        resetKey={query.data?.pages.at(-1)?.nextOffset ?? 0}
        onLoad={() => void query.fetchNextPage()}
      />
      {query.isError ? (
        query.data?.pages.some((p) => p.rows.length > 0) ? (
          <AsyncFieldStatusIcon
            status="error"
            label="历史时段"
            error="读取时段失败"
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <ContactInlineError message="读取时段失败" onRetry={() => void query.refetch()} />
        )
      ) : null}
    </div>
  );
}

function Messages({
  binding,
  target,
  filter,
  focus,
  onResetFocus,
  conversation,
  revision,
  locate,
  close,
}: Selection & {
  revision: number;
  focus?: { point: HistoryPoint; seq: number };
  onResetFocus: () => void;
  conversation: (p: HistoryPoint) => CalendarTarget;
  locate: CalendarNavigate;
  close: () => void;
}) {
  const context = useContext(CalendarPreviewContextProvider);
  const [chosen, setChosen] = useState('');
  const query = useQuery({
    ...queryOptions,
    queryKey: ['person-history-conversations', binding, target, filter, revision],
    keepPreviousData: true,
    queryFn: ({ signal }) => api.conversations.query({ ...binding, target, filter }, { signal }),
  });
  const list = query.data ?? [];
  const current =
    (focus
      ? list.find((c) => c.last.kind === focus.point.kind && c.last.conv === focus.point.conv)
      : undefined) ??
    list.find((c) => c.last.conv === chosen) ??
    list[0];
  const active = current && conversation(current.last);
  const anchor =
    focus &&
    current &&
    focus.point.kind === current.last.kind &&
    focus.point.conv === current.last.conv
      ? { id: focus.point.id, time: focus.point.time, seq: focus.seq }
      : undefined;
  return (
    <>
      {!current || !context ? (
        <button className={actionClass} onClick={close} type="button">
          返回统计
        </button>
      ) : null}
      {query.isInitialLoading ? <LoadingIndicator /> : null}
      {query.isError ? (
        current ? (
          <AsyncFieldStatusIcon
            status="error"
            label="历史消息"
            error="读取消息失败"
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <ContactInlineError message="读取消息失败" onRetry={() => void query.refetch()} />
        )
      ) : null}
      {query.isSuccess && !current ? <ContactEmptyState>未找到匹配消息</ContactEmptyState> : null}
      {current && active && context ? (
        <CalendarDayPreview
          key={current.last.conv}
          target={active}
          conversationTitle={
            list.length > 1 ? (
              <ConversationPicker
                current={active}
                list={list}
                conversation={conversation}
                onSelect={(conv) => {
                  onResetFocus();
                  setChosen(conv);
                }}
              />
            ) : undefined
          }
          history={{
            target,
            filter,
            count: current.count,
            anchor,
            onJumpLatest: () => {
              setChosen(current.last.conv);
              onResetFocus();
            },
          }}
          binding={binding}
          context={context}
          locating={false}
          onClose={close}
          onJumpToConversation={() => locate(active, anchor ? focus!.point : current.last)}
          onLocateMessage={locate}
        />
      ) : null}
    </>
  );
}

function ConversationPicker({
  current,
  list,
  conversation,
  onSelect,
}: {
  current: CalendarTarget;
  list: { last: HistoryPoint; count: number }[];
  conversation: (point: HistoryPoint) => CalendarTarget;
  onSelect: (conv: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [search, setSearch] = useState('');
  const id = useId();
  const needle = search.trim().toLowerCase();
  const [limit, setLimit] = useState(50);
  const options = useMemo(
    () =>
      anchor
        ? list.map(({ last, count }) => ({
            ...conversation(last),
            count,
          }))
        : [],
    [anchor, list, conversation],
  );
  const matches = options.filter(
    ({ name, conv }) => !needle || name.toLowerCase().includes(needle) || conv.includes(needle),
  );
  function close() {
    setLimit(50);
    setAnchor(null);
    setSearch('');
  }
  return (
    <>
      <button
        type="button"
        className="weq-history-title"
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        title="切换会话"
        onClick={(event) => setAnchor(event.currentTarget)}
      >
        <span>{current.name}</span>
        <ChevronDown size={15} aria-hidden />
      </button>
      {anchor ? (
        <Modal
          presentation="popover"
          anchor={anchor.closest<HTMLElement>('.weq-compose-titlewrap') ?? anchor}
          anchorPlacement="below"
          width={320}
          labelledBy={id}
          onClose={close}
        >
          <div className="weq-record-sender-picker">
            <div className="weq-record-search-input">
              <Search size={16} aria-hidden />
              <input
                id={id}
                type="search"
                data-weq-autofocus
                aria-label="搜索会话"
                placeholder="搜索会话"
                value={search}
                onChange={(event) => {
                  setLimit(50);
                  setSearch(event.target.value);
                }}
              />
            </div>
            <div className="weq-record-sender-options" key={needle}>
              {matches.slice(0, limit).map(({ conv, name, avatar, count }) => (
                <button
                  key={conv}
                  type="button"
                  className="weq-history-option"
                  aria-pressed={current.conv === conv}
                  onClick={() => {
                    close();
                    onSelect(conv);
                  }}
                >
                  <QqAvatar url={avatar} size={28} className="weq-record-sender-avatar" />
                  <span title={name}>{name}</span>
                  <small>{count.toLocaleString()} 条</small>
                  {current.conv === conv ? <Check size={16} aria-hidden /> : null}
                </button>
              ))}
              <AutoPageSentinel
                rootSelector=".weq-record-sender-options"
                hasMore={matches.length > limit}
                loading={false}
                resetKey={`${needle}:${limit}`}
                onLoad={() => setLimit((n) => n + 50)}
              />
              {!matches.length ? <ContactEmptyState>未找到匹配会话</ContactEmptyState> : null}
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
