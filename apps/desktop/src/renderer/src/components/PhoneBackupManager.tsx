/**
 * 「手机备份」管理页面：自动检查本账号 msgbackup、选择其他 32 位大写 hash 文件夹、
 * 在线 0xcde_2 取密钥解密并保存 WeQ 缓存，以及添加历史管理。
 *
 * 原 QQ 备份目录永远只读；这里的删除只清理 WeQ 自己的解密缓存与记录。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CalendarDays,
  CheckCircle2,
  Database,
  Eye,
  FolderOpen,
  FolderSearch,
  GitMerge,
  HardDrive,
  History,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { client, trpc } from '../trpc/client';
import { accountBinding } from '../lib/clientPreferences';
import { useDialog } from './Dialog.shared';
import { useToast } from './Toast.shared';
import type { PhoneBackupProgress } from '../../../main/phone_backup';
import '../styles/phone-backup.css';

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

export function PhoneBackupManager({
  open,
  onClose,
  onOpenRecord,
}: {
  open: boolean;
  onClose: () => void;
  onOpenRecord: (recordId: string) => void | Promise<void>;
}): ReactElement | null {
  const binding = accountBinding();
  const utils = trpc.useUtils();
  const confirm = useDialog((state) => state.confirm);
  const pushToast = useToast((state) => state.push);
  const overview = trpc.phoneBackup.overview.useQuery(binding ?? undefined, {
    enabled: open,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const data = overview.data;
  const qqOnline = Boolean(data?.account.qqOnline);
  const [picked, setPicked] = useState<PickedInfo | null>(null);
  const [pickBusy, setPickBusy] = useState(false);
  const [pickError, setPickError] = useState('');
  const [addingDirPath, setAddingDirPath] = useState<string | null>(null);
  const [addingLabel, setAddingLabel] = useState('');
  const [progress, setProgress] = useState<PhoneBackupProgress | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const subscriptionRef = useRef<{ unsubscribe(): void } | null>(null);
  const addingRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setPicked(null);
    setPickError('');
    setProgress(null);
    setAddingDirPath(null);
    setAddingLabel('');
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !addingRef.current) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  useEffect(() => {
    return () => {
      subscriptionRef.current?.unsubscribe();
      subscriptionRef.current = null;
      addingRef.current = false;
    };
  }, []);

  const candidates = useMemo<Candidate[]>(() => data?.current.candidates ?? [], [data]);

  const showErrorToast = useCallback(
    (message: string) => {
      pushToast({
        tone: 'error',
        durationKind: 'long',
        title: '添加手机备份失败',
        summary: message,
        detail: message,
      });
    },
    [pushToast],
  );

  const pickDirectory = useCallback(async () => {
    if (pickBusy || addingRef.current) return;
    setPickBusy(true);
    setPickError('');
    try {
      const pickedPath = await client.phoneBackup.pickDirectory.mutate();
      if (!pickedPath) return;
      const info = await client.phoneBackup.inspectDirectory.query({ dirPath: pickedPath });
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
  }, [pickBusy]);

  const addBackup = useCallback(
    async (dirPath: string, label: string) => {
      if (addingRef.current) return;
      if (!qqOnline) {
        showErrorToast(
          data?.account.uin
            ? `需要账号 ${data.account.uin} 的 QQ 在线才能添加手机备份。`
            : '需要当前账号的 QQ 在线才能添加手机备份。',
        );
        return;
      }
      addingRef.current = true;
      setAddingDirPath(dirPath);
      setAddingLabel(label);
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
          title: '手机备份已添加',
          summary: `${record.conversationCount} 个会话 · ${record.totalMessages} 条消息`,
          detail: `备份文件夹：${record.dirPath}（解密缓存仅保存在 WeQ）`,
        });
      } catch (error) {
        showErrorToast(errMessage(error));
      } finally {
        subscriptionRef.current?.unsubscribe();
        subscriptionRef.current = null;
        addingRef.current = false;
        setAddingDirPath(null);
        setAddingLabel('');
      }
    },
    [binding, data?.account.uin, pushToast, qqOnline, showErrorToast, utils.phoneBackup.overview],
  );

  const removeRecord = useCallback(
    async (id: string, dirName: string) => {
      if (removingId) return;
      const confirmed = await confirm(
        '删除手机备份记录？',
        '只会删除 WeQ 里的解密缓存和添加记录，不会删除 QQ 原始备份文件夹。删除后需要重新添加才能查看。',
        { danger: 'outline', okLabel: '删除记录', cancelLabel: '保留' },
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
    [binding, confirm, pushToast, removingId, utils.phoneBackup.overview],
  );

  if (!open) return null;

  const busy = addingDirPath !== null;
  const activeId = data?.activeId ?? null;
  const records = data?.records ?? [];
  const percent = progress
    ? progress.phase === 'done' || progress.phase === 'error'
      ? 100
      : progress.percent
    : 0;

  return (
    <div className="weq-phone-backup-overlay" role="dialog" aria-modal="true" aria-label="手机备份">
      <div className="weq-phone-backup-page">
        <header className="weq-phone-backup-header">
          <button
            type="button"
            className="weq-phone-backup-back"
            aria-label="返回"
            title="返回"
            disabled={busy}
            onClick={onClose}
          >
            <ArrowLeft size={18} aria-hidden />
          </button>
          <div className="weq-phone-backup-title">
            <h2>
              <Smartphone size={20} aria-hidden />
              手机备份
            </h2>
            <p>
              {data?.account.uin
                ? `当前账号 ${data.account.uin} · 解密缓存只保存在 WeQ，不改动 QQ 原始备份`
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
                  <strong>正在添加 {addingLabel}</strong>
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
              <p>逐个数据库通过 0xcde_2 获取密钥并解密；任一数据库失败会整体中止，不保存半成品。</p>
            </section>
          ) : null}

          <section className="weq-phone-backup-section">
            <div className="weq-phone-backup-section-head">
              <div>
                <h3>
                  <Smartphone size={17} aria-hidden />
                  本账号的 msgBackup
                </h3>
                <p>
                  自动检查账号目录下的 <code>nt_data/msgbackup</code>
                  {data?.current.rootPath ? ` · ${data.current.rootPath}` : ' · 未找到账号数据目录'}
                </p>
              </div>
              <span className="weq-phone-backup-count">{candidates.length} 份</span>
            </div>
            {candidates.length > 0 ? (
              <div className="weq-phone-backup-cards">
                {candidates.map((candidate) => (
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
                      title={!qqOnline ? '需要 QQ 在线才能添加手机备份' : '添加这份手机备份'}
                      onClick={() =>
                        void addBackup(candidate.dirPath, folderShortName(candidate.dirName))
                      }
                    >
                      <FolderOpen size={15} aria-hidden />
                      添加
                    </button>
                  </article>
                ))}
              </div>
            ) : (
              <div className="weq-phone-backup-empty-card">
                <span className="weq-phone-backup-empty-icon" aria-hidden>
                  <FolderSearch size={22} />
                </span>
                <div>
                  <strong>当前账号目录下没有找到手机备份</strong>
                  <p>可以在下方选择其他备份文件夹；请选择 32 位大写字母/数字的 hash 文件夹。</p>
                </div>
              </div>
            )}
          </section>

          <section className="weq-phone-backup-section">
            <div className="weq-phone-backup-section-head">
              <div>
                <h3>
                  <FolderOpen size={17} aria-hidden />
                  其他目录
                </h3>
                <p>
                  请选择 <code>32 位大写字母/数字</code> 的备份文件夹（如{' '}
                  <code>DDA34BB01EA7554DA41A8DF5A0EF737B</code>）；不支持 <code>temp</code>{' '}
                  或临时库。
                </p>
              </div>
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
                {pickBusy ? '检查中…' : '选择目录'}
              </button>
            </div>
            {pickError ? (
              <div className="weq-phone-backup-pick-error" role="alert">
                <AlertTriangle size={15} aria-hidden />
                <span>{pickError}</span>
              </div>
            ) : null}
            {picked ? (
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
                  disabled={busy || !qqOnline}
                  title={!qqOnline ? '需要 QQ 在线才能添加手机备份' : '添加选中的手机备份'}
                  onClick={() => void addBackup(picked.dirPath, folderShortName(picked.dirName))}
                >
                  <FolderOpen size={15} aria-hidden />
                  添加
                </button>
              </article>
            ) : (
              <div className="weq-phone-backup-pick-hint">
                <FolderSearch size={18} aria-hidden />
                <span>尚未选择其他目录。选择后会先校验文件夹名与四个正式库包装头。</span>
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
                <p>「打开查看」会在主界面会话列表打开手机备份视图；删除只清理 WeQ 解密缓存。</p>
              </div>
              <span className="weq-phone-backup-count">{records.length} 条</span>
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
                              {record.conversationCount} 个会话 · {record.totalMessages} 条消息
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
                          onClick={() => void onOpenRecord(record.id)}
                        >
                          <Eye size={15} aria-hidden />
                          打开查看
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
                          className="weq-set-btn weq-phone-backup-wip"
                          disabled
                          title="开发中：合并进电脑数据库"
                        >
                          <GitMerge size={15} aria-hidden />
                          合并进电脑数据库
                          <small>开发中</small>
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
      </div>
    </div>
  );
}
