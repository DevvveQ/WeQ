import type { ReactElement } from 'react';
import {
  ArrowUpRight,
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
  canToggleOmitted: boolean;
}

/**
 * 将 `forwardSource.resolve` 的结果映射为顶栏展示模型。
 *
 * 严格落实四档顶栏展示且不暴露内部置信度档位或分值：
 * - `verified`：同会话标「来自本群」/「来自当前会话」，异会话标「来自 {displayName}」；
 *   隐藏会话只读标「来自已隐藏会话」且无跳转按钮；可跳转时带定位锚点。
 * - `metadata`：只读标注本地快照来源，无跳转按钮。
 * - `multi-source`：标「来自多个会话」，无跳转按钮（详情元数据列完整来源）。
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
      canToggleOmitted: Boolean(source.convId),
    };
  }

  if (resolution.status === 'metadata' && resolution.metadata) {
    const { metadata } = resolution;
    const label =
      metadata.kind === 'third-party-c2c' && metadata.participants?.length
        ? `来源：${metadata.participants.join(' 与 ')} 的私聊`
        : `来源：${metadata.displayName || (metadata.convKind === 'group' ? '群聊' : '私聊')}`;
    return {
      status: 'metadata',
      label,
      title: `${label}（仅本地快照元数据）`,
      icon: metadata.convKind,
      canJump: false,
      canToggleOmitted: false,
    };
  }

  if (resolution.status === 'multi-source') {
    return {
      status: 'multi-source',
      label: '来自多个会话',
      title: '此合并转发包含来自多个会话的消息，可在消息详情元数据中查看各来源',
      icon: 'multi',
      canJump: false,
      canToggleOmitted: false,
    };
  }

  return null;
}

/** 复用 WeQ 现有跨窗/同窗定位原消息通道（兼容桌面独立子窗、Web 与 Remote）。 */
export function locateForwardSourceMessage(
  kind: ForwardSourceConvKind,
  convId: string,
  anchor: { msgId?: string; msgSeq?: string },
  binding?: AccountStateBinding | null,
): void {
  const seq = anchor.msgSeq && anchor.msgSeq !== '0' ? anchor.msgSeq : undefined;
  const msgId = anchor.msgId || undefined;
  openNotificationSource(
    notificationSource(
      {
        kind: 'conversation',
        conversationKind: kind,
        conv: convId,
        ...(seq ? { seq } : {}),
        ...(msgId ? { msgId } : {}),
      },
      '定位原消息',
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
    anchor: ForwardSourceAnchorLocation,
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

  const handleJump = () => {
    if (!model.jumpTarget) return;
    if (onJumpToMessage) {
      onJumpToMessage(model.jumpTarget.kind, model.jumpTarget.convId, model.jumpTarget.anchor);
    } else {
      locateForwardSourceMessage(
        model.jumpTarget.kind,
        model.jumpTarget.convId,
        model.jumpTarget.anchor,
        binding,
      );
    }
  };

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
      </div>
    </div>
  );
}
