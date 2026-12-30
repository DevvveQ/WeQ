import { useCallback, useEffect, useState, type ReactElement } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  DatabaseBackup,
  EyeOff,
  GitCompareArrows,
  Layers,
  ListCollapse,
  MessageSquare,
  Users,
} from 'lucide-react';
import type {
  ForwardSourceAnchorLocation,
  ForwardSourceConvKind,
  ForwardSourceResolution,
} from '@weq/service';
import { notificationSource, openNotificationSource } from '../lib/notificationNavigation.shared';
import type { AccountStateBinding } from '../lib/clientPreferences';
import { ConversationActionsMenu, type ConversationMenuAction } from './ConversationActionsMenu';

export interface ForwardSourceBarTarget {
  kind: ForwardSourceConvKind;
  convId: string;
  displayName: string;
  isSameConversation: boolean;
  hiddenProtected: boolean;
  canJump: boolean;
  canOpenConversation: boolean;
  anchor?: ForwardSourceAnchorLocation;
  metadataOnly?: boolean;
}

export interface ForwardSourceBarModel {
  status: Exclude<ForwardSourceResolution['status'], 'unmatched'>;
  label: string;
  title?: string;
  icon: 'group' | 'c2c' | 'hidden' | 'multi';
  canJump: boolean;
  jumpTarget?: {
    kind: ForwardSourceConvKind;
    convId: string;
    anchor: ForwardSourceAnchorLocation;
  };
  /** 无具体原消息锚点但本地会话目录存在该非隐藏会话时，允许降级「打开会话」。 */
  openConversationTarget?: {
    kind: ForwardSourceConvKind;
    convId: string;
  };
  /** `multi-source` 时的候选来源会话列表（用于顶栏「跳转到原会话」下拉菜单）。 */
  jumpTargets?: ForwardSourceBarTarget[];
  canToggleOmitted: boolean;
}

/**
 * 将 `forwardSource.resolve` 的结果映射为顶栏展示模型。
 *
 * 严格落实四档顶栏展示且不暴露内部置信度档位或分值：
 * - `verified`：同会话标「来自本群」/「来自当前会话」，异会话标「来自 {displayName}」；
 *   隐藏会话只读标「来自已隐藏会话」且无跳转按钮；可跳转时带定位锚点，无可见锚点但会话存在时降级「打开会话」。
 * - `metadata`：只读标注本地快照来源；本地存在该非隐藏会话时允许「打开会话」，第三方私聊仅只读。
 * - `multi-source`：重合歧义标「匹配到 N 个会话」，跨会话混拼标「来自多个会话」；
 *   保留候选来源列表，有可跳转或可打开会话时提供下拉菜单供用户选择跳转。
 * - `unmatched`：返回 `null`，顶栏零提示，保持原生标题不变。
 */
