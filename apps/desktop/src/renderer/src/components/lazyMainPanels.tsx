import { lazy, Suspense, useEffect, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Clapperboard, Images, X } from 'lucide-react';
import { isDatalineUid } from '@weq/codec';
import { lazyPanel } from '../lib/lazyPanel';
import type { OverlayAnchor } from '../lib/overlayAnchor.shared';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import { Modal } from './Dialog';
import { DeferredSurfaceLoading } from './DeferredSurfaceLoading';
import { surfaceLoading } from './DeferredSurfaceLoading.shared';
import { PanelLoading } from './LoadingIndicator';
import { MediaPreviewShell } from './MediaPreviewShell';
import { canDetachMediaPreview } from './mediaPreviewStore.shared';
import { MemberProfileCardFrame } from './MemberProfileCardFrame';
import { MessageHistorySurface } from './MessageHistorySurface';
import { WorkspacePage } from './WorkspacePages';
import { GAP_MESSAGES_WIDTH, GROUP_SPEECH_PREVIEW_WIDTH } from './compose/GapMessagesModal.shared';
import { GroupFeatureSurface, type GroupFeaturePresentation } from './GroupFeatureSurface';
import {
  GROUP_EVENTS_FRAME,
  GROUP_FEATURE_FRAMES,
  GROUP_LEFT_MEMBERS_FRAME,
} from './groupDialogFrames.shared';
import { OverlayLayer } from './OverlayLayer';
import { ChatRecordsHeader } from './search/ChatRecordsHeader';
import { ConversationRenderBoundary } from './ConversationRenderBoundary';
import '../styles/composition-workspace.css';
import '../styles/conversation-settings.css';
import '../styles/group-events-frame.css';
import '../styles/group-left-members.css';
import '../styles/group-sign.css';

const MailContent = lazy(() =>
  import('../views/MailView').then((module) => ({ default: module.MailWorkspace })),
);
export function MailWorkspace(props: ComponentProps<typeof MailContent>) {
  const [visited, setVisited] = useState(props.active);
  useEffect(() => {
    if (props.active) setVisited(true);
  }, [props.active]);
  return props.active || visited ? (
    <Suspense fallback={props.active ? <PanelLoading /> : null}>
      <MailContent {...props} />
    </Suspense>
  ) : null;
}

const CompositionContent = lazy(() =>
  import('./mergeForward/CompositionWorkspace').then((module) => ({
    default: module.CompositionWorkspace,
  })),
);

function CompositionLoading({ onClose }: { onClose: () => void }) {
  const mobile = useMobileWebLayout();
  const content = (
    <section className="weq-composition-workspace is-fallback" aria-label="合成聊天记录">
      <header className="weq-composition-head">
        <strong>合成聊天记录</strong>
        <span className="weq-composition-spacer" />
        <button type="button" className="icon-button" aria-label="关闭合成窗口" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <PanelLoading />
    </section>
  );
  return mobile ? (
    <WorkspacePage title="合成聊天记录" onClose={onClose} mobileChrome>
      {content}
    </WorkspacePage>
  ) : (
    content
  );
}

export function CompositionWorkspace(props: ComponentProps<typeof CompositionContent>) {
  const requested = Boolean(props.popup || props.fallback || props.incoming?.length);
  const [visited, setVisited] = useState(requested);
  useEffect(() => {
    if (requested) setVisited(true);
  }, [requested]);
  if (!requested && !visited) return null;
  const loading = <PanelLoading />;
  return (
    <Suspense
      fallback={
        props.popup ? (
          createPortal(loading, props.popup.document.body)
        ) : props.fallback ? (
          <CompositionLoading onClose={props.onClose} />
        ) : null
      }
    >
      <CompositionContent {...props} />
    </Suspense>
  );
}

type QzoneAlbumDialogProps = ComponentProps<typeof import('./QzoneAlbumDialog').QzoneAlbumDialog>;
const QzoneAlbumContent = lazyPanel<QzoneAlbumDialogProps>(
  () => import('./QzoneAlbumDialog').then((m) => ({ default: m.QzoneAlbumDialog })),
  ({ onClose, embedded, active, presentation = 'page' }) =>
    active === false ? null : embedded ? (
      <PanelLoading startup={false} />
    ) : (
      <Modal
        presentation={presentation}
        title="空间相册"
        deferredPlaceholder
        onClose={onClose}
        width={1080}
        labelledBy="weq-qzone-album-title"
      >
        <div className="weq-qzone-album">
          <header className="weq-qzone-album-head">
            <span className="weq-qzone-album-title">
              <span className="weq-qzone-album-title-icon" aria-hidden="true">
                <Images size={16} />
              </span>
              <strong id="weq-qzone-album-title">空间相册</strong>
            </span>
            <button type="button" className="weq-compose-x" onClick={onClose} aria-label="关闭">
              <X size={17} />
            </button>
          </header>
          <PanelLoading startup={false} />
        </div>
      </Modal>
    ),
);

