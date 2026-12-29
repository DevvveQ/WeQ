import { createContext } from 'react';

export interface GrayTipEssenceTarget {
  groupCode: string;
  seq?: string;
}

export interface GrayTipMutualMarkTarget {
  uin: string;
  name?: string;
  markId?: string;
}

export interface GrayTipLinkNavigation {
  openGroupEssence?: (target: GrayTipEssenceTarget, anchor: HTMLElement) => boolean;
  openGroupSign?: (groupCode: string, anchor: HTMLElement) => boolean;
  openGroupNotifications?: () => boolean;
  openMutualMark?: (target: GrayTipMutualMarkTarget) => boolean;
}

export const GrayTipLinkNavigationContext = createContext<GrayTipLinkNavigation | null>(null);
