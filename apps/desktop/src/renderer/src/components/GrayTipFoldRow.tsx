/**
 * 连续灰条折叠／展开控制行 —— 方案 A：折叠态轻衬交互条 + 展开态渐隐细线收束。
 */

import { ChevronDown, ChevronUp, EyeOff } from 'lucide-react';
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

function summarySegmentKeyBase(parts: readonly FoldSummaryPart[]): string {
  return parts
    .map((part) => {
      switch (part.kind) {
        case 'text':
          return part.text;
        case 'person':
          return `p:${part.name}:${part.identities.join(',')}`;
        case 'messageLink':
          return `l:${part.targetSeq}:${part.label}`;
        case 'face':
          return `f:${part.key}`;
        default:
          return '';
      }
    })
    .join('|');
}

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
  const isShielded = group.kind === 'shielded-member';
  const foldKind = isShielded ? 'shielded-member' : 'gray-tip';
  const effectiveCount = group.effectiveCount ?? group.members.length;
  const syncPlaceholderCount = group.syncPlaceholderCount ?? 0;
  const isPurePlaceholder =
    !isShielded && syncPlaceholderCount > 0 && syncPlaceholderCount === group.members.length;
  const isMixedPlaceholder = !isShielded && syncPlaceholderCount > 0 && !isPurePlaceholder;

  if (mode === 'collapsed') {
    const selected = selectionMode && selectionState === 'all';
    const indeterminate = selectionMode && selectionState === 'partial';
    const interactiveInner = !forImage && !selectionMode;
    const rowId = group.id;
    const expandLabel = isShielded
      ? effectiveCount > 1
        ? `展开 ${effectiveCount} 条`
        : '查看'
      : isPurePlaceholder
        ? '展开'
        : `展开 ${effectiveCount} 条`;
    const expandAriaLabel = isShielded
      ? effectiveCount > 1
        ? `展开已屏蔽成员的 ${effectiveCount} 条消息`
        : '查看已屏蔽成员的消息'
      : `展开 ${effectiveCount} 条${isPurePlaceholder ? '同步水位占位' : '系统提示'}`;
    const summarySegments =
      group.summary.segments && group.summary.segments.length > 0
        ? group.summary.segments
        : [group.summary.parts];
    const isMultiline = summarySegments.length > 1;
    const trailingMeta = (
      <>
        {isMixedPlaceholder ? (
          <span className="weq-graytip-fold-meta">（含 {syncPlaceholderCount} 条占位）</span>
        ) : null}
        {indeterminate && selectedCount > 0 ? (
          <span className="weq-graytip-fold-count">
            {' '}
            已选 {selectedCount}/{group.members.length}
          </span>
        ) : null}
      </>
    );
    return (
      <div
        className={[
          'weq-system-message-row',
          'weq-graytip-fold-row',
          isShielded ? 'is-shielded' : '',
          !forImage ? 'weq-message-selectable' : '',
          !forImage && selectionMode ? 'selection-mode' : '',
          !forImage && selected ? 'is-selected' : '',
          !forImage && indeterminate ? 'is-indeterminate' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        data-message-id={forImage ? undefined : rowId}
        data-weq-fold-id={rowId}
        data-weq-fold-kind={foldKind}
        data-weq-fold-role="collapsed"
        data-weq-select-id={!forImage && selectionMode ? rowId : undefined}
        data-weq-selection-id={!forImage && selectionMode ? rowId : undefined}
        data-weq-touch-context={!forImage && onContextMenu && !selectionMode ? '' : undefined}
        tabIndex={forImage ? undefined : selectionMode ? 0 : -1}
        aria-expanded={forImage ? undefined : false}
        aria-label={forImage ? undefined : `${group.summary.text}，已折叠`}
        title={forImage ? undefined : group.summary.text}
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
        <div
          className={[
            'weq-graytip',
            'text-center',
            'text-xs',
            'weq-graytip-fold-line',
            'weq-graytip-fold-pill',
            isShielded ? 'is-shielded' : '',
            isMultiline ? 'is-multiline' : '',
            forImage ? 'is-static' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {isShielded ? (
            <EyeOff
              className="weq-graytip-fold-shield-icon"
              size={12}
              strokeWidth={1.85}
              aria-hidden
            />
          ) : null}
          <span
            className={['weq-graytip-fold-summary', isMultiline ? 'is-multiline' : '']
              .filter(Boolean)
              .join(' ')}
          >
            {(() => {
              const segOccurrences = new Map<string, number>();
              return summarySegments.map((segmentParts, segmentIdx) => {
                const base = summarySegmentKeyBase(segmentParts);
                const count = segOccurrences.get(base) ?? 0;
                segOccurrences.set(base, count + 1);
                return (
                  <span
                    key={`seg:${base}:${count}`}
                    className={isMultiline ? 'weq-graytip-fold-segment' : undefined}
                  >
                    {renderSummaryParts(segmentParts, {
                      interactive: interactiveInner,
                      conversation,
                      user,
                      jumpToMessage,
                    })}
                    {segmentIdx === summarySegments.length - 1 ? trailingMeta : null}
                  </span>
                );
              });
            })()}
          </span>
          {!forImage && onExpand ? (
            <button
              type="button"
              className="weq-graytip-fold-action is-expand"
              data-weq-fold-toggle=""
              data-weq-fold-inner-action=""
              aria-expanded={false}
              aria-label={expandAriaLabel}
              onClick={(event) => {
                event.stopPropagation();
                onExpand(group.id);
              }}
            >
              <span>{expandLabel}</span>
              <ChevronDown
                className="weq-graytip-fold-chevron"
                size={12}
                strokeWidth={2}
                aria-hidden
              />
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const rowId = `${group.id}:${mode}`;
  const headerLabel = isShielded
    ? effectiveCount > 1
      ? `已展开 ${effectiveCount} 条屏蔽消息`
      : '已展开已屏蔽成员的消息'
    : `已展开 ${effectiveCount} 条提示`;
  const collapseAriaLabel = isShielded
    ? effectiveCount > 1
      ? `收起 ${effectiveCount} 条屏蔽消息`
      : '收起已屏蔽成员的消息'
    : `收起 ${effectiveCount} 条${isPurePlaceholder ? '同步水位占位' : '系统提示'}`;
  return (
    <div
      className={['weq-system-message-row', 'weq-graytip-fold-row', isShielded ? 'is-shielded' : '']
        .filter(Boolean)
        .join(' ')}
      data-message-id={rowId}
      data-weq-fold-id={group.id}
      data-weq-fold-kind={foldKind}
      data-weq-fold-role={mode}
      tabIndex={-1}
      onContextMenu={onContextMenu ? (event) => onContextMenu(event, group) : undefined}
    >
      <div
        className={[
          'weq-graytip',
          'text-xs',
          'weq-graytip-fold-line',
          'weq-graytip-fold-divider',
          isShielded ? 'is-shielded' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        data-weq-fold-divider={mode}
      >
        <div className="weq-graytip-fold-divider-inner">
          {mode === 'header' ? (
            <span className="weq-graytip-fold-divider-label">
              {headerLabel}
              {isMixedPlaceholder ? (
                <span className="weq-graytip-fold-meta">（含 {syncPlaceholderCount} 条占位）</span>
              ) : null}
            </span>
          ) : null}
          {onCollapse ? (
            <button
              type="button"
              className="weq-graytip-fold-action is-collapse"
              data-weq-fold-toggle=""
              data-weq-fold-inner-action=""
              aria-expanded={true}
              aria-label={collapseAriaLabel}
              onClick={(event) => {
                event.stopPropagation();
                onCollapse(group.id);
              }}
            >
              <span>收起</span>
              <ChevronUp
                className="weq-graytip-fold-chevron"
                size={12}
                strokeWidth={2}
                aria-hidden
              />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
