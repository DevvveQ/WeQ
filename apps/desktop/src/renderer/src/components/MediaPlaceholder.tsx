import { ChevronRight, CloudOff, ImageDown, ImageOff, RotateCw, ShieldAlert } from 'lucide-react';
import {
  describeMediaPlaceholder,
  type MediaPlaceholderCopyInput,
} from './MediaPlaceholder.shared';
import '../styles/chat-image-preview.css';

export type { MediaPlaceholderCopy, MediaPlaceholderCopyInput } from './MediaPlaceholder.shared';

export function MediaPlaceholderBody({
  state,
  reason,
  label = '图片',
  fileSize,
  expired = false,
  interactive = true,
  hint,
}: MediaPlaceholderCopyInput) {
  const copy = describeMediaPlaceholder({
    state,
    reason,
    label,
    fileSize,
    expired,
    interactive,
    hint,
  });
  const Icon =
    state === 'deferred'
      ? ImageDown
      : state === 'offline'
        ? CloudOff
        : state === 'unsafe-preview'
          ? ShieldAlert
          : ImageOff;

  return (
    <span className="weq-mp-inner">
      <span className="weq-mp-badge" aria-hidden>
        <Icon className="weq-mp-icon" size={16} strokeWidth={1.75} aria-hidden />
      </span>
      <span className="weq-mp-body">
        <span className="weq-mp-title">{copy.title}</span>
        {copy.action ? (
          <span className="weq-mp-action-row">
            <span className="weq-image-placeholder-hint" aria-hidden>
              {copy.action}
              {copy.actionMeta ? <span className="weq-mp-meta">{copy.actionMeta}</span> : null}
            </span>
            {copy.affordance === 'chevron' ? (
              <ChevronRight
                className="weq-mp-affordance weq-mp-affordance-chevron"
                size={12}
                strokeWidth={2.2}
                aria-hidden
              />
            ) : copy.affordance === 'retry' ? (
              <RotateCw
                className="weq-mp-affordance weq-mp-affordance-retry"
                size={11}
                strokeWidth={2.1}
                aria-hidden
              />
            ) : null}
          </span>
        ) : null}
      </span>
    </span>
  );
}
