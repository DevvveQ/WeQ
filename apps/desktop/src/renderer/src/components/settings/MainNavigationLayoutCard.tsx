import { useState, type DragEvent, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Lock, Menu } from 'lucide-react';
import {
  allowedZonesForMainNavigationId,
  canPlaceInZone,
  isMainNavigationVisible,
  isToolNavigationId,
  moveMainNavigationItem,
  normalizeMainNavigationLayout,
  reorderMainNavigationItem,
  setTasksPlacement,
  type MainNavigationItemId,
  type MainNavigationZone,
  type TasksPlacement,
} from '@weq/service/main-navigation';
import { APP_NAVIGATION } from '../../lib/appNavigation';
import { changePreference, usePreferenceValue } from '../../lib/clientPreferences';
import { client } from '../../trpc/client';
import { SegmentedControl } from '../SegmentedControl';
import { Card, Row } from './controls';
import { SETTINGS_PAGE_ICONS } from './pageIcons.shared';
import { SharedDisplayToggle } from './SharedDisplayToggle';
import '../../styles/main-navigation-settings.css';

const MainNavigationIcon = SETTINGS_PAGE_ICONS['main-navigation'];

interface DragState {
  id: MainNavigationItemId;
  from: MainNavigationZone;
}

const ZONE_META: Record<
  MainNavigationZone,
  { title: string; subtitle: string; emptyText: string }
> = {
  top: {
    title: '置顶',
    subtitle: '左栏上半主导航',
    emptyText: '可把独立页面或「设置」拖放至此置顶显示。',
  },
  bottom: {
    title: '置底',
    subtitle: '左栏下半主导航（菜单按钮上方）',
    emptyText: '可把低频页面或「设置」拖放至此靠底显示。',
  },
  menu: {
    title: '菜单',
    subtitle: '左下角「菜单」弹窗工具区',
    emptyText: '暂无收纳入口；可将页面、工具或「设置」移入此处。',
  },
  hidden: {
    title: '隐藏',
    subtitle: '不在左栏与菜单中展示',
    emptyText: '暂无隐藏入口；不需要的页面或工具可隐藏于此。',
  },
};

const ZONE_LABELS: Record<MainNavigationZone, string> = {
  top: '置顶',
  bottom: '置底',
  menu: '菜单',
  hidden: '隐藏',
};

const TASKS_PLACEMENT_OPTIONS = [
  { value: 'menu-expanded', label: '菜单内展开卡片' },
  { value: 'menu-entry', label: '菜单工具入口' },
  { value: 'hidden', label: '隐藏' },
] as const satisfies readonly { value: TasksPlacement; label: string }[];

