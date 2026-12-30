import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SlashEmojiMatch } from '../lib/slashEmoji';
import { emojiUrl } from '../lib/resourceUrl';
import { useSurfaceRemovalFade } from '../hooks/useSurfaceRemovalFade';
import { useOverlayLayer } from '../lib/overlayStack';
import { observeVisibleViewport, visibleViewport } from '../lib/visibleViewport';
import { getComposerTextOffsetRect } from '../im-template/template/composer.shared';
import '../styles/slash-emoji.css';

const EDGE_GAP = 8;
const ANCHOR_GAP = 8;
const CARET_GAP = 6;
const MAX_MENU_WIDTH = 224;
const MAX_MENU_HEIGHT = 250;
const MIN_MENU_HEIGHT = 40;

interface MenuPlacement {
  width: number;
  maxHeight: number;
  top: number;
  left: number;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, Math.max(min, max)));
}

function hasBox(rect: DOMRect | null | undefined): rect is DOMRect {
  return Boolean(rect && (rect.width > 0 || rect.height > 0));
}

function readCaretRect(editor: HTMLElement, triggerStart?: number): DOMRect | null {
  if (typeof triggerStart === 'number') {
    const slashRect = getComposerTextOffsetRect(editor, triggerStart);
    if (hasBox(slashRect)) return slashRect;
  }
  const selection = editor.ownerDocument.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (!range || !editor.contains(range.startContainer)) return null;
  const rects = range.getClientRects?.();
  if (rects) {
    for (const rect of Array.from(rects)) {
      if (hasBox(rect)) return rect;
    }
  }
  const direct = range.getBoundingClientRect?.();
  if (hasBox(direct)) return direct;
  if (
    range.collapsed &&
    range.startContainer.nodeType === Node.TEXT_NODE &&
    range.startOffset > 0
  ) {
    try {
      const charRange = editor.ownerDocument.createRange();
      charRange.setStart(range.startContainer, range.startOffset - 1);
      charRange.setEnd(range.startContainer, range.startOffset);
      const charRect = charRange.getBoundingClientRect?.();
      if (hasBox(charRect)) return charRect;
    } catch {
      // 忽略瞬时选区异常，退回编辑区矩形。
    }
  }
  return null;
}

