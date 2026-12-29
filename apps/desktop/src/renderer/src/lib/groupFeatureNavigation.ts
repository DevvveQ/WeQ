import { createContext } from 'react';
import type { GroupResourceRequest } from '../hooks/useGroupResourceWindows';

export interface GroupEssenceTarget {
  groupCode: string;
  seq?: string;
}

export interface GroupNoticeCardTarget {
  groupCode: string;
  noticeId: string;
}

/**
 * 群功能域统一导航契约：
 * 统一承载群资源（相册/文件/幸运字符）、群精华、群打卡、群公告与群通知跳转，
 * 避免按调用来源拆出重复的 Context 嵌套。
 */
export interface GroupFeatureNavigation {
  openResource?: (request: GroupResourceRequest) => boolean;
  openEssence?: (target: GroupEssenceTarget, anchor: HTMLElement) => boolean;
  openSign?: (groupCode: string, anchor: HTMLElement) => boolean;
  openNotice?: (target: GroupNoticeCardTarget, anchor: HTMLElement) => void;
  openNotifications?: () => boolean;
}

export const GroupFeatureNavigationContext = createContext<GroupFeatureNavigation | null>(null);