export function QzoneAlbumDialog(props: QzoneAlbumDialogProps) {
  return props.open ? <QzoneAlbumContent {...props} /> : null;
}
export const GroupAlbumDialog = lazyPanel<
  ComponentProps<typeof import('./GroupAlbumDialog').GroupAlbumDialog>
>(
  () => import('./GroupAlbumDialog').then((m) => ({ default: m.GroupAlbumDialog })),
  surfaceLoading('群相册', { presentation: 'sidecar' }),
);
export const GroupAlbumFeedDialog = lazyPanel<
  ComponentProps<typeof import('./GroupAlbumFeedDialog').GroupAlbumFeedDialog>
>(
  () => import('./GroupAlbumFeedDialog').then((m) => ({ default: m.GroupAlbumFeedDialog })),
  surfaceLoading('群相册动态', { presentation: 'sidecar' }),
);
export const GroupFileDialog = lazyPanel<
  ComponentProps<typeof import('./GroupFileDialog').GroupFileDialog>
>(
  () => import('./GroupFileDialog').then((m) => ({ default: m.GroupFileDialog })),
  surfaceLoading('群文件', { presentation: 'sidecar' }),
);
export const GroupLuckyWordDialog = lazyPanel<
  ComponentProps<typeof import('./GroupLuckyWordDialog').GroupLuckyWordDialog>
>(
  () => import('./GroupLuckyWordDialog').then((m) => ({ default: m.GroupLuckyWordDialog })),
  surfaceLoading('群幸运字符', { presentation: 'sidecar' }),
);
export const FriendLuckyWordDialog = lazyPanel<
  ComponentProps<typeof import('./FriendLuckyWordDialog').default>
>(
  () => import('./FriendLuckyWordDialog').then((m) => ({ default: m.default })),
  surfaceLoading('私聊幸运字符', { presentation: 'sidecar' }),
);
function ProfileLoading({
  onClose,
  anchor,
  className,
  label = '用户资料',
}: {
  onClose: () => void;
  anchor?: HTMLElement | OverlayAnchor | null;
  className?: string;
  label?: string;
}) {
  return (
    <OverlayLayer
      presentation="popover"
      fade={false}
      deferredPlaceholder
      anchor={anchor}
      className={className}
      onClose={onClose}
    >
      <section
        className="weq-member-pop weq-contact-card weq-profile-loading-card"
        role="dialog"
        aria-label={label}
        aria-busy="true"
      >
        <PanelLoading>正在加载名片…</PanelLoading>
      </section>
    </OverlayLayer>
  );
}

function DeviceProfileLoading({ onClose }: { onClose: () => void }) {
  return (
    <OverlayLayer
      presentation="modal"
      fade={false}
      deferredPlaceholder
      className="weq-profile-layer"
      onClose={onClose}
    >
      <section className="weq-profile-dialog" role="dialog" aria-label="设备信息" aria-busy="true">
        <PanelLoading>正在加载名片…</PanelLoading>
      </section>
    </OverlayLayer>
  );
}

function MemberProfileLoading({
  anchor,
  onClose,
}: Pick<ComponentProps<typeof MemberProfileCardFrame>, 'anchor' | 'onClose'>) {
  return (
    <MemberProfileCardFrame anchor={anchor} onClose={onClose} loading>
      <PanelLoading>正在加载名片…</PanelLoading>
    </MemberProfileCardFrame>
  );
}

