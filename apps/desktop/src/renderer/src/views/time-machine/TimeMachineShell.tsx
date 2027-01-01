import { useEffect, useState, type ReactNode } from 'react';
import type { MessageRenderer } from '../../im-template/template/messageRenderers';
import type { Contact, GroupMember, MainView, User } from '../../im-template/template/types';
import type { SenderProfile } from '../../lib/messageSender';
import {
  isTimeMachineAllowedView,
  useTimeMachineStore,
  type TimeMachineView,
} from '../../state/timeMachine';
import { TimeMachineBanner } from './TimeMachineBanner';
import { TimeMachineChatView } from './TimeMachineChatView';
import { TimeMachineCollectionsView } from './TimeMachineCollectionsView';
import { TimeMachineContactsView } from './TimeMachineContactsView';
import { TimeMachineHomeView } from './TimeMachineHomeView';
import { TimeMachineQzoneView } from './TimeMachineQzoneView';
import { fetchTimeMachineDayTimeline } from './timeMachineApi';
import type { TimeMachineAccountBinding, TimeMachineDayTimeline } from './types';
import './time-machine.css';

export interface TimeMachineShellProps {
  /** 当前主导航激活视图，受时光机收敛为 6 个可时间旅行视图。 */
  view: MainView;
  onNavigateView: (view: MainView) => void;
  user: User;
  binding?: TimeMachineAccountBinding | null;
  /** 隐藏/已删除会话过滤列表（透传给 getDayTimeline，与正常视图口径一致）。 */
  hiddenConvs?: string[];
  deletedConvs?: string[];
  /** 可选复用 WeQ 主聊天区消息体渲染器（图片/表情/引用/语音/卡片）。 */
  renderers?: MessageRenderer[];
  profileByUid?: ReadonlyMap<string, SenderProfile>;
  botUids?: Set<string>;
  groupMembers?: (groupCode: string) => ReadonlyMap<string, GroupMember>;
  contacts?: readonly Contact[];
  /** 时光机内切到「时光日历」时复用同一份日历页，方便跳转至另一个历史日期。 */
  renderCalendarView?: () => ReactNode;
  /** 是否在顶部内嵌 TimeMachineBanner（若外层跨窗口渲染了独立 Banner，可设 false）。 */
  showBanner?: boolean;
}

/**
 * 全局「时光机」主工作区外壳：
 * - 统一拉取并缓存当前 `targetDateKey` 的 24 小时时间轴（`getDayTimeline`）
 * - 将同一份内存时间轴分发给顶部 `TimeMachineBanner`、`TimeMachineHomeView`、`TimeMachineChatView` 与 `TimeMachineContactsView`
 * - 严格路由至 6 个可时间旅行视图（主页 / 消息 / 收藏 / 空间 / 联系人 / 时光日历），杜绝访问任何写操作或实时工具页
 */
export function TimeMachineShell({
  view,
  onNavigateView,
  user,
  binding,
  hiddenConvs,
  deletedConvs,
  renderers,
  profileByUid,
  botUids,
  groupMembers,
  contacts,
  renderCalendarView,
  showBanner = true,
}: TimeMachineShellProps) {
  const active = useTimeMachineStore((s) => s.active);
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const setSelectedConvKey = useTimeMachineStore((s) => s.setSelectedConvKey);

  const [timeline, setTimeline] = useState<TimeMachineDayTimeline | null>(null);
  const [loadingTimeline, setLoadingTimeline] = useState(false);

  // 若当前视图不在允许集合中，自动收敛至消息视图
  const resolvedView: TimeMachineView = isTimeMachineAllowedView(view) ? view : 'messages';
  useEffect(() => {
    if (active && !isTimeMachineAllowedView(view)) {
      onNavigateView('messages');
    }
  }, [active, view, onNavigateView]);

  const hiddenKey = hiddenConvs?.join(',') ?? '';
  const deletedKey = deletedConvs?.join(',') ?? '';
  const expectedAccountUin = binding?.expectedAccountUin;
  const expectedAccountConfigId = binding?.expectedAccountConfigId;

  // 按目标北京日期拉取一次当日 24h 时间轴，供整日拖动与回放在纯内存中实时重排
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setLoadingTimeline(true);
    void fetchTimeMachineDayTimeline({
      dateKey: targetDateKey,
      includeDataline: true,
      hiddenConvs: hiddenKey ? hiddenKey.split(',') : undefined,
      deletedConvs: deletedKey ? deletedKey.split(',') : undefined,
      expectedAccountUin,
      expectedAccountConfigId,
    })
      .then((res) => {
        if (!cancelled) setTimeline(res);
      })
      .catch(() => {
        if (!cancelled) setTimeline(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingTimeline(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, targetDateKey, hiddenKey, deletedKey, expectedAccountUin, expectedAccountConfigId]);

  if (!active) return null;

  return (
    <div className="weq-tm-shell" data-time-machine-view={resolvedView}>
      {showBanner ? (
        <TimeMachineBanner
          events={timeline?.events ?? []}
          quarterHourCounts={timeline?.summary.quarterHourCounts}
          loadingTimeline={loadingTimeline}
          totalDayEventCount={timeline?.summary.totalMessages}
        />
      ) : null}

      <div className="weq-tm-stage">
        {resolvedView === 'home' ? (
          <TimeMachineHomeView
            user={user}
            binding={binding}
            timeline={timeline}
            loadingTimeline={loadingTimeline}
            onNavigateView={onNavigateView}
            onSelectConversationAndOpenChat={(convKey) => {
              setSelectedConvKey(convKey);
              onNavigateView('messages');
            }}
          />
        ) : resolvedView === 'collections' ? (
          <TimeMachineCollectionsView binding={binding} />
        ) : resolvedView === 'qzone' ? (
          <TimeMachineQzoneView binding={binding} />
        ) : resolvedView === 'contacts' ? (
          <TimeMachineContactsView binding={binding} contacts={contacts} timeline={timeline} />
        ) : resolvedView === 'calendar' && renderCalendarView ? (
          <div className="weq-tm-calendar-host">{renderCalendarView()}</div>
        ) : (
          <TimeMachineChatView
            user={user}
            binding={binding}
            timeline={timeline}
            loadingTimeline={loadingTimeline}
            renderers={renderers}
            profileByUid={profileByUid}
            botUids={botUids}
            groupMembers={groupMembers}
          />
        )}
      </div>
    </div>
  );
}