export function describeForwardSourceBar(
  resolution: ForwardSourceResolution | null | undefined,
): ForwardSourceBarModel | null {
  if (!resolution || resolution.status === 'unmatched') return null;

  if (resolution.status === 'verified' && resolution.source) {
    const { source } = resolution;
    if (source.hiddenProtected) {
      return {
        status: 'verified',
        label: '来自已隐藏会话',
        title: '来自已隐藏会话（未授权访问）',
        icon: 'hidden',
        canJump: false,
        canToggleOmitted: false,
      };
    }
    const name = source.displayName?.trim() || (source.kind === 'group' ? '群聊' : '私聊');
    const label = source.isSameConversation
      ? source.kind === 'group'
        ? '来自本群'
        : '来自当前会话'
      : `来自 ${name}`;
    const canJump = Boolean(source.canJump && source.convId && source.anchor);
    const canOpenConversation = Boolean(!canJump && source.canOpenConversation && source.convId);
    const seqVerified = source.seqVerified !== false;
    return {
      status: 'verified',
      label,
      title: source.isSameConversation ? `${label}（${name}）` : label,
      icon: source.kind,
      canJump,
      jumpTarget:
        canJump && source.anchor
          ? { kind: source.kind, convId: source.convId, anchor: source.anchor }
          : undefined,
      openConversationTarget: canOpenConversation
        ? { kind: source.kind, convId: source.convId }
        : undefined,
      canToggleOmitted: Boolean(source.convId && seqVerified),
    };
  }

  if (resolution.status === 'metadata' && resolution.metadata) {
    const { metadata } = resolution;
    const label =
      metadata.kind === 'third-party-c2c' && metadata.participants?.length
        ? `来源：${metadata.participants.join(' 与 ')} 的私聊`
        : `来源：${metadata.displayName || (metadata.convKind === 'group' ? '群聊' : '私聊')}`;
    const canOpenConversation = Boolean(
      metadata.kind !== 'third-party-c2c' && metadata.canOpenConversation && metadata.convId,
    );
    return {
      status: 'metadata',
      label,
      title: `${label}（仅本地快照元数据）`,
      icon: metadata.convKind,
      canJump: false,
      openConversationTarget:
        canOpenConversation && metadata.convId
          ? { kind: metadata.convKind, convId: metadata.convId }
          : undefined,
      canToggleOmitted: false,
    };
  }

  if (resolution.status === 'multi-source') {
    const sources = resolution.sources ?? [];
    const jumpTargets: ForwardSourceBarTarget[] = sources.map((src) => ({
      kind: src.kind,
      convId: src.convId,
      displayName: src.displayName?.trim() || (src.kind === 'group' ? '群聊' : '私聊'),
      isSameConversation: src.isSameConversation,
      hiddenProtected: src.hiddenProtected,
      canJump: Boolean(!src.hiddenProtected && src.canJump && src.convId && src.anchor),
      canOpenConversation: Boolean(!src.hiddenProtected && src.canOpenConversation && src.convId),
      ...(src.anchor ? { anchor: src.anchor } : {}),
      ...(src.metadataOnly ? { metadataOnly: true } : {}),
    }));
    const isAmbiguous = resolution.multiReason === 'ambiguous';
    const label =
      isAmbiguous && sources.length >= 2
        ? `匹配到 ${sources.length} 个会话`
        : isAmbiguous
          ? '匹配到多个会话'
          : '来自多个会话';
    const title = isAmbiguous
      ? '这条转发在本地同时匹配到多个重合会话，可点击选择要跳转的会话'
      : '此合并转发包含来自多个会话的消息，可点击选择要跳转的会话或在消息详情元数据中查看';
    return {
      status: 'multi-source',
      label,
      title,
      icon: 'multi',
      canJump: false,
      ...(jumpTargets.length > 0 ? { jumpTargets } : {}),
      canToggleOmitted: false,
    };
  }

  return null;
}

/** 复用 WeQ 现有跨窗/同窗定位原消息通道（兼容桌面独立子窗、Web 与 Remote）。 */
export function locateForwardSourceMessage(
  kind: ForwardSourceConvKind,
  convId: string,
  anchor?: { msgId?: string; msgSeq?: string },
  binding?: AccountStateBinding | null,
): void {
  const seq = anchor?.msgSeq && anchor.msgSeq !== '0' ? anchor.msgSeq : undefined;
  const msgId = anchor?.msgId || undefined;
  openNotificationSource(
    notificationSource(
      {
        kind: 'conversation',
        conversationKind: kind,
        conv: convId,
        ...(seq ? { seq } : {}),
        ...(msgId ? { msgId } : {}),
      },
      seq || msgId ? '定位原消息' : '打开会话',
      binding,
    ),
  );
}

export interface ForwardSourceBarProps {
  resolution: ForwardSourceResolution | null | undefined;
  binding?: AccountStateBinding | null;
  showOmittedContext: boolean;
  omittedGapCount?: number;
  onToggleOmittedContext?: () => void;
  diffCount?: number;
  onOpenDiff?: () => void;
  missingLocalCount?: number;
  existingSupplementCount?: number;
  onOpenSupplement?: () => void;
  onJumpToMessage?: (
    kind: ForwardSourceConvKind,
    convId: string,
    anchor?: ForwardSourceAnchorLocation,
  ) => void;
}