function computeSlashMenuPlacement(
  editor: HTMLElement,
  itemCount: number,
  triggerStart: number | undefined,
  menuElement: HTMLElement | null,
): MenuPlacement {
  const ownerWindow = editor.ownerDocument.defaultView ?? window;
  const viewport = visibleViewport(ownerWindow);
  const editorRect = editor.getBoundingClientRect();
  const expanded = editor.classList.contains('mobile-composer-expanded-editor');
  const isTouch = editor.ownerDocument.documentElement.dataset.weqInput === 'touch';
  const itemHeight = isTouch ? 40 : 30;
  const viewportMaxHeight = Math.max(MIN_MENU_HEIGHT, Math.floor(viewport.height - EDGE_GAP * 2));
  const width = Math.min(MAX_MENU_WIDTH, Math.max(120, Math.floor(viewport.width - EDGE_GAP * 2)));
  const caret = readCaretRect(editor, triggerStart);
  const caretInEditorX =
    caret &&
    (!hasBox(editorRect) ||
      (caret.left >= editorRect.left - 2 && caret.left <= editorRect.right + 2));
  const desiredLeft = caretInEditorX ? caret.left : editorRect.left;

  const measureHeight = (maxHeight: number) => {
    const estimated = Math.min(maxHeight, itemCount * itemHeight + 10);
    if (!menuElement) return estimated;
    menuElement.style.width = `${width}px`;
    menuElement.style.maxHeight = `${maxHeight}px`;
    const actual = menuElement.offsetHeight;
    return actual > 0 ? Math.min(actual, maxHeight) : estimated;
  };

  if (expanded) {
    const sheet = editor.closest<HTMLElement>('.mobile-composer-expanded-sheet');
    const closeRect = sheet
      ?.querySelector<HTMLElement>('.mobile-composer-expanded-close')
      ?.getBoundingClientRect();
    const toolsRect = sheet
      ?.querySelector<HTMLElement>('.mobile-composer-expanded-tools')
      ?.getBoundingClientRect();
    const topBound = Math.max(
      viewport.top + EDGE_GAP,
      hasBox(closeRect) ? closeRect.bottom + CARET_GAP : viewport.top + EDGE_GAP,
    );
    const viewportBottom = viewport.top + viewport.height - EDGE_GAP;
    const bottomBound =
      hasBox(toolsRect) && toolsRect.top - CARET_GAP > topBound
        ? Math.min(viewportBottom, toolsRect.top - CARET_GAP)
        : viewportBottom;

    const rawCaretTop = caret?.height ? caret.top : editorRect.top;
    const rawCaretBottom = caret?.height ? caret.bottom : editorRect.top + 32;
    const caretTop = hasBox(editorRect)
      ? clamp(rawCaretTop, editorRect.top, editorRect.bottom)
      : rawCaretTop;
    const caretBottom = hasBox(editorRect)
      ? clamp(rawCaretBottom, editorRect.top, editorRect.bottom)
      : rawCaretBottom;

    const spaceBelow = Math.max(0, Math.floor(bottomBound - (caretBottom + CARET_GAP)));
    const spaceAbove = Math.max(0, Math.floor(caretTop - CARET_GAP - topBound));
    const estimatedNeed = Math.min(MAX_MENU_HEIGHT, itemCount * itemHeight + 10);
    const placeBelow = spaceBelow >= estimatedNeed || spaceBelow >= spaceAbove;
    const availableSpace = placeBelow ? spaceBelow : spaceAbove;
    const maxHeight = Math.min(
      MAX_MENU_HEIGHT,
      viewportMaxHeight,
      availableSpace >= MIN_MENU_HEIGHT ? availableSpace : viewportMaxHeight,
    );
    const measuredHeight = measureHeight(maxHeight);
    const preferredTop = placeBelow
      ? caretBottom + CARET_GAP
      : caretTop - CARET_GAP - measuredHeight;
    const top = clamp(preferredTop, topBound, bottomBound - measuredHeight);
    const left = clamp(
      desiredLeft,
      viewport.left + EDGE_GAP,
      viewport.left + viewport.width - width - EDGE_GAP,
    );
    return { width, maxHeight, top, left };
  }

  // 常规输入区（桌面端和单栏常规态）锚定到整个 .composer 顶边上方，避免压住工具栏、引用条和附件栏。
  const composer = editor.closest<HTMLElement>('.composer');
  const composerRect = composer?.getBoundingClientRect();
  const anchorRect = hasBox(composerRect) ? composerRect : editorRect;
  const availableAbove = Math.floor(anchorRect.top - ANCHOR_GAP - (viewport.top + EDGE_GAP));
  const maxHeight = Math.min(
    MAX_MENU_HEIGHT,
    viewportMaxHeight,
    availableAbove >= MIN_MENU_HEIGHT ? availableAbove : viewportMaxHeight,
  );
  const measuredHeight = measureHeight(maxHeight);
  const preferredTop = anchorRect.top - ANCHOR_GAP - measuredHeight;
  const top = clamp(
    preferredTop,
    viewport.top + EDGE_GAP,
    viewport.top + viewport.height - EDGE_GAP - measuredHeight,
  );

  const vpMinLeft = viewport.left + EDGE_GAP;
  const vpMaxLeft = viewport.left + viewport.width - EDGE_GAP - width;
  const colMinLeft = hasBox(anchorRect)
    ? Math.max(vpMinLeft, anchorRect.left + EDGE_GAP)
    : vpMinLeft;
  const colMaxLeft = hasBox(anchorRect)
    ? Math.min(vpMaxLeft, anchorRect.right - EDGE_GAP - width)
    : vpMaxLeft;
  const left =
    colMaxLeft >= colMinLeft
      ? clamp(desiredLeft, colMinLeft, colMaxLeft)
      : clamp(desiredLeft, vpMinLeft, vpMaxLeft);

  return { width, maxHeight, top, left };
}

