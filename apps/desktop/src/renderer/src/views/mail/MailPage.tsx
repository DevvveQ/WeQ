import { AnimatedDetails } from '../../components/AnimatedDetails';
import { ToolbarLabel } from '../../components/CompactToolbar';
import { observeCompactToolbar } from '../../components/CompactToolbar.shared';
import { NumericText } from '../../components/NumericText';
import { formatDateTime } from '@weq/time';
import { TimeLabel } from '../../components/TimeLabel';
import { ReminderDot } from '../../components/ReminderBadge';
import { EmptyState } from '../../components/EmptyState';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { changePreference, usePreferenceValue } from '../../lib/clientPreferences';
import { MailListResizeHandle } from './MailListResizeHandle';
import { z } from 'zod/v3';
import { usePageState } from '../../components/PageSnapshots.shared';
import { pageValue } from '../../lib/pageSnapshots';
import {
  AlertCircle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  FilePenLine,
  Folder,
  Forward,
  Inbox,
  Link,
  LoaderCircle,
  Mail,
  MailOpen,
  Paperclip,
  PenLine,
  RefreshCw,
  Reply,
  ReplyAll,
  Search,
  SearchX,
  Send,
  Settings,
  Star,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import type {
  MailAction,
  MailDetail,
  MailEvent,
  MailFolder,
  MailMutation,
  MailPage as MailPageData,
  MailStatus,
  MailSummary,
} from '@weq/service/mail';
import {
  DEFAULT_MAIL_IMAGE_DISPLAY_MODE,
  SYSTEM_MAIL_FOLDERS,
  type MailImageDisplayMode,
} from '@weq/service/mail-wire';
import { useDialog } from '../../components/Dialog.shared';
import { CheckPill } from '../../components/settings/controls';
import { useToastApi } from '../../components/Toast.shared';
import { rememberTaskCreated } from '../../lib/taskNotifications';
import type { MailApi } from './api';
import { MailBody } from './MailBody';
import { MailComposer } from './MailComposer';
import {
  addressText,
  draftFromMail,
  formatMailSize,
  formatMailTime,
  mailError,
  newMailDraft,
  plainMailText,
  type MailDraft,
} from './content';
import '../../styles/mail.css';
import type { ExportSavePolicy } from '@weq/service';
import { useExportSavePolicy } from '../../hooks/useExportSavePolicy';
import { ServerSavePrompt } from '../../components/ServerSavePrompt';
import { IS_WEB } from '../../lib/target.shared';
import { isRemoteClient } from '../../lib/remoteClient';
import { useQQReadActivity } from '../../hooks/useQQAutoRefresh';
import { useStableCallback } from '../../hooks/useStableCallback';
import { readWithRetry } from '../../lib/autoRead';
import { useMultiSelection } from '../../hooks/useMultiSelection';
import { useRequestContentExport } from '../../state/contentSelection.shared';
import { useMobileBack } from '../../hooks/useMobileNavigation';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import type { MailOpenTarget } from '../../lib/mailNavigation';
import { scrollToNewest } from '../../lib/scrollToNewest';
import { APP_NAVIGATION } from '../../lib/appNavigation';
import { useRestrictedMode } from '../../state/restrictedMode';

const MailHeaderIcon = APP_NAVIGATION.mail.icon;

const initialStatus: MailStatus = {
  state: 'disconnected',
  unread: 0,
  notifications: false,
  lastSync: null,
  error: null,
};
const emptyPage: MailPageData = { items: [], page: 0, total: 0, unread: 0, hasMore: false };

function newestArrival(previous: MailSummary[], incoming: MailSummary[]): string | undefined {
  const ids = new Set(previous.map(({ id }) => id));
  const latestTime = previous.reduce((latest, item) => Math.max(latest, item.time), 0);
  let newest: MailSummary | undefined;
  for (const item of incoming) {
    if (!ids.has(item.id) && item.time >= latestTime && (!newest || item.time > newest.time))
      newest = item;
  }
  return newest?.id;
}

function applyMailMutationToPage(
  current: MailPageData,
  mutation: Pick<MailMutation, 'action' | 'ids'>,
  context: { folderId: number; unreadOnly: boolean },
): MailPageData {
  const idSet = new Set(mutation.ids);
  if (!idSet.size || !current.items.some((item) => idSet.has(item.id))) return current;
  if (mutation.action === 'read') {
    if (context.unreadOnly) {
      let removed = 0;
      let removedUnread = 0;
      const items = current.items.filter((item) => {
        if (!idSet.has(item.id)) return true;
        removed += 1;
        if (item.unread) removedUnread += 1;
        return false;
      });
      return {
        ...current,
        items,
        total: Math.max(0, current.total - removed),
        unread: Math.max(0, current.unread - removedUnread),
      };
    }
    let delta = 0;
    const items = current.items.map((item) => {
      if (!idSet.has(item.id) || !item.unread) return item;
      delta += 1;
      return { ...item, unread: false };
    });
    return delta ? { ...current, items, unread: Math.max(0, current.unread - delta) } : current;
  }
  if (mutation.action === 'unread') {
    let delta = 0;
    const items = current.items.map((item) => {
      if (!idSet.has(item.id) || item.unread) return item;
      delta += 1;
      return { ...item, unread: true };
    });
    return delta ? { ...current, items, unread: current.unread + delta } : current;
  }
  if (mutation.action === 'star') {
    let changed = false;
    const items = current.items.map((item) => {
      if (!idSet.has(item.id) || item.starred) return item;
      changed = true;
      return { ...item, starred: true };
    });
    return changed ? { ...current, items } : current;
  }
  if (mutation.action === 'unstar') {
    if (context.folderId === 2) {
      let removed = 0;
      let removedUnread = 0;
      const items = current.items.filter((item) => {
        if (!idSet.has(item.id)) return true;
        removed += 1;
        if (item.unread) removedUnread += 1;
        return false;
      });
      return {
        ...current,
        items,
        total: Math.max(0, current.total - removed),
        unread: Math.max(0, current.unread - removedUnread),
      };
    }
    let changed = false;
    const items = current.items.map((item) => {
      if (!idSet.has(item.id) || !item.starred) return item;
      changed = true;
      return { ...item, starred: false };
    });
    return changed ? { ...current, items } : current;
  }
  if (mutation.action === 'trash' && context.folderId !== 5) {
    let removed = 0;
    let removedUnread = 0;
    const items = current.items.filter((item) => {
      if (!idSet.has(item.id)) return true;
      removed += 1;
      if (item.unread) removedUnread += 1;
      return false;
    });
    return {
      ...current,
      items,
      total: Math.max(0, current.total - removed),
      unread: Math.max(0, current.unread - removedUnread),
    };
  }
  return current;
}

function folderIcon(id: number) {
  return id === 1
    ? Inbox
    : id === 2
      ? Star
      : id === 3
        ? Send
        : id === 4
          ? FilePenLine
          : id === 5
            ? Trash2
            : Folder;
}

export function MailPage({
  api,
  selfEmail,
  active = true,
  searchTarget,
  settingsOpen = false,
  imageDisplayMode = DEFAULT_MAIL_IMAGE_DISPLAY_MODE,
  onToggleSettings,
}: {
  api: MailApi;
  selfEmail: string;
  active?: boolean;
  searchTarget?: MailOpenTarget | null;
  settingsOpen?: boolean;
  imageDisplayMode?: MailImageDisplayMode;
  onToggleSettings?: (trigger: HTMLButtonElement) => void;
}) {
  const notificationToast = useToastApi();
  const save = useExportSavePolicy();
  const requestExport = useRequestContentExport();
  const activity = useQQReadActivity(active, { remoteCache: true });
  const restrictedReasons = useRestrictedMode((state) => state.reasons);
  const accountIsStatic = useRestrictedMode((state) => state.accountIsStatic);
  const capabilityMode = useRestrictedMode((state) => state.capabilityMode);
  const mailModeRestriction = useMemo(() => {
    if (accountIsStatic) {
      return {
        title: '静态备份不支持连接邮箱',
        body: '当前打开的是静态备份（离线快照），无法在线连接 QQ 邮箱。请切换到本机 QQ 账号后再使用邮箱功能。',
        canOpenCapability: false,
      };
    }
    if (restrictedReasons.some((reason) => reason.code === 'safe-mode')) {
      return {
        title: '安全模式已暂停在线能力',
        body: '当前以安全模式启动，已暂停 QQ 邮箱等在线功能。请正常重启 WeQ 后再连接邮箱。',
        canOpenCapability: false,
      };
    }
    if (
      capabilityMode === 'read-only' ||
      capabilityMode === 'local' ||
      restrictedReasons.some((reason) => reason.code === 'disabled')
    ) {
      return {
        title:
          capabilityMode === 'read-only'
            ? '当前为只读模式，邮箱未连接'
            : capabilityMode === 'local'
              ? '当前为本地模式，邮箱未连接'
              : 'QQ 在线能力未启用',
        body: '连接 QQ 邮箱需要启用 QQ 在线能力。请在「QQ 能力档位」切换为在线模式或完整模式后重试。',
        canOpenCapability: true,
      };
    }
    return null;
  }, [accountIsStatic, capabilityMode, restrictedReasons]);
  const initialCachedStatus = api.cachedStatus?.() ?? null;
  const [status, setStatus] = useState<MailStatus>(() => initialCachedStatus ?? initialStatus);
  const [statusChecked, setStatusChecked] = useState<boolean>(
    () => initialCachedStatus !== null && initialCachedStatus.state !== 'disconnected',
  );
  const savedWidth = usePreferenceValue('mailListWidth');
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const layout = useRef<HTMLDivElement>(null);
  const [maxListWidth, setMaxListWidth] = useState(560);
  useLayoutEffect(() => {
    const element = layout.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      const folders = element.querySelector('.weq-mail-folders')?.getBoundingClientRect();
      const folderWidth = folders && folders.width < width - 10 ? folders.width : 0;
      setMaxListWidth(Math.max(280, Math.min(560, width - folderWidth - 366)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [status.state, active]);
  useEffect(() => setDragWidth(null), [savedWidth]);
  const listWidth = Math.min(dragWidth ?? savedWidth, maxListWidth);
  const [folders, setFolders] = useState<MailFolder[]>(
    () => api.cachedFolders?.() ?? [...SYSTEM_MAIL_FOLDERS],
  );
  const [folderId, setFolderId] = usePageState('folder', 1, pageValue.number),
    [pageNumber, setPageNumber] = usePageState('page', 0, pageValue.number);
  const [unreadOnly, setUnreadOnly] = usePageState('unread', false, pageValue.boolean),
    [query, setQuery] = usePageState('query', '', pageValue.string),
    [keyword, setKeyword] = usePageState('keyword', '', pageValue.string);
  const [page, setPage] = useState(emptyPage),
    [loading, setLoading] = useState(false);
  const [refreshingList, setRefreshingList] = useState(false);
  const [listRefreshRevision, requestListRefresh] = useState(0);
  const pendingListRefresh = useRef<string | null>(null);
  const listHead = useRef<{ api: MailApi; key: string; items: MailSummary[] } | null>(null);
  const rows = useRef<HTMLDivElement>(null);
  const [newest, setNewest] = useState<{ key: string; id: string } | null>(null);
  const [selectedId, setSelectedId] = usePageState<string | null>(
      'selected',
      null,
      pageValue.optionalString,
    ),
    [detail, setDetail] = useState<MailDetail | null>(null),
    [reading, setReading] = useState(false);
  const [threadRoot, setThreadRoot] = useState<string | null>(null);
  const reader = useRef<HTMLDivElement>(null);
  const singleColumn = useMobileWebLayout();
  const backToList = () => {
    setThreadRoot(null);
    setSelectedId(null);
    setDetail(null);
  };
  useMobileBack(
    active && status.state === 'ready' && Boolean(selectedId),
    backToList,
    30,
    () => reader.current,
  );
  useMobileBack(
    active && status.state === 'ready' && Boolean(threadRoot && selectedId !== threadRoot),
    () => setSelectedId(threadRoot),
    40,
    () => reader.current,
  );
  const [checked, setChecked] = useState<string[]>([]),
    [actionBusy, setActionBusy] = useState(false);
  const selectionAnchor = useRef<string | null>(null);
  const mailIds = useMemo(() => page.items.map((item) => item.id), [page.items]);
  const checkedIds = useMemo(() => new Set(checked), [checked]);
  const clearChecked = useCallback(() => {
    selectionAnchor.current = null;
    setChecked([]);
  }, []);
  const [draft, setDraft] = usePageState<MailDraft | null>(
      'draft',
      null,
      z
        .object({
          key: z.string(),
          to: z.string(),
          cc: z.string(),
          bcc: z.string(),
          subject: z.string(),
          content: z.string(),
          plainText: z.boolean(),
          attachments: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              size: z.number(),
              big: z.boolean(),
              available: z.boolean(),
            }),
          ),
          replyId: z.string().optional(),
          forwardId: z.string().optional(),
          draftId: z.string().optional(),
          unsaved: z.boolean().optional(),
        })
        .nullable(),
      true,
    ),
    [showCompose, setShowCompose] = usePageState('compose-open', false, pageValue.boolean),
    [composeBusy, setComposeBusy] = useState(false),
    [composeDirty, setComposeDirty] = useState(false);
  const detailOpen = Boolean(selectedId || showCompose);
  const [revision, setRevision] = useState(0),
    [error, setError] = useState('');
  const [failedListRequest, setFailedListRequest] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const download = useRef<AbortController | null>(null),
    mounted = useRef(true),
    composeVisible = useRef(showCompose);
  const loadSequence = useRef(0),
    readSequence = useRef(0);
  // 仅记录成功读取的请求；恢复窗口时复用内容，中断或失败的请求仍可重试。
  const loadedList = useRef<{ api: MailApi; key: string } | null>(null);
  const loadedFolders = useRef<{ api: MailApi; revision: number } | null>(null);
  const loadedRead = useRef<{
    api: MailApi;
    id: string;
    revision: number;
  } | null>(null);
  const lastEpoch = useRef<string | undefined>(undefined);
  const lastStatusVersion = useRef(-1);
  const lastFoldersVersion = useRef(-1);
  const syncEpoch = useCallback((epoch?: string) => {
    if (!epoch || lastEpoch.current === epoch) return;
    lastEpoch.current = epoch;
    lastStatusVersion.current = -1;
    lastFoldersVersion.current = -1;
  }, []);
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  composeVisible.current = showCompose;
  const ready = status.state === 'ready';
  const headKey = JSON.stringify([folderId, unreadOnly, keyword]);
  const listRequestKey = JSON.stringify([folderId, pageNumber, unreadOnly, keyword, revision]);
  const listFailed = failedListRequest === listRequestKey;
  useLayoutEffect(() => {
    if (!newest) return;
    const list = rows.current;
    if (!active || newest.key !== headKey || pageNumber !== 0 || !list) {
      setNewest(null);
      return;
    }
    const reveal = () => {
      if (!list.clientHeight) return false;
      const item = list.querySelector<HTMLElement>(`[data-mail-id="${CSS.escape(newest.id)}"]`);
      if (item) scrollToNewest(list, item === list.firstElementChild ? undefined : item);
      setNewest(null);
      return true;
    };
    if (reveal()) return;
    // 窄屏阅读时列表隐藏，返回列表后再定位。
    const observer = new ResizeObserver(() => {
      if (reveal()) observer.disconnect();
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [active, headKey, newest, pageNumber]);
  const multi = useMultiSelection({
    ids: mailIds,
    selected: checkedIds,
    onChange: (next) => setChecked([...next]),
    enabled: active && ready && !showCompose,
    normalClick: 'passthrough',
    anchorRef: selectionAnchor,
  });
  const setRows = useCallback(
    (element: HTMLDivElement | null) => {
      rows.current = element;
      multi.rootProps.ref(element);
    },
    [multi.rootProps.ref],
  );
  const selectedFolder = folders.find((item) => item.id === folderId);
  const selection = checked.length ? checked : selectedId ? [selectedId] : [];
  const markReadLabel = selection.length ? '标为已读' : '全部标为已读';
  const chooseFolder = useCallback(
    (id: number): void => {
      loadedRead.current = null;
      setThreadRoot(null);
      setPage(emptyPage);
      setFolderId(id);
      setPageNumber(0);
      setSelectedId(null);
      setDetail(null);
      clearChecked();
      setKeyword('');
      setQuery('');
      setShowCompose(false);
      // 重选当前文件夹时查询参数不变，也必须显式重新读取列表。
      setRevision((value) => value + 1);
    },
    [clearChecked, setSelectedId, setKeyword, setShowCompose, setQuery, setPageNumber, setFolderId],
  );
  const handledSearch = useRef('');
  const [searchReadRevision, setSearchReadRevision] = useState(0);
  const currentSearch = useRef(searchTarget);
  currentSearch.current = searchTarget;
  useEffect(() => {
    if (!active || !ready || !searchTarget || handledSearch.current === searchTarget.revision)
      return;
    handledSearch.current = searchTarget.revision;
    void (async () => {
      if (
        showCompose &&
        composeDirty &&
        !(await useDialog
          .getState()
          .confirm('打开这封邮件？', '当前写信内容尚未保存，确认后将退出写信。', {
            danger: 'outline',
            okLabel: '打开邮件',
            tone: 'warning',
          }))
      )
        return;
      if (!mounted.current || currentSearch.current?.revision !== searchTarget.revision) return;
      if (searchTarget.folderId === undefined) {
        setThreadRoot(null);
        setShowCompose(false);
        clearChecked();
      } else {
        chooseFolder(searchTarget.folderId);
      }
      setSelectedId(searchTarget.id);
      setSearchReadRevision((value) => value + 1);
    })();
  }, [
    active,
    ready,
    searchTarget,
    chooseFolder,
    showCompose,
    composeDirty,
    clearChecked,
    setShowCompose,
    setSelectedId,
  ]);

  const connect = useCallback(async () => {
    setError('');
    setStatusChecked(true);
    setStatus((current) => ({ ...current, state: 'connecting' }));
    try {
      const value = await api.connect();
      if (mounted.current) {
        setStatus(value);
        setRevision((current) => current + 1);
      }
    } catch (error) {
      if (mounted.current) {
        setStatus((current) => ({ ...current, state: 'error' }));
        setError(mailError(error));
      }
    }
  }, [api]);

  const applyLocalMutation = useCallback(
    (mutation: Pick<MailMutation, 'action' | 'ids' | 'folders'>, version?: number) => {
      const idSet = new Set(mutation.ids);
      setPage((current) => applyMailMutationToPage(current, mutation, { folderId, unreadOnly }));
      if (listHead.current?.api === api && listHead.current.key === headKey) {
        const nextHead = applyMailMutationToPage(
          { ...emptyPage, items: listHead.current.items },
          mutation,
          { folderId, unreadOnly },
        );
        listHead.current = { ...listHead.current, items: nextHead.items };
      }
      if (mutation.action === 'trash') {
        setSelectedId((current) => (current && idSet.has(current) ? null : current));
        setDetail((current) => (current && idSet.has(current.id) ? null : current));
        setChecked((current) => current.filter((id) => !idSet.has(id)));
      } else {
        setDetail((current) =>
          current && idSet.has(current.id)
            ? {
                ...current,
                ...(mutation.action === 'star' || mutation.action === 'unstar'
                  ? { starred: mutation.action === 'star' }
                  : { unread: mutation.action === 'unread' }),
              }
            : current,
        );
      }
      if (mutation.folders && (version === undefined || version >= lastFoldersVersion.current)) {
        if (version !== undefined) lastFoldersVersion.current = version;
        loadedFolders.current = { api, revision: revisionRef.current };
        setFolders(mutation.folders);
      }
    },
    [api, folderId, headKey, setSelectedId, unreadOnly],
  );

  const handleMailEvent = useStableCallback((event: MailEvent) => {
    syncEpoch(event.epoch ?? event.status?.epoch);
    if (event.type === 'status' && event.status) {
      if (event.status.version !== undefined && event.status.version < lastStatusVersion.current)
        return;
      if (event.status.version !== undefined) lastStatusVersion.current = event.status.version;
      if (event.status.state !== 'disconnected') setStatusChecked(true);
      setStatus(event.status);
    } else if (event.type === 'folders' && event.folders) {
      if (event.version !== undefined && event.version < lastFoldersVersion.current) return;
      if (event.version !== undefined) lastFoldersVersion.current = event.version;
      loadedFolders.current = { api, revision: revisionRef.current };
      setFolders(event.folders);
    } else if (event.type === 'mutation' && event.mutation) {
      applyLocalMutation(event.mutation, event.version);
    } else if (event.type === 'new-mail' || event.type === 'changed') {
      setRevision((current) => current + 1);
    }
  });
  useEffect(() => {
    let alive = true;
    mounted.current = true;
    lastEpoch.current = undefined;
    lastStatusVersion.current = -1;
    lastFoldersVersion.current = -1;
    const unsubscribe = api.subscribe((event) => {
      if (alive) handleMailEvent(event);
    });
    void api
      .status()
      .then((value) => {
        if (!alive) return;
        syncEpoch(value.epoch);
        if (value.version !== undefined && value.version < lastStatusVersion.current) {
          setStatusChecked(true);
          return;
        }
        if (value.version !== undefined) lastStatusVersion.current = value.version;
        if (value.state === 'ready') {
          setStatusChecked(true);
          setStatus(value);
        } else {
          const modeState = useRestrictedMode.getState();
          const blockedByMode =
            modeState.accountIsStatic ||
            modeState.capabilityMode === 'read-only' ||
            modeState.capabilityMode === 'local' ||
            modeState.reasons.some(
              (reason) => reason.code === 'safe-mode' || reason.code === 'disabled',
            );
          if (!blockedByMode) void connect();
          else {
            setStatusChecked(true);
            setStatus(value);
          }
        }
      })
      .catch((error) => {
        if (alive) {
          setStatusChecked(true);
          setError(mailError(error));
        }
      });
    return () => {
      alive = false;
      mounted.current = false;
      unsubscribe();
      api.dispose();
      download.current?.abort();
    };
  }, [api, connect, handleMailEvent, syncEpoch]);
  useEffect(() => {
    if (!ready) loadedList.current = null;
    const manual = pendingListRefresh.current === headKey && ready && activity.enabled;
    if (!manual && pendingListRefresh.current !== null) {
      pendingListRefresh.current = null;
      setRefreshingList(false);
    }
    if (!ready || !activity.enabled) return;
    if (!manual && loadedList.current?.api === api && loadedList.current.key === listRequestKey) {
      setLoading(false);
      return;
    }
    const controller = new AbortController(),
      sequence = ++loadSequence.current;
    setLoading(true);
    setFailedListRequest(null);
    setError('');
    const head =
      listHead.current?.api === api && listHead.current.key === headKey
        ? listHead.current.items
        : undefined;
    const load = (page: number) =>
      readWithRetry(
        () =>
          api.list(
            { folderId, page, unreadOnly, keyword: keyword || undefined },
            controller.signal,
          ),
        controller.signal,
      );
    // 恢复到历史页时补读一次首页，后续可区分真正的新邮件和已存在的首页邮件。
    if (!manual && pageNumber !== 0 && !head) {
      void load(0)
        .then((value) => {
          if (!controller.signal.aborted)
            listHead.current = { api, key: headKey, items: value.items };
        })
        .catch(() => {});
    }
    void load(manual ? 0 : pageNumber)
      .then((value) => {
        if (!controller.signal.aborted && sequence === loadSequence.current) {
          if (value.page === 0) listHead.current = { api, key: headKey, items: value.items };
          const arrival =
            manual && (head || pageNumber === 0)
              ? newestArrival(head ?? [], value.items)
              : undefined;
          if (manual && !arrival && pageNumber !== 0) return;
          loadedList.current = {
            api,
            key: arrival
              ? JSON.stringify([folderId, 0, unreadOnly, keyword, revision])
              : listRequestKey,
          };
          if (arrival) {
            setPageNumber(0);
            setNewest({ key: headKey, id: arrival });
          }
          setPage(value);
          const ids = new Set(value.items.map((item) => item.id));
          setChecked((current) => current.filter((id) => ids.has(id)));
          if (selectionAnchor.current && !ids.has(selectionAnchor.current))
            selectionAnchor.current = null;
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted && sequence === loadSequence.current) {
          setFailedListRequest(listRequestKey);
          setError(mailError(error));
        }
      })
      .finally(() => {
        if (controller.signal.aborted || sequence !== loadSequence.current) return;
        if (manual) {
          pendingListRefresh.current = null;
          setRefreshingList(false);
        }
        setLoading(false);
      });
    return () => controller.abort();
  }, [
    api,
    ready,
    activity.enabled,
    activity.revision,
    folderId,
    pageNumber,
    unreadOnly,
    keyword,
    headKey,
    listRequestKey,
    listRefreshRevision,
    revision,
    setPageNumber,
  ]);
  useEffect(() => {
    if (!ready) loadedFolders.current = null;
    if (!ready || !activity.enabled) return;
    if (loadedFolders.current?.api === api && loadedFolders.current.revision === revision) return;
    const controller = new AbortController();
    const startedEpoch = lastEpoch.current;
    const startedFoldersVersion = lastFoldersVersion.current;
    void readWithRetry(() => api.folders(controller.signal), controller.signal)
      .then((value) => {
        if (
          !controller.signal.aborted &&
          lastEpoch.current === startedEpoch &&
          lastFoldersVersion.current === startedFoldersVersion
        ) {
          loadedFolders.current = { api, revision };
          setFolders(value);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [api, ready, activity.enabled, activity.revision, revision]);
  useEffect(() => {
    if (!selectedId || !ready) loadedRead.current = null;
    if (!selectedId || !ready || !activity.enabled) {
      setReading(false);
      return;
    }
    if (
      loadedRead.current?.api === api &&
      loadedRead.current.id === selectedId &&
      loadedRead.current.revision === searchReadRevision
    )
      return;
    const controller = new AbortController(),
      sequence = ++readSequence.current;
    loadedRead.current = null;
    setReading(true);
    setDetail((current) => (current?.id === selectedId ? current : null));
    setError('');
    void api
      .read(selectedId, controller.signal)
      .then((value) => {
        if (controller.signal.aborted || sequence !== readSequence.current) return;
        loadedRead.current = { api, id: selectedId, revision: searchReadRevision };
        setDetail(value);
        if (!value.fromRemoteCache && !value.thread)
          setPage((current) => ({
            ...current,
            items: current.items.map((item) =>
              item.id === selectedId ? { ...item, unread: false } : item,
            ),
          }));
      })
      .catch((error) => {
        if (!controller.signal.aborted && sequence === readSequence.current)
          setError(mailError(error));
      })
      .finally(() => {
        if (!controller.signal.aborted && sequence === readSequence.current) setReading(false);
      });
    return () => controller.abort();
  }, [api, selectedId, ready, activity.enabled, searchReadRevision]);

  async function openMail(item: MailSummary): Promise<void> {
    setThreadRoot(null);
    if (
      item.draft &&
      draft &&
      composeDirty &&
      draft.draftId !== item.id &&
      !(await useDialog.getState().confirm('打开另一封草稿？', '当前未保存的写信内容将被替换。', {
        danger: 'outline',
        okLabel: '打开草稿',
        cancelLabel: '继续编辑',
        tone: 'warning',
      }))
    )
      return;
    setSelectedId(item.id);
    selectionAnchor.current = item.id;
    setShowCompose(false);
  }
  function start(mode: 'reply' | 'all' | 'forward' | 'edit'): void {
    if (!detail || composeBusy) return;
    if (draft && composeDirty) {
      void useDialog
        .getState()
        .confirm('替换当前写信内容？', '当前内容尚未保存到草稿箱。', {
          danger: 'outline',
          okLabel: '替换',
          cancelLabel: '继续编辑',
          tone: 'warning',
        })
        .then((ok) => {
          if (ok && mounted.current) {
            setDraft(draftFromMail(detail, mode, selfEmail));
            setShowCompose(true);
          }
        });
    } else {
      setDraft(draftFromMail(detail, mode, selfEmail));
      setShowCompose(true);
    }
  }
  async function act(action: MailAction, ids = selection): Promise<void> {
    if (!ids.length || actionBusy) return;
    if (
      action === 'trash' &&
      !(await useDialog
        .getState()
        .confirm('移至已删除？', `将所选 ${ids.length} 封邮件移至已删除。`, {
          danger: 'outline',
          okLabel: '移至已删除',
          cancelLabel: '取消',
          tone: 'warning',
        }))
    )
      return;
    setActionBusy(true);
    setError('');
    try {
      await api.action(ids, action);
      if (mounted.current) {
        const remainingVisible = page.items.filter((item) => !ids.includes(item.id)).length;
        applyLocalMutation({ action, ids });
        setChecked((current) => current.filter((id) => !ids.includes(id)));
        const removesVisibleRows =
          (action === 'trash' && folderId !== 5) ||
          (action === 'read' && unreadOnly) ||
          (action === 'unstar' && folderId === 2);
        // 仅在操作清空当前筛选页且后续仍有页时补拉一页，避免常规标已读/星标触发整表重拉。
        if (removesVisibleRows && remainingVisible === 0 && page.hasMore) {
          setRevision((value) => value + 1);
        }
      }
    } catch (error) {
      if (mounted.current) setError(mailError(error));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  }
  async function markAllRead(): Promise<void> {
    if (actionBusy) return;
    setActionBusy(true);
    const dialog = useDialog.getState();
    try {
      const { ids, configId } = await api.previewUnread();
      if (!mounted.current) return;
      if (!ids.length) {
        dialog.showInfo('没有未读邮件', '当前邮箱的邮件均已读。');
        return;
      }
      const confirmed = await dialog.confirm(
        '全部标为已读？',
        `将当前邮箱的 ${ids.length} 封未读邮件标为已读。`,
        { okLabel: '全部标为已读', tone: 'info' },
      );
      if (!confirmed || !mounted.current) return;
      await api.markAllRead(ids, configId);
      if (mounted.current) {
        if (unreadOnly) setPageNumber(0);
        setRevision((value) => value + 1);
      }
    } catch (error) {
      if (mounted.current) dialog.showError('全部标为已读失败', mailError(error));
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  }
  async function disconnect(): Promise<void> {
    if (composeBusy || actionBusy) return;
    if (
      composeDirty &&
      !(await useDialog.getState().confirm('断开邮箱连接？', '未保存的写信内容和附件将被清除。', {
        danger: 'outline',
        okLabel: '断开连接',
        cancelLabel: '取消',
        tone: 'warning',
      }))
    )
      return;
    try {
      await api.disconnect();
      setDraft(null);
      setShowCompose(false);
      setSelectedId(null);
      setDetail(null);
      setPage(emptyPage);
      clearChecked();
      setStatus(initialStatus);
    } catch (error) {
      setError(mailError(error));
    }
  }
  async function saveAttachment(
    id: string,
    intent?: ExportSavePolicy,
    browser = isRemoteClient(),
  ): Promise<void> {
    if (download.current || !save.binding) return;
    const attachment = detail?.attachments.find((item) => item.id === id);
    if (!attachment?.available) return;
    const binding = { ...save.binding };
    const controller = new AbortController();
    download.current = controller;
    setDownloading(id);
    try {
      if (browser) {
        const saved = await api.download(id, controller.signal);
        if (saved && mounted.current && save.isCurrent())
          notificationToast.push({ tone: 'info', title: '已交给浏览器下载' });
      } else {
        const policy = await save.prepareSave(intent, {
          kind: 'file',
          name: attachment.name,
          fileName: attachment.name,
        });
        if (!policy || controller.signal.aborted || !save.isCurrent()) return;
        const taskId = await api.save(id, policy, binding.expectedAccountConfigId);
        if (mounted.current && save.isCurrent()) rememberTaskCreated(taskId);
      }
    } catch (error) {
      if (mounted.current && save.isCurrent() && !controller.signal.aborted)
        setError(mailError(error));
    } finally {
      if (mounted.current) setDownloading(null);
      if (download.current === controller) download.current = null;
    }
  }
  const allChecked = page.items.length > 0 && page.items.every((item) => checked.includes(item.id));
  // 上次查询时间在宽屏放文件夹列底部，窄屏放顶栏，用户始终能判断「刚才查过」。
  const syncText = status.lastSync ? `更新于 ${formatDateTime(status.lastSync)}` : '尚未同步';
  const snippets = useMemo(
    () => new Map(page.items.map((item) => [item.id, plainMailText(item.snippet)])),
    [page.items],
  );

  const listPending =
    ready &&
    activity.enabled &&
    !listFailed &&
    !(loadedList.current?.api === api && loadedList.current.key === listRequestKey);

  // 邮件连接与通知继续运行；非活动时释放整个阅读/编辑界面。在途提交完成后再卸载。
  if (!active && !composeBusy && !actionBusy && !downloading) return null;
  return (
    <section
      className="weq-mail-workspace"
      data-detail={Boolean(selectedId || showCompose)}
      aria-label="QQ 邮箱"
    >
      {save.serverLocation && (
        <ServerSavePrompt name={save.serverLocation.name} onChoose={save.chooseServerLocation} />
      )}
      <header className="weq-mail-topbar">
        <div className="weq-mail-brand">
          <MailHeaderIcon size={20} strokeWidth={1.9} aria-hidden />
          <div>
            <h1>{APP_NAVIGATION.mail.label}</h1>
            <span className="weq-mail-sensitive">{selfEmail}</span>
          </div>
        </div>
        <span className="weq-mail-sync-state weq-mail-sync-state-compact">
          {status.lastSync ? (
            <TimeLabel value={status.lastSync} precision="minute">
              {syncText}
            </TimeLabel>
          ) : (
            syncText
          )}
        </span>
        <div className="weq-mail-top-actions">
          <button
            type="button"
            title="刷新邮件列表"
            aria-label="刷新邮件列表"
            aria-busy={refreshingList}
            disabled={!ready || !activity.enabled || loading || refreshingList}
            onClick={() => {
              pendingListRefresh.current = headKey;
              setRefreshingList(true);
              requestListRefresh((value) => value + 1);
            }}
          >
            <span className={refreshingList ? 'weq-spin' : undefined}>
              <RefreshCw size={17} aria-hidden />
            </span>
          </button>
          <button
            type="button"
            title="导出邮件"
            aria-label="导出邮件"
            disabled={!requestExport}
            onClick={() =>
              requestExport?.({
                owner: { kind: 'mail-messages', container: selfEmail },
                scope: checked.length ? { type: 'items', ids: [...checked] } : { type: 'all' },
              })
            }
          >
            <Download size={17} />
          </button>
          {onToggleSettings ? (
            <button
              type="button"
              title="邮箱设置"
              aria-label="邮箱设置"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              onClick={(event) => onToggleSettings(event.currentTarget)}
            >
              <Settings size={17} />
            </button>
          ) : null}
          {(!ready || error) && (
            <button
              type="button"
              title={ready ? '重试读取邮箱' : '重新连接邮箱'}
              aria-label={ready ? '重试读取邮箱' : '重新连接邮箱'}
              disabled={
                !activity.enabled ||
                loading ||
                status.state === 'connecting' ||
                (!ready && Boolean(mailModeRestriction))
              }
              onClick={() => {
                if (ready) {
                  setRevision((value) => value + 1);
                  if (selectedId) setSearchReadRevision((value) => value + 1);
                } else void connect();
              }}
            >
              {loading || status.state === 'connecting' ? (
                <LoaderCircle size={17} className="weq-mail-spin" />
              ) : ready ? (
                <RefreshCw size={17} />
              ) : (
                <Link size={17} />
              )}
            </button>
          )}
          {ready ? (
            <button
              type="button"
              title="断开邮箱连接"
              aria-label="断开邮箱连接"
              disabled={composeBusy || actionBusy}
              onClick={() => void disconnect()}
            >
              <Unlink size={17} />
            </button>
          ) : null}
          <button
            type="button"
            className="weq-mail-primary"
            aria-label={draft ? '继续写信' : '写邮件'}
            disabled={!ready}
            onClick={() => {
              if (!draft) setDraft(newMailDraft());
              setShowCompose(true);
            }}
          >
            <PenLine size={16} />
            <span>{draft ? '继续写信' : '写邮件'}</span>
          </button>
        </div>
      </header>
      {error || status.error ? (
        <div className="weq-mail-error" role="alert">
          <AlertCircle size={16} />
          <span>{error || status.error}</span>
          {error ? (
            <button
              type="button"
              title="关闭提示"
              aria-label="关闭提示"
              onClick={() => setError('')}
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
      ) : null}
      {!ready ? (
        !statusChecked && !mailModeRestriction ? (
          <div className="weq-mail-empty weq-mail-loading-delayed" role="status">
            <LoaderCircle size={24} className="weq-mail-spin" aria-hidden />
            <span>正在检查邮箱状态</span>
          </div>
        ) : (
          <div className="weq-mail-connection">
            <Mail size={36} />
            <h2>
              {status.state === 'connecting'
                ? '正在连接邮箱'
                : mailModeRestriction
                  ? mailModeRestriction.title
                  : status.state === 'error'
                    ? '邮箱连接失败'
                    : '邮箱未连接'}
            </h2>
            {status.state !== 'connecting' ? (
              <p>
                {mailModeRestriction
                  ? mailModeRestriction.body
                  : '连接当前 QQ 账号的邮箱后，可以收发邮件、搜索历史邮件和查看附件。'}
              </p>
            ) : null}
            {mailModeRestriction ? (
              mailModeRestriction.canOpenCapability ? (
                <button
                  type="button"
                  className="weq-mail-primary"
                  onClick={() => useRestrictedMode.getState().setOpen(true, 'online')}
                >
                  <Settings size={16} />
                  调整 QQ 能力档位
                </button>
              ) : null
            ) : (
              <button
                type="button"
                className="weq-mail-primary"
                disabled={status.state === 'connecting'}
                onClick={() => void connect()}
              >
                {status.state === 'connecting' ? (
                  <LoaderCircle size={16} className="weq-mail-spin" />
                ) : (
                  <Link size={16} />
                )}
                连接当前 QQ
              </button>
            )}
          </div>
        )
      ) : (
        <div
          className="weq-mail-layout"
          ref={layout}
          style={{ '--mail-list-width': `${listWidth}px` } as CSSProperties}
        >
          <nav className="weq-mail-folders" aria-label="邮箱文件夹">
            {folders.map((folder) => {
              const Icon = folderIcon(folder.id);
              return (
                <button
                  key={folder.id}
                  type="button"
                  className={folder.id === folderId && !keyword ? 'is-selected' : ''}
                  aria-current={folder.id === folderId && !keyword ? 'page' : undefined}
                  onClick={() => chooseFolder(folder.id)}
                  title={folder.name}
                >
                  <Icon size={17} />
                  <span>{folder.name}</span>
                  {folder.unread > 0 ? (
                    <small>{folder.unread > 999 ? '999+' : folder.unread}</small>
                  ) : null}
                </button>
              );
            })}
            <div className="weq-mail-sync-state">
              {status.lastSync ? (
                <TimeLabel value={status.lastSync} precision="millisecond">
                  {syncText}
                </TimeLabel>
              ) : (
                syncText
              )}
            </div>
          </nav>
          <section
            className="weq-mail-list"
            aria-label="邮件列表"
            inert={singleColumn && detailOpen ? true : undefined}
            aria-hidden={singleColumn && detailOpen ? true : undefined}
          >
            <form
              className="weq-mail-search"
              onSubmit={(event) => {
                event.preventDefault();
                setKeyword(query.trim());
                setPageNumber(0);
                clearChecked();
                setSelectedId(null);
                setDetail(null);
                setShowCompose(false);
              }}
            >
              <Search size={16} />
              <input
                aria-label="搜索邮件"
                placeholder="搜索邮件"
                value={query}
                maxLength={200}
                onChange={(event) => setQuery(event.target.value)}
              />
              {query ? (
                <button
                  type="button"
                  title="清空搜索"
                  aria-label="清空搜索"
                  onClick={() => {
                    setQuery('');
                    setKeyword('');
                    setPageNumber(0);
                    clearChecked();
                  }}
                >
                  <X size={14} />
                </button>
              ) : null}
              <button type="submit" title="搜索" aria-label="执行邮件搜索">
                <ChevronRight size={16} />
              </button>
            </form>
            <header className="weq-mail-list-heading">
              <h2>{keyword ? '搜索结果' : selectedFolder?.name || '邮件'}</h2>
              <span>
                <span className="weq-number weq-number-inherit">{page.total}</span>
              </span>
              <CheckPill
                checked={unreadOnly}
                onChange={(next) => {
                  setUnreadOnly(next);
                  setPageNumber(0);
                  clearChecked();
                }}
              >
                仅看未读
              </CheckPill>
            </header>
            <div className="weq-mail-list-tools">
              <input
                type="checkbox"
                aria-label="选择当前页全部邮件"
                checked={allChecked}
                disabled={!page.items.length}
                onChange={(event) => {
                  selectionAnchor.current = event.target.checked ? (mailIds[0] ?? null) : null;
                  setChecked(event.target.checked ? mailIds : []);
                }}
              />
              <span>
                {checked.length ? <NumericText>{`已选 ${checked.length}`}</NumericText> : ''}
              </span>
              <button
                type="button"
                title={markReadLabel}
                aria-label={markReadLabel}
                disabled={actionBusy}
                onClick={() => void (selection.length ? act('read') : markAllRead())}
              >
                {actionBusy && !selection.length ? (
                  <LoaderCircle size={16} className="weq-mail-spin" />
                ) : (
                  <MailOpen size={16} />
                )}
              </button>
              <button
                type="button"
                title="标为未读"
                aria-label="标为未读"
                disabled={!selection.length || actionBusy}
                onClick={() => void act('unread')}
              >
                <Mail size={16} />
              </button>
              <button
                data-danger="outline"
                type="button"
                title="移至已删除"
                aria-label="移至已删除"
                disabled={!selection.length || actionBusy || folderId === 5}
                onClick={() => void act('trash')}
              >
                <Trash2 size={16} />
              </button>
            </div>
            <div
              {...multi.rootProps}
              ref={setRows}
              className="weq-mail-rows"
              aria-busy={loading || listPending}
            >
              {(loading || listPending) && !refreshingList && !page.items.length ? (
                <div className="weq-mail-empty weq-mail-loading-delayed" role="status">
                  <LoaderCircle size={24} className="weq-mail-spin" aria-hidden />
                  <span>正在加载邮件</span>
                </div>
              ) : page.items.length ? (
                page.items.map((item) => (
                  <article
                    key={item.id}
                    data-mail-id={item.id}
                    className={`weq-mail-row${item.id === selectedId || checkedIds.has(item.id) ? ' is-selected' : ''}${item.unread ? ' is-unread' : ''}`}
                  >
                    <input
                      type="checkbox"
                      aria-label={`选择 ${item.subject || '无主题'}`}
                      checked={checked.includes(item.id)}
                      onClick={(event) => multi.toggle(item.id, event)}
                      readOnly
                    />
                    <button
                      {...multi.itemProps(item.id)}
                      type="button"
                      className="weq-mail-row-main"
                      onClick={() => void openMail(item)}
                      aria-pressed={item.id === selectedId}
                    >
                      <div>
                        <strong data-privacy-sensitive>
                          {item.unread ? (
                            <ReminderDot
                              className="weq-mail-unread-dot"
                              aria-label="未读"
                              role="img"
                            />
                          ) : null}
                          {item.sender.name || item.sender.email || '发件人'}
                        </strong>
                        <TimeLabel value={item.time * 1000}>
                          {formatMailTime(item.time, true)}
                        </TimeLabel>
                      </div>
                      <span className="weq-mail-row-subject">
                        {item.draft ? <FilePenLine size={13} /> : null}
                        {item.hasAttachments ? <Paperclip size={13} /> : null}
                        <span data-privacy-sensitive>{item.subject || '无主题'}</span>
                      </span>
                      <p data-privacy-sensitive>{snippets.get(item.id) || ' '}</p>
                    </button>
                    <button
                      type="button"
                      className={`weq-mail-row-star${item.starred ? ' is-starred' : ''}`}
                      title={item.starred ? '取消星标' : '设为星标'}
                      aria-label={`${item.starred ? '取消星标' : '设为星标'} ${item.subject || '无主题'}`}
                      aria-pressed={item.starred}
                      disabled={actionBusy}
                      onClick={() => void act(item.starred ? 'unstar' : 'star', [item.id])}
                    >
                      <Star size={14} fill={item.starred ? 'currentColor' : 'none'} />
                    </button>
                  </article>
                ))
              ) : listFailed ? (
                <EmptyState
                  compact
                  icon={<AlertCircle />}
                  title="邮件列表读取失败"
                  action={
                    <button
                      type="button"
                      className="weq-set-btn"
                      onClick={() => setRevision((value) => value + 1)}
                    >
                      重新读取列表
                    </button>
                  }
                />
              ) : pageNumber > 0 ? (
                <EmptyState
                  compact
                  icon={<Inbox />}
                  title="这一页没有邮件"
                  action={
                    <button type="button" className="weq-set-btn" onClick={() => setPageNumber(0)}>
                      返回第一页
                    </button>
                  }
                />
              ) : keyword || unreadOnly ? (
                <EmptyState
                  compact
                  icon={<SearchX />}
                  title={keyword ? '没有找到邮件' : '没有未读邮件'}
                  body={keyword ? '可以换个关键词搜索，或清除筛选查看当前文件夹。' : undefined}
                  action={
                    <button
                      type="button"
                      className="weq-set-btn"
                      onClick={() => {
                        setQuery('');
                        setKeyword('');
                        setUnreadOnly(false);
                        setPageNumber(0);
                        clearChecked();
                      }}
                    >
                      清除筛选
                    </button>
                  }
                />
              ) : (
                <EmptyState
                  compact
                  icon={<Inbox />}
                  title="这个文件夹还没有邮件"
                  body="可以切换文件夹，查看其他邮件。"
                />
              )}
            </div>
            <footer className="weq-mail-pagination">
              <button
                type="button"
                title="上一页"
                aria-label="上一页"
                disabled={pageNumber === 0 || loading}
                onClick={() => {
                  setPageNumber((value) => value - 1);
                  clearChecked();
                }}
              >
                <ChevronLeft size={17} />
              </button>
              <span>
                <span className="weq-number weq-number-inherit">{pageNumber + 1}</span> /{' '}
                {
                  <span className="weq-number weq-number-inherit">
                    {Math.max(1, Math.ceil(page.total / 30))}
                  </span>
                }
              </span>
              <button
                type="button"
                title="下一页"
                aria-label="下一页"
                disabled={!page.hasMore || loading}
                onClick={() => {
                  setPageNumber((value) => value + 1);
                  clearChecked();
                }}
              >
                <ChevronRight size={17} />
              </button>
            </footer>
          </section>
          <MailListResizeHandle
            width={listWidth}
            max={maxListWidth}
            onChange={setDragWidth}
            onCommit={(width) => {
              setDragWidth(null);
              void changePreference('mailListWidth', width);
            }}
          />
          <div ref={reader} className="weq-mail-reader-shell">
            {draft ? (
              <MailComposer
                key={draft.key}
                initial={draft}
                api={api}
                ready={ready}
                hidden={!showCompose}
                onBusyChange={setComposeBusy}
                onDirtyChange={setComposeDirty}
                onDraftChange={setDraft}
                onClose={() => {
                  setDraft(null);
                  setShowCompose(false);
                }}
                onInspect={(id) => chooseFolder(id)}
                onSubmitted={(id) => {
                  setDraft(null);
                  setRevision((value) => value + 1);
                  if (composeVisible.current) {
                    chooseFolder(3);
                    setSelectedId(id || null);
                  }
                  setShowCompose(false);
                }}
              />
            ) : null}
            <section
              className="weq-mail-reader"
              hidden={showCompose && (!singleColumn || !selectedId)}
              inert={singleColumn && showCompose && selectedId ? true : undefined}
              aria-hidden={singleColumn && showCompose && selectedId ? true : undefined}
              aria-label="邮件阅读区"
            >
              <div ref={observeCompactToolbar} className="weq-mail-reader-tools">
                <button
                  type="button"
                  className="weq-mail-mobile-back"
                  title="返回邮件列表"
                  aria-label="返回邮件列表"
                  onClick={backToList}
                >
                  <ArrowLeft size={17} />
                </button>
                {detail ? (
                  <>
                    {threadRoot && selectedId !== threadRoot ? (
                      <button
                        title="返回会话"
                        type="button"
                        onClick={() => setSelectedId(threadRoot)}
                      >
                        <ArrowLeft size={16} />
                        <ToolbarLabel>会话</ToolbarLabel>
                      </button>
                    ) : null}
                    {detail.thread ? null : detail.draft ? (
                      <button
                        title="编辑草稿"
                        type="button"
                        onClick={() => start('edit')}
                        disabled={composeBusy}
                      >
                        <FilePenLine size={16} />
                        <ToolbarLabel>编辑草稿</ToolbarLabel>
                      </button>
                    ) : (
                      <>
                        <button
                          title="回复邮件"
                          type="button"
                          onClick={() => start('reply')}
                          disabled={composeBusy}
                        >
                          <Reply size={16} />
                          <ToolbarLabel>回复</ToolbarLabel>
                        </button>
                        <button
                          type="button"
                          title="回复全部"
                          aria-label="回复全部"
                          onClick={() => start('all')}
                          disabled={composeBusy}
                        >
                          <ReplyAll size={17} />
                        </button>
                        <button
                          title="转发邮件"
                          type="button"
                          onClick={() => start('forward')}
                          disabled={composeBusy}
                        >
                          <Forward size={16} />
                          <ToolbarLabel>转发</ToolbarLabel>
                        </button>
                      </>
                    )}
                    <span />
                    <button
                      type="button"
                      title={detail.starred ? '取消星标' : '设为星标'}
                      aria-label={detail.starred ? '取消星标' : '设为星标'}
                      disabled={actionBusy}
                      onClick={() => void act(detail.starred ? 'unstar' : 'star', [detail.id])}
                    >
                      <Star size={17} fill={detail.starred ? 'currentColor' : 'none'} />
                    </button>
                    <button
                      data-danger="outline"
                      type="button"
                      title="移至已删除"
                      aria-label="删除当前邮件"
                      disabled={actionBusy || detail.folderId === 5}
                      onClick={() => void act('trash', [detail.id])}
                    >
                      <Trash2 size={17} />
                    </button>
                  </>
                ) : null}
              </div>
              {reading ? (
                <div className="weq-mail-empty weq-mail-loading-delayed" role="status">
                  <LoaderCircle size={24} className="weq-mail-spin" aria-hidden />
                  <span>正在读取邮件</span>
                </div>
              ) : detail ? (
                <div className="weq-mail-reader-content" key={detail.id}>
                  <header className="weq-mail-message-heading">
                    <h2 data-privacy-sensitive>{detail.subject || '无主题'}</h2>
                    <div data-privacy-sensitive>
                      <strong>{detail.sender.name || detail.sender.email}</strong>
                      {detail.sender.name &&
                      detail.sender.name.trim().toLowerCase() !==
                        detail.sender.email.trim().toLowerCase() ? (
                        <span>{detail.sender.email}</span>
                      ) : null}
                    </div>
                    {detail.cc.length || detail.bcc.length ? (
                      <AnimatedDetails data-privacy-sensitive>
                        <summary>收件人：{addressText(detail.to) || selfEmail}</summary>
                        {detail.cc.length ? <p>抄送：{addressText(detail.cc)}</p> : null}
                        {detail.bcc.length ? <p>密送：{addressText(detail.bcc)}</p> : null}
                      </AnimatedDetails>
                    ) : (
                      <p data-privacy-sensitive>收件人：{addressText(detail.to) || selfEmail}</p>
                    )}
                    <TimeLabel value={detail.time * 1000} />
                  </header>
                  {detail.thread ? (
                    <div className="weq-mail-thread">
                      <h3>
                        {
                          <span className="weq-number weq-number-inherit">
                            {detail.thread.length}
                          </span>
                        }{' '}
                        封邮件
                      </h3>
                      {detail.thread.map((item) => (
                        <button
                          type="button"
                          key={item.id}
                          onClick={() => {
                            setThreadRoot(detail.id);
                            setSelectedId(item.id);
                          }}
                        >
                          <strong data-privacy-sensitive>
                            {item.sender.name || item.sender.email || '发件人'}
                          </strong>
                          <span data-privacy-sensitive>{item.subject || '无主题'}</span>
                          <TimeLabel value={item.time * 1000} />
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="weq-mail-message-content weq-mail-sensitive">
                      <MailBody
                        key={detail.id}
                        html={detail.html}
                        api={api}
                        imageDisplayMode={imageDisplayMode}
                      />
                    </div>
                  )}
                  {detail.attachments.length ? (
                    <div className="weq-mail-attachments">
                      <h3>
                        附件{' '}
                        <span>
                          {
                            <span className="weq-number weq-number-inherit">
                              {detail.attachments.length}
                            </span>
                          }
                        </span>
                      </h3>
                      {detail.attachments.map((item) => (
                        <div className="weq-mail-file" key={item.id}>
                          <Paperclip size={16} />
                          <span className="weq-mail-sensitive" title={item.name}>
                            {item.name}
                          </span>
                          <small>
                            <span className="weq-number weq-number-inherit">
                              {formatMailSize(item.size)}
                            </span>
                            {item.big ? '（超大附件）' : ''}
                          </small>
                          <button
                            type="button"
                            title={
                              isRemoteClient()
                                ? '下载附件到设备'
                                : IS_WEB
                                  ? '保存附件到服务器'
                                  : '保存附件'
                            }
                            aria-label={`保存附件 ${item.name}`}
                            disabled={
                              !item.available ||
                              Boolean(downloading) ||
                              !save.binding ||
                              save.settings.isLoading
                            }
                            onClick={() => void saveAttachment(item.id)}
                          >
                            {downloading === item.id ? (
                              <LoaderCircle size={16} className="weq-mail-spin" />
                            ) : (
                              <Download size={16} />
                            )}
                          </button>
                          {downloading === item.id ? (
                            <button
                              type="button"
                              title="取消下载"
                              aria-label="取消附件下载"
                              onClick={() => download.current?.abort()}
                            >
                              <X size={14} />
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : selectedId ? (
                <EmptyState
                  icon={<AlertCircle />}
                  title="邮件正文未能打开"
                  action={
                    <button
                      type="button"
                      className="weq-set-btn"
                      onClick={() => setSearchReadRevision((value) => value + 1)}
                    >
                      重新读取正文
                    </button>
                  }
                />
              ) : (
                <EmptyState
                  icon={<MailOpen />}
                  title="选择一封邮件"
                  body="从列表打开邮件，即可阅读正文和查看附件。"
                />
              )}
            </section>
          </div>
        </div>
      )}
    </section>
  );
}
