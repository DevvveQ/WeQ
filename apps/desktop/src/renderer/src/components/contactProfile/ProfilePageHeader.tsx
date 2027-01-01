import type { ReactNode } from 'react';
import { ChevronLeft, RefreshCw } from 'lucide-react';
import { useMobileWebLayout } from '../../hooks/useMobileWebViewport';
import type { ConversationSettingsRequest } from '../../lib/conversationSettingsNavigation';
import { ProfileConversationSettingsButton } from '../ConversationSettingsButton';

/**
 * 资料页页头契约（联系人与群共用）：
 *
 * ```tsx
 * <ProfilePageHeader
 *   title="联系人资料"          // 页面标题，15px 600，只在工具条出现一次
 *   onClose={...}               // 单栏模式左侧返回按钮使用；桌面端不渲染关闭按钮，由 Esc 关闭
 *   identity={<ContactIdentity person={person} pendant />}   // 身份区（头像/标题/副标题/编号）
 *   actions={<ContactActions ... />}                         // 主操作 + 次操作
 * />
 * ```
 *
 * 约定：
 * - 工具条在桌面端只放「标题 + 刷新/设置」，单栏模式在左侧补一枚返回箭头（与会话页一致），不放导航或第二套目录；章节标题由 ProfileWorkspace 输出。
 * - 默认纵向布局；联系人使用 split，将名片身份正文与操作区分列。
 * - 两者都在页头，不随正文滚动；联系人长身份内容可在页头内滚动。
 * - 身份正文由传入组件决定，外壳不重复输出字段。
 * - 窄屏 padding 降为 12/14，操作行允许换行，不隐藏任何主操作。
 */
export function ProfilePageHeader({
  title,
  identity,
  actions,
  onRefresh,
  refreshing = false,
  refreshDisabled = false,
  refreshLabel = '刷新资料',
  refreshTitle,
  onClose,
  closeLabel = '关闭资料',
  layout = 'stacked',
  conversationSettings,
}: {
  title: string;
  identity: ReactNode;
  actions?: ReactNode;
  onRefresh?: () => void;
  refreshing?: boolean;
  refreshDisabled?: boolean;
  refreshLabel?: string;
  refreshTitle?: string;
  onClose: () => void;
  closeLabel?: string;
  layout?: 'stacked' | 'split';
  conversationSettings?: ConversationSettingsRequest;
}) {
  const singleColumn = useMobileWebLayout();
  return (
    <>
      {/* 用 header 而不是 div：surfaceEscape 把 header 视为「页头 chrome」，
          打开页面时焦点交给面板容器，不会给页头图标按钮画上焦点框。 */}
      <header className="weq-profile-page-toolbar">
        {singleColumn ? (
          <button
            type="button"
            className="weq-profile-page-back"
            aria-label={closeLabel}
            title="返回"
            onClick={onClose}
          >
            <ChevronLeft size={22} aria-hidden />
          </button>
        ) : null}
        <strong>{title}</strong>
        {onRefresh ? (
          <button
            type="button"
            className="weq-profile-page-refresh"
            aria-label={refreshLabel}
            title={refreshTitle ?? refreshLabel}
            disabled={refreshing || refreshDisabled}
            aria-busy={refreshing || undefined}
            onClick={onRefresh}
          >
            <RefreshCw size={16} className={refreshing ? 'weq-spin' : undefined} aria-hidden />
          </button>
        ) : null}
        {conversationSettings ? (
          <ProfileConversationSettingsButton request={conversationSettings} />
        ) : null}
      </header>
      <header
        className={`weq-profile-page-header${layout === 'split' ? ' weq-profile-page-header--split' : ''}`}
      >
        {layout === 'split' ? (
          <>
            <div className="weq-profile-page-identity">{identity}</div>
            {actions ? <div className="weq-profile-page-actions">{actions}</div> : null}
          </>
        ) : (
          <>
            {identity}
            {actions}
          </>
        )}
      </header>
    </>
  );
}
