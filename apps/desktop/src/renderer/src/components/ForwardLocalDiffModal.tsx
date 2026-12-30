import { useEffect, useState, type ReactElement } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { formatDateTime, unixDate } from '@weq/time';
import type {
  CompareForwardWithLocalResult,
  ForwardDiffReason,
  ForwardLocalDiffItem,
  ForwardSourceConvKind,
} from '@weq/service';
import { WindowSurface } from './WindowSurface';
import { QqMessageContent } from './QqMessageContent';

const REASON_LABELS: Record<ForwardDiffReason, string> = {
  text_mismatch: '正文不同',
  type_conflict: '消息类型不同',
  sender_conflict: '发送者信息不同',
};

export function forwardDiffReasonLabel(reason: ForwardDiffReason): string {
  return REASON_LABELS[reason];
}

export function forwardDiffRowBadgeLabel(diff: ForwardLocalDiffItem): string {
  const seq = diff.localMsgSeq && diff.localMsgSeq !== '0' ? `#${diff.localMsgSeq}` : '';
  return seq ? `与本地第 ${seq} 条记录存在差异` : '与本地记录存在差异';
}

export function forwardDiffLocalColumnTitle(diff: ForwardLocalDiffItem): string {
  return diff.comparedAgainst === 'recall-archive' ? '防撤回留存原稿' : '本地记录';
}

export function forwardSyntheticNotice(
  result: CompareForwardWithLocalResult | null | undefined,
): string | null {
  if (!result?.synthetic) return null;
  return result.syntheticLabel?.trim() || '疑似合成转发，无本地对应记录';
}

function formatSideTime(sendTime: string): string {
  const date = unixDate(sendTime);
  return date ? formatDateTime(date, 'second') : '';
}

