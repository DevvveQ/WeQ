import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useAppLock } from '../../state/lock';
import { Modal } from '../Dialog';
import { PanelLoading } from '../LoadingIndicator';
import '../../styles/call.css';
import '../../styles/group-call.css';

export function CallWindowLoading({
  popup,
  inline,
  onClose,
  title,
  width,
  className,
}: {
  popup: Window | null;
  inline: boolean;
  onClose?: () => void;
  title: string;
  width: number | string;
  className: string;
}) {
  const locked = useAppLock((state) => state.locked);
  if (popup && !popup.closed)
    return createPortal(
      locked ? (
        <div className="weq-call-locked" role="status">
          应用已锁定
        </div>
      ) : (
        <div className="weq-call-backdrop">
          <PanelLoading />
        </div>
      ),
      popup.document.body,
    );
  return inline && !locked ? (
    <Modal
      title={title}
      width={width}
      className={className}
      centered
      dismissOnOutside={false}
      onClose={onClose}
    >
      <div className="weq-call-loading-inline">
        {onClose ? (
          <div className="weq-call-inline-chrome">
            <span />
            <button
              type="button"
              className="weq-call-inline-close"
              onClick={onClose}
              title="关闭"
              aria-label="关闭通话"
            >
              <X size={16} aria-hidden />
            </button>
          </div>
        ) : null}
        <PanelLoading />
      </div>
    </Modal>
  ) : null;
}
