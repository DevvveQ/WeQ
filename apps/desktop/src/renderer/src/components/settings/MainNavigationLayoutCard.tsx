import { useState, type DragEvent, type KeyboardEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  LayoutGrid,
  Lock,
  Pin,
  PinOff,
  Settings,
  SlidersHorizontal,
} from 'lucide-react';
import {
  moveMainNavigationItem,
  normalizeMainNavigationLayout,
  reorderMainNavigationItem,
  toggleMainNavigationZone,
  type CustomizableMainNavigationId,
  type MainNavigationZone,
} from '@weq/service/main-navigation';
import { APP_NAVIGATION } from '../../lib/appNavigation';
import { changePreference, usePreferenceValue } from '../../lib/clientPreferences';
import { Card } from './controls';
import '../../styles/main-navigation-settings.css';

interface DragState {
  id: CustomizableMainNavigationId;
  from: MainNavigationZone;
}

export function MainNavigationLayoutCard() {
  const rawLayout = usePreferenceValue('mainNavigationLayout');
  const layout = normalizeMainNavigationLayout(rawLayout);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [dropZone, setDropZone] = useState<MainNavigationZone | null>(null);
  const [dropTargetId, setDropTargetId] = useState<CustomizableMainNavigationId | null>(null);

  const commit = (next: typeof layout) => {
    void changePreference('mainNavigationLayout', next);
  };

  const clearDrag = () => {
    setDrag(null);
    setDropZone(null);
    setDropTargetId(null);
  };

  const handleZoneDrop = (zone: MainNavigationZone, event: DragEvent) => {
    event.preventDefault();
    if (drag) {
      commit(moveMainNavigationItem(layout, drag.id, zone));
    }
    clearDrag();
  };

  const handleItemDrop = (
    zone: MainNavigationZone,
    targetId: CustomizableMainNavigationId,
    index: number,
    event: DragEvent,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (drag && drag.id !== targetId) {
      commit(moveMainNavigationItem(layout, drag.id, zone, index));
    }
    clearDrag();
  };

  const handleHandleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    zone: MainNavigationZone,
    id: CustomizableMainNavigationId,
  ) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      commit(reorderMainNavigationItem(layout, zone, id, -1));
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      commit(reorderMainNavigationItem(layout, zone, id, 1));
    }
  };

  const MessagesIcon = APP_NAVIGATION.messages.icon;

  const renderZoneList = (
    zone: MainNavigationZone,
    ids: readonly CustomizableMainNavigationId[],
  ) => {
    const isRail = zone === 'rail';
    const zoneLabel = isRail ? '左栏入口' : '菜单工具区';
    return (
      <ol
        className={`weq-nav-zone-list${dropZone === zone && !dropTargetId ? ' is-zone-target' : ''}`}
        aria-label={zoneLabel}
        onDragOver={(event) => {
          if (!drag) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setDropZone(zone);
          setDropTargetId(null);
        }}
        onDrop={(event) => handleZoneDrop(zone, event)}
      >
        {isRail ? (
          <li className="weq-nav-item is-locked" data-nav-id="messages">
            <span className="weq-nav-item-lock" aria-hidden>
              <Lock size={13} />
            </span>
            <span className="weq-nav-item-icon" aria-hidden>
              <MessagesIcon size={16} strokeWidth={1.75} />
            </span>
            <span className="weq-nav-item-label">{APP_NAVIGATION.messages.label}</span>
            <span className="weq-nav-locked-badge">锁定 · 首位</span>
          </li>
        ) : null}

        {ids.map((id, index) => {
          const entry = APP_NAVIGATION[id];
          const Icon = entry.icon;
          const isDragging = drag?.id === id;
          const isTarget = dropTargetId === id && drag?.id !== id;
          return (
            <li
              key={id}
              data-nav-id={id}
              className={[
                'weq-nav-item',
                isDragging ? 'is-dragging' : '',
                isTarget ? 'is-target' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onDragEnd={clearDrag}
              onDragOver={(event) => {
                if (!drag) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'move';
                setDropZone(zone);
                setDropTargetId(id);
              }}
              onDrop={(event) => handleItemDrop(zone, id, index, event)}
            >
              <button
                type="button"
                className="weq-nav-drag-handle"
                draggable
                title="拖动或按上下方向键调整顺序"
                aria-label={`拖动调整${entry.label}顺序`}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', id);
                  setDrag({ id, from: zone });
                }}
                onKeyDown={(event) => handleHandleKeyDown(event, zone, id)}
              >
                <GripVertical size={14} aria-hidden />
              </button>
              <span className="weq-nav-item-icon" aria-hidden>
                <Icon size={16} strokeWidth={1.75} />
              </span>
              <span className="weq-nav-item-label">{entry.label}</span>
              <div className="weq-nav-item-actions">
                <button
                  type="button"
                  className="weq-nav-order-btn"
                  title={`上移${entry.label}`}
                  aria-label={`上移${entry.label}`}
                  disabled={index === 0}
                  onClick={() => commit(reorderMainNavigationItem(layout, zone, id, -1))}
                >
                  <ArrowUp size={13} aria-hidden />
                </button>
                <button
                  type="button"
                  className="weq-nav-order-btn"
                  title={`下移${entry.label}`}
                  aria-label={`下移${entry.label}`}
                  disabled={index === ids.length - 1}
                  onClick={() => commit(reorderMainNavigationItem(layout, zone, id, 1))}
                >
                  <ArrowDown size={13} aria-hidden />
                </button>
                <button
                  type="button"
                  className={`weq-nav-move-btn${isRail ? '' : ' is-pin'}`}
                  title={isRail ? `将${entry.label}移回菜单工具区` : `将${entry.label}固定到左栏`}
                  aria-label={isRail ? `将${entry.label}移至菜单` : `将${entry.label}固定到左栏`}
                  onClick={() => commit(toggleMainNavigationZone(layout, id))}
                >
                  {isRail ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />}
                  <span>{isRail ? '移至菜单' : '固定左栏'}</span>
                </button>
              </div>
            </li>
          );
        })}

        {!isRail && ids.length === 0 ? (
          <li className="weq-nav-empty-drop">全部入口都已固定到左栏；可拖回此处收纳。</li>
        ) : null}

        {isRail ? (
          <li
            className="weq-nav-item is-locked is-locked-footer"
            data-nav-id="settings-menu-locked"
          >
            <span className="weq-nav-item-lock" aria-hidden>
              <Lock size={13} />
            </span>
            <span className="weq-nav-item-icon" aria-hidden>
              <Settings size={15} strokeWidth={1.75} />
            </span>
            <span className="weq-nav-item-label">
              设置与菜单
              <small className="weq-nav-item-sub">
                <LayoutGrid size={11} aria-hidden />
                固定在左栏底部，不可隐藏或移除
              </small>
            </span>
            <span className="weq-nav-locked-badge">锁定 · 底部</span>
          </li>
        ) : null}
      </ol>
    );
  };

  return (
    <Card
      title="主导航与菜单布局"
      desc="选择入口放在左栏还是左下角「菜单 → 工具区」，支持拖动或点击箭头排序，修改即刻生效并跨端同步。"
      icon={<SlidersHorizontal size={15} strokeWidth={1.8} />}
      resetId="main-navigation-layout"
      settingId="main-navigation-layout"
    >
      <div className="weq-nav-customizer">
        <section className="weq-nav-zone" aria-label="左栏设置区">
          <header className="weq-nav-zone-head">
            <strong>左栏</strong>
            <span>{layout.rail.length + 1} 项主入口 + 底部设置与菜单</span>
          </header>
          {renderZoneList('rail', layout.rail)}
        </section>

        <section className="weq-nav-zone" aria-label="菜单工具区设置区">
          <header className="weq-nav-zone-head">
            <strong>菜单 → 工具区</strong>
            <span>{layout.workspace.length} 项收纳入口</span>
          </header>
          {renderZoneList('workspace', layout.workspace)}
        </section>
      </div>
    </Card>
  );
}
