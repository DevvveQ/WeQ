/**
 * 闪传文件浏览弹窗 —— 替代原来的「点卡片 → 换 sharelink → webview」。
 *
 * 卡片点击后直接打开这个竖屏弹窗，用 qfile 匿名 HTTP2RPC 拉文件列表，
 * 支持展开文件夹 / 压缩包、多选下载到 WeQ 本地缓存目录。顶部分享按钮复制分享链接，
 * 变更记录在独立悬浮窗口中查看。
 *
 * 下载按批次在本页展示，可交给后台继续。
 */
import { AnimatedDetails } from './AnimatedDetails';
import { ToolbarLabel } from './CompactToolbar';
import { observeCompactToolbar } from './CompactToolbar.shared';
import { NumericText } from './NumericText';
import { formatBytes as formatSize } from '../lib/format';
import { calendarParts, formatClock } from '@weq/time';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ComponentProps,
} from 'react';
import { usePageDataCache } from './PageSnapshots.shared';
import { PageDataCache } from '../lib/pageDataCache';
import { useSearchTargetFocus } from '../hooks/useSearchTargetFocus';
import { cachedAvatarUrl } from '../lib/avatarCache';
import { copyTextToClipboard } from '../im-template/template/clipboard';
import {
  ArrowLeft,
  ChevronRight,
  Download,
  FilePlus2,
  FolderOpen,
  History,
  ListTodo,
  Loader2,
  Pause,
  Plus,
  RefreshCw,
  Settings2,
  Share2,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { Modal } from './Dialog';
import { useMultiSelection } from '../hooks/useMultiSelection';
import { pruneNestedSelection } from '../lib/fileSelection';
import { client } from '../trpc/client';
import { fileIconUrl } from '../lib/resourceUrl';
import { useToast } from './Toast.shared';
import { TransferRing } from './TransferRing';
import { useTransferProgress } from '../lib/transferActivity';
import { IS_WEB } from '../lib/target.shared';
import { tryRemoteDirect } from '../lib/remoteDirect';
import { downloadTaskFile } from '../lib/taskDownload';
import { downloadFlashToDevice } from '../lib/flashDownload';
import { flashResult } from '../../../shared/task_archive';
import { TaskProgressBar } from './tasks/TaskProgressBar';
import {
  flashFileTransferTarget,
  flashFilesetTransferTarget,
} from '../../../shared/transfer_progress';
import '../styles/flash-transfer.css';

function EmbeddedTransfer({ children }: ComponentProps<typeof Modal>): ReactElement {
  return <>{children}</>;
}

/** 与 service 端 FlashListFile 对齐的线格式。 */
interface FlashEntry {
  name: string;
  isDir: boolean;
  fileSize: number;
  fileId: string;
  physicalId: string;
  filesetId: string;
  /** 普通目录或压缩包内部条目的原始 cli_fileid；压缩包内部节点与 srv_fileid 相同。 */
  cliFileId: string;
  uploaderId: string;
  uploadBatchId: string;
  createTimestamp: number;
  status: number;
  path: string;
  isZipContent: boolean;
  zipFileId: string;
}

interface Crumb {
  name: string;
  /** 目录 id；根为 ''。 */
  id: string;
  /** 压缩包上下文（zip 的 cli_fileid）；普通浏览为 ''。 */
  zipFileId: string;
}

const ZIP_RE = /\.(zip|rar|7z)$/i;
/** qfile 物理状态 4：文件已删除；列表接口仍会返回这类历史残留条目。 */
const DELETED_FILE_STATUS = 4;
const DEFAULT_UPLOAD_BATCH = '__default__';

function formatUploadTime(timestamp: number): string {
  const parts = calendarParts(timestamp);
  const today = calendarParts(Date.now());
  if (!parts || !today) return '';
  const clock = formatClock(timestamp, 'minute');
  const diff = today.dayIndex - parts.dayIndex;
  if (diff === 0) return `今天 ${clock}`;
  if (diff === 1) return `昨天 ${clock}`;
  if (parts.year === today.year) return `${parts.month}月${parts.day}日 ${clock}`;
  return `${parts.year}年${parts.month}月${parts.day}日 ${clock}`;
}

function fileExtIcon(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    doc: 'doc.png',
    docx: 'doc.png',
    xls: 'xls.png',
    xlsx: 'xls.png',
    ppt: 'ppt.png',
    pptx: 'ppt.png',
    pdf: 'pdf.png',
    zip: 'rar.png',
    '7z': 'rar.png',
    rar: 'rar.png',
    gz: 'rar.png',
    tar: 'rar.png',
    exe: 'exe.png',
    msi: 'exe.png',
    mp3: 'audio.png',
    wav: 'audio.png',
    flac: 'audio.png',
    aac: 'audio.png',
    ogg: 'audio.png',
    m4a: 'audio.png',
    mp4: 'video.png',
    avi: 'video.png',
    mov: 'video.png',
    mkv: 'video.png',
    flv: 'video.png',
    wmv: 'video.png',
    png: 'image.png',
    jpg: 'image.png',
    jpeg: 'image.png',
    gif: 'image.png',
    webp: 'image.png',
    bmp: 'image.png',
    svg: 'image.png',
    txt: 'txt.png',
    md: 'markdown.png',
    log: 'txt.png',
    json: 'code.png',
    apk: 'apk.png',
    bak: 'bak.png',
    dmg: 'dmg.png',
    ipa: 'ipa.png',
    pkg: 'pkg.png',
    js: 'code.png',
    ts: 'code.png',
    jsx: 'code.png',
    tsx: 'code.png',
    py: 'code.png',
    java: 'code.png',
    c: 'code.png',
    cpp: 'code.png',
    cs: 'code.png',
    go: 'code.png',
    rs: 'code.png',
    html: 'code.png',
    css: 'code.png',
    ttf: 'font.png',
    otf: 'font.png',
    woff: 'font.png',
    woff2: 'font.png',
  };
  return map[ext] ?? 'unknown.png';
}