function GroupMemberDialogLoading({
  title,
  subtitle,
  presentation,
  hasFooter = false,
  onClose,
}: {
  title: string;
  subtitle?: string;
  presentation?: 'modal' | 'popover';
  hasFooter?: boolean;
  onClose: () => void;
}) {
  return (
    <OverlayLayer
      fade={false}
      deferredPlaceholder
      presentation={presentation}
      title={title}
      className="modal-scrim group-member-scrim"
      onClose={onClose}
    >
      <section
        className="group-member-dialog"
        role="dialog"
        aria-label={title}
        aria-modal={presentation !== 'popover' ? true : undefined}
        aria-busy="true"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="group-member-header">
          <div>
            <strong>{title}</strong>
            {subtitle ? <span>{subtitle}</span> : null}
          </div>
          <button className="icon-button" type="button" title="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="group-member-body">
          <PanelLoading startup={false} />
        </div>
        {hasFooter ? (
          <footer className="group-member-actions" aria-hidden="true">
            <button type="button" disabled tabIndex={-1}>
              取消
            </button>
          </footer>
        ) : null}
      </section>
    </OverlayLayer>
  );
}

export const ContactProfileDialog = lazyPanel<
  ComponentProps<typeof import('../im-template/template/profilePanes').ContactProfileDialog>
>(
  () =>
    import('../im-template/template/profilePanes').then((m) => ({
      default: m.ContactProfileDialog,
    })),
  ({ contact, embedded, onClose }) => {
    if (embedded) return <PanelLoading />;
    if (!contact) return null;
    if (contact.identityLabel === '设备' || isDatalineUid(contact.id)) {
      return <DeviceProfileLoading onClose={onClose} />;
    }
    return (
      <MemberProfileLoading
        anchor={{
          x: Math.max(10, window.innerWidth / 2 - 180),
          y: Math.max(10, window.innerHeight / 2 - 220),
        }}
        onClose={onClose}
      />
    );
  },
);
export const GroupProfileDialog = lazyPanel<
  ComponentProps<typeof import('./groupProfile/GroupProfileSurface').GroupProfileSurface>
>(
  () =>
    import('./groupProfile/GroupProfileSurface').then((m) => ({ default: m.GroupProfileSurface })),
  ({ conversation, embedded, anchor, onClose }) =>
    embedded ? (
      <PanelLoading />
    ) : conversation ? (
      <ProfileLoading
        anchor={anchor}
        className="weq-profile-layer weq-group-profile-layer"
        label="群资料"
        onClose={onClose}
      />
    ) : null,
);
export const MemberProfileCard = lazyPanel<
  ComponentProps<typeof import('./MemberProfileCard').MemberProfileCard>
>(
  () => import('./MemberProfileCard').then((m) => ({ default: m.MemberProfileCard })),
  ({ anchor, onClose }) => <MemberProfileLoading anchor={anchor} onClose={onClose} />,
);
export const ConversationIdentityCard = lazyPanel<
  ComponentProps<typeof import('./ConversationIdentityCard').ConversationIdentityCard>
>(
  () => import('./ConversationIdentityCard').then((m) => ({ default: m.ConversationIdentityCard })),
  ({ anchor, onClose }) => (
    <ProfileLoading
      anchor={anchor}
      className="weq-member-pop-scrim"
      label="会话资料"
      onClose={onClose}
    />
  ),
);
export const SpecialConversationPreview = lazyPanel<
  ComponentProps<typeof import('./SpecialConversationPreview').SpecialConversationPreview>
>(
  () =>
    import('./SpecialConversationPreview').then((m) => ({ default: m.SpecialConversationPreview })),
  surfaceLoading('预览会话', { presentation: 'floating', width: GAP_MESSAGES_WIDTH }),
);
export const CloneMemberProfileCard = lazyPanel<
  ComponentProps<typeof import('../views/agentlab/CloneMemberProfileCard').CloneMemberProfileCard>
