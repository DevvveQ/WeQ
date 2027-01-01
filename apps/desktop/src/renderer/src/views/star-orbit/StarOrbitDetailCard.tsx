import {
  ArrowUpRight,
  Calendar,
  Eye,
  Flame,
  Hash,
  MessageSquare,
  Sparkles,
  TrendingDown,
  TrendingUp,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import type { StarOrbitNode } from '@weq/service/star-orbit';
import { AvatarPicture } from '../../components/AvatarPicture';
import { groupAvatar, personAvatar } from '../../components/relationGraph/graphModel';
import { trpc } from '../../trpc/client';
import { formatCompactCount, formatMonthShort, formatMonthZh, formatSampleTime } from './orbitMath';
import type { StarOrbitLocateTarget } from './types';

interface StarOrbitDetailCardProps {
  node: StarOrbitNode;
  month: string;
  allMonths: readonly string[];
  onClose: () => void;
  onJumpMonth: (monthIndex: number) => void;
  onLocateMessage?: (target: StarOrbitLocateTarget) => void;
  onOpenPreview: (sample?: { msgId?: string; msgSeq?: string }) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
}

export function StarOrbitDetailCard({
  node,
  month,
  allMonths,
  onClose,
  onJumpMonth,
  onLocateMessage,
  onOpenPreview,
  onOpenConversation,
}: StarOrbitDetailCardProps) {
  const detailQuery = trpc.account.starOrbit.nodeMonthDetail.useQuery(
    {
      kind: node.kind,
      targetId: node.targetId,
      month,
      keywordLimit: 16,
      sampleLimit: 6,
    },
    {
      refetchOnWindowFocus: false,
      staleTime: 60_000,
    },
  );

  const cell = node.months[month] ?? null;
  const detail = detailQuery.data;
  const avatarSrc =
    node.kind === 'group' ? groupAvatar(node.targetId) : node.uin ? personAvatar(node.uin) : null;

  const total = detail?.stats.total ?? cell?.total ?? 0;
  const sent = detail?.stats.sent ?? cell?.sent ?? 0;
  const received = detail?.stats.received ?? cell?.received ?? 0;
  const reciprocity = detail?.stats.reciprocity ?? cell?.reciprocity ?? node.lifetimeReciprocity;
  const activeDays = detail?.stats.activeDays ?? cell?.activeDays ?? 0;
  const sentPct = total > 0 ? Math.round((sent / total) * 100) : 0;

  const prevTotal = detail?.stats.prevMonthTotal ?? 0;
  const trendDelta = prevTotal > 0 ? Math.round(((total - prevTotal) / prevTotal) * 100) : null;

  // 构建该星体在全部月份中的活跃柱状迷你图（最多采样 36 根避免过密）
  const activeSeries = allMonths.map((m, index) => ({
    month: m,
    index,
    total: node.months[m]?.total ?? 0,
  }));
  const maxSeriesTotal = Math.max(1, ...activeSeries.map((s) => s.total));

  return (
    <aside className="weq-orbit-detail" aria-label={`${node.name} 的月度星轨详情`}>
      <header className="weq-orbit-detail-head">
        <div className="weq-orbit-detail-identity">
          <AvatarPicture
            className="weq-orbit-detail-avatar"
            src={avatarSrc}
            group={node.kind === 'group'}
            label={node.name}
          />
          <div className="weq-orbit-detail-titles">
            <div className="weq-orbit-detail-name-row">
              <h3>{node.name}</h3>
              <span className={`weq-orbit-kind-tag is-${node.kind}`}>
                {node.kind === 'c2c' ? <UserRound size={11} /> : <Users size={11} />}
                {node.kind === 'c2c' ? '好友' : '群聊'}
              </span>
            </div>
            <p className="weq-orbit-detail-sub">
              <span>{formatMonthZh(month)}</span>
              <span>·</span>
              <span>累计 {formatCompactCount(node.lifetimeTotal)} 条</span>
              <span>·</span>
              <span>活跃 {node.activeMonths} 个月</span>
            </p>
          </div>
        </div>
        <button
          type="button"
          className="weq-orbit-icon-btn"
          onClick={onClose}
          title="关闭详情"
          aria-label="关闭详情"
        >
          <X size={15} />
        </button>
      </header>

      <div className="weq-orbit-detail-body">
        {/* 本月互动指标 */}
        <section className="weq-orbit-card-section">
          <div className="weq-orbit-metrics-grid">
            <div className="weq-orbit-metric-box">
              <span className="weq-orbit-metric-label">当月消息</span>
              <strong className="weq-orbit-metric-val">
                {formatCompactCount(total)}
                {trendDelta !== null ? (
                  <span
                    className={`weq-orbit-trend ${trendDelta >= 0 ? 'is-up' : 'is-down'}`}
                    title={`较上活跃月（${detail?.stats.prevMonth}）`}
                  >
                    {trendDelta >= 0 ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
                    {trendDelta >= 0 ? `+${trendDelta}%` : `${trendDelta}%`}
                  </span>
                ) : null}
              </strong>
            </div>
            <div className="weq-orbit-metric-box">
              <span className="weq-orbit-metric-label">
                {node.kind === 'c2c' ? '双向互动度' : '我的参与度'}
              </span>
              <strong className="weq-orbit-metric-val">{Math.round(reciprocity * 100)}%</strong>
            </div>
            <div className="weq-orbit-metric-box">
              <span className="weq-orbit-metric-label">活跃天数</span>
              <strong className="weq-orbit-metric-val">{activeDays} 天</strong>
            </div>
          </div>

          {total > 0 ? (
            <div className="weq-orbit-split-bar-wrap">
              <div className="weq-orbit-split-labels">
                <span>
                  我发出 {formatCompactCount(sent)} ({sentPct}%)
                </span>
                <span>
                  {node.kind === 'c2c' ? '对方发出' : '群友发出'} {formatCompactCount(received)} (
                  {100 - sentPct}%)
                </span>
              </div>
              <div className="weq-orbit-split-track" aria-hidden>
                <div className="weq-orbit-split-mine" style={{ width: `${sentPct}%` }} />
              </div>
            </div>
          ) : (
            <div className="weq-orbit-dormant-tip">
              本月暂无消息互动，该星体正处于远景休眠轨道。
              {node.peakMonth !== month ? (
                <button
                  type="button"
                  className="weq-orbit-inline-link"
                  onClick={() => {
                    const idx = allMonths.indexOf(node.peakMonth);
                    if (idx >= 0) onJumpMonth(idx);
                  }}
                >
                  跳到最热月（{formatMonthShort(node.peakMonth)}）
                </button>
              ) : null}
            </div>
          )}

          <div className="weq-orbit-detail-actions">
            <button
              type="button"
              className="weq-orbit-action-btn is-primary"
              onClick={() => onOpenPreview()}
              disabled={total === 0}
            >
              <Eye size={14} />
              只读预览当月消息
            </button>
            {onOpenConversation ? (
              <button
                type="button"
                className="weq-orbit-action-btn"
                onClick={() => onOpenConversation({ kind: node.kind, conv: node.targetId })}
              >
                <MessageSquare size={14} />
                打开会话
              </button>
            ) : null}
          </div>
        </section>

        {/* 全历史月度热度波形（点击任意月份柱可秒切时间轴） */}
        <section className="weq-orbit-card-section">
          <div className="weq-orbit-sec-title">
            <Calendar size={13} />
            <span>历月轨道热度</span>
            <span className="weq-orbit-sec-meta">
              首遇 {formatMonthShort(node.firstMonth)} · 峰值 {formatMonthShort(node.peakMonth)}
            </span>
          </div>
          <div className="weq-orbit-sparkline" role="list" aria-label="历月活跃度">
            {activeSeries.map((item) => {
              const hPct =
                item.total > 0 ? Math.max(12, Math.round((item.total / maxSeriesTotal) * 100)) : 4;
              const isCurrent = item.month === month;
              const isPeak = item.month === node.peakMonth;
              return (
                <button
                  key={item.month}
                  type="button"
                  role="listitem"
                  className={`weq-orbit-spark-bar${isCurrent ? ' is-current' : ''}${isPeak ? ' is-peak' : ''}${item.total === 0 ? ' is-empty' : ''}`}
                  style={{ height: `${hPct}%` }}
                  onClick={() => onJumpMonth(item.index)}
                  title={`${formatMonthZh(item.month)}：${item.total.toLocaleString('zh-CN')} 条`}
                  aria-label={`${formatMonthZh(item.month)}，${item.total} 条`}
                />
              );
            })}
          </div>
        </section>

        {/* 当月高频词云/标签 */}
        <section className="weq-orbit-card-section">
          <div className="weq-orbit-sec-title">
            <Hash size={13} />
            <span>当月高频词</span>
            {detail?.sampledMessages ? (
              <span className="weq-orbit-sec-meta">采样 {detail.sampledMessages} 条</span>
            ) : null}
          </div>
          {detailQuery.isLoading ? (
            <div className="weq-orbit-skeleton-tags">
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
          ) : detail && detail.keywords.length > 0 ? (
            <div className="weq-orbit-keyword-cloud">
              {detail.keywords.map((kw) => {
                const tier = kw.weight >= 0.72 ? 'hot' : kw.weight >= 0.42 ? 'mid' : 'soft';
                return (
                  <span
                    key={kw.word}
                    className={`weq-orbit-keyword-pill is-${tier}`}
                    title={`出现 ${kw.count} 次`}
                  >
                    {kw.weight >= 0.85 ? <Flame size={11} /> : null}
                    <span>{kw.word}</span>
                    <em>{kw.count}</em>
                  </span>
                );
              })}
            </div>
          ) : (
            <p className="weq-orbit-empty-inline">
              {total > 0 ? '本月文本内容较少，暂无显著高频词。' : '本月暂无高频词记录。'}
            </p>
          )}
        </section>

        {/* 当月代表性消息（一键直跳原记录 / 上下文预览） */}
        <section className="weq-orbit-card-section">
          <div className="weq-orbit-sec-title">
            <Sparkles size={13} />
            <span>当月记忆切片</span>
          </div>
          {detailQuery.isLoading ? (
            <div className="weq-orbit-skeleton-list">
              <div />
              <div />
            </div>
          ) : detail && detail.samples.length > 0 ? (
            <ul className="weq-orbit-sample-list">
              {detail.samples.map((msg) => (
                <li key={msg.msgId} className="weq-orbit-sample-item">
                  <div className="weq-orbit-sample-meta">
                    <span className={`weq-orbit-sample-sender${msg.isMine ? ' is-mine' : ''}`}>
                      {msg.senderName}
                    </span>
                    <time>{formatSampleTime(msg.sendTime)}</time>
                  </div>
                  <p className="weq-orbit-sample-text">{msg.previewText}</p>
                  <div className="weq-orbit-sample-actions">
                    <button
                      type="button"
                      className="weq-orbit-sample-btn"
                      onClick={() => onOpenPreview({ msgId: msg.msgId, msgSeq: msg.msgSeq })}
                    >
                      <Eye size={12} />
                      只读预览
                    </button>
                    {onLocateMessage ? (
                      <button
                        type="button"
                        className="weq-orbit-sample-btn is-accent"
                        onClick={() =>
                          onLocateMessage({
                            kind: node.kind,
                            conv: node.targetId,
                            msgId: msg.msgId,
                            msgSeq: msg.msgSeq,
                            sendTime: msg.sendTime,
                          })
                        }
                      >
                        <ArrowUpRight size={12} />
                        直跳原消息
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="weq-orbit-empty-inline">本月暂无可预览的代表性消息。</p>
          )}
        </section>
      </div>
    </aside>
  );
}
