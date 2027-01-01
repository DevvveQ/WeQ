import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { formatDate, formatRelativeTime } from '@weq/time';
import {
  QQ_CAPABILITY_MODES,
  QQ_CAPABILITY_MODE_LABELS,
  type QqCapabilityMode,
} from '@weq/service/qq-capability-mode';
import { ArrowDownLeft, ArrowUpRight, Check, ChevronRight, Clock3 } from 'lucide-react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../../shared/router';
import { trpc } from '../../trpc/client';
import { clientSurface } from '../../lib/clientSurface';
import { useTabActive } from '../RetainedTabs.shared';
import { NumericText } from '../NumericText';
import { QueryError, SectionHeader } from './controls';
import { SettingsNavigateContext } from './controls.shared';
import { SettingsResetContext } from './resetContext';
import { SETTINGS_PRESETS, type SettingsPresetId } from '../../../../shared/settings_presets';
import { SettingsPageIcon } from './pageIcons';
import { SETTINGS_PRESET_ICONS } from './presetIcons';
import { preloadSettingsPage } from './lazyPages';
import { SETTINGS_PAGE_LABELS, type SettingsPageId } from './navigation';
import {
  antiRecallRuntimeState,
  antiRecallStateLabels,
  antiRecallRestartLabel,
} from '../../../../shared/anti_recall_status';
import '../../styles/settings-overview.css';

type Bootstrap = inferRouterOutputs<AppRouter>['bootstrap'];
type Status = Bootstrap['getOverviewStatus'];
type Runtime = Bootstrap['getOverviewStatistics']['runtime'];
type Tone = 'attention' | 'error';
type CardState = 'active' | 'idle';
type DotsKind = 'step' | 'toggle';
type StatusDot = { label: string; filled: boolean };
type CardStatus = {
  page: SettingsPageId;
  label: string;
  value: string | ReactElement;
  detail?: string | ReactElement;
  dots?: StatusDot[];
  dotsKind?: DotsKind;
  dotsLabel?: string;
  state?: CardState;
  tone?: Tone;
  target?: SettingsPageId;
  settingId?: string;
};

const number = new Intl.NumberFormat('zh-CN');
const statusPolling = {
  staleTime: 5_000,
  refetchInterval: 30_000,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
} as const;
const statsPolling = {
  staleTime: 30_000,
  refetchInterval: 60_000,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
} as const;
const MESSAGE_INVALIDATE_DEBOUNCE_MS = 400;
const recallLabels = {
  off: '已关闭',
  weq: '仅在 WeQ 中保留',
  proxy: 'QQ 代理拦截',
  database: '数据库拦截',
};
const presets = Object.keys(SETTINGS_PRESETS) as SettingsPresetId[];

