/**
 * 互动画像 Dialog —— 好感度胶囊点击打开。
 *
 * 内容：好感度数字 + 档位、近期走势条形、MBTI 四维（左极占比条）、互动风格
 * 雷达（纯 SVG，五边形网格 + 数据面 + 标签，动画同 agentlab UsagePanel 的
 * 手法）、常见话题 pills。全部数据来自 intentSense.getProfile（本地统计 +
 * 引擎增强），画像为启发式推断 —— 底部固定一行「仅供娱乐参考」。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import type { IntentProfileProgress, IntentProfileStage } from '@weq/service';
import { client, trpc } from '../../trpc/client';
import { useAutomaticAiRestricted } from '../../lib/dataSaver';
import { userErrorMessage } from '../../lib/formatUserError';
import { OverlayLayer } from '../OverlayLayer';
import { useIntentSenseStatus } from './context.shared';
import { useTabActive } from '../RetainedTabs.shared';
import '../../styles/intent-sense.css';

const MBTI_LABELS: Record<string, [string, string]> = {
  EI: ['外向 E', '内向 I'],
  SN: ['实感 S', '直觉 N'],
  TF: ['思考 T', '情感 F'],
  JP: ['判断 J', '感知 P'],
};

const TIER_LABELS = ['初识', '熟络', '亲近', '挚友', '羁绊'];
const STAGE_LABELS: Record<IntentProfileStage, string> = {
  loading_messages: '读取聊天记录',
  reading_cache: '核对分析缓存',
  analyzing_samples: '补齐消息情绪',
  inferring_profile: '推断互动风格',
  scoring: '汇总画像指标',
  done: '画像已生成',
  empty: '无可分析消息',
  cancelled: '已取消生成',
  failed: '画像生成失败',
};
const ENGINE_LABELS: Record<IntentProfileProgress['engine'], string> = {
  api: 'API',
  local: '本地模型',
  heuristic: '本地统计',
};
const DIAGNOSTIC_ENGINE_LABELS = {
  api: 'API',
  local: '本地模型',
  heuristic: '统计估算',
} as const;

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function ProfileSkeleton() {
  return (
    <div
      className="weq-int-profile weq-int-profile-skeleton"
      role="status"
      aria-live="polite"
      aria-label="正在生成互动画像"
    >
      <span className="sr-only">正在生成互动画像…</span>
      {['affinity', 'mbti', 'radar', 'topics', 'note'].map((section) => (
        <div key={section} className={`weq-int-profile-placeholder is-${section}`} aria-hidden>
          <span />
          <span />
        </div>
      ))}
    </div>
  );
}

function ProfileProgress({
  progress,
  elapsedSeconds,
  cancelling,
  cancelError,
  onCancel,
}: {
  progress: IntentProfileProgress | null;
  elapsedSeconds: number;
  cancelling: boolean;
  cancelError: string;
  onCancel: () => void;
}) {
  const stage = progress?.stage ?? 'loading_messages';
  const engine = progress?.engine ?? 'heuristic';
  const samplesTotal = progress?.samplesTotal;
  const missingSamples = progress?.missingSamples;
  const fillCompleted = progress?.fillCompleted;
  const hasGap =
    typeof missingSamples === 'number' &&
    missingSamples > 0 &&
    typeof samplesTotal === 'number' &&
    samplesTotal > 0;
  const ratio = hasGap ? Math.min(1, Math.max(0, (fillCompleted ?? 0) / missingSamples)) : null;
  return (
    <div
      className="weq-int-profile-progress"
      role="status"
      aria-live="polite"
      aria-label="互动画像进度"
    >
      <div className="weq-int-profile-progress-head">
        <strong>{STAGE_LABELS[stage]}</strong>
        <span>{ENGINE_LABELS[engine]}</span>
        <span className="weq-int-profile-elapsed weq-number weq-number-inherit">
          已等待 {elapsedSeconds}s
        </span>
        <button
          type="button"
          className="weq-set-btn weq-int-profile-cancel"
          disabled={cancelling}
          aria-busy={cancelling}
          onClick={onCancel}
        >
          <X size={12} aria-hidden />
          {cancelling ? '取消中…' : '取消'}
        </button>
      </div>
      <div className="weq-int-profile-progress-detail">
        {typeof progress?.messagesLoaded === 'number' ? (
          <span>读取 {progress.messagesLoaded} 条</span>
        ) : null}
        {typeof samplesTotal === 'number' ? <span>采样 {samplesTotal} 条</span> : null}
        {typeof progress?.reusedSamples === 'number' ? (
          <span>复用 {progress.reusedSamples} 条</span>
        ) : null}
        {typeof missingSamples === 'number' ? <span>待补齐 {missingSamples} 条</span> : null}
        {typeof fillCompleted === 'number' ? (
          <span>
            已处理 {fillCompleted}
            {hasGap ? `/${missingSamples}` : ''}
            {progress?.fillFailed ? `（失败 ${progress.fillFailed}）` : ''}
          </span>
        ) : null}
      </div>
      {ratio !== null ? (
        <div
          className="weq-int-profile-progress-track"
          role="progressbar"
          aria-label="分析补齐进度"
          aria-valuemin={0}
          aria-valuemax={missingSamples}
          aria-valuenow={Math.min(missingSamples!, fillCompleted ?? 0)}
        >
          <span style={{ width: `${Math.round(ratio * 100)}%` }} />
        </div>
      ) : null}
      {progress?.note ? <p className="weq-int-profile-progress-note">{progress.note}</p> : null}
      {cancelError ? (
        <p className="weq-int-profile-progress-note is-error" role="alert">
          取消失败：{userErrorMessage(cancelError)}
        </p>
      ) : null}
    </div>
  );
}

/** 五轴雷达（纯 SVG；中心 0 分、外圈 100 分）。 */
function Radar({ axes }: { axes: Array<{ axis: string; value: number }> }) {
  const width = 340;
  const height = 280;
  const cx = width / 2;
  const cy = height / 2;
  const r = 78;
  const n = Math.max(3, axes.length);
  const point = (i: number, ratio: number): [number, number] => {
    const angle = (Math.PI * 2 * i) / n - Math.PI / 2;
    return [cx + Math.cos(angle) * r * ratio, cy + Math.sin(angle) * r * ratio];
  };
  const ring = (ratio: number): string => axes.map((_, i) => point(i, ratio).join(',')).join(' ');
  const dataPoly = axes.map((a, i) => point(i, Math.max(0.04, a.value / 100)).join(',')).join(' ');
  return (
    <svg
      className="weq-int-radar"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="互动风格雷达"
    >
      {[0.25, 0.5, 0.75, 1].map((ratio) => (
        <polygon
          key={ratio}
          points={ring(ratio)}
          fill="none"
          stroke="var(--weq-border-strong)"
          strokeWidth="1"
        />
      ))}
      {axes.map((a, i) => (
        <line
          key={a.axis}
          x1={cx}
          y1={cy}
          x2={point(i, 1)[0]}
          y2={point(i, 1)[1]}
          stroke="var(--weq-border-strong)"
          strokeWidth="1"
        />
      ))}
      <polygon
        points={dataPoly}
        fill="color-mix(in srgb, var(--weq-accent-effective) 22%, transparent)"
        stroke="var(--weq-accent-effective)"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      {axes.map((a, i) => {
        const [x, y] = point(i, 1.24);
        return (
          <text
            key={a.axis}
            x={x}
            y={y}
            textAnchor={x < cx - 6 ? 'end' : x > cx + 6 ? 'start' : 'middle'}
            dominantBaseline="middle"
            fontSize="11"
            fill="var(--weq-fg-secondary)"
          >
            <tspan x={x}>{a.axis}</tspan>
            <tspan x={x} dy="14">
              {<tspan className="weq-number weq-number-inherit">{Math.round(a.value)}</tspan>}
            </tspan>
          </text>
        );
      })}
    </svg>
  );
}