export function MainNavigationLayoutCard() {
  const rawLayout = usePreferenceValue('mainNavigationLayout');
  const layout = normalizeMainNavigationLayout(rawLayout);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [dropZone, setDropZone] = useState<MainNavigationZone | null>(null);
  const [dropTargetId, setDropTargetId] = useState<MainNavigationItemId | null>(null);

  const commit = (next: typeof layout) => {
    const prevHomeVisible = isMainNavigationVisible(layout, 'home');
    const nextHomeVisible = isMainNavigationVisible(next, 'home');
    void changePreference('mainNavigationLayout', next);
    if (prevHomeVisible !== nextHomeVisible) {
      void client?.bootstrap?.setHomeSettings
        ?.mutate?.({ showHome: nextHomeVisible })
        ?.catch?.(() => {});
    }
  };

  const clearDrag = () => {
    setDrag(null);
    setDropZone(null);
    setDropTargetId(null);
  };

  const handleZoneDrop = (zone: MainNavigationZone, event: DragEvent) => {
    event.preventDefault();
    if (drag && canPlaceInZone(drag.id, zone)) {
      commit(moveMainNavigationItem(layout, drag.id, zone));
    }
    clearDrag();
  };

  const handleItemDrop = (
    zone: MainNavigationZone,
    targetId: MainNavigationItemId,
    index: number,
    event: DragEvent,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (drag && drag.id !== targetId && canPlaceInZone(drag.id, zone)) {
      // moveMainNavigationItem 先移除原条目再按索引插入：同区向下拖拽需减 1，保证始终落在目标顶边指示线之前。
      const sourceIndex =
        drag.from === zone
          ? (layout[zone] as readonly MainNavigationItemId[]).indexOf(drag.id)
          : -1;
      const insertIndex = sourceIndex >= 0 && sourceIndex < index ? index - 1 : index;
      commit(moveMainNavigationItem(layout, drag.id, zone, insertIndex));
    }
    clearDrag();
  };

  const handleHandleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    zone: MainNavigationZone,
    id: MainNavigationItemId,
  ) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      commit(reorderMainNavigationItem(layout, zone, id, -1));
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      commit(reorderMainNavigationItem(layout, zone, id, 1));
    }
  };

  const renderZone = (zone: MainNavigationZone) => {
    const meta = ZONE_META[zone];
    const ids: readonly MainNavigationItemId[] = layout[zone];
    const dragAllowed = drag ? canPlaceInZone(drag.id, zone) : false;

    return (
      <section key={zone} className="weq-nav-zone" aria-label={meta.title}>
        <header className="weq-nav-zone-head">
          <strong>{meta.title}</strong>
          <span>
            {meta.subtitle}（{ids.length} 项）
          </span>
        </header>
        <ol
          className={[
            'weq-nav-zone-list',
            dropZone === zone && !dropTargetId && dragAllowed ? 'is-zone-target' : '',
            drag && !dragAllowed ? 'is-zone-forbidden' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          aria-label={meta.title}
          onDragOver={(event) => {
            if (!drag || !canPlaceInZone(drag.id, zone)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setDropZone(zone);
            setDropTargetId(null);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDropZone((current) => (current === zone ? null : current));
              setDropTargetId(null);
            }
          }}
          onDrop={(event) => handleZoneDrop(zone, event)}
        >
          {ids.map((id, index) => {
            const entry = APP_NAVIGATION[id];
            const Icon = entry.icon;
            const isDragging = drag?.id === id;
            const isTarget = dropTargetId === id && drag?.id !== id && dragAllowed;
            const allowedZones = allowedZonesForMainNavigationId(id);
            const isToolOnly = isToolNavigationId(id);
            return (
              <li
                key={id}
                data-nav-id={id}
                data-nav-zone={zone}
                className={[
                  'weq-nav-item',
                  isDragging ? 'is-dragging' : '',
                  isTarget ? 'is-target' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onDragEnd={clearDrag}
                onDragOver={(event) => {
                  if (!drag || !canPlaceInZone(drag.id, zone)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  event.dataTransfer.dropEffect = 'move';
                  setDropZone(zone);
                  setDropTargetId(id);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDropTargetId((current) => (current === id ? null : current));
                  }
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
                <span className="weq-nav-item-label">
                  <span>{entry.label}</span>
                  {isToolOnly ? <small className="weq-nav-item-tag">工具</small> : null}
                  {id === 'settings' ? <small className="weq-nav-item-tag">不可隐藏</small> : null}
                </span>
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
                  <div
                    className="weq-nav-zone-switch"
                    role="group"
                    aria-label={`${entry.label}位置`}
                  >
                    {allowedZones.map((option) => (
                      <button
                        key={option}
                        type="button"
                        className={`weq-nav-zone-pill${option === zone ? ' is-active' : ''}`}
                        aria-pressed={option === zone}
                        aria-label={`将${entry.label}设为${ZONE_LABELS[option]}`}
                        onClick={() => {
                          if (option !== zone) commit(moveMainNavigationItem(layout, id, option));
                        }}
                      >
                        {ZONE_LABELS[option]}
                      </button>
                    ))}
                  </div>
                </div>
              </li>
            );
          })}

          {ids.length === 0 ? <li className="weq-nav-empty-drop">{meta.emptyText}</li> : null}

          {zone === 'bottom' ? (
            <li className="weq-nav-item is-locked" data-nav-id="tools">
              <span className="weq-nav-item-lock" aria-hidden>
                <Lock size={13} />
              </span>
              <span className="weq-nav-item-icon" aria-hidden>
                <Menu size={15} strokeWidth={1.75} />
              </span>
              <span className="weq-nav-item-label">
                <span>菜单</span>
                <small className="weq-nav-item-sub">固定在左栏最底部，不可隐藏或移出</small>
              </span>
              <span className="weq-nav-locked-badge">固定在最底</span>
            </li>
          ) : null}
        </ol>
      </section>
    );
  };

  return (
    <Card
      title="主导航与菜单布局"
      desc="调整左栏置顶、置底、菜单与隐藏入口及顺序，修改自动保存并跨端同步。"
      icon={<MainNavigationIcon size={15} strokeWidth={1.8} />}
      resetId="main-navigation-layout"
      settingId="main-navigation-layout"
    >
      <Row
        settingId="show-global-search"
        label="显示全局搜索"
        desc="关闭后隐藏标题栏全局搜索框，仍可通过 ⌘K / Ctrl+K 临时唤出。"
        control={<SharedDisplayToggle name="showGlobalSearch" label="显示全局搜索" />}
      />
      <Row
        settingId="main-navigation-tasks"
        label="任务入口形态"
        desc="选择任务面板在左下角菜单中的呈现方式（不可放入主导航）。"
        control={
          <SegmentedControl<TasksPlacement>
            label="任务入口形态"
            value={layout.tasksPlacement}
            options={TASKS_PLACEMENT_OPTIONS}
            onChange={(next) => commit(setTasksPlacement(layout, next))}
          />
        }
      />
      <div className="weq-nav-customizer">
        {(['top', 'bottom', 'menu', 'hidden'] as const).map(renderZone)}
      </div>
    </Card>
  );
}