export function ForwardLocalDiffModal({
  diffs,
  initialIndex = 0,
  sourceKind,
  sourceConvId,
  onJumpToLocal,
  onClose,
}: {
  diffs: readonly ForwardLocalDiffItem[];
  initialIndex?: number;
  sourceKind?: ForwardSourceConvKind;
  sourceConvId?: string;
  onJumpToLocal?: (anchor: { msgId: string; msgSeq: string }) => void;
  onClose: () => void;
}): ReactElement | null {
  const [index, setIndex] = useState(() =>
    Math.max(0, Math.min(initialIndex, Math.max(0, diffs.length - 1))),
  );

  useEffect(() => {
    setIndex(Math.max(0, Math.min(initialIndex, Math.max(0, diffs.length - 1))));
  }, [initialIndex, diffs.length]);

  const current = diffs[index];
  if (!current) return null;

  const localTitle = forwardDiffLocalColumnTitle(current);
  const forwardTime = formatSideTime(current.forwardSide.sendTime);
  const localTime = formatSideTime(current.localSide.sendTime);

  return (
    <WindowSurface
      mode="floating"
      centered
      resizeEdges
      width={740}
      title="本地记录差异比对"
      className="weq-forward-diff-modal"
      dismissOnOutside={false}
      onClose={onClose}
    >
      <div className="weq-forward-diff-layout">
        <header className="weq-forward-diff-header" data-window-drag-handle>
          <div className="weq-forward-diff-title-group">
            <strong>本地记录差异比对</strong>
            <span className="weq-forward-diff-counter weq-number">
              第 {index + 1} / {diffs.length} 处
            </span>
          </div>
          <div className="weq-forward-diff-header-actions">
            {diffs.length > 1 ? (
              <div className="weq-forward-diff-pager" role="group" aria-label="切换差异条目">
                <button
                  type="button"
                  className="weq-set-btn"
                  disabled={index <= 0}
                  aria-label="上一处差异"
                  onClick={() => setIndex((prev) => Math.max(0, prev - 1))}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                  <span>上一条</span>
                </button>
                <button
                  type="button"
                  className="weq-set-btn"
                  disabled={index >= diffs.length - 1}
                  aria-label="下一处差异"
                  onClick={() => setIndex((prev) => Math.min(diffs.length - 1, prev + 1))}
                >
                  <span>下一条</span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
            ) : null}
            <button
              type="button"
              className="icon-button"
              aria-label="关闭"
              title="关闭"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </div>
        </header>

        <div className="weq-forward-diff-body">
          <div className="weq-forward-diff-summary-row">
            <div className="weq-forward-diff-reasons" role="list" aria-label="差异项">
              {current.reasons.map((reason) => (
                <span key={reason} className="weq-forward-diff-chip" role="listitem">
                  {forwardDiffReasonLabel(reason)}
                </span>
              ))}
              {current.comparedAgainst === 'recall-archive' ? (
                <span className="weq-forward-diff-chip is-archive" role="listitem">
                  防撤回留存原稿
                </span>
              ) : null}
            </div>
            {onJumpToLocal && sourceKind && sourceConvId ? (
              <button
                type="button"
                className="weq-forward-source-btn is-jump"
                onClick={() =>
                  onJumpToLocal({
                    msgId: current.localMsgId,
                    msgSeq: current.localMsgSeq,
                  })
                }
              >
                <span>定位本地原消息</span>
                <ArrowUpRight size={13} strokeWidth={1.9} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <p className="weq-forward-diff-summary-text">{current.summary}</p>
          <p className="weq-forward-diff-note">
            以下仅客观并排展示转发快照与本地记录的内容差异，供核对参考。
          </p>

          <div className="weq-forward-diff-columns">
            <section className="weq-forward-diff-pane" aria-label="转发快照">
              <header className="weq-forward-diff-pane-head">
                <span className="weq-forward-diff-pane-title">转发快照</span>
                <span className="weq-forward-diff-pane-meta">
                  {current.forwardSide.senderName || '未知发送者'}
                  {forwardTime ? ` · ${forwardTime}` : ''}
                  {current.forwardSide.msgSeq && current.forwardSide.msgSeq !== '0'
                    ? ` · #${current.forwardSide.msgSeq}`
                    : ''}
                </span>
              </header>
              <div className="weq-forward-diff-pane-content">
                {current.forwardSide.elements.length > 0 ? (
                  <QqMessageContent
                    elements={current.forwardSide.elements}
                    sendTimeMs={unixDate(current.forwardSide.sendTime)?.getTime() ?? 0}
                    msgId={current.forwardSide.msgId || `diff-fwd-${current.recordIndex}`}
                    msgSeq={current.forwardSide.msgSeq}
                    isSender={false}
                    conversation={{ id: '' }}
                    preserveOrder
                  />
                ) : (
                  <div className="weq-forward-diff-fallback">
                    {current.forwardSide.normalizedText || '（无文本内容）'}
                  </div>
                )}
              </div>
            </section>

            <section className="weq-forward-diff-pane" aria-label={localTitle}>
              <header className="weq-forward-diff-pane-head">
                <span className="weq-forward-diff-pane-title">{localTitle}</span>
                <span className="weq-forward-diff-pane-meta">
                  {current.localSide.senderName || '未知发送者'}
                  {localTime ? ` · ${localTime}` : ''}
                  {current.localMsgSeq && current.localMsgSeq !== '0'
                    ? ` · #${current.localMsgSeq}`
                    : ''}
                </span>
              </header>
              <div className="weq-forward-diff-pane-content">
                {current.localSide.elements.length > 0 ? (
                  <QqMessageContent
                    elements={current.localSide.elements}
                    sendTimeMs={unixDate(current.localSide.sendTime)?.getTime() ?? 0}
                    msgId={current.localMsgId || `diff-local-${current.recordIndex}`}
                    msgSeq={current.localMsgSeq}
                    isSender={false}
                    conversation={{ id: sourceConvId || '' }}
                    preserveOrder
                  />
                ) : (
                  <div className="weq-forward-diff-fallback">
                    {current.localSide.normalizedText || '（无文本内容）'}
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      </div>
    </WindowSurface>
  );
}