export function IntentProfileDialog({
  peerUid,
  peerName,
  onClose,
  embedded = false,
}: {
  peerUid: string;
  peerName: string;
  onClose: () => void;
  embedded?: boolean;
}): ReactElement {
  const active = useTabActive();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [cancelledState, setCancelledState] = useState<{
    key: string;
    filledSamples: number;
    dismissed: boolean;
  } | null>(null);
  const [progress, setProgress] = useState<IntentProfileProgress | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const progressRef = useRef<IntentProfileProgress | null>(null);
  progressRef.current = progress;
  const startedAtRef = useRef<number | null>(null);
  const status = useIntentSenseStatus();
  const restricted = useAutomaticAiRestricted();
  const paused = restricted && status.data?.profileEngine === 'api';
  const utils = trpc.useUtils();
  const profileRevision = status.data?.profileRevision;
  const profileTarget = useMemo(
    () => ({ peerUid, revision: profileRevision }),
    [peerUid, profileRevision],
  );
  const targetKey = `${peerUid}:${profileRevision ?? ''}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const cancelledHere = cancelledState?.key === targetKey ? cancelledState : null;
  const manualProfile = status.data?.profileMode === 'manual';
  const activeProfileTarget = useMemo(
    () => (manualProfile ? { ...profileTarget, manual: true } : profileTarget),
    [manualProfile, profileTarget],
  );
  const profile = trpc.account.intentSense.getProfile.useQuery(
    paused ? { ...profileTarget, cachedOnly: true } : activeProfileTarget,
    {
      enabled: active && Boolean(peerUid) && !cancelledHere,
      refetchOnWindowFocus: false,
      staleTime: (status.data?.profileCacheSeconds ?? 60) * 1000,
      retry: false,
    },
  );

  const data = profile.data;
  const busy = profile.isLoading || profile.isFetching || refreshing;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const wasBusyRef = useRef(false);
  const lastProfileRef = useRef<IntentProfileProgress | null>(null);

  const subscriptionInput = useMemo(() => ({ peerUid }), [peerUid]);
  trpc.account.intentSense.onProfileProgress?.useSubscription?.(subscriptionInput, {
    enabled: active && Boolean(peerUid),
    onData: (next) => {
      if (profileRevision !== undefined && next.revision !== profileRevision) return;
      const previous = progressRef.current;
      if (
        previous &&
        previous.peerUid === next.peerUid &&
        previous.revision === next.revision &&
        previous.startedAt > next.startedAt &&
        !busyRef.current
      ) {
        return;
      }
      const last = lastProfileRef.current;
      if (last && next.startedAt < last.startedAt) return;
      lastProfileRef.current = next;
      setProgress(next);
      if (next.stage === 'cancelled') {
        setCancelling(false);
        setCancelError('');
        setRefreshing(false);
        setCancelledState({
          key: targetKeyRef.current,
          filledSamples: Math.max(0, next.filledSamples ?? 0),
          dismissed: false,
        });
      }
    },
  });

  const handleCancel = useCallback(async () => {
    if (cancelling) return;
    setCancelling(true);
    setCancelError('');
    try {
      const cancelled = await client.account.intentSense.cancelProfile.mutate({ peerUid });
      if (!cancelled && !busyRef.current) setCancelling(false);
    } catch (error) {
      setCancelError(error instanceof Error ? error.message : String(error));
      setCancelling(false);
    }
  }, [cancelling, peerUid]);

  const handleClose = useCallback(() => {
    if (!embedded && busyRef.current) {
      void client.account.intentSense.cancelProfile.mutate({ peerUid }).catch(() => undefined);
    }
    onClose();
  }, [embedded, onClose, peerUid]);

  const triggerManualRefresh = useCallback(async () => {
    setCancelledState(null);
    setCancelling(false);
    setCancelError('');
    setProgress(null);
    lastProfileRef.current = null;
    setRefreshing(true);
    setRefreshError('');
    const isCancelledNow = () =>
      (lastProfileRef.current as IntentProfileProgress | null)?.stage === 'cancelled';
    try {
      const result = await client.account.intentSense.getProfile.query({
        ...profileTarget,
        manual: true,
      });
      if (isCancelledNow()) return;
      utils.account.intentSense.getProfile.setData(profileTarget, result);
      if (manualProfile) utils.account.intentSense.getProfile.setData(activeProfileTarget, result);
      utils.account.intentSense.getProfile.setData({ ...profileTarget, cachedOnly: true }, result);
    } catch (error) {
      if (isCancelledNow()) return;
      setRefreshError(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshing(false);
    }
  }, [activeProfileTarget, manualProfile, profileTarget, utils]);

  useEffect(() => {
    if (!busy) {
      wasBusyRef.current = false;
      startedAtRef.current = null;
      setElapsedSeconds(0);
      return;
    }
    if (!wasBusyRef.current || startedAtRef.current === null) {
      startedAtRef.current = Date.now();
    }
    wasBusyRef.current = true;
    const tick = () => {
      if (startedAtRef.current === null) startedAtRef.current = Date.now();
      const startedAt = startedAtRef.current;
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [busy]);

  useEffect(() => {
    setProgress(null);
    lastProfileRef.current = null;
    progressRef.current = null;
    setElapsedSeconds(0);
    startedAtRef.current = null;
    setCancelling(false);
    setCancelError('');
    setCancelledState(null);
  }, [peerUid]);

  useEffect(() => {
    if (data === undefined) return;
    utils.account.intentSense.getProfile.setData(
      { peerUid, revision: status.data?.profileRevision, cachedOnly: true },
      data,
    );
  }, [data, peerUid, status.data?.profileRevision, utils]);
  const mbtiDims = useMemo(
    () =>
      (data?.mbti.dims ?? [])
        .filter((d) => d.key in MBTI_LABELS)
        .sort(
          (a, b) =>
            ['EI', 'SN', 'TF', 'JP'].indexOf(a.key) - ['EI', 'SN', 'TF', 'JP'].indexOf(b.key),
        ),
    [data?.mbti.dims],
  );

  const content = (
    <section
      className={`group-keyword-dialog weq-int-dialog${embedded ? ' weq-contact-portrait' : ''}`}
      role={embedded ? 'region' : 'dialog'}
      aria-modal={embedded ? undefined : 'true'}
      aria-label={`互动画像：${peerName}`}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <header>
        <div className="group-keyword-title">
          <span className="group-keyword-title-icon">
            <FEATURE_ICONS.interactionProfile size={17} />
          </span>
          <div>
            <strong>互动画像</strong>
            <span>{peerName}</span>
          </div>
        </div>
        <span style={{ display: 'inline-flex', gap: 4 }}>
          <button
            type="button"
            className="icon-button"
            title="重新计算"
            aria-label="重新计算"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void triggerManualRefresh()}
          >
            <RefreshCw size={16} className={refreshing ? 'weq-spin' : undefined} />
          </button>
          {!embedded ? (
            <button
              className="icon-button"
              type="button"
              title="关闭"
              aria-label="关闭"
              onClick={handleClose}
            >
              <X size={18} />
            </button>
          ) : null}
        </span>
      </header>
      <div className="group-keyword-body" aria-busy={profile.isFetching || refreshing}>
        {busy && progress?.stage !== 'empty' && progress?.stage !== 'cancelled' ? (
          <ProfileProgress
            progress={progress}
            elapsedSeconds={elapsedSeconds}
            cancelling={cancelling}
            cancelError={cancelError}
            onCancel={() => void handleCancel()}
          />
        ) : null}
        {!busy && cancelledHere && !cancelledHere.dismissed ? (
          <div className="weq-int-profile-progress is-cancelled" role="status" aria-live="polite">
            <div className="weq-int-profile-progress-head">
              <AlertTriangle size={14} className="weq-int-profile-cancelled-icon" aria-hidden />
              <strong>
                {data ? '已取消更新' : '已取消生成'}
                {cancelledHere.filledSamples > 0
                  ? `，已缓存 ${cancelledHere.filledSamples} 条情绪`
                  : ''}
                {data ? '，保留上次结果' : ''}
              </strong>
              <div className="weq-int-profile-cancelled-actions">
                <button
                  type="button"
                  className="weq-set-btn"
                  onClick={() => void triggerManualRefresh()}
                >
                  <RefreshCw size={12} aria-hidden />
                  {data ? '重新计算' : '重新生成'}
                </button>
                {data ? (
                  <button
                    type="button"
                    className="icon-button weq-int-profile-dismiss"
                    title="收起提示"
                    aria-label="收起提示"
                    onClick={() =>
                      setCancelledState((prev) => (prev ? { ...prev, dismissed: true } : prev))
                    }
                  >
                    <X size={14} aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
        {!cancelledHere && (profile.error || refreshError) ? (
          <p className="weq-int-note" role="alert">
            {data ? '画像更新失败，保留上次结果' : '画像读取失败'}：
            {userErrorMessage(refreshError || profile.error)}
            。可重新计算。
          </p>
        ) : null}
        {!data && profile.isLoading && !cancelledHere ? (
          <ProfileSkeleton />
        ) : !data && cancelledHere ? null : !data &&
          (profile.error || refreshError) ? null : !data ? (
          <p className="weq-int-note" role="status">
            {paused
              ? '省流量模式已暂停自动生成，仍可手动计算。'
              : '暂无可分析的对方消息，未生成互动画像。'}
          </p>
        ) : (
          <div className="weq-int-profile">
            <section>
              <h4>
                好感度 <strong className="weq-int-affinity-num">{data.affinity ?? '未分析'}</strong>
                {data.tier !== null ? (
                  <span className="weq-int-topic">{TIER_LABELS[Math.min(4, data.tier)]}</span>
                ) : null}
              </h4>
              {data.trend.length > 1 ? (
                <div
                  className="weq-int-trend"
                  title={data.trend.map((t) => `${t.date}：${t.score}`).join('\n')}
                >
                  {data.trend.map((t) => (
                    <div
                      key={t.date}
                      className="weq-int-trend-bar"
                      style={{ height: `${Math.max(6, t.score)}%` }}
                    />
                  ))}
                </div>
              ) : (
                <p className="weq-int-note">
                  {data.affinity === null
                    ? '暂无情绪分析依据，仅展示互动统计。'
                    : '样本不足，暂无走势。'}
                </p>
              )}
            </section>

            <section>
              <h4>
                MBTI 倾向
                <span className="weq-int-note">
                  {data.mbti.heuristic
                    ? '（启发式估算）'
                    : `（${data.engine === 'local' ? '本地模型' : 'API'} 推断）`}
                </span>
              </h4>
              <div className="weq-int-profile-letters">
                <strong>{data.mbti.letters || '—'}</strong>
              </div>
              <div className="weq-int-mbti-dims">
                {mbtiDims.map((d) => (
                  <div key={d.key} className="weq-int-mbti-dim">
                    <span>{MBTI_LABELS[d.key]?.[0]}</span>
                    <span className="weq-int-mbti-track">
                      <span style={{ width: `${Math.round(d.leftPct)}%` }} />
                    </span>
                    <span style={{ textAlign: 'right' }}>{MBTI_LABELS[d.key]?.[1]}</span>
                  </div>
                ))}
              </div>
            </section>

            <section>
              <h4>互动风格</h4>
              <Radar axes={data.radar} />
            </section>

            <section>
              <h4>常见话题</h4>
              {data.topics.length > 0 ? (
                <div className="weq-int-topics">
                  {data.topics.map((t) => (
                    <span key={t.topic} className="weq-int-topic" title={`${t.count} 次`}>
                      {t.topic}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="weq-int-note">暂无足够文本样本。</p>
              )}
            </section>

            <p className="weq-int-note">
              基于 <span className="weq-number weq-number-inherit">{data.sampled}</span>{' '}
              条消息（引擎分析{' '}
              <span className="weq-number weq-number-inherit">{data.analyzedSamples}</span> 条）
              的启发式推断，仅供娱乐参考。
            </p>
            {data.diagnostics ? (
              <>
                <p className="weq-int-profile-meta">
                  <span>耗时 {formatDuration(data.diagnostics.durationMs)}</span>
                  <span>读取 {data.diagnostics.messagesLoaded} 条</span>
                  <span>采样 {data.diagnostics.samplesTotal} 条</span>
                  <span>复用 {data.diagnostics.reusedSamples} 条</span>
                  <span>补齐 {data.diagnostics.filledSamples} 条</span>
                  {data.diagnostics.fillFailed > 0 ? (
                    <span className="weq-int-profile-fail">
                      失败 {data.diagnostics.fillFailed} 条
                    </span>
                  ) : null}
                  <span>引擎 {DIAGNOSTIC_ENGINE_LABELS[data.diagnostics.effectiveEngine]}</span>
                </p>
                {data.diagnostics.fallbackReason ? (
                  <p className="weq-int-profile-fallback">{data.diagnostics.fallbackReason}</p>
                ) : null}
              </>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
  return embedded ? (
    content
  ) : (
    <OverlayLayer
      presentation="modal"
      className="weq-int-profile-layer"
      onClose={handleClose}
      role="presentation"
    >
      {content}
    </OverlayLayer>
  );
}
