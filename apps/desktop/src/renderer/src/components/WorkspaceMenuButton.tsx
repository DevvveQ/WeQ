import { ListIcon } from '@phosphor-icons/react/dist/csr/List';
import { isMainNavigationItemId } from '@weq/service/main-navigation';
import { useWorkspaceMenu } from '../state/workspaceMenu';
import { WorkspaceStatusDot } from './WorkspaceStatusDot';
import { summarizeNavigationBadges } from '../lib/navigationBadges';
import {
  useWorkspaceAnnouncementBadge,
  useWorkspaceTaskBadge,
} from '../hooks/useWorkspaceEntryBadges';
import { preloadWorkspace } from './lazyWorkspaces.shared';
import { APP_NAVIGATION, resolveMainNavigationLayout } from '../lib/appNavigation';
import { usePreferenceValue } from '../lib/clientPreferences';
import type { MainView } from '../im-template/template/types';
import '../styles/rail-navigation.css';
import '../styles/workspace-menu.css';

export function WorkspaceMenuButton({
  activeView,
  legacyShowHome,
}: {
  activeView?: MainView;
  legacyShowHome?: boolean;
} = {}) {
  const taskBadge = useWorkspaceTaskBadge();
  const announcementBadge = useWorkspaceAnnouncementBadge();
  const { badge, description } = summarizeNavigationBadges([taskBadge, announcementBadge]);
  const anchor = useWorkspaceMenu((state) => state.anchor);
  const toggle = useWorkspaceMenu((state) => state.toggle);
  const rawMainNavigationLayout = usePreferenceValue('mainNavigationLayout');
  const mainNavigationLayout = resolveMainNavigationLayout(rawMainNavigationLayout, legacyShowHome);
  const activeMenuEntry =
    activeView &&
    isMainNavigationItemId(activeView) &&
    mainNavigationLayout.menu.includes(activeView)
      ? APP_NAVIGATION[activeView]
      : null;
  const currentSuffix = activeMenuEntry ? `（当前：${activeMenuEntry.label}）` : '';
  const label = `菜单${currentSuffix}${description}`;
  return (
    <button
      type="button"
      className={`weq-rail-button weq-workspace-menu-trigger${activeMenuEntry ? ' active' : ''}`}
      title={label}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={Boolean(anchor)}
      aria-current={activeMenuEntry ? 'page' : undefined}
      onPointerEnter={() => preloadWorkspace('export')}
      onFocus={() => preloadWorkspace('export')}
      onClick={(event) => toggle(event.currentTarget)}
    >
      <ListIcon size={24} weight={anchor || activeMenuEntry ? 'bold' : 'regular'} aria-hidden />
      <WorkspaceStatusDot badge={badge} />
    </button>
  );
}