function FlashFileProgress({ file }: { file: FlashEntry }) {
  const progress = useTransferProgress(
    file.isDir ? undefined : flashFileTransferTarget(file.filesetId, file.physicalId),
  );
  return progress ? (
    <TransferRing progress={progress} label={`下载 ${file.name}`} size={18} />
  ) : null;
}

type DownloadBinding = { expectedAccountUin: string; expectedAccountConfigId: string };
type DownloadBatch = Awaited<ReturnType<typeof client.account.flashViewDownloads.query>>[number];
type DownloadAction = 'pause' | 'cancel' | 'retry' | 'background' | 'open' | 'download';
const downloadLabel = {
  pending: '等待下载',
  resolving: '获取下载链接',
  downloading: '下载中',
  done: '已保存',
  cancelled: '已取消',
  failed: '下载未完成',
};
const activeDownload = (batch: DownloadBatch) =>
  batch.status === 'pending' || batch.status === 'resolving' || batch.status === 'downloading';

type FlashDirectory = Awaited<ReturnType<typeof client.account.flashListFiles.query>>;
type FlashUploader = NonNullable<FlashDirectory['uploaders']>[number];
type FlashChangeRecord = Awaited<
  ReturnType<typeof client.account.flashChangeRecords.query>
>[number];

function flashChangeMeta(action: number): {
  label: string;
  tone: 'create' | 'add' | 'delete' | 'manage';
  Icon: typeof FilePlus2;
} {
  switch (action) {
    case 1:
      return { label: '新建闪传', tone: 'create', Icon: FilePlus2 };
    case 2:
      return { label: '添加文件', tone: 'add', Icon: Plus };
    case 3:
      return { label: '删除文件', tone: 'delete', Icon: Trash2 };
    case 4:
      return { label: '管理操作', tone: 'manage', Icon: Settings2 };
    default:
      return { label: '变更', tone: 'manage', Icon: Settings2 };
  }
}

function flashDirectoryKey(filesetId: string, parentId: string, zipFileId: string): string {
  return JSON.stringify(['flash-directory', filesetId, parentId, zipFileId]);
}

function flashCrumbs(title: string, parentId: string, zipFileId: string): Crumb[] {
  const root = { name: title || '闪传文件', id: '', zipFileId: '' };
  return parentId || zipFileId ? [root, { name: '所在目录', id: parentId, zipFileId }] : [root];
}

function flashDirectoryEntries(
  result: FlashDirectory,
  pathCrumbs: Crumb[],
  filesetId: string,
  zipFileId: string,
): FlashEntry[] {
  const prefix = pathCrumbs
    .slice(1)
    .map((c) => c.name)
    .join('/');
  const isZipCtx = zipFileId.length > 0;
  return (result.files ?? [])
    .filter((raw) => Number(raw.status ?? 0) !== DELETED_FILE_STATUS)
    .map((raw) => {
      const name = raw.name || '未知文件';
      const path = prefix ? `${prefix}/${name}` : name;
      const status = isZipCtx ? 2 : Number(raw.status ?? 0);
      return {
        name,
        isDir: raw.isDir === true,
        fileSize: Number(raw.fileSize ?? 0),
        fileId: raw.fileId || '',
        physicalId: raw.physicalId || '',
        filesetId: raw.filesetId || filesetId,
        cliFileId: raw.cliFileId || '',
        uploaderId: raw.uploaderId || '',
        uploadBatchId: raw.uploadBatchId || '',
        createTimestamp: Number(raw.createTimestamp ?? 0),
        status,
        path,
        isZipContent: isZipCtx,
        zipFileId: isZipCtx ? zipFileId : '',
      } as FlashEntry;
    });
}

interface UploadBatchGroup {
  key: string;
  timestamp: number;
  uploaderId: string;
  uploader?: FlashUploader;
  files: FlashEntry[];
  showHeader: boolean;
}

function groupFlashEntries(entries: FlashEntry[], uploaders: FlashUploader[]): UploadBatchGroup[] {
  const uploadersById = new Map(uploaders.map((uploader) => [uploader.id, uploader]));
  const grouped = new Map<string, UploadBatchGroup>();
  for (const entry of entries) {
    const key = entry.uploadBatchId || DEFAULT_UPLOAD_BATCH;
    const existing = grouped.get(key);
    if (existing) {
      existing.files.push(entry);
      if (!existing.timestamp && entry.createTimestamp) existing.timestamp = entry.createTimestamp;
      if (!existing.uploaderId && entry.uploaderId) {
        existing.uploaderId = entry.uploaderId;
        existing.uploader = uploadersById.get(entry.uploaderId);
      }
      continue;
    }
    grouped.set(key, {
      key,
      timestamp: entry.createTimestamp,
      uploaderId: entry.uploaderId,
      uploader: entry.uploaderId ? uploadersById.get(entry.uploaderId) : undefined,
      files: [entry],
      showHeader: false,
    });
  }
  return [...grouped.values()].map((group) => ({
    ...group,
    showHeader:
      group.key !== DEFAULT_UPLOAD_BATCH &&
      (group.timestamp > 0 || Boolean(group.uploader) || Boolean(group.uploaderId)),
  }));
}

