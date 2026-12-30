import type {
  ForwardSourceAnchorLocation,
  ForwardSourceConvKind,
  ForwardSourceResolution,
} from '@weq/service';
import type { AccountStateBinding } from '../lib/clientPreferences';
import { notificationSource, openNotificationSource } from '../lib/notificationNavigation.shared';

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