>(
  () =>
    import('../views/agentlab/CloneMemberProfileCard').then((m) => ({
      default: m.CloneMemberProfileCard,
    })),
  ({ anchor, onClose }) => <MemberProfileLoading anchor={anchor} onClose={onClose} />,
);
const GroupTodosContent = lazy(() =>
  import('./qq-actions/GroupActions').then((m) => ({ default: m.GroupTodos })),
);
export function GroupTodos(props: ComponentProps<typeof GroupTodosContent>) {
  return (
    <Suspense
      fallback={
        props.showSummary === false ? null : (
          <section
            className="weq-group-summary weq-group-todos"
            aria-label="群待办"
            aria-busy="true"
          >
            <button type="button" disabled>
              <strong>待办</strong>
              <span className="weq-todo-summary" role="status">
                读取中…
              </span>
              <ChevronRight size={14} aria-hidden />
            </button>
          </section>
        )
      }
    >
      <GroupTodosContent {...props} />
    </Suspense>
  );
}
export const MediaPreview = lazyPanel<ComponentProps<typeof import('./MediaPreview').MediaPreview>>(
  () => import('./MediaPreview').then((m) => ({ default: m.MediaPreview })),
  ({ active, items, initialKey, initialIndex, label, ownerDocument, onClose }) => {
    if (canDetachMediaPreview()) return null;
    const item =
      initialKey === undefined
        ? items[initialIndex ?? 0]
        : items.find(({ key }) => key === initialKey);
    return item ? (
      <MediaPreviewShell
        active={active}
        deferredPlaceholder
        ownerDocument={ownerDocument}
        title={item.title || label || (item.kind === 'image' ? '图片预览' : '视频预览')}
        ariaLabel={label}
        onClose={onClose}
      >
        <PanelLoading />
      </MediaPreviewShell>
    ) : null;
  },
);

function GroupFeatureLoading({
  feature,
  groupName,
  onClose,
  embedded,
  anchor,
  presentation,
}: {
  feature: keyof typeof GROUP_FEATURE_FRAMES;
  groupCode: string;
  groupName: string;
  onClose: () => void;
  embedded?: boolean;
  anchor?: HTMLElement | null;
  presentation?: GroupFeaturePresentation;
}) {
  const frame = GROUP_FEATURE_FRAMES[feature];
  return (
    <GroupFeatureSurface
      embedded={embedded}
      anchor={anchor}
      presentation={presentation}
      deferredPlaceholder
      title={frame.title}
      className={frame.layerClass(presentation)}
      onClose={onClose}
    >
      <section
        className={frame.frameClass}
        role={frame.role(embedded)}
        aria-label={frame.ariaLabel(groupName)}
      >
        <header>
          <div>
            <strong>{frame.title}</strong>
            <span>{groupName}</span>
          </div>
          <button
            className="icon-button"
            type="button"
            title={frame.closeTitle}
            aria-label={frame.closeLabel}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        <PanelLoading startup={false} />
      </section>
    </GroupFeatureSurface>
  );
}

function GroupEventsLoading({ groupName, onClose }: { groupName: string; onClose: () => void }) {
  const { title, presentation, frameClass, layerClass, ariaLabel, closeTitle, closeLabel } =
    GROUP_EVENTS_FRAME;
  return (
    <OverlayLayer
      presentation={presentation}
      fade={false}
      deferredPlaceholder
      title={title}
      className={layerClass}
      onClose={onClose}
    >
      <section className={frameClass} role="dialog" aria-label={ariaLabel(groupName)}>
        <header className="weq-group-events-head">
          <div className="weq-group-events-title">
            <Clapperboard size={18} aria-hidden />
            <div>
              <strong>{title}</strong>
              <span title={groupName}>{groupName}</span>
            </div>
          </div>
          <button
            className="icon-button"
            type="button"
            title={closeTitle}
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        <PanelLoading startup={false} />
      </section>
    </OverlayLayer>
  );
}

function GroupLeftMembersLoading({
  groupName,
  onClose,
}: {
  groupName: string;
  onClose: () => void;
}) {
  const { title, presentation, frameClass, layerClass, closeTitle, closeLabel } =
    GROUP_LEFT_MEMBERS_FRAME;
  return (
    <OverlayLayer
      presentation={presentation}
      fade={false}
      deferredPlaceholder
      title={title}
      className={layerClass}
      onClose={onClose}
    >
      <section className={frameClass} role="dialog" aria-label={title}>
        <header>
          <div>
            <strong>{title}</strong>
            <span>{groupName}</span>
          </div>
          <button
            className="icon-button"
            type="button"
            title={closeTitle}
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        <PanelLoading startup={false} />
      </section>
    </OverlayLayer>
  );
}

export const GroupSignDialog = lazyPanel<
  ComponentProps<typeof import('./GroupSignDialog').GroupSignDialog>
>(
  () => import('./GroupSignDialog').then((m) => ({ default: m.GroupSignDialog })),
  (props) => <GroupFeatureLoading {...props} feature="sign" />,
);
export const GroupEssenceDialog = lazyPanel<
  ComponentProps<typeof import('./GroupEssenceDialog').GroupEssenceDialog>
