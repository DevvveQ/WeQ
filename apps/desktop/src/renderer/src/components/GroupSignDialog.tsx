import { X } from 'lucide-react';
import { ChatAvatarMenuContext, type ChatAvatarMenuOpen } from '../lib/chatNavigation';
import { GroupFeatureSurface, type GroupFeaturePresentation } from './GroupFeatureSurface';
import { GROUP_FEATURE_FRAMES } from './groupDialogFrames.shared';
import { GroupReadTools } from './qq-actions/GroupReadTools';
import { withQQAccountScope } from './qq-actions/shared.shared';
import '../styles/group-sign.css';

function GroupSignDialogBody({
  embedded,
  anchor,
  presentation,
  groupCode,
  groupName,
  onClose,
  avatarMenuContext,
}: {
  embedded?: boolean;
  anchor?: HTMLElement | null;
  presentation?: GroupFeaturePresentation;
  groupCode: string;
  groupName: string;
  onClose: () => void;
  avatarMenuContext?: ChatAvatarMenuOpen | null;
}) {
  return (
    <ChatAvatarMenuContext.Provider value={avatarMenuContext ?? null}>
      <GroupFeatureSurface
        embedded={embedded}
        presentation={presentation}
        anchor={anchor}
        title={GROUP_FEATURE_FRAMES.sign.title}
        className={GROUP_FEATURE_FRAMES.sign.layerClass(presentation)}
        onClose={onClose}
      >
        <section
          className={GROUP_FEATURE_FRAMES.sign.frameClass}
          role={GROUP_FEATURE_FRAMES.sign.role(embedded)}
          aria-label={GROUP_FEATURE_FRAMES.sign.ariaLabel(groupName)}
        >
          <header>
            <div>
              <strong>{GROUP_FEATURE_FRAMES.sign.title}</strong>
              <span>{groupName}</span>
            </div>
            <button
              type="button"
              className="icon-button"
              title={GROUP_FEATURE_FRAMES.sign.closeTitle}
              aria-label={GROUP_FEATURE_FRAMES.sign.closeLabel}
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </header>
          <div className="weq-group-sign-body">
            <GroupReadTools
              key={groupCode}
              groupId={Number(groupCode)}
              groupName={groupName}
              signing
            />
          </div>
        </section>
      </GroupFeatureSurface>
    </ChatAvatarMenuContext.Provider>
  );
}

export const GroupSignDialog = withQQAccountScope(GroupSignDialogBody);
