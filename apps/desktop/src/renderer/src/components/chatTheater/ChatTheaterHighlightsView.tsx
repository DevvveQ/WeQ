import {
  Clapperboard,
  Flame,
  Loader2,
  MessageSquare,
  Play,
  RefreshCw,
  RotateCcw,
  SmilePlus,
  Users,
} from 'lucide-react';
import {
  THEATER_RANGE_PRESETS,
  type ChatTheaterHighlightClip,
  type DetectHighlightsResult,
} from './types';

function formatClipTimeRange(startSec: number, endSec: number): string {
  const start = new Date(startSec * 1000);
  const end = new Date(endSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const ymd = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
  const hm1 = `${pad(start.getHours())}:${pad(start.getMinutes())}`;
  const hm2 = `${pad(end.getHours())}:${pad(end.getMinutes())}`;
  return `${ymd} ${hm1}–${hm2}`;
}

function formatDurationBadge(sec: number): string {
  if (sec < 60) return `${Math.max(1, sec)} 秒`;
  const m = Math.round(sec / 60);
  return `${m} 分钟`;
}

function SparklineBars({
  values,
  peak,
  startMinute,
}: {
  values: readonly number[];
  peak: number;
  startMinute: number;
}) {
  const max = Math.max(1, peak, ...values);
  const count = Math.max(1, values.length);
  const width = 148;
  const height = 34;
  const gap = 2;
  const barW = Math.max(2, (width - gap * (count - 1)) / count);

  const bars = values.map((v, i) => {
    const ratio = Math.min(1, v / max);
    const h = Math.max(3, Math.round(ratio * (height - 4)));
    return {
      minute: startMinute + i * 60,
      x: i * (barW + gap),
      y: height - h,
      h,
      isPeak: v >= peak && v > 0,
    };
  });

  return (
    <svg
      className="weq-ct-sparkline"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      aria-label={`分钟消息热度趋势，峰值 ${peak} 条每分钟`}
    >
      {bars.map((bar) => (
        <rect
          key={bar.minute}
          x={bar.x}
          y={bar.y}
          width={barW}
          height={bar.h}
          rx={1.5}
          className={bar.isPeak ? 'weq-ct-spark-bar is-peak' : 'weq-ct-spark-bar'}
        />
      ))}
    </svg>
  );
}

export function ChatTheaterHighlightsView({
  title,
  rangePresetId,
  onChangeRange,
  data,
  loading,
  fetching,
  error,
  onRetry,
  onSelectClip,
}: {
  title: string;
  rangePresetId: (typeof THEATER_RANGE_PRESETS)[number]['id'];
  onChangeRange: (id: (typeof THEATER_RANGE_PRESETS)[number]['id']) => void;
  data: DetectHighlightsResult | undefined;
  loading: boolean;
  fetching: boolean;
  error: string | null;
  onRetry: () => void;
  onSelectClip: (clip: ChatTheaterHighlightClip) => void;
}) {
  const clips = data?.clips ?? [];

  return (
    <div className="weq-ct-highlights">
      <div className="weq-ct-highlights-bar">
        <div className="weq-ct-range-pills" role="tablist" aria-label="扫描时间范围">
          {THEATER_RANGE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              role="tab"
              aria-selected={rangePresetId === preset.id}
              className={rangePresetId === preset.id ? 'weq-ct-pill is-active' : 'weq-ct-pill'}
              onClick={() => onChangeRange(preset.id)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="weq-ct-summary-meta">
          {data ? (
            <>
              <span>
                已扫描 <strong className="weq-number">{data.totalMessages}</strong> 条消息
              </span>
              <span aria-hidden="true">·</span>
              <span>
                活跃 <strong className="weq-number">{data.activeMinutes}</strong> 分钟
              </span>
              {data.baselinePerMinute > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    日常均速 <strong className="weq-number">{data.baselinePerMinute}</strong> 条/分
                  </span>
                </>
              ) : null}
            </>
          ) : (
            <span>正在定位「{title}」的高能刷屏瞬间…</span>
          )}
          {fetching && !loading ? (
            <Loader2 size={14} className="weq-ct-spin" aria-label="正在刷新" />
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="weq-ct-state" role="status">
          <Loader2 size={24} className="weq-ct-spin" />
          <strong>正在按分钟密度探测高能刷屏片段…</strong>
          <p>仅只读扫描当前会话索引列，不会写入或修改 QQ 数据库。</p>
        </div>
      ) : error ? (
        <div className="weq-ct-state is-error" role="alert">
          <strong>高能片段探测失败</strong>
          <p>{error}</p>
          <button type="button" className="weq-ct-btn" onClick={onRetry}>
            <RefreshCw size={14} />
            重试探测
          </button>
        </div>
      ) : clips.length === 0 ? (
        <div className="weq-ct-state">
          <Clapperboard size={28} />
          <strong>该时间窗内还没有检测到密集刷屏名场面</strong>
          <p>
            可以切换更长时间范围（如「近 1 年 / 全历史」），或在聊天里多选任意消息直接开启实况剧场。
          </p>
        </div>
      ) : (
        <div className="weq-ct-clip-grid" role="list">
          {clips.map((clip, index) => (
            <article key={clip.id} className="weq-ct-clip-card" role="listitem">
              <div className="weq-ct-clip-head">
                <div className="weq-ct-clip-rank-wrap">
                  <span className="weq-ct-clip-rank weq-number">#{index + 1}</span>
                  <span className="weq-ct-clip-time">
                    {formatClipTimeRange(clip.startTime, clip.endTime)}
                  </span>
                  <span className="weq-ct-clip-dur">{formatDurationBadge(clip.durationSec)}</span>
                </div>
                <span className="weq-ct-peak-badge">
                  <Flame size={13} />
                  峰值 <strong className="weq-number">{clip.peakPerMinute}</strong> 条/分
                </span>
              </div>

              <div className="weq-ct-clip-body">
                <div className="weq-ct-clip-quote-col">
                  <p className="weq-ct-clip-quote" title={clip.sampleQuote}>
                    {clip.sampleSenderName ? (
                      <span className="weq-ct-quote-sender">{clip.sampleSenderName}：</span>
                    ) : null}
                    {clip.sampleQuote}
                  </p>
                  {clip.keywords.length > 0 ? (
                    <div className="weq-ct-keywords" aria-label="高能摘要词">
                      {clip.keywords.map((kw) => (
                        <span key={kw} className="weq-ct-keyword-chip">
                          #{kw}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="weq-ct-spark-wrap">
                  <SparklineBars
                    values={clip.sparkline}
                    peak={clip.peakPerMinute}
                    startMinute={clip.sparklineStartMinute}
                  />
                </div>
              </div>

              <div className="weq-ct-clip-foot">
                <div className="weq-ct-clip-metrics">
                  <span>
                    <MessageSquare size={13} />
                    <span className="weq-number">{clip.messageCount}</span> 条
                  </span>
                  <span>
                    <Users size={13} />
                    <span className="weq-number">{clip.participantCount}</span> 人
                  </span>
                  {clip.reactionCount > 0 ? (
                    <span>
                      <SmilePlus size={13} />
                      <span className="weq-number">{clip.reactionCount}</span> 贴表情
                    </span>
                  ) : null}
                  {clip.recallCount > 0 ? (
                    <span className="weq-ct-metric-recall">
                      <RotateCcw size={13} />
                      <span className="weq-number">{clip.recallCount}</span> 撤回
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="weq-ct-btn is-primary"
                  onClick={() => onSelectClip(clip)}
                >
                  <Play size={14} />
                  进入实况剧场
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
