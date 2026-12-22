/**
 * 连续灰条折叠／展开控制行 —— 保持原生居中灰条风格（无胶囊、无底色、无描边、无竖线）。
 */

import { type MouseEvent as ReactMouseEvent, useContext } from 'react';
import { MessageSelectionMark } from './MessageSelectionMark';
import { FaceEmoji } from './FaceEmoji';
import { GrayTipPerson } from './GrayTipPerson';
import { ReplyJumpContext } from '../state/messageContext';
import type {
  FoldSelectionState,
  FoldSummaryPart,
  GrayTipFoldGroup,
} from '../im-template/template/grayTipFold';
import type { Conversation, User } from '../im-template/template/types';
import '../styles/gray-tip-message.css';

function renderSummaryParts(
  parts: readonly FoldSummaryPart[],
  options: {
    interactive: boolean;
    conversation?: Conversation;
    user?: User;
    jumpToMessage: (target: { seq: string }) => void;
  },
) {
  const { interactive, conversation, user, jumpToMessage } = options;
  const occurrences = new Map<string, number>();
  const nextKey = (base: string) => {
    const count = occurrences.get(base) ?? 0;
    occurrences.set(base, count + 1);
    return `${base}:${count}`;
  };
  return parts.map((part) => {
    switch (part.kind) {
      case 'text':
        return <span key={nextKey(`t:${part.text}`)}>{part.text}</span>;
      case 'person':
        if (interactive && (part.identities.length > 0 || part.isSelf)) {
          return (
            <span
              key={nextKey(`p:${part.name}:${part.identities.join(',')}`)}
              className="weq-graytip-fold-person"
              data-weq-fold-inner-action=""
              onClick={(event) => event.stopPropagation()}
            >
              <GrayTipPerson
                identities={part.identities}
                name={part.name}
                conversation={conversation}
                user={user}
              />
            </span>
          );
        }
        return (
          <span key={nextKey(`ps:${part.name}`)} className="weq-graytip-accent">
            {part.name}
          </span>
        );
      case 'messageLink':
        if (interactive) {
          return (
            <button
              key={nextKey(`l:${part.targetSeq}:${part.label}`)}
              type="button"
              className="weq-graytip-accent weq-graytip-message-link"
              data-weq-fold-inner-action=""
              title="跳转到原消息"
              onClick={(event) => {
                event.stopPropagation();
                jumpToMessage({ seq: part.targetSeq });
              }}
            >
              {part.label}
            </button>
          );
        }
        return (
          <span key={nextKey(`ls:${part.targetSeq}:${part.label}`)} className="weq-graytip-accent">
            {part.label}
          </span>
        );
      case 'face':
        if (part.faceId !== undefined) {
          return (
            <FaceEmoji
              key={nextKey(`f:${part.key}`)}
              element={{
                faceId: part.faceId,
                ...(part.emojiType !== undefined ? { emojiType: part.emojiType } : {}),
              }}
              size="1.15em"
              animateInline={false}
              fallbackText={part.label}
              className="inline-block align-middle weq-graytip-fold-face"
            />
          );
        }
        if (part.unicode) {
          return (
            <span
              key={nextKey(`fu:${part.key}`)}
              className="face-emoji-unicode weq-graytip-fold-unicode"
              role="img"
              aria-label={part.label}
            >
              {part.unicode}
            </span>
          );
        }
        return <span key={nextKey(`ft:${part.key}`)}>{part.label}</span>;
      default:
        return null;
    }
  });
}

export function GrayTipFoldRow({
  mode,
  group,
  conversation,
  user,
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
  conversation?: Conversation;
  user?: User;
  selectionMode?: boolean;
  selectionState?: FoldSelectionState;
  selectedCount?: number;
  forImage?: boolean;
  onExpand?: (groupId: string) => void;
  onCollapse?: (groupId: string) => void;
  onToggleSelect?: (group: GrayTipFoldGroup, event?: ReactMouseEvent) => void;
  onContextMenu?: (event: ReactMouseEvent, group: GrayTipFoldGroup) => void;
}) {
  const jumpToMessage = useContext(ReplyJumpContext);

  if (mode === 'collapsed') {
    const selected = selectionMode && selectionState === 'all';
    const indeterminate = selectionMode && selectionState === 'partial';
    const interactiveInner = !forImage && !selectionMode;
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
                const target = event.target as Element | null;
                if (
                  target?.closest?.('button') ||
                  target?.closest?.('[data-weq-fold-inner-action]')
                )
                  return;
                onExpand(group.id);
              }
            : undefined
        }
      >
        {!forImage && selectionMode ? (
          <MessageSelectionMark selected={selected} indeterminate={indeterminate} />
        ) : null}
        <div className="weq-graytip text-center text-xs py-2 weq-graytip-fold-line">
          <span className="weq-graytip-fold-summary">
            {renderSummaryParts(group.summary.parts, {
              interactive: interactiveInner,
              conversation,
              user,
              jumpToMessage,
            })}
            {group.summary.timeSpan ? (
              <span className="weq-graytip-fold-time weq-graytip-muted">
                （{group.summary.timeSpan.label}）
              </span>
            ) : null}
          </span>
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
              data-weq-fold-inner-action=""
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
            data-weq-fold-inner-action=""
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