export function SlashEmojiMenu({
  items,
  id,
  activeIndex,
  editor,
  triggerStart,
  onSelect,
  onActiveIndexChange,
}: {
  items: readonly SlashEmojiMatch[];
  id: string;
  activeIndex: number;
  editor: HTMLElement;
  triggerStart?: number;
  onSelect: (item: SlashEmojiMatch) => void;
  onActiveIndexChange: (index: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const open = items.length > 0 && editor.isConnected;
  const expanded = editor.classList.contains('mobile-composer-expanded-editor');
  const layer = useOverlayLayer(open, 'menu');
  const [placement, setPlacement] = useState<MenuPlacement>(() =>
    open
      ? computeSlashMenuPlacement(editor, items.length, triggerStart, null)
      : { width: MAX_MENU_WIDTH, maxHeight: MAX_MENU_HEIGHT, top: 0, left: 0 },
  );
  const placementRef = useRef(placement);
  placementRef.current = placement;

  useSurfaceRemovalFade(list, { enabled: open });

  useEffect(() => {
    list.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const syncPlacement = useCallback(() => {
    if (!open || !editor.isConnected) return;
    const el = list.current;
    const next = computeSlashMenuPlacement(editor, items.length, triggerStart, el);
    if (el) {
      el.style.width = `${next.width}px`;
      el.style.maxHeight = `${next.maxHeight}px`;
      el.style.top = `${next.top}px`;
      el.style.left = `${next.left}px`;
    }
    const prev = placementRef.current;
    if (
      prev.width !== next.width ||
      prev.maxHeight !== next.maxHeight ||
      prev.top !== next.top ||
      prev.left !== next.left
    ) {
      placementRef.current = next;
      setPlacement(next);
    }
  }, [open, editor, items.length, triggerStart]);

  useLayoutEffect(() => {
    if (!open || !editor.isConnected) return;
    syncPlacement();
    const ownerWindow = editor.ownerDocument.defaultView ?? window;
    const composer = editor.closest<HTMLElement>('.composer');
    const pane = composer?.parentElement;
    const sheet = editor.closest<HTMLElement>('.mobile-composer-expanded-sheet');
    const stopViewport = observeVisibleViewport(ownerWindow, syncPlacement);
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncPlacement);
    observer?.observe(editor);
    if (composer && composer !== editor) observer?.observe(composer);
    if (pane && pane !== composer) observer?.observe(pane);
    if (sheet) observer?.observe(sheet);
    if (list.current) observer?.observe(list.current);
    editor.addEventListener('scroll', syncPlacement, { passive: true });
    sheet?.addEventListener('transitionend', syncPlacement);
    return () => {
      stopViewport();
      observer?.disconnect();
      editor.removeEventListener('scroll', syncPlacement);
      sheet?.removeEventListener('transitionend', syncPlacement);
    };
  }, [open, editor, syncPlacement]);

  if (!open) return null;
  return createPortal(
    <div
      ref={list}
      id={id}
      className="weq-slash-emoji-menu"
      data-weq-slash-anchor={expanded ? 'caret' : 'composer'}
      data-weq-surface-motion="enter"
      role="listbox"
      aria-label="表情候选"
      style={{
        width: placement.width,
        maxHeight: placement.maxHeight,
        top: placement.top,
        left: placement.left,
        zIndex: layer,
      }}
      onPointerDown={(event) => event.preventDefault()}
    >
      {items.map((item, index) => (
        <button
          key={item.id}
          id={`${id}-${index}`}
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          title={item.desc}
          tabIndex={-1}
          onPointerMove={() => onActiveIndexChange(index)}
          onClick={() => onSelect(item)}
        >
          <img src={emojiUrl(item.id, 'png', `${item.id}.png`)} alt="" />
          <span className="weq-slash-emoji-name">
            {item.desc.replace(/^\//u, '').replace(/^\[([^\]]+)\]$/u, '$1')}
          </span>
          <code>/{item.code}</code>
        </button>
      ))}
    </div>,
    editor.ownerDocument.body,
  );
}