>(
  () => import('./GroupEssenceDialog').then((m) => ({ default: m.GroupEssenceDialog })),
  (props) => <GroupFeatureLoading {...props} feature="essence" />,
);
export const GroupEventsDialog = lazyPanel<
  ComponentProps<typeof import('./GroupEventsDialog').GroupEventsDialog>
>(
  () => import('./GroupEventsDialog').then((m) => ({ default: m.GroupEventsDialog })),
  (props) => <GroupEventsLoading {...props} />,
);

export const GroupLeftMembersDialog = lazyPanel<
  ComponentProps<typeof import('./GroupLeftMembersDialog').GroupLeftMembersDialog>
>(
  () => import('./GroupLeftMembersDialog').then((m) => ({ default: m.GroupLeftMembersDialog })),
  (props) => <GroupLeftMembersLoading {...props} />,
);
export const AddMessageModal = lazyPanel<
  ComponentProps<typeof import('./compose/AddMessageModal').AddMessageModal>
>(
  () => import('./compose/AddMessageModal').then((m) => ({ default: m.AddMessageModal })),
  surfaceLoading('添加消息', { presentation: 'floating', width: 430 }),
);
export const MergeForwardDialog = lazyPanel<
  ComponentProps<typeof import('./mergeForward/MergeForwardDialog').MergeForwardDialog>
>(
  () =>
    import('./mergeForward/MergeForwardDialog').then((m) => ({ default: m.MergeForwardDialog })),
  surfaceLoading('合并转发', {
    width: 880,
    height: 'min(86vh, 720px)',
    className: 'weq-mf-modal',
  }),
);
export const ForwardedConversationsDialog = lazyPanel<
  ComponentProps<typeof import('./mergeForward/MergeForwardTargets').ForwardedConversationsDialog>
>(
  () =>
    import('./mergeForward/MergeForwardTargets').then((m) => ({
      default: m.ForwardedConversationsDialog,
    })),
  surfaceLoading('转发至会话', {
    width: 400,
    minHeight: 320,
    className: 'weq-mf-forwarded-picker',
  }),
);
export const DeletedMessagesModal = lazyPanel<
  ComponentProps<typeof import('./compose/DeletedMessagesModal').DeletedMessagesModal>
>(
  () => import('./compose/DeletedMessagesModal').then((m) => ({ default: m.DeletedMessagesModal })),
  ({ onClose }) => (
    <MessageHistorySurface id="weq-deleted-messages" title="已删除消息" onClose={onClose}>
      <PanelLoading />
    </MessageHistorySurface>
  ),
);
export const RecalledMessagesModal = lazyPanel<
  ComponentProps<typeof import('./compose/RecalledMessagesModal').RecalledMessagesModal>
>(
  () =>
    import('./compose/RecalledMessagesModal').then((m) => ({ default: m.RecalledMessagesModal })),
  ({ embedded, onClose }) =>
    embedded ? (
      <PanelLoading />
    ) : (
      <MessageHistorySurface id="weq-recalled-messages" title="已撤回消息" onClose={onClose}>
        <PanelLoading />
      </MessageHistorySurface>
    ),
);
export const GapMessagesModal = lazyPanel<
  ComponentProps<typeof import('./compose/GapMessagesModal').GapMessagesModal>
>(
  () => import('./compose/GapMessagesModal').then((m) => ({ default: m.GapMessagesModal })),
  ({ anchor, embedded, preview, title, onClose }) => (
    <DeferredSurfaceLoading
      embedded={embedded}
      title={title ?? (preview ? '预览消息' : '缺失消息')}
      presentation={anchor ? 'popover' : 'floating'}
      anchor={anchor}
      anchorPlacement="side"
      fitAnchorHeight={Boolean(anchor)}
      className={anchor ? 'weq-profile-speech-popover' : undefined}
      width={anchor ? GROUP_SPEECH_PREVIEW_WIDTH : GAP_MESSAGES_WIDTH}
      height={anchor ? 'min(360px, 60dvh)' : undefined}
      onClose={onClose}
    />
  ),
);
export const ChatRecordsModal = lazyPanel<
  ComponentProps<typeof import('./search/ChatRecordsModal').ChatRecordsModal>
