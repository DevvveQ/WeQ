import { useContext, type ReactElement } from 'react';
import { X } from 'lucide-react';
import { GroupFeatureSurface, type GroupFeaturePresentation } from './GroupFeatureSurface';
import { GROUP_FEATURE_FRAMES } from './groupDialogFrames.shared';
import { GroupNoticeActions } from './qq-actions/GroupNoticeActions';
import { withQQAccountScope } from './qq-actions/shared.shared';
import {
  ChatAvatarMenuContext,
  GroupHistoryNavigationContext,
  type ChatAvatarMenuOpen,
} from '../lib/chatNavigation';
import { DraftCloseContext, useDraftClose } from '../lib/draftClose';
import type { GroupBulletinWire } from '../lib/groupNotices';
export type { GroupBulletinWire, GroupBulletinImage } from '../lib/groupNotices';

export interface GroupAnnouncementsProps {
  embedded?: boolean;
  anchor?: HTMLElement | null;
  presentation?: GroupFeaturePresentation;
  groupCode: string;
  groupName: string;
  currentAnnouncement?: string | null;
  bulletins?: GroupBulletinWire[];
  bulletinsStatus?: 'loading' | 'error';
  initialNoticeId?: string;
  onClose: () => void;
  onLocate?: (seq: string | undefined, msgId: string) => void;
  /** 当前会话登记的头像菜单打开器；公告列表里的发布者复用它。 */
  avatarMenuContext?: ChatAvatarMenuOpen | null;
}
const ScopedGroupAnnouncements = withQQAccountScope(GroupAnnouncementsBody);
export function GroupAnnouncementsDialog(props: GroupAnnouncementsProps): ReactElement {
  return <ScopedGroupAnnouncements key={props.groupCode} {...props} />;
}
function GroupAnnouncementsBody({
  embedded,
  anchor,
  presentation,
  groupCode,
  groupName,
  currentAnnouncement,
  bulletins,
  bulletinsStatus,
  initialNoticeId,
  onClose,
  onLocate,
  avatarMenuContext,
}: GroupAnnouncementsProps): ReactElement {
  const closing = useDraftClose(onClose, null);
  const parentDrafts = useContext(DraftCloseContext);
  const history = useContext(GroupHistoryNavigationContext);
  const locate =
    onLocate ??
    (history
      ? (seq: string | undefined, msgId: string) =>
          history({ code: groupCode, name: groupName }, { msgId, msgSeq: seq ?? '0' })
      : undefined);
  return (
    <DraftCloseContext.Provider value={embedded && parentDrafts ? parentDrafts : closing.drafts}>
      <ChatAvatarMenuContext.Provider value={avatarMenuContext ?? null}>
        <GroupFeatureSurface
          embedded={embedded}
          presentation={presentation}
          anchor={anchor}
          title={GROUP_FEATURE_FRAMES.announcements.title}
          className={GROUP_FEATURE_FRAMES.announcements.layerClass(presentation)}
          onClose={closing.requestClose}
        >
          <section
            className={GROUP_FEATURE_FRAMES.announcements.frameClass}
            role={GROUP_FEATURE_FRAMES.announcements.role(embedded)}
            aria-label={GROUP_FEATURE_FRAMES.announcements.ariaLabel(groupName)}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <header>
              <div>
                <strong>{GROUP_FEATURE_FRAMES.announcements.title}</strong>
                <span>{groupName}</span>
              </div>
              <button
                className="icon-button"
                type="button"
                title={GROUP_FEATURE_FRAMES.announcements.closeTitle}
                aria-label={GROUP_FEATURE_FRAMES.announcements.closeLabel}
                onClick={closing.requestClose}
              >
                <X size={18} />
              </button>
            </header>
            <div className="group-announcements-body">
              <GroupNoticeActions
                groupId={Number(groupCode)}
                groupName={groupName}
                currentAnnouncement={currentAnnouncement}
                bulletins={bulletins}
                bulletinsStatus={bulletinsStatus}
                initialNoticeId={initialNoticeId}
                preserveDraft={presentation === 'popover'}
                onLocate={locate}
              />
            </div>
          </section>
        </GroupFeatureSurface>
      </ChatAvatarMenuContext.Provider>
    </DraftCloseContext.Provider>
  );
}
