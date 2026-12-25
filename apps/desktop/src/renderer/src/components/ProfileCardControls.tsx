import { Maximize2, RefreshCw, X } from 'lucide-react';
import '../styles/contact-card.css';

/** 联系人与群快速名片共用右上角操作，避免旧弹窗按钮样式相互覆盖。 */
export function ProfileCardControls({
  onRefresh,
  refreshing = false,
  refreshDisabled = false,
  refreshLabel = '刷新资料',
  refreshTitle,
  onExpand,
  onClose,
  expandLabel = '打开完整资料页',
  closeLabel = '关闭',
}: {
  onRefresh?: () => void;
  refreshing?: boolean;
  refreshDisabled?: boolean;
  refreshLabel?: string;
  refreshTitle?: string;
  onExpand?: () => void;
  onClose: () => void;
  expandLabel?: string;
  closeLabel?: string;
}) {
  return (
    <header className="weq-profile-card-controls">
      {onRefresh ? (
        <button
          type="button"
          title={refreshTitle ?? refreshLabel}
          aria-label={refreshLabel}
          disabled={refreshing || refreshDisabled}
          aria-busy={refreshing || undefined}
          onClick={onRefresh}
        >
          <RefreshCw size={16} className={refreshing ? 'weq-spin' : undefined} aria-hidden />
        </button>
      ) : null}
      {onExpand ? (
        <button type="button" title={expandLabel} aria-label={expandLabel} onClick={onExpand}>
          <Maximize2 size={16} aria-hidden />
        </button>
      ) : null}
      <button type="button" title={closeLabel} aria-label={closeLabel} onClick={onClose}>
        <X size={16} aria-hidden />
      </button>
    </header>
  );
}