>(
  () => import('./search/ChatRecordsModal').then((m) => ({ default: m.ChatRecordsModal })),
  ({ fixed, initialHit, onClose }) => (
    <Modal
      presentation="floating"
      centered
      resizeEdges
      deferredPlaceholder
      width={960}
      labelledBy="weq-chatrecords-title"
      onClose={onClose}
    >
      <div className="weq-chatrecords">
        <ChatRecordsHeader
          conversationName={fixed ? initialHit.name : undefined}
          onClose={onClose}
        />
        <div className="weq-chatrecords-body is-fixed">
          <PanelLoading />
        </div>
      </div>
    </Modal>
  ),
);
export const SequentialForwardDialog = lazyPanel<
  ComponentProps<typeof import('./SequentialForwardDialog').SequentialForwardDialog>
>(
  () => import('./SequentialForwardDialog').then((m) => ({ default: m.SequentialForwardDialog })),
  surfaceLoading('逐条转发', { width: 520, minHeight: 'min(420px, calc(100dvh - 48px))' }),
);
export const MessageDetails = lazyPanel<
  ComponentProps<typeof import('./MessageDetails').MessageDetails>
>(
  () => import('./MessageDetails').then((m) => ({ default: m.MessageDetails })),
  surfaceLoading('消息详情', { presentation: 'floating', width: 720, centered: true }),
);
export const SearchResultsPanel = lazyPanel<
  ComponentProps<typeof import('./search/SearchResultsPanel').SearchResultsPanel>
>(
  () => import('./search/SearchResultsPanel').then((m) => ({ default: m.SearchResultsPanel })),
  'inline',
);
export const ChatHome = lazyPanel<ComponentProps<typeof import('../views/ChatHome').ChatHome>>(
  () => import('../views/ChatHome').then((m) => ({ default: m.ChatHome })),
  'startup',
);
export { GroupCallWindowHost as GroupCallWindow } from './call/GroupCallWindowHost';
export { CallWindowHost as CallWindow } from './call/CallWindowHost';
export const GroupCallInvite = lazyPanel<
  ComponentProps<typeof import('./call/GroupCallWindow').GroupCallInvite>
>(
  () => import('./call/GroupCallWindow').then((m) => ({ default: m.GroupCallInvite })),
  ({ title, onClose }) => (
    <DeferredSurfaceLoading
      title={title}
      centered
      width={460}
      height="min(460px, calc(100dvh - 48px))"
      onClose={onClose}
    />
  ),
);

type OfficialConversationProps = ComponentProps<
  typeof import('./OfficialConversationPane').OfficialConversationPane
>;
const OfficialConversationContent = lazyPanel<OfficialConversationProps>(
  () => import('./OfficialConversationPane').then((m) => ({ default: m.OfficialConversationPane })),
  'inline',
);

export function OfficialConversationPane(props: OfficialConversationProps) {
  return (
    <ConversationRenderBoundary
      resetKey={JSON.stringify([props.user.id, props.conversationId])}
      onBack={props.onBack}
    >
      <OfficialConversationContent {...props} />
    </ConversationRenderBoundary>
  );
}

type AiAssistantConversationProps = ComponentProps<
  typeof import('./ai-assistant/AiAssistantPane').AiAssistantPane
>;
const AiAssistantContent = lazyPanel<AiAssistantConversationProps>(
  () => import('./ai-assistant/AiAssistantPane').then((m) => ({ default: m.AiAssistantPane })),
  'inline',
);

/** AI 助手（小Q）只读会话面板。 */
export function AiAssistantConversationPane(props: AiAssistantConversationProps) {
  return (
    <ConversationRenderBoundary
      resetKey={JSON.stringify([props.user.id, props.conversationId])}
      onBack={props.onBack}
    >
      <AiAssistantContent {...props} />
    </ConversationRenderBoundary>
  );
}
export const ContactNoticesPanel = lazyPanel<
  ComponentProps<typeof import('./ContactNoticeDialogs').ContactNoticesPanel>
>(
  () => import('./ContactNoticeDialogs').then((m) => ({ default: m.ContactNoticesPanel })),
  'inline',
);
export const ContactNoticeDialog = lazyPanel<
  ComponentProps<typeof import('./ContactNoticeDialogs').ContactNoticeDialog>
>(
  () => import('./ContactNoticeDialogs').then((m) => ({ default: m.ContactNoticeDialog })),
  'inline',
);
export const GroupNoticeDialog = lazyPanel<
  ComponentProps<typeof import('./ContactNoticeDialogs').GroupNoticeDialog>
