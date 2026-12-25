import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarDays,
  Crown,
  Flame,
  Footprints,
  Heart,
  Pencil,
  RefreshCw,
  Sparkles,
  TrendingUp,
  Trophy,
  WifiOff,
} from 'lucide-react';
import type {
  YundongActivityPage,
  YundongDayStepRecord,
  YundongRankMember,
} from '@weqbot/protocol';
import { trpc } from '../trpc/client';
import { useQQWriteSession } from '../hooks/useQQWriteSession';
import { PROFILE_QUERY_OPTIONS } from '../lib/profileQuery';
import { useTabActive } from './RetainedTabs.shared';
import { useToast } from './Toast.shared';
import { NumericText } from './NumericText';
import { SegmentedControl } from './SegmentedControl';
import { ShimmerImage } from './ShimmerImage';
import { QQSportsDialog } from './QQSportsDialog';
import '../styles/yundong.css';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TREND_DAYS = 30;
const MAX_RANK_ROWS = 10;
const SKELETON_ROWS = ['skeleton-row-a', 'skeleton-row-b', 'skeleton-row-c', 'skeleton-row-d'];

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function beijingYmd(offsetDays = 0): string {
  const date = new Date(Date.now() + BEIJING_OFFSET_MS + offsetDays * DAY_MS);
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`;
}

function shiftYmd(ymd: string, offsetDays: number): string {
  const date = new Date(
    Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8))) +
      offsetDays * DAY_MS,
  );
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`;
}

