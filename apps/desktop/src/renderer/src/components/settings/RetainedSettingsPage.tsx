import { useEffect, useRef, type ReactNode } from 'react';
import { usePageState } from '../PageSnapshots.shared';
import { pageValue } from '../../lib/pageSnapshots';
import { useTabActive, useTabKeepMounted } from '../RetainedTabs.shared';
import type { ResolvedSettingsTarget, SettingsPageId } from './navigation';
import { revealSetting } from './searchTarget';
import { SettingsResetProvider } from './SettingsReset';

/** 页面由 RetainedTabs 保留；失活时不保留搜索观察器，再次进入不重复跳到旧命中。 */
export function RetainedSettingsPage({
  pageId,
  target,
  children,
  revision = 0,
  recordId,
}: {
  pageId: SettingsPageId;
  target: ResolvedSettingsTarget;
  children: ReactNode;
  revision?: number;
  recordId?: string;
}) {
  const active = useTabActive();
  const keepMounted = useTabKeepMounted();
  const visible = active || keepMounted;
  const root = useRef<HTMLDivElement>(null);
  const [applied, setApplied] = usePageState<string | null>(
    'search-applied',
    null,
    pageValue.optionalString,
  );
  const { section, item, settingId } = target;
  const request = JSON.stringify([target, revision, recordId]);
  const appliedRef = useRef<string | null>(applied);
  const lastPageSnapshot = useRef<string | null>(applied);
  if (lastPageSnapshot.current !== applied) {
    lastPageSnapshot.current = applied;
    appliedRef.current = applied;
  }
  useEffect(() => {
    if (!active || !root.current || section !== pageId || (!item && !settingId && !recordId))
      return;
    const shouldNavigate = appliedRef.current !== request;
    if (shouldNavigate)
      root.current.dispatchEvent(new Event('weq-page-navigation', { bubbles: true }));
    return revealSetting(
      root.current,
      { item, settingId, recordId },
      {
        navigate: shouldNavigate,
        onLocated: () => {
          if (appliedRef.current !== request) {
            appliedRef.current = request;
            setApplied(request);
          }
        },
      },
    );
  }, [active, section, item, settingId, pageId, request, setApplied, recordId]);
  return (
    <div
      hidden={!visible}
      inert={!active}
      ref={root}
      data-settings-page={pageId}
      className={`weq-settings-page${visible ? ' weq-settings-body' : ''}`}
    >
      <SettingsResetProvider page={pageId}>{children}</SettingsResetProvider>
    </div>
  );
}
