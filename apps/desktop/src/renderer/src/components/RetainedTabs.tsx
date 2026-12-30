import { useId, useState, type ReactNode, type RefObject } from 'react';
import { PageSnapshotScope } from './PageSnapshots';
import { PageScrollSnapshot } from './PageScrollSnapshot';
import {
  useTabActive,
  useTabKeepMounted,
  TabActivityContext,
  TabKeepMountedContext,
} from './RetainedTabs.shared';

export function TabActivity({
  active,
  keepMounted = false,
  children,
}: {
  active: boolean;
  keepMounted?: boolean;
  children?: ReactNode;
}) {
  const parentActive = useTabActive();
  const parentKeepMounted = useTabKeepMounted();
  const nextActive = parentActive && active;
  // 仅单栏紧邻顶层的 1 层底层通过 keepMounted 保留 DOM 挂载；内部非活动分支不因外层 keepMounted 而被复活。
  const nextKeepMounted = active ? parentKeepMounted : parentActive && keepMounted;
  return (
    <TabActivityContext.Provider value={nextActive}>
      <TabKeepMountedContext.Provider value={nextKeepMounted}>
        {children}
      </TabKeepMountedContext.Provider>
    </TabActivityContext.Provider>
  );
}

/** 仅挂载活动页；旧名称保留给现有调用方，现场改由轻量磁盘快照恢复。 */
export function RetainedTabs({
  activeKey,
  children,
  scrollable = false,
  snapshotKey,
  animateSwitch = false,
  panelRef,
}: {
  activeKey: string;
  children: ReactNode;
  scrollable?: boolean;
  snapshotKey?: string;
  /** 仅供没有外层转场的同级标签页使用。 */
  animateSwitch?: boolean;
  panelRef?: RefObject<HTMLDivElement | null>;
}) {
  const id = useId();
  const active = useTabActive();
  const keepMounted = useTabKeepMounted();
  const [motion, setMotion] = useState({ key: activeKey, switching: false });
  if (animateSwitch && motion.key !== activeKey)
    setMotion({ key: activeKey, switching: active && children != null });
  if ((!active && !keepMounted) || children == null) return null;
  return (
    <PageSnapshotScope key={activeKey} name={`${snapshotKey ?? id}:${activeKey}`}>
      <PageScrollSnapshot
        panel
        scrollRef={panelRef}
        className={animateSwitch && motion.switching ? 'weq-surface-switch' : undefined}
        style={{
          display: 'flex',
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          flexDirection: 'column',
          height: '100%',
          overflowY: scrollable ? 'auto' : undefined,
          overflowX: scrollable ? 'hidden' : undefined,
        }}
      >
        {children}
      </PageScrollSnapshot>
    </PageSnapshotScope>
  );
}
