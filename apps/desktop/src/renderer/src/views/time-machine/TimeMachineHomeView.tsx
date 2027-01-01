import { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  CalendarDays,
  CheckCircle2,
  Clock,
  Info,
  MessageSquare,
  Sparkles,
  Users,
} from 'lucide-react';
import { QqAvatar } from '../../components/QqAvatar';
import { avatarFromGroupCode } from '../../lib/avatarResolver';
import type { MainView, User } from '../../im-template/template/types';
import {
  asOfSecToClock,
  formatBeijingDateLabel,
  useTimeMachineStore,
} from '../../state/timeMachine';
import { computeSolarRingGeometry, formatHomeMoment } from '../chatHome.helpers';
import { fetchTimeMachineProfileSnapshotAsOf } from './timeMachineApi';
import { deriveConversationsAsOf } from './timelineDerivation';
import { useDebouncedAsOfSec } from './useDebouncedAsOfSec';
import type {
  TimeMachineAccountBinding,
  TimeMachineDayTimeline,
  TimeMachineFidelity,
  TimeMachineProfileSnapshot,
} from './types';

function historicalGreetWord(hour: number): string {
  if (hour < 5) return '那时的深夜';
  if (hour < 11) return '那时的清晨';
  if (hour < 13) return '那时的正午';
  if (hour < 18) return '那时的午后';
  if (hour < 23) return '那时的夜晚';
  return '那时的深夜';
}

function fidelityLabel(fidelity: TimeMachineFidelity): string {
  switch (fidelity) {
    case 'exact':
      return '历史快照精确还原';
    case 'fallback':
      return '未记录当时变更 · 当前资料兜底';
    case 'unavailable':
      return '该日无历史资料记录';
  }
}

export interface TimeMachineHomeViewProps {
  user: User;
  binding?: TimeMachineAccountBinding | null;
  timeline: TimeMachineDayTimeline | null;
  loadingTimeline: boolean;
  onNavigateView: (view: MainView) => void;
  onSelectConversationAndOpenChat?: (convKey: string) => void;
}

/**
 * 时光机「主页」视图：
 * 延续 ChatHome 的「此刻扉页」美学（顶部日期/节假日坐标 + 24 小时日光单环 + 头像与历史签名），
 * 冻结在目标日期与 `asOfSec` 时刻，并诚实标注头像/签名快照还原度，绝不编造未记录历史。
 */
