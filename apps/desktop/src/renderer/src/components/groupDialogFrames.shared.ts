import type { GroupFeaturePresentation } from './GroupFeatureSurface';

/**
 * 群功能弹窗外壳的单源定义（正式组件与 `lazyMainPanels` 加载占位共用）。
 *
 * - `GROUP_FEATURE_FRAMES`：走 `GroupFeatureSurface`（`sidecar` / `popover`）的三项群资料子面板。
 * - `GROUP_LEFT_MEMBERS_FRAME`：走 `OverlayLayer`（`popover`）的已退群成员小浮窗。
 * - `GROUP_EVENTS_FRAME`：走 `OverlayLayer`（`modal`）的群聊事件弹窗（样式外壳见 `group-events-frame.css`）。
 */
export const GROUP_FEATURE_FRAMES = {
  announcements: {
    title: '群公告',
    frameClass: 'group-announcements-dialog',
    layerClass: (_presentation?: GroupFeaturePresentation) =>
      'modal-scrim group-announcements-scrim' as string | undefined,
    role: (_embedded?: boolean) => 'region' as 'region' | 'dialog' | undefined,
    ariaLabel: (groupName: string) => `${groupName}的群公告` as string | undefined,
    closeTitle: '关闭',
    closeLabel: '关闭群公告',
  },
  essence: {
    title: '群精华',
    frameClass: 'group-essence-dialog',
    layerClass: (_presentation?: GroupFeaturePresentation) =>
      'modal-scrim group-essence-scrim' as string | undefined,
    role: (embedded?: boolean) =>
      (embedded ? 'region' : 'dialog') as 'region' | 'dialog' | undefined,
    ariaLabel: (_groupName: string) => undefined as string | undefined,
    closeTitle: '关闭群精华',
    closeLabel: '关闭群精华',
  },
  sign: {
    title: '群打卡',
    frameClass: 'weq-group-sign-page',
    layerClass: (presentation?: GroupFeaturePresentation) =>
      presentation === 'popover' ? 'weq-group-sign-layer' : undefined,
    role: (_embedded?: boolean) => undefined as 'region' | 'dialog' | undefined,
    ariaLabel: (_groupName: string) => '群打卡' as string | undefined,
    closeTitle: '关闭群打卡',
    closeLabel: '关闭群打卡',
  },
} as const;

export const GROUP_LEFT_MEMBERS_FRAME = {
  title: '已退群成员',
  presentation: 'popover',
  frameClass: 'group-info-detail-dialog weq-group-left-members',
  layerClass: 'modal-scrim group-info-detail-scrim weq-group-left-members-layer',
  closeTitle: '关闭',
  closeLabel: '关闭已退群成员',
} as const;

export const GROUP_EVENTS_FRAME = {
  title: '群聊事件',
  presentation: 'modal',
  frameClass: 'weq-group-events',
  layerClass: 'modal-scrim weq-group-events-scrim',
  ariaLabel: (groupName: string) => `群聊事件：${groupName}`,
  closeTitle: '关闭',
  closeLabel: '关闭',
} as const;
