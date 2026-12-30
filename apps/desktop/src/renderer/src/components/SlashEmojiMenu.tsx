import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { SlashEmojiMatch } from '../lib/slashEmoji';
import { emojiUrl } from '../lib/resourceUrl';
import { useSurfaceRemovalFade } from '../hooks/useSurfaceRemovalFade';
import { useOverlayLayer } from '../lib/overlayStack';
import '../styles/slash-emoji.css';

export function SlashEmojiMenu({
  items,
  id,
  activeIndex,
  editor,
  onSelect,
  onActiveIndexChange,
}: {
  items: readonly SlashEmojiMatch[];
  id: string;
  activeIndex: number;
  editor: HTMLElement;
  onSelect: (item: SlashEmojiMatch) => void;
  onActiveIndexChange: (index: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const open = items.length > 0 && editor.isConnected;
  const layer = useOverlayLayer(open, 'menu');
  useSurfaceRemovalFade(list, { enabled: open });
  useEffect(() => {
    list.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);
  if (!open) return null;
  const rect = editor.getBoundingClientRect();
  const ownerWindow = editor.ownerDocument.defaultView ?? window;
  const viewport = ownerWindow.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportHeight = viewport?.height ?? ownerWindow.innerHeight;
  const width = Math.min(224, ownerWindow.innerWidth - 16);
  const itemHeight = editor.ownerDocument.documentElement.dataset.weqInput === 'touch' ? 40 : 30;
  const height = Math.min(250, items.length * itemHeight + 10, viewportHeight - 16);
  const selection = editor.ownerDocument.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const caret =
    range && editor.contains(range.startContainer) ? range.getBoundingClientRect?.() : null;
  const preferredTop = editor.classList.contains('mobile-composer-expanded-editor')
    ? (caret?.height ? caret.bottom : rect.top + 32) + 6
    : rect.top - height - 6;
  const top = Math.max(
    viewportTop + 8,
    Math.min(preferredTop, viewportTop + viewportHeight - height - 8),
  );
  return createPortal(
    <div
      ref={list}
      id={id}
      className="weq-slash-emoji-menu"
      data-weq-surface-motion="enter"
      role="listbox"
      aria-label="表情候选"
      style={{
        width,
        maxHeight: height,
        top,
        left: Math.max(8, Math.min(rect.left, ownerWindow.innerWidth - width - 8)),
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