export function TimeMachineHomeView({
  user,
  binding,
  timeline,
  loadingTimeline,
  onNavigateView,
  onSelectConversationAndOpenChat,
}: TimeMachineHomeViewProps) {
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const asOfSec = useTimeMachineStore((s) => s.asOfSec);
  const playing = useTimeMachineStore((s) => s.playing);
  const debouncedAsOfSec = useDebouncedAsOfSec(targetDateKey, asOfSec, playing);

  const [snapshot, setSnapshot] = useState<TimeMachineProfileSnapshot | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const expectedAccountUin = binding?.expectedAccountUin;
  const expectedAccountConfigId = binding?.expectedAccountConfigId;

  // 拉取当日自身头像与历史签名快照（按防抖节点时刻，避免拖动/60x 回放触发 IPC 风暴）
  useEffect(() => {
    let cancelled = false;
    setLoadingProfile(true);
    void fetchTimeMachineProfileSnapshotAsOf({
      asOfSec: debouncedAsOfSec,
      allowOnlineCache: true,
      expectedAccountUin,
      expectedAccountConfigId,
    })
      .then((res) => {
        if (!cancelled) setSnapshot(res);
      })
      .catch(() => {
        if (!cancelled) setSnapshot(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingProfile(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedAsOfSec, expectedAccountUin, expectedAccountConfigId]);

  const clock = useMemo(() => asOfSecToClock(targetDateKey, asOfSec), [targetDateKey, asOfSec]);
  const moment = useMemo(() => formatHomeMoment(asOfSec * 1000), [asOfSec]);
  const dateLabel = useMemo(() => formatBeijingDateLabel(targetDateKey), [targetDateKey]);
  const solarRing = useMemo(
    () => computeSolarRingGeometry(clock.hour, clock.minute, 120, 120, 96),
    [clock.hour, clock.minute],
  );
  const derived = useMemo(() => deriveConversationsAsOf(timeline, asOfSec), [timeline, asOfSec]);

  const activeDayConvs = useMemo(
    () => derived.conversations.filter((c) => c.dayMessageCount > 0).slice(0, 4),
    [derived.conversations],
  );

  const displayName =
    snapshot?.nick.value || user.displayName || user.username || user.identityValue;
  const displayAvatar = snapshot?.avatarUrl.value || user.avatarUrl || undefined;
  const displaySignature =
    snapshot?.signature.fidelity === 'exact'
      ? snapshot.signature.value
      : snapshot?.signature.fidelity === 'fallback'
        ? snapshot.signature.value
        : null;
  const fidelity: TimeMachineFidelity = snapshot?.fidelity ?? 'unavailable';

  return (
    <section className="weq-tm-home" aria-label="时光机主页">
      <div className="weq-tm-home-inner">
        <div className="weq-tm-home-moment">
          <span>{moment?.dateText ?? dateLabel.short}</span>
          <span className="weq-tm-dot" aria-hidden>
            ·
          </span>
          <span>{moment?.weekdayText ?? dateLabel.weekday}</span>
          {moment?.holiday ? (
            <>
              <span className="weq-tm-dot" aria-hidden>
                ·
              </span>
              <span className="weq-tm-home-holiday">{moment.holiday}</span>
            </>
          ) : null}
          <span className="weq-tm-dot" aria-hidden>
            ·
          </span>
          <span className="weq-tm-home-clock">
            <Clock size={12} aria-hidden />
            {clock.hhmm}
          </span>
        </div>

        <div className="weq-tm-home-orb-stage">
          <svg
            className="weq-tm-solar-ring"
            viewBox="0 0 240 240"
            width={220}
            height={220}
            aria-hidden
          >
            <circle cx="120" cy="120" r="96" className="weq-tm-solar-track" />
            <path d={solarRing.pathD} className="weq-tm-solar-arc" />
            <circle
              cx={solarRing.beadX}
              cy={solarRing.beadY}
              r="4.5"
              className="weq-tm-solar-bead"
            />
          </svg>
          <div className="weq-tm-home-avatar-wrap">
            <QqAvatar
              url={displayAvatar}
              uin={user.identityValue}
              size={112}
              className="weq-tm-home-avatar"
            />
          </div>
        </div>

        <div className="weq-tm-home-identity">
          <h1 className="weq-tm-home-greet">
            {historicalGreetWord(clock.hour)}，{displayName}
          </h1>

          {displaySignature ? (
            <p className="weq-tm-home-signature">「{displaySignature}」</p>
          ) : (
            <p className="weq-tm-home-signature is-empty">
              {loadingProfile ? '正在检索当时的历史资料…' : '未检索到当日个性签名记录'}
            </p>
          )}

          {!loadingProfile ? (
            <div
              className={`weq-tm-fidelity-pill is-${fidelity}`}
              title={snapshot?.note || fidelityLabel(fidelity)}
            >
              {fidelity === 'exact' ? (
                <CheckCircle2 size={12} aria-hidden />
              ) : (
                <Info size={12} aria-hidden />
              )}
              <span>{fidelityLabel(fidelity)}</span>
              {snapshot?.note ? (
                <span className="weq-tm-fidelity-note">· {snapshot.note}</span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="weq-tm-home-stats" role="region" aria-label="当日概览">
          <div className="weq-tm-stat-card">
            <span className="weq-tm-stat-label">截至 {clock.hhmm} 消息</span>
            <strong className="weq-tm-stat-value">
              {loadingTimeline ? '…' : derived.dayTotalMessages}
            </strong>
          </div>
          <div className="weq-tm-stat-card">
            <span className="weq-tm-stat-label">当日活跃会话</span>
            <strong className="weq-tm-stat-value">
              {loadingTimeline ? '…' : derived.dayActiveConversations}
            </strong>
          </div>
          <div className="weq-tm-stat-card">
            <span className="weq-tm-stat-label">全天本地消息</span>
            <strong className="weq-tm-stat-value">
              {loadingTimeline ? '…' : (timeline?.summary.totalMessages ?? 0)}
            </strong>
          </div>
        </div>

        {activeDayConvs.length > 0 ? (
          <div className="weq-tm-home-highlights">
            <div className="weq-tm-section-title">
              <Sparkles size={14} aria-hidden />
              <span>当日活跃对话</span>
            </div>
            <div className="weq-tm-home-conv-grid">
              {activeDayConvs.map((item) => {
                const key = `${item.kind}:${item.conv}`;
                return (
                  <button
                    key={key}
                    type="button"
                    className="weq-tm-home-conv-card"
                    onClick={() => {
                      if (onSelectConversationAndOpenChat) {
                        onSelectConversationAndOpenChat(key);
                      } else {
                        useTimeMachineStore.getState().setSelectedConvKey(key);
                        onNavigateView('messages');
                      }
                    }}
                  >
                    <QqAvatar
                      url={
                        item.avatarUrl ??
                        (item.kind === 'group' ? avatarFromGroupCode(item.conv, 100) : null)
                      }
                      uin={item.kind === 'c2c' ? item.uin || undefined : undefined}
                      size={36}
                    />
                    <div className="weq-tm-home-conv-meta">
                      <div className="weq-tm-home-conv-top">
                        <span className="weq-tm-home-conv-name">{item.name}</span>
                        <span className="weq-tm-home-conv-count">{item.dayMessageCount} 条</span>
                      </div>
                      <span className="weq-tm-home-conv-preview">
                        {item.lastPreviewText || '（无文字摘要）'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="weq-tm-home-actions">
          <button
            type="button"
            className="weq-tm-action-pill is-primary"
            onClick={() => onNavigateView('messages')}
          >
            <MessageSquare size={15} aria-hidden />
            <span>进入当时消息</span>
          </button>
          <button
            type="button"
            className="weq-tm-action-pill"
            onClick={() => onNavigateView('collections')}
          >
            <Bookmark size={15} aria-hidden />
            <span>查看当时收藏</span>
          </button>
          <button
            type="button"
            className="weq-tm-action-pill"
            onClick={() => onNavigateView('contacts')}
          >
            <Users size={15} aria-hidden />
            <span>联系人档案</span>
          </button>
          <button
            type="button"
            className="weq-tm-action-pill"
            onClick={() => onNavigateView('calendar')}
          >
            <CalendarDays size={15} aria-hidden />
            <span>切换其他日期</span>
          </button>
        </div>
      </div>
    </section>
  );
}
