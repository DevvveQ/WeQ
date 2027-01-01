import type { ReactNode } from 'react';
import { FEATURE_ICONS } from '../lib/featureIcons.shared';
import '../styles/message-selection-toolbar.css';

export function MessageImageProgress({ percent }: { percent: number }) {
  return (
    <span className="weq-message-image-progress weq-number" aria-hidden="true">
      {percent}%
    </span>
  );
}

/** 会话、消息与资源共用多选计数和操作栏外壳，具体动作由宿主提供。 */
export function MessageSelectionBar({
  count,
  detail,
  children,
  unit = '条',
  subject = '消息',
  onOpenChatTheater,
  chatTheaterDisabled = false,
  chatTheaterTitle,
}: {
  count: number;
  detail?: ReactNode;
  children?: ReactNode;
  unit?: string;
  subject?: string;
  /** 可选：直接以当前多选消息开启「实况剧场」回放。 */
  onOpenChatTheater?: () => void;
  chatTheaterDisabled?: boolean;
  chatTheaterTitle?: string;
}) {
  return (
    <div className="selection-bar" role="toolbar" aria-label={`${subject}多选操作`}>
      <div
        className="selection-bar-info"
        aria-label={`已选 ${count} ${unit}${subject}`}
        aria-live="polite"
      >
        <span className="selection-bar-count">
          <span className="weq-number weq-number-inherit">{count}</span>
        </span>
        <span className="selection-bar-label">{unit}已选</span>
        {detail}
      </div>
      <div className="selection-bar-actions">
        {onOpenChatTheater ? (
          <button
            type="button"
            className="selection-action"
            aria-label="实况剧场"
            title={chatTheaterTitle || '实况剧场：回放所选消息'}
            disabled={chatTheaterDisabled || count === 0}
            onClick={onOpenChatTheater}
          >
            <FEATURE_ICONS.chatTheater size={17} />
          </button>
        ) : null}
        {children}
      </div>
    </div>
  );
}
