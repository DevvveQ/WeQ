/** 普通聊天与克隆聊天共享桌面输入区尺寸和已保存的拖拽高度。 */
export const composerHeightStorageKey = 'chat-template.layout.composerHeight';
export const composerHeightDefault = 230;
// 42px 工具栏、29px 边框与内边距、32px 单行正文。
export const composerHeightMin = 103;
export const composerPanelHeightMin = 224;
export const composerHeightMax = 430;

/** 单行紧凑模式桌面端输入框尺寸参数（40px 单行静息，最多约 6 行 / 148px 内部滚动）。 */
export const compactDesktopEditorMinHeight = 40;
export const compactDesktopEditorMaxLines = 6;
export const compactDesktopEditorMaxHeight = 148;
// 桌面紧凑态上下内边距合计 16px（8px + 8px）。
export const compactDesktopChromePaddingY = 16;
export const compactDesktopModeBarHeight = 36;
export const compactDesktopQuoteSpace = 40;
export const compactDesktopMediaTrayHeight = 76;

export type CompactEditorMetrics = {
  height: number;
  long: boolean;
};

/** 计算自适应单行输入框的目标高度与是否触及展开上限。 */
export function computeCompactEditorMetrics(input: {
  contentHeight: number;
  lineHeight: number;
  paddingY: number;
  maxLines: number;
  minHeightFloor?: number;
  maxHeightCeiling?: number;
}): CompactEditorMetrics {
  const lineHeight =
    Number.isFinite(input.lineHeight) && input.lineHeight > 0 ? input.lineHeight : 22;
  const paddingY = Number.isFinite(input.paddingY) && input.paddingY >= 0 ? input.paddingY : 0;
  const maxLines = Math.max(1, Math.floor(input.maxLines));
  const computedMin = Math.ceil(lineHeight + paddingY);
  const minHeight = Math.max(computedMin, Math.ceil(input.minHeightFloor ?? 0));
  const computedMax = Math.ceil(lineHeight * maxLines + paddingY);
  const maxHeight = Math.max(
    minHeight,
    input.maxHeightCeiling !== undefined
      ? Math.min(computedMax, Math.ceil(input.maxHeightCeiling))
      : computedMax,
  );
  const content = Number.isFinite(input.contentHeight) ? Math.ceil(input.contentHeight) : minHeight;
  const height = Math.min(Math.max(content, minHeight), maxHeight);
  return {
    height,
    long: content >= maxHeight - 1,
  };
}

/** 计算桌面宽屏单行紧凑模式下 `.chat-pane` 的 `--composer-height`。 */
export function resolveCompactDesktopComposerHeight(input: {
  composerVisible: boolean;
  selectionMode: boolean;
  editorHeight: number;
  paneHeight: number;
  extensionsHeight: number;
  hasQuote: boolean;
  hasMediaAttachments: boolean;
  hasSuperEmoji: boolean;
  voicePanelActive: boolean;
  elementModeActive: boolean;
}): number {
  if (input.selectionMode) return 64;
  if (!input.composerVisible) return 0;

  const extensions = Math.max(0, Math.ceil(input.extensionsHeight));
  const paneHeight =
    Number.isFinite(input.paneHeight) && input.paneHeight > 0 ? input.paneHeight : 0;

  if (input.elementModeActive) {
    const panelHeight = Math.min(
      380,
      paneHeight ? Math.max(280, Math.round(paneHeight * 0.5)) : 360,
    );
    return panelHeight + extensions;
  }

  if (input.voicePanelActive) {
    const quoteSpace = input.hasQuote ? compactDesktopQuoteSpace : 0;
    const base = Math.max(composerPanelHeightMin, 236) + quoteSpace;
    return base + extensions;
  }

  if (input.hasSuperEmoji) {
    const quoteSpace = input.hasQuote ? compactDesktopQuoteSpace : 0;
    return composerPanelHeightMin + quoteSpace + extensions;
  }

  const editorHeight = Math.min(
    compactDesktopEditorMaxHeight,
    Math.max(compactDesktopEditorMinHeight, Math.ceil(input.editorHeight)),
  );
  const topStripHeight =
    (input.hasMediaAttachments ? compactDesktopMediaTrayHeight : 0) +
    (input.hasQuote ? compactDesktopQuoteSpace : 0);
  const desired = editorHeight + compactDesktopChromePaddingY + topStripHeight;
  const maxBodyHeight = paneHeight
    ? Math.max(
        compactDesktopEditorMinHeight + compactDesktopChromePaddingY,
        Math.floor(paneHeight * 0.6),
      )
    : desired;
  return Math.min(desired, maxBodyHeight) + extensions;
}

export type CompactPrimaryAction = 'voice' | 'send';

/**
 * 紧凑模式右侧主操作位状态判定：
 * - 有可发送内容（正文/图片/附件/超级表情/引用/外部附件）、发送中、禁言、准备附件或受限源不允许语音时显示发送；
 * - 其余空输入态显示语音入口。
 */
export function resolveCompactPrimaryAction(input: {
  hasSendableContent: boolean;
  voiceAllowed: boolean;
  sending?: boolean;
  muted?: boolean;
  preparingMedia?: boolean;
  restoringDraftMedia?: boolean;
}): CompactPrimaryAction {
  if (
    input.hasSendableContent ||
    input.sending ||
    input.muted ||
    input.preparingMedia ||
    input.restoringDraftMedia ||
    !input.voiceAllowed
  ) {
    return 'send';
  }
  return 'voice';
}