function timestampYmd(seconds: number): string {
  const date = new Date(seconds * 1000 + BEIJING_OFFSET_MS);
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`;
}

function ymdShort(ymd: string): string {
  return `${Number(ymd.slice(4, 6))}/${Number(ymd.slice(6, 8))}`;
}

function ymdFull(ymd: string): string {
  return `${Number(ymd.slice(4, 6))}月${Number(ymd.slice(6, 8))}日`;
}

function todayLabel(today: string): string {
  const date = new Date(
    Date.UTC(Number(today.slice(0, 4)), Number(today.slice(4, 6)) - 1, Number(today.slice(6, 8))),
  );
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getUTCDay()];
  return `${ymdFull(today)} ${weekday}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compactNumber(value: number): string {
  if (value >= 10000) return `${Number((value / 10000).toFixed(1))}万`;
  return Math.round(value).toLocaleString('zh-CN');
}

function formatSteps(steps: number): string {
  return Math.max(0, Math.round(steps)).toLocaleString('zh-CN');
}

interface TrendPoint {
  ymd: string;
  steps: number;
}

function buildTrend(records: YundongDayStepRecord[] | undefined, today: string): TrendPoint[] {
  const byDate = new Map<string, number>();
  for (const record of records ?? []) {
    const ymd = timestampYmd(record.dateTimestamp);
    byDate.set(ymd, Math.max(0, record.daySteps));
  }
  const points: TrendPoint[] = [];
  for (let offset = -(TREND_DAYS - 1); offset <= 0; offset += 1) {
    const ymd = offset === 0 ? today : shiftYmd(today, offset);
    points.push({ ymd, steps: byDate.get(ymd) ?? 0 });
  }
  return points;
}

function useYundongData(uin: string, self: boolean) {
  const active = useTabActive();
  const session = useQQWriteSession(`yundong:${uin}`, true);
  const targetUin = self ? session.binding?.expectedAccountUin || uin : uin;
  const valid = /^[1-9]\d{4,19}$/.test(targetUin);
  const today = useMemo(() => beijingYmd(), []);
  const beginDate = useMemo(() => shiftYmd(today, -(TREND_DAYS - 1)), [today]);
  const input = {
    expectedAccountUin: session.binding?.expectedAccountUin ?? '',
    expectedAccountConfigId: session.binding?.expectedAccountConfigId ?? '',
    uin: targetUin,
  };
  const enabled = active && session.available && valid;
  const activityQuery = trpc.account.profileExtras.yundongActivity.useQuery(
    { ...input, date: today },
    { ...PROFILE_QUERY_OPTIONS, enabled },
  );
  const recordsQuery = trpc.account.profileExtras.yundongRecords.useQuery(
    { ...input, beginDate, endDate: today },
    { ...PROFILE_QUERY_OPTIONS, enabled },
  );
  const indexQuery = trpc.account.profileExtras.yundongIndex.useQuery(input, {
    ...PROFILE_QUERY_OPTIONS,
    enabled: enabled && self,
  });

  const pushToast = useToast((state) => state.push);
  const notified = useRef(new Map<string, string>());
  useEffect(() => {
    const entries: Array<[string, string, unknown]> = [
      ['activity', self ? '我的今日运动读取失败' : '今日运动读取失败', activityQuery.error],
      ['records', self ? '我的运动历史读取失败' : '历史步数读取失败', recordsQuery.error],
      ['index', '今日排行榜读取失败', self ? indexQuery.error : null],
    ];
    for (const [key, title, error] of entries) {
      if (!error) {
        notified.current.delete(key);
        continue;
      }
      const message = errorMessage(error);
      if (notified.current.get(key) === message) continue;
      notified.current.set(key, message);
      pushToast({ tone: 'error', title, detail: message });
    }
  }, [activityQuery.error, recordsQuery.error, indexQuery.error, self, pushToast]);

  return { session, targetUin, valid, today, input, activityQuery, recordsQuery, indexQuery };
}

function InlineError({
  label,
  error,
  retrying,
  onRetry,
}: {
  label: string;
  error: unknown;
  retrying?: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="weq-yundong-inline-error" role="alert">
      <AlertCircle size={16} aria-hidden />
      <span className="weq-yundong-inline-error-text">
        {label}
        <small title={errorMessage(error)}>{errorMessage(error)}</small>
      </span>
      <button type="button" onClick={onRetry} disabled={retrying}>
        <RefreshCw size={13} className={retrying ? 'weq-yundong-spin' : undefined} aria-hidden />
        重试
      </button>
    </div>
  );
}

function PanelSkeleton({ self }: { self: boolean }) {
  return (
    <div className="weq-yundong" aria-busy="true">
      <span className="sr-only">正在加载 QQ 运动</span>
      <div className="weq-yundong-hero weq-yundong-hero-skeleton" aria-hidden>
        <div className="weq-yundong-skeleton-row">
          <span className="weq-yundong-sk is-icon" />
          <div className="weq-yundong-sk-lines">
            <span className="weq-yundong-sk is-line" style={{ width: 88 }} />
            <span className="weq-yundong-sk is-line is-short" style={{ width: 64 }} />
          </div>
        </div>
        <span className="weq-yundong-sk is-number" />
        <div className="weq-yundong-skeleton-row">
          <span className="weq-yundong-sk is-pill" style={{ width: 96 }} />
          <span className="weq-yundong-sk is-pill" style={{ width: 82 }} />
        </div>
        <span className="weq-yundong-sk is-track" />
      </div>
      {self ? (
        <div className="weq-yundong-card" aria-hidden>
          <span className="weq-yundong-sk is-title" />
          {SKELETON_ROWS.map((key) => (
            <div className="weq-yundong-skeleton-row is-rank" key={key}>
              <span className="weq-yundong-sk is-rank-no" />
              <span className="weq-yundong-sk is-avatar" />
              <span className="weq-yundong-sk is-line" style={{ flex: 1 }} />
              <span className="weq-yundong-sk is-line is-short" style={{ width: 54 }} />
            </div>
          ))}
        </div>
      ) : null}
      <div className="weq-yundong-card" aria-hidden>
        <div className="weq-yundong-skeleton-row is-between">
          <span className="weq-yundong-sk is-title" />
          <span className="weq-yundong-sk is-pill" style={{ width: 92 }} />
        </div>
        <span className="weq-yundong-sk is-chart" />
        <span className="weq-yundong-sk is-line is-short" style={{ width: 148 }} />
      </div>
    </div>
  );
}

function Unavailable({ hasQQ }: { hasQQ: boolean }) {
  return (
    <div className="weq-yundong weq-yundong-unavailable">
      <span className="weq-yundong-unavailable-icon" aria-hidden>
        {hasQQ ? <WifiOff size={22} /> : <Footprints size={22} />}
      </span>
      <p>{hasQQ ? '连接 QQ 后查看运动数据' : '该资料没有 QQ 号'}</p>
    </div>
  );
}

function HeroCard({
  activity,
  self,
  today,
  editable,
  onEdit,
}: {
  activity: YundongActivityPage;
  self: boolean;
  today: string;
  editable: boolean;
  onEdit: () => void;
}) {
  const step = activity.step;
  if (!step) {
    return (
      <section className="weq-yundong-hero weq-yundong-hero-empty">
        <span className="weq-yundong-hero-icon" aria-hidden>
          <Footprints size={24} />
        </span>
        <p>暂无今日运动数据</p>
      </section>
    );
  }
  const title = step.stepTitle;
  const nextStep = title?.nextStep ?? 0;
  const remaining = Math.max(0, nextStep - step.steps);
  const progress = nextStep > 0 ? Math.min(100, Math.max(0, (step.steps / nextStep) * 100)) : 0;
  const content = (
    <>
      <div className="weq-yundong-hero-head">
        <span className="weq-yundong-hero-icon" aria-hidden>
          {step.icon ? (
            <ShimmerImage src={step.icon} alt="" />
          ) : (
            <Footprints size={24} aria-hidden />
          )}
        </span>
        <div className="weq-yundong-hero-heading">
          <span className="weq-yundong-hero-kicker">{self ? '我的今日运动' : 'TA 的今日运动'}</span>
          <span className="weq-yundong-hero-date">{todayLabel(today)}</span>
        </div>
        {editable ? (
          <span className="weq-yundong-edit">
            <Pencil size={14} aria-hidden />
            <span>修改</span>
          </span>
        ) : null}
      </div>
      <div className="weq-yundong-hero-main">
        <div className="weq-yundong-hero-steps">
          <strong>
            <NumericText>{formatSteps(step.steps)}</NumericText>
          </strong>
          <span>步</span>
        </div>
        {title?.title ? (
          <span className="weq-yundong-title-badge">
            <span className="weq-yundong-badge-img" aria-hidden>
              {title.emoji ? (
                <ShimmerImage src={title.emoji} alt="" />
              ) : (
                <Sparkles size={14} aria-hidden />
              )}
            </span>
            {title.title}
          </span>
        ) : null}
      </div>
      <div className="weq-yundong-hero-meta">
        {step.calorie && step.calorie.calories > 0 ? (
          <span className="weq-yundong-chip" title={step.calorie.prompt || undefined}>
            <span className="weq-yundong-chip-img" aria-hidden>
              {step.calorie.icon ? (
                <ShimmerImage src={step.calorie.icon} alt="" />
              ) : (
                <Flame size={15} aria-hidden />
              )}
            </span>
            <NumericText>{formatSteps(step.calorie.calories)}</NumericText>
            <span>千卡</span>
          </span>
        ) : null}
        {step.praiseCount > 0 ? (
          <span className="weq-yundong-chip">
            <Heart size={15} aria-hidden />
            <NumericText>{formatSteps(step.praiseCount)}</NumericText>
          </span>
        ) : null}
        {title && nextStep > 0 && title.nextTitle ? (
          <span className="weq-yundong-chip is-progress-text">
            {remaining > 0
              ? `距 ${title.nextTitle} 还差 ${formatSteps(remaining)} 步`
              : `已达成 ${title.nextTitle}`}
          </span>
        ) : null}
      </div>
      {title && nextStep > 0 ? (
        <div
          className="weq-yundong-progress"
          role="progressbar"
          aria-label="步数目标进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
        >
          <span style={{ width: `${progress}%` }} />
        </div>
      ) : null}
    </>
  );
  if (editable)
    return (
      <button
        type="button"
        className="weq-yundong-hero is-editable"
        aria-label="修改今日步数"
        title="修改今日步数"
        onClick={onEdit}
      >
        {content}
      </button>
    );
  return <section className="weq-yundong-hero">{content}</section>;
}

function RankRow({
  member,
  rank,
  isSelf,
}: {
  member: YundongRankMember;
  rank: number;
  isSelf: boolean;
}) {
  const initial = (member.nick || '?').trim().slice(0, 1) || '?';
  return (
    <li className={`weq-yundong-rank-row${isSelf ? ' is-self' : ''}`}>
      <span className="weq-yundong-rank-no" data-rank={rank <= 3 ? rank : undefined}>
        {rank <= 3 ? <Crown size={14} aria-hidden /> : null}
        <span>{rank}</span>
      </span>
      <span className="weq-yundong-avatar" aria-hidden>
        {member.icon ? (
          <ShimmerImage src={member.icon} alt="" />
        ) : (
          <span className="weq-yundong-avatar-fallback">{initial}</span>
        )}
      </span>
      <span className="weq-yundong-rank-name">
        <span className="weq-yundong-rank-nick">{member.nick || member.uin}</span>
        {isSelf ? <span className="weq-yundong-me-badge">我</span> : null}
      </span>
      <span className="weq-yundong-rank-steps">
        <NumericText>{formatSteps(member.steps)}</NumericText>
        <span>步</span>
      </span>
    </li>
  );
}

function LeaderboardCard({
  index,
  targetUin,
  loading,
  error,
  retrying,
  onRetry,
}: {
  index: { pageData?: { rankModule?: { rankList: YundongRankMember[] } } } | undefined;
  targetUin: string;
  loading: boolean;
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
}) {
  const seen = new Set<string>();
  const list = (index?.pageData?.rankModule?.rankList ?? []).filter((member) => {
    const key = member.uin || `${member.nick}:${member.steps}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const top = list.slice(0, MAX_RANK_ROWS);
  const me = list.find((member) => member.uin === targetUin);
  const showMeSeparately = Boolean(me && !top.some((member) => member === me));
  return (
    <section className="weq-yundong-card weq-yundong-rank-card">
      <header className="weq-yundong-card-head">
        <div className="weq-yundong-card-title">
          <Trophy size={16} aria-hidden />
          <span className="weq-yundong-card-title-text">今日排行榜</span>
        </div>
        {list.length > 0 ? (
          <span className="weq-yundong-card-sub">
            {list.length > top.length ? `前 ${top.length} 名` : `${list.length} 人`}
          </span>
        ) : null}
      </header>
      {loading ? (
        <div className="weq-yundong-rank-skeleton" aria-hidden>
          {SKELETON_ROWS.map((key) => (
            <div className="weq-yundong-skeleton-row is-rank" key={key}>
              <span className="weq-yundong-sk is-rank-no" />
              <span className="weq-yundong-sk is-avatar" />
              <span className="weq-yundong-sk is-line" style={{ flex: 1 }} />
              <span className="weq-yundong-sk is-line is-short" style={{ width: 54 }} />
            </div>
          ))}
        </div>
      ) : error && !index ? (
        <InlineError label="排行榜读取失败" error={error} retrying={retrying} onRetry={onRetry} />
      ) : top.length === 0 ? (
        <div className="weq-yundong-empty-small">
          <Trophy size={18} aria-hidden />
          <span>暂无排行数据</span>
        </div>
      ) : (
        <ol className="weq-yundong-rank-list">
          {top.map((member, position) => (
            <RankRow
              key={member.uin || `${member.nick}-${member.steps}`}
              member={member}
              rank={position + 1}
              isSelf={member.uin === targetUin}
            />
          ))}
          {me && showMeSeparately ? (
            <>
              <li className="weq-yundong-rank-divider" aria-hidden />
              <RankRow member={me} rank={list.indexOf(me) + 1} isSelf />
            </>
          ) : null}
        </ol>
      )}
    </section>
  );
}

function niceMax(value: number): number {
  if (value <= 1000) return 1000;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const factor of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (value <= factor * magnitude) return factor * magnitude;
  }
  return 10 * magnitude;
}

function smoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
  let path = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const previous = points[index - 1] ?? points[index]!;
    const current = points[index]!;
    const next = points[index + 1]!;
    const after = points[index + 2] ?? next;
    const cp1x = current.x + (next.x - previous.x) / 6;
    const cp1y = current.y + (next.y - previous.y) / 6;
    const cp2x = next.x - (after.x - current.x) / 6;
    const cp2y = next.y - (after.y - current.y) / 6;
    path += ` C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${next.x} ${next.y}`;
  }
  return path;
}

function TrendChart({ points }: { points: TrendPoint[] }) {
  const gradientId = `yundong-gradient-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => {
      const next = Math.round(element.clientWidth);
      if (next > 0) setWidth(Math.max(260, next));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const height = 200;
  const pad = { left: 38, right: 10, top: 16, bottom: 26 };
  const innerWidth = Math.max(1, width - pad.left - pad.right);
  const innerHeight = height - pad.top - pad.bottom;
  const maxSteps = Math.max(0, ...points.map((point) => point.steps));
  const yMax = niceMax(maxSteps * 1.12);
  const bottom = pad.top + innerHeight;

  const coords = points.map((point, index) => {
    const x =
      points.length <= 1
        ? pad.left + innerWidth / 2
        : pad.left + (index / (points.length - 1)) * innerWidth;
    const y = pad.top + innerHeight * (1 - point.steps / yMax);
    return { x, y };
  });
  const linePath = smoothPath(coords);
  const first = coords[0];
  const last = coords[coords.length - 1];
  const areaPath =
    first && last ? `${linePath} L ${last.x} ${bottom} L ${first.x} ${bottom} Z` : '';
  const active = hover !== null ? coords[hover] : null;
  const activePoint = hover !== null ? points[hover] : null;
  const tooltipLeft = active ? Math.min(Math.max(active.x, 54), Math.max(54, width - 54)) : 0;

  function pickIndex(clientX: number, rect: DOMRect) {
    if (points.length <= 1 || rect.width <= 0) return 0;
    const ratio = (clientX - rect.left) / rect.width;
    const innerRatio = Math.min(1, Math.max(0, (ratio * width - pad.left) / innerWidth));
    return Math.round(innerRatio * (points.length - 1));
  }

  const ticks = [0, 0.5, 1];
  const xLabelIndexes = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];

  return (
    <div
      className="weq-yundong-chart"
      ref={containerRef}
      onPointerMove={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setHover(pickIndex(event.clientX, rect));
      }}
      onPointerLeave={() => setHover(null)}
    >
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`近 ${points.length} 天步数曲线，最高 ${formatSteps(maxSteps)} 步`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--weq-accent-effective)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--weq-accent-effective)" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {ticks.map((fraction) => {
          const y = pad.top + innerHeight * (1 - fraction);
          return (
            <g key={fraction}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y}
                y2={y}
                stroke="var(--weq-border-subtle)"
                strokeDasharray={fraction === 0 ? undefined : '3 5'}
              />
              <text x={pad.left - 9} y={y + 4} textAnchor="end" className="weq-yundong-chart-axis">
                {fraction === 0 ? '0' : compactNumber(yMax * fraction)}
              </text>
            </g>
          );
        })}
        {areaPath ? <path d={areaPath} fill={`url(#${gradientId})`} /> : null}
        {linePath ? (
          <path
            d={linePath}
            fill="none"
            stroke="var(--weq-accent-effective)"
            strokeWidth={2.4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
        {xLabelIndexes.map((index) => {
          const point = coords[index];
          if (!point) return null;
          const anchor = index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle';
          return (
            <text
              key={index}
              x={point.x}
              y={height - 6}
              textAnchor={anchor}
              className="weq-yundong-chart-axis"
            >
              {index === points.length - 1
                ? `${ymdShort(points[index]!.ymd)} 今天`
                : ymdShort(points[index]!.ymd)}
            </text>
          );
        })}
        {active && activePoint ? (
          <g>
            <line
              x1={active.x}
              x2={active.x}
              y1={pad.top}
              y2={bottom}
              stroke="var(--weq-accent-effective)"
              strokeOpacity="0.35"
              strokeDasharray="3 4"
            />
            <circle
              cx={active.x}
              cy={active.y}
              r={5.5}
              fill="var(--weq-accent-effective)"
              stroke="var(--weq-bg-surface)"
              strokeWidth={2.5}
            />
          </g>
        ) : last ? (
          <circle
            cx={last.x}
            cy={last.y}
            r={4.5}
            fill="var(--weq-accent-effective)"
            stroke="var(--weq-bg-surface)"
            strokeWidth={2.5}
          />
        ) : null}
      </svg>
      {active && activePoint ? (
        <div className="weq-yundong-chart-tip" style={{ left: tooltipLeft }} role="status">
          <span className="weq-yundong-chart-tip-date">{ymdFull(activePoint.ymd)}</span>
          <span className="weq-yundong-chart-tip-value">
            <NumericText>{formatSteps(activePoint.steps)}</NumericText> 步
          </span>
        </div>
      ) : null}
    </div>
  );
}

function TrendCard({
  self,
  records,
  today,
  loading,
  error,
  retrying,
  onRetry,
}: {
  self: boolean;
  records: YundongDayStepRecord[] | undefined;
  today: string;
  loading: boolean;
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
}) {
  const [range, setRange] = useState<7 | 30>(30);
  const fullSeries = useMemo(() => buildTrend(records, today), [records, today]);
  const points = useMemo(() => fullSeries.slice(-range), [fullSeries, range]);
  const total = points.reduce((sum, point) => sum + point.steps, 0);
  const average = points.length ? Math.round(total / points.length) : 0;
  const maximum = Math.max(0, ...points.map((point) => point.steps));
  const hasData = points.some((point) => point.steps > 0);

  return (
    <section className="weq-yundong-card weq-yundong-trend-card">
      <header className="weq-yundong-card-head">
        <div className="weq-yundong-card-title">
          <TrendingUp size={16} aria-hidden />
          <span className="weq-yundong-card-title-text">{self ? '我的运动曲线' : '历史步数'}</span>
        </div>
        <SegmentedControl<7 | 30>
          label="统计周期"
          value={range}
          options={[
            { value: 7, label: '7 天' },
            { value: 30, label: '30 天' },
          ]}
          onChange={setRange}
          disabled={loading}
        />
      </header>
      {loading ? (
        <div className="weq-yundong-trend-skeleton" aria-hidden>
          <span className="weq-yundong-sk is-chart" />
          <span className="weq-yundong-sk is-line is-short" style={{ width: 148 }} />
        </div>
      ) : error && !records ? (
        <InlineError label="历史步数读取失败" error={error} retrying={retrying} onRetry={onRetry} />
      ) : !hasData ? (
        <div className="weq-yundong-empty-small">
          <CalendarDays size={18} aria-hidden />
          <span>暂无历史步数记录</span>
        </div>
      ) : (
        <>
          <TrendChart points={points} />
          <div className="weq-yundong-trend-stats">
            <span>
              日均 <NumericText>{formatSteps(average)}</NumericText> 步
            </span>
            <span>
              最高 <NumericText>{formatSteps(maximum)}</NumericText> 步
            </span>
          </div>
        </>
      )}
    </section>
  );
}

export function YundongSection({
  uin,
  self = false,
  hasQQ = true,
}: {
  uin: string;
  self?: boolean;
  hasQQ?: boolean;
}) {
  const data = useYundongData(uin, self);
  const [editOpen, setEditOpen] = useState(false);
  const { session, targetUin, valid, today, input } = data;
  const refreshAll = () => {
    void data.activityQuery.refetch();
    void data.recordsQuery.refetch();
    if (self) void data.indexQuery.refetch();
  };

  if (!hasQQ && !self) return <Unavailable hasQQ={false} />;
  if (!session.binding) return <PanelSkeleton self={self} />;
  if (!session.available || !valid) return <Unavailable hasQQ />;

  const activity = data.activityQuery.data;
  const records = data.recordsQuery.data?.records;
  const index = data.indexQuery.data;
  const loading =
    data.activityQuery.isInitialLoading ||
    data.recordsQuery.isInitialLoading ||
    (self && data.indexQuery.isInitialLoading);

  return (
    <div className="weq-yundong" aria-busy={loading ? true : undefined}>
      {loading ? <span className="sr-only">正在加载 QQ 运动</span> : null}
      {data.activityQuery.isInitialLoading ? (
        <div className="weq-yundong-hero weq-yundong-hero-skeleton" aria-hidden>
          <div className="weq-yundong-skeleton-row">
            <span className="weq-yundong-sk is-icon" />
            <div className="weq-yundong-sk-lines">
              <span className="weq-yundong-sk is-line" style={{ width: 88 }} />
              <span className="weq-yundong-sk is-line is-short" style={{ width: 64 }} />
            </div>
          </div>
          <span className="weq-yundong-sk is-number" />
          <div className="weq-yundong-skeleton-row">
            <span className="weq-yundong-sk is-pill" style={{ width: 96 }} />
            <span className="weq-yundong-sk is-pill" style={{ width: 82 }} />
          </div>
        </div>
      ) : data.activityQuery.error && !activity ? (
        <div className="weq-yundong-card">
          <InlineError
            label="今日运动读取失败"
            error={data.activityQuery.error}
            retrying={data.activityQuery.isFetching}
            onRetry={() => void data.activityQuery.refetch()}
          />
        </div>
      ) : activity ? (
        <HeroCard
          activity={activity}
          self={self}
          today={today}
          editable={self}
          onEdit={() => setEditOpen(true)}
        />
      ) : null}

      {self ? (
        <LeaderboardCard
          index={index}
          targetUin={targetUin}
          loading={data.indexQuery.isInitialLoading}
          error={data.indexQuery.error}
          retrying={data.indexQuery.isFetching}
          onRetry={() => void data.indexQuery.refetch()}
        />
      ) : null}

      <TrendCard
        self={self}
        records={records}
        today={today}
        loading={data.recordsQuery.isInitialLoading}
        error={data.recordsQuery.error}
        retrying={data.recordsQuery.isFetching}
        onRetry={() => void data.recordsQuery.refetch()}
      />

      {self && editOpen ? (
        <QQSportsDialog
          key={`${input.expectedAccountUin}:${input.expectedAccountConfigId}:${targetUin}`}
          uin={targetUin}
          onClose={() => setEditOpen(false)}
          onUpdated={refreshAll}
        />
      ) : null}
    </div>
  );
}
