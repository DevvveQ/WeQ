/**
 * 「手机备份」管理页面：自动检查本账号 msgbackup / MsgBackup、选择其他 32 位大写 hash 文件夹、
 * 自动识别新版 NT / 旧版 PCQQ TD 备份并在线取密钥解密到 WeQ 缓存，以及添加历史管理。
 *
 * 原 QQ 备份目录永远只读；这里的删除只清理 WeQ 自己的解密缓存与记录。
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactElement,
} from 'react';
import {
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  Database,
  Download,
  Eye,
  FolderOpen,
  FolderSearch,
  HardDrive,
  History,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import { client, trpc } from '../trpc/client';
import { accountBinding } from '../lib/clientPreferences';
import { useRenderDocument } from '../lib/renderDocument';
import { useExportSavePolicy } from '../hooks/useExportSavePolicy';
import { Modal } from './Dialog';
import { useDialog } from './Dialog.shared';
import { ServerSavePrompt } from './ServerSavePrompt';
import { useToast } from './Toast.shared';
import { FULL_FORMATS, type ExportFormat } from '../views/export/types';
import type { PhoneBackupProgress, PhoneBackupRecordSummary } from '../../../main/phone_backup';
import '../styles/phone-backup.css';

type PhoneBackupExportFormat = Exclude<ExportFormat, 'vcard'>;

type Candidate = {
  dirPath: string;
  dirName: string;
  mtimeMs: number;
  sizeBytes: number;
  databaseCount: number;
};

type PickedInfo = Candidate & { databaseCount: number };

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function folderShortName(dirName: string): string {
  return dirName.length > 10 ? `${dirName.slice(0, 6)}…${dirName.slice(-4)}` : dirName;
}

function hasDraggedFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

export function PhoneBackupManager({
  onClose,
  showCloseButton = true,
  onOpenRecord,
}: {
  onClose: () => void;
  showCloseButton?: boolean;
  onOpenRecord: (recordId: string) => void | Promise<void>;
}): ReactElement {
  const binding = accountBinding();
  const ownerDocument = useRenderDocument();
  const utils = trpc.useUtils();
  const confirm = useDialog((state) => state.confirm);
  const pushToast = useToast((state) => state.push);
  const overview = trpc.phoneBackup.overview.useQuery(binding ?? undefined, {
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const data = overview.data;
  const qqOnline = Boolean(data?.account.qqOnline);
  const [picked, setPicked] = useState<PickedInfo | null>(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [pickError, setPickError] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [addingDirPath, setAddingDirPath] = useState<string | null>(null);
  const [addingLabel, setAddingLabel] = useState('');
  const [addingUpdate, setAddingUpdate] = useState(false);
  const [progress, setProgress] = useState<PhoneBackupProgress | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [exportRecord, setExportRecord] = useState<PhoneBackupRecordSummary | null>(null);
  const [exportFormats, setExportFormats] = useState<PhoneBackupExportFormat[]>(['json']);
  const [exportMedia, setExportMedia] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const exportSave = useExportSavePolicy();
  const exportValidationId = useId();
  const subscriptionRef = useRef<{ unsubscribe(): void } | null>(null);
  const addingRef = useRef(false);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    return () => {
      subscriptionRef.current?.unsubscribe();
      subscriptionRef.current = null;
      addingRef.current = false;
    };
  }, []);

  const candidates = useMemo<Candidate[]>(() => data?.current.candidates ?? [], [data]);
  const records = useMemo<PhoneBackupRecordSummary[]>(() => data?.records ?? [], [data]);
  const findExistingRecord = useCallback(
    (dirPath: string, dirName: string) =>
      records.find(
        (record) =>
          record.dirPath === dirPath || record.dirName.toUpperCase() === dirName.toUpperCase(),
      ) ?? null,
    [records],
  );
  const busy = addingDirPath !== null || openingId !== null;
  const exportDisabledReason = exporting
    ? '正在创建导出任务，请稍候'
    : exportSave.picking
      ? '正在选择保存位置，请稍候'
      : busy
        ? addingDirPath !== null
          ? '正在添加或更新手机备份，请稍候'
          : '正在打开手机备份，请稍候'
        : !exportSave.binding
          ? '账号资料尚未就绪，请稍候'
          : exportFormats.length === 0
            ? '请至少选择一种导出格式'
            : null;

  const showErrorToast = useCallback(
    (message: string, title = '添加手机备份失败') => {
      pushToast({
        tone: 'error',
        durationKind: 'long',
        title,
        summary: message,
        detail: message,
      });
    },
    [pushToast],
  );

  const inspectPickedPath = useCallback(async (dirPath: string) => {
    setPickBusy(true);
    setPickError('');
    try {
      const info = await client.phoneBackup.inspectDirectory.query({ dirPath });
      setPicked({
        dirPath: info.dirPath,
        dirName: info.dirName,
        mtimeMs: info.mtimeMs,
        sizeBytes: info.sizeBytes,
        databaseCount: info.databaseCount,
      });
    } catch (error) {
      const message = errMessage(error);
      setPicked(null);
      setPickError(message);
    } finally {
      setPickBusy(false);
    }
  }, []);

  const pickDirectory = useCallback(async () => {
    if (pickBusy || addingRef.current) return;
    setPickBusy(true);
    setPickError('');
    try {
      const pickedPath = await client.phoneBackup.pickDirectory.mutate();
      if (!pickedPath) return;
      await inspectPickedPath(pickedPath);
    } catch (error) {
      const message = errMessage(error);
      setPicked(null);
      setPickError(message);
    } finally {
      setPickBusy(false);
    }
  }, [inspectPickedPath, pickBusy]);

  const handleDragEnter = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (busy || !hasDraggedFiles(event)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    [busy],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (busy || !hasDraggedFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setDragActive(true);
    },
    [busy],
  );

  const handleDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!hasDraggedFiles(event) && !event.dataTransfer?.files?.length) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (busy || pickBusy) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) {
        setPicked(null);
        setPickError('没有读到拖入的文件夹，请点击选择目录。');
        return;
      }
      if (files.length > 1) {
        setPicked(null);
        setPickError('一次只能添加一个备份文件夹，请只拖入一个文件夹。');
        return;
      }
      const file = files[0];
      const dirPath = file ? (window.weq?.pathForFile?.(file) ?? '') : '';
      if (!dirPath) {
        setPicked(null);
        setPickError('无法读取拖入文件夹的路径，请点击选择目录。');
        return;
      }
      void inspectPickedPath(dirPath);
    },
    [busy, inspectPickedPath, pickBusy],
  );

  const addBackup = useCallback(
    async (dirPath: string, dirName: string) => {
      if (addingRef.current) return;
      const updating = Boolean(findExistingRecord(dirPath, dirName));
      const errorTitle = updating ? '更新手机备份失败' : '添加手机备份失败';
      if (!qqOnline) {
        showErrorToast(
          data?.account.uin
            ? `需要账号 ${data.account.uin} 的 QQ 在线才能${updating ? '更新' : '添加'}手机备份。`
            : `需要当前账号的 QQ 在线才能${updating ? '更新' : '添加'}手机备份。`,
          errorTitle,
        );
        return;
      }
      addingRef.current = true;
      setAddingDirPath(dirPath);
      setAddingLabel(folderShortName(dirName));
      setAddingUpdate(updating);
      setProgress(null);
      const operationId = crypto.randomUUID();
      subscriptionRef.current?.unsubscribe();
      try {
        subscriptionRef.current = client.phoneBackup.addProgress.subscribe(
          { operationId },
          {
            onData(event) {
              setProgress(event);
            },
            onError(error) {
              setProgress({
                operationId,
                phase: 'error',
                percent: 100,
                index: 0,
                total: 0,
                message: errMessage(error),
              });
            },
          },
        );
        const record = await client.phoneBackup.add.mutate({
          dirPath,
          operationId,
          ...(binding ?? {}),
        });
        await utils.phoneBackup.overview.invalidate();
        setPicked(null);
        pushToast({
          tone: 'success',
          title: updating ? '手机备份已更新' : '手机备份已添加',
          summary: `${record.conversationCount} 个会话，${record.totalMessages} 条消息`,
          detail: `备份文件夹：${record.dirPath}（解密缓存仅保存在 WeQ）`,
        });
      } catch (error) {
        showErrorToast(errMessage(error), errorTitle);
      } finally {
        subscriptionRef.current?.unsubscribe();
        subscriptionRef.current = null;
        addingRef.current = false;
        setAddingDirPath(null);
        setAddingLabel('');
        setAddingUpdate(false);
      }
    },
    [
      binding,
      data?.account.uin,
      findExistingRecord,
      pushToast,
      qqOnline,
      showErrorToast,
      utils.phoneBackup.overview,
    ],
  );

  const removeRecord = useCallback(
    async (id: string, dirName: string) => {
      if (removingId) return;
      const confirmed = await confirm(
        '删除手机备份记录？',
        '只会删除 WeQ 里的解密缓存和添加记录，不会删除 QQ 原始备份文件夹。删除后需要重新添加才能查看。',
        { danger: 'outline', okLabel: '删除记录', cancelLabel: '保留', ownerDocument },
      );
      if (!confirmed) return;
      setRemovingId(id);
      try {
        await client.phoneBackup.remove.mutate({ id, ...(binding ?? {}) });
        await utils.phoneBackup.overview.invalidate();
        pushToast({
          tone: 'success',
          title: '已删除手机备份记录',
          summary: `已清理 WeQ 中 ${folderShortName(dirName)} 的解密缓存，QQ 原始备份未改动。`,
        });
      } catch (error) {
        pushToast({
          tone: 'error',
          title: '删除手机备份记录失败',
          summary: errMessage(error),
          durationKind: 'long',
        });
      } finally {
        setRemovingId(null);
      }
    },
    [binding, confirm, ownerDocument, pushToast, removingId, utils.phoneBackup.overview],
  );

  const openRecord = useCallback(
    async (id: string) => {
      if (busy) return;
      setOpeningId(id);
      try {
        await onOpenRecord(id);
        setOpeningId(null);
        onClose();
      } catch (error) {
        setOpeningId(null);
        const message = errMessage(error);
        pushToast({
          tone: 'error',
          title: '打开手机备份失败',
          summary: message,
          detail: message,
          durationKind: 'long',
        });
      }
    },
    [busy, onClose, onOpenRecord, pushToast],
  );

  const openExportDialog = useCallback(
    (record: PhoneBackupRecordSummary) => {
      if (busy || !record.cachePresent) return;
      setExportError('');
      setExportRecord(record);
    },
    [busy],
  );

  const closeExportDialog = useCallback(() => {
    if (exporting) return;
    setExportRecord(null);
    setExportError('');
  }, [exporting]);

  const toggleExportFormat = useCallback((format: PhoneBackupExportFormat) => {
    setExportFormats((current) =>
      current.includes(format) ? current.filter((item) => item !== format) : [...current, format],
    );
  }, []);

  const runExport = useCallback(async () => {
    if (!exportRecord || exporting || exportFormats.length === 0) return;
    const expected = exportSave.binding;
    if (!expected) {
      setExportError('账号资料尚未就绪，请稍后重试。');
      return;
    }
    setExporting(true);
    setExportError('');
    try {
      const formats = [...exportFormats];
      const savePolicy = await exportSave.prepareSave(undefined, {
        kind: 'bundle',
        name: `手机备份 ${folderShortName(exportRecord.dirName)}`,
      });
      if (!savePolicy) return;
      const result = await client.phoneBackup.startExport.mutate({
        ...expected,
        backupId: exportRecord.id,
        formats,
        exportMedia,
        savePolicy,
      });
      pushToast({
        tone: 'success',
        title: '已创建手机备份导出任务',
        summary: `${result.taskIds.length} 个会话（${formats.join(' / ')}）`,
        detail: '可在导出中心查看进度或另存；只导出备份内已有附件，不补全本机或云端媒体。',
      });
      setExportRecord(null);
    } catch (error) {
      const message = errMessage(error);
      setExportError(message);
      pushToast({
        tone: 'error',
        title: '导出手机备份失败',
        summary: message,
        detail: message,
        durationKind: 'long',
      });
    } finally {
      setExporting(false);
    }
  }, [exportFormats, exportMedia, exportRecord, exportSave, exporting, pushToast]);

  const activeId = data?.activeId ?? null;
  const pickedExisting = picked ? findExistingRecord(picked.dirPath, picked.dirName) : null;
  const percent = progress
    ? progress.phase === 'done' || progress.phase === 'error'
      ? 100
      : progress.percent
    : 0;

  return (
    <div className="weq-phone-backup-page" role="region" aria-label="手机备份">
      <header className="weq-phone-backup-header">
        <div className="weq-phone-backup-title">
          <h2>
            <Smartphone size={20} aria-hidden />
            手机备份
          </h2>
          <p>
            {data?.account.uin
              ? `当前账号 ${data.account.uin}；解密缓存只保存在 WeQ，不改动 QQ 原始备份`
              : '解密缓存只保存在 WeQ，不改动 QQ 原始备份'}
          </p>
        </div>
        <div className="weq-phone-backup-header-actions">
          <span
            className={`weq-phone-backup-online ${qqOnline ? 'is-online' : 'is-offline'}`}
            title={qqOnline ? '当前账号的 QQ 在线，可换取备份密钥' : '需要 QQ 在线才能添加'}
          >
            <i aria-hidden />
            {qqOnline ? 'QQ 在线' : 'QQ 未在线'}
          </span>
          <button
            type="button"
            className="weq-phone-backup-icon-btn"
            title="刷新备份目录与添加历史"
            aria-label="刷新备份目录与添加历史"
            disabled={overview.isFetching || busy}
            onClick={() => void overview.refetch()}
          >
            <RefreshCw
              size={16}
              className={overview.isFetching ? 'is-spinning' : undefined}
              aria-hidden
            />
          </button>
          {showCloseButton ? (
            <button
              type="button"
              className="weq-phone-backup-icon-btn"
              title="关闭手机备份窗口"
              aria-label="关闭手机备份窗口"
              disabled={busy}
              onClick={onClose}
            >
              <X size={16} aria-hidden />
            </button>
          ) : null}
        </div>
      </header>

      <div className="weq-phone-backup-scroll">
        {overview.error ? (
          <div className="weq-phone-backup-error" role="alert">
            <AlertTriangle size={18} aria-hidden />
            <div>
              <strong>读取手机备份信息失败</strong>
              <span>{errMessage(overview.error)}</span>
            </div>
            <button type="button" onClick={() => void overview.refetch()}>
              重试
            </button>
          </div>
        ) : null}

        {!qqOnline ? (
          <div className="weq-phone-backup-notice" role="status">
            <AlertTriangle size={17} aria-hidden />
            <span>需要当前账号的 QQ 在线才能添加手机备份；历史记录和已添加的备份仍可查看。</span>
          </div>
        ) : null}

        {busy ? (
          <section className="weq-phone-backup-progress" aria-label="添加进度">
            <div className="weq-phone-backup-progress-head">
              <span className="weq-phone-backup-progress-icon">
                <Loader2 size={18} className="is-spinning" aria-hidden />
              </span>
              <div>
                <strong>
                  {addingUpdate ? '正在更新' : '正在添加'} {addingLabel}
                </strong>
                <span>{progress?.message ?? '准备中…'}</span>
              </div>
              <em>{Math.round(percent)}%</em>
            </div>
            <div
              className="weq-phone-backup-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(percent)}
            >
              <i style={{ width: `${Math.max(2, percent)}%` }} />
            </div>
            <p>逐个数据库在线获取密钥并解密；任一数据库失败会整体中止，不保存半成品。</p>
          </section>
        ) : null}

        <section className="weq-phone-backup-section">
          <div className="weq-phone-backup-section-head">
            <div>
              <h3>
                <FolderOpen size={17} aria-hidden />
                其他目录
              </h3>
              {/* <p>
                把备份文件夹直接拖入框中，或点击框选择；只接受 <code>32 位大写字母/数字</code> 的
                hash 文件夹（如 <code>DDA34BB01EA7554DA41A8DF5A0EF737B</code>），不支持{' '}
                <code>temp</code> 或临时库。
              </p> */}
            </div>
          </div>
          <div
            className={`weq-phone-backup-dropzone${dragActive ? ' is-dragging' : ''}${
              picked ? ' is-picked' : ''
            }`}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {picked ? (
              <>
                <div className="weq-phone-backup-dropzone-picked">
                  <article className="weq-phone-backup-card is-picked">
                    <span className="weq-phone-backup-card-icon" aria-hidden>
                      <CheckCircle2 size={20} />
                    </span>
                    <div className="weq-phone-backup-card-main">
                      <strong title={picked.dirPath}>{picked.dirName}</strong>
                      <div className="weq-phone-backup-meta">
                        <span>
                          <CalendarDays size={13} aria-hidden />
                          {formatDateTime(picked.mtimeMs)}
                        </span>
                        <span>
                          <HardDrive size={13} aria-hidden />
                          {formatBytes(picked.sizeBytes)}
                        </span>
                        <span>
                          <Database size={13} aria-hidden />
                          {picked.databaseCount} 个数据库
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="weq-set-btn weq-set-btn-primary weq-phone-backup-add-btn"
                      disabled={busy || pickBusy || !qqOnline}
                      title={
                        !qqOnline
                          ? `需要 QQ 在线才能${pickedExisting ? '更新' : '添加'}手机备份`
                          : pickedExisting
                            ? '更新选中的手机备份（覆盖旧解密缓存）'
                            : '添加选中的手机备份'
                      }
                      onClick={() => void addBackup(picked.dirPath, picked.dirName)}
                    >
                      {pickedExisting ? (
                        <RefreshCw size={15} aria-hidden />
                      ) : (
                        <FolderOpen size={15} aria-hidden />
                      )}
                      {pickedExisting ? '更新' : '添加'}
                    </button>
                  </article>
                  <div className="weq-phone-backup-dropzone-picked-foot">
                    <span>继续把其他文件夹拖入框中，或重新选择以替换当前目录。</span>
                    <button
                      type="button"
                      className="weq-set-btn weq-phone-backup-pick-btn"
                      disabled={pickBusy || busy}
                      onClick={() => void pickDirectory()}
                    >
                      {pickBusy ? (
                        <Loader2 size={15} className="is-spinning" aria-hidden />
                      ) : (
                        <FolderSearch size={15} aria-hidden />
                      )}
                      {pickBusy ? '检查中…' : '重新选择'}
                    </button>
                  </div>
                </div>
                {dragActive ? (
                  <div className="weq-phone-backup-dropzone-overlay" aria-hidden>
                    <FolderSearch size={22} />
                    <span>松开鼠标，替换当前文件夹</span>
                  </div>
                ) : null}
              </>
            ) : (
              <button
                type="button"
                className="weq-phone-backup-dropzone-idle"
                disabled={pickBusy || busy}
                onClick={() => void pickDirectory()}
              >
                <span className="weq-phone-backup-dropzone-icon" aria-hidden>
                  {pickBusy ? (
                    <Loader2 size={24} className="is-spinning" />
                  ) : (
                    <FolderSearch size={24} />
                  )}
                </span>
                <strong>
                  {pickBusy
                    ? '正在检查文件夹…'
                    : dragActive
                      ? '松开鼠标，放入备份文件夹'
                      : '点击选择文件夹，或把文件夹拖到这里'}
                </strong>
                <span className="weq-phone-backup-dropzone-desc">
                  选择<code> 32 位大写字母/数字</code> 的 hash 文件夹
                </span>
                <span className="weq-phone-backup-pick-btn" aria-hidden>
                  {pickBusy ? (
                    <Loader2 size={15} className="is-spinning" />
                  ) : (
                    <FolderSearch size={15} />
                  )}
                  {pickBusy ? '检查中…' : '选择目录'}
                </span>
              </button>
            )}
          </div>
          {pickError ? (
            <div className="weq-phone-backup-pick-error" role="alert">
              <AlertTriangle size={15} aria-hidden />
              <span>{pickError}</span>
            </div>
          ) : null}
        </section>

        <section className="weq-phone-backup-section">
          <div className="weq-phone-backup-section-head">
            <div>
              <h3>
                <Smartphone size={17} aria-hidden />
                本账号的 msgBackup
              </h3>
              {/* <p>
                自动检查账号目录下的 <code>nt_data/msgbackup</code> 与 <code>MsgBackup</code>
                {data?.current.rootPaths.length
                  ? `：${data.current.rootPaths.join('、')}`
                  : '（未找到账号备份目录）'}
              </p> */}
            </div>
            {candidates.length > 0 ? (
              <span className="weq-phone-backup-count">{candidates.length} 份</span>
            ) : null}
          </div>
          {candidates.length > 0 ? (
            <div className="weq-phone-backup-cards">
              {candidates.map((candidate) => {
                const updating = Boolean(findExistingRecord(candidate.dirPath, candidate.dirName));
                return (
                  <article key={candidate.dirPath} className="weq-phone-backup-card">
                    <span className="weq-phone-backup-card-icon" aria-hidden>
                      <Smartphone size={20} />
                    </span>
                    <div className="weq-phone-backup-card-main">
                      <strong title={candidate.dirName}>
                        {folderShortName(candidate.dirName)}
                      </strong>
                      <div className="weq-phone-backup-meta">
                        <span>
                          <CalendarDays size={13} aria-hidden />
                          {formatDateTime(candidate.mtimeMs)}
                        </span>
                        <span>
                          <HardDrive size={13} aria-hidden />
                          {formatBytes(candidate.sizeBytes)}
                        </span>
                        <span>
                          <Database size={13} aria-hidden />
                          {candidate.databaseCount} 个数据库
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="weq-set-btn weq-set-btn-primary weq-phone-backup-add-btn"
                      disabled={busy || !qqOnline}
                      title={
                        !qqOnline
                          ? `需要 QQ 在线才能${updating ? '更新' : '添加'}手机备份`
                          : updating
                            ? '更新这份手机备份（覆盖旧解密缓存）'
                            : '添加这份手机备份'
                      }
                      onClick={() => void addBackup(candidate.dirPath, candidate.dirName)}
                    >
                      {updating ? (
                        <RefreshCw size={15} aria-hidden />
                      ) : (
                        <FolderOpen size={15} aria-hidden />
                      )}
                      {updating ? '更新' : '添加'}
                    </button>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="weq-phone-backup-empty-card">
              <span className="weq-phone-backup-empty-icon" aria-hidden>
                <FolderSearch size={22} />
              </span>
              <div>
                <strong>当前账号目录下没有找到手机备份</strong>
                <p>
                  可以在上方「其他目录」选择或拖入备份文件夹；请选择 32 位大写字母/数字的 hash
                  文件夹。
                </p>
              </div>
            </div>
          )}
        </section>

        <section className="weq-phone-backup-section">
          <div className="weq-phone-backup-section-head">
            <div>
              <h3>
                <History size={17} aria-hidden />
                添加历史
              </h3>
              {/* <p>「打开查看」会在主界面会话列表打开手机备份视图；删除只清理 WeQ 解密缓存。</p> */}
            </div>
            {records.length > 0 ? (
              <span className="weq-phone-backup-count">{records.length} 条</span>
            ) : null}
          </div>
          {records.length === 0 ? (
            <div className="weq-phone-backup-empty-card">
              <span className="weq-phone-backup-empty-icon" aria-hidden>
                <History size={22} />
              </span>
              <div>
                <strong>还没有添加过手机备份</strong>
                <p>从上面选择一份本账号备份，或挑选其他 hash 文件夹并添加。</p>
              </div>
            </div>
          ) : (
            <div className="weq-phone-backup-history">
              {records.map((record) => {
                const isActive = activeId === record.id;
                const removing = removingId === record.id;
                return (
                  <article
                    key={record.id}
                    className={`weq-phone-backup-history-item ${isActive ? 'is-active' : ''}`}
                  >
                    <div className="weq-phone-backup-history-head">
                      <span className="weq-phone-backup-card-icon" aria-hidden>
                        <Smartphone size={20} />
                      </span>
                      <div className="weq-phone-backup-history-title">
                        <div>
                          <strong title={record.dirName}>
                            备份 {folderShortName(record.dirName)}
                          </strong>
                          {isActive ? <em>当前查看</em> : null}
                          {!record.cachePresent ? <em className="is-warn">缓存缺失</em> : null}
                        </div>
                        <div className="weq-phone-backup-meta">
                          <span>
                            <CalendarDays size={13} aria-hidden />
                            备份时间 {formatDateTime(record.backupTime)}
                          </span>
                          <span>
                            <HardDrive size={13} aria-hidden />
                            {formatBytes(record.sizeBytes)}
                          </span>
                          <span>
                            <MessageSquareText size={13} aria-hidden />
                            {record.conversationCount} 个会话，{record.totalMessages} 条消息
                          </span>
                          <span>
                            <Database size={13} aria-hidden />
                            {record.databaseCount} 个数据库
                          </span>
                        </div>
                      </div>
                      <span className="weq-phone-backup-added-at">
                        添加于 {formatDateTime(record.addedAt)}
                      </span>
                    </div>
                    <div className="weq-phone-backup-history-actions">
                      <button
                        type="button"
                        className="weq-set-btn weq-set-btn-primary"
                        disabled={busy || !record.cachePresent}
                        onClick={() => void openRecord(record.id)}
                      >
                        {openingId === record.id ? (
                          <Loader2 size={15} className="is-spinning" aria-hidden />
                        ) : (
                          <Eye size={15} aria-hidden />
                        )}
                        {openingId === record.id ? '打开中…' : '打开查看'}
                      </button>
                      <button
                        type="button"
                        className="weq-set-btn weq-phone-backup-danger"
                        data-danger="outline"
                        disabled={busy || removing}
                        onClick={() => void removeRecord(record.id, record.dirName)}
                      >
                        {removing ? (
                          <Loader2 size={15} className="is-spinning" aria-hidden />
                        ) : (
                          <Trash2 size={15} aria-hidden />
                        )}
                        删除记录
                      </button>
                      <button
                        type="button"
                        className="weq-set-btn weq-phone-backup-export-btn"
                        disabled={
                          busy ||
                          !record.cachePresent ||
                          (exporting && exportRecord?.id === record.id)
                        }
                        title={
                          record.cachePresent
                            ? '导出这份手机备份（只转换备份内容，不补全媒体）'
                            : '解密缓存缺失，请重新添加'
                        }
                        onClick={() => openExportDialog(record)}
                      >
                        <Download size={15} aria-hidden />
                        导出
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <footer className="weq-phone-backup-footer">
          <span>
            <Smartphone size={14} aria-hidden />
            添加的手机备份解密缓存保存在 WeQ 数据目录的 <code>phone-backup</code> 下
          </span>
        </footer>
      </div>

      {exportSave.serverLocation ? (
        <ServerSavePrompt
          name={exportSave.serverLocation.name}
          onChoose={exportSave.chooseServerLocation}
        />
      ) : null}

      {exportRecord ? (
        <Modal
          title="导出手机备份"
          width={560}
          centered
          className="weq-phone-backup-export-modal"
          onClose={closeExportDialog}
        >
          <div className="weq-phone-backup-export">
            <p className="weq-phone-backup-export-summary">
              将备份 <strong>{folderShortName(exportRecord.dirName)}</strong> 中的全部{' '}
              <strong>{exportRecord.conversationCount}</strong> 个会话（
              <strong>{exportRecord.totalMessages}</strong>{' '}
              条消息）转换为所选格式；每个会话会创建一个导出任务。
            </p>
            <section className="weq-phone-backup-export-section">
              <h4>导出格式</h4>
              <div className="weq-phone-backup-export-formats" role="group" aria-label="导出格式">
                {FULL_FORMATS.map((format) => {
                  const checked = exportFormats.includes(format.value);
                  return (
                    <button
                      key={format.value}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      className={`weq-phone-backup-export-format${checked ? ' is-on' : ''}`}
                      disabled={exporting}
                      onClick={() => toggleExportFormat(format.value)}
                    >
                      {format.label}
                    </button>
                  );
                })}
              </div>
            </section>
            <section className="weq-phone-backup-export-section">
              <label className="weq-phone-backup-export-media">
                <input
                  type="checkbox"
                  checked={exportMedia}
                  disabled={exporting}
                  onChange={(event) => setExportMedia(event.target.checked)}
                />
                <span>
                  <strong>导出备份内已有的媒体</strong>
                  <small>
                    只搬运备份附件里的图片、语音、视频和文件，不从本机账号缓存或云端补全缺失媒体。
                  </small>
                </span>
              </label>
            </section>
            {exportError ? (
              <p className="weq-phone-backup-export-error" role="alert">
                <AlertTriangle size={14} aria-hidden />
                {exportError}
              </p>
            ) : null}
            <footer className="weq-phone-backup-export-actions">
              <span
                id={exportValidationId}
                className="weq-phone-backup-export-note"
                role={exportDisabledReason ? 'status' : undefined}
              >
                {exportDisabledReason ??
                  `${exportFormats.length} 种格式${exportMedia ? '，含备份内媒体' : ''}`}
              </span>
              <button
                type="button"
                className="weq-set-btn"
                disabled={exporting}
                onClick={closeExportDialog}
              >
                取消
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                disabled={
                  exporting ||
                  exportFormats.length === 0 ||
                  !exportSave.binding ||
                  busy ||
                  exportSave.picking
                }
                title={exportDisabledReason ?? undefined}
                aria-describedby={exportDisabledReason ? exportValidationId : undefined}
                onClick={() => void runExport()}
              >
                {exporting || exportSave.picking ? (
                  <Loader2 size={15} className="is-spinning" aria-hidden />
                ) : (
                  <Download size={15} aria-hidden />
                )}
                {exporting ? '创建任务中…' : '开始导出'}
              </button>
            </footer>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