>(() => import('./ContactNoticeDialogs').then((m) => ({ default: m.GroupNoticeDialog })), 'inline');
export const GroupAnnouncementsDialog = lazyPanel<
  ComponentProps<typeof import('./GroupAnnouncementsDialog').GroupAnnouncementsDialog>
>(
  () => import('./GroupAnnouncementsDialog').then((m) => ({ default: m.GroupAnnouncementsDialog })),
  (props) => <GroupFeatureLoading {...props} feature="announcements" />,
);
export const ConversationSettingsDialog = lazyPanel<
  ComponentProps<typeof import('./ConversationSettingsDialog').ConversationSettingsDialog>
>(
  () =>
    import('./ConversationSettingsDialog').then((m) => ({ default: m.ConversationSettingsDialog })),
  ({ anchor, title, onClose }) => (
    <Modal
      presentation="anchored"
      anchor={anchor}
      title="会话设置"
      deferredPlaceholder
      className="weq-conversation-settings-pane"
      onClose={onClose}
    >
      <section className="weq-cvs-dialog">
        <button
          className="weq-cvs-close"
          type="button"
          aria-label="关闭"
          title="关闭"
          onClick={onClose}
        >
          <X size={18} />
        </button>
        <header className="weq-cvs-nav">
          <div className="weq-cvs-nav-head">
            <strong>会话设置</strong>
            <span>{title}</span>
          </div>
        </header>
        <div className="weq-cvs-body">
          <PanelLoading startup={false} />
        </div>
      </section>
    </Modal>
  ),
);
export const QQRemarkDialog = lazyPanel<
  ComponentProps<typeof import('./QQRemarkDialog').QQRemarkDialog>
>(
  () => import('./QQRemarkDialog').then((m) => ({ default: m.QQRemarkDialog })),
  surfaceLoading('修改备注', {
    presentation: 'popover',
    width: 440,
    minHeight: 164,
    className: 'weq-qq-remark-dialog',
  }),
);
export const GroupMemberKickDialog = lazyPanel<
  ComponentProps<typeof import('./GroupMemberModerationDialogs').GroupMemberKickDialog>
>(
  () =>
    import('./GroupMemberModerationDialogs').then((m) => ({ default: m.GroupMemberKickDialog })),
  ({ memberName, onCancel }) => (
    <GroupMemberDialogLoading
      title="踢出群聊"
      subtitle={memberName}
      presentation="modal"
      hasFooter
      onClose={onCancel}
    />
  ),
);
export const GroupMemberRenameDialog = lazyPanel<
  ComponentProps<typeof import('./GroupMemberModerationDialogs').GroupMemberRenameDialog>
>(
  () =>
    import('./GroupMemberModerationDialogs').then((m) => ({ default: m.GroupMemberRenameDialog })),
  ({ memberName, onCancel }) => (
    <GroupMemberDialogLoading
      title="修改群昵称"
      subtitle={memberName}
      presentation="popover"
      hasFooter
      onClose={onCancel}
    />
  ),
);
export const GroupMemberTitleDialog = lazyPanel<
  ComponentProps<typeof import('./GroupMemberModerationDialogs').GroupMemberTitleDialog>
>(
  () =>
    import('./GroupMemberModerationDialogs').then((m) => ({ default: m.GroupMemberTitleDialog })),
  ({ memberName, onClose }) => (
    <GroupMemberDialogLoading
      title="编辑专属头衔"
      subtitle={memberName}
      presentation="popover"
      onClose={onClose}
    />
  ),
);
export const ConversationOverviewCalendar = lazyPanel<
  ComponentProps<typeof import('./ConversationOverviewCalendar').ConversationOverviewCalendar>
>(
  () =>
    import('./ConversationOverviewCalendar').then((m) => ({
      default: m.ConversationOverviewCalendar,
    })),
  surfaceLoading('会话总日历', {
    width: 820,
    height: 'min(760px, calc(100dvh - 32px))',
    className: 'weq-overview-calendar-modal',
  }),
);
export const MutualMarkDialog = lazyPanel<
  ComponentProps<typeof import('./MutualMarkDialog').MutualMarkDialog>
>(
  () => import('./MutualMarkDialog').then((m) => ({ default: m.MutualMarkDialog })),
  surfaceLoading('互动标识', {
    presentation: 'popover',
    width: 560,
    minHeight: 280,
    className: 'weq-mutual-layer',
  }),
);
