import { CheckSquare, ChevronDown, ChevronUp, Square, X } from 'lucide-react';
import { useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { useSurfaceRemovalFade } from '../hooks/useSurfaceRemovalFade';
import { useTabPanelMotion } from '../hooks/useTabPanelMotion';
import { useSurfaceOutside } from '../lib/surfaceOutside';
import { useTabActive } from './RetainedTabs.shared';
import { useOverlayLayer } from '../lib/overlayStack';
import { useRenderDocument } from '../lib/renderDocument';
import type { FoldSelectionState, GrayTipFoldGroup } from '../im-template/template/grayTipFold';

export interface GrayTipFoldContextMenuState {
  group: GrayTipFoldGroup;
  x: number;
  y: number;
  anchor: HTMLElement | null;
}

export function GrayTipFoldContextMenu({
  state,
  selectionState,
  onClose,
  onExpand,
  onCollapse,
  onToggleSelectGroup,
  onDisableFolding,
}: {
  state: GrayTipFoldContextMenuState;
  selectionState: FoldSelectionState;
  onClose: () => void;
  onExpand: (groupId: string) => void;
  onCollapse: (groupId: string) => void;
  onToggleSelectGroup: (group: GrayTipFoldGroup) => void;
  onDisableFolding: () => void;
}) {
  const { panel: menuRef } = useTabPanelMotion(
    JSON.stringify([state.group.id, state.group.expanded, state.x, state.y]),
  );
  const active = useTabActive();
  const doc = useRenderDocument();
  const layer = useOverlayLayer(active, 'menu');
  useSurfaceRemovalFade(menuRef, { enabled: active });
  useSurfaceOutside(menuRef, onClose, active);

  // 与 AvatarContextMenu 同款：fixed 定位后按渲染尺寸拉回窗口内。
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const win = el.ownerDocument.defaultView;
    if (!win) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    el.style.left = `${Math.min(
      Math.max(state.x, margin),
      Math.max(margin, win.innerWidth - rect.width - margin),
    )}px`;
    el.style.top = `${Math.min(
      Math.max(state.y, margin),
      Math.max(margin, win.innerHeight - rect.height - margin),
    )}px`;
  }, [active, state.x, state.y, menuRef]);

  if (!active) return null;
  const isShielded = state.group.kind === 'shielded-member';
  const allSelected = selectionState === 'all';
  const effectiveCount = state.group.effectiveCount ?? state.group.members.length;
  const syncPlaceholderCount = state.group.syncPlaceholderCount ?? 0;
  const isPureSyncPlaceholder =
    !isShielded && syncPlaceholderCount > 0 && syncPlaceholderCount === state.group.members.length;
  const countUnit = isShielded ? '条屏蔽消息' : isPureSyncPlaceholder ? '条同步水位占位' : '条提示';
  const expandText =
    isShielded && effectiveCount === 1
      ? '查看这条屏蔽消息'
      : `展开这 ${effectiveCount} ${countUnit}`;
  const collapseText =
    isShielded && effectiveCount === 1
      ? '收起这条屏蔽消息'
      : `收起这 ${effectiveCount} ${countUnit}`;
  const selectText =
    isShielded && effectiveCount === 1
      ? allSelected
        ? '取消选中'
        : '选中这条消息'
      : allSelected
        ? '取消选中整组'
        : '选中整组';
  return createPortal(
    <div
      ref={menuRef}
      data-weq-surface-motion="enter"
      role="menu"
      className="message-context-menu"
      style={{ left: state.x, top: state.y, zIndex: layer }}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
    >
      {state.group.expanded ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onCollapse(state.group.id);
          }}
        >
          <ChevronUp size={17} />
          <span>{collapseText}</span>
        </button>
      ) : (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onExpand(state.group.id);
          }}
        >
          <ChevronDown size={17} />
          <span>{expandText}</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onToggleSelectGroup(state.group);
        }}
      >
        {allSelected ? <Square size={17} /> : <CheckSquare size={17} />}
        <span>{selectText}</span>
      </button>
      {!isShielded ? (
        <>
          <div className="message-context-menu-separator" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              onDisableFolding();
            }}
          >
            <X size={17} />
            <span>关闭自动折叠</span>
          </button>
        </>
      ) : null}
    </div>,
    doc.body,
  );
}
