import { useCallback, useEffect, useRef, useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { client } from '../../trpc/client';
import { AuthorizationForm } from '../../components/RestrictedMode';
import { cancelAuthorizationRequest } from '../../components/RestrictedMode.shared';
import { OverlayLayer } from '../../components/OverlayLayer';
import { useRestrictedMode } from '../../state/restrictedMode';
import { IS_WEB } from '../../lib/target.shared';
import type { OnlineAccess } from '../../lib/restrictedMode';
import type { ExportOptions } from './types';
import { useToastApi } from '../../components/Toast.shared';
import { LongTermAuthorizationLink } from '../../components/LongTermAuthorizationLink';

export interface ExportAuthorizationState {
  access: OnlineAccess & { needsMemoryRead?: boolean };
  capture: {
    available: boolean;
    elevated: boolean;
    hint?: string;
    longTermAuthorized?: boolean;
    platform?: string;
  };
  armed: boolean;
  syncAvailable?: boolean;
  sipEnabled?: boolean | null;
  isWeb?: boolean;
}
export type ExportAuthorizationIndicatorState = { needed: boolean; request: () => void };

function applyRecognitionAvailability(
  options: ExportOptions,
  state: ExportAuthorizationState,
): ExportOptions {
  const online = !state.access.safeMode && state.access.qqOnline && state.access.attachEnabled;
  return {
    ...options,
    ...(options.voicePriority
      ? {
          onlineTranscribe:
            options.transcribeVoice &&
            online &&
            (state.armed || Boolean(state.syncAvailable) || state.capture.available),
        }
      : {}),
    ...(options.ocrPriority ? { onlineOcr: options.ocrImages && online } : {}),
  };
}

export function exportAuthorizationPlan(options: ExportOptions, state: ExportAuthorizationState) {
  const safeMode = state.access.safeMode === true;
  const issue = state.access.credentialsIssue ?? null;
  const issueKind = issue ? (issue.kind ?? 'authorization-repair') : null;
  const voice = options.transcribeVoice && options.onlineTranscribe && !state.armed;
  const capture = voice && !state.syncAvailable;
  const online = !safeMode && state.access.qqOnline && state.access.attachEnabled;
  const credentials = state.access.hasA2 && state.access.hasD2 && state.access.hasD2Key;
  const memory = online && (state.access.needsMemoryRead ?? !credentials);
  const unready = memory || (online && (!state.access.hasGuid || Boolean(issue))) || safeMode;
  const roaming = unready && options.completeMessages;
  const ocr = unready && options.ocrImages && options.onlineOcr;
  const media =
    unready &&
    options.exportMedia &&
    (options.completeMedia || options.downloadVideo || options.downloadFile || options.downloadPtt);
  const needed = voice || roaming || ocr || media;
  const isWeb = state.isWeb ?? IS_WEB;
  const platform = state.capture.platform;
  // Windows 普通模式、macOS 开启 SIP 或 Web 端无法/无需通过本机提权解决 QQ 内存读取。
  const memoryElevationApplicable =
    !isWeb && platform !== 'win32' && !(platform === 'darwin' && state.sipEnabled === true);
  const captureElevationApplicable = !isWeb;
  const blockedByIssue = safeMode || issueKind !== null;
  const elevate =
    !blockedByIssue &&
    ((capture && captureElevationApplicable) || (memory && memoryElevationApplicable && needed)) &&
    !state.capture.elevated &&
    !state.capture.longTermAuthorized;
  return {
    voice,
    capture,
    roaming,
    ocr,
    media,
    elevate,
    safeMode,
    issue,
    issueKind,
    needed,
  };
}

export function skipExportAuthorization(
  options: ExportOptions,
  plan: ReturnType<typeof exportAuthorizationPlan>,
  local = { voice: true, ocr: false },
): ExportOptions {
  return {
    ...structuredClone(options),
    ...(plan.voice ? { onlineTranscribe: false, transcribeVoice: local.voice } : {}),
    ...(plan.roaming ? { completeMessages: false } : {}),
    ...(plan.ocr ? { onlineOcr: false, ocrImages: local.ocr } : {}),
    ...(plan.media
      ? { completeMedia: false, downloadVideo: false, downloadFile: false, downloadPtt: false }
      : {}),
  };
}

async function readReadiness(captureNeeded = false): Promise<ExportAuthorizationState> {
  const [access, capture, status] = await Promise.all([
    client.account.getGroupAlbumAccessState.query(),
    client.wonderfulTools.captureSupport.query(),
    captureNeeded
      ? client.account.onlineTranscribeStatus.query()
      : { armed: false, syncAvailable: false },
  ]);
  const sipQuery = (
    client.bootstrap as { sipEnabled?: { query?: () => Promise<boolean | null> } } | undefined
  )?.sipEnabled?.query;
  const sipEnabled =
    capture.platform === 'darwin' && typeof sipQuery === 'function'
      ? await sipQuery().catch(() => null)
      : undefined;
  return {
    access,
    capture,
    armed: status.armed,
    syncAvailable: status.syncAvailable,
    sipEnabled,
    isWeb: IS_WEB,
  };
}

export function useExportAuthorization(
  options: ExportOptions,
  enabled: boolean,
  local?: { voice: boolean; ocr: boolean },
) {
  const notificationToast = useToastApi();
  const [state, setState] = useState<ExportAuthorizationState>();
  const [pending, setPending] = useState<{
    options: ExportOptions;
    state: ExportAuthorizationState;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const resolve = useRef<((options: ExportOptions | null) => void) | undefined>(undefined);
  const known = useRef(new Set<string>());
  const cancelled = useRef(false);
  const alive = useRef(true);
  const operationActive = useRef(false);
  const ownsCapture = useRef(false);
  const releaseCapture = useCallback(async () => {
    if (!ownsCapture.current) return;
    ownsCapture.current = false;
    await client.account.onlineTranscribeDisarm.mutate();
  }, []);
  const preparing = useRef(false);
  const captureNeeded =
    options.transcribeVoice && (options.onlineTranscribe || options.voicePriority);
  const requests = useRestrictedMode((s) => s.requests);
  useEffect(() => {
    if (!captureNeeded) void releaseCapture().catch(() => {});
  }, [captureNeeded, releaseCapture]);
  const owned = useCallback(
    () =>
      useRestrictedMode
        .getState()
        .requests.filter((r) => !known.current.has(`${r.kind}:${r.token}`)),
    [],
  );
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const refresh = () => {
      void readReadiness(Boolean(captureNeeded))
        .then((value) => {
          if (!disposed) setState(value);
        })
        .catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [enabled, captureNeeded]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      cancelled.current = true;
      void releaseCapture().catch(() => {});
      if (operationActive.current)
        for (const request of owned()) cancelAuthorizationRequest(request);
      if (resolve.current) {
        resolve.current(null);
        resolve.current = undefined;
      }
    };
  }, [owned, releaseCapture]);
  function settle(value: ExportOptions | null) {
    cancelled.current = true;
    if (!value?.onlineTranscribe) void releaseCapture().catch(() => {});
    if (busy) for (const request of owned()) cancelAuthorizationRequest(request);
    const done = resolve.current;
    resolve.current = undefined;
    setPending(undefined);
    done?.(value);
  }
  async function prepare(value: ExportOptions): Promise<ExportOptions | null> {
    if (!enabled) return value;
    if (
      !value.completeMessages &&
      !(value.transcribeVoice && (value.onlineTranscribe || value.voicePriority)) &&
      !(value.ocrImages && (value.onlineOcr || value.ocrPriority)) &&
      !(
        value.exportMedia &&
        (value.completeMedia || value.downloadVideo || value.downloadFile || value.downloadPtt)
      )
    )
      return value;
    if (resolve.current || busy || preparing.current) return null;
    preparing.current = true;
    try {
      const current = await readReadiness(
        value.transcribeVoice && Boolean(value.onlineTranscribe || value.voicePriority),
      );
      if (!alive.current) return null;
      setState(current);
      value = applyRecognitionAvailability(value, current);
      const plan = exportAuthorizationPlan(value, current);
      if (!plan.needed) return value;
      known.current = new Set(
        useRestrictedMode.getState().requests.map((r) => `${r.kind}:${r.token}`),
      );
      setError('');
      const snapshot = { options: structuredClone(value), state: current };
      return await new Promise<ExportOptions | null>((done) => {
        resolve.current = done;
        if (plan.elevate || plan.safeMode || plan.issueKind !== null) setPending(snapshot);
        else void authorize(snapshot);
      });
    } catch (e) {
      notificationToast.push({ tone: 'error', title: '检查导出授权失败', detail: String(e) });
      return null;
    } finally {
      preparing.current = false;
    }
  }
  async function authorize(snapshot = pending) {
    if (!snapshot || busy) return;
    let currentSnapshot = snapshot;
    let plan = exportAuthorizationPlan(currentSnapshot.options, currentSnapshot.state);
    cancelled.current = false;
    operationActive.current = true;
    setBusy(true);
    setError('');
    const unsubscribe = useRestrictedMode.subscribe(() => {
      if (cancelled.current || !alive.current)
        for (const request of owned()) cancelAuthorizationRequest(request);
      else if (owned().length) setPending(currentSnapshot);
    });
    try {
      if (plan.safeMode) {
        throw new Error(
          '当前以安全模式启动，已暂停 QQ 在线能力。请正常重启 WeQ 后再使用在线导出项，或跳过需在线读取项目。',
        );
      }
      if (plan.issueKind !== null) {
        const latest = await readReadiness(plan.voice);
        if (cancelled.current || !alive.current) return;
        setState(latest);
        currentSnapshot = { ...currentSnapshot, state: latest };
        plan = exportAuthorizationPlan(currentSnapshot.options, latest);
        if (plan.safeMode) {
          setPending(currentSnapshot);
          throw new Error(
            '当前以安全模式启动，已暂停 QQ 在线能力。请正常重启 WeQ 后再使用在线导出项，或跳过需在线读取项目。',
          );
        }
        if (plan.issueKind !== null) {
          setPending(currentSnapshot);
          throw new Error(
            plan.issue?.message || 'QQ 在线凭据当前存在待处理问题，请按上方提示处理后重试。',
          );
        }
        if (!plan.needed) {
          settle(currentSnapshot.options);
          return;
        }
        if (plan.elevate) {
          setPending(currentSnapshot);
          return;
        }
      }
      if (plan.roaming || plan.ocr || plan.media) {
        await client.account.refreshRkeys.mutate();
        if (cancelled.current || !alive.current) return;
        const refreshed = await readReadiness(plan.voice);
        currentSnapshot = { ...currentSnapshot, state: refreshed };
        setState(refreshed);
        const next = exportAuthorizationPlan(currentSnapshot.options, refreshed);
        if (next.roaming || next.ocr || next.media) {
          setPending(currentSnapshot);
          throw new Error(
            next.issue?.message ||
              (next.elevate
                ? '在线凭据仍未就绪，请检查授权与 QQ 登录状态，或跳过需提权项目。'
                : '在线凭据仍未就绪，请检查 QQ 登录状态，或跳过需在线读取项目。'),
          );
        }
      }
      if (plan.voice) {
        const current = await readReadiness(true);
        if (cancelled.current || !alive.current) return;
        if (!current.armed) {
          if (!current.syncAvailable && !current.capture.available)
            throw new Error(current.capture.hint || '在线转写不可用。');
          if (!plan.elevate && exportAuthorizationPlan(currentSnapshot.options, current).elevate) {
            setPending({ ...currentSnapshot, state: current });
            return;
          }
          await client.account.onlineTranscribeArm.mutate({});
          ownsCapture.current = true;
        }
        if (cancelled.current || !alive.current) {
          await releaseCapture();
          return;
        }
      }
      const refreshed = await readReadiness(plan.voice);
      if (cancelled.current || !alive.current) return;
      setState(refreshed);
      settle(currentSnapshot.options);
    } catch (e) {
      if (!cancelled.current && alive.current) {
        setPending(currentSnapshot);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      operationActive.current = false;
      unsubscribe();
      if (alive.current) setBusy(false);
    }
  }
  const plan = state
    ? exportAuthorizationPlan(applyRecognitionAvailability(options, state), state)
    : undefined;
  const pendingPlan = pending ? exportAuthorizationPlan(pending.options, pending.state) : undefined;
  const dialogTitle = pendingPlan?.safeMode
    ? '安全模式已暂停在线能力'
    : pendingPlan?.issueKind !== null && pendingPlan?.issue?.title
      ? pendingPlan.issue.title
      : pendingPlan?.elevate
        ? '需要提权'
        : '准备在线功能';
  const issueGuidance = pendingPlan?.safeMode
    ? '当前以安全模式启动，已暂停 QQ 在线能力。请正常重启 WeQ 后再使用在线导出项，或跳过这些项目继续导出。'
    : pendingPlan?.issue?.message || null;
  const showLongTermLink =
    Boolean(pendingPlan) &&
    !busy &&
    (pendingPlan!.elevate || pendingPlan!.issueKind === 'authorization-repair');
  const skipLabel = pendingPlan?.elevate ? '跳过需提权项目' : '跳过需在线读取项目';
  const primaryLabel = busy
    ? pendingPlan?.elevate
      ? '等待授权'
      : '正在检查'
    : pendingPlan?.issueKind !== null
      ? '重新检查并继续'
      : pendingPlan?.elevate
        ? '提权并继续'
        : '启用并继续';
  return {
    needsElevation: Boolean(plan?.elevate),
    state,
    busy,
    prepare,
    releaseCapture,
    commit: (value: ExportOptions) => {
      if (value.transcribeVoice && value.onlineTranscribe) ownsCapture.current = false;
      else void releaseCapture().catch(() => {});
    },
    dialog:
      pending && pendingPlan ? (
        <OverlayLayer className="modal-scrim weq-export-auth-scrim" onClose={() => settle(null)}>
          <section
            role="dialog"
            aria-modal="true"
            aria-label={dialogTitle}
            className="weq-export-authorization"
          >
            <header>
              <strong>
                <ShieldAlert size={17} />
                {dialogTitle}
              </strong>
              <button
                type="button"
                className="weq-exp-tool"
                title="返回导出配置"
                aria-label="返回导出配置"
                onClick={() => settle(null)}
              >
                <X size={16} />
              </button>
            </header>
            <ul>
              {pendingPlan.voice ? (
                <li>{pendingPlan.capture ? '官方语音转写抓包' : '官方语音转写'}</li>
              ) : null}
              {pendingPlan.roaming ? <li>拉取漫游消息</li> : null}
              {pendingPlan.ocr ? <li>官方图片识别</li> : null}
              {pendingPlan.media ? <li>在线媒体补全</li> : null}
            </ul>
            {issueGuidance && !error ? <p role="status">{issueGuidance}</p> : null}
            {requests
              .filter(() => busy)
              .map((request, index) => (
                <AuthorizationForm
                  key={`${request.kind}:${request.token}`}
                  request={request}
                  showLongTermAuthorization={
                    index === requests.findLastIndex((item) => !item.title.includes('长期授权'))
                  }
                  onOpenLongTermAuthorization={() => settle(null)}
                />
              ))}
            {error ? <p role="alert">{error}</p> : null}
            <footer>
              {showLongTermLink && (
                <LongTermAuthorizationLink
                  className="weq-exp-btn"
                  beforeNavigate={() => settle(null)}
                />
              )}
              <button
                type="button"
                className="weq-exp-btn"
                onClick={() => settle(skipExportAuthorization(pending.options, pendingPlan, local))}
              >
                {skipLabel}
              </button>
              {!pendingPlan.safeMode && (
                <button
                  type="button"
                  className="weq-exp-btn is-primary"
                  disabled={busy}
                  onClick={() => void authorize()}
                >
                  {primaryLabel}
                </button>
              )}
            </footer>
          </section>
        </OverlayLayer>
      ) : null,
  };
}
