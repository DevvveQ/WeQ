/**
 * 连续灰条折叠／展开控制行 —— 保持原生居中灰条风格（无胶囊、无底色、无描边、无竖线）。
 */

import type { MouseEvent as ReactMouseEvent } from 'react';
import { MessageSelectionMark } from './MessageSelectionMark';
import type { FoldSelectionState, GrayTipFoldGroup } from '../im-template/template/grayTipFold';
import '../styles/gray-tip-message.css';

export function GrayTipFoldRow({
  mode,
  group,
  selectionMode = false,
  selectionState = 'none',
  selectedCount = 0,
  forImage = false,
  onExpand,
  onCollapse,
  onToggleSelect,
  onContextMenu,
}: {
  mode: 'collapsed' | 'header' | 'footer';
  group: GrayTipFoldGroup;
  selectionMode?: boolean;
  selectionState?: FoldSelectionState;
  selectedCount?: number;
  forImage?: boolean;
  onExpand?: (groupId: string) => void;
  onCollapse?: (groupId: string) => void;
  onToggleSelect?: (group: GrayTipFoldGroup, event?: ReactMouseEvent) => void;
  onContextMenu?: (event: ReactMouseEvent, group: GrayTipFoldGroup) => void;
}) {
  if (mode === 'collapsed') {
    const selected = selectionMode && selectionState === 'all';
    const indeterminate = selectionMode && selectionState === 'partial';
    const rowId = group.id;
    return (
      <div
        className={[
          'weq-system-message-row',
          'weq-graytip-fold-row',
          !forImage ? 'weq-message-selectable' : '',
          !forImage && selectionMode ? 'selection-mode' : '',
          !forImage && selected ? 'is-selected' : '',
          !forImage && indeterminate ? 'is-indeterminate' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        data-message-id={forImage ? undefined : rowId}
        data-weq-fold-id={rowId}
        data-weq-fold-role="collapsed"
        data-weq-select-id={!forImage && selectionMode ? rowId : undefined}
        data-weq-selection-id={!forImage && selectionMode ? rowId : undefined}
        data-weq-touch-context={!forImage && onContextMenu && !selectionMode ? '' : undefined}
        tabIndex={forImage ? undefined : selectionMode ? 0 : -1}
        aria-expanded={forImage ? undefined : false}
        aria-label={forImage ? undefined : `${group.summary.text}，已折叠`}
        onContextMenu={
          !forImage && onContextMenu ? (event) => onContextMenu(event, group) : undefined
        }
        onClickCapture={
          !forImage && selectionMode && onToggleSelect
            ? (event) => {
                if ((event.target as Element | null)?.closest?.('[data-weq-fold-toggle]')) return;
                event.preventDefault();
                event.stopPropagation();
                onToggleSelect(group, event);
              }
            : undefined
        }
        onClick={
          !forImage && !selectionMode && onExpand
            ? (event) => {
                if ((event.target as Element | null)?.closest?.('button')) return;
                onExpand(group.id);
              }
            : undefined
        }
      >
        {!forImage && selectionMode ? (
          <MessageSelectionMark selected={selected} indeterminate={indeterminate} />
        ) : null}
        <div className="weq-graytip text-center text-xs py-2 weq-graytip-fold-line">
          <span>{group.summary.text}</span>
          {indeterminate && selectedCount > 0 ? (
            <span className="weq-graytip-fold-count">
              （已选 {selectedCount}/{group.members.length}）
            </span>
          ) : null}
          {!forImage && onExpand ? (
            <button
              type="button"
              className="weq-graytip-message-link weq-graytip-fold-action"
              data-weq-fold-toggle=""
              aria-expanded={false}
              aria-label={`展开 ${group.members.length} 条系统提示`}
              onClick={(event) => {
                event.stopPropagation();
                onExpand(group.id);
              }}
            >
              展开
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const rowId = `${group.id}:${mode}`;
  return (
    <div
      className="weq-system-message-row weq-graytip-fold-row"
      data-message-id={rowId}
      data-weq-fold-id={group.id}
      data-weq-fold-role={mode}
      tabIndex={-1}
      onContextMenu={onContextMenu ? (event) => onContextMenu(event, group) : undefined}
    >
      <div className="weq-graytip text-center text-xs py-2 weq-graytip-fold-line">
        {mode === 'header' ? <span>已展开 {group.members.length} 条提示</span> : null}
        {onCollapse ? (
          <button
            type="button"
            className="weq-graytip-message-link weq-graytip-fold-action"
            data-weq-fold-toggle=""
            aria-expanded={true}
            aria-label={`收起 ${group.members.length} 条系统提示`}
            onClick={(event) => {
              event.stopPropagation();
              onCollapse(group.id);
            }}
          >
            收起
          </button>
        ) : null}
      </div>
    </div>
  );
}