export function ForwardSourceBar({
  resolution,
  binding,
  showOmittedContext,
  omittedGapCount = 0,
  onToggleOmittedContext,
  diffCount = 0,
  onOpenDiff,
  missingLocalCount = 0,
  existingSupplementCount = 0,
  onOpenSupplement,
  onJumpToMessage,
}: ForwardSourceBarProps): ReactElement | null {
  const [sourceMenu, setSourceMenu] = useState<{
    anchor: HTMLButtonElement;
    x: number;
    y: number;
  } | null>(null);
  const closeSourceMenu = useCallback(() => setSourceMenu(null), []);
  useEffect(() => {
    setSourceMenu(null);
  }, [resolution]);

  const model = describeForwardSourceBar(resolution);
  if (!model) return null;

  const SourceIcon =
    model.icon === 'hidden'
      ? EyeOff
      : model.icon === 'multi'
        ? Layers
        : model.icon === 'group'
          ? Users
          : MessageSquare;

  const jumpTo = (
    kind: ForwardSourceConvKind,
    convId: string,
    anchor?: ForwardSourceAnchorLocation,
  ) => {
    if (onJumpToMessage) {
      onJumpToMessage(kind, convId, anchor);
    } else {
      locateForwardSourceMessage(kind, convId, anchor, binding);
    }
  };

  const handleJump = () => {
    if (!model.jumpTarget) return;
    jumpTo(model.jumpTarget.kind, model.jumpTarget.convId, model.jumpTarget.anchor);
  };

  const handleOpenConversation = () => {
    if (!model.openConversationTarget) return;
    jumpTo(model.openConversationTarget.kind, model.openConversationTarget.convId);
  };

  const selectableTargets = model.jumpTargets ?? [];
  const hasActionableMultiTarget = selectableTargets.some(
    (target) => !target.hiddenProtected && (target.canJump || target.canOpenConversation),
  );

  const toggleSourceMenu = (button: HTMLButtonElement) => {
    if (sourceMenu?.anchor === button) {
      setSourceMenu(null);
      return;
    }
    const rect = button.getBoundingClientRect();
    setSourceMenu({ anchor: button, x: rect.right, y: rect.bottom + 6 });
  };

  const baseLabels = selectableTargets.map((target) =>
    target.hiddenProtected
      ? '已隐藏会话'
      : target.isSameConversation
        ? `${target.displayName}（当前会话）`
        : target.displayName,
  );
  const labelCounts = new Map<string, number>();
  for (const label of baseLabels) {
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  const seenCounts = new Map<string, number>();

  const multiMenuActions: ConversationMenuAction[] = selectableTargets.map((target, index) => {
    const baseLabel = baseLabels[index]!;
    const duplicate = (labelCounts.get(baseLabel) ?? 0) > 1;
    const seqNum = (seenCounts.get(baseLabel) ?? 0) + 1;
    seenCounts.set(baseLabel, seqNum);

    if (target.hiddenProtected) {
      return {
        label: duplicate ? `${baseLabel} ${seqNum}` : baseLabel,
        detail: '未授权访问',
        icon: <EyeOff size={15} />,
        disabled: true,
        reason: '未开启隐藏会话访问授权',
      };
    }
    const kindText = target.kind === 'group' ? '群聊' : '私聊';
    const seqText =
      target.kind === 'group' && target.anchor?.msgSeq && target.anchor.msgSeq !== '0'
        ? `#${target.anchor.msgSeq}`
        : '';
    const detail = target.canJump
      ? [kindText, seqText].filter(Boolean).join(' · ')
      : target.canOpenConversation
        ? `${kindText} · 仅打开会话`
        : `${kindText} · 本地无记录`;
    const label = duplicate
      ? target.convId
        ? `${baseLabel} (${target.convId})`
        : `${baseLabel} ${seqNum}`
      : baseLabel;
    const actionable = target.canJump || target.canOpenConversation;
    return {
      label,
      detail,
      icon: target.kind === 'group' ? <Users size={15} /> : <MessageSquare size={15} />,
      disabled: !actionable,
      reason: actionable ? undefined : '本地无该会话记录',
      action: actionable
        ? () => {
            setSourceMenu(null);
            jumpTo(target.kind, target.convId, target.canJump ? target.anchor : undefined);
          }
        : undefined,
    };
  });

  const showSupplementAction =
    model.canToggleOmitted &&
    Boolean(onOpenSupplement) &&
    (missingLocalCount > 0 || existingSupplementCount > 0);

  return (
    <div
      className="weq-forward-source-bar"
      data-forward-source-status={model.status}
      role="region"
      aria-label="转发来源"
    >
      <div className="weq-forward-source-label" title={model.title ?? model.label}>
        <SourceIcon size={13} strokeWidth={1.85} aria-hidden="true" />
        <span className="weq-forward-source-label-text">{model.label}</span>
      </div>
      <div className="weq-forward-source-actions">
        {model.canToggleOmitted && onToggleOmittedContext ? (
          <button
            type="button"
            className={`weq-forward-source-btn${showOmittedContext ? ' is-active' : ''}`}
            aria-pressed={showOmittedContext}
            title={
              showOmittedContext
                ? '隐藏相邻消息间的本地省略上下文'
                : '展开查看相邻消息间被省略的本地记录（仅本地只读）'
            }
            onClick={onToggleOmittedContext}
          >
            <ListCollapse size={13} strokeWidth={1.85} aria-hidden="true" />
            <span>
              省略上下文
              {showOmittedContext && omittedGapCount > 0 ? ` (${omittedGapCount})` : ''}
            </span>
          </button>
        ) : null}
        {diffCount > 0 && onOpenDiff ? (
          <button
            type="button"
            className="weq-forward-source-btn is-diff"
            title={`与本地记录有 ${diffCount} 处差异，点击并排比对`}
            onClick={onOpenDiff}
          >
            <GitCompareArrows size={13} strokeWidth={1.85} aria-hidden="true" />
            <span>与本地记录有 {diffCount} 处差异 · 比对</span>
          </button>
        ) : null}
        {showSupplementAction ? (
          <button
            type="button"
            className="weq-forward-source-btn"
            title={
              missingLocalCount > 0
                ? `本地缺失 ${missingLocalCount} 条被转发消息，可补全至 WeQ 独立补全层`
                : `已补全 ${existingSupplementCount} 条记录，点击管理或撤销`
            }
            onClick={onOpenSupplement}
          >
            <DatabaseBackup size={13} strokeWidth={1.85} aria-hidden="true" />
            <span>
              {missingLocalCount > 0
                ? `补全本地缺失记录 (${missingLocalCount})`
                : `已补全 (${existingSupplementCount})`}
            </span>
          </button>
        ) : null}
        {model.canJump && model.jumpTarget ? (
          <button
            type="button"
            className="weq-forward-source-btn is-jump"
            title="跳转到原会话对应消息"
            onClick={handleJump}
          >
            <span>定位原消息</span>
            <ArrowUpRight size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
        ) : null}
        {!model.canJump && model.openConversationTarget ? (
          <button
            type="button"
            className={`weq-forward-source-btn${model.status === 'verified' ? ' is-jump' : ''}`}
            title="切换到原会话"
            onClick={handleOpenConversation}
          >
            <span>打开会话</span>
            <ArrowUpRight size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
        ) : null}
        {model.status === 'multi-source' && hasActionableMultiTarget ? (
          <button
            type="button"
            className={`weq-forward-source-btn is-jump${sourceMenu ? ' is-menu-open' : ''}`}
            aria-haspopup="menu"
            aria-expanded={Boolean(sourceMenu)}
            title="选择要跳转的来源会话"
            onClick={(event) => toggleSourceMenu(event.currentTarget)}
          >
            <span>跳转到原会话</span>
            <ChevronDown
              size={13}
              strokeWidth={1.9}
              className="weq-forward-source-chevron"
              aria-hidden="true"
            />
          </button>
        ) : null}
      </div>
      {sourceMenu && model.status === 'multi-source' && hasActionableMultiTarget ? (
        <ConversationActionsMenu
          x={sourceMenu.x}
          y={sourceMenu.y}
          dropdown
          scrollAnchor={sourceMenu.anchor}
          onClose={closeSourceMenu}
          label="选择要跳转的来源会话"
          actions={multiMenuActions}
        />
      ) : null}
    </div>
  );
}