export function FlashTransferViewer({
  filesetId,
  title,
  onClose,
  initialTarget,
  embedded = false,
}: {
  filesetId: string;
  title: string;
  onClose: () => void;
  initialTarget?: { parentId: string; zipFileId: string; fileId: string };
  embedded?: boolean;
}): ReactElement | null {
  const searchRoot = useRef<HTMLDivElement>(null);
  const searchHandled = useRef(false);
  const pushToast = useToast((s) => s.push);
  const [directoryCache] = useState(() => new PageDataCache());
  const pageCache = usePageDataCache(directoryCache);
  const listRequest = useRef(0);
  const changeRequest = useRef(0);
  const parentId = initialTarget?.parentId ?? '';
  const zipFileId = initialTarget?.zipFileId ?? '';
  const [crumbs, setCrumbs] = useState(() => flashCrumbs(title, parentId, zipFileId));
  const [initialDirectory] = useState(() =>
    pageCache.read<FlashDirectory>(flashDirectoryKey(filesetId, parentId, zipFileId)),
  );
  const [uploaders, setUploaders] = useState<FlashUploader[]>(initialDirectory?.uploaders ?? []);
  const [entries, setEntries] = useState(() =>
    initialDirectory ? flashDirectoryEntries(initialDirectory, crumbs, filesetId, zipFileId) : [],
  );
  const [hasDirectory, setHasDirectory] = useState(initialDirectory !== undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Map<string, FlashEntry>>(new Map());
  const [sharing, setSharing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyRecords, setHistoryRecords] = useState<FlashChangeRecord[] | null>(null);
  const [starting, setStarting] = useState(false);
  const [binding, setBinding] = useState<DownloadBinding | null>(null);
  const [batches, setBatches] = useState<DownloadBatch[]>([]);
  const [busyBatch, setBusyBatch] = useState<string | null>(null);
  const directRequest = useRef<AbortController | null>(null);
  const active = useRef(false);
  const leaving = useRef(false);
  const busy = useRef(false);
  const owned = useRef(new Set<string>());
  const liveBinding = useRef<DownloadBinding | null>(null);
  const reads = useRef(0);
  const upload = useTransferProgress(flashFilesetTransferTarget(filesetId, 'upload'));

  const refreshDownloads = useCallback(
    async (scope: DownloadBinding) => {
      const read = ++reads.current;
      const result = await client.account.flashViewDownloads.query({ ...scope, filesetId });
      if (active.current && read === reads.current && liveBinding.current === scope)
        setBatches(result);
    },
    [filesetId],
  );

  const stopOwned = useCallback(async (scope: DownloadBinding) => {
    await Promise.all(
      [...owned.current].map(async (taskId) => {
        await client.account.flashPauseDownloadTask.mutate({
          ...scope,
          taskId,
          foregroundOnly: true,
        });
        owned.current.delete(taskId);
      }),
    );
  }, []);

  useEffect(() => {
    active.current = true;
    let disposed = false;
    void client.account.getAccountConfig
      .query()
      .then((config) => {
        if (disposed || !config?.configId || !config.uin) return;
        const scope = { expectedAccountUin: config.uin, expectedAccountConfigId: config.configId };
        liveBinding.current = scope;
        setBinding(scope);
      })
      .catch(() => {
        if (!disposed) pushToast({ tone: 'error', message: '无法读取闪传下载账号' });
      });
    return () => {
      active.current = false;
      directRequest.current?.abort();
      disposed = true;
      const scope = liveBinding.current;
      queueMicrotask(() => {
        if (!active.current && scope) void stopOwned(scope).catch(() => undefined);
      });
    };
  }, [pushToast, stopOwned]);

  useEffect(() => {
    if (!binding) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        await refreshDownloads(binding);
      } catch {
        // 暂时失联时保留上次快照，下次读取补齐。
      } finally {
        if (!stopped) timer = setTimeout(poll, 1200);
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [binding, refreshDownloads]);

  async function close() {
    if (busy.current || leaving.current) return;
    leaving.current = true;
    directRequest.current?.abort();
    try {
      if (binding) await stopOwned(binding);
      if (active.current) onClose();
    } catch (reason) {
      pushToast({ tone: 'error', message: '无法暂停闪传下载', detail: String(reason) });
    } finally {
      leaving.current = false;
    }
  }

  async function control(batch: DownloadBatch, action: DownloadAction, fileId?: string) {
    if (!binding || busy.current || leaving.current) return;
    busy.current = true;
    setBusyBatch(batch.id);
    const ref = { ...binding, taskId: batch.id };
    try {
      if (action === 'background') {
        if (!(await client.account.flashBackgroundDownload.mutate({ ...ref, filesetId })))
          throw new Error('下载批次已失效');
        owned.current.delete(batch.id);
      } else if (action === 'pause') {
        await client.account.flashPauseDownloadTask.mutate(ref);
      } else if (action === 'cancel') {
        await client.account.flashCancelDownloadTask.mutate(ref);
      } else if (action === 'retry') {
        if (!(await client.account.flashRetryDownloadTask.mutate(ref)))
          throw new Error('下载仍在收尾，请稍后再试');
        if (batch.foreground) owned.current.add(batch.id);
      } else if (action === 'download') {
        await downloadFlashToDevice(
          { ...ref, fileId },
          () => active.current && liveBinding.current === binding,
          !fileId || batch.files.length === 1
            ? { id: `flash:${batch.id}`, result: flashResult(batch) }
            : undefined,
        );
        return;
      } else {
        await client.account.flashOpenDownloadOutput.mutate({
          ...ref,
          mode:
            batch.files.length === 1 && batch.files[0]?.status === 'done' ? 'file' : 'directory',
        });
      }
      await refreshDownloads(binding);
    } catch (reason) {
      pushToast({ tone: 'error', message: '闪传下载操作失败', detail: String(reason) });
    } finally {
      busy.current = false;
      if (active.current) setBusyBatch(null);
    }
  }

  const current = crumbs[crumbs.length - 1] ?? crumbs[0]!;

  /** 拉一个目录；crumb 必须是最新的（进入前已 setCrumbs）。 */
  const fetchList = useCallback(
    async (pathCrumbs: Crumb[], parentId: string, zipFileId: string): Promise<void> => {
      setLoading(true);
      setError(null);
      const request = ++listRequest.current;
      const key = flashDirectoryKey(filesetId, parentId, zipFileId);
      const cached = pageCache.read<FlashDirectory>(key);
      if (cached?.uploaders?.length) setUploaders(cached.uploaders);
      setEntries(cached ? flashDirectoryEntries(cached, pathCrumbs, filesetId, zipFileId) : []);
      setHasDirectory(cached !== undefined);
      try {
        const res = await client.account.flashListFiles.query({ filesetId, parentId, zipFileId });
        if (listRequest.current !== request) return;
        if (res.uploaders?.length) setUploaders(res.uploaders);
        const list = flashDirectoryEntries(res, pathCrumbs, filesetId, zipFileId);
        pageCache.write(key, res);
        setHasDirectory(true);
        setEntries(list);
        if (
          initialTarget &&
          !searchHandled.current &&
          parentId === initialTarget.parentId &&
          zipFileId === initialTarget.zipFileId
        ) {
          if (list.some((item) => item.fileId === initialTarget.fileId))
            searchHandled.current = true;
          else setError('未找到搜索中的文件，可能已移动或过期；原搜索结果仍保留');
        }
      } catch (e) {
        if (listRequest.current === request) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (listRequest.current === request) setLoading(false);
      }
    },
    [filesetId, initialTarget, pageCache],
  );

  const loadHistory = useCallback(async (): Promise<void> => {
    const request = ++changeRequest.current;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const result = await client.account.flashChangeRecords.query({ filesetId });
      if (request === changeRequest.current) setHistoryRecords(result);
    } catch (reason) {
      if (request === changeRequest.current)
        setHistoryError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (request === changeRequest.current) setHistoryLoading(false);
    }
  }, [filesetId]);

  useEffect(
    () => () => {
      changeRequest.current += 1;
    },
    [],
  );

  const closeHistory = useCallback((): void => {
    setHistoryOpen(false);
    changeRequest.current += 1;
    setHistoryLoading(false);
  }, []);

  const toggleHistory = (): void => {
    if (historyOpen) {
      closeHistory();
      return;
    }
    setHistoryOpen(true);
    void loadHistory();
  };

  // 初始加载根目录。
  useEffect(() => {
    const crumbs = flashCrumbs(title, parentId, zipFileId);
    setCrumbs(crumbs);
    searchHandled.current = false;
    void fetchList(crumbs, parentId, zipFileId);
    return () => {
      ++listRequest.current;
    };
  }, [fetchList, title, parentId, zipFileId]);
  useSearchTargetFocus(
    searchRoot,
    'data-flash-file-id',
    initialTarget?.fileId,
    !loading && entries.length > 0,
  );

  const navTo = (targetIndex: number): void => {
    const next = crumbs.slice(0, targetIndex + 1);
    const top = next[next.length - 1]!;
    setCrumbs(next);
    setSelected(new Map());
    void fetchList(next, top.id, top.zipFileId);
  };

  const enterItem = (file: FlashEntry): void => {
    const zipFileId = file.cliFileId || file.fileId;
    const isZip =
      ZIP_RE.test(file.name) && !current.zipFileId && file.status === 2 && Boolean(zipFileId);
    if (file.isDir) {
      const next: Crumb[] = [
        ...crumbs,
        { name: file.name, id: file.fileId, zipFileId: current.zipFileId },
      ];
      setCrumbs(next);
      setSelected(new Map());
      void fetchList(next, file.fileId, current.zipFileId);
    } else if (isZip) {
      const next: Crumb[] = [...crumbs, { name: file.name, id: '', zipFileId }];
      setCrumbs(next);
      setSelected(new Map());
      void fetchList(next, '', zipFileId);
    }
  };

  const isReady = (file: FlashEntry): boolean => file.status === 2;

  const isAncestorSelected = (path: string): boolean => {
    for (const item of selected.values()) {
      if (item.isDir && path.startsWith(`${item.path}/`)) return true;
    }
    return false;
  };

  const selectKey = (file: FlashEntry): string =>
    `${file.isZipContent ? 'zip:' : 'dir:'}${file.fileId}`;

  const toggleSelect = (file: FlashEntry): void => {
    if (starting || !isReady(file) || isAncestorSelected(file.path)) return;
    multi.toggle(selectKey(file));
  };
  const multi = useMultiSelection({
    ids: entries.filter((file) => isReady(file) && !isAncestorSelected(file.path)).map(selectKey),
    selected: new Set(selected.keys()),
    disabled: starting,
    normalClick: 'passthrough',
    onChange: (keys) => {
      const available = new Map([
        ...selected,
        ...entries.map((file) => [selectKey(file), file] as const),
      ]);
      const next = new Map<string, FlashEntry>();
      for (const key of keys) {
        const file = available.get(key);
        if (file) next.set(key, file);
      }
      setSelected(pruneNestedSelection(next));
    },
  });

  const toggleAll = (checked: boolean): void => {
    if (starting) return;
    setSelected((prev) => {
      const next = new Map(prev);
      for (const file of entries) {
        if (!isReady(file) || isAncestorSelected(file.path)) continue;
        const key = selectKey(file);
        if (checked) next.set(key, file);
        else next.delete(key);
      }
      return pruneNestedSelection(next);
    });
  };

  const handleRowClick = (file: FlashEntry): void => {
    if (file.isDir) {
      enterItem(file);
      return;
    }
    if (
      ZIP_RE.test(file.name) &&
      !current.zipFileId &&
      isReady(file) &&
      (file.cliFileId || file.fileId)
    ) {
      enterItem(file);
      return;
    }
    toggleSelect(file);
  };

  const handleShare = async (): Promise<void> => {
    if (sharing) return;
    setSharing(true);
    try {
      const res = await client.account.getFlashShareLink.mutate({ fileSetId: filesetId });
      if (!res.ok) {
        pushToast({
          tone: res.reason === 'offline' ? 'warning' : 'error',
          message:
            res.reason === 'offline' ? 'QQ 未在线，无法获取闪传分享链接' : '获取闪传分享链接失败',
          detail: res.reason === 'error' ? res.message : undefined,
        });
        return;
      }
      if (await copyTextToClipboard(res.shareUrl)) {
        pushToast({ tone: 'success', message: '已复制分享链接', detail: res.shareUrl });
      } else {
        pushToast({ tone: 'error', message: '复制分享链接失败', detail: res.shareUrl });
      }
    } catch (e) {
      pushToast({
        tone: 'error',
        message: '获取闪传分享链接失败',
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setSharing(false);
    }
  };

  const handleStart = async (): Promise<void> => {
    const items = Array.from(selected.values());
    if (items.length === 0 || !binding || starting || leaving.current) return;
    setStarting(true);
    const item = items.length === 1 ? items[0] : null;
    const controller = new AbortController();
    directRequest.current = controller;
    try {
      if (item && !item.isDir && item.physicalId) {
        let cachedUrl: string | undefined;
        const direct = await tryRemoteDirect(async () => {
          const result = await client.account.flashPrepareDownload.mutate(
            { ...binding, selection: item },
            { signal: controller.signal },
          );
          if (result?.kind !== 'cached') return result;
          cachedUrl = result.url;
          return null;
        }, controller.signal);
        if (controller.signal.aborted || !active.current || liveBinding.current !== binding) return;
        if (cachedUrl) await downloadTaskFile(cachedUrl, binding);
        if (direct || cachedUrl) {
          setSelected(new Map());
          return;
        }
      }
      const res = await client.account.flashStartDownloads.mutate({
        ...binding,
        viewFilesetId: filesetId,
        filesetName: crumbs[0]?.name || title || '闪传下载',
        selections: items.map((it) => ({
          filesetId: it.filesetId,
          fileId: it.fileId,
          physicalId: it.physicalId,
          name: it.name,
          fileSize: it.fileSize,
          path: it.path,
          isDir: it.isDir,
          isZipContent: it.isZipContent,
          zipFileId: it.zipFileId,
        })),
      });
      if (res.cancelled) return;
      if (res.taskId) {
        if (!active.current || leaving.current) {
          await client.account.flashPauseDownloadTask.mutate({
            ...binding,
            taskId: res.taskId,
            foregroundOnly: true,
          });
          return;
        }
        owned.current.add(res.taskId);
      }
      if (!active.current) return;
      setSelected(new Map());
      if (res.started > 0) {
        await refreshDownloads(binding);
      } else {
        pushToast({ tone: 'warning', message: '没有可下载的文件' });
      }
      if (res.errors.length > 0) {
        pushToast({
          tone: 'warning',
          message: '部分文件无法解析',
          detail: res.errors[0],
        });
      }
    } catch (e) {
      if (controller.signal.aborted || (e instanceof Error && e.name === 'AbortError')) return;
      pushToast({
        tone: 'error',
        message: '启动下载失败',
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      directRequest.current = null;
      setStarting(false);
    }
  };

  const selectedCount = selected.size;
  const selectedSize = useMemo(
    () => Array.from(selected.values()).reduce((sum, f) => sum + f.fileSize, 0),
    [selected],
  );
  const uploadBatches = useMemo(() => groupFlashEntries(entries, uploaders), [entries, uploaders]);
  const allReadyCount = entries.filter((f) => isReady(f) && !isAncestorSelected(f.path)).length;
  const allChecked =
    allReadyCount > 0 &&
    entries.every((f) => !isReady(f) || selected.has(selectKey(f)) || isAncestorSelected(f.path));

  const Surface = embedded ? EmbeddedTransfer : Modal;
  return (
    <>
      <Surface presentation="floating" onClose={() => void close()} width={520} title="闪传文件">
        <div
          className="weq-ft"
          {...multi.rootProps}
          ref={(element) => {
            searchRoot.current = element;
            multi.rootProps.ref(element);
          }}
        >
          <header className="weq-ft-head" data-window-drag-handle>
            <span className="weq-ft-title" title={crumbs[0]?.name}>
              {crumbs[0]?.name || 'QQ闪传'}
            </span>
            <div className="weq-ft-actions">
              <button
                type="button"
                className={`weq-ft-btn${historyOpen ? ' is-active' : ''}`}
                onClick={toggleHistory}
                title={historyOpen ? '关闭变更记录窗口' : '变更记录'}
                aria-label="变更记录"
                aria-haspopup="dialog"
                aria-expanded={historyOpen}
                aria-controls="weq-ft-history"
              >
                <History size={15} strokeWidth={1.9} aria-hidden />
              </button>
              <button
                type="button"
                className="weq-ft-btn"
                onClick={() => void handleShare()}
                disabled={sharing}
                title="复制分享链接"
                aria-label="复制分享链接"
              >
                {sharing ? (
                  <Loader2 size={15} strokeWidth={1.9} className="weq-spin" aria-hidden />
                ) : (
                  <Share2 size={15} strokeWidth={1.9} aria-hidden />
                )}
              </button>
              <button
                type="button"
                className="weq-ft-close"
                onClick={() => void close()}
                aria-label="关闭"
                title="关闭"
              >
                <X size={16} strokeWidth={1.9} aria-hidden />
              </button>
            </div>
          </header>

          <nav className="weq-ft-crumbs">
            <button
              type="button"
              className="weq-ft-close"
              disabled={crumbs.length < 2 || loading}
              onClick={() => navTo(crumbs.length - 2)}
              title="返回上一级"
              aria-label="返回上一级"
            >
              <ArrowLeft size={16} aria-hidden />
            </button>
            {crumbs.map((crumb, i) => (
              <span key={`${crumb.zipFileId}::${crumb.id}::${crumb.name}`} className="weq-ft-crumb">
                {i > 0 ? (
                  <ChevronRight
                    size={12}
                    strokeWidth={2}
                    className="weq-ft-crumb-sep"
                    aria-hidden
                  />
                ) : null}
                <button
                  type="button"
                  className={i === crumbs.length - 1 ? 'weq-ft-crumb-current' : 'weq-ft-crumb-link'}
                  onClick={() => navTo(i)}
                  disabled={i === crumbs.length - 1}
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </nav>

          <div className="weq-ft-toolbar">
            <label className="weq-ft-select-all">
              <input
                type="checkbox"
                checked={allChecked}
                disabled={starting || allReadyCount === 0}
                onChange={(e) => toggleAll(e.target.checked)}
              />
              <span>全选</span>
            </label>
            <span className="weq-ft-count">
              {loading && !hasDirectory ? (
                '读取中'
              ) : (
                <NumericText>{`${entries.length} 项`}</NumericText>
              )}
            </span>
            {current.zipFileId ? (
              <span className="weq-ft-toolbar-hint">正在浏览压缩包内容</span>
            ) : null}
            {upload?.phase === 'failed' ? (
              <span role="status">文件上传失败</span>
            ) : upload ? (
              <TransferRing progress={upload} label="闪传文件上传进度" size={18} />
            ) : null}
          </div>

          <div className="weq-ft-body">
            {batches.length > 0 && (
              <section className="weq-ft-batches" aria-label="本分享的下载">
                {batches.map((batch) => {
                  const running = activeDownload(batch);
                  const policyPaused =
                    batch.pausedByPolicy &&
                    batch.files.every(
                      (file) =>
                        file.pausedByPolicy ||
                        ['done', 'failed', 'cancelled'].includes(file.status),
                    );
                  const label = policyPaused
                    ? '省流量模式已暂停'
                    : batch.paused
                      ? '已暂停'
                      : downloadLabel[batch.status];
                  const value =
                    batch.fileSize > 0 ? (batch.downloadedBytes / batch.fileSize) * 100 : undefined;
                  const disabled = busyBatch !== null;
                  return (
                    <section
                      className="weq-ft-batch"
                      key={batch.id}
                      aria-label={`下载 ${batch.files[0]?.relativePath ?? ''}`}
                    >
                      <AnimatedDetails>
                        <summary>
                          <span>
                            {batch.files[0]?.relativePath}
                            {batch.files.length > 1 ? (
                              <NumericText>{` 等 ${batch.files.length} 个文件`}</NumericText>
                            ) : null}
                          </span>
                          <span>{batch.foreground ? label : `${label} · 后台`}</span>
                        </summary>
                        <ul>
                          {batch.files.map((file) => (
                            <li key={file.id}>
                              {file.relativePath} ·{' '}
                              {file.pausedByPolicy
                                ? '省流量模式已暂停'
                                : downloadLabel[file.status]}
                              {IS_WEB && file.status === 'done' && batch.files.length > 1 && (
                                <button
                                  type="button"
                                  className="weq-set-btn"
                                  disabled={disabled}
                                  aria-label={`下载 ${file.relativePath} 到此设备`}
                                  onClick={() => void control(batch, 'download', file.id)}
                                >
                                  <Download size={14} aria-hidden />
                                </button>
                              )}
                              {file.status === 'downloading' && (
                                <NumericText>{` · ${formatSize(file.downloadedBytes)} / ${formatSize(file.fileSize)}`}</NumericText>
                              )}
                            </li>
                          ))}
                        </ul>
                        {batch.error && <p className="weq-ft-batch-error">{batch.error}</p>}
                      </AnimatedDetails>
                      {running && <TaskProgressBar value={value} label="本批次下载进度" />}
                      <div ref={observeCompactToolbar} className="weq-ft-batch-actions">
                        {running && (
                          <>
                            <button
                              title="暂停"
                              type="button"
                              className="weq-set-btn"
                              disabled={disabled}
                              onClick={() => void control(batch, 'pause')}
                            >
                              <Pause size={14} aria-hidden />
                              <ToolbarLabel>暂停</ToolbarLabel>
                            </button>
                            <button
                              title="停止"
                              type="button"
                              className="weq-set-btn"
                              disabled={disabled}
                              onClick={() => void control(batch, 'cancel')}
                            >
                              <Square size={14} aria-hidden />
                              <ToolbarLabel>停止</ToolbarLabel>
                            </button>
                          </>
                        )}
                        {batch.foreground && (running || batch.paused) && (
                          <button
                            title="后台进行"
                            type="button"
                            className="weq-set-btn"
                            disabled={disabled}
                            onClick={() => void control(batch, 'background')}
                          >
                            <ListTodo size={14} aria-hidden />
                            <ToolbarLabel>后台进行</ToolbarLabel>
                          </button>
                        )}
                        {batch.canRetry && (
                          <button
                            title={
                              batch.pausedByPolicy
                                ? '本次继续'
                                : batch.paused
                                  ? '继续'
                                  : '重试未完成文件'
                            }
                            type="button"
                            className="weq-set-btn"
                            disabled={disabled}
                            onClick={() => void control(batch, 'retry')}
                          >
                            <RefreshCw size={14} aria-hidden />
                            <ToolbarLabel>
                              {batch.pausedByPolicy
                                ? '本次继续'
                                : batch.paused
                                  ? '继续'
                                  : '重试未完成文件'}
                            </ToolbarLabel>
                          </button>
                        )}
                        {IS_WEB && batch.files.some((file) => file.status === 'done') && (
                          <button
                            title={batch.files.length === 1 ? '下载到此设备' : '下载已完成文件'}
                            type="button"
                            className="weq-set-btn"
                            disabled={disabled}
                            onClick={() => void control(batch, 'download')}
                          >
                            <Download size={14} aria-hidden />
                            <ToolbarLabel>
                              {batch.files.length === 1 ? '下载到此设备' : '下载已完成文件'}
                            </ToolbarLabel>
                          </button>
                        )}
                        {!IS_WEB && batch.files.some((file) => file.status === 'done') && (
                          <button
                            title={batch.files.length === 1 ? '打开文件' : '打开下载目录'}
                            type="button"
                            className="weq-set-btn"
                            disabled={disabled}
                            onClick={() => void control(batch, 'open')}
                          >
                            <FolderOpen size={14} aria-hidden />
                            <ToolbarLabel>
                              {batch.files.length === 1 ? '打开文件' : '打开下载目录'}
                            </ToolbarLabel>
                          </button>
                        )}
                      </div>
                    </section>
                  );
                })}
              </section>
            )}
            {error ? (
              <div className="weq-ft-error">
                <p>加载失败：{error}</p>
                <button
                  type="button"
                  className="weq-ft-btn"
                  onClick={() => void fetchList(crumbs, current.id, current.zipFileId)}
                >
                  <RefreshCw size={14} aria-hidden />
                  重试
                </button>
              </div>
            ) : null}
            {loading && !hasDirectory ? (
              <div className="weq-ft-loading" role="status" aria-label="正在读取文件">
                <Loader2 size={22} strokeWidth={1.9} className="weq-spin" aria-hidden />
              </div>
            ) : !hasDirectory ? null : entries.length === 0 ? (
              <div className="weq-ft-empty">
                <FolderOpen size={34} strokeWidth={1.5} aria-hidden />
                <p>这里没有文件</p>
              </div>
            ) : (
              <div className="weq-ft-grid">
                {uploadBatches.map((batch) => {
                  const uploaderName = batch.uploader?.nickname || batch.uploaderId;
                  const uploaderAvatar = cachedAvatarUrl(batch.uploader?.avatarUrl);
                  return (
                    <section className="weq-ft-batch-group" key={batch.key}>
                      {batch.showHeader ? (
                        <div className="weq-ft-batch-head">
                          {batch.timestamp > 0 ? (
                            <span className="weq-ft-batch-time">
                              {formatUploadTime(batch.timestamp)}
                            </span>
                          ) : null}
                          {batch.timestamp > 0 && uploaderName ? (
                            <span className="weq-ft-batch-sep" aria-hidden>
                              ·
                            </span>
                          ) : null}
                          {uploaderName ? (
                            <span className="weq-ft-batch-uploader" title={uploaderName}>
                              <span
                                className="weq-ft-batch-avatar"
                                title={uploaderName}
                                aria-hidden
                              >
                                {uploaderAvatar ? (
                                  <img src={uploaderAvatar} alt="" draggable={false} />
                                ) : (
                                  uploaderName.slice(0, 1)
                                )}
                              </span>
                              <span className="weq-ft-batch-uploader-name" title={uploaderName}>
                                {uploaderName} 添加
                              </span>
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {batch.files.map((file) => {
                        const ready = isReady(file);
                        const key = selectKey(file);
                        const checked = selected.has(key) || isAncestorSelected(file.path);
                        const icon = file.isDir
                          ? 'folder.png'
                          : file.name && ZIP_RE.test(file.name)
                            ? 'rar.png'
                            : fileExtIcon(file.name);
                        return (
                          <div
                            key={key}
                            data-flash-file-id={file.fileId}
                            role="button"
                            {...multi.itemProps(key, !ready && !file.isDir)}
                            className={`weq-ft-card${!ready && !file.isDir ? ' weq-ft-card-muted' : ''}${checked ? ' weq-ft-card-checked' : ''}`}
                            onClick={() => handleRowClick(file)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && e.target === e.currentTarget) {
                                e.preventDefault();
                                handleRowClick(file);
                              }
                            }}
                          >
                            <img
                              className="weq-ft-card-icon"
                              src={fileIconUrl(icon)}
                              alt=""
                              draggable={false}
                            />
                            <div className="weq-ft-card-main">
                              <span className="weq-ft-card-name" title={file.name}>
                                {file.name}
                              </span>
                              <span className="weq-ft-card-meta">
                                {file.isDir ? (
                                  '文件夹'
                                ) : (
                                  <span className="weq-number weq-number-inherit">
                                    {formatSize(file.fileSize)}
                                  </span>
                                )}
                                {!ready && !file.isDir ? ' · 等待上传' : ''}
                              </span>
                            </div>
                            <FlashFileProgress file={file} />
                            <label
                              className={`weq-ft-check${!ready ? ' weq-ft-check-disabled' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
                                toggleSelect(file);
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={starting || !ready || isAncestorSelected(file.path)}
                                aria-label={`选择 ${file.name}`}
                                readOnly
                              />
                            </label>
                            {file.isDir ||
                            (ZIP_RE.test(file.name) &&
                              !current.zipFileId &&
                              ready &&
                              Boolean(file.cliFileId || file.fileId)) ? (
                              <ChevronRight size={15} className="weq-ft-card-arrow" aria-hidden />
                            ) : (
                              <span className="weq-ft-card-arrow" />
                            )}
                          </div>
                        );
                      })}
                    </section>
                  );
                })}
              </div>
            )}
          </div>

          <footer className="weq-ft-foot">
            <span className="weq-ft-foot-summary">
              {selectedCount > 0 ? (
                <NumericText>{`已选 ${selectedCount} 项 · ${formatSize(selectedSize)}`}</NumericText>
              ) : (
                '未选择文件'
              )}
            </span>
            <button
              type="button"
              className="weq-ft-btn-primary"
              disabled={selectedCount === 0 || starting || !binding}
              onClick={() => void handleStart()}
            >
              {starting ? (
                <TransferRing progress={{ phase: 'preparing' }} label="闪传下载进度" size={16} />
              ) : (
                <Download size={15} strokeWidth={2} aria-hidden />
              )}
              <span>{starting ? '下载中…' : '下载'}</span>
            </button>
          </footer>
        </div>
      </Surface>

      {historyOpen ? (
        <Modal presentation="floating" centered onClose={closeHistory} width={440} title="变更记录">
          <section id="weq-ft-history" className="weq-ft-history" aria-label="闪传变更记录">
            <header className="weq-ft-history-head" data-window-drag-handle>
              <div className="weq-ft-history-heading">
                <span className="weq-ft-history-title">变更记录</span>
                <span className="weq-ft-history-subtitle" title={title}>
                  {title}
                </span>
              </div>
              {historyRecords ? (
                <span className="weq-ft-history-count">
                  <NumericText>{`${historyRecords.length} 条`}</NumericText>
                </span>
              ) : null}
              <button
                type="button"
                className="weq-ft-history-refresh"
                onClick={() => void loadHistory()}
                disabled={historyLoading}
                title="刷新变更记录"
                aria-label="刷新变更记录"
              >
                <RefreshCw
                  size={13}
                  strokeWidth={1.9}
                  className={historyLoading ? 'weq-spin' : undefined}
                  aria-hidden
                />
              </button>
              <button
                type="button"
                className="weq-ft-close"
                onClick={closeHistory}
                title="关闭变更记录"
                aria-label="关闭变更记录"
              >
                <X size={16} strokeWidth={1.9} aria-hidden />
              </button>
            </header>
            <div className="weq-ft-history-list">
              {historyLoading && !historyRecords ? (
                <div className="weq-ft-history-state" role="status">
                  <Loader2 size={18} strokeWidth={1.9} className="weq-spin" aria-hidden />
                  <span>读取变更记录…</span>
                </div>
              ) : historyError ? (
                <div className="weq-ft-history-state is-error">
                  <p>加载失败：{historyError}</p>
                  <button type="button" className="weq-ft-btn" onClick={() => void loadHistory()}>
                    <RefreshCw size={13} aria-hidden />
                    重试
                  </button>
                </div>
              ) : !historyRecords || historyRecords.length === 0 ? (
                <div className="weq-ft-history-state">
                  <History size={20} strokeWidth={1.6} aria-hidden />
                  <span>暂无变更记录</span>
                </div>
              ) : (
                historyRecords.map((record) => {
                  const { label, tone, Icon } = flashChangeMeta(record.action);
                  const actorName = record.actor.nickname || '未知用户';
                  const avatar = cachedAvatarUrl(record.actor.avatarUrl);
                  const time = record.timestamp * 1000;
                  return (
                    <article
                      key={`${record.timestamp}|${record.action}|${record.batchId}|${actorName}|${record.description}`}
                      className="weq-ft-change-item"
                    >
                      <span
                        className={`weq-ft-change-kind is-${tone}`}
                        title={label}
                        aria-label={label}
                      >
                        <Icon size={14} strokeWidth={1.9} aria-hidden />
                      </span>
                      <span className="weq-ft-change-avatar" title={actorName}>
                        {avatar ? (
                          <img src={avatar} alt="" draggable={false} />
                        ) : (
                          actorName.slice(0, 1)
                        )}
                      </span>
                      <div className="weq-ft-change-main">
                        <p className="weq-ft-change-desc">{record.description || label}</p>
                        <div className="weq-ft-change-meta">
                          <span className="weq-ft-change-actor" title={actorName}>
                            {actorName}
                          </span>
                          {record.timestamp > 0 ? (
                            <>
                              <span aria-hidden>·</span>
                              <time dateTime={new Date(time).toISOString()}>
                                {formatUploadTime(time)}
                              </time>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        </Modal>
      ) : null}
    </>
  );
}
