import { useEffect, useRef, useState } from 'react';
import { ListTodo, Loader2 } from 'lucide-react';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import { useTaskPage } from '../../hooks/useTaskPage';
import {
  controlGroupInvitationScan,
  formatGroupInvitationScanStatus,
  hasGroupInvitationScanControl,
  type GroupInvitationScanAction,
  type GroupInvitationScanMeta,
} from '../../lib/groupInvitationScan';
import { trpc } from '../../trpc/client';
import { NumericText } from '../NumericText';

/**
 * 群邀请关系增量扫描状态与控制条（参考 PersonHistoryDialog 范式）：
 * 立即呈现本地缓存与快扫结果，后台分批扫描期间温和展示进度与暂停/继续/后台进行/重新扫描入口。
 */
export function GroupInvitationScanBar({
  binding,
  groupCode,
  groupName,
  scan,
  active = true,
  autoStart = false,
  onRefresh,
  onBackground,
}: {
  binding: QQWriteBinding | null;
  groupCode: string;
  groupName?: string;
  scan?: GroupInvitationScanMeta;
  active?: boolean;
  autoStart?: boolean;
  onRefresh: () => unknown;
  onBackground?: () => void;
}) {
  const utils = trpc.useUtils?.();
  const canControl = Boolean(binding) && hasGroupInvitationScanControl();
  const getPage = useTaskPage(active && Boolean(scan) && canControl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const live = useRef(active);
  const owner = useRef<string | undefined>(undefined);
  const foregroundClose = useRef<(() => void) | undefined>(undefined);
  const autoStarted = useRef(false);

  useEffect(() => {
    live.current = active;
    return () => {
      live.current = false;
      autoStarted.current = false;
      foregroundClose.current?.();
      foregroundClose.current = undefined;
    };
  }, [active]);

  const runControl = async (action: GroupInvitationScanAction) => {
    if (!binding || !canControl) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'start' || action === 'resume' || action === 'restart') {
        owner.current = await getPage();
        if (!live.current) return;
        const capturedBinding = binding;
        const capturedPageId = owner.current;
        foregroundClose.current = () => {
          void controlGroupInvitationScan({
            ...capturedBinding,
            groupCode,
            groupName,
            action: 'close',
            pageId: capturedPageId,
          }).catch(() => {});
        };
      }
      await controlGroupInvitationScan({
        ...binding,
        groupCode,
        groupName,
        action,
        pageId: owner.current,
      });
      if (action === 'pause' || action === 'background') {
        foregroundClose.current = undefined;
      }
      if (action === 'background') {
        void utils?.backgroundTasks?.list?.invalidate?.();
        if (live.current) onBackground?.();
        return;
      }
      await onRefresh();
    } catch (cause) {
      if (live.current) {
        setError(cause instanceof Error ? cause.message : '操作失败');
      }
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const controlRef = useRef(runControl);
  controlRef.current = runControl;

  const taskStatus = scan?.taskStatus;
  const complete = scan?.complete;
  const taskBackground = scan?.background;
  const taskPausedByUser = scan?.pausedByUser;

  useEffect(() => {
    if (!active || !autoStart || !canControl || !scan || autoStarted.current) return;
    if (
      !complete &&
      (taskStatus === 'idle' || (taskStatus === 'paused' && !taskBackground && !taskPausedByUser))
    ) {
      autoStarted.current = true;
      void controlRef.current('start');
    }
  }, [active, autoStart, canControl, scan, complete, taskStatus, taskBackground, taskPausedByUser]);

  if (!scan) return null;

  const running = scan.taskStatus === 'running';
  const paused = scan.taskStatus === 'paused';
  const failed = scan.taskStatus === 'failed';
  const statusText = formatGroupInvitationScanStatus(scan);
  const errorText = error || scan.error || '';

  return (
    <div className="weq-invitations-scan-bar">
      <div className="weq-invitations-scan-row">
        <span className="weq-invitations-scan-status" role="status">
          {running ? <Loader2 size={13} className="weq-spin" aria-hidden /> : null}
          <NumericText>{statusText}</NumericText>
        </span>
        {canControl ? (
          <div className="weq-invitations-scan-actions">
            {running && !scan.background ? (
              <button
                type="button"
                className="weq-set-btn weq-invitations-scan-btn"
                disabled={busy}
                onClick={() => void runControl('background')}
              >
                <ListTodo size={13} aria-hidden />
                后台进行
              </button>
            ) : null}
            {running ? (
              <button
                type="button"
                className="weq-set-btn weq-invitations-scan-btn"
                disabled={busy}
                onClick={() => void runControl('pause')}
              >
                暂停
              </button>
            ) : paused ? (
              <button
                type="button"
                className="weq-set-btn weq-invitations-scan-btn"
                disabled={busy}
                onClick={() => void runControl('resume')}
              >
                继续扫描
              </button>
            ) : failed ? (
              <button
                type="button"
                className="weq-set-btn weq-invitations-scan-btn"
                disabled={busy}
                onClick={() => void runControl('start')}
              >
                重试扫描
              </button>
            ) : !scan.complete ? (
              <button
                type="button"
                className="weq-set-btn weq-invitations-scan-btn"
                disabled={busy}
                onClick={() => void runControl('start')}
              >
                继续扫描
              </button>
            ) : null}
            {!running && (scan.complete || paused || failed) ? (
              <button
                type="button"
                className="weq-set-btn weq-invitations-scan-btn"
                disabled={busy}
                title="清空本群邀请缓存并重新扫描本地历史记录"
                onClick={() => void runControl('restart')}
              >
                重新扫描
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {errorText ? (
        <p className="weq-invitations-scan-error" role="alert">
          {errorText}
        </p>
      ) : null}
    </div>
  );
}
