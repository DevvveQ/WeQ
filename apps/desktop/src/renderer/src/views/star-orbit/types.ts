import type { MainView } from '../../im-template/template/types';

/** 与 `FeatureExperiencesHost.shared.ts` 保持结构一致的定位目标。 */
export interface StarOrbitLocateTarget {
  kind: 'group' | 'c2c';
  /** 群号 groupCode 或好友 uid。 */
  conv: string;
  msgSeq?: string;
  msgId?: string;
  sendTime?: number;
}

/** 与 `FeatureExperiencesHost.shared.ts` 保持结构一致的只读预览目标。 */
export interface StarOrbitGapPreviewTarget {
  kind: 'group' | 'c2c';
  conv: string;
  title?: string;
  msgSeq?: string;
  msgId?: string;
  senderUid?: string;
  senderUin?: string;
}

/** 兼容合回前后 `MainView` 的联合类型（保证逆变回调严格可赋值）。 */
export type StarOrbitNavigableView = MainView | 'star-orbit' | 'meme-museum' | 'on-this-day';

/**
 * 与 `FeatureExperienceViewProps` 完全对齐的独立页 Props 契约。
 * 所有回调均为可选，宿主运行时全部传入；未传时视图内部提供安全兜底。
 */
export interface StarOrbitViewProps {
  onLocateMessage?: (target: StarOrbitLocateTarget) => void;
  onOpenGapPreview?: (target: StarOrbitGapPreviewTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
  onNavigateView?: (view: StarOrbitNavigableView) => void;
}

export type StarOrbitFilterKind = 'all' | 'c2c' | 'group';

export type StarOrbitPlaybackSpeed = 0.5 | 1 | 2 | 4;

export interface StarOrbitRecordingOverlay {
  active: boolean;
  title: string;
  monthLabel: string;
  statsLine: string;
  progress: number;
}