function SettingsPresetCard({ active }: { active: boolean }) {
  const confirmation = useContext(SettingsResetContext);
  const match = trpc.settingsReset.presetMatch.useQuery(undefined, {
    enabled: active,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
  return (
    <section
      className="weq-overview-presets"
      aria-label="设置预设"
      aria-busy={match.isLoading}
      data-setting-id="overview-presets"
    >
      <h3>设置预设</h3>
      <div className="weq-overview-preset-options">
        {presets.map((id) => {
          const { label, description, accent } = SETTINGS_PRESETS[id];
          const selected = id === match.data;
          const PresetIcon = SETTINGS_PRESET_ICONS[id];
          return (
            <button
              key={id}
              type="button"
              className="weq-overview-tile weq-overview-preset"
              aria-pressed={selected}
              aria-disabled={match.isLoading || !confirmation}
              onClick={() => {
                if (!match.isLoading) confirmation?.open({ preset: id });
              }}
            >
              <span className="weq-overview-preset-name">
                <span className="weq-overview-preset-title">
                  <PresetIcon size={15} strokeWidth={1.8} aria-hidden />
                  <span>{label}</span>
                  <span
                    className="weq-overview-preset-swatch"
                    style={{ backgroundColor: accent }}
                    aria-hidden
                  />
                </span>
                {selected ? (
                  <span className="weq-overview-preset-check" aria-hidden>
                    <Check size={12} strokeWidth={2.6} />
                  </span>
                ) : null}
              </span>
              <span className="weq-overview-detail">{description}</span>
            </button>
          );
        })}
      </div>
      {match.isError ? (
        <QueryError
          message="暂时无法确认当前预设"
          retryLabel="重新读取预设"
          retrying={match.isFetching}
          onRetry={() => void match.refetch()}
        />
      ) : null}
    </section>
  );
}

function durationParts(total: number) {
  const days = Math.floor(total / 86400);
  const time = [Math.floor(total / 3600) % 24, Math.floor(total / 60) % 60, total % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
  return { days, time };
}

function Metric({
  icon,
  label,
  value,
  unit,
  detail,
  deltaLabel,
  delta,
  deltaPositive,
  live,
  description,
  onClick,
  onPreload,
}: {
  icon: ReactNode;
  label: string;
  value: string | ReactElement;
  unit?: string;
  detail?: string;
  deltaLabel?: string;
  delta?: string;
  deltaPositive?: boolean;
  live?: boolean;
  description?: string;
  onClick?: () => void;
  onPreload?: () => void;
}) {
  const contents = (
    <>
      <span className="weq-overview-label">
        <span className="weq-overview-metric-icon" aria-hidden>
          {icon}
        </span>
        <span className="weq-overview-label-text">{label}</span>
        {live ? <span className="weq-overview-live-dot" aria-hidden /> : null}
        {onClick ? <ChevronRight className="weq-overview-chevron" size={15} aria-hidden /> : null}
      </span>
      <strong className="weq-overview-metric-value">
        <span className="weq-overview-metric-number">
          {typeof value === 'string' ? <NumericText>{value}</NumericText> : value}
        </span>
        {unit ? (
          <>
            {' '}
            <span className="weq-overview-metric-unit">{unit}</span>
          </>
        ) : null}
      </strong>
      {delta ? (
        <span className="weq-overview-detail weq-overview-delta">
          <span className="weq-overview-delta-label">{deltaLabel}</span>{' '}
          <span className="weq-overview-delta-value" data-positive={deltaPositive || undefined}>
            <NumericText>{delta}</NumericText>
          </span>
        </span>
      ) : (
        <span className="weq-overview-detail">
          <NumericText>{detail}</NumericText>
        </span>
      )}
    </>
  );
  return onClick ? (
    <button
      className="weq-overview-tile weq-overview-metric"
      type="button"
      title={description}
      onPointerEnter={onPreload}
      onFocus={onPreload}
      onClick={onClick}
    >
      {contents}
    </button>
  ) : (
    <div className="weq-overview-tile weq-overview-metric" title={description}>
      {contents}
    </div>
  );
}

function RuntimeMetric({ runtime, sampledAt }: { runtime?: Runtime; sampledAt: number }) {
  const [elapsed, setElapsed] = useState({ sampledAt, seconds: 0 });
  useEffect(() => {
    if (!runtime?.counting) return;
    const start = performance.now();
    const timer = window.setInterval(() => {
      setElapsed({ sampledAt, seconds: Math.floor((performance.now() - start) / 1000) });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [runtime?.counting, sampledAt]);
  const seconds = runtime?.counting && elapsed.sampledAt === sampledAt ? elapsed.seconds : 0;
  const parts = runtime ? durationParts(runtime.totalSeconds + seconds) : null;
  const value = !parts ? (
    '—'
  ) : parts.days ? (
    <>
      <NumericText>{String(parts.days)}</NumericText>{' '}
      <span className="weq-overview-metric-unit">天</span> <NumericText>{parts.time}</NumericText>
    </>
  ) : (
    parts.time
  );
  return (
    <Metric
      icon={<Clock3 size={15} aria-hidden />}
      label="累计运行"
      live={runtime?.counting}
      value={value}
      detail={runtime?.startedAt ? `自 ${formatDate(runtime.startedAt)} 开始统计` : '本机 WeQ'}
    />
  );
}

function emptyCard(page: SettingsPageId, label: string): CardStatus {
  return { page, label, value: '—' };
}

function cardStatuses(
  data: Status | undefined,
  mode: QqCapabilityMode | undefined,
  hasFeedbackDraft: boolean,
): CardStatus[] {
  const capability = emptyCard('account', '能力档位');
  const recall = emptyCard('anti-recall', '防撤回');
  const ai = emptyCard('reply-suggestions', 'AI 功能');
  const remote = emptyCard('remote', SETTINGS_PAGE_LABELS.remote);
  const mcp = emptyCard('mcp', 'MCP');
  const oneBot = emptyCard('onebot', 'OneBot');
  const packs = emptyCard('enhancement-packs', '增强包');
  const version = emptyCard('version', '版本与更新');
  const feedback: CardStatus = {
    page: 'feedback',
    label: '反馈',
    value: hasFeedbackDraft ? '继续编辑草稿' : '提交问题或建议',
    detail: '可附运行环境与日志',
    state: hasFeedbackDraft ? 'active' : undefined,
  };
  const cards = [capability, recall, ai, remote, mcp, oneBot, packs, version, feedback];
  if (mode) {
    capability.value = QQ_CAPABILITY_MODE_LABELS[mode];
    capability.dotsKind = 'step';
    capability.dots = QQ_CAPABILITY_MODES.map((option) => ({
      label: QQ_CAPABILITY_MODE_LABELS[option],
      filled: mode === option,
    }));
    const current = data?.capability;
    if (current?.mode !== mode) {
      capability.detail = '正在确认模式是否生效…';
      capability.tone = 'attention';
    } else if (current.safeMode) {
      capability.detail = '安全模式已暂停在线能力';
      capability.tone = 'attention';
    } else if (current.source === 'none') {
      capability.detail = '尚未打开 QQ 账号';
      capability.state = 'idle';
    } else if (current.source === 'static') {
      capability.detail = '当前数据源为离线快照';
      capability.state = 'idle';
    } else if (current.pending) {
      capability.detail = {
        login: '等待登录 QQ',
        credentials: '在线凭据未就绪',
        authorization: '等待 QQ 读取授权',
        'qq-restart': '需要重启 QQ',
        'multi-instance': '检测到 QQ 多开冲突',
        proxy: '等待 QQ 连接代理',
      }[current.pending];
      capability.tone = 'attention';
    } else if (mode === 'complete' && current.proxyConnected) {
      capability.detail = 'QQ 代理已连接';
      capability.state = 'active';
    } else if (current.onlineReady) {
      capability.detail = '在线能力就绪';
      capability.state = 'active';
    } else {
      capability.detail = mode === 'read-only' ? '浏览、搜索与导出' : '读取本机 QQ 的更新';
    }
  }
  if (!data) return cards;

  const protection = data.antiRecall;
  recall.value = recallLabels[protection.method];
  recall.dotsKind = 'step';
  recall.dots = Object.entries(recallLabels).map(([method, label]) => ({
    label,
    filled: method === protection.method,
  }));
  const scope = protection.scope === 'all' ? '全部会话' : `指定 ${protection.selectedCount} 个会话`;
  const recallDetail =
    protection.state === 'account-required'
      ? '打开 QQ 账号后生效'
      : protection.state === 'installed' || protection.state === 'weq'
        ? scope
        : antiRecallStateLabels[protection.state];
  recall.detail = [
    recallDetail,
    protection.residual && protection.state !== 'residual' && antiRecallStateLabels.residual,
    protection.restartSuggested && antiRecallRestartLabel,
  ]
    .filter(Boolean)
    .join('，');
  if (protection.method === 'off') recall.state = 'idle';
  else if (protection.state === 'installed' || protection.state === 'weq') recall.state = 'active';
  if (protection.state === 'error') recall.tone = 'error';
  else if (
    protection.restartSuggested ||
    protection.residual ||
    ['waiting-proxy', 'no-conversations', 'missing', 'partial', 'mismatch'].includes(
      protection.state,
    )
  )
    recall.tone = 'attention';

  ai.dotsKind = 'toggle';
  ai.dots = [
    { label: '推荐回复', filled: data.ai.enabled.replySuggestions },
    { label: '意图感知', filled: data.ai.enabled.intentSense },
    { label: '群聊事件', filled: data.ai.enabled.groupEvents },
    { label: '互动画像', filled: data.ai.enabled.interactionProfile },
  ];
  const enabled = ai.dots.filter((dot) => dot.filled).map((dot) => dot.label);
  ai.value = `已开启 ${enabled.length} / ${ai.dots.length} 项`;
  ai.detail = enabled.join('、') || ai.dots.map((dot) => dot.label).join('、');
  ai.state = enabled.length > 0 ? 'active' : 'idle';
  if (data.ai.missing) {
    ai.target = data.ai.missing;
    ai.settingId = data.ai.missingSettingId ?? undefined;
    ai.detail = {
      'reply-suggestions': '推荐回复待选模型',
      'intent-sense': '意图感知待选模型',
      'group-events': '群聊事件待选文本模型',
      'interaction-profile': '互动画像待选模型',
    }[ai.target];
    ai.tone = 'attention';
    ai.dotsLabel = `已开启 ${enabled.join('、')}`;
  }

  const phone = data.remote;
  remote.value = {
    unavailable: '当前宿主不可用',
    off: '连接已关闭',
    ready: phone.pairedCount ? `已配对 ${phone.pairedCount} 台` : '等待配对',
    starting: '正在启动',
    error: '连接失败',
  }[phone.state];
  if (phone.state === 'ready' && phone.pairedCount > 0) remote.state = 'active';
  else if (phone.state === 'off' || phone.state === 'unavailable') remote.state = 'idle';
  if (phone.pendingCount) {
    remote.detail = `${phone.pendingCount} 台设备待确认`;
    remote.tone = 'attention';
  } else if (phone.lastSeenAt) remote.detail = `最近访问 ${formatRelativeTime(phone.lastSeenAt)}`;
  if (phone.state === 'error') remote.tone = 'error';

  mcp.value = {
    off: '已关闭',
    listening: '监听中',
    'account-required': '等待打开 QQ 账号',
    error: '未能启动',
    unavailable: '当前宿主不可用',
  }[data.mcp.state];
  if (data.mcp.state === 'listening') mcp.state = 'active';
  else if (data.mcp.state === 'off' || data.mcp.state === 'unavailable') mcp.state = 'idle';
  if (data.mcp.state === 'listening' && data.mcp.port) mcp.detail = `端口 ${data.mcp.port}`;
  if (data.mcp.state === 'error') mcp.tone = 'error';

  const bot = data.onebot;
  oneBot.value = {
    'account-required': '等待打开 QQ 账号',
    unconfigured: '未配置',
    ready: `${bot.runningCount} 个端点运行中`,
    starting: '正在启动',
    stopped: '未运行',
    error: '服务未就绪',
  }[bot.state];
  if (bot.state === 'ready') oneBot.state = 'active';
  else if (bot.state === 'unconfigured' || bot.state === 'stopped') oneBot.state = 'idle';
  if (bot.failedCount) {
    oneBot.detail = `${bot.failedCount} 个端点连接异常`;
    oneBot.tone = 'attention';
  } else if (bot.state === 'ready') oneBot.detail = `${bot.connectionCount} 个客户端连接`;
  if (bot.state === 'error') oneBot.tone = 'error';

  const enhancement = data.enhancements;
  packs.value = '状态暂不可用';
  if (enhancement.known) {
    packs.value = `已安装 ${enhancement.installedCount} / ${enhancement.packs.length} 个`;
    packs.dotsKind = 'toggle';
    packs.dots = enhancement.packs.map(({ name, installed }) => ({
      label: name,
      filled: installed,
    }));
    const installed = packs.dots.filter((dot) => dot.filled).map((dot) => dot.label);
    if (installed.length) packs.dotsLabel = `已安装 ${installed.join('、')}`;
    packs.state = enhancement.installedCount > 0 ? 'active' : 'idle';
  }
  if (enhancement.activeCount) packs.detail = `${enhancement.activeCount} 个正在处理`;
  else if (enhancement.pausedCount) packs.detail = `${enhancement.pausedCount} 个等待继续`;
  else if (enhancement.updateCount) packs.detail = `${enhancement.updateCount} 个可更新`;
  if (enhancement.pausedCount || enhancement.updateCount) packs.tone = 'attention';

  const app = data.version;
  if (app.version) {
    version.value = (
      <span className="weq-number weq-number-inherit">v{app.version.replace(/^v/, '')}</span>
    );
  }
  if (app.state === 'uptodate') version.state = 'active';
  const update = {
    unchecked: '',
    unavailable: '',
    uptodate: '已是最新',
    available: '发现新版本',
    downloading: app.progress === null ? '下载中' : `下载中 ${Math.round(app.progress)}%`,
    paused: '下载已暂停',
    downloaded: '待重启安装',
    error: '更新失败',
  }[app.state];
  const channel = app.prerelease ? '测试版通道' : '正式版通道';
  version.detail =
    app.state === 'available' && app.latest ? (
      <>
        {channel}，发现{' '}
        <span className="weq-number weq-number-inherit">v{app.latest.replace(/^v/, '')}</span>
      </>
    ) : (
      [channel, update].filter(Boolean).join('，')
    );
  if (app.state === 'error') version.tone = 'error';
  if (['available', 'paused', 'downloaded'].includes(app.state)) version.tone = 'attention';
  return cards;
}

export function OverviewSettingsSection({
  hasFeedbackDraft = false,
}: {
  hasFeedbackDraft?: boolean;
}) {
  const active = useTabActive();
  const navigate = useContext(SettingsNavigateContext);
  const utils = trpc.useUtils();
  const statistics = trpc.bootstrap.getOverviewStatistics.useQuery(undefined, {
    ...statsPolling,
    enabled: active,
  });
  const usage = trpc.bootstrap.getApiUsageSummary.useQuery(undefined, {
    ...statsPolling,
    enabled: active,
  });
  const status = trpc.bootstrap.getOverviewStatus.useQuery(undefined, {
    ...statusPolling,
    enabled: active,
  });
  // `getOverviewStatus` 仅读取防撤回快速快照；这里异步核对实际数据库触发器并局部合入，
  // 避免二次全量重跑 `getOverviewStatus` 的所有子服务探活。
  const antiRecall = trpc.settings.antiRecall.getStatus.useQuery(undefined, {
    enabled: active,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  });
  // 复用 App 顶层已预热的 `bootstrap.getSettings` 缓存，不强制重拉整份设置。
  const capability = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: active,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    select: (settings) => settings.qqCapabilityMode,
  });
  const statsInvalidateTimer = useRef<number | null>(null);
  useEffect(() => {
    if (!active && statsInvalidateTimer.current !== null) {
      window.clearTimeout(statsInvalidateTimer.current);
      statsInvalidateTimer.current = null;
    }
    return () => {
      if (statsInvalidateTimer.current !== null) {
        window.clearTimeout(statsInvalidateTimer.current);
        statsInvalidateTimer.current = null;
      }
    };
  }, [active]);
  trpc.bootstrap.onOverviewMessagesChanged.useSubscription(undefined, {
    enabled: active,
    onData: () => {
      if (statsInvalidateTimer.current !== null) return;
      statsInvalidateTimer.current = window.setTimeout(() => {
        statsInvalidateTimer.current = null;
        void utils.bootstrap.getOverviewStatistics.invalidate();
      }, MESSAGE_INVALIDATE_DEBOUNCE_MS);
    },
  });
  const effectiveStatus = useMemo<Status | undefined>(() => {
    if (!status.data || !antiRecall.data) return status.data;
    const current = status.data.antiRecall;
    const actual = antiRecall.data;
    const nextState =
      current.state === 'account-required'
        ? actual.enabled
          ? 'account-required'
          : 'off'
        : current.state === 'static'
          ? 'static'
          : antiRecallRuntimeState(actual);
    return {
      ...status.data,
      antiRecall: {
        method: actual.enabled ? (actual.method ?? 'database') : ('off' as const),
        scope: actual.enabled ? actual.mode : ('off' as const),
        selectedCount: actual.targets.length,
        state: nextState,
        residual: actual.databaseRules?.state === 'residual',
        restartSuggested: actual.restartSuggested === true,
      },
    };
  }, [status.data, antiRecall.data]);
  const messages = statistics.data?.messages;
  const api = usage.data;
  const mode = capability.data ?? effectiveStatus?.capability.mode;
  const standalone = clientSurface() === 'standalone-web';
  const cards = useMemo(
    () =>
      cardStatuses(effectiveStatus, mode, hasFeedbackDraft).filter(
        ({ page }) => !standalone || page !== 'remote',
      ),
    [effectiveStatus, mode, hasFeedbackDraft, standalone],
  );
  const failed = [statistics, usage, status].filter((query) => query.isError);
  const messagesUnavailable = statistics.data ? '打开 QQ 数据源后查看' : '当前 QQ 数据源';
  const messageStart = messages?.startedAt
    ? `自 ${formatDate(messages.startedAt)} 开始统计`
    : undefined;

  return (
    <div className="weq-set weq-overview">
      <SectionHeader title="总览" page="overview" pageReset={false} />
      {failed.length ? (
        <QueryError
          message="部分总览数据暂时无法读取"
          retryLabel="重新读取总览数据"
          retrying={failed.some((query) => query.isFetching)}
          onRetry={() => void Promise.all(failed.map((query) => query.refetch()))}
        />
      ) : null}
      <section
        className="weq-overview-metrics"
        aria-label="使用统计"
        data-setting-id="overview-statistics"
      >
        <RuntimeMetric runtime={statistics.data?.runtime} sampledAt={statistics.dataUpdatedAt} />
        <Metric
          icon={<ArrowDownLeft size={15} aria-hidden />}
          label="接收消息"
          value={messages ? number.format(messages.received) : '—'}
          unit={messages ? '条' : undefined}
          deltaLabel={messages ? '近 24 小时' : undefined}
          delta={messages ? `+${number.format(messages.received24h)}` : undefined}
          deltaPositive={Boolean(messages && messages.received24h > 0)}
          detail={messages ? undefined : messagesUnavailable}
          description={
            [
              messageStart,
              messages?.lastReceivedAt
                ? `最近接收 ${formatRelativeTime(messages.lastReceivedAt)}`
                : undefined,
            ]
              .filter(Boolean)
              .join('，') || undefined
          }
        />
        <Metric
          icon={<ArrowUpRight size={15} aria-hidden />}
          label="发送消息"
          value={messages ? number.format(messages.sent) : '—'}
          unit={messages ? '条' : undefined}
          deltaLabel={messages ? '近 24 小时' : undefined}
          delta={messages ? `+${number.format(messages.sent24h)}` : undefined}
          deltaPositive={Boolean(messages && messages.sent24h > 0)}
          detail={messages ? undefined : messagesUnavailable}
          description={messageStart}
        />
        <Metric
          icon={<SettingsPageIcon page="model-usage" />}
          label="API 用量"
          value={
            !api
              ? '—'
              : api.totalCalls > 0 && api.totalCalls === api.unknownCalls
                ? '用量未知'
                : number.format(api.totalTokens)
          }
          unit={
            api && !(api.totalCalls > 0 && api.totalCalls === api.unknownCalls)
              ? 'token'
              : undefined
          }
          deltaLabel={
            api && !(api.recentCalls > 0 && api.recentCalls === api.recentUnknownCalls)
              ? '近 24 小时'
              : undefined
          }
          delta={
            api && !(api.recentCalls > 0 && api.recentCalls === api.recentUnknownCalls)
              ? `+${number.format(api.recentTokens)} token`
              : undefined
          }
          deltaPositive={Boolean(api && api.recentTokens > 0)}
          detail={
            !api
              ? '应用全局'
              : api.recentCalls > 0 && api.recentCalls === api.recentUnknownCalls
                ? '近 24 小时用量未知'
                : undefined
          }
          onPreload={navigate ? () => void preloadSettingsPage('model-usage') : undefined}
          onClick={
            navigate
              ? () => navigate('model-usage', undefined, { apiUsagePeriod: '24h' })
              : undefined
          }
        />
      </section>
      <SettingsPresetCard active={active} />
      <section className="weq-overview-cards" aria-label="功能状态">
        {cards.map(
          ({
            page,
            label,
            value,
            detail,
            dots,
            dotsKind,
            dotsLabel,
            state,
            tone,
            target,
            settingId,
          }) => (
            <button
              key={page}
              className="weq-overview-tile weq-overview-card"
              type="button"
              onPointerEnter={navigate ? () => void preloadSettingsPage(target ?? page) : undefined}
              onFocus={navigate ? () => void preloadSettingsPage(target ?? page) : undefined}
              onClick={() => navigate?.(target ?? page, settingId)}
              disabled={!navigate}
              data-state={state}
              data-tone={tone}
            >
              <span className="weq-overview-label">
                <span className="weq-overview-icon">
                  <SettingsPageIcon page={page} />
                </span>
                <span className="weq-overview-label-text">{label}</span>
                <ChevronRight className="weq-overview-chevron" size={15} aria-hidden />
              </span>
              <span className="weq-overview-card-content">
                <span className="weq-overview-card-summary">
                  <strong className="weq-overview-card-value">
                    {typeof value === 'string' ? <NumericText>{value}</NumericText> : value}
                  </strong>
                  {dots?.length ? (
                    <span
                      className="weq-overview-dots"
                      data-kind={dotsKind}
                      role={dotsLabel ? 'img' : undefined}
                      aria-label={dotsLabel}
                      aria-hidden={dotsLabel ? undefined : true}
                    >
                      {dots.map(({ label, filled }) => (
                        <span key={label} title={label} data-filled={filled || undefined} />
                      ))}
                    </span>
                  ) : null}
                </span>
                {detail ? (
                  <span className="weq-overview-detail">
                    {typeof detail === 'string' ? <NumericText>{detail}</NumericText> : detail}
                  </span>
                ) : null}
              </span>
            </button>
          ),
        )}
      </section>
    </div>
  );
}
