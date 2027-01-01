import type { MainView } from '../im-template/template/types';

export const FEATURE_EXPERIENCE_VIEWS = ['star-orbit', 'meme-museum', 'on-this-day'] as const;
export type FeatureExperienceViewId = (typeof FEATURE_EXPERIENCE_VIEWS)[number];

/** 跨模块轻跳转目标：支持一级主视图及聚合页内直达子模块别名。 */
export type MainViewNavigationTarget =
  | MainView
  | FeatureExperienceViewId
  | 'group-intersection'
  | 'annual';

export function isFeatureExperienceView(view: string): view is FeatureExperienceViewId {
  return (FEATURE_EXPERIENCE_VIEWS as readonly string[]).includes(view);
}

/** 跨独立视图/主页胶囊/群交集顶栏轻跳转事件名，避免跨模块硬依赖 MainView 内部状态。 */
export const MAIN_VIEW_NAVIGATE_EVENT = 'weq:navigate-view';

export function requestMainViewNavigation(view: MainViewNavigationTarget): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ view: MainViewNavigationTarget }>(MAIN_VIEW_NAVIGATE_EVENT, {
      detail: { view },
    }),
  );
}

export interface FeatureMessageLocateTarget {
  kind: 'group' | 'c2c';
  /** 群号（groupCode）或好友 uid */
  conv: string;
  msgSeq?: string;
  msgId?: string;
  /** 可选时间戳（秒或毫秒），供辅助定位参考 */
  sendTime?: number;
}

export interface FeatureGapPreviewTarget {
  kind: 'group' | 'c2c';
  /** 群号（groupCode）或好友 uid */
  conv: string;
  /** 可选会话显示名（用于预览标题兜底） */
  title?: string;
  /** 可选锚点消息序号，提供时自动拉取该序号前后文并聚焦 */
  msgSeq?: string;
  /** 可选锚点消息 ID，用于弹窗内自动高亮与滚动居中 */
  msgId?: string;
  /** 可选按发送者 uid / uin 过滤 */
  senderUid?: string;
  senderUin?: string;
}

export interface FeatureExperienceViewProps {
  /** 切换到消息视图并定位到原消息（若无 msgSeq/msgId 则直接打开对应会话） */
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  /** 打开只读聊天预览弹窗（复用 GapMessagesModal 渲染管线） */
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  /** 直接打开指定会话 */
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
  /** 切换主视图 */
  onNavigateView?: (view: MainView) => void;
}
