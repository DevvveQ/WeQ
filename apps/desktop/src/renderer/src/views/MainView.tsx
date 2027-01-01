/**
 * 主聊天工作区：连接页面外壳、业务动作与工具视图。
 * 消息窗口、草稿、目录及 DTO 投影分别由 workspace/ 下的模块维护。
 */
import { videoCoverBytes } from '../lib/videoCover';
import { sortArkContacts } from '../components/ark/contactArkFields.shared';
import type { ArkSegEditorContext } from '../components/ark/ArkSegEditor';
import type { ComposerElementSendPlan } from '../im-template/template/composerElementConvert';
import type { ProfilePoint } from '../lib/profileCardMotion';
import { withWindowDevices } from './workspace/deviceWindow';
import { usePendingTransfers } from './workspace/usePendingTransfers';
import { useMessageWindowState } from './workspace/useMessageWindowState';
import {
  useConversationWindowSelection,
  useMessageReadSelection,
  useMessageWindowDescriptor,
  useConversationWindowEntry,
  readDirectoryUnreadInfos,
  readUnreadInfos,
} from './workspace/useConversationWindowRead';
import { PAGE_SIZE } from './workspace/paging';
import {
  countMessageBadgeUnread,
  createUnreadConversationCycle,
  firstUnreadMessage,
  findUnreadMessage,
} from '../lib/unreadNavigation';
import { adjacentSelectableConversation, matchMainViewShortcut } from '../lib/chatShortcuts';
import { hasActiveModal } from '../lib/overlayStack';
import {
  toMessageWire,
  optimisticToTemplate,
  optimisticArkToTemplate,
  optimisticMessageToTemplate,
  outgoingPicturePreviews,
  withOutgoingPicturePreviews,
  messageToTemplate,
  resolveRecallRevokerName,
  enrichReplyElements,
  messageBody,
  isRenderableMessage,
  nearestBySeq,
  findTimelineMessageById,
  extractGrayTipUids,
} from './workspace/messageProjection';
import {
  fallbackPreference,
  groupAvatarSrc,
  senderAvatarSrc,
  secondsToIsoTime,
  chatTypeKind,
  currentUser,
  buddyToContact,
  buddyRequestToContactRequest,
  groupMemberWireToMember,
} from './workspace/identity';
import type {
  RecentContactWire,
  HiddenSessionWire,
  DeletedSessionWire,
  MessageWire,
  RenderElementWire,
  ChatMsgWire,
  UserProfileWire,
  GroupMemberWire,
  BuddyWire,
  CategoryWire,
  BuddyRequestWire,
  GroupNotifyWire,
  GroupDetailWire,
  GroupEssenceWire,
  OptimisticForward,
  OptimisticArk,
  OptimisticMessage,
} from './workspace/types';
import { useWorkspaceDrafts } from './workspace/useWorkspaceDrafts';
import { useWorkspaceDirectory } from './workspace/useWorkspaceDirectory';
import { resolveEffectiveBuddies } from './workspace/effectiveBuddies';
import { useLiveRecentContacts } from './workspace/useLiveRecentContacts';
import {
  mergeUnsequencedInteractionRows,
  useConversationInteractionBadges,
  useUnsequencedInteractionRows,
} from '../hooks/useConversationInteractionBadges';
import React, {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { flushSync } from 'react-dom';
import { z } from 'zod/v3';
import { OverlayScrollbar } from '../components/OverlayScrollbar';
import { trpc } from '../trpc/client';
import { IS_ELECTRON, IS_WEB } from '../lib/target.shared';
import { isSingleColumnLayout } from '../lib/responsiveLayout';
import {
  type InfiniteData,
  replaceEqualDeep,
  useInfiniteQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { WebBusinessCache } from '../components/WebBusinessCache';
import {
  RECENT_HEAD_SIZE,
  recentContactHeadOptions,
  useRecentContactQueries,
} from '../hooks/useRecentContactQueries';
import { PROFILE_SCOPE_PREFIX, resolvedProfilesKey } from '../lib/webBusinessCache';
import { contactCardSettingsKey } from '../lib/profileQuery';
import { normalizeContactCard } from '@weq/service/contact-card';
import { usePrivacyStore } from '../state/privacy';
import { saveRemoteWorkspace } from '../lib/remoteWebStartup';
import { remoteWorkspaceCheckPending } from '../lib/remoteWorkspaceCheck';
import { getQueryKey } from '@trpc/react-query';
import { useConditionalDirectory } from '../hooks/useConditionalDirectory';
import { scheduleBackgroundLoad } from '../lib/backgroundLoad';
import {
  selectProfileContacts,
  conversationProfileTargets,
  groupPreviewNameIndex,
} from '../lib/visibleConversationProfiles';
import {
  nextStartupQueryStage,
  scheduleStartupQueryBatch,
  type StartupQueryStage,
} from '../lib/startupQueries';
import { useContactOnlineStatuses } from '../hooks/useContactOnlineStatuses';
import { useContactNoticeUpdates } from '../hooks/useContactNoticeUpdates';
import { OnlineStatusOverviewPage } from '../components/OnlineStatusOverviewPage';
import { RegexResults, type RegexSearchSnapshot } from '../components/search/RegexResults';
import { useInputBadges } from '../hooks/useInputBadges';
import { useQqLiveBusiness } from '../hooks/useQqLiveBusiness';
import type { InputStatusEventWire } from '../../../shared/input_status';
import type { ReactionEventWire } from '../../../shared/reaction_events';
import {
  combineInputStatusEvents,
  inputStatusTimeWindow,
  mergeInputStatusEventsIntoTimeline,
  nextPendingInputStatusExpiryMs,
} from './workspace/inputStatusEvents';
import {
  combineReactionEvents,
  mergeReactionEventsIntoTimeline,
  reactionTimeWindow,
} from './workspace/reactionEvents';
import {
  useGroupNoticeInbox,
  useOnlineNoticeInbox,
} from '../components/qq-actions/RequestActions.shared';
import { CONTACT_NOTICE_LIMIT } from '../../../shared/contact_notices';
import { useEventContextValue } from '../hooks/useEventContextValue';
import { useStableCallback } from '../hooks/useStableCallback';
import { useMessageBatchReview } from '../hooks/useMessageBatchReview';
import { MessageBatchActionDialog } from '../components/MessageBatchActionDialog';
import type { MessageBatchDecision } from '../lib/messageBatchAction';
import {
  forwardReplyData,
  forwardReplyLookup,
  matchesForwardReply,
  originalForwardReplyTarget,
  resolveForwardReplyPrefix,
  type ForwardChatKind,
  type ForwardReceipt,
  type ForwardReplyPrefix,
} from '../lib/sequentialForwardReply';
import { grayTipOf } from '../im-template/template/messageRow.shared';
import { PhoneBackupConversationPane } from '../components/PhoneBackupConversationPane';
import { PhoneBackupWindowHost } from '../components/PhoneBackupWindow';
import { useMailNavigation } from '../hooks/useMailNavigation';
import { useMobilePageSettled } from '../hooks/useMobilePageSettled';
import { isMobileNavigationBusy, waitForMobileNavigationIdle } from '../lib/mobilePageLoading';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import { mobileBack, useMobileBack } from '../hooks/useMobileNavigation';
import { withBrowserFile } from '../lib/browserFileUpload';
import {
  hasElectronBinaryUpload,
  stageAccountFile,
  withStagedSendElements,
} from '../lib/accountFilePicker';
import { WEB_NOTICE_OPEN } from '../lib/browserNotifications';
import type { WebNotice } from '../../../main/web/notices';
import type { ChatMsgWire as IncomingMessageWire } from '../../../main/ipc/serde';
import { proxyNoticeIdentity } from '../../../shared/message_notifications';
import { loadHiddenMessageIds } from '../im-template/template/hiddenMessages';
import { createReplyPreviewIndex } from '../lib/replyPreview';
import {
  messageElement,
  revealTimelineMessage,
  timelineViewport,
  type TimelineLocationResult,
  type TimelineLocationSettled,
} from '../lib/timelineViewport';
import {
  restoreReadingPosition,
  type ConversationReadingPosition,
} from '../lib/conversationReadingPosition';
import { recordMessagePhase } from '../lib/messagePerformance';
import { useReadingJumpPrompt } from './workspace/useReadingJumpPrompt';
import { chatSendRestriction } from '../lib/restrictedMode';
import { shouldQuerySpecialCare, specialCareBlocker } from '../lib/specialCareAccess';
import {
  loadGroupAssistantPins,
  saveGroupAssistantPins,
  isAssistantPinned,
  groupAssistantPreferences,
} from '../lib/groupAssistant';
import {
  mergeRoamingTimeline,
  mergeRoamingWindow,
  timelineMessageIdentity,
  timelineRowKey,
  voiceFileHash,
} from '../../../shared/roaming_timeline';
import { useViewState } from '../state/view';
import { resolveDraftSave } from '../lib/draftPersistence';
import {
  currentAccountScope,
  patchAccountRecords,
  subscribeAccountRecords,
  useAccountRecords,
  preferenceValue,
  usePreferenceValue,
  useReadingPositionJumpMode,
  accountBinding as sharedAccountBinding,
  useShowHistoricalNames,
} from '../lib/clientPreferences';
import { useWebConnection } from '../state/webConnection';
import { subscribeWorkspaceRecovery } from '../lib/connectionRecovery';
import { useNotificationPolicy } from '../lib/notificationPolicy';
import { client } from '../trpc/client';
import { useToast, sourceToastPush, type Toast } from '../components/Toast.shared';
import {
  notificationContent,
  notificationSource,
  openNotificationSource,
  restoreNotificationSource,
  onNotificationNavigation,
  conversationNotificationSource,
  messageNotificationSource,
  type NotificationTarget,
} from '../lib/notificationNavigation.shared';
import { useWorkspaceMenu } from '../state/workspaceMenu';
import { useOpenAnnouncement } from '../lib/announcementPresentation';
import { useMessageLocateFeedback } from '../hooks/useMessageLocateFeedback';
import { onOpenSettingsRequest } from '../lib/callSettingsBridge';
import { useUnreadMarkers } from '../lib/unreadMarkers';
import { TabActivity } from '../components/RetainedTabs';
import { VoiceWorkspace } from '../im-template/template/voicePanel';
import {
  OPEN_NOTIFICATION_SETTINGS,
  type NotificationSettingsRequest,
} from '../lib/notificationSettingsNavigation';
import { useDialog } from '../components/Dialog.shared';
import { generatedConversationDeletion } from '../lib/generatedConversationDeletion';
import { ForwardWindowHost } from '../components/ForwardWindow';
import { closeForwardWindows } from '../state/forwardWindow';
import { Undo2 } from 'lucide-react';
import { APP_NAVIGATION, resolveMainNavigationLayout } from '../lib/appNavigation';
import { useReadStateUndo } from '../hooks/useReadStateUndo';
import { useAccountNoticeUnread } from '../hooks/useAccountNoticeUnread';
import {
  friendNoticeCopy,
  groupNoticeCopy,
  groupNoticeReadId,
  mergeBuddyRequestWires,
  noticeBadgeList,
} from '../lib/contactNotice';
import {
  ContactWorkspaceNavigationContext,
  MutualMarkNavigationContext,
  ProfileNavigationContext,
  ProfileNavigationGuardContext,
  type MutualMarkTarget,
} from '../lib/profileNavigation';
import { isDataline } from '../lib/deviceAvatar';
import {
  contactProfileIdentity,
  locationCardBlockReason,
  mergeForwardTargetOf,
  normalizeGroupTempCode,
  resolveProfileDirectConversation,
  sendTargetOf,
} from '../lib/conversationIdentity';
import {
  expectedOutgoingKeys as expectedKeysOf,
  isSeqRejected,
  outgoingSequenceRejected,
} from '../lib/outgoingAcknowledgment';
import { avatarFromGroupCode, avatarFromUin, resolveAvatar } from '../lib/avatarResolver';
import { cachedAvatarUrl } from '../lib/avatarCache';
import { isMineMessage } from '../lib/messageDirection';
import type { MemeSendItem } from '../components/memeSuggest/types';
import {
  messageSender,
  optimisticMessageSender,
  mergeMessageMembers,
  rememberSenderMemberPages,
  localProfileUser,
  createMemberUinLookup,
  senderUinsWithoutUid,
} from '../lib/messageSender';
import { isLocalOutgoingMessage } from '../lib/messageSelection';
import { messageBatchBlockReason } from '../lib/messageBatchAction';
import {
  FORWARD_SUPPLEMENT_CHANGED_EVENT,
  forwardSupplementRemoveParams,
  isForwardSupplementSenderProtected,
  notifyForwardSupplementChanged,
  type ForwardSupplementChangedDetail,
} from '../lib/forwardSupplementUi';
import { deletionIdentity, shareDeletionIds } from '../lib/messageDeletion';
import type { LoadSelectionMessages } from '../lib/messageSelection';
import {
  mergeOptimisticInto,
  captureOutgoingAfterSeq,
  type ComposerSubmission,
  type OutgoingRemoval,
} from '../lib/localOutgoing';
import { useFailedOutgoingRemoval } from '../hooks/useFailedOutgoingRemoval';
import { OutgoingQueue, outgoingBlocksQueue } from '../lib/outgoingQueue';
import { outgoingCancelled } from '../lib/outgoingCancellation';
import { outgoingMediaSend, useOutgoingTransferTasks } from '../hooks/useOutgoingTransferTasks';
import { newOutgoingRequestId, useOutgoingReceipts } from '../hooks/useOutgoingReceipts';
import { useTransferActivity } from '../lib/transferActivity';
import { TransferActivityProvider } from '../components/TransferActivityProvider';
import { openRosterSort } from '../lib/groupMemberRosterOrder';
import { readVideoMeta } from '../im-template/template/composerMedia';
import { releaseObjectUrl, retainObjectUrl } from '../lib/objectUrl';
import { useDismissUnsentOutgoing } from '../hooks/useDismissUnsentOutgoing';
import { useOutgoingConversationPreviews } from '../hooks/useOutgoingConversationPreviews';
import {
  matchOutgoingEchoes,
  outgoingEchoKey,
  rememberOutgoingEcho,
} from './workspace/outgoingEcho';
import {
  createUnreadRefresh,
  createUnreadTargetRefresh,
  createUnreadUpdateGuard,
  retryConversationRead,
  sameUnreadHighlights,
  UNREAD_BATCH_SIZE,
  createUnreadRefreshState,
} from '../lib/unreadRefresh';
import { flashShareCodeOfUrl } from '../lib/flashShare';
import { FLASH_PHOTO_PLACEHOLDER_TEXT } from '../lib/flashPhoto';
import {
  messageFallbackKind,
  useMessageElementPatches,
} from './workspace/useMessageElementPatches';
import { unreadChatType } from '@weq/codec';
import { replaceLoadedMembers, subscribeQQPeerUpdates } from '../lib/qqPeerUpdates';
import { draftSortTimes } from '@weq/service/conversation-order';
import {
  canPreviewContactMessage,
  mergeRecentContactPages,
  hydrateRecentContactPreviews,
  observeContactPreview,
  latestContactPreviewMessage,
  recentContactPreviewIsBehind,
  reconcileRecentContactPreviews,
  type ObservedContactPreview,
} from '../lib/recentContacts';
import {
  useContentSelectionScope,
  useRequestContentExport,
} from '../state/contentSelection.shared';
import {
  MergeForwardRejected,
  MergeForwardUnconfirmed,
  runMergeForwardTask,
} from '../components/mergeForward/mergeForwardTask';
import { startSequentialForward } from '../components/SequentialForwardTask';
import {
  ForwardNotSubmitted,
  registerForwardResumeHandler,
  type ForwardPlan,
} from '../lib/forwardContinuation';
import { useQQWriteSession, type QQWriteBinding } from '../hooks/useQQWriteSession';
import { conversationWindowKey } from '../lib/conversationWindowCache';
import { firstPageKey } from '../lib/conversationFirstPage';
import { useRecordedSenderNameProjection } from '../hooks/useRecordedSenderNames';
import { applyReplyMedia, needsReplyMedia } from '../lib/replyMedia';
import { messageTemplateContext } from '../lib/messageTemplateContext';
import { useRecentContactHeadRefresh } from '../hooks/useRecentContactHeadRefresh';
import { useRecentContactTargets } from '../hooks/useRecentContactTargets';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import {
  GROUP_TODO_HISTORY_CHANGED,
  groupTodoHistoryKey,
  groupTodoStates,
  mergeGroupTodoHistory,
  mergeGroupTodoSources,
  readGroupTodoHistory,
} from '../lib/groupTodoHistory';
import { useProfileResolver } from '../hooks/useProfileResolver';
import { useCloneTaskRefresh } from '../hooks/useCloneTaskRefresh';
import { useGeneratedReplyNotifications } from '../hooks/useGeneratedReplyNotifications';
import {
  GROUP_MEMBER_PREVIEW_REFRESH_MS,
  useGroupMemberResolver,
} from '../hooks/useGroupMemberResolver';
import { createGroupMemberResults } from '../lib/groupMemberResults';
import {
  activeGroupMembers,
  createGroupMemberLookup,
  groupMemberPagesKey,
  groupMemberPagesOptions,
  groupInfoQueries,
  isMemberUin,
} from '../lib/groupMemberRefresh';
import { GrayTipNamesContext } from '../lib/grayTipProfile';
import { useDressSkin } from '../hooks/useDressSkin';
import { injectFontCss } from '../lib/msgDecorationStyle';
import { useDevelopmentDressTools } from '../hooks/useDevelopmentDressTools';
import { RailAccountFooter } from '../components/RailAccountFooter';
import { WorkspaceMenuButton } from '../components/WorkspaceMenuButton';
import { WorkspaceTools } from '../components/WorkspaceTools';
import { useSettingsNavigation } from '../hooks/useSettingsNavigation';
import type { SectionId as SettingsDialogSectionId } from '../components/SettingsDialog';
import { remoteUnsupportedTools } from '../components/settings/DataMaintenanceSection.shared';
import type { MaintenanceTool } from '../components/settings/DataMaintenanceSection';
import { isRemoteClient } from '../lib/remoteClient';
import { restoreGlobalSearch } from '../components/search/searchPosition.shared';
import { SearchGroupFiles, type SearchFileGroup } from '../components/search/SearchGroupFiles';
import { topSurface } from '../lib/surfaceEscape';
import {
  SettingsDialog,
  DataMaintenanceDialog,
  CollectionDialog,
  QzoneWorkspace,
  ChannelView,
  DressUpDialog,
  GroupBugDialog,
  AgentLabView,
  CloneCreationDialog,
  AssistantConversationPane,
  GuildDirectDialog,
  ArchiveExportPage,
  AnalysisWorkspacePage,
  CalendarWorkspacePage,
} from '../components/lazyWorkspaces';
import type { ArchiveExportPageRequest } from './export/ArchiveExportPage.shared';
import type {
  AnalysisWorkspaceSection,
  AnalysisWorkspaceTab,
} from './analysis/AnalysisWorkspacePage.shared';
import type { CalendarWorkspaceMode } from './calendar/CalendarWorkspacePage.shared';
import type { OnThisDayCalendarNavigationPayload } from './on-this-day/navigationAnchor';
import {
  isTimeMachineReadOnly,
  TIME_MACHINE_EXIT_EVENT,
  useTimeMachineStore,
  type TimeMachineExitEventDetail,
} from '../state/timeMachine';
import { TimeMachineShell, TimeMachineTrigger } from './time-machine';
import { EmptyState } from '../components/EmptyState';
import { PageShell } from '../components/PageShell';
import { FEATURE_ICONS } from '../lib/featureIcons.shared';
import {
  firstVisiblePageView,
  isMainNavigationVisible,
  isPageNavigationId,
} from '@weq/service/main-navigation';
import {
  MAIN_VIEW_NAVIGATE_EVENT,
  type FeatureGapPreviewTarget,
  type FeatureMessageLocateTarget,
  type MainViewNavigationTarget,
} from './FeatureExperiencesHost.shared';
import type { CloneCreationRequest } from './agentlab/CloneCreationDialog';
import { RenameCloneDialog, type RenameCloneTarget } from './agentlab/RenameCloneDialog';
import { useSettingsMaintenance } from '../hooks/useSettingsMaintenance';
import { useConversationMessageRecords } from '../hooks/useConversationMessageRecords';
import {
  QzoneAlbumDialog,
  GroupAlbumDialog,
  GroupFileDialog,
  GroupSignDialog,
  GroupEssenceDialog,
  GroupLeftMembersDialog,
  GroupEventsDialog,
  AddMessageModal,
  MergeForwardDialog,
  ForwardedConversationsDialog,
  CompositionWorkspace,
  DeletedMessagesModal,
  RecalledMessagesModal,
  GapMessagesModal,
  ChatRecordsModal,
  MailWorkspace,
  SequentialForwardDialog,
  SearchResultsPanel,
  ChatHome,
  CallWindow,
  GroupCallInvite,
  GroupCallWindow,
  OfficialConversationPane,
  AiAssistantConversationPane,
  ContactNoticesPanel,
  GroupAnnouncementsDialog,
  ConversationSettingsDialog,
  QQRemarkDialog,
  GroupMemberKickDialog,
  GroupMemberRenameDialog,
  GroupMemberTitleDialog,
  MemberProfileCard,
  ConversationIdentityCard,
  SpecialConversationPreview,
  GroupProfileDialog,
  GroupTodos,
  MutualMarkDialog,
} from '../components/lazyMainPanels';
import { HistoryTaskResult } from '../components/contactProfile/PersonHistory';
import type { CalendarPreviewContext } from '../components/CalendarDayPreview.shared';
import { GroupAlbumCardNavigationProvider } from '../components/GroupAlbumCardNavigation';
import type { GroupBulletinWire } from '../components/GroupAnnouncementsDialog';
import {
  GroupFeatureNavigationContext,
  type GroupEssenceTarget,
  type GroupNoticeCardTarget,
} from '../lib/groupFeatureNavigation';
import { useDbRepairWindow } from '../state/dbRepairWindow';
import { useCaptureWindow } from '../state/captureWindow';
import { useDatabaseBrowserWindow } from '../state/databaseBrowserWindow';
import { usePhoneBackupWindow } from '../state/phoneBackupWindow';
import {
  essenceSequences,
  essenceRefreshInterval,
  essenceSource,
  ESSENCE_RECEIPT_TTL,
  useQQEssence,
} from '../state/qqEssence';
import type { GroupInfoDetail, GroupSidebarFeature } from '../im-template/template/groupInfoPanel';
import {
  ConversationSettingsNavigationContext,
  type ConversationSettingsRequest,
  type ConversationSettingsSection,
} from '../lib/conversationSettingsNavigation';
import { FriendDirectoryControls } from '../components/FriendDirectoryControls';
import { groupRelationship, RelationshipDirectoryContext } from '../lib/contactRelationship';
import {
  projectGroupEssence,
  hasCompleteEssenceSnapshot,
  GROUP_ESSENCE_ONLINE_LIMIT,
} from '../lib/groupEssenceProjection';
import { sharedGroupConversation } from '../components/ark/groupShareCard';
import { openRedBagQrcode } from '../components/RedBagQrcodeDialog.shared';
import type { GroupLeftMemberRow } from '../components/GroupLeftMembersDialog';
import type { CompositionBinding } from '../components/mergeForward/workspaceModel';
import { requestCloseToolPopup, useCompositionWindow } from '../hooks/useCompositionWindow';
import { useGroupResourceWindows } from '../hooks/useGroupResourceWindows.shared';
import { resolveWorkspaceFeature } from '../lib/workspaceFeature';
import {
  cleanNtPath,
  codecElementToSeg,
  codecElementsToSegs,
  segsHaveSendableContent,
  validateSegs,
  createEmptyDraft,
  coerceDraft,
  createNode,
  draftCardPreview,
  draftTitle,
  draftToSendNodes,
  mfId,
  renderElementsToSegs,
  validateDraft,
  type MfDraft,
  type MfElement,
  type MfNode,
  type MfSeg,
  type MfTarget,
} from '../components/mergeForward/model';
import type { MfPerson } from '../components/mergeForward/SenderPicker';
import {
  historyItemFillsQuery,
  isGeneratedSearchHit,
  isContentSearchHit,
} from '../components/search/types';
import { useGlobalSearch } from '../hooks/useGlobalSearch';
import { useSearchHistory } from '../hooks/useSearchHistory';
import { useSearchPreferences } from '../hooks/useSearchPreferences';
import { useSearchReturn } from '../hooks/useSearchReturn';
import type { AnalysisReportRequest, AnalysisToolRequest } from './analysis/model';
import { restoredAnalysisRequest } from './analysis/model';
import { useMessageNotifications } from '../hooks/useMessageNotifications';
import { setNotificationForegroundState } from '../lib/notificationPolicy';
import type { RoamingTarget } from '@weq/service';
import {
  conversationAnalysisTarget,
  conversationRoamingTarget,
  ordinaryQqConversation,
  readonlyConversationKind,
} from '../lib/conversationActions';
import { fetchMissingContext } from '../lib/missingMessageFetch';
import {
  conversationDisplayKey,
  generatedMuteKey,
  preferenceDefaults,
} from '@weq/service/client-preferences';
import { createMediaId } from '../im-template/template/composerMedia';
import type {
  ChatRecordSearchHit,
  GeneratedSearchHit,
  SearchHit,
  ContentSearchTarget,
} from '../components/search/types';
import {
  ConversationDirectoryContext,
  ContactDirectoryContext,
  guildConversationRow,
  summarizeConversationDirectoryReads,
  virtualConversationRow,
  type ConcreteConversation,
  type ConversationLocateRequest,
} from '../lib/conversationDirectory';
import type { OverlayAnchor } from '../lib/overlayAnchor.shared';
import {
  CONVERSATION_VIEWS,
  activeConversationBelongsToView,
  aggregateView,
  aggregatePinPreferences,
  conversationViewRows,
  conversationViewForTarget,
  conversationViewForSearchTarget,
  conversationRowName,
  type ActiveDirectoryConversation,
  type ConversationView,
  type ConversationViewDirectory,
} from '../lib/conversationViews';
import {
  feedConversationRow,
  assistantConversationRow,
  generatedAggregateRow,
  phoneBackupConversationRow,
} from '../lib/conversationDirectoryRows';
import { conversationBatchSelection } from '../../../shared/content_selection';
import { displayGroupName, displayUserName } from '../im-template/template/user';
import { encodeSelectedDressFont, isDatalineUid } from '@weq/codec';
import type { CalendarTarget as OverviewCalendarTarget } from '@weq/service/conversation-calendar';
import {
  CalendarNavigationContext,
  CalendarPreviewContextProvider,
  PersonCalendarNavigationContext,
  type CalendarNavigate,
  type CalendarTaskOpening,
  type PersonCalendarOpening,
} from '../lib/calendarNavigation';
import { conversationListSearchText } from '../lib/conversationListSearchText';
import { createPinyinMatcher } from '@weq/codec/pinyin-search';
import { calendarCloneRevision, calendarAssistantRevision } from '../lib/calendarSourceRevision';
import { QzoneCardNavigationContext, QzoneShareForwardContext } from '../lib/qzoneNavigation';
import { MailCardNavigationContext, type MailOpenTarget } from '../lib/mailNavigation';
import {
  findLinkedAppEntry,
  type AppSearchEntry,
  type ToolSearchRequest,
} from '../components/search/appSearchCatalog';
import { OPEN_FEATURE_EVENT } from '../../../shared/feature_links';
import { PROJECT_GROUP_CODE, PROJECT_GROUP_NAME } from '../../../shared/project_groups';
import { useAppLock } from '../state/lock';
import type { DressKind } from '../components/DressUpDialog';
import type { SettingsSearchTarget } from '../components/settings/searchTarget';
import { WorkspaceContent, WorkspacePages } from '../components/WorkspacePages';
import { WorkspaceStartupLoading } from '../components/WorkspaceStartupLoading';
import { PanelLoading } from '../components/LoadingIndicator';
import { DeferredSurfaceLoading } from '../components/DeferredSurfaceLoading';
import { displayGroupMemberName } from '../im-template/template/user';
import {
  ChatNavigationContext,
  GroupMessagePreviewContext,
  GroupSpeechPreviewContext,
  GroupHistoryNavigationContext,
  ChatAvatarMenuHostContext,
  ProfileChatShortcutContext,
  type ChatAvatarMenuOpen,
  type ProfileChatTarget,
  type ProfileShortcutTarget,
} from '../lib/chatNavigation';
import { trackProfileTouch } from '../lib/profileClick';
import { selfIdentityValues } from '../lib/selfIdentity';
import { readProfilePreviewPage, type ProfilePreviewCursor } from '../lib/profileMessagePreview';
import { RetainedTabs } from '../components/RetainedTabs';
import { PageSnapshots } from '../components/PageSnapshots';
import { usePageState } from '../components/PageSnapshots.shared';
import { RendererRecoveryNotice } from '../components/RendererRecoveryNotice';
import {
  QzoneNavigationContext,
  QzoneProfileContext,
  type QzoneSpaceRequest,
  scopedQzoneRequest,
} from '../lib/qzoneNavigation';
import { ChatMainContent } from '../im-template/template/chatMainContent';
import { ChatShell } from '../im-template/template/chatShell';
import { ChatSidebarContent } from '../im-template/template/chatSidebarContent';
import {
  composeMessageRenderers,
  type MessageRenderer,
} from '../im-template/template/messageRenderers';
import type {
  Contact,
  Conversation,
  ConversationHighlight,
  ConversationPreference,
  ConversationPreferences,
  UnreadDock,
  GroupMember,
  MainView as TemplateMainView,
  Message,
  User,
} from '../im-template/template/types';
import {
  buildFlashOptimisticElement,
  flashDescOf,
} from '../im-template/template/flashComposer.shared';
import type { FlashSendPayload } from '../im-template/template/flashComposer';
import { FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS } from '../../../shared/flash_transfer';
import {
  arkCardSignature,
  buildContactPlaceholderArk,
  buildGroupSignupArkJson,
  buildLocationArkJson,
  buildTuwenArkJson,
  type ArkContactSource,
  type ArkLocationProvider,
  type ArkPayload,
} from '../im-template/template/arkCards';
import type {
  FlashPhotoSendPayload,
  BubbleVideoSendPayload,
} from '../im-template/template/chatPane';
import type { RedPacketDraft } from '../im-template/template/redPacketPanel';
import { useChatShellController } from '../im-template/template/shellController';
import { composerTextToElements, toIpcElements } from '../im-template/template/draftElements';
import {
  type UnreadDockProgress,
  type UnreadDockKind,
  buildUnreadDock,
  consumeUnreadDock,
  displayedUnreadDock,
  mergeUnreadDock,
} from '../im-template/template/unreadDock';
import { unreadTimelineStart } from '../im-template/template/chatTimelineModel';
import {
  buildComposerSendPlan,
  composerNeedsStickerCatalog,
  localKeyOf,
  buildOptimisticRender,
  composerSendError,
  resolveComposerMedia,
  decodeRecordingToWav,
  type LocalMediaRef,
  type ComposerSendPlan,
  type SuperStickerEntry as ComposerSuperSticker,
} from '../im-template/template/composerSend';
import {
  repeatSendPlan,
  repeatImageSources,
  repeatNeedsStickerCatalog,
  type RepeatElement,
} from '../lib/messageRepeat';
import {
  failedForwardDraft,
  forwardMessageBlockReason,
  resolveFailedForwardMedia,
} from '../lib/sequentialForward';
import {
  chatFileForwardSource,
  forwardWithFileConfirmation,
  singleChatFile,
} from '../lib/chatFileForward';
import {
  resolveMentionLabels,
  resolveSendMentions,
  type MentionIdentity,
} from '../lib/mentionIdentity';
import { qqMessageRenderer } from '../components/QqMessageContent.shared';
import {
  FileTransferTipScopeContext,
  ReplyJumpContext,
  ForwardKindContext,
  ConvContext,
} from '../state/messageContext';
import type { ReplyJumpTarget } from '../components/QqMessageContent';

const SearchGroupContentResult = lazy(() =>
  import('../components/search/SearchGroupContentResult').then((module) => ({
    default: module.SearchGroupContentResult,
  })),
);
const QzonePublicSearchResult = lazy(() =>
  import('./QzonePublicView').then((module) => ({ default: module.QzonePublicSearchResult })),
);
const SearchFlashTransferViewer = lazy(() =>
  import('../components/FlashTransferViewer').then((module) => ({
    default: module.FlashTransferViewer,
  })),
);
const workspaceLoading = <PanelLoading />;

type PreparedChatFont = Awaited<ReturnType<typeof client.account.prepareChatFont.query>>;
type FontAwareSubmission = ComposerSubmission & {
  preparedChatFont?: PreparedChatFont;
  mediaSend?: OptimisticMessage['mediaSend'];
};
type SentChatFileForward = Extract<
  Awaited<ReturnType<typeof client.account.forwardChatFiles.mutate>>,
  { status: 'sent' }
>;

function hasOutgoingText(elements: readonly unknown[]): boolean {
  const types = elements.map((element) => (element as { type?: string } | null)?.type);
  return (
    types.some((type) => type === 'text' || type === 'at') ||
    (types.length > 0 && types.every((type) => type === 'reply'))
  );
}

type SentPicturePreviews = NonNullable<ComposerSubmission['pictures']> & {
  id: string;
  convId: string;
  cid: string;
};
const SENT_PICTURE_PREVIEW_LIMIT = 32;
const SENT_PICTURE_PREVIEW_BYTES = 128 * 1024 * 1024;

const messageRenderers: MessageRenderer[] = composeMessageRenderers({
  prepend: [qqMessageRenderer],
});

function calendarTargetForConversation(row: ConcreteConversation): OverviewCalendarTarget {
  const generated = row.generated;
  const kind =
    generated?.kind === 'group'
      ? 'cloneGroup'
      : (generated?.kind ??
        readonlyConversationKind(row) ??
        (row.type === 'group' ? 'group' : isDatalineUid(row.id) ? 'dataline' : 'c2c'));
  return {
    kind,
    conv:
      generated?.kind === 'assistant'
        ? (generated.sessionId ?? row.id.replace(/^assistant:/, ''))
        : (generated?.ownerId ?? row.id.replace(/^(guild|service):/, '')),
    name: conversationRowName(row),
    avatar: row.type === 'group' ? row.group.avatarUrl : (row.otherUser.avatarUrl ?? null),
    ancestors: [],
    searchText: conversationListSearchText(row),
  };
}

function isMobileShell(): boolean {
  return isSingleColumnLayout();
}

type ForwardedConversations = Extract<NotificationTarget, { kind: 'forwarded-conversations' }>;

export function MainView(): ReactElement {
  useLayoutEffect(() => trackProfileTouch(document), []);
  const queryClient = useQueryClient();
  const uin = useViewState((state) => state.openedUin);
  const startupPage = useViewState((state) => state.startupPage);
  const startupNavigationRevision = useViewState((state) => state.startupNavigationRevision);
  const config = trpc.account.getAccountConfig.useQuery(undefined, { enabled: Boolean(uin) });
  const scope =
    config.data?.uin === uin && config.data.configId
      ? JSON.stringify([uin, config.data.configId])
      : null;
  const configId = config.data?.configId;
  useEffect(() => {
    if (!IS_WEB || !scope || !uin || !configId) return;
    void queryClient.prefetchQuery(
      recentContactHeadOptions(
        { expectedAccountUin: uin, expectedAccountConfigId: configId },
        queryClient,
      ),
    );
  }, [queryClient, scope, uin, configId]);
  if (config.isLoading) return <WorkspaceStartupLoading />;
  const workspace = (
    <PageSnapshots
      key={startupNavigationRevision}
      scope={scope}
      resetOnMount={startupPage !== null}
    >
      <TransferActivityProvider
        key={scope ?? `pending:${uin ?? ''}`}
        binding={
          scope && uin && configId
            ? { expectedAccountUin: uin, expectedAccountConfigId: configId }
            : null
        }
      >
        <MainWorkspace />
      </TransferActivityProvider>
    </PageSnapshots>
  );
  return scope ? (
    <WebBusinessCache
      key={scope}
      scope={(IS_WEB ? '' : PROFILE_SCOPE_PREFIX) + JSON.stringify([location.origin, scope])}
      fallback={<WorkspaceStartupLoading />}
    >
      {workspace}
    </WebBusinessCache>
  ) : (
    workspace
  );
}

type DirectoryUnread = {
  counts: Record<string, number>;
  groupNotifyLevels: ReadonlyMap<string, number>;
};
const EMPTY_DIRECTORY_UNREAD: DirectoryUnread = { counts: {}, groupNotifyLevels: new Map() };

function MainWorkspace(): ReactElement {
  const chatAvatarMenuHost = useRef<ChatAvatarMenuOpen | null>(null);
  const openChatAvatarMenuFromHost = useCallback<ChatAvatarMenuOpen>(
    (event, sender, anchor) => chatAvatarMenuHost.current?.(event, sender, anchor),
    [],
  );
  const transferActivity = useTransferActivity();
  const firstPageStreamReady = useWebConnection((state) => state.status === 'connected');
  const [startup] = useState(() => {
    const { startupPage, startupNavigationRevision } = useViewState.getState();
    return { page: startupPage, revision: startupNavigationRevision };
  });
  const startupView = startup.page;
  useEffect(() => {
    if (useViewState.getState().startupNavigationRevision === startup.revision)
      useViewState.setState({ startupPage: null });
  }, [startup.revision]);
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const [contactsPageOpen, setContactsPageOpen] = useState(false);
  const [startupStage, setStartupStage] = useState<StartupQueryStage>(0);
  const directoryReady = startupStage >= 1;
  const groupsReady = startupStage >= 2;
  const profilesReady = startupStage >= 3;
  const secondaryReady = startupStage >= 4;
  const noticesReady = startupStage >= 5;
  const onlineReady = startupStage >= 6;
  const initialMessagesPendingRef = useRef(false);
  const directoryOptions = {
    enabled: directoryReady || contactsPageOpen,
    staleTime: IS_WEB ? 60_000 : 5 * 60_000,
    refetchOnMount: IS_WEB,
  } as const;
  const profileOptions = { ...directoryOptions, enabled: profilesReady || contactsPageOpen };
  const onlineOptions = { ...directoryOptions, enabled: onlineReady };
  const pushToast = useToast((s) => s.push);
  const confirmReadState = useDialog((s) => s.confirm);
  const pinSession = useQQWriteSession('conversation-pin');
  const configId = pinSession.binding?.expectedAccountConfigId;
  const refreshProfileCacheRef = useRef<((uids?: Iterable<string>) => Promise<void>) | undefined>(
    undefined,
  );
  const selfUidRef = useRef<string | undefined>(undefined);
  useContactNoticeUpdates(pinSession.binding, (uids) => {
    void refreshProfileCacheRef.current?.(uids);
  });
  const messageScope = pinSession.binding
    ? JSON.stringify([
        pinSession.binding.expectedAccountUin,
        pinSession.binding.expectedAccountConfigId,
      ])
    : '';
  const [directoryUnread, setDirectoryUnread] = useState<DirectoryUnread & { scope: string }>();
  const { counts: unreadByConv, groupNotifyLevels } =
    directoryUnread?.scope === messageScope ? directoryUnread : EMPTY_DIRECTORY_UNREAD;
  useEffect(() => {
    useWorkspaceMenu.setState({ taskFocusId: null });
  }, [messageScope]);
  useContentSelectionScope(messageScope);
  const messageActivity = useQQReadActivity(Boolean(messageScope), { onlineOnly: false });
  const [visibleConversationIds, setVisibleConversationIds] = useState<readonly string[]>([]);

  const messageWindow = useMessageWindowState({
    messageScope,
    binding: pinSession.binding,
    messageActivity,
    setVisibleConversationIds,
  });
  const {
    messageScopeRef,
    messageBindingRef,
    conversationWindows,
    dbRevisionRef,
    loadedRevisionRef,
    windowVerifiedAtRef,
    verifiedWindowRowsRef,
    cachedScrollRef,
    initialReadingPosition,
    setInitialReadingPosition,
    setLoadingNewerMessages,
    entryLoadingRef,
    entryScrollIntentRef,
    loadingNewerMessages,
    loadedWindow,
    loaded,
    nativeMessageScrollRef,
    visitedHistoryRef,
    captureNativeTimeline,
    anchoredToLatest,
    setAnchoredToLatest,
    selectionRef,
    setLoaded,
    firstPages,
    prefetchVisible,
    prefetchIntent,
    attemptedReplyMedia,
    replyMediaRows,
    replyMediaRevision,
    setReplyMediaRevision,
    windowRef,
    refreshWindow,
    hasOlder,
    setHasOlder,
    setHasNewer,
    messagesLoading,
    setMessagesLoading,
    entryCalibrationRevision,
    trackedConversationId,
    trackedMessageScope,
    loadedRef,
    pendingScrollRestoreRef,
    pendingSearchJumpRef,
  } = messageWindow;
  const prefetchVisibleConversations = useCallback(
    (rows: readonly Conversation[], warmMessages = true) =>
      prefetchVisible(
        rows.filter(
          (row) =>
            row.type !== 'merged' &&
            !row.generated &&
            (!row.directoryKind || row.directoryKind === 'qq'),
        ),
        warmMessages,
      ),
    [prefetchVisible],
  );
  const pinMutation = trpc.account.qqWrite.pin.useMutation();
  useEffect(() => {
    if (pinSession.result)
      pushToast({
        tone: pinSession.result.error ? 'error' : 'info',
        title: pinSession.result.text,
      });
  }, [pinSession.result, pushToast]);
  // 群成员管理（改群昵称 / 踢人）：弹窗挂在本层（与群公告 / 群精华同层），发包也在这里。
  const renameGroupMember = trpc.account.setGroupMemberCard.useMutation();
  const kickGroupMember = trpc.account.kickGroupMember.useMutation();
  const { contacts, head: recentHead } = useRecentContactQueries(
    pinSession.binding,
    messageActivity.enabled,
  );
  const {
    refresh: refreshRecentTargets,
    previewRows: recentContactPreviewRows,
    prefetchPreviews,
    setAssistantPreview,
  } = useRecentContactTargets(pinSession.binding, messageActivity.enabled, visibleConversationIds);
  const firstContactsReady = Boolean(contacts.data) || contacts.isError;
  // Remote 的常规视图在首批会话可用后就补齐各聚合入口，缓存先显示并立即向宿主校准。
  const regularDirectoryReady =
    Boolean(pinSession.binding) && (firstContactsReady || Boolean(recentHead.data));
  const regularDirectoryOptions = {
    ...directoryOptions,
    staleTime: IS_WEB ? 0 : directoryOptions.staleTime,
    enabled: IS_WEB ? regularDirectoryReady : secondaryReady,
  };
  const conversationPagingReady = IS_WEB ? regularDirectoryReady : secondaryReady;
  const canContinueConversationPaging = useStableCallback(
    () =>
      !initialMessagesPendingRef.current &&
      (IS_WEB
        ? !recentHead.isFetching && !topContacts.isFetching && !conversationDraftTimes.isFetching
        : queryClient.isFetching() === 0),
  );
  const conversationDraftTimes = trpc.account.listConversationDraftTimes.useQuery(
    pinSession.binding ?? undefined,
    { enabled: Boolean(pinSession.binding), keepPreviousData: false, staleTime: 0 },
  );
  const draftTimesByConv = useMemo(
    () => draftSortTimes(conversationDraftTimes.data ?? []),
    [conversationDraftTimes.data],
  );
  // Folder membership must cover older rows too; never classify unobserved groups as folded.
  useEffect(() => {
    if (contacts.hasNextPage && !contacts.isFetching && !contacts.error) {
      if (!conversationPagingReady || !contacts.isFetchedAfterMount) return;
      return scheduleStartupQueryBatch(() => {
        void contacts.fetchNextPage();
      }, canContinueConversationPaging);
    }
  }, [
    contacts.hasNextPage,
    contacts.isFetching,
    contacts.error,
    contacts.data?.pages.length,
    contacts.fetchNextPage,
    conversationPagingReady,
    canContinueConversationPaging,
    contacts.isFetchedAfterMount,
  ]);
  useEffect(() => {
    if (
      !conversationPagingReady ||
      !contacts.data ||
      contacts.isFetchedAfterMount ||
      contacts.isFetching ||
      recentHead.isFetching
    )
      return;
    const binding = messageBindingRef.current;
    const source = messageScope;
    return scheduleStartupQueryBatch(() => {
      const headInput = { limit: RECENT_HEAD_SIZE, cursor: 0, ...binding };
      const previousHead = utils.account.listRecentContacts.getData(headInput);
      void contacts.refetch().then((result) => {
        if (result.isError || !result.data || messageScopeRef.current !== source) return;
        // 全目录校准完成后清掉旧页里已删除的会话，不覆盖更晚的实时 head。
        if (utils.account.listRecentContacts.getData(headInput) !== previousHead) return;
        utils.account.listRecentContacts.setData(headInput, result.data.pages[0]);
      });
    }, canContinueConversationPaging);
  }, [
    conversationPagingReady,
    canContinueConversationPaging,
    contacts.data,
    contacts.isFetchedAfterMount,
    contacts.isFetching,
    contacts.refetch,
    recentHead.isFetching,
    utils,
    messageScope,
    messageBindingRef,
    messageScopeRef,
  ]);
  const topInput = {
    expectedAccountUin: pinSession.binding?.expectedAccountUin ?? '',
    expectedAccountConfigId: pinSession.binding?.expectedAccountConfigId ?? '',
  };
  const topContacts = useConditionalDirectory(
    getQueryKey(trpc.account.listTopContacts, topInput, 'query'),
    'listTopContacts',
    pinSession.binding,
    () => client.account.listTopContacts.query(topInput),
    {
      enabled: Boolean(pinSession.binding),
      keepPreviousData: false,
      staleTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );
  const refreshRecentHead = useRecentContactHeadRefresh(recentHead.refetch, messageScope, {
    resumeOnVisible: false,
  });
  const refetchTopContacts = useStableCallback(topContacts.refetch);
  useEffect(() => {
    if (!messageScope) return;
    let cancel: (() => void) | undefined;
    let disposed = false;
    const current = () =>
      !disposed &&
      messageScopeRef.current === messageScope &&
      document.visibilityState !== 'hidden' &&
      !remoteWorkspaceCheckPending();
    const refresh = () => {
      if (!current() || cancel) return;
      // 当前聊天先补正文，其余目录校准在空闲时分次读取。
      cancel = scheduleBackgroundLoad(async () => {
        try {
          if (!current()) return;
          const head = await refreshRecentHead.runNow();
          if (!current()) return;
          if (head.isError) refreshRecentHead();
          await refetchTopContacts({ cancelRefetch: false });
          if (current()) refreshRecentTargets();
        } finally {
          cancel = undefined;
        }
      }, 250);
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      disposed = true;
      cancel?.();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [messageScope, messageScopeRef, refetchTopContacts, refreshRecentHead, refreshRecentTargets]);

  // Flatten the paginated recent-contact pages into one list for the memos
  // below (the sidebar can scroll-load more pages past the first window).
  const nativeRecentContacts = useMemo<RecentContactWire[]>(
    () =>
      hydrateRecentContactPreviews(
        mergeRecentContactPages([
          recentHead.data?.items ?? [],
          ...(contacts.data?.pages ?? []).map((page) => page.items),
        ]),
        recentContactPreviewRows,
      ),
    [contacts.data, recentHead.data, recentContactPreviewRows],
  );
  const nativeRecentContactsByUid = useMemo(
    () => new Map(nativeRecentContacts.map((row) => [row.targetUid, row])),
    [nativeRecentContacts],
  );
  const nativeRecentContactsRef = useRef(nativeRecentContactsByUid);
  nativeRecentContactsRef.current = nativeRecentContactsByUid;
  const { rows: rawRecentContactsData, observe: observeLiveRecentContact } = useLiveRecentContacts(
    nativeRecentContacts,
    messageScope,
  );
  const [observedContactPreviews, setObservedContactPreviews] = useState<
    ReadonlyMap<string, ObservedContactPreview>
  >(() => new Map());
  const previousContactSummaries = useRef<ReadonlyMap<string, RecentContactWire>>(new Map());
  const contactPreviews = useMemo(
    () =>
      reconcileRecentContactPreviews(
        rawRecentContactsData,
        previousContactSummaries.current,
        observedContactPreviews,
      ),
    [rawRecentContactsData, observedContactPreviews],
  );
  useLayoutEffect(() => {
    previousContactSummaries.current = contactPreviews.summaries;
  }, [contactPreviews]);
  const recentContactsData = contactPreviews.rows;
  const recentContactsByUid = useMemo(
    () => new Map(recentContactsData.map((row) => [row.targetUid, row])),
    [recentContactsData],
  );
  const profileContactRows = useMemo(
    () => selectProfileContacts(recentContactsByUid, visibleConversationIds),
    [recentContactsByUid, visibleConversationIds],
  );
  const directoryPage = { limit: 2000 };
  const allGroups = useConditionalDirectory(
    getQueryKey(trpc.account.listAllGroups, directoryPage, 'query'),
    'listAllGroups',
    pinSession.binding,
    () => client.account.listAllGroups.query(directoryPage),
    {
      ...regularDirectoryOptions,
      enabled: groupsReady || contactsPageOpen || (IS_WEB && regularDirectoryReady),
    },
    directoryPage,
  );
  // Official QQ setting: observed 4 → 2 when switching from muted to group helper.
  const previousGroupAssistantIds = useRef(new Set<string>());
  const groupAssistantIds = useMemo(() => {
    const ids = new Set(
      recentContactsData
        .filter(
          (contact) => chatTypeKind(contact.chatType) === 'group' && contact.notifyLevel === 2,
        )
        .map((contact) => contact.targetUid),
    );
    for (const group of (allGroups.data ?? []) as GroupDetailWire[]) {
      if (group.directory?.notifyLevel === 2) ids.add(group.groupCode);
    }
    for (const [id, level] of groupNotifyLevels) {
      if (level === 2) ids.add(id);
      else ids.delete(id);
    }
    const previous = previousGroupAssistantIds.current;
    return previous.size === ids.size && [...ids].every((id) => previous.has(id)) ? previous : ids;
  }, [recentContactsData, allGroups.data, groupNotifyLevels]);
  useLayoutEffect(() => {
    previousGroupAssistantIds.current = groupAssistantIds;
  }, [groupAssistantIds]);
  const groupAssistantEntry = useMemo(
    () =>
      recentContactsData.find(
        (contact) => contact.chatType === 'KCHATTYPEGROUPHELPER' || Number(contact.chatType) === 7,
      ),
    [recentContactsData],
  );
  const assistantPreviewId = useMemo(() => {
    if (IS_WEB) return undefined;
    let latest: RecentContactWire | undefined;
    for (const row of recentContactsData)
      if (
        chatTypeKind(row.chatType) === 'group' &&
        groupAssistantIds.has(row.targetUid) &&
        (!latest || Number(row.sendTime) > Number(latest.sendTime))
      )
        latest = row;
    return latest?.targetUid;
  }, [groupAssistantIds, recentContactsData]);
  useEffect(
    () => setAssistantPreview(assistantPreviewId),
    [assistantPreviewId, setAssistantPreview],
  );
  const contactsHasMore = Boolean(contacts.hasNextPage);
  const contactsLoadingMore = contacts.isFetchingNextPage;
  const loadMoreContacts = (): void => {
    if (contacts.hasNextPage && !contacts.isFetchingNextPage) {
      void contacts.fetchNextPage();
    }
  };
  const hiddenSessions = useConditionalDirectory(
    getQueryKey(trpc.account.listHiddenSessions, undefined, 'query'),
    'listHiddenSessions',
    pinSession.binding,
    () => client.account.listHiddenSessions.query(),
    regularDirectoryOptions,
  );
  const deletedSessions = useConditionalDirectory(
    getQueryKey(trpc.account.listDeletedSessions, undefined, 'query'),
    'listDeletedSessions',
    pinSession.binding,
    () => client.account.listDeletedSessions.query(),
    regularDirectoryOptions,
  );
  const officialAccounts = useConditionalDirectory(
    getQueryKey(trpc.account.listOfficialAccounts, undefined, 'query'),
    'listOfficialAccounts',
    pinSession.binding,
    () => client.account.listOfficialAccounts.query(),
    regularDirectoryOptions,
  );
  const serviceAccounts = useConditionalDirectory(
    getQueryKey(trpc.account.listServiceAccounts, undefined, 'query'),
    'listServiceAccounts',
    pinSession.binding,
    () => client.account.listServiceAccounts.query(),
    regularDirectoryOptions,
  );
  const phoneBackupOverview = trpc.phoneBackup.overview.useQuery(
    sharedAccountBinding() ?? undefined,
    { enabled: Boolean(pinSession.binding), refetchOnWindowFocus: false, staleTime: 5000 },
  );
  // 频道私聊聚合入口：与公众号一样只取「有没有 / 最新一条」，详情在展开面板里拉。
  const guildDirectSessions = useConditionalDirectory(
    getQueryKey(trpc.account.guildDirectListSessions, undefined, 'query'),
    'guildDirectListSessions',
    pinSession.binding,
    () => client.account.guildDirectListSessions.query(),
    regularDirectoryOptions,
  );
  const guildConversationRows = useMemo(
    () => (guildDirectSessions.data ?? []).map(guildConversationRow),
    [guildDirectSessions.data],
  );
  const selfProfile = trpc.account.getSelfProfile.useQuery(undefined, {
    ...directoryOptions,
    enabled: Boolean(pinSession.binding),
  });
  const displaySettings = trpc.bootstrap.getSettings.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const aiApiStatus = displaySettings.data?.aiApiStatus;
  const aiApiBlockedReason = aiApiStatus?.blockedReason ?? undefined;
  const qqReadOnly = displaySettings.data?.qqCapabilityMode === 'read-only';
  const qqReadOnlyRef = useRef(qqReadOnly);
  qqReadOnlyRef.current = qqReadOnly;
  const profileAccount = pinSession.binding?.expectedAccountUin;
  const profileSource = pinSession.binding?.expectedAccountConfigId;
  useEffect(() => {
    if (!profileAccount || !profileSource || !displaySettings.data) return;
    queryClient.setQueryData(
      contactCardSettingsKey({
        expectedAccountUin: profileAccount,
        expectedAccountConfigId: profileSource,
      }),
      normalizeContactCard(displaySettings.data.contactCard),
    );
  }, [displaySettings.data, profileAccount, profileSource, queryClient]);

  // 与互动标识等在线能力使用同一套前置条件：当前账号非静态备份、非安全模式、
  // QQ 在线且已启用在线能力。状态未读到前按不可发送处理。
  const sendAccess = trpc.account.getGroupAlbumAccessState.useQuery(undefined, {
    refetchOnWindowFocus: true,
    staleTime: 4000,
    refetchInterval: 5000,
  });
  // 按钮和快捷操作共用一份判断，账号或数据源切换时不能复用上次的在线状态。
  const sendBlockedReason = chatSendRestriction({
    access: sendAccess.data,
    source: pinSession.binding,
    readOnly: qqReadOnly,
    failed: sendAccess.isError,
    mode: displaySettings.data?.qqCapabilityMode,
  });
  const sendAvailable = !sendBlockedReason;
  const sendOnlineBlockedNotice = (action: string) =>
    sendBlockedReason ? { message: sendBlockedReason, detail: `暂时无法${action}。` } : null;
  const groupBugStatus = trpc.groupFeedback.status.useQuery(undefined, {
    enabled: onlineReady,
    refetchOnWindowFocus: true,
    staleTime: 8000,
  });
  const buddies = useConditionalDirectory(
    getQueryKey(trpc.account.listBuddies, directoryPage, 'query'),
    'listBuddies',
    pinSession.binding,
    () => client.account.listBuddies.query(directoryPage),
    directoryOptions,
    directoryPage,
  );
  const botUidList = trpc.account.botUids.useQuery(undefined, profileOptions);
  const categories = useConditionalDirectory(
    getQueryKey(trpc.account.listCategories, undefined, 'query'),
    'listCategories',
    pinSession.binding,
    () => client.account.listCategories.query(),
    directoryOptions,
  );
  const profiles = useConditionalDirectory(
    getQueryKey(trpc.account.listProfiles, directoryPage, 'query'),
    'listProfiles',
    pinSession.binding,
    () => client.account.listProfiles.query(directoryPage),
    profileOptions,
    directoryPage,
  );
  const noticeOptions = { enabled: noticesReady || contactsPageOpen, staleTime: 60_000 };
  const buddyRequests = trpc.account.listBuddyRequests.useQuery(
    { limit: CONTACT_NOTICE_LIMIT },
    noticeOptions,
  );
  const groupNotifies = trpc.account.listGroupNotifies.useQuery(
    { limit: CONTACT_NOTICE_LIMIT },
    noticeOptions,
  );
  const openedUin = useViewState((s) => s.openedUin);
  const buddyAccountConfig = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: Boolean(openedUin),
    refetchOnMount: false,
  });
  const onlineBuddyFallbackAllowed = Boolean(
    pinSession.available &&
      pinSession.binding &&
      buddyAccountConfig.data?.uin === pinSession.binding.expectedAccountUin &&
      buddyAccountConfig.data?.configId === pinSession.binding.expectedAccountConfigId &&
      !buddyAccountConfig.data?.static,
  );
  const needsOnlineBuddyFallback =
    onlineBuddyFallbackAllowed &&
    (buddies.isError || (buddies.isFetched && (buddies.data?.length ?? 0) === 0));
  const onlineFriendRoster = trpc.account.qqWrite.friendRoster.useQuery(pinSession.binding!, {
    enabled: needsOnlineBuddyFallback,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const effectiveBuddies = useMemo(
    () =>
      resolveEffectiveBuddies({
        localBuddies: buddies.data as BuddyWire[] | undefined,
        localError: buddies.error,
        localFetched: buddies.isFetched,
        onlineRosterFriends: onlineFriendRoster.data?.friends,
        onlineRosterPartial: onlineFriendRoster.data?.partial === true,
        onlineFallbackAllowed: needsOnlineBuddyFallback,
      }),
    [
      buddies.data,
      buddies.error,
      buddies.isFetched,
      onlineFriendRoster.data?.friends,
      onlineFriendRoster.data?.partial,
      needsOnlineBuddyFallback,
    ],
  );
  const effectiveBuddiesQuery = useMemo(
    () => ({ data: effectiveBuddies.buddies, complete: effectiveBuddies.friendsComplete }),
    [effectiveBuddies.buddies, effectiveBuddies.friendsComplete],
  );
  const buddiesError = buddies.isError
    ? buddies.error instanceof Error
      ? buddies.error.message
      : String(buddies.error ?? '读取好友列表失败')
    : null;
  const retryBuddies = useCallback(() => {
    void buddies.refetch();
    if (needsOnlineBuddyFallback) void onlineFriendRoster.refetch();
  }, [buddies, needsOnlineBuddyFallback, onlineFriendRoster]);
  const user = useMemo(
    () => currentUser(openedUin, selfProfile.data),
    [openedUin, selfProfile.data],
  );
  selfUidRef.current = user?.uid;
  const specialCareUnavailable = specialCareBlocker(sendAccess.data);
  const specialCare = trpc.account.specialCare.useQuery(
    { selfUin: openedUin ?? '' },
    {
      enabled: shouldQuerySpecialCare({
        onlineReady,
        openedUin,
        specialCareUnavailable,
        contactsPageOpen,
      }),
      staleTime: 30 * 60 * 1000,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
  const batchSettled = (
    startupStage === 1
      ? [buddies, categories]
      : startupStage === 2
        ? [allGroups]
        : startupStage === 3
          ? [profiles, botUidList]
          : startupStage === 4
            ? [
                hiddenSessions,
                deletedSessions,
                officialAccounts,
                serviceAccounts,
                guildDirectSessions,
              ]
            : startupStage === 5
              ? [buddyRequests, groupNotifies]
              : []
  ).every((query) => query.isFetched && !query.isFetching);
  const essentialReady = firstContactsReady && selfProfile.isFetched;
  useEffect(() => {
    const next = nextStartupQueryStage(startupStage, essentialReady, batchSettled);
    if (next === null) return;
    return scheduleStartupQueryBatch(
      () => setStartupStage(next),
      () => !initialMessagesPendingRef.current && queryClient.isFetching() === 0,
    );
  }, [startupStage, essentialReady, batchSettled, queryClient]);
  const [refreshingContacts, setRefreshingContacts] = useState(false);
  const refreshingContactsRef = useRef(false);
  const refreshContacts = async (): Promise<void> => {
    const pushToast = sourceToastPush(
      notificationSource({ kind: 'app', target: { kind: 'view', view: 'contacts' } }),
    );
    if (refreshingContactsRef.current) return;
    const accountUin = openedUin;
    refreshingContactsRef.current = true;
    setRefreshingContacts(true);
    try {
      const results = await Promise.all([
        buddies.refetch(),
        categories.refetch(),
        profiles.refetch(),
        refreshProfileCache()
          .then(() => ({ isError: false }))
          .catch(() => ({ isError: true })),
        client.account.botUids
          .query({ refresh: true })
          .then((data) => {
            if (useViewState.getState().openedUin === accountUin)
              utils.account.botUids.setData(undefined, data);
            return { isError: false };
          })
          .catch(() => ({ isError: true })),
        allGroups.refetch(),
        contacts.refetch(),
        hiddenSessions.refetch(),
        deletedSessions.refetch(),
        buddyRequests.refetch(),
        groupNotifies.refetch(),
        ...(onlineReady && accountUin && specialCareUnavailable === null
          ? [
              client.account.specialCare
                .query({ selfUin: accountUin, refresh: true })
                .then((data) => {
                  if (useViewState.getState().openedUin === accountUin)
                    utils.account.specialCare.setData({ selfUin: accountUin }, data);
                  return { isError: false };
                })
                .catch(() => ({ isError: true })),
            ]
          : []),
      ]);
      if (
        useViewState.getState().openedUin === accountUin &&
        results.some((result) => result.isError)
      )
        pushToast({
          tone: 'info',
          durationKind: 'failure',
          title: '部分联系人数据刷新失败，已保留上次结果',
        });
    } catch {
      if (useViewState.getState().openedUin === accountUin)
        pushToast({ tone: 'info', durationKind: 'failure', title: '联系人刷新失败，请稍后重试' });
    } finally {
      refreshingContactsRef.current = false;
      setRefreshingContacts(false);
    }
  };

  // ARK Feed 显示状态（公众号/服务号消息流）
  const [arkFeedState, setArkFeedState] = useState<{
    kind: 'official' | 'service' | 'aiAssistant';
    conversationId: string;
    title: string;
    anchorId?: string;
    /** AI 助手打开时默认展示的 sessionId。 */
    sessionId?: string;
  } | null>(null);
  const [phoneBackupChat, setPhoneBackupChat] = useState<{
    backupId: string;
    chatUin: string;
    kind: 'group' | 'direct';
    peerUid: string;
    peerUin: string;
    title: string;
    sourceTag: string;
  } | null>(null);

  const liveTimelineKeys = useRef(new Map<string, string>());
  const pendingProxyJump = useRef<{
    scope: string;
    selection: NonNullable<typeof selectionRef.current>;
    id: string;
    resolve(retry: boolean): void;
  } | null>(null);
  const cancelProxyJump = useCallback(() => {
    pendingProxyJump.current?.resolve(false);
    pendingProxyJump.current = null;
  }, []);
  const latestMessageWindowRef = useRef(anchoredToLatest);
  latestMessageWindowRef.current = anchoredToLatest;
  const recentContactsForPush = useRef(recentContactsByUid);
  recentContactsForPush.current = recentContactsByUid;
  const [calendarDataRevision, setCalendarDataRevision] = useState(0);
  const calendarOpenRef = useRef(false);

  useEffect(() => {
    const binding = messageBindingRef.current;
    if (!messageScope || !binding) return;
    const sub = client.account.onRoamingMessages.subscribe(binding, {
      onData(change) {
        if (messageScopeRef.current !== messageScope) return;
        if (calendarOpenRef.current) setCalendarDataRevision((revision) => revision + 1);
        conversationWindows.markDirty(
          conversationWindowKey(messageScope, change.kind, change.conv),
        );
        const incoming = change.messages.map(toMessageWire);
        if (change.live) {
          for (const row of incoming) {
            const identity = timelineMessageIdentity(row);
            if (!identity) continue;
            const keys = liveTimelineKeys.current;
            keys.set(
              JSON.stringify([messageScope, change.kind, change.conv, identity]),
              timelineRowKey(row),
            );
            if (keys.size > 512) keys.delete(keys.keys().next().value!);
          }
          const contact = recentContactsForPush.current.get(change.conv);
          if (contact && unreadChatType(contact.chatType) === (change.kind === 'group' ? 2 : 1)) {
            const latest = latestContactPreviewMessage(contact, incoming, canPreviewContactMessage);
            setObservedContactPreviews((previous) =>
              observeContactPreview(previous, contact, latest),
            );
          }
          if (change.livePeer) {
            const latest = latestContactPreviewMessage(
              { targetUid: change.conv, chatType: change.kind === 'group' ? 2 : 1, sendTime: '0' },
              incoming,
              canPreviewContactMessage,
            );
            if (latest) observeLiveRecentContact(change.kind, change.conv, change.livePeer, latest);
          }
        } else if (change.recallPatch) {
          const contact = recentContactsForPush.current.get(change.conv);
          if (!contact || incoming.some((row) => BigInt(row.msgSeq) >= BigInt(contact.msgSeq)))
            refreshRecentTargets([change.conv]);
        } else {
          // WeQ 发送缓存不会改 QQ 库，也就不会触发 onDbChanged。
          refreshRecentHead();
          refreshRecentTargets([change.conv]);
        }
        const selection = selectionRef.current;
        if (
          !selection ||
          selection.id !== change.conv ||
          (selection.kind === 'group' ? 'group' : 'c2c') !== change.kind
        )
          return;
        const allowZeroSeq = change.kind === 'c2c' && isDatalineUid(change.conv);
        setLoaded((current) => {
          if (selectionRef.current !== selection) return current;
          if (
            (change.live || incoming.some((row) => row.localSent)) &&
            latestMessageWindowRef.current
          )
            return mergeRoamingTimeline(change.kind, current, incoming, { allowZeroSeq });
          return mergeRoamingWindow(change.kind, current, incoming, { allowZeroSeq });
        });
      },
      onError(error) {
        console.error('[roaming] cache subscription failed', error);
      },
    });
    return () => sub.unsubscribe();
  }, [
    utils,
    messageScope,
    conversationWindows,
    observeLiveRecentContact,
    refreshRecentHead,
    refreshRecentTargets,
    setLoaded,
    messageBindingRef,
    messageScopeRef,
    selectionRef,
  ]);

  // 同一账号重绘时保留待补查的草稿和目录，执行时再取当前查询工具。
  const getDirectoryUtils = useStableCallback(() => utils.account);
  // 已知新消息按会话校准。文件事件没有变化范围，仍立即检查当前正文里的同序号灰条。
  useEffect(() => {
    const binding = messageBindingRef.current;
    if (!messageScope || !binding) return;
    let pendingFileAt: number | undefined;
    let headFileAt: number | undefined;
    const refreshDrafts = async () => {
      if (messageScopeRef.current !== messageScope) return true;
      const account = getDirectoryUtils();
      await Promise.all([
        account.listConversationDraftTimes.invalidate(binding),
        account.listDrafts.invalidate(binding),
      ]);
      return true;
    };
    const draftRefresh = createUnreadRefresh(refreshDrafts, 100);
    let draftMayHaveChanged = false;
    // 不明范围的库写入通常与草稿无关。托盘期间只记一次，明确的草稿通知仍走快速刷新。
    const desktopHidden = () => !IS_WEB && document.visibilityState === 'hidden';
    const resumeDrafts = () => {
      if (!draftMayHaveChanged || desktopHidden()) return;
      draftMayHaveChanged = false;
      draftRefresh.request();
    };
    const draftFallback = createUnreadRefresh(async () => {
      if (!draftMayHaveChanged || desktopHidden()) return true;
      draftMayHaveChanged = false;
      try {
        return await refreshDrafts();
      } catch (error) {
        draftMayHaveChanged = true;
        throw error;
      }
    }, 15_000);
    // 隐藏、置顶和聚合目录的本机操作有定向更新；外部 QQ 的未知变化合并校准。
    const metadataRefresh = createUnreadRefresh(async () => {
      if (messageScopeRef.current !== messageScope) return true;
      const account = getDirectoryUtils();
      await Promise.all([
        account.listTopContacts.invalidate(),
        account.listHiddenSessions.invalidate(),
        account.listOfficialAccounts.invalidate(),
        account.listServiceAccounts.invalidate(),
      ]);
      return true;
    }, 30_000);
    const unknownRefresh = createUnreadRefresh(async () => {
      if (messageScopeRef.current !== messageScope) return true;
      if (pendingFileAt === undefined || headFileAt !== pendingFileAt) {
        headFileAt = pendingFileAt;
        refreshRecentHead();
      }
      refreshRecentTargets();
      return true;
    }, 1000);
    let backgroundRevision = 0;
    const backgroundRefresh = createUnreadRefresh(async () => {
      if (messageScopeRef.current !== messageScope) return true;
      if (loadedRevisionRef.current < backgroundRevision) await refreshWindow();
      if (headFileAt !== pendingFileAt) {
        headFileAt = pendingFileAt;
        refreshRecentHead();
      }
      refreshRecentTargets();
      return true;
    }, 5000);
    const sub = client.account.onDbChanged.subscribe(binding, {
      onData(notice) {
        if (messageScopeRef.current !== messageScope) return;
        if (notice?.draftChanged) {
          draftMayHaveChanged = false;
          draftRefresh.request();
          return;
        }
        if (!IS_WEB && notice?.at) recordMessagePhase('observedToRenderer', Date.now() - notice.at);
        dbRevisionRef.current += 1;
        const selected = selectionRef.current;
        const selectedKind = selected?.kind === 'group' ? 'group' : 'c2c';
        const activeKey = selected
          ? conversationWindowKey(messageScope, selectedKind, selected.id)
          : undefined;
        if (notice?.targets) {
          let selectedChanged = false;
          for (const { kind, conv } of notice.targets) {
            const key = conversationWindowKey(messageScope, kind, conv);
            conversationWindows.markDirty(key);
            selectedChanged ||= key === activeKey;
          }
          if (selectedChanged) {
            void refreshWindow();
            setBackfillRevision((count) => count + 1);
          }
          if (notice.targets.length) {
            if (headFileAt !== notice.at) {
              headFileAt = notice.at;
              const known =
                desktopHidden() &&
                notice.targets.every(({ kind, conv }) => {
                  // 只认数据库已落库的会话，避免把实时推送临时合成的新会话误判成已知并延后读通知策略。
                  const contact = nativeRecentContactsRef.current.get(conv);
                  return contact && unreadChatType(contact.chatType) === (kind === 'group' ? 2 : 1);
                });
              refreshRecentHead(known ? 'known' : undefined);
            }
            refreshRecentTargets(notice.targets.map(({ conv }) => conv));
          }
          return;
        }
        pendingFileAt = notice?.at;
        const activeNotified = notice?.notifiedTargets?.some(
          ({ kind, conv }) => kind === selectedKind && conv === selected?.id,
        );
        conversationWindows.noteUnknownChange(activeNotified ? undefined : activeKey);
        if (activeNotified) backgroundRevision = conversationWindows.revision;
        else {
          void refreshWindow();
          setBackfillRevision((count) => count + 1);
        }
        if (notice?.notifiedTargets?.length) {
          backgroundRefresh.request();
        } else {
          unknownRefresh.request();
        }
        draftMayHaveChanged = true;
        if (!desktopHidden()) draftFallback.request();
        metadataRefresh.request();
      },
      onError(err) {
        console.error('[live] onDbChanged subscription error', err);
      },
    });
    if (!IS_WEB) document.addEventListener('visibilitychange', resumeDrafts);
    return () => {
      if (!IS_WEB) document.removeEventListener('visibilitychange', resumeDrafts);
      metadataRefresh.dispose();
      unknownRefresh.dispose();
      backgroundRefresh.dispose();
      draftRefresh.dispose();
      draftFallback.dispose();
      sub.unsubscribe();
    };
  }, [
    getDirectoryUtils,
    refreshWindow,
    messageScope,
    conversationWindows,
    refreshRecentHead,
    refreshRecentTargets,
    messageBindingRef,
    messageScopeRef,
    dbRevisionRef,
    loadedRevisionRef,
    selectionRef,
  ]);

  const [conversationPrefs, setConversationPrefs] = useState<ConversationPreferences>({});
  useEffect(() => {
    if (!topContacts.data) return;
    const pinned = new Set(topContacts.data.map((row) => row.targetId));
    setConversationPrefs((current) => {
      let changed = false;
      const next = { ...current };
      for (const [id, preference] of Object.entries(current))
        if (/^(?:u_[A-Za-z0-9_-]+|[1-9]\d*)$/.test(id) && preference.pinned !== pinned.has(id)) {
          next[id] = { ...preference, pinned: pinned.has(id) };
          changed = true;
        }
      return changed ? next : current;
    });
  }, [topContacts.data]);
  const [groupAssistantPins, setGroupAssistantPins] = useState(() =>
    loadGroupAssistantPins(openedUin ?? ''),
  );
  useEffect(() => {
    const refresh = () => setGroupAssistantPins(loadGroupAssistantPins(openedUin ?? ''));
    return subscribeAccountRecords(refresh);
  }, [openedUin]);
  const mergeForwardVersions = useMemo(() => new Map<string, string | null>(), [messageScope]);
  const settingsNavigation = useSettingsNavigation();
  const unreadMarkers = useUnreadMarkers();
  const [settingsSearchTarget, setSettingsSearchTarget] = useState<SettingsSearchTarget | null>(
    null,
  );
  const [toolSearchRequest, setToolSearchRequest] = useState<ToolSearchRequest | null>(null);
  const {
    categories: searchCategories,
    setCategories: setSearchCategories,
    appEnabled: appSearchEnabled,
    setAppEnabled: setAppSearchEnabled,
    numberLookupEnabled,
    setNumberLookupEnabled,
    sources: searchSources,
    setSources: setSearchSources,
  } = useSearchPreferences();
  const [conversationView, setConversationView] = usePageState<ConversationView>(
    'workspace:conversation-view',
    'regular',
    z.enum(CONVERSATION_VIEWS),
  );
  const [regularReturnScope, setRegularReturnScope] = useState<string | null>(null);
  const [searchViewOrigin, setSearchViewOrigin] = useState<{
    scope: string;
    query: string;
    view: ConversationView;
    restoreList?: () => void;
    selection: { id: string; restore: () => void } | null;
  } | null>(null);
  const captureConversationListPosition = useRef<(() => () => void) | null>(null);
  const readConversationListQuery = useRef<(() => string) | null>(null);
  const searchReturnView =
    searchViewOrigin?.scope === messageScope && searchViewOrigin.view !== conversationView
      ? searchViewOrigin.view
      : undefined;
  const returnToRegular =
    !searchReturnView &&
    regularReturnScope === messageScope &&
    conversationView !== 'regular' &&
    conversationView !== 'all';
  const changeConversationView = useStableCallback(
    (view: ConversationView, navigation: 'open' | 'switch' = 'open') => {
      setSearchViewOrigin(null);
      if (navigation === 'switch' || view === 'regular' || view === 'all')
        setRegularReturnScope(null);
      else if (conversationView === 'regular' || searchReturnView === 'regular')
        setRegularReturnScope(messageScope);
      setConversationView(view);
    },
  );
  useEffect(() => {
    if (conversationView !== 'phoneBackup' && phoneBackupChat) setPhoneBackupChat(null);
  }, [conversationView, phoneBackupChat]);
  useEffect(() => {
    const activeId = phoneBackupOverview.data?.active?.record.id;
    if (phoneBackupChat && activeId !== phoneBackupChat.backupId) setPhoneBackupChat(null);
  }, [phoneBackupOverview.data, phoneBackupChat]);
  const closeConversationOutsideView = useStableCallback((view: ConversationView) => {
    if (
      view !== conversationView &&
      preferenceValue('closeConversationOutsideView') &&
      activeDirectoryConversation &&
      !activeConversationBelongsToView(
        conversationViews,
        view,
        allConversationOptions,
        activeDirectoryConversation,
      )
    ) {
      flushAllDirtyDrafts();
      if (shell.view === 'agentlab') {
        setVirtualOpen(null);
        setCloneSearchTarget(null);
      }
      setSpecialChat(null);
      setArkFeedState(null);
      setMobileConversationList(true);
      shell.openConversation(null);
    }
  });
  const switchConversationView = useStableCallback(
    (view: ConversationView, navigation: 'open' | 'switch' = 'open') => {
      closeConversationOutsideView(view);
      changeConversationView(view, navigation);
    },
  );
  const conversationViewsRef = useRef<ConversationViewDirectory | null>(null);
  const [specialChat, setSpecialChat] = useState<'assistant' | 'guild' | null>(null);
  const mobileLayout = useMobileWebLayout();
  const [mobileConversationList, setMobileConversationList] = useState(false);
  const [assistantSessionId, setAssistantSessionId] = useState<string | null>(null);
  const [assistantVisited, setAssistantVisited] = useState(false);
  const [deletedAssistantSessions, setDeletedAssistantSessions] = useState<string[]>([]);
  const [conversationLocate, setConversationLocate] = useState<ConversationLocateRequest | null>(
    null,
  );
  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(() => {
    try {
      return window.localStorage?.getItem('weq.desktop.sidebarCollapsed.v1') === '1';
    } catch {
      return false;
    }
  });
  const setSidebarCollapsed = useCallback((next: boolean | ((previous: boolean) => boolean)) => {
    setSidebarCollapsedState((previous) => {
      const resolved = typeof next === 'function' ? next(previous) : next;
      try {
        window.localStorage?.setItem('weq.desktop.sidebarCollapsed.v1', resolved ? '1' : '0');
      } catch {
        // 忽略受限环境写入失败
      }
      return resolved;
    });
  }, []);
  const [unreadConversationCycle] = useState(createUnreadConversationCycle);
  const requestConversationExport = useRequestContentExport();
  const openAssistantConversation = useStableCallback(
    (sessionId: string, searchTarget?: GeneratedSearchHit): void => {
      flushAllDirtyDrafts();
      setAssistantVisited(true);
      setMobileConversationList(false);
      setAssistantSessionId(sessionId);
      setAssistantSearchTarget(searchTarget ?? null);
      setSpecialChat('assistant');
      setArkFeedState(null);
      setConversationLocate({ id: `assistant:${sessionId}`, revision: Date.now() });
      shell.switchView('messages', 'detail');
    },
  );
  const locateConversationInView = useStableCallback(
    (id: string, preferred?: ConversationView, fromSearch = false) => {
      const directory = conversationViewsRef.current;
      const view = fromSearch
        ? conversationViewForSearchTarget(
            directory,
            conversationView,
            allConversationOptions,
            id,
            preferred,
          )
        : (preferred ?? conversationViewForTarget(directory, id));
      setConversationLocate((previous) => ({
        id,
        revision: Math.max(Date.now(), (previous?.revision ?? 0) + 1),
      }));
      if (!fromSearch) {
        changeConversationView(view);
        return;
      }
      if (searchViewOrigin?.scope !== messageScope || searchViewOrigin.query !== searchQuery) {
        setSearchViewOrigin({
          scope: messageScope,
          query: searchQuery,
          view: conversationView,
          restoreList: captureConversationListPosition.current?.(),
          selection: activeDirectoryConversation && {
            id: activeDirectoryConversation.id,
            restore: () => {
              setSpecialChat(specialChat);
              setArkFeedState(arkFeedState);
              setAssistantSessionId(assistantSessionId);
              setAssistantSearchTarget(assistantSearchTarget);
              setGuildSearchTarget(guildSearchTarget);
              setVirtualOpen(virtualOpen);
              setCloneSearchTarget(cloneSearchTarget);
              if (shell.view === 'agentlab') shell.switchView('agentlab');
              else shell.switchView('messages');
              shell.setActiveConversationId(shell.activeConversationId);
            },
          },
        });
        if (searchReturnView) setRegularReturnScope(null);
      }
      setConversationView(view);
    },
  );
  const returnToSearchView = useStableCallback(() => {
    if (!searchViewOrigin || !searchReturnView) return;
    const { selection, restoreList } = searchViewOrigin;
    setConversationLocate(null);
    restoreList?.();
    const canRestoreSelection =
      selection &&
      conversationViewRows(conversationViews, searchReturnView, allConversationOptions).some(
        (row) => row.id === selection.id && row.type !== 'merged',
      );
    if (canRestoreSelection) flushAllDirtyDrafts();
    else closeConversationOutsideView(searchReturnView);
    setSearchViewOrigin(null);
    setConversationView(searchReturnView);
    if (canRestoreSelection) selection.restore();
    if (mobileLayout) setMobileConversationList(true);
  });
  // 按 key 细粒度订阅偏好：任意偏好写入或账号状态快照同步不再重渲染整个 MainView。
  const showInteractionBadge = usePreferenceValue('showInteractionBadge');
  const showTypingBadge = usePreferenceValue('showTypingBadge');
  const trackInteractionNotifications = useNotificationPolicy(
    (state) =>
      state.events.recall.banner ||
      state.events.recall.system ||
      state.events.poke.banner ||
      state.events.poke.system,
  );
  const interactionBadges = useConversationInteractionBadges(
    pinSession.binding,
    showInteractionBadge || trackInteractionNotifications,
  );
  const interactionViewportLocked = useAppLock((state) => state.locked);
  const includeHiddenConversations = usePreferenceValue('allConversationsIncludeHidden');
  const includeDeletedConversations = usePreferenceValue('allConversationsIncludeDeleted');
  const showDeletedInRegularView = usePreferenceValue('showDeletedInRegularView');
  const allConversationOptions = useMemo(
    () => ({
      includeHidden: includeHiddenConversations,
      includeDeleted: includeDeletedConversations,
    }),
    [includeHiddenConversations, includeDeletedConversations],
  );
  useEffect(() => {
    setToolSearchRequest(null);
    setSettingsSearchTarget(null);
  }, [messageScope]);
  const [surfaceNavigation, setSurfaceNavigation] = useState(0);
  const mainPanelRef = useRef<HTMLDivElement>(null);
  /** 打开设置时要先落到哪一屏（损坏弹窗 → 数据库宽容）。 */
  const [settingsSection, setSettingsSection] = useState<SettingsDialogSectionId | undefined>(
    undefined,
  );
  const { tool: maintenanceTool, setTool: setMaintenanceTool } =
    useSettingsMaintenance(messageScope);
  useEffect(() => () => useCaptureWindow.getState().dismiss(messageScope), [messageScope]);
  function openMaintenance(tool: MaintenanceTool) {
    if (messageScopeRef.current !== messageScope) return;
    if (isRemoteClient() && remoteUnsupportedTools.includes(tool)) {
      pushToast({ tone: 'info', title: '此项仅在电脑端支持' });
      return;
    }
    if (tool === 'database') {
      setMaintenanceTool(null);
      useDatabaseBrowserWindow.getState().open();
      return;
    }
    if (tool === 'capture') {
      if (!messageScope) {
        pushToast({
          tone: 'warning',
          title: '当前账号与数据源尚未就绪',
          source: notificationSource({
            kind: 'app',
            target: { kind: 'setting', section: 'account' },
          }),
        });
        return;
      }
      setMaintenanceTool(null);
      useCaptureWindow.getState().open(messageScope, openedUin ?? '');
      return;
    }
    if (tool === 'db-repair') {
      setMaintenanceTool(null);
      useDbRepairWindow.getState().open({
        uin: openedUin ?? '',
        configId,
        name: user.displayName,
        avatarUrl: user.avatarUrl ?? '',
      });
      return;
    }
    setMaintenanceTool(tool);
  }
  const [qzoneAlbumOpen, setQzoneAlbumOpen] = useState(false);
  const [temporaryConversations, setTemporaryConversations] = useState<
    Record<string, { conversation: Conversation; appearedAt: number }>
  >({});
  const [qzoneSpaceRequest, setQzoneSpaceRequest] = useState<QzoneSpaceRequest | null>(null);
  /** 空间页当前所在的空间 QQ 号（浮动工具按当前位置导出）。 */
  const [currentQzoneUin, setCurrentQzoneUin] = useState<string | null>(null);
  /** 频道私聊当前打开的 nodeId（浮动工具按当前位置导出）。 */
  const [activeGuildNodeId, setActiveGuildNodeId] = useState<string | null>(null);
  const [dressUpTarget, setDressUpTarget] = useState<{
    kind: DressKind;
    pack?: { id: string; name: string };
    revision: string | number;
  } | null>(null);
  const [mailOpenTarget, setMailOpenTarget] = useState<MailOpenTarget | null>(null);
  const [guildSearchTarget, setGuildSearchTarget] = useState<
    (Extract<ContentSearchTarget, { kind: 'guildMessage' }> & { revision: string }) | null
  >(null);
  const developmentDressTools = useDevelopmentDressTools();
  // 装扮样式注入提到这一层 —— 进主界面就生效,不必先打开装扮页。
  useDressSkin();
  const [albumDialog, setAlbumDialog] = useState<{
    groupCode: string;
    groupName: string;
    initialAlbumId?: string;
    searchRevision?: string;
  } | null>(null);
  const [groupFileDialog, setGroupFileDialog] = useState<{
    groupCode: string;
    groupName: string;
    initialFolderId?: string;
    initialFileId?: string;
    searchRevision?: string;
  } | null>(null);
  const [groupSidebarPopover, setGroupSidebarPopover] = useState<{
    kind: GroupSidebarFeature;
    groupCode: string;
    groupName: string;
    conversationId: string;
    anchor: HTMLElement;
    ownerKey: string;
    noticeId?: string;
    initialMsgSeq?: number;
  } | null>(null);
  const [mutualMarkDialog, setMutualMarkDialog] = useState<{
    uin: string;
    name: string;
    markId?: string;
    ownerKey: string;
  } | null>(null);
  const toggleGroupSidebarPopover = useCallback(
    (
      kind: GroupSidebarFeature,
      conversation: Extract<Conversation, { type: 'group' }>,
      anchor: HTMLElement,
    ) => {
      setGroupSidebarPopover((current) =>
        current?.kind === kind &&
        current.groupCode === conversation.id &&
        current.ownerKey === messageScope
          ? null
          : {
              kind,
              groupCode: conversation.id,
              groupName: displayGroupName(conversation.group, conversation.id),
              conversationId: conversation.id,
              anchor,
              ownerKey: messageScope,
            },
      );
    },
    [messageScope],
  );
  const [groupWorkspaceLocation, setGroupWorkspaceLocation] = useState<{
    code: string;
    section?: import('../lib/profileNavigation').GroupWorkspaceTab;
    albumId?: string;
    folderId?: string;
    fileId?: string;
  } | null>(null);
  /** 群成员管理弹窗（改群昵称 / 踢人）：应用层持有，与群公告 / 群精华同层。 */
  const [groupMemberDialog, setGroupMemberDialog] = useState<
    | { kind: 'rename'; groupId: string; targetUid: string; name: string; initialCard: string }
    | { kind: 'kick'; groupId: string; targetUid: string; name: string }
    | null
  >(null);
  const [groupTitleDialog, setGroupTitleDialog] = useState<{
    groupCode: string;
    uid: string;
    name: string;
  } | null>(null);
  /** 防撤回面板（「更多 → 防撤回」）：弹窗，不是视图。 */
  /** 会话设置（头部顶栏的设置按钮）：群聊 / 私聊各一份。 */
  const [convSettings, setConvSettings] = useState<
    (ConversationSettingsRequest & { ownerKey: string }) | null
  >(null);
  useEffect(() => setConvSettings(null), [messageScope]);
  const reopenConversationSettings = useCallback(
    (section: ConversationSettingsSection) => {
      if (!convSettings) return;
      setConvSettings((current) =>
        current?.ownerKey === convSettings.ownerKey &&
        current.kind === convSettings.kind &&
        current.conv === convSettings.conv
          ? current
          : {
              ...convSettings,
              initialSection: section,
              anchor: convSettings.anchor?.isConnected ? convSettings.anchor : undefined,
            },
      );
    },
    [convSettings],
  );
  const openProfileConversationSettings = useCallback(
    (request: ConversationSettingsRequest) => {
      setConvSettings({ ...request, ownerKey: messageScope });
    },
    [messageScope],
  );
  const [remarkTarget, setRemarkTarget] = useState<RoamingTarget | null>(null);
  const [renameCloneTarget, setRenameCloneTarget] = useState<RenameCloneTarget | null>(null);
  const [groupBugDialog, setGroupBugDialog] = useState<{
    groupCode: string;
    groupName: string;
  } | null>(null);
  // 「已退群成员」灯箱：与群公告 / 群精华同一层（应用层持有开关，数据只读本地
  // group_member3 64016=1，不碰协议）。
  const [groupLeftMembersDialog, setGroupLeftMembersDialog] = useState<{
    groupCode: string;
    groupName: string;
  } | null>(null);
  // 群聊事件分析窗口（仅群聊；入口在群工具菜单，由该群开关控制）。
  const [groupEventsDialog, setGroupEventsDialog] = useState<{
    groupId: string;
    groupName: string;
  } | null>(null);
  const [memberCard, setMemberCard] = useState<{
    member: User;
    anchor: ProfilePoint;
    fromSpace?: boolean;
    /** 通知名片显式指定群上下文；null 表示好友通知，不继承当前聊天。 */
    groupContext?: { code: string; name: string } | null;
    /** 从关系图谱进来：带上共同群，资料卡的「聊天分析」才有群可分析。 */
    groupCode?: string;
    groupName?: string;
  } | null>(null);
  const [numberGroupCard, setNumberGroupCard] = useState<{
    accountUin: string | null;
    conversation: Extract<Conversation, { type: 'group' }>;
    anchor: HTMLElement | OverlayAnchor;
    detailsKnown?: boolean;
  } | null>(null);
  const [conversationIdentity, setConversationIdentity] = useState<{
    conversation: Extract<Conversation, { type: 'direct' }>;
    anchor: OverlayAnchor;
  } | null>(null);

  function openConversationProfile(conversation: ConcreteConversation, anchor: HTMLElement) {
    // 菜单点击后卸载；保留点击当时的位置，让名片仍在该处打开。
    const rect = anchor.getBoundingClientRect();
    closeConversationProfile();
    if (conversation.type === 'group') {
      setNumberGroupCard({
        accountUin: openedUin,
        conversation,
        anchor: { element: anchor, rect },
      });
    } else if (
      conversation.generated ||
      readonlyConversationKind(conversation) ||
      isDatalineUid(conversation.id)
    ) {
      setConversationIdentity({ conversation, anchor: { element: anchor, rect } });
    } else {
      setMemberCard({
        member: conversation.otherUser,
        anchor: { x: rect.right, y: rect.top, trigger: anchor },
        groupContext: null,
      });
    }
  }

  function closeConversationProfile() {
    setMemberCard(null);
    setNumberGroupCard(null);
    setConversationIdentity(null);
  }

  const [addMessageConv, setAddMessageConv] = useState<Conversation | null>(null);
  // 合并转发：从聊天多选进入时带着一份草稿 + 会话成员候选；
  // 全局合成使用独立工作窗口，本地多选的合并转发仍复用原编辑器。
  const [mergeForwardDraft, setMergeForwardDraft] = useState<{
    draft: MfDraft;
    senderMode: 'conversation' | 'global';
    members: MfPerson[];
  } | null>(null);
  const [taskFlashShare, setTaskFlashShare] = useState<{
    scope: string;
    filesetId: string;
    name: string;
  } | null>(null);
  const [forwardedConversations, setForwardedConversations] =
    useState<ForwardedConversations | null>(null);
  const compositionWindow = useCompositionWindow();
  const [materialTabRequest, setMaterialTabRequest] = useState(0);
  const { open: openGroupResourceWindow, windows: groupResourceWindows } = useGroupResourceWindows({
    ownerKey: messageScope,
  });
  // 发出去但还没被 QQ 同步回来的合并转发（乐观渲染；不写库、不落缓存文件）。
  const [optimisticForwards, setOptimisticForwards] = useState<OptimisticForward[]>([]);
  const outgoingEchoAliases = useMemo(() => new Map<string, string>(), [messageScope]);
  // 同上，但发出去的是 Ark 卡片（推荐好友 / 推荐群 / 位置 / 图文 / 自定义 JSON）。
  const [optimisticArks, setOptimisticArks] = useState<OptimisticArk[]>([]);
  // 同上，但发出去的是普通消息（文本 / @ / 表情 / 图片 / 视频 / 语音 / 文件…）。
  const [optimisticMessages, setOptimisticMessages] = useState<OptimisticMessage[]>([]);
  const [sentPicturePreviews, setSentPicturePreviews] = useState<SentPicturePreviews[]>([]);
  const outgoingReceipt = useOutgoingReceipts(
    messageScope,
    optimisticMessages,
    optimisticArks,
    optimisticForwards,
    setOptimisticMessages,
    setOptimisticArks,
    setOptimisticForwards,
  );
  const outgoingConversationPreviews = useOutgoingConversationPreviews(
    messageScope,
    [optimisticMessages, optimisticArks, optimisticForwards],
    recentContactsData,
  );
  const outgoingQueue = useRef(new OutgoingQueue());
  const outgoingActive = useRef(new Map<string, AbortController>());
  const beginOutgoing = useCallback((id: string): AbortController => {
    const previous = outgoingActive.current.get(id);
    if (previous && !previous.signal.aborted) return previous;
    const controller = new AbortController();
    outgoingActive.current.set(id, controller);
    return controller;
  }, []);

  const finishOutgoing = useCallback((id: string, controller: AbortController) => {
    if (outgoingActive.current.get(id) === controller) outgoingActive.current.delete(id);
  }, []);

  const removeOutgoing = useCallback((id: string) => {
    setOptimisticMessages((rows) => rows.filter((row) => row.id !== id));
    setOptimisticArks((rows) => rows.filter((row) => row.id !== id));
    setOptimisticForwards((rows) => rows.filter((row) => row.id !== id));
  }, []);

  const composerPreviewReleases = useRef(new Map<string, (() => void)[]>());
  useEffect(() => {
    return () => {
      outgoingQueue.current.clear();
      for (const controller of outgoingActive.current.values()) controller.abort();
      outgoingActive.current.clear();
    };
  }, [messageScope]);
  useEffect(() => {
    const ids = new Set(optimisticMessages.map((item) => item.id));
    outgoingQueue.current.retain(ids);
    for (const item of sentPicturePreviews) ids.add(item.id);
    for (const [id, releases] of composerPreviewReleases.current) {
      if (ids.has(id)) continue;
      composerPreviewReleases.current.delete(id);
      for (const release of releases) release();
    }
  }, [optimisticMessages, sentPicturePreviews]);
  useEffect(() => {
    const previews = composerPreviewReleases.current;
    return () => {
      for (const releases of previews.values()) for (const release of releases) release();
      previews.clear();
    };
  }, []);
  /**
   * 当前通话的初始快照。非 null 就渲染通话窗口，窗口自己订阅后续状态并在
   * 结束后回调清空。只做主动发起 —— 来电由 QQ 本体处理，WeQ 收不到那条推送。
   */
  const [groupCallDraft, setGroupCallDraft] = useState<{
    accountUin: string;
    groupId: string;
    groupName: string;
    media: 'audio' | 'video';
  } | null>(null);
  const [activeGroupCall, setActiveGroupCall] = useState<Omit<
    Parameters<typeof GroupCallWindow>[0],
    'onClose'
  > | null>(null);
  const [activeCall, setActiveCall] = useState<Parameters<typeof CallWindow>[0]['initial'] | null>(
    null,
  );
  const outgoingRecordsRef = useRef([optimisticMessages, optimisticArks, optimisticForwards]);
  outgoingRecordsRef.current = [optimisticMessages, optimisticArks, optimisticForwards];
  const outgoingAfterSeq = useCallback(
    (convId?: string) => {
      return captureOutgoingAfterSeq(
        convId,
        selectionRef.current,
        windowRef.current.anchored,
        loadedRef.current,
        outgoingRecordsRef.current,
      );
    },
    [selectionRef, windowRef, loadedRef],
  );
  // 失败占位与「可能未送达」占位共用同一套应用 + 刷新：都只清前端 state，不碰原库。
  const applyOutgoingRemoval = useCallback((remove: OutgoingRemoval) => {
    setOptimisticMessages(remove);
    setOptimisticArks(remove);
    setOptimisticForwards(remove);
  }, []);
  const refreshAfterRemoval = useCallback(
    async (conversations: ReadonlySet<string>) => {
      await Promise.all([
        utils.account.listRecentContacts.invalidate(),
        selectionRef.current && conversations.has(selectionRef.current.id)
          ? refreshWindow()
          : undefined,
      ]);
    },
    [utils, refreshWindow, selectionRef],
  );
  const dismissFailedOutgoing = useFailedOutgoingRemoval(applyOutgoingRemoval, refreshAfterRemoval);
  const dismissUnsentOutgoing = useDismissUnsentOutgoing(applyOutgoingRemoval, refreshAfterRemoval);
  const gapFetchCursors = useRef(new Map<string, number>());
  const gapFetchQueue = useRef(Promise.resolve());
  const activeGapRequest = useRef<{ convId: string; requestId: string } | null>(null);
  const automaticGapAttempts = useRef(new Set<string>());
  /** 乐观条目持有的本地预览 blob（目前只有闪照）；条目被真消息收掉时释放。 */
  const optimisticBlobs = useRef(new Map<string, string>());
  /**
   * 本次会话里「已经成功拉过、但服务端那段 seq 本来就没有可渲染消息」的缺口。
   *
   * 缺口条完全由「相邻两条消息的 seq 差」算出来（`messageGapCount`），所以服务端
   * 返回空槽位 / 空消息时，即使拉取成功、没有报错，提示条也会一直挂着。把这类
   * 缺口记下来传给聊天窗，本次就不再显示（刷新会话 / 重开会话后重新判断）。
   *
   * key 用 `gap:前一条seq:后一条seq`，与多选里的缺口 id 同一套写法。
   */
  const [resolvedGaps, setResolvedGaps] = useState<Set<string>>(() => new Set());
  const [backfillRevision, setBackfillRevision] = useState(0);
  const [unplacedRoaming, setUnplacedRoaming] = useState<{
    conversation: Conversation;
    messages: MessageWire[];
  } | null>(null);
  // 当前会话的删除遮罩与隐藏标记；写入成功后更新，切换来源时清空。
  const [deletedIds, setDeletedIds] = useState<Set<string>>(new Set());
  const [hiddenDeletedIds, setHiddenDeletedIds] = useState<Set<string>>(new Set());
  const deletionRevision = useRef(0);

  const handleMessageRecordEdited = useCallback(() => {
    void refreshWindow();
  }, [refreshWindow]);

  /** kind + conversation key (peer uid / group code) used by the msg endpoints. */
  const convFetchKey = useCallback((c: Conversation): { kind: 'c2c' | 'group'; conv: string } => {
    if (c.type === 'group') return { kind: 'group', conv: c.group.identityValue };
    if (c.type === 'direct') return { kind: 'c2c', conv: c.otherUser.id };
    return { kind: 'c2c', conv: c.id }; // merged — should never actually be called
  }, []);

  type RecordCursor = NonNullable<
    Awaited<ReturnType<typeof client.account.messageHistoryPage.query>>['nextBefore']
  >;
  const readMessageRecords = useCallback(
    async (record: 'recalled' | 'deleted', conversation: Conversation, before?: RecordCursor) => {
      const binding = messageBindingRef.current;
      if (!binding) throw new Error('账号或数据源尚未就绪');
      const page = await client.account.messageHistoryPage.query({
        ...convFetchKey(conversation),
        ...binding,
        record,
        before,
      });
      return { ...page, rows: page.rows.map(toMessageWire) };
    },
    [convFetchKey, messageBindingRef],
  );
  const readRecalledMessages = useCallback(
    (conversation: Conversation, before?: RecordCursor) =>
      readMessageRecords('recalled', conversation, before),
    [readMessageRecords],
  );
  const readDeletedMessages = useCallback(
    (conversation: Conversation, before?: RecordCursor) =>
      readMessageRecords('deleted', conversation, before),
    [readMessageRecords],
  );
  const readRecordReplyMedia = useCallback(
    async (
      conversation: Conversation,
      rows: MessageWire[],
      origin: 'conversation' | 'settings',
    ) => {
      if (origin !== 'settings') return;
      const binding = messageBindingRef.current;
      const pending = new Map(
        rows.filter((row) => needsReplyMedia(row)).map((row) => [row.msgId, row]),
      );
      if (!binding || !pending.size) return;
      const patches = await client.account.replyMedia.query({
        ...convFetchKey(conversation),
        ...binding,
        msgIds: [...pending.keys()],
      });
      return (current: MessageWire[]) => applyReplyMedia(current, pending, patches);
    },
    [convFetchKey, messageBindingRef],
  );
  const recalls = useConversationMessageRecords(
    messageScope,
    messageScopeRef,
    readRecalledMessages,
    readRecordReplyMedia,
  );
  const deletions = useConversationMessageRecords(
    messageScope,
    messageScopeRef,
    readDeletedMessages,
  );
  const { conversation: deletedConv, rows: deletedWires, loading: deletedLoading } = deletions;
  const { conversation: recalledConv, rows: recalledWires, loading: recalledLoading } = recalls;
  const closeConversationRecords = useCallback(() => {
    recalls.close('conversation');
    deletions.close();
  }, [recalls.close, deletions.close]);
  const closeSettingsRecalls = useCallback(() => recalls.close('settings'), [recalls.close]);

  // QQ 原库保留 QQ 式删除；漫游消息只改 WeQ 的可恢复缓存标记。
  const handleDeleteMessage = useCallback(
    async (message: Message, conversation: Conversation, hidden = false) => {
      const pushToast = sourceToastPush(messageNotificationSource(conversation, message));
      if (message.forwardSupplement || messageBatchBlockReason(message, 'delete')) return;
      if (isLocalOutgoingMessage(message)) {
        dismissFailedOutgoing(message, conversation.id);
        return;
      }
      const { kind, conv } = convFetchKey(conversation);
      const scope = messageScopeRef.current;
      const binding = messageBindingRef.current;
      if (!scope || !binding) throw new Error('账号或数据源尚未就绪');
      deletionRevision.current += 1;
      try {
        const removed = await client.account.deleteMessage.mutate({
          msgId: message.id,
          kind,
          conv,
          hideAfterDelete: hidden,
          ...binding,
        });
        if (!removed) throw new Error('未找到可删除的消息记录');
        deletionRevision.current += 1;
        if (messageScopeRef.current !== scope || selectionRef.current?.id !== conversation.id)
          return;
        setDeletedIds((current) => new Set(current).add(message.id));
        setHiddenDeletedIds((current) => {
          const next = new Set(
            [...current].filter((id) => deletionIdentity(id) !== deletionIdentity(message.id)),
          );
          if (hidden) next.add(message.id);
          return next;
        });
      } catch (e) {
        console.error('[MainView] Failed to delete message:', e);
        pushToast({
          tone: 'error',
          title: '删除消息失败',
          detail: e instanceof Error ? e.message : String(e),
        });
        throw e;
      }
    },
    [
      convFetchKey,
      dismissFailedOutgoing,
      pushToast,
      messageScopeRef,
      messageBindingRef,
      selectionRef,
    ],
  );

  // 合并转发手动补全仅存放在 WeQ 独立补全层：移除时调用 forwardSupplement.remove 并刷新当前会话投影，零修改 QQ 原库。
  const handleRemoveForwardSupplement = useCallback(
    async (message: Message, conversation: Conversation) => {
      const params = forwardSupplementRemoveParams(message, conversation);
      if (!params) return;
      const scope = messageScopeRef.current;
      const binding = messageBindingRef.current;
      if (!scope || !binding) throw new Error('账号或数据源尚未就绪');
      const pushToast = sourceToastPush(messageNotificationSource(conversation, message));
      try {
        await client.forwardSupplement.remove.mutate({
          ...params,
          ...binding,
        });
        conversationWindows.markDirty(conversationWindowKey(scope, params.kind, params.convId));
        if (messageScopeRef.current === scope && selectionRef.current?.id === conversation.id) {
          setLoaded((current) =>
            current.filter((row) => row.forwardSupplement?.supplementKey !== params.supplementKey),
          );
        }
        void utils.forwardSupplement.list.invalidate();
        void utils.account.listLatest.invalidate();
        void utils.account.listFrom.invalidate();
        void utils.account.listBefore.invalidate();
        void utils.account.listAfter.invalidate();
        notifyForwardSupplementChanged({
          kind: params.kind,
          convId: params.convId,
          sourceForwardMsgId: message.forwardSupplement?.sourceForwardMsgId,
        });
        void refreshWindow();
      } catch (e) {
        console.error('[MainView] Failed to remove forward supplement:', e);
        pushToast({
          tone: 'error',
          title: '移除合并转发补全失败',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    },
    [
      conversationWindows,
      messageBindingRef,
      messageScopeRef,
      refreshWindow,
      selectionRef,
      setLoaded,
      sourceToastPush,
      utils,
    ],
  );

  useEffect(() => {
    const onSupplementChanged = (event: Event) => {
      const detail = (event as CustomEvent<ForwardSupplementChangedDetail | undefined>).detail;
      const scope = messageScopeRef.current;
      if (!scope) return;
      if (detail?.kind && detail?.convId) {
        conversationWindows.markDirty(conversationWindowKey(scope, detail.kind, detail.convId));
      } else {
        conversationWindows.markDirty();
      }
      const sel = selectionRef.current;
      if (
        sel &&
        (!detail?.convId ||
          (sel.id === detail.convId &&
            (!detail.kind || (sel.kind === 'group' ? 'group' : 'c2c') === detail.kind)))
      ) {
        void refreshWindow();
      }
    };
    window.addEventListener(FORWARD_SUPPLEMENT_CHANGED_EVENT, onSupplementChanged);
    return () => window.removeEventListener(FORWARD_SUPPLEMENT_CHANGED_EVENT, onSupplementChanged);
  }, [conversationWindows, messageScopeRef, refreshWindow, selectionRef]);

  const handleOpenGroupAlbums = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>) => {
      const group = {
        code: conversation.id,
        name: displayGroupName(conversation.group, conversation.id),
      };
      if (
        resolveWorkspaceFeature(
          { id: 'groups.albums', group },
          messageScope,
          messageScopeRef.current,
        ).status !== 'available'
      )
        return;
      setGroupSidebarPopover(null);
      openGroupResourceWindow({
        kind: 'albums',
        groupCode: group.code,
        groupName: group.name,
      });
    },
    [messageScope, messageScopeRef, openGroupResourceWindow],
  );

  const handleOpenGroupAnnouncements = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, anchor: HTMLElement) => {
      toggleGroupSidebarPopover('announcements', conversation, anchor);
    },
    [toggleGroupSidebarPopover],
  );
  const handleOpenGroupSign = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, anchor: HTMLElement) => {
      toggleGroupSidebarPopover('sign', conversation, anchor);
    },
    [toggleGroupSidebarPopover],
  );

  const handleOpenGroupEssence = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, anchor: HTMLElement) => {
      toggleGroupSidebarPopover('essence', conversation, anchor);
    },
    [toggleGroupSidebarPopover],
  );

  /** 群幸运字符和相册 / 文件一样开独立窗口；群名后的徽标会带上当前字符 id。 */
  const handleOpenGroupLuckyWord = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, initialWordId?: string) => {
      setGroupSidebarPopover(null);
      openGroupResourceWindow({
        kind: 'lucky-word',
        groupCode: conversation.id,
        groupName: displayGroupName(conversation.group, conversation.id),
        ...(initialWordId ? { initialWordId } : {}),
      });
    },
    [openGroupResourceWindow],
  );

  /** 私聊顶栏幸运字符徽标：仅在对方是有效 QQ 号时打开独立窗口。 */
  const handleOpenFriendLuckyWord = useCallback(
    (conversation: Extract<Conversation, { type: 'direct' }>) => {
      const peer = conversation.otherUser;
      if (!/^[1-9]\d{4,11}$/.test(peer.identityValue)) return;
      openGroupResourceWindow({
        kind: 'friend-lucky-word',
        groupCode: peer.identityValue,
        groupName: displayUserName(peer),
      });
    },
    [openGroupResourceWindow],
  );

  // 群管理「修改群昵称」：从聊天页的头像菜单上报过来，弹窗 + 发包都在本层。
  const handleRenameGroupMember = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, sender: User, targetUid: string) => {
      setGroupMemberDialog({
        kind: 'rename',
        groupId: conversation.group.id,
        targetUid,
        name: sender.displayName || sender.identityValue,
        initialCard: sender.displayName ?? '',
      });
    },
    [],
  );
  const handleChangeGroupMemberTitle = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, sender: User, targetUid: string) => {
      if (conversation.group.role !== 'owner') return;
      setGroupTitleDialog({
        groupCode: conversation.group.identityValue,
        uid: targetUid,
        name: sender.displayName || sender.identityValue,
      });
    },
    [],
  );

  // 群管理「踢出群聊」：先二次确认，确认后再发包。
  const handleKickGroupMember = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, sender: User, targetUid: string) => {
      setGroupMemberDialog({
        kind: 'kick',
        groupId: conversation.group.id,
        targetUid,
        name: sender.displayName || sender.identityValue,
      });
    },
    [],
  );

  function submitGroupMemberRename(card: string) {
    const target = groupMemberDialog;
    if (target?.kind !== 'rename') return;
    renameGroupMember.mutate(
      { groupId: target.groupId, targetUid: target.targetUid, card },
      {
        onSuccess: () => {
          pushToast({ tone: 'success', message: '群昵称已修改' });
          setGroupMemberDialog(null);
        },
        onError: (error) =>
          pushToast({
            tone: 'error',
            title: '修改群昵称失败',
            source: restoreNotificationSource(
              { ...target, initialCard: card },
              setGroupMemberDialog,
            ),
            detail: error instanceof Error ? error.message : String(error),
          }),
      },
    );
  }

  function submitGroupMemberKick() {
    const target = groupMemberDialog;
    if (target?.kind !== 'kick') return;
    kickGroupMember.mutate(
      { groupId: target.groupId, targetUid: target.targetUid },
      {
        onSuccess: () => {
          pushToast({ tone: 'success', message: '已将该成员移出群聊' });
          setGroupMemberDialog(null);
        },
        onError: (error) =>
          pushToast({
            tone: 'error',
            title: '踢出失败',
            source: restoreNotificationSource(target, setGroupMemberDialog),
            detail: error instanceof Error ? error.message : String(error),
          }),
      },
    );
  }

  const handleOpenConversationSettings = useCallback(
    (conversation: Extract<Conversation, { type: 'group' | 'direct' }>, anchor?: HTMLElement) => {
      const { kind, conv } = convFetchKey(conversation);
      const title =
        conversation.type === 'group'
          ? displayGroupName(conversation.group, conversation.id)
          : conversation.otherUser.displayName;
      // 数据线（我的手机/我的电脑）在消息库里是独立的 dataline_msg_table，触发器
      // 也要按 'dataline' 装，否则它和私聊会用错表。
      const dataline =
        conversation.type === 'direct' &&
        conversation.chatType !== undefined &&
        isDataline(conversation.chatType);
      setConvSettings({
        kind: kind === 'group' ? 'group' : dataline ? 'dataline' : 'c2c',
        conv,
        title,
        anchor,
        ownerKey: messageScope,
        ...(conversation.type === 'group' ? { groupConversation: conversation } : {}),
      });
    },
    [convFetchKey, messageScope],
  );

  const handleOpenGroupEvents = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>) => {
      setGroupEventsDialog({
        groupId: conversation.id,
        groupName: displayGroupName(conversation.group, conversation.id),
      });
    },
    [],
  );

  const handleOpenGroupLeftMembers = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>) => {
      setGroupLeftMembersDialog({
        groupCode: conversation.group.identityValue,
        groupName: displayGroupName(conversation.group, conversation.group.identityValue),
      });
    },
    [],
  );

  const handleOpenGroupBug = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>) => {
      setGroupBugDialog({
        groupCode: conversation.id,
        groupName: displayGroupName(conversation.group, conversation.id),
      });
    },
    [],
  );

  const handleAddMessage = useCallback((conversation: Conversation) => {
    setAddMessageConv(conversation);
  }, []);

  const handleViewDeleted = useCallback(
    (conversation: Conversation) => {
      recalls.close('conversation');
      void deletions.open(conversation);
    },
    [recalls.close, deletions.open],
  );

  const handleViewRecalled = useCallback(
    (conversation: Conversation) => {
      deletions.close();
      void recalls.open(conversation);
    },
    [deletions.close, recalls.open],
  );

  const handleOpenGapMessages = useCallback(
    async (
      gap: {
        conversation: Conversation;
        previousSeq: string;
        currentSeq: string;
        count: number;
      },
      automatic = false,
    ) => {
      const selection = selectionRef.current;
      const win = windowRef.current;
      const scope = messageScopeRef.current;
      const binding = messageBindingRef.current;
      const { kind, conv } = convFetchKey(gap.conversation);
      const key = [kind, conv, gap.previousSeq, gap.currentSeq].join(':');
      const first = Number(BigInt(gap.previousSeq) + 1n);
      const end = Number(BigInt(gap.currentSeq) - 1n);
      const previous = gapFetchQueue.current;
      let release!: () => void;
      gapFetchQueue.current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const current = () =>
        selectionRef.current === selection &&
        windowRef.current === win &&
        messageScopeRef.current === scope &&
        selection?.id === gap.conversation.id &&
        (!automatic ||
          (preferenceValue('autoFetchMissingMessages') &&
            messagesTabActiveRef.current &&
            document.visibilityState !== 'hidden'));
      const notify = (toast: Parameters<typeof pushToast>[0]) => {
        if (!automatic)
          pushToast({ ...toast, source: conversationNotificationSource(gap.conversation) });
      };
      await previous;
      try {
        if (!binding || !scope || !current()) return;
        let start = gapFetchCursors.current.get(key) ?? first;
        if (automatic) {
          if (automaticGapAttempts.current.has(key)) return;
          automaticGapAttempts.current.add(key);
          if (automaticGapAttempts.current.size > 500)
            automaticGapAttempts.current.delete(
              automaticGapAttempts.current.values().next().value!,
            );
        }
        // Bound each click to eight empty windows; unresolved gaps remain visible.
        for (let page = 0; page < 8; page += 1) {
          if (!current()) return;
          const requestId =
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `gap-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          activeGapRequest.current = { convId: gap.conversation.id, requestId };
          const result = await client.account.fetchGapMessages
            .query({
              ...binding,
              kind,
              conv,
              startSeq: start,
              endSeq: end,
              requestId,
            })
            .finally(() => {
              if (activeGapRequest.current?.requestId === requestId)
                activeGapRequest.current = null;
            });
          if (!current()) return;
          if (!result.ok) {
            if (result.reason !== 'cancelled') notify({ tone: 'warning', message: result.message });
            return;
          }
          if (result.nextStartSeq !== null) gapFetchCursors.current.set(key, result.nextStartSeq);
          else gapFetchCursors.current.delete(key);
          const rows = result.messages.filter(
            (row) =>
              (kind === 'group' || row.ntSeqVerified === true) &&
              BigInt(row.msgSeq) >= BigInt(first) &&
              BigInt(row.msgSeq) <= BigInt(end),
          );
          if (rows.length > 0) {
            const incoming = rows.map((row) => ({
              ...toMessageWire(row),
              source: 'roaming' as const,
            }));
            setLoaded((current) => mergeRoamingTimeline(kind, current, incoming));
            setBackfillRevision((count) => count + 1);
            const hasVisible =
              preferenceValue('showEmptyMessages') ||
              incoming.some((row) => isRenderableMessage(row));
            if (hasVisible) return;
            if (result.nextStartSeq === null) {
              setResolvedGaps((current) => {
                const next = new Set(current);
                next.add(`gap:${gap.previousSeq}:${gap.currentSeq}`);
                return next;
              });
              if (!automatic) {
                notify({
                  tone: 'info',
                  durationKind: 'success',
                  message:
                    '该缺口均为无正文或已删除记录，可在「外观 → 消息显示」开启「显示无正文消息」查看。',
                });
              }
              return;
            }
            start = result.nextStartSeq;
            continue;
          }
          if (result.messages.length > 0) {
            if (!automatic)
              setUnplacedRoaming({
                conversation: gap.conversation,
                messages: result.messages.map((row) => ({
                  ...toMessageWire(row),
                  source: 'roaming' as const,
                })),
              });
            notify({
              tone: 'warning',
              message: '这些私聊漫游记录缺少已确认的 NT 序号，暂不能安全混排。',
            });
            return;
          }
          if (result.nextStartSeq === null) {
            // 整段窗口都拉完了、没有报错，却一条可渲染的消息都没有 —— 服务端那段
            // seq 本来就没有消息（空槽位 / 已过期 / 未开漫游）。缺口条是按 seq 差
            // 算的，不记一笔就会一直挂着，所以本次把它收起来。
            setResolvedGaps((current) => {
              const next = new Set(current);
              next.add(`gap:${gap.previousSeq}:${gap.currentSeq}`);
              return next;
            });
            notify({
              tone: 'info',
              durationKind: 'success',
              message: '该缺口未拉取到可用记录，消息可能已过期或未开启漫游。',
            });
            return;
          }
          start = result.nextStartSeq;
        }
        notify({
          tone: 'info',
          durationKind: 'success',
          message: '已检查 240 个消息序号，暂未找到记录；可再次点击继续。',
        });
      } catch (error) {
        notify({
          tone: 'error',
          title: '拉取缺失消息失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      } finally {
        release();
        if (gapFetchCursors.current.size > 100)
          gapFetchCursors.current.delete(gapFetchCursors.current.keys().next().value!);
      }
    },
    [
      convFetchKey,
      pushToast,
      setLoaded,
      selectionRef,
      windowRef,
      messageScopeRef,
      messageBindingRef,
    ],
  );

  const handleRestoreMessage = useCallback(
    async (msgId: string, conversation?: Conversation | null): Promise<void> => {
      const scope = messageScopeRef.current;
      const binding = messageBindingRef.current;
      if (!scope || !binding) throw new Error('账号或数据源尚未就绪');
      deletionRevision.current += 1;
      const restored = await client.account.restoreMessage.mutate({
        msgId,
        ...binding,
        ...(msgId.startsWith('roaming:') && conversation ? convFetchKey(conversation) : {}),
      });
      if (!restored) throw new Error('未找到可恢复的消息记录');
      deletionRevision.current += 1;
      if (messageScopeRef.current !== scope) return;
      // Clear the in-place overlay for the restored message.
      if (!conversation || selectionRef.current?.id === conversation.id) {
        setDeletedIds((current) => {
          return new Set(
            [...current].filter((id) => deletionIdentity(id) !== deletionIdentity(msgId)),
          );
        });
        setHiddenDeletedIds((current) => {
          return new Set(
            [...current].filter((id) => deletionIdentity(id) !== deletionIdentity(msgId)),
          );
        });
      }
      const conversationId = conversation?.id ?? selectionRef.current?.id;
      if (conversationId) {
        const identity = deletionIdentity(msgId);
        deletions.removeRows(
          conversationId,
          (row) => deletionIdentity(timelineRowKey(row)) === identity,
        );
      }
      void refreshWindow();
    },
    [
      deletions.removeRows,
      refreshWindow,
      convFetchKey,
      messageScopeRef,
      messageBindingRef,
      selectionRef,
    ],
  );

  const handleOpenGroupMember = useCallback((member: User, anchor: { x: number; y: number }) => {
    setMemberCard({ member, anchor });
  }, []);

  // 聊天顶栏「搜索聊天记录」：把当前会话固化为搜索目标，打开单会话版聊天记录模态。
  const handleSearchChatRecords = useStableCallback(
    (conversation: Conversation, quote?: (message: Message) => void) => {
      const scope = messageScopeRef.current;
      if (!scope) return;
      let hit: ChatRecordSearchHit;
      if (conversation.type === 'group') {
        const code = conversation.group.id;
        hit = {
          category: 'chatRecord',
          source: 'group',
          partition: code,
          targetUid: code,
          targetUin: '0',
          name: conversation.group.name || code,
          count: 0,
        };
      } else if (conversation.type === 'direct') {
        const { otherUser } = conversation;
        const uin =
          [otherUser.identityValue, otherUser.username].find((id) => /^[1-9]\d*$/.test(id)) ?? '';
        hit = {
          category: 'chatRecord',
          source: 'buddy',
          partition: otherUser.id,
          targetUid: otherUser.id,
          targetUin: uin,
          name: otherUser.displayName || uin || otherUser.id,
          count: 0,
        };
      } else return;
      const key = conversationWindowKey(
        scope,
        hit.source === 'group' ? 'group' : 'c2c',
        hit.targetUid,
      );
      const recentRows =
        loadedWindow.key === key && anchoredToLatest ? loadedWindow.rows.slice(-30) : undefined;
      setChatRecordsTarget((previous) =>
        previous?.scope === scope &&
        previous.hit.source === hit.source &&
        previous.hit.targetUid === hit.targetUid
          ? { ...previous, conversation, quote, suspended: false }
          : { hit, scope, conversation, quote, recentRows, suspended: false },
      );
    },
  );

  const handleAnalyzeConversation = useCallback((conversation: Conversation) => {
    const target = conversationAnalysisTarget(conversation);
    if (target)
      setAnalysisRequest((previous) => ({ target, revision: (previous?.revision ?? 0) + 1 }));
  }, []);
  const handleRoamingTargets = useCallback((targets: RoamingTarget[]) => {
    if (targets.length)
      setRoamingRequest((previous) => ({
        targets: targets.map((target) => ({ ...target })),
        revision: (previous?.revision ?? 0) + 1,
      }));
  }, []);

  const { statuses: onlineStatusByUid } = useContactOnlineStatuses(
    effectiveBuddies.buddies,
    contactsPageOpen,
  );
  const unreadUpdateGuardRef = useRef(createUnreadUpdateGuard());
  const unreadRefreshStateRef = useRef(createUnreadRefreshState());
  const deferredLiveRowsRef = useRef(
    new Map<string, { row?: UnreadRows[number]; opaque: boolean }>(),
  );
  const manualReadPendingRef = useRef(new Set<string>());
  const [readStateBusy, setReadStateBusy] = useState(false);
  const readStateBusyRef = useRef(false);
  const [readUndo, setReadUndo] = useState<{
    accountUin: string;
    token: string;
    ids: string[];
    action: 'mark-read' | 'mark-unread';
  } | null>(null);
  const readUndoRef = useRef(readUndo);
  readUndoRef.current = readUndo;
  const [highlightsByConv, setHighlightsByConv] = useState<Record<string, ConversationHighlight[]>>(
    {},
  );
  // 分页更新时为历史发言人保留名片快照，不将已退群成员重新加入当前名单。
  const [senderMemberPages, setSenderMemberPages] = useState<
    ReadonlyMap<string, readonly GroupMemberWire[]>
  >(() => new Map());
  const [groupInfoRevisions, setGroupInfoRevisions] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [groupFileRevision, setGroupFileRevision] = useState(0);
  const [groupPreviewRevision, setGroupPreviewRevision] = useState(0);
  // Off-page message senders resolved on demand (groupCode → uid → member),
  // batched + deduped by useGroupMemberResolver. Kept separate from the global
  // profile cache because a group card is a (group × uid) thing, not a profile.
  const groupMemberLookup = useMemo(() => {
    const binding = messageScope ? messageBindingRef.current : null;
    return createGroupMemberLookup<GroupMemberWire>(
      (input) =>
        client.account.getGroupMembersByUids.query({ ...binding, ...input, historyFallback: true }),
      (input) =>
        client.account.getGroupMembersByUins.query({ ...binding, ...input, historyFallback: true }),
    );
  }, [messageScope, messageBindingRef]);
  const groupMemberResults = useMemo(
    () => createGroupMemberResults<GroupMemberWire>(),
    [messageScope],
  );
  const {
    missingMembers,
    resolveMembers,
    updateMembers: updateCachedMembers,
    invalidate: invalidateCachedMembers,
  } = useGroupMemberResolver<GroupMemberWire>(0, groupMemberLookup.load, groupMemberResults);
  const {
    resolveMembers: resolvePreviewMembers,
    updateMembers: updatePreviewMembers,
    invalidate: invalidatePreviewMembers,
  } = useGroupMemberResolver<GroupMemberWire>(
    GROUP_MEMBER_PREVIEW_REFRESH_MS,
    groupMemberLookup.load,
    groupMemberResults,
  );
  const [archiveExportRequest, setArchiveExportRequest] = useState<ArchiveExportPageRequest | null>(
    null,
  );
  const [analysisPageState, setAnalysisPageState] = useState<{
    section: AnalysisWorkspaceSection;
    tab: AnalysisWorkspaceTab;
    report: AnalysisReportRequest | null;
    returnView: TemplateMainView | null;
    returnLabel?: string;
    revision: number;
  }>({ section: 'hub', tab: 'create', report: null, returnView: null, revision: 0 });
  const [analysisRequest, setAnalysisRequest] = useState<AnalysisToolRequest | null>(null);
  const [roamingRequest, setRoamingRequest] = useState<{
    targets: RoamingTarget[];
    revision: number;
  } | null>(null);
  const [cloneSearchTarget, setCloneSearchTarget] = useState<GeneratedSearchHit | null>(null);
  const [collectionSearchTarget, setCollectionSearchTarget] = useState<{
    cid: string;
    revision: number;
  } | null>(null);
  const [assistantSearchTarget, setAssistantSearchTarget] = useState<GeneratedSearchHit | null>(
    null,
  );
  // Temporary dismiss of the search dropdown — clicking outside it hides it
  // so the user can reach contact/group results underneath. Clicking the
  // search box or typing a new query restores the dropdown.
  const [searchDismissed, setSearchDismissed] = useState(false);
  // 搜索框点开但尚未输入时，仅显示范围选择。
  const [searchFocused, setSearchFocused] = useState(false);
  const dismissGlobalSearch = useCallback(() => {
    setSearchDismissed(true);
    setSearchFocused(false);
  }, []);
  // Set when a search hit was clicked: the listLatest effect, after the target
  // conversation's newest page lands, rebuilds the window centred on this seq
  // instead of leaving the view pinned to the latest.
  const [chatRecordsTarget, setChatRecordsTarget] = useState<{
    hit: ChatRecordSearchHit;
    scope: string;
    conversation: Conversation;
    quote?: (message: Message) => void;
    recentRows?: MessageWire[];
    suspended: boolean;
  } | null>(null);
  const [searchQuote, setSearchQuote] = useState<{ scope: string; message: Message } | null>(null);
  const clearSearchQuote = useCallback((message: Message) => {
    setSearchQuote((previous) => (previous?.message === message ? null : previous));
  }, []);
  useEffect(() => {
    setChatRecordsTarget((previous) => (previous?.scope === messageScope ? previous : null));
    setSearchQuote((previous) => (previous?.scope === messageScope ? previous : null));
  }, [messageScope]);

  // 统一的 profile 内存缓存：listProfiles 预热 + 缺失项按需批量补全，所有消费方
  // （好友列表 / 通知 / 搜索）共用这一个 Map。补全在下方的解析 effect 触发。
  const [restoredProfiles] = useState(() =>
    IS_WEB ? (queryClient.getQueryData<UserProfileWire[]>(resolvedProfilesKey) ?? []) : [],
  );
  const {
    profileByUid,
    resolveProfiles,
    refreshProfiles: refreshProfileCache,
  } = useProfileResolver<UserProfileWire>(profiles.data, restoredProfiles);
  refreshProfileCacheRef.current = (uids) => refreshProfileCache(uids);
  useEffect(() => {
    if (IS_WEB && profileByUid.size)
      queryClient.setQueryData(resolvedProfilesKey, [...profileByUid.values()]);
  }, [queryClient, profileByUid]);
  const previewDisplayNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const profile of profileByUid.values()) {
      const name = profile.remark || profile.nick;
      if (!name) continue;
      names.set(profile.uid, name);
      if (profile.uin && profile.uin !== '0') names.set(profile.uin, name);
    }
    return names;
  }, [profileByUid]);
  const previewGroupNames = useMemo(
    () => groupPreviewNameIndex(missingMembers, profileByUid),
    [missingMembers, profileByUid],
  );
  const {
    categoryById,
    botUids,
    buddyContacts,
    relationshipDirectory,
    setVisibleGroupNames,
    attemptedGroupNames,
    groupNameByCode,
    hiddenUidSet,
    deletedUidSet,
    hiddenConversationsById,
    deletedConversationsById,
    conversations,
    sidebarConversations,
    specialContactSections,
    historicalContactSections,
    contactDirectoryConversations,
    profileContacts,
    contactRequests,
    groupRequests,
  } = useWorkspaceDirectory({
    user,
    profileByUid,
    previewDisplayNames,
    previewGroupNames,
    recentContactsData,
    categories,
    botUidList,
    buddies: effectiveBuddiesQuery,
    allGroups,
    topContacts,
    hiddenSessions,
    deletedSessions,
    officialAccounts,
    serviceAccounts,
    guildDirectSessions,
    buddyRequests,
    groupNotifies,
    onlineStatusByUid,
    specialCare,
    specialCareUnavailable,
    groupAssistantEntry,
    groupAssistantIds,
    groupNotifyLevels,
    temporaryConversations,
    outgoingConversationPreviews,
    unreadByConv,
    highlightsByConv,
    draftTimesByConv,
    showDeletedInRegularView,
  });
  /**
   * 关系图谱（群友圈子 / 重合图 / 排行榜）里点某个人：复用聊天里的资料卡。
   * 能在好友列表里对上号就带上联系人对象（有备注 / 分组 / 亲密关系），否则用
   * uid + uin 拼一个最小 User —— 卡片自己会去 profile_info_v6 补全其余字段。
   */
  const handleOpenGraphMember = useCallback(
    (
      node: { uid: string; uin: string; nick?: string; card?: string },
      anchor: { x: number; y: number },
      group?: { code: string; name: string },
    ) => {
      if (!node?.uid) return;
      const contact = buddyContacts.find(
        (person) => person.id === node.uid || (!!node.uin && person.identityValue === node.uin),
      );
      const profile = profileByUid.get(node.uid);
      setMemberCard({
        member: contact ?? {
          id: node.uid,
          identityLabel: 'QQ',
          identityValue: node.uin || profile?.uin || '',
          username: node.uid,
          displayName: node.card || node.nick || profile?.nick || node.uin || node.uid,
          avatarUrl: node.uin ? senderAvatarSrc(node.uin) : null,
        },
        anchor,
        fromSpace: true,
        groupCode: group?.code,
        groupName: group?.name,
      });
    },
    [buddyContacts, profileByUid],
  );
  const noticeConfig = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled: Boolean(openedUin),
    refetchOnMount: false,
  });
  const privateMode = usePrivacyStore((state) => state.effective);
  useEffect(() => {
    if (
      IS_WEB &&
      !remoteWorkspaceCheckPending() &&
      displaySettings.data &&
      noticeConfig.data?.uin === openedUin
    )
      saveRemoteWorkspace(noticeConfig.data, displaySettings.data, privateMode);
  }, [noticeConfig.data, openedUin, displaySettings.data, privateMode]);
  const noticeAccountKey =
    noticeConfig.data?.uin === openedUin ? `${openedUin}:${noticeConfig.data.configId}` : '';
  const essenceReceipts = useQQEssence((state) => state.receipts);
  const essenceSourceKey = essenceSource(
    noticeConfig.data?.uin === openedUin
      ? {
          expectedAccountUin: openedUin,
          expectedAccountConfigId: noticeConfig.data.configId,
        }
      : null,
  );
  const shellHistory = useMemo(
    () => ({
      isMobileShell,
      // 首次进入消息页不自动选中会话；后续切回保留用户已经选中的会话。
      shouldAutoSelectConversation: () => false,
      replaceShell: () => undefined,
      pushShellDetail: () => undefined,
      pushConversationDetail: () => undefined,
    }),
    [],
  );
  const reopenSearchResult = useStableCallback(() => {
    if (searchReturn.target) restoreGlobalSearch();
  });
  const captureMobileReturn = useStableCallback(() => {
    const restoreList = captureConversationListPosition.current?.();
    const fromSearch = returnFromSearchTarget.current;
    return () => {
      setMobileConversationList(mobileConversationList);
      setConversationView(conversationView);
      setRegularReturnScope(regularReturnScope);
      setSearchViewOrigin(searchViewOrigin);
      setSpecialChat(specialChat);
      setArkFeedState(arkFeedState);
      setAssistantSessionId(assistantSessionId);
      setAssistantSearchTarget(assistantSearchTarget);
      setGuildSearchTarget(guildSearchTarget);
      setVirtualOpen(virtualOpen);
      setCloneSearchTarget(cloneSearchTarget);
      setGroupWorkspaceLocation(groupWorkspaceLocation);
      setConversationLocate(null);
      restoreList?.();
      if (fromSearch) {
        returnFromSearchTarget.current = false;
        // 等来源页重新显示，搜索入口才能恢复结果和焦点。
        requestAnimationFrame(() => {
          if (messageScope === messageScopeRef.current) reopenSearchResult();
        });
      }
    };
  });
  const rawMainNavigationLayout = usePreferenceValue('mainNavigationLayout');
  const mainNavigationLayout = useMemo(
    () =>
      resolveMainNavigationLayout(rawMainNavigationLayout, displaySettings.data?.home?.showHome),
    [rawMainNavigationLayout, displaySettings.data?.home?.showHome],
  );
  const showHome = isMainNavigationVisible(mainNavigationLayout, 'home');
  const fallbackVisibleView = firstVisiblePageView(mainNavigationLayout);
  const defaultMainView: TemplateMainView =
    IS_WEB && isMobileShell()
      ? isMainNavigationVisible(mainNavigationLayout, 'messages')
        ? 'messages'
        : fallbackVisibleView
      : showHome
        ? 'home'
        : fallbackVisibleView;
  const effectiveStartupView =
    startupView === 'home' && !showHome
      ? isMainNavigationVisible(mainNavigationLayout, 'messages')
        ? 'messages'
        : undefined
      : startupView === 'messages' && !isMainNavigationVisible(mainNavigationLayout, 'messages')
        ? showHome
          ? 'home'
          : undefined
        : startupView;
  const shell = useChatShellController({
    conversations: contactDirectoryConversations,
    contacts: profileContacts,
    initialActiveConversationId: null,
    // 手机或隐藏主页时落在首个可见页面；桌面保留主页，会话均由用户显式点选。
    initialView: defaultMainView,
    startupView: effectiveStartupView,
    sidebarWidthStorageKey: 'weq.desktop.sidebarWidth.v2',
    history: shellHistory,
    captureMobileReturn,
  });
  const settingsOpen = shell.view === 'settings';
  const dressUpOpen = shell.view === 'dressup';
  const openShellPage = useStableCallback((page: 'settings' | 'dressup') => shell.openPage(page));
  const backShellPage = useStableCallback(() => shell.backPage(defaultMainView));
  useEffect(() => {
    if (
      isPageNavigationId(shell.view) &&
      !isMainNavigationVisible(mainNavigationLayout, shell.view)
    ) {
      shell.switchView(fallbackVisibleView);
    }
  }, [mainNavigationLayout, fallbackVisibleView, shell]);
  useEffect(() => {
    if (!settingsOpen) setSettingsSearchTarget(null);
  }, [settingsOpen]);
  useEffect(() => {
    if (!settingsOpen) closeSettingsRecalls();
  }, [settingsOpen, closeSettingsRecalls]);
  /** 任务、更新提醒与独立窗口共用设置跳转入口。 */
  useEffect(
    () =>
      onOpenSettingsRequest((section) => {
        if (
          section === 'qqOnlineCapability' ||
          section === 'qqProxyConnection' ||
          section === 'longTermAuthorization' ||
          section === 'enhancementText' ||
          section === 'enhancementVoice'
        ) {
          const target = {
            enhancementText: { section: 'enhancement-packs', settingId: 'enhancement-text' },
            enhancementVoice: { section: 'enhancement-packs', settingId: 'enhancement-voice' },
            qqOnlineCapability: { section: 'account', settingId: 'auto-full-mode' },
            qqProxyConnection: { section: 'account', settingId: 'qq-proxy-connection' },
            longTermAuthorization: {
              section: 'long-term-authorization',
              settingId: 'long-term-authorization',
            },
          } as const;
          const destination = target[section];
          settingsNavigation.navigate(() => {
            setSettingsSection(destination.section);
            setSettingsSearchTarget({ ...destination, revision: Date.now() });
            openShellPage('settings');
          });
          return;
        }
        if (section === 'weqAssistant') {
          setSettingsSearchTarget(null);
          setSettingsSection('weq-assistant');
          openShellPage('settings');
          return;
        }
        if (section === 'dataSaver') {
          setSettingsSearchTarget(null);
          setSettingsSection('data-saver');
          openShellPage('settings');
          return;
        }
        if (section === 'enhancementPacks' || section === 'recognition') {
          setSettingsSearchTarget(null);
          setSettingsSection(section === 'recognition' ? 'recognition' : 'enhancement-packs');
          openShellPage('settings');
          return;
        }
        if (section === 'groupEvents' || section === 'apiProviders') {
          settingsNavigation.navigate(() => {
            setSettingsSearchTarget(null);
            setSettingsSection(section === 'groupEvents' ? 'group-events' : 'api-services');
            openShellPage('settings');
          });
          return;
        }
        if (section !== 'callRecording') return;
        setSettingsSection('call-recording');
        openShellPage('settings');
      }),
    [openShellPage, settingsNavigation],
  );
  useEffect(() => {
    const open = (event: Event) => {
      const request = (event as CustomEvent<NotificationSettingsRequest>).detail;
      settingsNavigation.navigate(() => {
        if (request.conversation && request.source !== JSON.stringify(sharedAccountBinding()))
          return;
        setSettingsSection('global');
        setSettingsSearchTarget({ section: 'global', ...request, revision: Date.now() });
        openShellPage('settings');
      });
    };
    window.addEventListener(OPEN_NOTIFICATION_SETTINGS, open);
    return () => window.removeEventListener(OPEN_NOTIFICATION_SETTINGS, open);
  }, [settingsNavigation, openShellPage]);

  const channelActive = shell.view === 'channel' || shell.view === 'guild-direct';
  const [channelVisited, setChannelVisited] = useState(channelActive);
  useEffect(() => {
    if (channelActive) setChannelVisited(true);
  }, [channelActive]);

  const { drafts, updateDraft, clearSentSpeechDraft, syncDraftsFromPending, flushAllDirtyDrafts } =
    useWorkspaceDrafts({
      binding: pinSession.binding,
      messageScope,
      openedUin,
      activeConversationId: shell.activeConversationId,
      resolveConversation: (id) =>
        conversations.find((row) => row.id === id) ??
        hiddenConversationsById.get(id) ??
        deletedConversationsById.get(id),
    });
  useEffect(() => {
    setContactsPageOpen(shell.view === 'contacts');
    if (shell.view === 'messages') syncDraftsFromPending();
  }, [shell.view, syncDraftsFromPending]);
  const detailContact = shell.view === 'contacts' ? shell.selectedContact : undefined;
  const { uid: detailContactUid, uin: detailContactUin } = contactProfileIdentity(detailContact);
  const cachedContactProfile =
    profileByUid.get(detailContactUid) ??
    (detailContactUin
      ? [...profileByUid.values()].find((profile) => profile.uin === detailContactUin)
      : undefined);
  const detailContactProfile = trpc.account.getProfile.useQuery(
    { uid: detailContactUid },
    {
      enabled: Boolean(detailContactUid) && !cachedContactProfile,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
  const detailContactProfileByUin = trpc.account.getProfileByUin.useQuery(
    { uin: detailContactUin },
    {
      enabled:
        !detailContactUid && /^[1-9]\d{4,19}$/.test(detailContactUin) && !cachedContactProfile,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
  const selectedContactForDetail = useMemo(() => {
    if (!detailContact) return undefined;
    if (!detailContactUid && !detailContactUin) return detailContact;
    const profile =
      cachedContactProfile ?? detailContactProfile.data ?? detailContactProfileByUin.data;
    if (!profile) return detailContact;
    const resolved = buddyToContact(
      {
        uid: profile.uid,
        uin: profile.uin || detailContactUin,
        qid: profile.qid,
        categoryId: detailContact.categoryId ?? -1,
      },
      new Map([[profile.uid, profile]]),
      categoryById,
      botUids,
    );
    return {
      ...detailContact,
      ...resolved,
      createdAt: detailContact.createdAt,
      categoryId: detailContact.categoryId,
      categoryName: detailContact.categoryName,
      avatarUrl: resolved.avatarUrl || detailContact.avatarUrl,
      onlineStatus: detailContact.onlineStatus || resolved.onlineStatus,
      kind: detailContact.kind || resolved.kind,
    };
  }, [
    detailContact,
    detailContactUid,
    cachedContactProfile,
    detailContactProfile.data,
    detailContactProfileByUin.data,
    detailContactUin,
    categoryById,
    botUids,
  ]);
  const viewingFriendNotices =
    shell.view === 'contacts' &&
    (shell.contactNotice === 'all' || shell.contactNotice === 'friend');
  const viewingGroupNotices =
    shell.view === 'contacts' && (shell.contactNotice === 'all' || shell.contactNotice === 'group');
  const friendNoticeInbox = useOnlineNoticeInbox(
    pinSession.available && (onlineReady || viewingFriendNotices),
    pinSession.binding,
    viewingFriendNotices,
  );
  const mergedBuddyRequests = useMemo(
    () =>
      mergeBuddyRequestWires(
        (buddyRequests.data ?? []) as BuddyRequestWire[],
        friendNoticeInbox.buddyRequests,
      ),
    [buddyRequests.data, friendNoticeInbox.buddyRequests],
  );
  const effectiveContactRequests = useMemo(
    () =>
      friendNoticeInbox.buddyRequests?.length
        ? mergedBuddyRequests.map((request) =>
            buddyRequestToContactRequest(request, profileByUid, groupNameByCode),
          )
        : contactRequests,
    [
      friendNoticeInbox.buddyRequests?.length,
      mergedBuddyRequests,
      profileByUid,
      groupNameByCode,
      contactRequests,
    ],
  );
  const groupNoticeInbox = useGroupNoticeInbox(
    pinSession.available && viewingGroupNotices,
    pinSession.binding,
    groupNotifies.data ? groupRequests : undefined,
    user?.uid,
  );
  const { ids: friendNoticeIds } = useMemo(
    () => noticeBadgeList(effectiveContactRequests, friendNoticeInbox.operations),
    [effectiveContactRequests, friendNoticeInbox.operations],
  );
  const { ids: groupNoticeIds, legacyIds: legacyGroupNoticeIds } = useMemo(
    () => noticeBadgeList(groupRequests, groupNoticeInbox.operations, user),
    [groupRequests, groupNoticeInbox.operations, user],
  );
  const { readSequence, canReportRead } = groupNoticeInbox;
  const viewingContactNotices = !qqReadOnly && messageActivity.enabled && shell.view === 'contacts';
  const reportViewedGroupNotices = useStableCallback((sequence: string) => {
    const binding = pinSession.binding;
    if (
      !binding ||
      qqReadOnly ||
      !canReportRead ||
      readSequence == null ||
      BigInt(sequence) <= BigInt(readSequence)
    )
      return;
    void client.account.qqActions.reportGroupNoticeRead
      .mutate({ ...binding, sequence })
      .then((confirmed) => {
        if (confirmed === null) return;
        utils.account.qqActions.requestInbox.setData({ ...binding, kind: 'group' }, (previous) => {
          if (
            !previous ||
            (previous.readSequence !== null && BigInt(previous.readSequence) >= BigInt(confirmed))
          )
            return previous;
          return { ...previous, readSequence: confirmed };
        });
      })
      .catch((error) => console.error('[contact-notice] 群通知已读同步失败', error));
  });
  const handledFriendNotices = useMemo(
    () =>
      new Set(
        effectiveContactRequests.flatMap(({ id, direction, status }) =>
          direction === 'incoming' && ['accepted', 'rejected', 'cancelled'].includes(status)
            ? [id]
            : [],
        ),
      ),
    [effectiveContactRequests],
  );
  const handledGroupNotices = useMemo(
    () =>
      new Set(
        groupRequests.flatMap((notice) =>
          notice.handleState === 'agreed' || notice.handleState === 'refused'
            ? [groupNoticeReadId(notice)]
            : [],
        ),
      ),
    [groupRequests],
  );
  const openFriendNotice = useStableCallback(() => shell.openContactNotice('friend'));
  const openGroupNotice = useStableCallback(() => shell.openContactNotice('group'));
  const describeFriendNotice = useStableCallback((id: string) => {
    const notice = effectiveContactRequests.find((item) => item.id === id);
    return notice && friendNoticeCopy(notice);
  });
  const describeGroupNotice = useStableCallback((id: string) => {
    const notice = groupRequests.find((item) => groupNoticeReadId(item) === id);
    return notice && groupNoticeCopy(notice);
  });
  const openNoticeGroupProfile = useStableCallback(
    (group: { code: string; name: string }, anchor: HTMLButtonElement) => {
      const known = contactDirectoryConversations.find(
        (item) => item.type === 'group' && item.id === group.code,
      );
      setMemberCard(null);
      setNumberGroupCard({
        accountUin: openedUin,
        conversation:
          known?.type === 'group'
            ? known
            : sharedGroupConversation({
                code: group.code,
                name: group.name || group.code,
                avatar: avatarFromGroupCode(group.code) ?? '',
              }),
        detailsKnown: known?.type === 'group',
        anchor,
      });
    },
  );
  const friendNoticeReady = pinSession.available
    ? (buddyRequests.isFetched && friendNoticeInbox.settled) ||
      (!buddyRequests.isSuccess && friendNoticeInbox.ready)
    : buddyRequests.isSuccess;
  const friendNoticeCount = useAccountNoticeUnread(
    noticeAccountKey,
    'friend',
    friendNoticeIds,
    viewingContactNotices && (shell.contactNotice === 'all' || shell.contactNotice === 'friend'),
    friendNoticeReady,
    {
      title: '好友通知',
      onOpen: openFriendNotice,
      handledIds: handledFriendNotices,
      describe: describeFriendNotice,
    },
  );
  const groupNoticeCount = useAccountNoticeUnread(
    noticeAccountKey,
    'group',
    groupNoticeIds,
    viewingContactNotices && (shell.contactNotice === 'all' || shell.contactNotice === 'group'),
    groupNotifies.isSuccess || groupNoticeInbox.ready,
    {
      title: '群通知',
      onOpen: openGroupNotice,
      handledIds: handledGroupNotices,
      legacyIds: legacyGroupNoticeIds,
      describe: describeGroupNotice,
    },
  );
  const mailOpenRef = useRef(shell.switchView);
  mailOpenRef.current = shell.switchView;
  const openMailView = useCallback(() => mailOpenRef.current('mail', 'open'), []);

  // shell.activeConversation 只在主 conversations 列表里查找；隐藏会话和删除会话
  // 故意不进那份列表（见上方 conversations useMemo），所以查不到时兜底查
  // hiddenConversationsById 和 deletedConversationsById —— 否则从选择器点进去，消息页面直接打不开。
  const handleOpenGroupInfoDetail = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>, detail: GroupInfoDetail) => {
      setGroupWorkspaceLocation({
        code: conversation.id,
        section: detail === 'albums' ? 'albums' : 'details',
      });
      shell.openGroupDetails(conversation);
    },
    [shell.openGroupDetails],
  );
  const selectedConversation =
    shell.activeConversation ??
    (shell.activeConversationId
      ? hiddenConversationsById.get(shell.activeConversationId)
      : undefined) ??
    (shell.activeConversationId
      ? deletedConversationsById.get(shell.activeConversationId)
      : undefined);
  const selectedUid = selectedConversation?.id ?? '';
  useEffect(() => {
    const active = activeGapRequest.current;
    if (!active || active.convId === selectedUid) return;
    activeGapRequest.current = null;
    void client.account.cancelGapFetch
      .mutate({ requestId: active.requestId })
      .catch(() => undefined);
  }, [selectedUid]);
  useEffect(() => {
    return () => {
      const active = activeGapRequest.current;
      if (!active) return;
      activeGapRequest.current = null;
      void client.account.cancelGapFetch
        .mutate({ requestId: active.requestId })
        .catch(() => undefined);
    };
  }, []);

  // 进入已启用群时检查是否到期；服务端自行判断开关与 24 小时间隔。
  useEffect(() => {
    if (selectedConversation?.type !== 'group') return;
    const groupId = selectedConversation.id;
    void client.account.groupEvents.onEnterGroup.mutate({ groupId }).catch(() => undefined);
  }, [selectedConversation?.id, selectedConversation?.type]);

  const selectedUidRef = useRef(selectedUid);
  selectedUidRef.current = selectedUid;
  const messagesTabActive = shell.view === 'messages' && !arkFeedState && !specialChat;
  const openGroupNoticeCard = useStableCallback(
    ({ groupCode, noticeId }: GroupNoticeCardTarget, anchor: HTMLElement) => {
      if (!messagesTabActive || !selectedUid || !messageScope) return;
      const groupName =
        selectedConversation?.type === 'group' && selectedConversation.id === groupCode
          ? displayGroupName(selectedConversation.group, groupCode)
          : groupNameByCode.get(groupCode) || groupCode;
      setGroupSidebarPopover({
        kind: 'announcements',
        groupCode,
        groupName,
        conversationId: selectedUid,
        anchor,
        ownerKey: messageScope,
        noticeId,
      });
    },
  );
  const openGrayTipEssence = useStableCallback(
    ({ groupCode, seq }: GroupEssenceTarget, anchor: HTMLElement) => {
      if (!messagesTabActive || !messageScope || selectedUid !== groupCode) return false;
      const groupName =
        selectedConversation?.type === 'group' && selectedConversation.id === groupCode
          ? displayGroupName(selectedConversation.group, groupCode)
          : groupNameByCode.get(groupCode) || groupCode;
      const parsedSeq = seq ? Number(seq) : undefined;
      const initialMsgSeq =
        parsedSeq !== undefined && Number.isSafeInteger(parsedSeq) && parsedSeq > 0
          ? parsedSeq
          : undefined;
      setGroupSidebarPopover({
        kind: 'essence',
        groupCode,
        groupName,
        conversationId: selectedUid,
        anchor,
        ownerKey: messageScope,
        initialMsgSeq,
      });
      return true;
    },
  );
  const openGrayTipGroupSign = useStableCallback((groupCode: string, anchor: HTMLElement) => {
    if (
      !messagesTabActive ||
      !messageScope ||
      selectedUid !== groupCode ||
      selectedConversation?.type !== 'group' ||
      selectedConversation.id !== groupCode
    )
      return false;
    setGroupSidebarPopover({
      kind: 'sign',
      groupCode,
      groupName: displayGroupName(selectedConversation.group, groupCode),
      conversationId: selectedUid,
      anchor,
      ownerKey: messageScope,
    });
    return true;
  });
  const openGrayTipGroupNotifications = useStableCallback(() => {
    if (!messageScope) return false;
    if (shell.view === 'messages') flushAllDirtyDrafts();
    settingsNavigation.navigate(() => shell.openContactNotice('group'));
    return true;
  });
  const openGrayTipMutualMark = useStableCallback(({ uin, name, markId }: MutualMarkTarget) => {
    if (!messageScope || !openedUin) return false;
    const resolvedName =
      name?.trim() ||
      previewDisplayNames.get(uin) ||
      profileContacts.find(
        (person) => person.identityLabel === 'QQ' && person.identityValue === uin,
      )?.displayName ||
      uin;
    setMutualMarkDialog({
      uin,
      name: resolvedName,
      markId,
      ownerKey: messageScope,
    });
    return true;
  });
  const groupFeatureNavigation = useMemo(
    () => ({
      openResource: openGroupResourceWindow,
      ...(messageScope
        ? {
            openEssence: messagesTabActive ? openGrayTipEssence : undefined,
            openSign: messagesTabActive ? openGrayTipGroupSign : undefined,
            openNotice: messagesTabActive && selectedUid ? openGroupNoticeCard : undefined,
            openNotifications: openGrayTipGroupNotifications,
          }
        : {}),
    }),
    [
      openGroupResourceWindow,
      messageScope,
      messagesTabActive,
      selectedUid,
      openGrayTipEssence,
      openGrayTipGroupSign,
      openGroupNoticeCard,
      openGrayTipGroupNotifications,
    ],
  );
  const mutualMarkNavigation = messageScope && openedUin ? openGrayTipMutualMark : null;
  useEffect(() => {
    if (!messagesTabActive || (deletedConv && deletedConv.id !== selectedUid)) deletions.close();
    if (!messagesTabActive || (recalledConv && recalledConv.id !== selectedUid))
      recalls.close('conversation');
  }, [messagesTabActive, selectedUid, deletedConv, recalledConv, deletions.close, recalls.close]);
  useEffect(() => {
    setMutualMarkDialog((current) =>
      current && current.ownerKey !== messageScope ? null : current,
    );
  }, [messageScope]);
  useEffect(() => {
    setGroupSidebarPopover((current) =>
      current &&
      (current.conversationId !== selectedUid ||
        current.ownerKey !== messageScope ||
        !messagesTabActive)
        ? null
        : current,
    );
  }, [selectedUid, messageScope, messagesTabActive]);
  const activeGroupSidebarPopover =
    groupSidebarPopover?.conversationId === selectedUid &&
    groupSidebarPopover.ownerKey === messageScope &&
    messagesTabActive
      ? groupSidebarPopover
      : null;
  const announcementsDialog =
    activeGroupSidebarPopover?.kind === 'announcements' ? activeGroupSidebarPopover : null;
  const announcementsInCurrentGroup = announcementsDialog?.groupCode === selectedUid;
  const groupSignDialog =
    activeGroupSidebarPopover?.kind === 'sign' ? activeGroupSidebarPopover : null;
  const essenceDialog =
    activeGroupSidebarPopover?.kind === 'essence' ? activeGroupSidebarPopover : null;
  const resolveNoticeGroupSenderName = useCallback(
    async (message: IncomingMessageWire) => {
      const names = previewGroupNames.get(message.conv);
      const cached = names?.get(message.senderUid) || names?.get(message.senderUin);
      if (cached) return cached;
      const binding = messageBindingRef.current;
      const profile = profileByUid.get(message.senderUid);
      const profileName =
        previewDisplayNames.get(message.senderUid) || previewDisplayNames.get(message.senderUin);
      if (!binding || (!message.senderUid && !/^[1-9]\d*$/.test(message.senderUin)))
        return profileName || '';
      const members = await groupMemberLookup
        .load({ groupCode: message.conv, identities: [message.senderUid || message.senderUin] })
        .catch(() => []);
      const member = members[0];
      return displayGroupMemberName(
        member?.card,
        profile?.remark,
        member?.nick || profile?.nick,
        profileName || '',
      );
    },
    [previewGroupNames, previewDisplayNames, profileByUid, messageBindingRef, groupMemberLookup],
  );
  const messagesTabActiveRef = useRef(messagesTabActive);
  messagesTabActiveRef.current = messagesTabActive;
  const isGroup = selectedConversation?.type === 'group';
  const isDirect = selectedConversation?.type === 'direct';
  useEffect(() => {
    const binding = messageBindingRef.current;
    if (!isGroup || !selectedUid || !messageScope || !binding || !messagesTabActive) return;
    const sub = client.account.onProxyGroupReactions.subscribe(
      { ...binding, group: selectedUid },
      {
        onData(rows) {
          const selected = selectionRef.current;
          if (
            messageScopeRef.current !== messageScope ||
            selected?.kind !== 'group' ||
            selected.id !== selectedUid
          )
            return;
          const byId = new Map(rows.map((row) => [row.msgId, row]));
          setLoaded((current) => {
            if (messageScopeRef.current !== messageScope || selectionRef.current !== selected)
              return current;
            let changed = false;
            const next = current.map((message) => {
              const row = byId.get(message.msgId);
              if (!row || row.msgSeq !== message.msgSeq || message.source === 'roaming')
                return message;
              const reactions = replaceEqualDeep(message.setEmojiList, row.setEmojiList);
              if (reactions === message.setEmojiList) return message;
              changed = true;
              return { ...message, setEmojiList: reactions };
            });
            return changed ? next : current;
          });
        },
      },
    );
    return () => sub.unsubscribe();
  }, [
    isGroup,
    selectedUid,
    messageScope,
    messagesTabActive,
    messageBindingRef,
    messageScopeRef,
    selectionRef,
    setLoaded,
  ]);

  const selectedMessageWindowKey = conversationWindowKey(
    messageScope,
    isGroup ? 'group' : 'c2c',
    selectedUid,
  );
  useEffect(() => {
    if (IS_WEB && !firstPageStreamReady) firstPages.interrupt();
    const key =
      selectedUid && (isDirect || isGroup)
        ? firstPageKey({ kind: isGroup ? 'group' : 'c2c', conv: selectedUid, limit: 0 })
        : '';
    firstPages.activate(
      Boolean(
        messageScope &&
          displaySettings.isSuccess &&
          messagesTabActive &&
          messageActivity.enabled &&
          (!IS_WEB || firstPageStreamReady),
      ),
      key,
    );
  }, [
    firstPages,
    firstPageStreamReady,
    selectedUid,
    isDirect,
    isGroup,
    messagesTabActive,
    messageActivity.enabled,
    messageScope,
    displaySettings.isSuccess,
  ]);

  /* ── 合并转发（合成聊天记录）────────────────────────────────────────────
   *
   * 真正发包的接缝是 forwardMergeDraft —— 合并转发的协议（UploadLongMsg）
   * 由另一分支接入，这里只把参数（SnowLuma 的 ForwardNodePayload 那一套：
   * userUin / nickname / elements / time / decoration）准备好。 */
  const mergeForwardSelf: MfPerson = useMemo(
    () => ({
      uid: selfProfile.data?.uid ?? '',
      uin: user.identityValue,
      name: user.displayName,
    }),
    [selfProfile.data?.uid, user],
  );

  /** 可转发到的会话沿用列表顺序，不按好友／群聊分组；合并会话入口不可转发。 */
  const mergeForwardTargets: MfTarget[] = useMemo(
    () =>
      conversations
        .filter(
          (c): c is Extract<Conversation, { type: 'group' | 'direct' }> =>
            c.type === 'group' || c.type === 'direct',
        )
        .map((c) => mergeForwardTargetOf(c, groupAssistantIds))
        .filter((target): target is MfTarget => target !== null),
    [conversations, groupAssistantIds],
  );

  const mergeForwardSendAvailable = sendAvailable;

  /** 会话成员（发送人候选；群 → 全部成员，私聊 → 对方）。 */
  const mergeForwardMembersOf = useCallback((c: Conversation): MfPerson[] => {
    if (c.type === 'group') {
      return c.members.map((m) => ({
        uid: m.id,
        uin: m.identityValue,
        name: m.displayName,
        aliases: [m.username, m.card, m.nick, m.remark].filter((name): name is string =>
          Boolean(name),
        ),
      }));
    }
    if (c.type === 'direct') {
      return [
        {
          uid: c.otherUser.id,
          uin: c.otherUser.identityValue,
          name: c.otherUser.displayName,
          aliases: [c.otherUser.username],
        },
      ];
    }
    return [];
  }, []);

  /**
   * 给「本机 `nt_data` 里有缓存、但 40800 元素里没写路径」的媒体补上 `localPath`。
   *
   * 收到的图片 / 语音 / 视频通常**不带** `localPath`(45004)（那个 tag 基本只
   * 在 QQ 自己发出 / 草稿里出现），但缓存文件是有的。不补的话导入后会被降级成
   * `[图片]` 文本（见 codecElementToSeg），转发出去就真的只剩一行文字。按
   * (发送时间, 文件名) 走主进程的 FileSearchService 找文件（与 `weq-media://pic`
   * 同一条链路），找不到就保持原样。
   */
  const hydrateMergeForwardMedia = useCallback(
    async (elements: unknown[], sendTimeMs: number): Promise<void> => {
      const text = (value: unknown): string => (typeof value === 'string' ? value : '');
      await Promise.all(
        elements.map(async (raw) => {
          if (!raw || typeof raw !== 'object') return;
          const el = raw as Record<string, unknown>;
          const kind = text(el.kind);
          if (kind !== 'pic' && kind !== 'ptt' && kind !== 'video') return;
          // 元素自带路径 = 发得出去，不用找（口径与 codecElementToSeg 一致）。
          // 剥掉 `::NTOSFull::` 虚拟前缀再判断 —— 带前缀的「路径」不是真文件，
          // 当成 existing 会既找不到缓存、又在发送时 ENOENT。
          const existing = cleanNtPath(
            kind === 'pic' ? text(el.localPath) || text(el.filePath) : text(el.filePath),
          );
          if (existing && kind !== 'video') return;
          const name = text(el.fileName).trim();
          if (!name) return;
          const type = kind === 'pic' ? (Number(el.subType) === 1 ? 'emoji' : 'pic') : kind;
          try {
            const hit = await client.account.mediaResource.findLocalFile.query({
              t: sendTimeMs,
              name,
              kind: type,
            });
            if (kind === 'video') {
              // 原片和封面各自查找，只使用当前账号缓存返回的封面路径。
              const cover = text(el.coverFileName).trim();
              const separate =
                cover && cover !== name
                  ? await client.account.mediaResource.findLocalFile.query({
                      t: sendTimeMs,
                      name: cover,
                      kind,
                    })
                  : undefined;
              el.thumbLocalPath = separate?.thumb ?? hit.thumb;
              if (existing) return;
            }
            // 图片读 localPath，语音、视频读 filePath。
            const found = hit.source ?? (type === 'emoji' ? hit.thumb : null);
            if (found) {
              el.localPath = found;
              el.filePath = found;
            }
          } catch {
            /* 找不到就保持原样（仍会退化成文本） */
          }
        }),
      );
    },
    [client],
  );

  const forwardReviewScope = useMemo(() => ({}), [messageScope, selectedConversation?.id]);
  const forwardReviewScopeRef = useRef(forwardReviewScope);
  forwardReviewScopeRef.current = forwardReviewScope;
  const forwardReview = useMessageBatchReview(forwardReviewScope);
  const forwardReplyExcerpt = useRef(false);
  const [forwardReviewSource, setForwardReviewSource] = useState<Conversation>();
  const forwardPreparation = useRef(false);
  const deletedIdentities = useMemo(
    () => new Set([...deletedIds].map(deletionIdentity)),
    [deletedIds],
  );
  function reviewForwardSelection(
    action: 'forward' | 'merge' | 'material',
    messages: Message[],
    conversation: Conversation | undefined,
    assessments: ReadonlyMap<string, MessageBatchDecision>,
  ) {
    setForwardReviewSource(conversation);
    return forwardReview.ask(action, messages, {
      deleted: (message) => deletedIdentities.has(deletionIdentity(message.id)),
      assess: (message) => assessments.get(message.id),
    });
  }

  /**
   * 多选的消息 → 一份草稿。
   *
   * 关键：**回读每条消息的原始 wire 元素**（`account.getRawElements`）而不是只有
   * 渲染元素 —— 图片 / 语音这类媒体要从原始元素里拿本机缓存路径，发送时才能真实
   * 上传；拿不到（或离线）时退化为渲染元素派生的分段（媒体落成文本标签）。
   */
  const buildMergeForwardDraft = useCallback(
    async (
      messages: Message[],
      isCurrent: () => boolean,
      assessments: Map<string, MessageBatchDecision>,
      action: 'merge' | 'material',
      binding?: NonNullable<typeof pinSession.binding>,
      downloadImages = false,
    ) => {
      const now = Math.floor(Date.now() / 1000);
      const nodes = new Map<string, MfNode>();
      for (const message of messages) {
        if (!isCurrent()) return nodes;
        if (action === 'merge' && grayTipOf(message)) continue;
        if (
          message.generatedPending ||
          message.optimistic === 'sending' ||
          message.optimistic === 'queued'
        ) {
          assessments.set(message.id, { label: '尚未完成的消息' });
          continue;
        }
        const sender = message.sender;
        const senderInfo = {
          uid: sender?.id ?? message.senderId,
          uin: sender?.identityValue ?? '',
          name: sender?.displayName || sender?.identityValue || '未知用户',
        };
        const msgId = (message as { msgId?: string }).msgId ?? message.id;
        const parsed = Date.parse(message.createdAt);
        const sendTimeMs = Number.isFinite(parsed)
          ? parsed
          : message.forwardSnapshot
            ? 0
            : now * 1000;
        let segs: MfSeg[] = [];
        // 渲染视图元素与原始元素是**同一条 40800 列按顺序解出来的**，按下标一一对应。
        // 普通文件保留来源身份，发送时再按目标转存；其他媒体仍使用原有预览与发送路径。
        let renderElements: MfElement[] = (message.qqElements ?? []).map((element) => {
          const chatFile = chatFileForwardSource(message, element);
          return chatFile ? { ...element, data: { ...element.data, chatFile } } : element;
        });
        if (message.optimistic === 'failed' && message.composerDraft) {
          try {
            const draft = failedForwardDraft(message, true);
            if (!draft) throw new Error('原稿或附件不可用');
            const locals = await resolveFailedForwardMedia(draft);
            const media = new Map(locals.map((local) => [local.key, { ...local }]));
            const elements = composerTextToElements(draft.body) as Record<string, unknown>[];
            for (const element of elements) {
              const key = localKeyOf(element);
              const local = key && media.get(key);
              if (!local || local.path) continue;
              if (!isCurrent()) return nodes;
              const voice = element.kind === 'ptt';
              let file = local.file;
              if (voice || (!file && local.bytes?.length)) {
                if (!local.bytes?.length) throw new Error('语音原稿不可用');
                const bytes = voice ? await decodeRecordingToWav(local.bytes) : local.bytes;
                file = new File([new Uint8Array(bytes)], local.name);
              }
              if (file)
                local.path = (
                  await stageAccountFile(
                    file,
                    binding,
                    undefined,
                    undefined,
                    voice ? 'silk' : undefined,
                  )
                ).path;
            }
            renderElements = buildOptimisticRender({
              body: draft.body,
              locals: [...media.values()],
              superStickers: new Map(),
            }).elements as MfElement[];
          } catch {
            assessments.set(message.id, { label: '原稿或附件不可用' });
            continue;
          }
        } else if (message.forwardSnapshot) {
          const snapshot = renderElements.map((element) => ({
            ...element.data,
            kind: element.type,
            ...(element.type === 'mface'
              ? { marketEmoticonId: element.data?.marketEmoticonIdHex }
              : {}),
          }));
          await hydrateMergeForwardMedia(snapshot, sendTimeMs);
          if (downloadImages) {
            // 没有本地路径或完整指纹的图片，继续走普通逐条转发的取图链路。
            for (const [index, raw] of snapshot.entries()) {
              const element = renderElements[index];
              if (!element || raw.kind !== 'pic' || codecElementToSeg(raw, element)?.t !== 'opaque')
                continue;
              try {
                const bytes = (await repeatImageSources([element], sendTimeMs)).get(element);
                if (!bytes) continue;
                const fileName =
                  typeof element.data?.fileName === 'string' && element.data.fileName
                    ? element.data.fileName
                    : 'image';
                const staged = await stageAccountFile(
                  new File([new Uint8Array(bytes)], fileName),
                  binding,
                );
                Object.assign(raw, {
                  localPath: staged.path,
                  filePath: staged.path,
                  fileSize: staged.size,
                });
              } catch {
                // 预览保留原内容，发送前按可能降级的条数询问。
              }
            }
          }
          segs = codecElementsToSegs(snapshot, renderElements);
        } else if (msgId && !isLocalOutgoingMessage(message)) {
          try {
            const raw = await client.account.getRawElements.query({ msgId });
            if (raw?.elements?.length) {
              // 先把缓存里有、元素里没写的媒体路径补上，图片 / 语音才能真正转发出去。
              await hydrateMergeForwardMedia(raw.elements, sendTimeMs);
              segs = codecElementsToSegs(raw.elements, renderElements);
            }
          } catch {
            /* 回读失败就退回渲染元素 */
          }
        }
        if (segs.length === 0) {
          segs = renderElementsToSegs(renderElements);
        }
        const problem = action === 'merge' ? validateSegs(segs) : null;
        if (!segs.length || (action === 'merge' && (!segsHaveSendableContent(segs) || problem))) {
          assessments.set(message.id, {
            label:
              message.optimistic === 'failed'
                ? '原稿或附件不可用'
                : segs.length
                  ? '只能预览的消息'
                  : '内容不可用的消息',
            detail: problem ?? undefined,
          });
          continue;
        }
        if (action === 'merge' && segs.some((seg) => seg.t === 'opaque')) {
          const onlyText = segs.every((seg) => seg.t === 'opaque');
          assessments.set(message.id, {
            label: onlyText ? '只能转发为文字的消息' : '部分内容无法原样转发的消息',
            include: false,
            detail: '开启后只转发可发送的内容，部分媒体将以文字标签显示',
          });
        }
        const node = createNode(senderInfo, segs, Math.floor(sendTimeMs / 1000), message);
        const decoration = (message as { decoration?: MfNode['decoration'] }).decoration;
        if (decoration) node.decoration = decoration;
        if (msgId && !message.forwardSnapshot && !isLocalOutgoingMessage(message))
          node.sourceMsgId = msgId;
        nodes.set(message.id, node);
      }
      return nodes;
    },
    [client, hydrateMergeForwardMedia],
  );

  const startForwardPreparationHint = (title: string) => {
    const key = 'forward-prepare';
    const timer = window.setTimeout(() => {
      pushToast({ key, event: 'progress', loading: true, ttl: 0, title });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      useToast.getState().resolve(key);
    };
  };

  async function prepareCompositionSelection(
    messages: Message[],
    action: 'merge' | 'material',
    conversation?: Conversation,
    downloadImages = false,
  ): Promise<MfDraft | null> {
    if (!messages.length || forwardReview.review) return null;
    if (forwardPreparation.current) {
      pushToast({
        key: 'forward-prepare-busy',
        tone: 'info',
        durationKind: 'success',
        title: '正在准备上一批消息，请稍候',
      });
      return null;
    }
    const scope = forwardReviewScopeRef.current;
    const isCurrent = () =>
      scope === forwardReviewScopeRef.current && messageScopeRef.current === messageScope;
    const assessments = new Map<string, MessageBatchDecision>();
    forwardPreparation.current = true;
    const stopHint = startForwardPreparationHint(
      action === 'material' ? '正在准备素材内容' : '正在准备合并转发',
    );
    try {
      const prepared = await buildMergeForwardDraft(
        messages,
        isCurrent,
        assessments,
        action,
        pinSession.binding ?? undefined,
        downloadImages,
      );
      stopHint();
      if (!isCurrent()) return null;
      const accepted = await reviewForwardSelection(action, messages, conversation, assessments);
      if (!accepted?.length || !isCurrent()) return null;
      const nodes = accepted.flatMap((message) => {
        const node = prepared.get(message.id);
        return node ? [node] : [];
      });
      return { ...createEmptyDraft(), nodes };
    } finally {
      stopHint();
      forwardPreparation.current = false;
    }
  }

  const handleAddToComposition = useStableCallback(
    (messages: Message[], conversation?: Conversation) => {
      if (!messages.length) return;
      const scope = messageScopeRef.current;
      void (async () => {
        const config = await client.account.getAccountConfig.query();
        if (
          config?.uin !== user.identityValue ||
          !config.configId ||
          messageScopeRef.current !== scope
        )
          throw new Error('账号已切换，请重新选择消息');
        const draft = await prepareCompositionSelection(messages, 'material', conversation);
        if (!draft || messageScopeRef.current !== scope) return;
        const binding = {
          expectedAccountUin: user.identityValue,
          expectedAccountConfigId: config.configId,
        };
        await client.mergeForward.archiveAppend.mutate({
          ...binding,
          kind: 'material',
          draft,
        });
        await utils.mergeForward.archiveList.invalidate();
        pushToast({
          tone: 'success',
          title: '已添加到素材库',
          source: notificationSource(
            { kind: 'app', target: { kind: 'composition', tab: 'material' } },
            '打开素材库',
            binding,
          ),
          detail: `${draft.nodes.length} 条消息`,
        });
      })().catch((error) => {
        const detail = error instanceof Error ? error.message : String(error);
        pushToast({
          tone: 'error',
          title: '添加到素材库失败',
          source: notificationSource({ kind: 'app', target: { kind: 'composition' } }),
          detail,
        });
      });
    },
  );

  const handleSnapshotMerge = useStableCallback(
    async (messages: Message[], kind: 'c2c' | 'group', conversation?: Conversation) => {
      if (!pinSession.binding) throw new Error('账号尚未就绪，请重新打开聊天记录。');
      const draft = await prepareCompositionSelection(messages, 'merge', conversation, true);
      if (!draft) return;
      setMergeForwardDraft({
        draft: kind === 'group' ? { ...draft, title: draftTitle(draft.nodes, 'group') } : draft,
        senderMode: 'conversation',
        members: [
          ...new Map(
            draft.nodes.map(({ sender }) => [sender.uid || sender.uin || sender.name, sender]),
          ).values(),
        ],
      });
    },
  );

  const handleMergeForward = useStableCallback(
    async (messages: Message[], conversation: Conversation) => {
      try {
        const draft = await prepareCompositionSelection(messages, 'merge', conversation);
        if (!draft) return false;
        setMergeForwardDraft({
          draft:
            conversation.type === 'group'
              ? { ...draft, title: draft.title || draftTitle(draft.nodes, 'group') }
              : draft,
          senderMode: 'conversation',
          members: mergeForwardMembersOf(conversation),
        });
        return true;
      } catch (error) {
        pushToast({
          tone: 'error',
          title: '准备转发失败',
          source: conversationNotificationSource(conversation),
          detail: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
  );

  const persistMergeForwardDraft = useCallback(
    async (draft: MfDraft) => {
      const key = `legacy-composition:${draft.id}`;
      const result = await resolveDraftSave(
        key,
        draft,
        mergeForwardVersions.get(key) ?? draft.version ?? null,
        (expectedVersion) =>
          client.mergeForward.save.mutate({
            id: draft.id,
            title: draft.title,
            createdAt: draft.createdAt,
            nodes: draft.nodes,
            expectedVersion,
          }),
      );
      mergeForwardVersions.set(key, result.current.version);
      if (!result.local) {
        const remote = result.current.value;
        const restored = remote
          ? coerceDraft(remote as Parameters<typeof coerceDraft>[0])
          : createEmptyDraft();
        setMergeForwardDraft(
          (current) =>
            current && { ...current, draft: { ...restored, version: result.current.version } },
        );
      }
      void utils.mergeForward.list.invalidate();
    },
    [utils, mergeForwardVersions],
  );

  /**
   * 发送一份合并转发。
   *
   * 流程：校验草稿 → 准备媒体节点（聊天文件优先转存）并上传合并卡片内容
   * → **乐观渲染**一张「聊天记录」卡片到目标会话（私聊同步慢，等不到真消息；群聊同样
   * 受益）。乐观消息只活在前端 state 里，**不落任何缓存 / 不写库**，并带「发送中 /
   * 已发送 / 发送失败」标识。
   */
  const forwardMergeDraft = useCallback(
    async (
      draft: MfDraft,
      target: MfTarget,
      binding?: CompositionBinding,
      taskFeedback = false,
    ) => {
      const pushToast = sourceToastPush(
        conversationNotificationSource({ id: target.conv, type: target.kind }),
      );
      const problem = validateDraft(draft);
      if (problem) throw new MergeForwardRejected(problem);
      const nodes = draftToSendNodes(draft, target.kind);
      const hasChatFiles = (rows: typeof nodes): boolean =>
        rows.some(
          (row) =>
            row.elements.some((element) => element.kind === 'file' && 'chatFile' in element) ||
            Boolean(row.innerForward && hasChatFiles(row.innerForward)),
        );
      const peerType = target.kind === 'group' ? 'group' : 'c2c';
      const title = draft.title || draftTitle(draft.nodes);
      const preview = draftCardPreview(draft);
      const optimisticId = `optimistic-${mfId('of')}`;
      const controller = beginOutgoing(optimisticId);
      setOptimisticForwards((current) => [
        ...current,
        {
          id: optimisticId,
          convId: target.id,
          afterSeq: outgoingAfterSeq(target.id),
          title,
          count: draft.nodes.length,
          preview,
          state: 'sending',
          at: Date.now(),
        },
      ]);
      const patch = (next: Partial<OptimisticForward>): void =>
        setOptimisticForwards((current) =>
          current.map((item) => (item.id === optimisticId ? { ...item, ...next } : item)),
        );
      try {
        const request = {
          ...outgoingReceipt(optimisticId),
          expectedAccountUin: user.identityValue,
          ...binding,
          peerType,
          targetId: target.conv,
          ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
        } as const;
        const content = { title: draft.title || undefined, nodes };
        const sourceConfigId = binding?.expectedAccountConfigId ?? configId;
        const scope = messageScopeRef.current;
        const forwardWithFiles = async () => {
          if (!sourceConfigId) throw new Error('账号来源未就绪，请重新打开会话');
          const sent = await forwardWithFileConfirmation<SentChatFileForward>(
            (confirmed) =>
              client.account.forwardChatFiles.mutate({
                ...request,
                expectedAccountConfigId: sourceConfigId,
                confirmed,
                content: { mode: 'merged', ...content },
              }),
            target.name,
            () =>
              scope === messageScopeRef.current &&
              user.identityValue === useViewState.getState().openedUin,
          );
          return sent && 'outcome' in sent ? sent.outcome : null;
        };
        controller.signal.throwIfAborted();
        const outcome = hasChatFiles(nodes)
          ? await forwardWithFiles()
          : await client.account.sendForward.mutate({ ...request, ...content });
        if (!outcome) {
          setOptimisticForwards((current) => current.filter((item) => item.id !== optimisticId));
          return false;
        }
        if (!outcome.ok) {
          const reason = outcome.card?.errMsg || outcome.hint || '发送失败';
          patch({ state: 'failed', error: reason });
          throw new MergeForwardRejected(reason);
        }
        // 卡片那一步的回执带 random / seq：与 Ark 同款，cid 用于对账、seq 用于
        // 混排进真实消息之间（见 OptimisticForward.seq）。
        const cardKeys = expectedKeysOf({
          peerType,
          ...(outcome.card?.groupSequence !== undefined
            ? { groupSequence: outcome.card.groupSequence }
            : {}),
          ...(outcome.card?.privateSequence !== undefined
            ? { privateSequence: outcome.card.privateSequence }
            : {}),
          ...(outcome.card?.random !== undefined ? { random: outcome.card.random } : {}),
        });
        patch({
          state: 'sent',
          resId: outcome.resId,
          ...(cardKeys.cid ? { cid: cardKeys.cid } : {}),
          ...(cardKeys.seq ? { seq: cardKeys.seq } : {}),
          ...(cardKeys.seqRejected ? { seqRejected: true } : {}),
        });
        if (cardKeys.seqRejected) {
          if (taskFeedback)
            throw new MergeForwardUnconfirmed('QQ 未返回消息序号，请核对目标会话中的发送结果。');
          pushToast({
            tone: 'warning',
            message: '聊天记录卡片可能未被服务端接收',
            detail:
              '内容已上传，但服务端未分配消息序号，对方可能看不到这张卡片。' +
              '请与对方确认，如未收到请重发。',
          });
        }
        return { seq: cardKeys.seq };
      } catch (error) {
        if (outgoingCancelled(error) || controller.signal.aborted) {
          removeOutgoing(optimisticId);
          throw error;
        }
        if (!(error instanceof MergeForwardUnconfirmed))
          patch({ state: 'failed', error: error instanceof Error ? error.message : String(error) });
        if (!taskFeedback)
          pushToast({
            tone: 'error',
            message: '发送失败',
            detail: error instanceof Error ? error.message : String(error),
          });
        throw error;
      } finally {
        finishOutgoing(optimisticId, controller);
      }
    },
    [
      client,
      pushToast,
      user.identityValue,
      outgoingAfterSeq,
      outgoingReceipt,
      configId,
      messageScopeRef,
      beginOutgoing,
      finishOutgoing,
      removeOutgoing,
    ],
  );

  const handleSelectConversation = useCallback(
    (conversationId: string) =>
      settingsNavigation.navigate(() => {
        const row = Object.values(conversationViewsRef.current ?? {})
          .flat()
          .find((item) => item.id === conversationId);
        if (row?.type === 'merged') {
          switchConversationView(aggregateView(row.mergedKind));
          return;
        }
        setMobileConversationList(false);
        mainPanelRef.current?.dispatchEvent(new Event('weq-page-navigation'));
        if (row?.directoryKind === 'phoneBackup') {
          syncDraftsFromPending();
          setSpecialChat(null);
          setArkFeedState(null);
          const rest = row.id.slice('phoneBackup:'.length);
          const sep = rest.lastIndexOf(':');
          const backupId = sep >= 0 ? rest.slice(0, sep) : '';
          const chatUin = sep >= 0 ? rest.slice(sep + 1) : '';
          const sourceTag = row.sourceTag ?? '';
          if (backupId && chatUin) {
            const kind = row.type === 'group' ? 'group' : 'direct';
            const peerUid = row.type === 'group' ? row.group.identityValue : row.otherUser.id;
            const peerUin =
              row.type === 'group' ? row.group.identityValue : row.otherUser.identityValue;
            setPhoneBackupChat({
              backupId,
              chatUin,
              kind,
              peerUid,
              peerUin,
              title: conversationRowName(row),
              sourceTag,
            });
            shell.switchView('messages', 'detail');
            return;
          }
          return;
        }
        setPhoneBackupChat(null);
        if (conversationId.startsWith('guild:')) {
          syncDraftsFromPending();
          setSpecialChat('guild');
          setArkFeedState(null);
          setGuildSearchTarget({
            kind: 'guildMessage',
            nodeId: conversationId.slice(6),
            msgId: '',
            msgSeq: '',
            revision: crypto.randomUUID(),
          });
          shell.switchView('messages', 'detail');
          return;
        }
        if (
          row?.directoryKind === 'official' ||
          row?.directoryKind === 'service' ||
          row?.directoryKind === 'aiAssistant'
        ) {
          syncDraftsFromPending();
          setSpecialChat(null);
          setArkFeedState({
            kind: row.directoryKind,
            conversationId: row.id,
            title: conversationRowName(row),
          });
          shell.switchView('messages', 'detail');
          return;
        }
        // 真正切换到一个普通会话时才关闭 ARK Feed。
        // 先同步回填一次草稿，这样切换那一帧 ChatPane 就能拿到目标会话的正文（它只在
        // conversation.id 变化时读一次 draft）。真正的落库不在这里做 —— 统一交给下面
        // 监听 `shell.activeConversationId` 的 effect 收口，「返回 / 搜索跳转 / 选择器
        // 进入」这些不走本函数的路径也能覆盖到。
        syncDraftsFromPending();
        setSpecialChat(null);
        setArkFeedState(null);
        setSurfaceNavigation((value) => value + 1);
        shell.selectConversation(conversationId);
      }),
    [shell, syncDraftsFromPending, settingsNavigation, switchConversationView],
  );

  useEffect(() => {
    setDeletedIds((current) => (current.size ? new Set() : current));
    setHiddenDeletedIds((current) => (current.size ? new Set() : current));
    // 换会话后缺口要重新判断：上个会话「确认无消息」的缺口 id 与本会话无关。
    setResolvedGaps((current) => (current.size ? new Set() : current));
    automaticGapAttempts.current.clear();
  }, [selectedUid, isDirect, isGroup, messageScope]);

  // 补拉成功会解除对应隐藏记录；只在会话切换或实际收到非空首批／缺口补回时同步标记，避免冷切换重复查两遍及每次翻页重查。
  const hasLoadedMessages = loaded.length > 0;
  useEffect(() => {
    if (!selectedUid || !(isDirect || isGroup) || (!hasLoadedMessages && messagesLoading)) return;
    let alive = true;
    const revision = deletionRevision.current;
    const target = { kind: isGroup ? ('group' as const) : ('c2c' as const), conv: selectedUid };
    void Promise.all([
      client.account.deletedMsgIds.query(target),
      client.account.hiddenDeletedMsgIds.query(target),
    ])
      .then(async ([ids, hidden]) => {
        if (isMobileNavigationBusy()) await waitForMobileNavigationIdle();
        if (alive && revision === deletionRevision.current) {
          const nextDeleted = new Set(ids);
          setDeletedIds((current) => shareDeletionIds(current, nextDeleted));
          const nextHidden = new Set(hidden);
          setHiddenDeletedIds((current) => shareDeletionIds(current, nextHidden));
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [
    selectedUid,
    isDirect,
    isGroup,
    messageScope,
    hasLoadedMessages,
    messagesLoading,
    backfillRevision,
  ]);

  const selectedGroupConversationForDetail = shell.selectedGroupConversation;

  // Keep one unread reader alive: DB pings request a refresh, rather than
  // cancelling and restarting an all-conversation scan on every change.
  type UnreadTarget = Parameters<typeof client.account.getUnreadInfos.query>[0]['targets'][number];
  type UnreadRows = Awaited<ReturnType<typeof client.account.getUnreadInfos.query>>;
  type UnreadBinding = NonNullable<typeof messageBindingRef.current>;
  type UnreadReadPosition = Pick<UnreadRows[number], 'readSeq' | 'unreadCount' | 'latestSeq'>;
  const [unreadReadPositions, setUnreadReadPositions] = useState<{
    scope: string;
    positions: ReadonlyMap<string, UnreadReadPosition>;
  }>();
  const applyUnreadReadPositions = useCallback(
    (rows: UnreadRows) => {
      const scope = messageScopeRef.current;
      setUnreadReadPositions((current) => {
        const previous = current?.scope === scope ? current.positions : undefined;
        let positions: Map<string, UnreadReadPosition> | undefined;
        for (const { uid, chatType, readError, readSeq, unreadCount, latestSeq } of rows) {
          if (readError || (chatType !== 1 && chatType !== 2)) continue;
          const key = `${chatType}:${uid}`;
          const before = previous?.get(key);
          if (
            before?.readSeq === readSeq &&
            before?.unreadCount === unreadCount &&
            before?.latestSeq === latestSeq
          )
            continue;
          positions ??= new Map(previous);
          positions.set(key, { readSeq, unreadCount, latestSeq });
        }
        return positions ? { scope, positions } : current;
      });
    },
    [messageScopeRef],
  );
  const unreadDirectoryTargets = useMemo(() => {
    const targets = new Map<string, UnreadTarget>();
    const archived = [...(hiddenSessions.data ?? []), ...(deletedSessions.data ?? [])];
    for (const contact of [...recentContactsData, ...archived.filter((row) => row.resolvable)]) {
      const chatType = unreadChatType(contact.chatType);
      if (chatType !== null)
        targets.set(`${chatType}:${contact.targetUid}`, { chatType, uid: contact.targetUid });
    }
    // 群助手成员也加入小表读取，覆盖尚未分页到的群。
    for (const uid of groupAssistantIds) targets.set(`2:${uid}`, { chatType: 2, uid });
    return [...targets.values()];
  }, [recentContactsData, hiddenSessions.data, deletedSessions.data, groupAssistantIds]);
  const unreadDirectoryTargetsRef = useRef(unreadDirectoryTargets);
  unreadDirectoryTargetsRef.current = unreadDirectoryTargets;
  const archivedUnreadRef = useRef(new Map<string, number>());
  archivedUnreadRef.current = new Map(
    [...(hiddenSessions.data ?? []), ...(deletedSessions.data ?? [])].flatMap((row) =>
      row.resolvable && row.unreadCount !== undefined
        ? [[row.targetUid, row.unreadCount] as const]
        : [],
    ),
  );
  const applyDirectoryUnread = useCallback(
    (rows: UnreadRows, archivedCounts?: ReadonlyMap<string, number>) => {
      const scope = messageScopeRef.current;
      // 同一批未读数与群提醒方式一起提交，避免中间一帧误计红点。
      setDirectoryUnread((current) => {
        const previous = current?.scope === scope ? current : EMPTY_DIRECTORY_UNREAD;
        let counts: DirectoryUnread['counts'] | undefined;
        let groupNotifyLevels: Map<string, number> | undefined;
        for (const { uid, chatType, readError, unreadCount, groupNotifyLevel } of rows) {
          if (readError) continue;
          const count = archivedCounts?.get(uid) ?? unreadCount ?? 0;
          if ((counts ?? previous.counts)[uid] !== count) {
            counts ??= { ...previous.counts };
            counts[uid] = count;
          }
          if (
            chatType !== 2 ||
            (groupNotifyLevels ?? previous.groupNotifyLevels).get(uid) === groupNotifyLevel
          )
            continue;
          groupNotifyLevels ??= new Map(previous.groupNotifyLevels);
          if (groupNotifyLevel === undefined) groupNotifyLevels.delete(uid);
          else groupNotifyLevels.set(uid, groupNotifyLevel);
        }
        return counts || groupNotifyLevels
          ? {
              scope,
              counts: counts ?? previous.counts,
              groupNotifyLevels: groupNotifyLevels ?? previous.groupNotifyLevels,
            }
          : current;
      });
    },
    [messageScopeRef],
  );
  initialMessagesPendingRef.current =
    messagesLoading || trackedConversationId !== shell.activeConversationId;
  const requestUnreadRefreshRef = useRef<((target?: UnreadTarget) => void) | null>(null);
  const requestNewDirectoryUnreadRef = useRef<(() => void) | null>(null);
  const retryEntryUnreadRef = useRef<(rows: UnreadRows) => void>(() => {});
  const refreshArchivedUnread = useStableCallback(() => {
    void utils.account.listHiddenSessions.invalidate();
    void utils.account.listDeletedSessions.invalidate();
  });
  useEffect(() => {
    let disposed = false;
    const binding = messageBindingRef.current;
    const source = messageScope;
    const isCurrent = () =>
      !disposed &&
      Boolean(binding) &&
      messageScopeRef.current === source &&
      useViewState.getState().openedUin === openedUin;
    const { guard, changed } = unreadRefreshStateRef.current.bind(source);
    unreadUpdateGuardRef.current = guard;
    if (changed) {
      deferredLiveRowsRef.current.clear();
      setReadUndo(null);
      setDirectoryUnread(undefined);
      setHighlightsByConv({});
      setUnreadReadPositions(undefined);
    }

    const targetKey = ({ chatType, uid }: UnreadTarget) => `${chatType}:${uid}`;
    let knownTargets: Set<string> | undefined;
    async function loadUnread(): Promise<boolean> {
      if (!isCurrent() || !binding || !openedUin || remoteWorkspaceCheckPending()) return true;
      const startedAt = guard.revision();
      const targets = unreadDirectoryTargetsRef.current;
      // 服务端直接返回全量快照，避免按 URL 长度拆成多批 HTTP/1.1 GET 并等齐后才提交。
      const rows = await client.account.getAllUnreadInfos.query(binding);
      if (!isCurrent()) return true;
      knownTargets = new Set([
        ...targets.map(targetKey),
        ...rows.flatMap((row) => {
          const chatType = unreadChatType(row.chatType);
          return chatType === null ? [] : [`${chatType}:${row.uid}`];
        }),
      ]);
      const validRows: UnreadRows = [];
      const failed: UnreadTarget[] = [];
      for (const row of rows) {
        const chatType = unreadChatType(row.chatType);
        if (row.readError && chatType !== null) failed.push({ chatType, uid: row.uid });
        if (!row.readError || row.viewedReplySeqs?.length) validRows.push(row);
      }
      applyLive(validRows, startedAt);
      if (!failed.length) return true;
      if (!validRows.length) return false;
      liveRefresh.request(failed, false);
      return true;
    }

    const refresh = createUnreadRefresh(loadUnread);
    const applyLive = (rows: UnreadRows, startedAt: number) => {
      const current = rows.filter((row) => guard.accepts(row.uid, startedAt));
      if (binding) useToast.getState().dismissReadMessages(binding, current);
      const accepted = current.filter((row) => !row.readError);
      if (!accepted.length) return;
      // 实时结果也推进版本，不能被更早启动的全量扫描回灌。
      const finish = guard.begin(accepted.map((row) => row.uid));
      finish();
      retryEntryUnreadRef.current(accepted);
      applyUnreadReadPositions(accepted);
      applyDirectoryUnread(accepted, archivedUnreadRef.current);
      setHighlightsByConv((current) => {
        const next = { ...current };
        let changed = false;
        for (const row of accepted) {
          if (
            sameUnreadHighlights(
              current[row.uid],
              row.highlights as ConversationHighlight[] | undefined,
            )
          )
            continue;
          changed = true;
          if (row.highlights?.length) next[row.uid] = row.highlights as ConversationHighlight[];
          else delete next[row.uid];
        }
        return changed ? next : current;
      });
    };
    const readTargets = async (targets: UnreadTarget[]) => {
      if (!isCurrent() || !binding) return true;
      const startedAt = guard.revision();
      const { rows, failed } = await readDirectoryUnreadInfos({ ...binding, targets });
      if (!isCurrent()) return true;
      applyLive(rows, startedAt);
      return failed;
    };
    const liveRefresh = createUnreadTargetRefresh<UnreadTarget>(
      readTargets,
      refresh.request,
      UNREAD_BATCH_SIZE,
    );
    const checkMessageBanner = ({ messageReadTarget: target }: Toast) => {
      if (
        target &&
        binding &&
        target.binding.expectedAccountUin === binding.expectedAccountUin &&
        target.binding.expectedAccountConfigId === binding.expectedAccountConfigId &&
        isCurrent()
      )
        liveRefresh.request([{ chatType: target.chatType, uid: target.uid }]);
    };
    // 群名片等异步补全可能比已读通知晚到，横幅出现时用现有定向队列校准一次。
    const stopBannerChecks = useToast.subscribe((state, previous) => {
      if (state.seq === previous.seq) return;
      const toast = state.toasts.at(-1);
      if (toast) checkMessageBanner(toast);
    });
    for (const toast of useToast.getState().toasts) checkMessageBanner(toast);
    const liveSub = binding
      ? client.account.onUnreadChanged.subscribe(binding, {
          onData(targets) {
            if (!isCurrent()) return;
            if (targets.some((target) => archivedUnreadRef.current.has(target.uid))) {
              refreshArchivedUnread();
            }
            const snapshots: UnreadRows = [];
            const pending: UnreadTarget[] = [];
            for (const target of targets) {
              const chatType = unreadChatType(target.chatType);
              if (chatType === null) continue;
              const deferredKey = `${chatType}:${target.uid}`;
              if ('readError' in target) {
                const row = { ...target, chatType } as UnreadRows[number];
                if (guard.isPending(row.uid)) {
                  const prev = deferredLiveRowsRef.current.get(deferredKey);
                  const prevRow = prev?.row;
                  const sameMetadata =
                    !prevRow ||
                    (!prevRow.readError &&
                      !row.readError &&
                      prevRow.deviceLatest === row.deviceLatest &&
                      prevRow.groupNotifyLevel === row.groupNotifyLevel &&
                      sameUnreadHighlights(
                        prevRow.highlights as ConversationHighlight[] | undefined,
                        row.highlights as ConversationHighlight[] | undefined,
                      ) &&
                      (prevRow.viewedReplySeqs?.join(',') ?? '') ===
                        (row.viewedReplySeqs?.join(',') ?? ''));
                  const nonRegressing =
                    !prevRow ||
                    BigInt(row.latestSeq ?? '0') > BigInt(prevRow.latestSeq ?? '0') ||
                    (BigInt(row.latestSeq ?? '0') === BigInt(prevRow.latestSeq ?? '0') &&
                      (row.unreadCount ?? 0) === (prevRow.unreadCount ?? 0));
                  deferredLiveRowsRef.current.set(
                    deferredKey,
                    prev?.opaque || !sameMetadata || !nonRegressing
                      ? { opaque: true }
                      : { row, opaque: false },
                  );
                }
                if (!row.readError || row.viewedReplySeqs?.length) snapshots.push(row);
                if (row.readError) pending.push({ chatType, uid: target.uid });
              } else {
                if (guard.isPending(target.uid)) {
                  deferredLiveRowsRef.current.set(deferredKey, { opaque: true });
                }
                if (target.viewedReplySeqs?.length)
                  snapshots.push({ ...target, chatType, readError: true } as UnreadRows[number]);
                pending.push({ chatType, uid: target.uid });
              }
            }
            if (snapshots.length) applyLive(snapshots, guard.revision());
            if (pending.length) liveRefresh.request(pending);
          },
          onError(error) {
            console.error('[unread] 实时未读订阅失败', error);
          },
        })
      : null;
    requestUnreadRefreshRef.current = (target) => {
      if (target) liveRefresh.request([target]);
      else refresh.request();
    };
    requestNewDirectoryUnreadRef.current = () => {
      if (!knownTargets) return;
      const current = new Set<string>();
      const added: UnreadTarget[] = [];
      for (const target of unreadDirectoryTargetsRef.current) {
        const key = targetKey(target);
        current.add(key);
        if (!knownTargets.has(key)) added.push(target);
      }
      knownTargets = current;
      if (added.length) liveRefresh.request(added, false);
    };
    const onVisible = () => {
      if (document.visibilityState !== 'hidden' && !remoteWorkspaceCheckPending())
        refresh.request();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    refresh.request();
    return () => {
      disposed = true;
      liveSub?.unsubscribe();
      stopBannerChecks();
      liveRefresh.dispose();
      refresh.dispose();
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
      requestUnreadRefreshRef.current = null;
      requestNewDirectoryUnreadRef.current = null;
    };
  }, [
    openedUin,
    messageScope,
    messageBindingRef,
    messageScopeRef,
    selectionRef,
    refreshArchivedUnread,
    applyUnreadReadPositions,
    applyDirectoryUnread,
  ]);
  useEffect(() => {
    if (!IS_WEB) return;
    return subscribeWorkspaceRecovery((scope) => {
      if (scope === 'workspace') conversationWindows.markDirty();
      refreshRecentTargets();
      requestUnreadRefreshRef.current?.();
      void refreshWindow();
    });
  }, [conversationWindows, refreshRecentTargets, refreshWindow]);
  useEffect(() => {
    requestNewDirectoryUnreadRef.current?.();
  }, [unreadDirectoryTargets]);

  useConversationWindowSelection(messageWindow, {
    activeConversationId: shell.activeConversationId,
    selectedUid,
    isDirect,
    isGroup,
    selectedMessageWindowKey,
    messagesTabActive,
    resumeReadingPosition: displaySettings.data?.readFromFirstUnread ?? false,
    onScopeChange: () => {
      setConversationPrefs({});
      setOptimisticMessages([]);
      setSentPicturePreviews([]);
      setOptimisticForwards([]);
      setOptimisticArks([]);
    },
  });

  const [groupExtrasId, setGroupExtrasId] = useState<string | null>(null);
  useEffect(() => {
    if (!isGroup || !selectedUid || messagesLoading) return undefined;
    const timer = setTimeout(() => setGroupExtrasId(selectedUid), 250);
    return () => clearTimeout(timer);
  }, [selectedUid, isGroup, messagesLoading, setTimeout]);
  const groupExtrasReady = Boolean(
    isGroup && selectedUid && !messagesLoading && groupExtrasId === selectedUid,
  );

  const groupDetail = trpc.account.getGroupDetail.useQuery(
    { groupCode: selectedUid },
    { enabled: groupExtrasReady },
  );
  const groupBulletins = trpc.account.listGroupBulletins.useQuery(
    { groupCode: selectedUid, limit: 10, offset: 0 },
    { enabled: groupExtrasReady || announcementsInCurrentGroup },
  );
  const groupBulletinsStatus = groupBulletins.isLoading
    ? 'loading'
    : groupBulletins.isError
      ? 'error'
      : undefined;
  // 打开群聊时把该群全部精华 msgSeq 拉下来（只查本地 group_essence 表，不联网），
  // 供聊天窗口给对应消息打「精华」角标。
  const groupEssenceSeqs = trpc.account.listGroupEssenceSeqs.useQuery(
    { groupCode: selectedUid },
    {
      enabled: groupExtrasReady,
      staleTime: 5 * 60 * 1000,
      refetchInterval: () =>
        messagesTabActive && sendAvailable
          ? essenceRefreshInterval(essenceReceipts, essenceSourceKey, Number(selectedUid))
          : false,
      refetchIntervalInBackground: false,
    },
  );
  const essenceInput = useMemo(
    () => ({
      ...pinSession.binding,
      groupCode: selectedUid,
      pageStart: 0,
      pageLimit: GROUP_ESSENCE_ONLINE_LIMIT,
    }),
    [pinSession.binding, selectedUid],
  );
  const essenceOptions = {
    retry: false,
    staleTime: 5 * 60_000,
    refetchInterval: () =>
      messagesTabActive && sendAvailable
        ? essenceRefreshInterval(essenceReceipts, essenceSourceKey, Number(selectedUid))
        : (false as const),
    refetchIntervalInBackground: false,
  };
  const groupEssenceStatus = trpc.account.getGroupEssencePageSequences.useQuery(essenceInput, {
    ...essenceOptions,
    enabled:
      groupExtrasReady &&
      !essenceDialog &&
      Boolean(sendAccess.data?.qqOnline && sendAccess.data.attachEnabled),
  });
  const groupEssence = trpc.account.listGroupEssenceMessages.useQuery(
    { ...pinSession.binding, groupCode: selectedUid, limit: 10, offset: 0 },
    { enabled: Boolean(essenceDialog) || (groupExtrasReady && groupEssenceSeqs.isError) },
  );
  const groupEssencePage = trpc.account.getGroupEssencePageWithContent.useQuery(
    essenceDialog ? essenceInput : { ...essenceInput, groupCode: '' },
    { ...essenceOptions, enabled: Boolean(essenceDialog), cacheTime: 60_000 },
  );
  const fullEssenceSequences = useMemo(
    () => groupEssencePage.data?.messages.map((item) => String(item.msgSeq)),
    [groupEssencePage.data],
  );
  const essenceStatusKey = useMemo(
    () => getQueryKey(trpc.account.getGroupEssencePageSequences, essenceInput, 'query'),
    [essenceInput],
  );
  const fullEssenceComplete = groupEssencePage.data?.complete;
  const fullEssenceUpdatedAt = groupEssencePage.dataUpdatedAt;
  useEffect(() => {
    if (!groupEssencePage.isSuccess || !fullEssenceSequences) return;
    const savedAt = queryClient.getQueryState(essenceStatusKey)?.dataUpdatedAt ?? 0;
    if (savedAt >= fullEssenceUpdatedAt) return;
    queryClient.setQueryData(
      essenceStatusKey,
      { complete: fullEssenceComplete === true, sequences: fullEssenceSequences },
      { updatedAt: fullEssenceUpdatedAt },
    );
  }, [
    essenceStatusKey,
    fullEssenceComplete,
    fullEssenceSequences,
    fullEssenceUpdatedAt,
    groupEssencePage.isSuccess,
    queryClient,
  ]);
  const preferFullEssence =
    groupEssencePage.isSuccess && fullEssenceUpdatedAt >= groupEssenceStatus.dataUpdatedAt;
  const onlineEssenceSequences = preferFullEssence
    ? fullEssenceSequences
    : groupEssenceStatus.data?.sequences;
  const onlineEssenceUpdatedAt = preferFullEssence
    ? fullEssenceUpdatedAt
    : groupEssenceStatus.dataUpdatedAt;
  const completeOnlineEssence = hasCompleteEssenceSnapshot({
    success: preferFullEssence || groupEssenceStatus.isSuccess,
    complete:
      (preferFullEssence ? fullEssenceComplete : groupEssenceStatus.data?.complete) === true,
    updatedAt: onlineEssenceUpdatedAt,
    localUpdatedAt: Math.max(groupEssence.dataUpdatedAt, groupEssenceSeqs.dataUpdatedAt),
  });
  const effectiveEssenceSeqs = useMemo(
    () =>
      essenceSequences(essenceReceipts, essenceSourceKey, Number(selectedUid), [
        ...(completeOnlineEssence
          ? []
          : (groupEssenceSeqs.data ??
            (groupEssence.data ?? [])
              .filter((item) => item.setStatus === 1)
              .map((item) => String(item.msgSeq)))),
        ...(onlineEssenceSequences ?? []),
      ]),
    [
      essenceReceipts,
      essenceSourceKey,
      selectedUid,
      groupEssenceSeqs.data,
      groupEssence.data,
      onlineEssenceSequences,
      completeOnlineEssence,
    ],
  );
  useEffect(() => {
    if (!essenceSourceKey || !groupExtrasReady || !messagesTabActive) return;
    const reconcile = () => {
      useQQEssence
        .getState()
        .reconcile(
          essenceSourceKey,
          Number(selectedUid),
          groupEssenceSeqs.data ?? [],
          groupEssenceSeqs.dataUpdatedAt,
          onlineEssenceSequences ?? [],
          onlineEssenceUpdatedAt,
        );
    };
    reconcile();
    const deadlines = Object.values(essenceReceipts)
      .filter(
        (receipt) =>
          receipt.source === essenceSourceKey &&
          receipt.groupId === Number(selectedUid) &&
          !receipt.pending &&
          receipt.at + ESSENCE_RECEIPT_TTL > Date.now(),
      )
      .map((receipt) => receipt.at + ESSENCE_RECEIPT_TTL);
    if (!deadlines.length) return;
    const timer = setTimeout(reconcile, Math.max(1, Math.min(...deadlines) - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [
    essenceSourceKey,
    groupExtrasReady,
    selectedUid,
    essenceReceipts,
    groupEssenceSeqs.data,
    groupEssenceSeqs.dataUpdatedAt,
    onlineEssenceSequences,
    onlineEssenceUpdatedAt,
    messagesTabActive,
    setTimeout,
  ]);
  const selectedGroupId =
    isGroup && /^[1-9]\d*$/.test(selectedUid) && Number.isSafeInteger(Number(selectedUid))
      ? Number(selectedUid)
      : 0;
  const todoBinding = pinSession.binding;
  const todoHistoryKey =
    todoBinding && selectedGroupId > 0
      ? groupTodoHistoryKey(
          todoBinding.expectedAccountUin,
          todoBinding.expectedAccountConfigId,
          selectedGroupId,
        )
      : '';
  const [todoHistoryRevision, setTodoHistoryRevision] = useState(0);
  useEffect(() => {
    if (!todoHistoryKey) return;
    const refresh = () => setTodoHistoryRevision((n) => n + 1);
    const stopAccount = subscribeAccountRecords(refresh);
    window.addEventListener(GROUP_TODO_HISTORY_CHANGED, refresh);
    return () => {
      stopAccount();
      window.removeEventListener(GROUP_TODO_HISTORY_CHANGED, refresh);
    };
  }, [todoHistoryKey]);
  const groupTodoLocalActivity = useQQReadActivity(
    Boolean(groupExtrasReady && todoBinding && selectedGroupId > 0),
    { onlineOnly: false },
  );
  const groupTodoOnlineActivity = useQQReadActivity(
    Boolean(groupExtrasReady && todoBinding && selectedGroupId > 0 && pinSession.available),
  );
  const groupTodoInput = useMemo(
    () => ({
      expectedAccountUin: todoBinding?.expectedAccountUin ?? '',
      expectedAccountConfigId: todoBinding?.expectedAccountConfigId ?? '',
      groupId: selectedGroupId,
    }),
    [todoBinding, selectedGroupId],
  );
  const groupLocalTodos = trpc.account.qqActions.todoLocalList.useQuery(groupTodoInput, {
    enabled: groupTodoLocalActivity.enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  const groupOnlineTodos = trpc.account.qqActions.todoList.useQuery(groupTodoInput, {
    enabled: groupTodoOnlineActivity.enabled,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const groupTodoStatesMap = useMemo(() => {
    if (!todoHistoryKey) return undefined;
    void todoHistoryRevision;
    const completed = readGroupTodoHistory(todoHistoryKey);
    const merged = mergeGroupTodoHistory(
      mergeGroupTodoSources(groupLocalTodos.data ?? [], groupOnlineTodos.data ?? []),
      completed,
    );
    const states = groupTodoStates(merged);
    return Object.keys(states).length > 0 ? states : undefined;
  }, [todoHistoryKey, todoHistoryRevision, groupLocalTodos.data, groupOnlineTodos.data]);
  const groupLevelInfo = trpc.account.getGroupMemberLevelInfo.useQuery(
    { groupCode: selectedUid },
    { enabled: groupExtrasReady },
  );
  const groupExt = trpc.account.getGroupExt.useQuery(
    { groupCode: selectedUid },
    { enabled: groupExtrasReady },
  );
  // 「已退群成员」：与群公告 / 群精华同一层 —— 灯箱打开时才查本地 group_member3
  // （64016=1），一次拉一页就够，不碰协议。
  const groupLeftMembers = trpc.account.listGroupLeftMembers.useQuery(
    { groupCode: groupLeftMembersDialog?.groupCode ?? '', limit: 200 },
    { enabled: Boolean(groupLeftMembersDialog) },
  );
  const groupLeftMemberRows = useMemo<GroupLeftMemberRow[]>(
    () =>
      (
        (groupLeftMembers.data ?? []) as Array<{
          uid: string;
          uin: string;
          card: string;
          nick: string;
        }>
      ).map((member) => ({
        id: member.uid,
        displayName: displayGroupMemberName(
          member.card,
          profileByUid.get(member.uid)?.remark,
          member.nick || profileByUid.get(member.uid)?.nick,
          member.uin || member.uid || 'Member',
        ),
        identity: member.uin && member.uin !== '0' ? member.uin : member.uid,
        avatarUrl: avatarFromUin(member.uin),
      })),
    [groupLeftMembers.data, profileByUid],
  );
  const [rosterGroup, setRosterGroup] = useState<string | null>(null);
  const onGroupMemberDemand = useCallback((group: string, active: boolean) => {
    setRosterGroup((previous) => (active ? group : previous === group ? null : previous));
  }, []);
  const groupMembersEnabled = Boolean(
    pinSession.binding && groupExtrasReady && messagesTabActive && rosterGroup === selectedUid,
  );
  const groupMembers = useInfiniteQuery({
    ...groupMemberPagesOptions(messageScope, isGroup ? selectedUid : '', (offset, limit) =>
      client.account.listGroupMembers.query({
        ...pinSession.binding,
        groupCode: selectedUid,
        limit,
        offset,
      }),
    ),
    enabled: groupMembersEnabled,
  });
  const selectedGroupMemberWires = useMemo(
    () => mergeMessageMembers<GroupMemberWire>([], groupMembers.data?.pages.flat() ?? []),
    [groupMembers.data],
  );
  const selectedMemberIdentities = useMemo(
    () => new Set(selectedGroupMemberWires.flatMap((member) => [member.uid, member.uin])),
    [selectedGroupMemberWires],
  );
  const selectedGroupMembersLoading =
    groupMembers.isInitialLoading || groupMembers.isFetchingNextPage;
  const selectedGroupMembersError = groupMembers.isError
    ? groupMembers.error instanceof Error
      ? groupMembers.error.message
      : String(groupMembers.error)
    : groupMembers.data?.pages[0]?.length === 0
      ? '数据库中没有该群的成员信息'
      : null;
  const groupInfoRevision = groupFileRevision + (groupInfoRevisions.get(selectedUid) ?? 0);
  const deletedGroup =
    deletedConv?.type === 'group' ? deletedConv.group.identityValue || deletedConv.id : '';
  const recalledGroup =
    recalledConv?.type === 'group' ? recalledConv.group.identityValue || recalledConv.id : '';
  const recordsGroup =
    chatRecordsTarget?.scope === messageScope && chatRecordsTarget.hit.source === 'group'
      ? chatRecordsTarget.hit.targetUid
      : '';
  useEffect(() => {
    setSenderMemberPages((current) =>
      rememberSenderMemberPages(current, isGroup ? selectedUid : '', selectedGroupMemberWires, [
        deletedGroup,
        recalledGroup,
        recordsGroup,
      ]),
    );
  }, [isGroup, selectedUid, selectedGroupMemberWires, deletedGroup, recalledGroup, recordsGroup]);
  const deletedGroupRevision = groupFileRevision + (groupInfoRevisions.get(deletedGroup) ?? 0);
  const recalledGroupRevision = groupFileRevision + (groupInfoRevisions.get(recalledGroup) ?? 0);
  const groupRefreshTargets = useStableCallback(() => ({
    chatGroups: [messagesTabActive && isGroup ? selectedUid : '', deletedGroup, recalledGroup],
    visibleConversationIds,
  }));
  useEffect(() => {
    const binding = messageBindingRef.current;
    if (!messageScope || !binding) return;
    const queries = groupInfoQueries(queryClient, messageScope, binding);
    const invitationGroups = new Set<string>();
    const changedGroups = new Set<string>();
    const detailChangedGroups = new Set<string>();
    let fileChanged = false;
    let directoryChanged = false;
    const detailRefresh = createUnreadRefresh(async () => {
      if (messageScopeRef.current !== messageScope) return true;
      const codes = [...detailChangedGroups];
      detailChangedGroups.clear();
      await Promise.all([
        utils.account.listAllGroups.invalidate(),
        codes.length ? refreshRecentTargets(codes) : undefined,
      ]);
      return true;
    }, 500);
    const reconcile = createUnreadRefresh(async () => {
      if (messageScopeRef.current !== messageScope) return true;
      if (directoryChanged) {
        directoryChanged = false;
        groupMemberLookup.invalidate();
        invalidateCachedMembers();
        invalidatePreviewMembers();
        setGroupFileRevision((revision) => revision + 1);
        setGroupPreviewRevision((revision) => revision + 1);
        await queries.staleInactive();
      }
      await utils.account.listAllGroups.invalidate();
      return true;
    }, GROUP_MEMBER_PREVIEW_REFRESH_MS);
    const refresh = createUnreadRefresh(async () => {
      if (messageScopeRef.current !== messageScope) return true;
      const { chatGroups, visibleConversationIds } = groupRefreshTargets();
      const groups = new Set(changedGroups);
      changedGroups.clear();
      if (fileChanged) {
        for (const group of queries.activeGroups()) groups.add(group);
        for (const group of chatGroups) if (group) groups.add(group);
        fileChanged = false;
      }
      if (!groups.size && !invitationGroups.size) return true;
      for (const group of groups) {
        groupMemberLookup.invalidate(group);
        invalidateCachedMembers(group);
        invalidatePreviewMembers(group);
      }
      const changedChats = chatGroups.filter((group) => groups.has(group));
      if (changedChats.length) {
        setGroupInfoRevisions((current) => {
          const next = new Map(current);
          for (const group of new Set(changedChats)) {
            next.delete(group);
            next.set(group, (current.get(group) ?? 0) + 1);
          }
          while (next.size > 256) next.delete(next.keys().next().value!);
          return next;
        });
      }
      if (visibleConversationIds.some((group) => groups.has(group)))
        setGroupPreviewRevision((revision) => revision + 1);
      const invitations = new Set(invitationGroups);
      invitationGroups.clear();
      await queries.refresh(groups, invitations);
      return true;
    }, 1000);
    const sub = client.account.onGroupInfoChanged.subscribe(binding, {
      onData(change) {
        if (messageScopeRef.current !== messageScope) return;
        const isInvitationEvent = change.invitationGroups !== undefined;
        if (change.invitationGroups?.length) {
          for (const group of change.invitationGroups) invitationGroups.add(group);
        }
        if (change.groupCode) {
          changedGroups.add(change.groupCode);
          detailChangedGroups.add(change.groupCode);
          attemptedGroupNames.current.delete(change.groupCode);
          detailRefresh.request();
        } else if (!isInvitationEvent) {
          // QQ 文件事件缺少群号，优先校准打开的群，目录与未打开群留到低频对账。
          fileChanged = true;
          if (change.directory !== false) directoryChanged = true;
        }
        if (change.groupCode || change.invitationGroups?.length || !isInvitationEvent)
          refresh.request();
        if (change.directory !== false && (change.groupCode || !isInvitationEvent))
          reconcile.request();
      },
      onError(error) {
        console.error('[group-members] 群资料变更订阅失败', error);
      },
    });
    const profileSub = client.account.onProfileInfoChanged.subscribe(binding, {
      onData(change) {
        if (messageScopeRef.current !== messageScope || !change.uids.length) return;
        void refreshProfileCacheRef.current?.(change.uids);
        refreshRecentTargets(change.uids);
        void utils.account.listProfiles.invalidate();
        if (selfUidRef.current && change.uids.includes(selfUidRef.current)) {
          void utils.account.getSelfProfile.invalidate();
        }
        for (const id of change.uids) {
          void queryClient.invalidateQueries({
            queryKey: [
              'contact-profile',
              binding.expectedAccountUin,
              binding.expectedAccountConfigId,
              id,
            ],
          });
        }
      },
      onError(error) {
        console.error('[profile] 资料变更订阅失败', error);
      },
    });
    return () => {
      detailRefresh.dispose();
      refresh.dispose();
      reconcile.dispose();
      sub.unsubscribe();
      profileSub.unsubscribe();
    };
  }, [
    messageScope,
    queryClient,
    utils,
    invalidateCachedMembers,
    invalidatePreviewMembers,
    groupMemberLookup,
    groupRefreshTargets,
    messageBindingRef,
    messageScopeRef,
    attemptedGroupNames,
    refreshRecentTargets,
  ]);

  const peerUpdateSource = useRef(noticeAccountKey);
  peerUpdateSource.current = noticeAccountKey;
  const memberReadbackVersions = useRef(new Map<string, number>());
  useEffect(
    () =>
      subscribeQQPeerUpdates(async ({ binding, target }) => {
        const source = `${binding.expectedAccountUin}:${binding.expectedAccountConfigId}`;
        const current = () => peerUpdateSource.current === source;
        if (!current()) return;
        if (target.kind === 'profile') {
          await refreshProfileCache([target.uid], current, async (uids) => {
            const rows = await client.account.qqWrite.profileDetails.query({ ...binding, uids });
            const confirmedRemark = target.confirmedRemark;
            if (confirmedRemark === undefined) return rows;
            return rows.map((row) =>
              row.uid === target.uid ? { ...row, remark: confirmedRemark } : row,
            );
          });
          return;
        }
        if (target.kind === 'group') {
          if (target.field && target.value !== undefined) {
            const fieldKey = target.field === 'name' ? 'groupName' : 'remark';
            utils.account.listAllGroups.setData({ limit: 2000 }, (previous) =>
              previous?.map((row) =>
                row.groupCode === target.groupCode ? { ...row, [fieldKey]: target.value! } : row,
              ),
            );
            setVisibleGroupNames((previous) => {
              const cached = utils.account.listAllGroups
                .getData({ limit: 2000 })
                ?.find((row) => row.groupCode === target.groupCode);
              if (!cached) {
                if (!(target.groupCode in previous)) return previous;
                const next = { ...previous };
                delete next[target.groupCode];
                return next;
              }
              const nextLabel = displayGroupName({
                groupName: target.field === 'name' ? target.value : cached.groupName,
                remark: target.field === 'remark' ? target.value : cached.remark,
              });
              if (!nextLabel) {
                if (!(target.groupCode in previous)) return previous;
                const next = { ...previous };
                delete next[target.groupCode];
                return next;
              }
              if (previous[target.groupCode] === nextLabel) return previous;
              return { ...previous, [target.groupCode]: nextLabel };
            });
          }
          attemptedGroupNames.current.delete(target.groupCode);
          refreshRecentTargets([target.groupCode]);
          void utils.account.listAllGroups.invalidate();
          return;
        }
        const key = `${source}:${target.groupCode}:${target.uid}`;
        const version = (memberReadbackVersions.current.get(key) ?? 0) + 1;
        memberReadbackVersions.current.set(key, version);
        const member = await client.account.qqWrite.memberDetails.query({
          ...binding,
          groupId: Number(target.groupCode),
          uid: target.uid,
        });
        const queryKey = groupMemberPagesKey(
          JSON.stringify([binding.expectedAccountUin, binding.expectedAccountConfigId]),
          target.groupCode,
        );
        if (!member || !current() || version !== memberReadbackVersions.current.get(key)) return;
        const filters = { queryKey, exact: true };
        const wasFetching = queryClient.isFetching(filters) > 0;
        if (wasFetching) await queryClient.cancelQueries(filters);
        if (!current() || version !== memberReadbackVersions.current.get(key)) return;
        const needsRefetch = wasFetching || queryClient.getQueryState(queryKey)?.isInvalidated;
        const rows = [member];
        queryClient.setQueryData<InfiniteData<GroupMemberWire[]>>(
          queryKey,
          (previous) =>
            previous && {
              ...previous,
              pages: previous.pages.map((page) => replaceLoadedMembers(page, rows)),
            },
        );
        updateCachedMembers(target.groupCode, rows);
        updatePreviewMembers(target.groupCode, rows);
        void queryClient.invalidateQueries({
          queryKey: ['group-member-roster', source, target.groupCode],
        });
        if (needsRefetch) void queryClient.invalidateQueries(filters, { cancelRefetch: false });
      }),
    [
      queryClient,
      refreshProfileCache,
      updateCachedMembers,
      updatePreviewMembers,
      utils,
      setVisibleGroupNames,
      attemptedGroupNames,
      refreshRecentTargets,
    ],
  );

  const watchedProfileUidsKey = useMemo(() => {
    const uids = new Set<string>();
    if (selectedUid && /^u_[A-Za-z0-9_-]+$/.test(selectedUid)) uids.add(selectedUid);
    for (const id of visibleConversationIds) {
      if (/^u_[A-Za-z0-9_-]+$/.test(id)) uids.add(id);
      if (uids.size >= 512) break;
    }
    return [...uids].sort().join(',');
  }, [selectedUid, visibleConversationIds]);
  useEffect(() => {
    const binding = messageBindingRef.current;
    if (!binding || !messageScope) return;
    const uids = watchedProfileUidsKey ? watchedProfileUidsKey.split(',') : [];
    const timer = setTimeout(() => {
      if (messageScopeRef.current !== messageScope) return;
      void client.account.setWatchedProfileUids.mutate({ ...binding, uids }).catch(() => {});
    }, 500);
    return () => clearTimeout(timer);
  }, [watchedProfileUidsKey, messageScope, messageBindingRef, messageScopeRef]);

  const {
    fetchNextPage: fetchMoreGroupMembers,
    hasNextPage,
    isFetching: groupMembersFetching,
  } = groupMembers;
  const requestMoreGroupMembers = useCallback((): void => {
    if (groupMembersEnabled && hasNextPage && !groupMembersFetching && !selectedGroupMembersError)
      void fetchMoreGroupMembers({ cancelRefetch: false });
  }, [
    fetchMoreGroupMembers,
    groupMembersEnabled,
    groupMembersFetching,
    hasNextPage,
    selectedGroupMembersError,
  ]);

  // 成员 wire → 模板层 GroupMember 的映射。群主 / 等级配置 / bot 名单只有上层有，
  // 所以搜索结果也得走这里 —— 群资料面板的搜索命中与成员分页共用一份渲染形状。
  //
  // 群主 / 等级配置只对「当前打开的群」有数据：给别的群建映射时不能借用，否则会把
  // 当前群的群主身份套到另一个群的人头上。
  const mapGroupMemberForGroup = useCallback(
    (m: GroupMemberWire, groupCode: string): GroupMember =>
      groupMemberWireToMember(m, {
        ownerUid: groupCode === selectedUid ? groupDetail.data?.ownerUid : undefined,
        levelConfigs: groupCode === selectedUid ? (groupLevelInfo.data?.levelConfigs ?? []) : [],
        botUids,
        profileByUid,
      }),
    [selectedUid, groupDetail.data, groupLevelInfo.data, botUids, profileByUid],
  );
  const mapGroupMemberWire = useCallback(
    (m: GroupMemberWire): GroupMember => mapGroupMemberForGroup(m, selectedUid),
    [mapGroupMemberForGroup, selectedUid],
  );

  const messageElementTarget = isGroup || isDirect ? convFetchKey(selectedConversation) : null;
  const interactionTailTarget = anchoredToLatest && messagesTabActive ? messageElementTarget : null;
  const unsequencedInteractions = useUnsequencedInteractionRows(
    pinSession.binding,
    interactionTailTarget,
    interactionTailTarget
      ? interactionBadges.byConversation.get(
          `${interactionTailTarget.kind}:${interactionTailTarget.conv}`,
        )
      : undefined,
  );
  const messageElementPatches = useMessageElementPatches(
    loaded,
    messageElementTarget?.kind,
    messageElementTarget?.conv,
    pinSession.binding,
    messageWindow.loadedWindow.key === selectedMessageWindowKey &&
      messagesTabActive &&
      sendAccess.data?.qqOnline === true &&
      sendAccess.data.attachEnabled &&
      sendAccess.data.ssoReady === true,
  );
  const historicalNameTarget =
    messageElementTarget &&
    !selectedConversation?.generated &&
    !isDatalineUid(messageElementTarget.conv)
      ? messageElementTarget
      : null;
  const showHistoricalNames = useShowHistoricalNames(
    historicalNameTarget
      ? conversationDisplayKey(historicalNameTarget.kind, historicalNameTarget.conv)
      : undefined,
  );
  const showEmptyMessages = usePreferenceValue('showEmptyMessages');
  const showReactionEvents = usePreferenceValue('showReactionEvents');
  const showInputStatusEvents = usePreferenceValue('showInputStatusEvents');
  const [liveReactionEvents, setLiveReactionEvents] = useState<ReactionEventWire[]>([]);
  const [liveInputStatusEvents, setLiveInputStatusEvents] = useState<InputStatusEventWire[]>([]);
  const [inputStatusNow, setInputStatusNow] = useState(() => Date.now());
  useEffect(() => {
    setLiveReactionEvents([]);
    setLiveInputStatusEvents([]);
  }, [messageScope, selectedUid]);
  const prevShowEmptyMessagesRef = useRef(showEmptyMessages);
  useEffect(() => {
    if (prevShowEmptyMessagesRef.current === showEmptyMessages) return;
    prevShowEmptyMessagesRef.current = showEmptyMessages;
    if (isGroup && selectedUid) void refreshWindow();
  }, [showEmptyMessages, isGroup, selectedUid, refreshWindow]);
  const withRecordedSenderName = useRecordedSenderNameProjection(
    showHistoricalNames &&
      messagesTabActive &&
      messageWindow.loadedWindow.key === selectedMessageWindowKey
      ? historicalNameTarget
      : null,
    pinSession.binding,
    loaded,
  );
  const includeReplySnapshotNames = showHistoricalNames && isGroup;
  const attemptedReplyNames = useMemo(
    () => (includeReplySnapshotNames ? new WeakSet<MessageWire>() : undefined),
    [includeReplySnapshotNames, selectedUid, messageScope],
  );
  // 原行负责定位、撤回和对账，补拉只提供正文。窗口刷新也能继续使用已补回的元素。
  const loadedMessageWires = useMemo(() => {
    const wires = mergeUnsequencedInteractionRows(
      loaded.map((row) => {
        const base = replyMediaRows.get(row) ?? row;
        const patch = messageElementPatches[row.msgId];
        if (!patch || !messageFallbackKind(row)) return base;
        return { ...base, elements: patch.elements, sourceFormat: patch.sourceFormat };
      }),
      unsequencedInteractions,
    );
    return withRecordedSenderName ? wires.map(withRecordedSenderName) : wires;
  }, [
    loaded,
    replyMediaRows,
    replyMediaRevision,
    messageElementPatches,
    unsequencedInteractions,
    withRecordedSenderName,
  ]);
  const messageReplyIndex = useMemo(
    () => createReplyPreviewIndex(loadedMessageWires),
    [loadedMessageWires],
  );
  const currentResolvedMembers = missingMembers[selectedUid];
  const currentGroupMembers = useMemo(() => {
    if (selectedConversation?.type !== 'group') return [];

    const allMemberWires = [...selectedGroupMemberWires];
    const knownUids = new Set(allMemberWires.map((member) => member.uid));
    // Merge in only THIS group's on-demand-resolved senders.
    const groupMissing = currentResolvedMembers ?? {};
    Object.values(groupMissing).forEach((m) => {
      if (!knownUids.has(m.uid)) {
        knownUids.add(m.uid);
        allMemberWires.push(m);
      }
    });

    // uid / uin 为空的成员是无效行（群成员表里可能有这种占位），不进成员列表 /
    // 成员表 —— 它们解析不出人，只会多出一行空白；uin 为空 / `'0'` 时展示只能退
    // 回 uid，同样没有意义。
    const mapped: GroupMember[] = allMemberWires
      .map(mapGroupMemberWire)
      .filter(
        (member) =>
          String(member.id ?? '').trim() !== '' &&
          String(member.uin ?? '').trim() !== '' &&
          member.uin !== '0',
      );

    return mapped.sort((a, b) => {
      const roleScore = { owner: 0, admin: 1, member: 2 };
      return roleScore[a.role] - roleScore[b.role];
    });
  }, [
    selectedConversation?.type,
    selectedGroupMemberWires,
    currentResolvedMembers,
    mapGroupMemberWire,
  ]);

  const messageGroupMembers = useMemo(() => {
    const members = new Map(
      mergeMessageMembers(
        senderMemberPages.get(selectedUid) ?? [],
        Object.values(currentResolvedMembers ?? {}),
      ).map((wire) => {
        const member = mapGroupMemberWire(wire);
        return [member.id, member] as const;
      }),
    );
    for (const member of currentGroupMembers) members.set(member.id, member);
    return members;
  }, [
    senderMemberPages,
    currentResolvedMembers,
    selectedUid,
    mapGroupMemberWire,
    currentGroupMembers,
  ]);

  // Resolve message senders / gray-tip targets that fall outside the loaded
  // member page. Messages render immediately with the uin fallback; the real
  // card/nick is batched in by useGroupMemberResolver without blocking. Dedup
  // (known page + already-attempted) lives in the resolver. Older records can
  // identify their sender by QQ number only.
  useEffect(() => {
    if (!selectedUid || !isGroup) return;
    const groupCode = selectedUid;
    const referencedUids = [
      user.uid ?? '',
      ...loaded.map((m) => (isForwardSupplementSenderProtected(m) ? '' : m.senderUid)),
      // Gray-tip payloads reference members by uid inside their element bodies
      // (poke/invite XML, mute info) — resolve those too, not just senders.
      ...loaded.flatMap((m) => extractGrayTipUids(m.elements)),
    ];
    resolveMembers(
      groupCode,
      [...referencedUids, ...senderUinsWithoutUid(loaded), user.uid ? '' : user.identityValue],
      selectedMemberIdentities,
      () => selectionRef.current?.id === groupCode,
    );
    resolveProfiles(referencedUids);
  }, [
    loaded,
    selectedUid,
    isGroup,
    selectedMemberIdentities,
    resolveMembers,
    resolveProfiles,
    user.uid,
    user.identityValue,
    groupInfoRevision,
    selectionRef,
  ]);

  // 「删除列表」/「撤回列表」里的发送者同样可能落在已加载成员分页之外（甚至已退群），
  // 上面的 effect 只喂了聊天窗口，看不到这两个面板的数据 —— 不补的话气泡昵称会退化成
  // QQ 号。而且这两个面板可以从防撤回面板/会话菜单打开**非当前会话**的群，所以群号
  // 必须取面板自己的会话，不能复用 selectedUid。
  useEffect(() => {
    const panels = [
      { conv: deletedConv, rows: deletedWires },
      { conv: recalledConv, rows: recalledWires },
    ];
    for (const { conv, rows } of panels) {
      if (conv?.type !== 'group' || rows.length === 0) continue;
      const groupCode = conv.group.identityValue || conv.id;
      if (!groupCode) continue;
      // 当前群的成员分页是权威的「已知」集合；别的群没有分页，交给 resolver 的
      // attempted 去重（重复调用不会重复请求）。
      const known: ReadonlySet<string> =
        groupCode === selectedUid ? selectedMemberIdentities : new Set();
      const uids = rows.flatMap((m) => [
        m.senderUid,
        // 撤回者是管理员时不是消息发送者，但卡片头要显示他的名字。
        m.recall?.revokeUid ?? '',
        ...extractGrayTipUids(m.elements),
      ]);
      resolveMembers(
        groupCode,
        [...uids, ...senderUinsWithoutUid(rows)],
        known,
        // 回填进的是 `missingMembers[groupCode]`，按群隔离；面板中途关掉也照样收下，
        // 下次再打开就是现成的（丢弃反而会因 attempted 已记录而永不重试）。
        () => true,
      );
      // 群名片里没有的昵称 / 备注由 profile 缓存兜底（同灰条 / 成员列表）。
      resolveProfiles(uids);
    }
  }, [
    deletedConv,
    deletedWires,
    recalledConv,
    recalledWires,
    selectedUid,
    selectedMemberIdentities,
    deletedGroupRevision,
    recalledGroupRevision,
    resolveMembers,
    resolveProfiles,
  ]);

  // 桌面与 Web 都只补可见行；完整资料目录另行分批读取。
  useEffect(() => {
    let disposed = false;
    let cancel: (() => void) | undefined;
    let offset = 0;
    if (!profileContactRows.length) return;
    const resolveBatch = () => {
      if (disposed) return;
      if (initialMessagesPendingRef.current || document.visibilityState === 'hidden') {
        cancel = scheduleBackgroundLoad(resolveBatch, 500);
        return;
      }
      const batch = profileContactRows.slice(offset, offset + 30);
      const { uids, groups } = conversationProfileTargets(batch);
      for (const [code, ids] of groups)
        resolvePreviewMembers(code, ids, new Set(), () => !disposed);
      resolveProfiles(uids);
      offset += batch.length;
      if (offset < profileContactRows.length) cancel = scheduleBackgroundLoad(resolveBatch);
    };
    cancel = scheduleBackgroundLoad(resolveBatch, 100);
    return () => {
      disposed = true;
      cancel?.();
    };
  }, [profileContactRows, groupPreviewRevision, resolvePreviewMembers, resolveProfiles]);

  useEffect(() => {
    const binding = messageBindingRef.current;
    if (!IS_WEB || !binding) return;
    const source = messageScope;
    const missing = profileContactRows.filter(
      (contact) =>
        chatTypeKind(contact.chatType) === 'group' &&
        /^\d+$/.test(contact.targetUid) &&
        !contact.targetDisplayName &&
        !contact.targetRemark &&
        !groupNameByCode.get(contact.targetUid),
    );
    if (!missing.length) return;
    let disposed = false;
    let cancel: () => void;
    const resolveNames = () => {
      if (disposed || messageScopeRef.current !== source) return;
      if (initialMessagesPendingRef.current || document.visibilityState === 'hidden') {
        cancel = scheduleBackgroundLoad(resolveNames, 500);
        return;
      }
      void (async () => {
        for (const contact of missing) {
          if (disposed || messageScopeRef.current !== source) return;
          const code = contact.targetUid;
          if (attemptedGroupNames.current.has(code)) continue;
          attemptedGroupNames.current.add(code);
          try {
            const detail = await utils.account.getGroupDetail.fetch(
              { ...binding, groupCode: code },
              { staleTime: 60_000 },
            );
            if (messageScopeRef.current !== source) return;
            const label = detail ? displayGroupName(detail) : '';
            if (label) setVisibleGroupNames((previous) => ({ ...previous, [code]: label }));
          } catch {
            attemptedGroupNames.current.delete(code);
          }
        }
      })();
    };
    cancel = scheduleBackgroundLoad(resolveNames, 100);
    return () => {
      disposed = true;
      cancel();
    };
  }, [
    profileContactRows,
    groupNameByCode,
    messageScope,
    utils,
    messageBindingRef,
    messageScopeRef,
    setVisibleGroupNames,
    attemptedGroupNames,
  ]);

  useEffect(() => {
    if (!profiles.isFetched) return;
    const uids: string[] = [];
    for (const buddy of effectiveBuddies.buddies ?? []) uids.push(buddy.uid);
    for (const request of mergedBuddyRequests) uids.push(request.peerUid);
    for (const notify of (groupNotifies.data ?? []) as GroupNotifyWire[]) {
      if (notify.operatedUid) uids.push(notify.operatedUid);
      if (notify.operatorUid) uids.push(notify.operatorUid);
    }
    // 隐藏会话没有 QQ 预置的显示名列，靠 profile 缓存补昵称/头像（同 buddy 列表）。
    for (const hidden of (hiddenSessions.data ?? []) as HiddenSessionWire[]) {
      if (hidden.resolvable && chatTypeKind(hidden.chatType) === 'direct')
        uids.push(hidden.targetUid);
    }
    // 删除会话同样需要 profile 缓存补昵称/头像。
    for (const deleted of (deletedSessions.data ?? []) as DeletedSessionWire[]) {
      if (deleted.resolvable && (deleted.chatType === 1 || deleted.chatType === 10))
        uids.push(deleted.targetUid);
    }
    resolveProfiles(uids);
  }, [
    effectiveBuddies.buddies,
    mergedBuddyRequests,
    groupNotifies.data,
    hiddenSessions.data,
    deletedSessions.data,
    resolveProfiles,
    directoryReady,
    profiles.isFetched,
  ]);

  const loadSelectionMessages: LoadSelectionMessages = useCallback(
    async (request, onPage, signal) => {
      const binding = messageBindingRef.current,
        scope = messageScopeRef.current;
      if (!binding || !scope) throw new Error('账号或数据源尚未就绪');
      const check = () => {
        signal.throwIfAborted();
        if (messageScopeRef.current !== scope) throw new Error('账号或数据源已切换');
      };
      const { kind, conv } = convFetchKey(request.conversation);
      const start = BigInt(request.startSeq),
        end = BigInt(request.endSeq);
      if (start <= 0n || end < start) throw new Error('消息范围无效');
      const apply = (page: MessageWire[]) => {
        check();
        const members =
          request.conversation.type === 'group'
            ? new Map(request.conversation.members.map((member) => [member.id, member]))
            : undefined;
        const lookupByUin = members ? createMemberUinLookup(members) : undefined;
        const rows = page.filter((row) => BigInt(row.msgSeq) >= start && BigInt(row.msgSeq) <= end);
        onPage(
          rows.map((row) =>
            messageToTemplate(
              row,
              request.conversation,
              user,
              members,
              botUids,
              undefined,
              profileByUid,
              lookupByUin,
            ),
          ),
        );
        if (selectionRef.current?.id !== request.conversation.id) return;
        setLoaded((current) => {
          if (
            messageScopeRef.current !== scope ||
            selectionRef.current?.id !== request.conversation.id
          )
            return current;
          const low = current.find((row) => /^[1-9]\d*$/.test(row.msgSeq))?.msgSeq;
          const high = current.findLast((row) => /^[1-9]\d*$/.test(row.msgSeq))?.msgSeq;
          if (!low || !high) return current;
          const visible = rows.filter(
            (row) => BigInt(row.msgSeq) >= BigInt(low) && BigInt(row.msgSeq) <= BigInt(high),
          );
          if (!visible.length) return current;
          if (request.mode === 'roaming') return mergeRoamingTimeline(kind, current, visible);
          const native = new Map(
            current.filter((row) => row.source !== 'roaming').map((row) => [row.msgId, row]),
          );
          for (const row of visible) native.set(row.msgId, row);
          return mergeRoamingTimeline(
            kind,
            [...native.values()],
            current.filter((row) => row.source === 'roaming'),
          );
        });
      };
      if (request.mode === 'local') {
        let afterSeq: string | undefined;
        for (;;) {
          check();
          const page = await client.account.readSelectionRange.query({
            ...binding,
            kind,
            conv,
            startSeq: request.startSeq,
            endSeq: request.endSeq,
            afterSeq,
            limit: 200,
          });
          check();
          apply(page.items.map(toMessageWire));
          if (page.nextSeq === null) break;
          if (BigInt(page.nextSeq) <= BigInt(afterSeq ?? start - 1n))
            throw new Error('消息范围分页未前进');
          afterSeq = page.nextSeq;
        }
      } else {
        if (end > 0xffffffffn) throw new Error('该序号超出现有漫游协议可读取的范围');
        let cursor = Number(start);
        while (cursor <= Number(end)) {
          check();
          const page = await client.account.fetchGapMessages.query({
            ...binding,
            kind,
            conv,
            startSeq: cursor,
            endSeq: Number(end),
          });
          check();
          if (!page.ok) throw new Error(page.message);
          if (kind === 'c2c' && page.messages.some((row) => !row.ntSeqVerified))
            throw new Error('漫游记录缺少已确认的 NT 序号，不能混入当前选区');
          apply(
            page.messages.map((row) => ({ ...toMessageWire(row), source: 'roaming' as const })),
          );
          if (page.nextStartSeq === null) break;
          if (page.nextStartSeq <= cursor) throw new Error('漫游分页未前进');
          cursor = page.nextStartSeq;
        }
      }
    },
    [
      convFetchKey,
      user,
      botUids,
      profileByUid,
      setLoaded,
      messageBindingRef,
      messageScopeRef,
      selectionRef,
    ],
  );

  const outgoingEchoes = useMemo(() => {
    if (
      !selectedConversation ||
      ![...optimisticMessages, ...optimisticArks, ...optimisticForwards].some(
        (item) => item.convId === selectedConversation.id && item.state !== 'failed',
      )
    )
      return new Map<string, never>();
    return matchOutgoingEchoes({
      convId: selectedConversation.id,
      direct: selectedConversation.type === 'direct',
      rows: loadedMessageWires.filter(
        (wire) => isRenderableMessage(wire) && isMineMessage(wire, selectedConversation, user),
      ),
      messages: optimisticMessages,
      arks: optimisticArks,
      forwards: optimisticForwards,
      aliases: outgoingEchoAliases,
    });
  }, [
    optimisticForwards,
    optimisticArks,
    optimisticMessages,
    loadedMessageWires,
    selectedConversation,
    user,
    outgoingEchoAliases,
  ]);
  const outgoingEchoIds = useMemo(
    () => new Map([...outgoingEchoes].map(([id, { row }]) => [timelineRowKey(row), id])),
    [outgoingEchoes],
  );
  const pendingPictureEchoes = useMemo(() => {
    const previews = new Map<string, SentPicturePreviews['urls']>();
    for (const item of optimisticMessages) {
      if (!outgoingEchoes.has(item.id)) continue;
      const picture = outgoingPicturePreviews(item.elements);
      if (picture) previews.set(item.id, picture.urls);
    }
    return previews;
  }, [optimisticMessages, outgoingEchoes]);

  const templateContext = messageTemplateContext(selectedConversation);
  const sentPictureEchoes = useMemo(() => {
    const byId = new Map<string, SentPicturePreviews['urls']>();
    if (!selectedConversation) return byId;
    const outgoing = new Map(
      sentPicturePreviews
        .filter((item) => item.convId === selectedConversation.id)
        .map((item) => [item.cid, item]),
    );
    if (!outgoing.size) return byId;
    for (const wire of loadedMessageWires) {
      const item = outgoing.get(wire.msgRandom ?? '');
      if (
        !item ||
        wire.recall ||
        wire.deletedKind ||
        !isMineMessage(wire, selectedConversation, user)
      )
        continue;
      byId.set(timelineRowKey(wire), item.urls);
    }
    return byId;
  }, [loadedMessageWires, sentPicturePreviews, selectedConversation, user]);
  const messageTemplateCache = useMemo(
    () => new WeakMap<MessageWire, { message: Message; identityRevision: symbol }>(),
    [templateContext, user],
  );
  // 资料批次更新只校准身份字段，不丢弃未变化正文的转换结果，也不持有旧资料 Map。
  const messageIdentityRevision = useMemo(
    () => Symbol(),
    [messageGroupMembers, botUids, profileByUid],
  );
  // 恢复缓存窗口时不会再切换 loading，补查前就要初始化本次会话的读取范围。
  useMessageReadSelection(messageWindow, { selectedUid, isDirect, isGroup });
  const transferWires = usePendingTransfers(
    loadedMessageWires,
    messagesTabActive && isDirect && !messagesLoading ? selectedUid : undefined,
    messageScope,
    messageBindingRef,
    selectionRef,
    hasOlder,
    anchoredToLatest,
  );
  const displayWires = useMemo(
    () => (isDirect ? withWindowDevices(transferWires, selectedUid) : transferWires),
    [isDirect, selectedUid, transferWires],
  );
  const reactionRange = useMemo(
    () =>
      showReactionEvents && isGroup ? reactionTimeWindow(displayWires, anchoredToLatest) : null,
    [showReactionEvents, isGroup, displayWires, anchoredToLatest],
  );
  const isDirectPeer = isDirect && selectedUid.startsWith('u_');
  const inputStatusRange = useMemo(
    () =>
      showInputStatusEvents !== 'off' && isDirectPeer
        ? inputStatusTimeWindow(displayWires, anchoredToLatest, hasOlder)
        : null,
    [showInputStatusEvents, isDirectPeer, displayWires, anchoredToLatest, hasOlder],
  );
  const inputStatusEventsQuery = trpc.account.inputStatus.listInRange.useQuery(
    {
      expectedAccountUin: pinSession.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: pinSession.binding?.expectedAccountConfigId ?? '',
      uid: selectedUid,
      minTime: inputStatusRange?.minTime ?? 0,
      maxTime: inputStatusRange?.maxTime ?? 0,
    },
    {
      enabled: Boolean(
        showInputStatusEvents !== 'off' &&
          isDirectPeer &&
          selectedUid &&
          pinSession.binding &&
          inputStatusRange,
      ),
      keepPreviousData: true,
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  );
  const visibleInputStatusEvents = useMemo(
    () =>
      combineInputStatusEvents(
        inputStatusEventsQuery.data,
        liveInputStatusEvents,
        selectedUid,
        showInputStatusEvents,
        inputStatusRange,
        anchoredToLatest,
      ),
    [
      inputStatusEventsQuery.data,
      liveInputStatusEvents,
      selectedUid,
      showInputStatusEvents,
      inputStatusRange,
      anchoredToLatest,
    ],
  );
  const reactionEventsQuery = trpc.account.reactionEvents.listInRange.useQuery(
    {
      expectedAccountUin: pinSession.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: pinSession.binding?.expectedAccountConfigId ?? '',
      groupCode: selectedUid,
      minTime: reactionRange?.minTime ?? 0,
      maxTime: reactionRange?.maxTime ?? 0,
      onlySelf: false,
    },
    {
      enabled: Boolean(
        showReactionEvents && isGroup && selectedUid && pinSession.binding && reactionRange,
      ),
      keepPreviousData: true,
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  );
  const visibleReactionEvents = useMemo(
    () =>
      combineReactionEvents(
        reactionEventsQuery.data,
        liveReactionEvents,
        selectedUid,
        showReactionEvents,
        reactionRange,
        anchoredToLatest,
      ),
    [
      reactionEventsQuery.data,
      liveReactionEvents,
      selectedUid,
      showReactionEvents,
      reactionRange,
      anchoredToLatest,
    ],
  );
  useEffect(() => {
    if (!selectedUid || !isGroup || !visibleReactionEvents.length) return;
    const groupCode = selectedUid;
    const uids = visibleReactionEvents.flatMap((event) =>
      [event.operatorUid, event.targetSenderUid].filter(Boolean),
    );
    const uins = visibleReactionEvents.flatMap((event) =>
      event.targetSenderUid || !event.targetSenderUin ? [] : [event.targetSenderUin],
    );
    if (!uids.length && !uins.length) return;
    resolveMembers(
      groupCode,
      [...uids, ...uins],
      selectedMemberIdentities,
      () => selectionRef.current?.id === groupCode,
    );
    if (uids.length) resolveProfiles(uids);
  }, [
    visibleReactionEvents,
    selectedUid,
    isGroup,
    selectedMemberIdentities,
    resolveMembers,
    resolveProfiles,
    selectionRef,
  ]);
  const templateMessages = useMemo(() => {
    if (!selectedConversation) return [];
    const mappingStarted = performance.now();

    // Create a fast lookup map for member info
    const memberMap = messageGroupMembers;
    const lookupByUin = createMemberUinLookup(memberMap);
    const optimisticSender = optimisticMessageSender(
      selectedConversation,
      user,
      memberMap,
      lookupByUin,
    );
    const replyIndex = messageReplyIndex;

    const claimedEchoIds = new Set<string>();
    const projectEcho = (mapped: Message, wire: MessageWire) => {
      const alias =
        outgoingEchoIds.get(mapped.id) ??
        outgoingEchoKey(outgoingEchoAliases, selectedConversation.id, wire);
      const outgoingId =
        alias && !claimedEchoIds.has(alias) && isMineMessage(wire, selectedConversation, user)
          ? alias
          : undefined;
      if (outgoingId) claimedEchoIds.add(outgoingId);
      const previews =
        sentPictureEchoes.get(mapped.id) ??
        (outgoingId && !mapped.recall && !mapped.deletedKind
          ? pendingPictureEchoes.get(outgoingId)
          : undefined);
      const elements = previews
        ? withOutgoingPicturePreviews(mapped.qqElements, previews)
        : mapped.qqElements;
      const identity = liveTimelineKeys.current.size ? timelineMessageIdentity(wire) : null;
      const timelineKey =
        identity &&
        liveTimelineKeys.current.get(
          JSON.stringify([
            messageScope,
            selectedConversation.type === 'group' ? 'group' : 'c2c',
            selectedConversation.id,
            identity,
          ]),
        );
      return outgoingId || timelineKey || elements !== mapped.qqElements
        ? { ...mapped, outgoingId, timelineKey: timelineKey || undefined, qqElements: elements }
        : mapped;
    };
    const real = displayWires
      .filter((message) => showEmptyMessages || isRenderableMessage(message))
      .map((message) => {
        const cached = messageTemplateCache.get(message);
        const hasReply = message.elements.some(
          (element) => (element as { type?: string } | null)?.type === 'reply',
        );
        if (cached) {
          let updated = cached.message;
          const historicalSenderName = showHistoricalNames ? message.senderAtTime?.name : undefined;
          if (updated.historicalSenderName !== historicalSenderName)
            updated = { ...updated, historicalSenderName };
          if (cached.identityRevision !== messageIdentityRevision) {
            const sender = replaceEqualDeep(
              updated.sender,
              messageSender(
                message,
                selectedConversation,
                user,
                memberMap,
                botUids,
                profileByUid,
                lookupByUin,
              ),
            );
            const recallRevokerName = resolveRecallRevokerName(
              message,
              selectedConversation,
              memberMap,
              profileByUid,
            );
            if (sender !== updated.sender || recallRevokerName !== updated.recallRevokerName)
              updated = { ...updated, sender, senderId: sender.id, recallRevokerName };
          }
          if (hasReply) {
            // 原文补页／编辑仍重新校准引用，但无关窗口变化不重画整条回复。
            const elements = replaceEqualDeep(
              updated.qqElements,
              enrichReplyElements(
                message.elements,
                selectedConversation,
                user,
                memberMap,
                replyIndex,
                showHistoricalNames,
                profileByUid,
                lookupByUin,
              ),
            );
            if (elements !== updated.qqElements)
              updated = { ...updated, qqElements: elements as Message['qqElements'] };
          }
          if (updated !== cached.message || cached.identityRevision !== messageIdentityRevision)
            messageTemplateCache.set(message, {
              message: updated,
              identityRevision: messageIdentityRevision,
            });
          return projectEcho(updated, message);
        }
        const mapped = messageToTemplate(
          message,
          selectedConversation,
          user,
          memberMap,
          botUids,
          replyIndex,
          profileByUid,
          lookupByUin,
          showHistoricalNames,
        );
        messageTemplateCache.set(message, {
          message: mapped,
          identityRevision: messageIdentityRevision,
        });
        return projectEcho(mapped, message);
      });
    const isPending = (item: { convId: string; id: string }) =>
      item.convId === selectedConversation.id && !outgoingEchoes.has(item.id);
    // 同一帧用真实记录接管显示，保留渲染键，消息操作仍使用真实 ID。
    const mapped = mergeOptimisticInto(real, [
      ...optimisticForwards
        .filter(isPending)
        .map((item) => optimisticToTemplate(item, selectedConversation, optimisticSender)),
      ...optimisticArks
        .filter(isPending)
        .map((item) => optimisticArkToTemplate(item, selectedConversation, optimisticSender)),
      ...optimisticMessages
        .filter(isPending)
        .map((item) => optimisticMessageToTemplate(item, selectedConversation, optimisticSender)),
    ]);
    const withReactions = mergeReactionEventsIntoTimeline(
      mapped,
      visibleReactionEvents,
      selectedConversation.id,
      (operatorUid) => {
        const identities: string[] = [];
        const member = memberMap.get(operatorUid);
        if (member?.identityValue) identities.push(member.identityValue);
        const profileUin = profileByUid.get(operatorUid)?.uin;
        if (profileUin) identities.push(profileUin);
        return identities;
      },
    );
    const withInputStatus = mergeInputStatusEventsIntoTimeline(
      withReactions,
      visibleInputStatusEvents,
      selectedConversation.id,
      showInputStatusEvents,
      inputStatusNow,
      anchoredToLatest,
    );
    recordMessagePhase('mapping', performance.now() - mappingStarted);
    return withInputStatus;
  }, [
    showHistoricalNames,
    showEmptyMessages,
    visibleReactionEvents,
    visibleInputStatusEvents,
    showInputStatusEvents,
    inputStatusNow,
    anchoredToLatest,
    messageScope,
    displayWires,
    selectedConversation,
    user,
    messageGroupMembers,
    botUids,
    optimisticForwards,
    optimisticArks,
    optimisticMessages,
    sentPictureEchoes,
    pendingPictureEchoes,
    outgoingEchoes,
    outgoingEchoIds,
    outgoingEchoAliases,
    messageTemplateCache,
    messageIdentityRevision,
    messageReplyIndex,
    profileByUid,
  ]);

  const inputStatusExpiryMs = useMemo(
    () =>
      isDirectPeer && selectedConversation
        ? nextPendingInputStatusExpiryMs(
            visibleInputStatusEvents,
            templateMessages,
            selectedConversation.id,
            showInputStatusEvents,
            inputStatusNow,
            anchoredToLatest,
          )
        : null,
    [
      isDirectPeer,
      selectedConversation,
      visibleInputStatusEvents,
      templateMessages,
      showInputStatusEvents,
      inputStatusNow,
      anchoredToLatest,
    ],
  );
  useEffect(() => {
    if (inputStatusExpiryMs === null) return;
    const timer = window.setTimeout(
      () => setInputStatusNow(Date.now()),
      Math.max(50, inputStatusExpiryMs - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [inputStatusExpiryMs]);

  const knownEmptySeqs = useMemo(() => {
    if (showEmptyMessages) return undefined;
    const seqs = new Set<string>();
    for (const message of displayWires) {
      if (!isRenderableMessage(message) && message.msgSeq) {
        seqs.add(message.msgSeq);
      }
    }
    return seqs.size > 0 ? seqs : undefined;
  }, [displayWires, showEmptyMessages]);

  useEffect(() => {
    if (!selectedConversation || !outgoingEchoes.size) return;
    const confirmedIds = new Set<string>();
    for (const [id, { row, confirmed }] of outgoingEchoes) {
      // AI 声聊回声可能早于回执，先接管显示，回执确认后再释放本地占位。
      if (!confirmed) continue;
      rememberOutgoingEcho(outgoingEchoAliases, selectedConversation.id, row, id);
      confirmedIds.add(id);
      const url = optimisticBlobs.current.get(id);
      if (url) {
        optimisticBlobs.current.delete(id);
        releaseObjectUrl(url);
      }
    }
    if (!confirmedIds.size) return;
    const removeSynced = <T extends { id: string }>(current: T[]) => {
      const next = current.filter((item) => !confirmedIds.has(item.id));
      return next.length === current.length ? current : next;
    };
    setOptimisticMessages(removeSynced);
    setOptimisticArks(removeSynced);
    setOptimisticForwards(removeSynced);
  }, [outgoingEchoAliases, outgoingEchoes, selectedConversation]);

  // 凭据登记事件可能早于能力轮询，立即刷新以恢复特殊消息补拉。
  useEffect(() => {
    const sub = client.account.onOnlineCredentialsReady.subscribe(undefined, {
      onData: () => {
        void utils.account.getGroupAlbumAccessState.invalidate();
        void utils.account.getContactOnlineStatusMeta.invalidate();
      },
    });
    return () => sub.unsubscribe();
  }, [utils]);

  // Server acknowledgement can precede the QQ database write, or its watcher
  // may be disabled. Re-read a small number of times without resending anything.
  const pendingSyncKey = [...optimisticMessages, ...optimisticArks, ...optimisticForwards]
    .filter(
      (item) =>
        item.convId === selectedUid && item.state === 'sent' && !outgoingSequenceRejected(item),
    )
    .map((item) => item.id)
    .sort()
    .join('|');
  useEffect(() => {
    if (!pendingSyncKey) return undefined;
    let cancelled = false;
    const selection = selectionRef.current;
    const timers = [0, 1000, 3000, 7000].map((delay) =>
      setTimeout(() => {
        void (async () => {
          await refreshWindow();
          // One bounded history read after local refreshes have had time to settle.
          // It only calls the existing read API; it never resends or writes QQ's DB.
          if (
            delay !== 7000 ||
            cancelled ||
            !selection ||
            selection.kind !== 'direct' ||
            isDatalineUid(selection.id) ||
            selectionRef.current !== selection ||
            !windowRef.current.anchored
          )
            return;
          const current = loadedRef.current;
          const sequences = current
            .map((row) => Number(row.msgSeq))
            .filter((seq) => Number.isSafeInteger(seq) && seq > 0);
          if (!sequences.length) return;
          const last = Math.max(...sequences);
          const endSeq = Math.min(0xffffffff, last + 10);
          const result = await client.account.fetchGapMessages.query({
            kind: 'c2c',
            conv: selection.id,
            startSeq: Math.max(1, endSeq - 29),
            endSeq,
          });
          if (cancelled || selectionRef.current !== selection || !result.ok) return;
          await refreshWindow();
        })().catch((error: unknown) => console.error('[live] server confirmation failed', error));
      }, delay),
    );
    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [pendingSyncKey, refreshWindow, selectionRef, setTimeout, windowRef, loadedRef]);

  // Deleted messages built through the SAME template pipeline as the live chat,
  // so the panel's bubbles match exactly. 成员来源必须按**面板自己的会话**取：
  // 它可以从防撤回面板「记录」页被打开成非当前会话的群，那时 `currentGroupMembers`
  // 是别的群的人。当前群直接用 currentGroupMembers，别的群用按需解析回填的
  // missingMembers（见上面的解析 effect）。
  const memberMapForGroup = useCallback(
    (groupCode: string): Map<string, GroupMember> => {
      if (groupCode === selectedUid) return messageGroupMembers;
      return new Map(
        mergeMessageMembers(
          senderMemberPages.get(groupCode) ?? [],
          Object.values(missingMembers[groupCode] ?? {}),
        )
          .map((wire) => mapGroupMemberForGroup(wire, groupCode))
          .map((member) => [member.id, member]),
      );
    },
    [selectedUid, messageGroupMembers, senderMemberPages, missingMembers, mapGroupMemberForGroup],
  );
  const resolveRecordsMembers = useStableCallback((groupCode: string, uids: string[]) => {
    resolveMembers(groupCode, uids, new Set(memberMapForGroup(groupCode).keys()), () => true);
  });

  const deletedTemplateMessages = useMemo(() => {
    if (!deletedConv) return [];
    const memberMap =
      deletedConv.type === 'group'
        ? memberMapForGroup(deletedConv.group.identityValue || deletedConv.id)
        : new Map<string, GroupMember>();
    const lookupByUin = createMemberUinLookup(memberMap);
    return deletedWires
      .filter((message) => isRenderableMessage(message))
      .map((message) =>
        messageToTemplate(
          message,
          deletedConv,
          user,
          memberMap,
          botUids,
          undefined,
          profileByUid,
          lookupByUin,
        ),
      );
  }, [deletedWires, deletedConv, user, botUids, memberMapForGroup, profileByUid]);

  // Recalled messages through the SAME template pipeline (bubbles match the chat
  // + carry the 撤回 tag). Same member source as the deleted panel.
  const recalledTemplateMessages = useMemo(() => {
    if (!recalledConv) return [];
    const memberMap =
      recalledConv.type === 'group'
        ? memberMapForGroup(recalledConv.group.identityValue || recalledConv.id)
        : new Map<string, GroupMember>();
    const lookupByUin = createMemberUinLookup(memberMap);
    return recalledWires
      .filter((message) => isRenderableMessage(message))
      .map((message) =>
        messageToTemplate(
          message,
          recalledConv,
          user,
          memberMap,
          botUids,
          undefined,
          profileByUid,
          lookupByUin,
        ),
      );
  }, [recalledWires, recalledConv, user, botUids, memberMapForGroup, profileByUid]);

  const activeConversation = useMemo(() => {
    if (!selectedConversation) return undefined;
    if (selectedConversation.type !== 'group') return selectedConversation;
    const detail = groupDetail.data as GroupDetailWire | null | undefined;

    return {
      ...selectedConversation,
      members: activeGroupMembers(currentGroupMembers),
      group: {
        ...selectedConversation.group!,
        name: detail?.groupName || selectedConversation.group!.name,
        memberCount: detail?.memberCount || selectedConversation.group!.memberCount,
        maxMemberCount: detail?.maxMemberCount || selectedConversation.group!.maxMemberCount,
        announcement: detail?.pinnedAnnounce || selectedConversation.group!.announcement || null,
        description: detail?.description || null,
        remark: detail?.remark || null,
        createTime: secondsToIsoTime(detail?.createTime),
        labels: detail?.labels || null,
        entranceQ: detail?.entranceQ || null,
        customLabels:
          detail?.customLabels
            ?.map((label) => label.content)
            .filter((label): label is string => Boolean(label)) ?? [],
        customLabelRecords: detail?.customLabels ?? selectedConversation.group!.customLabelRecords,
        addressName: detail?.address?.locationName || null,
        bulletins: ((groupBulletins.data ?? []) as GroupBulletinWire[]).map((bulletin, index) => {
          // publisherUid 可能是 UID（数据库）或 UIN（Web API），尝试两者匹配
          const publisher = currentGroupMembers.find(
            (m) => m.id === bulletin.publisherUid || m.identityValue === bulletin.publisherUid,
          );
          return {
            id: bulletin.fid || `bulletin:${index}`,
            text: bulletin.textContent,
            createdAt:
              secondsToIsoTime(bulletin.ctime) ??
              secondsToIsoTime(bulletin.msgTime) ??
              new Date(0).toISOString(),
            publisherUid: bulletin.publisherUid,
            publisherName: publisher?.displayName,
            publisherAvatar: publisher?.avatarUrl,
          };
        }),
        // 该群全部当前为精华的 msgSeq（本地数据库，用于消息右下角「精华」角标）。
        essenceSeqs: effectiveEssenceSeqs,
        todoStates: groupTodoStatesMap,
        levelConfigs: (groupLevelInfo.data?.levelConfigs ?? []).map((item) => ({
          level: item.level,
          name: item.levelName,
        })),
        // 自己的群内身份：成员行的 `id` 是 uid、`identityValue`/`uin` 是 uin，
        // 而 `user.id` 是 `self:<uin>`，两者不同。优先按 uid（`user.uid`）匹配，
        // 其次按 uin；否则群主/管理员会被永远判成普通成员。
        role:
          currentGroupMembers.find(
            (m) =>
              (Boolean(user.uid) && m.id === user.uid) ||
              m.identityValue === user.identityValue ||
              m.uin === user.identityValue,
          )?.role ||
          // 自己的成员行没被加载进当前分页时，至少用群详情里的群主 uid 认出「我」是群主。
          (user.uid && groupDetail.data?.ownerUid === user.uid ? 'owner' : 'member'),
        luckyChar:
          groupExt.data?.luckyCharId && groupExt.data.luckyCharId !== 0
            ? { id: groupExt.data.luckyCharId, litCount: groupExt.data.luckyCharLitCount }
            : null,
      },
    };
  }, [
    selectedConversation,
    currentGroupMembers,
    groupBulletins.data,
    groupDetail.data,
    effectiveEssenceSeqs,
    groupTodoStatesMap,
    groupLevelInfo.data,
    groupExt.data,
    user,
  ]);
  // 空态只等首批消息，时间线则要等本地页与最新页校准完才结束进入定位。
  const loadingInitialMessages =
    Boolean(selectedConversation) && messagesLoading && loaded.length === 0;

  // ── 未读跳转坞 ──────────────────────────────────────────────────────────
  const [unreadEntry, setUnreadEntry] = useState<{
    key: string;
    cached?: UnreadReadPosition;
    snapshot?: { dock: UnreadDock | null; position?: UnreadReadPosition };
  }>();
  const [unreadDocks, setUnreadDocks] = useState<{
    scope: string;
    byConversation: Map<string, UnreadDockProgress>;
  }>();
  if (unreadDocks && unreadDocks.scope !== messageScope) setUnreadDocks(undefined);
  // 最近一次跳转落空的目标 seq（被撤回 / 删除 / 未同步）。非 null 时聊天区会在
  // 最近邻消息旁渲染一条「点击拉取」的缺口条 —— 因为这种单条缺失 seq 差恰好为 1，
  // 默认的缺口条（只在跳空 >1 时出现）不会渲染，得由这次跳转手动补上入口。
  const [missingJumpSeq, setMissingJumpSeq] = useState<string | null>(null);
  // 正在处理（或已处理完）的会话 id —— 同一个会话只引导一次（分页/刷新不再重复）。
  // 同时兼作「异步结果还是不是当前会话」的判据：await 回来时若已换会话就丢弃。
  const unreadDockRequestRef = useRef<{
    scope: string;
    convId: string;
    chatType: UnreadTarget['chatType'];
    deviceTail?: string;
    autoRead?: { snapshot: UnreadRows[number]; revision: number };
    retrySnapshot?: boolean;
  } | null>(null);
  const [unreadEntryRetry, setUnreadEntryRetry] = useState<{
    request: NonNullable<typeof unreadDockRequestRef.current>;
    row: UnreadRows[number];
  }>();
  retryEntryUnreadRef.current = (rows) => {
    const request = unreadDockRequestRef.current;
    if (!request?.retrySnapshot || request.scope !== messageScopeRef.current) return;
    const row = rows.find(
      (row) =>
        row.chatType === request.chatType && row.uid === request.convId && row.latestSeq !== null,
    );
    if (!row) return;
    request.retrySnapshot = false;
    setUnreadEntryRetry({ request, row });
  };
  const unreadSnapshotPendingRef = useRef<{ convId: string } | null>(null);
  const entryUnreadInfoRef = useRef<{
    selection: NonNullable<typeof selectionRef.current>;
    chatType: UnreadTarget['chatType'];
    result: Promise<UnreadRows[number] | undefined>;
  } | null>(null);
  const readEntryUnreadInfo = useCallback(
    async (chatType: UnreadTarget['chatType'], uid: string) => {
      const binding = messageBindingRef.current;
      const selection = selectionRef.current;
      if (!binding || !selection || selection.id !== uid) return undefined;
      const pending = entryUnreadInfoRef.current;
      if (pending?.selection === selection && pending.chatType === chatType) return pending.result;
      // 首条未读定位与分界线共用进入会话时的小表快照。
      const result = readUnreadInfos({ ...binding, targets: [{ chatType, uid }] })
        .then((rows) => rows.find((row) => row.chatType === chatType && row.uid === uid))
        .catch((error) => {
          console.error('[unread-dock] getUnreadInfo failed', error);
          return undefined;
        })
        .finally(() => {
          if (entryUnreadInfoRef.current?.result === result) entryUnreadInfoRef.current = null;
        });
      entryUnreadInfoRef.current = { selection, chatType, result };
      return result;
    },
    [messageBindingRef, selectionRef],
  );
  type AutoRead = {
    snapshot?: Awaited<ReturnType<typeof client.account.getUnreadInfos.query>>[number];
    visibleSeqs?: string[];
    devicePosition?: string;
    throughSeq?: string;
  };
  type ReadOutcome = 'applied' | 'skipped' | 'failed' | 'cancelled';
  const readRequestsRef = useRef(
    new Map<string, { next?: AutoRead; promise: Promise<ReadOutcome> }>(),
  );
  const readSettingsReady = Boolean(displaySettings.data);
  const preserveUnread = Boolean(
    displaySettings.data?.readFromFirstUnread &&
      displaySettings.data.preserveUnreadUntilRead !== false,
  );
  const readThroughViewport =
    preserveUnread &&
    (selectedConversation?.type === 'group' ||
      (selectedConversation?.type === 'direct' && (selectedConversation.chatType ?? 1) === 1));
  const readViewportActive =
    !settingsOpen &&
    !dressUpOpen &&
    !interactionViewportLocked &&
    (!mobileLayout || !mobileConversationList);
  useOutgoingTransferTasks(
    optimisticMessages,
    pinSession.binding,
    messagesTabActive && readViewportActive ? selectedConversation?.id : undefined,
    (id, convId) => {
      const message = optimisticMessages.find((row) => row.id === id && row.convId === convId);
      if (message)
        void cancelOutgoing({
          id,
          conversationId: convId,
          optimistic: message.state,
          outgoingUpload: message.outgoingUpload,
        } as Message);
    },
  );
  useEffect(() => {
    if (!transferActivity) return;
    const cleanups: (() => void)[] = [];
    for (const row of optimisticMessages) {
      if (!row.outgoingUpload || !row.transferId) continue;
      const id = row.transferId;
      let seen = Boolean(transferActivity.get(id));
      const clear = () =>
        setOptimisticMessages((rows) =>
          rows.map((item) => (item.id === row.id ? { ...item, outgoingUpload: false } : item)),
        );
      const stop = transferActivity.subscribe(id, () => {
        if (transferActivity.get(id)) seen = true;
        else if (seen) clear();
      });
      const timer = window.setTimeout(() => {
        if (!transferActivity.get(id)) clear();
      }, 2000);
      cleanups.push(() => {
        stop();
        window.clearTimeout(timer);
      });
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [optimisticMessages, transferActivity]);
  const readPolicy = useRef({ readSettingsReady, readThroughViewport, readViewportActive });
  readPolicy.current = { readSettingsReady, readThroughViewport, readViewportActive };
  const applyUnreadRows = useCallback(
    (rows: UnreadRows, binding: UnreadBinding) => {
      useToast.getState().dismissReadMessages(binding, rows);
      applyUnreadReadPositions(rows);
      applyDirectoryUnread(rows, archivedUnreadRef.current);
      setHighlightsByConv((current) => {
        const next = { ...current };
        for (const row of rows) {
          if (row.readError) continue;
          if (row.highlights?.length) next[row.uid] = row.highlights as ConversationHighlight[];
          else delete next[row.uid];
        }
        return next;
      });
    },
    [applyUnreadReadPositions, applyDirectoryUnread],
  );
  const markVisibleConversationRead = useCallback(
    async (conv: Conversation, read: AutoRead = {}): Promise<ReadOutcome> => {
      if (conv.type !== 'direct' && conv.type !== 'group') return 'skipped';
      const source = messageScopeRef.current;
      const binding = messageBindingRef.current;
      const chatType =
        conv.type === 'group' ? (2 as const) : (unreadChatType(conv.chatType ?? 1) ?? 1);
      const canStartRead = ({ visibleSeqs, throughSeq }: AutoRead) =>
        Boolean(binding) &&
        !qqReadOnlyRef.current &&
        readPolicy.current.readSettingsReady &&
        readPolicy.current.readThroughViewport === Boolean(visibleSeqs) &&
        ((!visibleSeqs && !throughSeq && chatType !== 8 && chatType !== 134) ||
          readPolicy.current.readViewportActive) &&
        messageScopeRef.current === source &&
        messagesTabActiveRef.current &&
        document.visibilityState !== 'hidden' &&
        selectedUidRef.current === conv.id &&
        selectionRef.current?.kind === conv.type &&
        !manualReadPendingRef.current.has(conv.id) &&
        useViewState.getState().openedUin === openedUin;
      const canApplyRead = () =>
        messageScopeRef.current === source &&
        !manualReadPendingRef.current.has(conv.id) &&
        useViewState.getState().openedUin === openedUin;
      if (!canStartRead(read) || !binding) return 'cancelled';
      const key = `${source}:${conv.type}:${conv.id}`;
      const existing = readRequestsRef.current.get(key);
      if (existing) {
        existing.next =
          read.visibleSeqs && existing.next?.visibleSeqs
            ? {
                visibleSeqs: [
                  ...new Set([...existing.next.visibleSeqs, ...read.visibleSeqs]),
                ].slice(0, 512),
              }
            : read;
        return existing.promise;
      }
      const entry: { next?: AutoRead; promise: Promise<ReadOutcome> } = {
        next: read,
        promise: Promise.resolve('cancelled'),
      };
      entry.promise = (async (): Promise<ReadOutcome> => {
        let lastOutcome: ReadOutcome = 'cancelled';
        while (entry.next) {
          const { snapshot, visibleSeqs, devicePosition, throughSeq } = entry.next;
          entry.next = undefined;
          const stillActive = () => canStartRead({ visibleSeqs, throughSeq });
          if (!stillActive()) {
            lastOutcome = 'cancelled';
            continue;
          }
          const finishUpdate = unreadUpdateGuardRef.current.begin([conv.id]);
          let needsRefresh = true;
          let attempted = false;
          try {
            if (visibleSeqs && chatType !== 1 && chatType !== 2) {
              needsRefresh = false;
              lastOutcome = 'skipped';
              continue;
            }
            let latestSeq = throughSeq;
            if (!visibleSeqs && !devicePosition && !latestSeq) {
              // 摘要可能来自乐观更新或漫游；传统模式固定使用本次捕获的小表最新水位。
              const info =
                snapshot ??
                (await readUnreadInfos({ ...binding, targets: [{ chatType, uid: conv.id }] }))[0];
              if (
                !info ||
                info.readError ||
                info.chatType !== chatType ||
                info.uid !== conv.id ||
                info.latestSeq === null ||
                !/^\d{1,20}$/.test(info.latestSeq)
              ) {
                needsRefresh = false;
                lastOutcome = 'skipped';
                continue;
              }
              latestSeq = info.latestSeq;
            }
            if (!stillActive()) {
              needsRefresh = false;
              lastOutcome = 'cancelled';
              continue;
            }
            const request = {
              chatType,
              uid: conv.id,
              ...binding,
            };
            const deferredKey = `${chatType}:${conv.id}`;
            deferredLiveRowsRef.current.delete(deferredKey);
            const changed = (await retryConversationRead(() => {
              attempted = true;
              return visibleSeqs && (chatType === 1 || chatType === 2)
                ? client.account.markViewportRead.mutate({ ...request, chatType, visibleSeqs })
                : client.account.markConversationRead.mutate({
                    ...request,
                    latestSeq,
                    devicePosition,
                  });
            }, stillActive)) as {
              changed: boolean;
              report: { state: string };
              row?: UnreadRows[number];
            } | null;
            const computeDeferredNewer = (base: UnreadRows[number] | undefined) => {
              const deferred = deferredLiveRowsRef.current.get(deferredKey);
              deferredLiveRowsRef.current.delete(deferredKey);
              if (!deferred) return false;
              const next = deferred.row;
              return (
                !base ||
                deferred.opaque ||
                !next ||
                Boolean(next.readError) ||
                next.deviceLatest !== base.deviceLatest ||
                next.groupNotifyLevel !== base.groupNotifyLevel ||
                !sameUnreadHighlights(
                  next.highlights as ConversationHighlight[] | undefined,
                  base.highlights as ConversationHighlight[] | undefined,
                ) ||
                (next.viewedReplySeqs?.join(',') ?? '') !==
                  (base.viewedReplySeqs?.join(',') ?? '') ||
                BigInt(next.latestSeq ?? '0') > BigInt(base.latestSeq ?? '0') ||
                (BigInt(next.readSeq ?? '0') >= BigInt(base.readSeq ?? '0') &&
                  (next.unreadCount ?? 0) > (base.unreadCount ?? 0))
              );
            };
            if (changed === null) {
              deferredLiveRowsRef.current.delete(deferredKey);
              needsRefresh = attempted;
              lastOutcome = 'cancelled';
              continue;
            }
            const returnedRow = changed.row && !changed.row.readError ? changed.row : undefined;
            const viewportSkipped =
              Boolean(visibleSeqs) && !changed.changed && changed.report.state === 'skipped';
            if (returnedRow) {
              if (canApplyRead()) {
                // 单栏转场动画期间延后提交列表状态，避免抢占合成层帧；离开会话仍会落地到列表。
                if (isMobileNavigationBusy()) await waitForMobileNavigationIdle();
                if (canApplyRead()) applyUnreadRows([returnedRow], binding);
              }
              needsRefresh = computeDeferredNewer(returnedRow);
            } else if (changed.changed || !viewportSkipped) {
              let applied = false;
              if (stillActive()) {
                const rows = await readUnreadInfos({
                  ...binding,
                  targets: [{ chatType: request.chatType, uid: conv.id }],
                });
                if (canApplyRead()) {
                  applyUnreadRows(rows, binding);
                  applied = true;
                }
              }
              needsRefresh = !applied || computeDeferredNewer(undefined);
            } else {
              needsRefresh = computeDeferredNewer(undefined);
            }
            lastOutcome = viewportSkipped ? 'skipped' : 'applied';
          } catch (error) {
            lastOutcome = 'failed';
            console.error('[unread] markConversationRead failed', error);
          } finally {
            deferredLiveRowsRef.current.delete(`${chatType}:${conv.id}`);
            finishUpdate();
            if (
              needsRefresh &&
              messageScopeRef.current === source &&
              useViewState.getState().openedUin === openedUin
            )
              requestUnreadRefreshRef.current?.({ chatType, uid: conv.id });
          }
        }
        return lastOutcome;
      })().finally(() => {
        readRequestsRef.current.delete(key);
      });
      readRequestsRef.current.set(key, entry);
      return entry.promise;
    },
    [openedUin, applyUnreadRows, messageScopeRef, messageBindingRef, selectionRef],
  );

  const confirmVisibleReplies = useCallback(
    async (uid: string, sequences: string[]) => {
      const binding = messageBindingRef.current;
      if (!binding || qqReadOnlyRef.current) return false;
      const source = messageScopeRef.current;
      const stillCurrent = () =>
        messageScopeRef.current === source &&
        selectionRef.current?.kind === 'group' &&
        selectionRef.current.id === uid &&
        messagesTabActiveRef.current &&
        !qqReadOnlyRef.current &&
        readPolicy.current.readViewportActive &&
        document.visibilityState !== 'hidden';
      const result = await retryConversationRead(
        () => client.account.recordReplyViews.mutate({ ...binding, uid, sequences }),
        stillCurrent,
      );
      return result?.recorded === true;
    },
    [messageBindingRef, messageScopeRef, selectionRef],
  );

  async function changeConversationReadState(rows: Conversation[], unread: boolean) {
    const pushToast = sourceToastPush(
      notificationSource({ kind: 'app', target: { kind: 'view', view: 'messages' } }),
    );
    if (!openedUin || readStateBusyRef.current || !rows.length) return;
    const source = messageScopeRef.current;
    const binding = messageBindingRef.current;
    if (!binding) return;
    const isCurrent = () =>
      messageScopeRef.current === source && useViewState.getState().openedUin === openedUin;
    const targets = rows.flatMap((row) =>
      !row.directoryRead && (row.type === 'direct' || row.type === 'group')
        ? [
            {
              chatType:
                row.type === 'group' ? (2 as const) : (unreadChatType(row.chatType ?? 1) ?? 1),
              uid: row.id,
            },
          ]
        : [],
    );
    const directoryTargets = rows.flatMap((row) => (row.directoryRead ? [row.directoryRead] : []));
    if (targets.length + directoryTargets.length !== rows.length || rows.length > 4096) {
      pushToast({
        tone: 'warning',
        durationKind: 'success',
        title: '请选择不超过 4096 个具体会话',
      });
      return;
    }
    readStateBusyRef.current = true;
    setReadStateBusy(true);
    const ids = targets.map((target) => target.uid);
    for (const id of ids) manualReadPendingRef.current.add(id);
    const finish = unreadUpdateGuardRef.current.begin(ids);
    try {
      if (unread && rows.length >= 10) {
        const confirmed = await confirmReadState(
          '批量标为未读',
          `将 ${rows.length} 个会话标为未读，是否继续？`,
          { okLabel: '标为未读', cancelLabel: '取消', tone: 'warning' },
        );
        if (!confirmed || !isCurrent()) return;
      }
      // 已经发出的自动阅读先结束，不能晚于手动未读落地。
      await Promise.all(
        targets.map(
          (target) =>
            readRequestsRef.current.get(
              `${source}:${target.chatType === 2 ? 'group' : 'direct'}:${target.uid}`,
            )?.promise,
        ),
      );
      if (!isCurrent()) return;
      const result = await client.account.setConversationReadState.mutate({
        expectedAccountUin: openedUin,
        expectedAccountConfigId: binding.expectedAccountConfigId,
        targets,
        directoryTargets,
        unread,
      });
      if (!isCurrent()) return;
      applyUnreadRows(result.rows, binding);
      const undo = {
        accountUin: openedUin,
        token: result.undoToken,
        ids,
        action: unread ? ('mark-unread' as const) : ('mark-read' as const),
      };
      readUndoRef.current = undo;
      setReadUndo(undo);
      if (rows.length === 1 && !result.failed) return;
      pushToast({
        tone: result.failed ? 'warning' : 'success',
        title: (
          <span>
            已将{' '}
            <span className="weq-number weq-number-inherit">{rows.length - result.failed}</span>{' '}
            个会话标为{unread ? '未读' : '已读'}
            {result.failed ? `，${result.failed} 个保存失败` : ''}{' '}
            <button
              type="button"
              className="weq-toast-action"
              title="撤销标记"
              aria-label="撤销标记"
              onClick={() => void undoConversationReadState(undo)}
            >
              <Undo2 size={16} />
            </button>
          </span>
        ),
      });
    } catch (error) {
      if (useViewState.getState().openedUin === openedUin)
        pushToast({ tone: 'error', title: '标记失败', detail: String(error) });
    } finally {
      finish();
      for (const id of ids) manualReadPendingRef.current.delete(id);
      readStateBusyRef.current = false;
      setReadStateBusy(false);
      requestUnreadRefreshRef.current?.();
    }
  }

  async function undoConversationReadState(undo = readUndoRef.current) {
    const pushToast = sourceToastPush(
      notificationSource({ kind: 'app', target: { kind: 'view', view: 'messages' } }),
    );
    const binding = messageBindingRef.current;
    const source = messageScopeRef.current;
    if (!undo || !binding || undo.accountUin !== openedUin || readStateBusyRef.current) return;
    if (readUndoRef.current?.token !== undo.token) {
      pushToast({ tone: 'info', durationKind: 'success', title: '请撤销最近一次标记' });
      return;
    }
    readStateBusyRef.current = true;
    setReadStateBusy(true);
    const finish = unreadUpdateGuardRef.current.begin(undo.ids);
    for (const id of undo.ids) manualReadPendingRef.current.add(id);
    try {
      await Promise.all(
        undo.ids.map(
          (id) =>
            readRequestsRef.current.get(`${source}:direct:${id}`)?.promise ??
            readRequestsRef.current.get(`${source}:group:${id}`)?.promise,
        ),
      );
      if (useViewState.getState().openedUin !== openedUin) return;
      const result = await client.account.undoConversationReadState.mutate({
        expectedAccountUin: undo.accountUin,
        undoToken: undo.token,
      });
      if (useViewState.getState().openedUin !== openedUin || messageScopeRef.current !== source)
        return;
      applyUnreadRows(result.rows, binding);
      readUndoRef.current = null;
      setReadUndo(null);
      pushToast({
        tone: result.pending ? 'warning' : 'info',
        durationKind: result.restored && !result.pending ? 'success' : 'failure',
        title: result.pending
          ? `已撤销 ${result.restored} 个会话的标记，${result.pending} 个正在重试`
          : result.restored
            ? `已撤销 ${result.restored} 个会话的标记`
            : '会话状态已变化，未覆盖最新状态',
      });
    } catch (error) {
      if (useViewState.getState().openedUin === openedUin)
        pushToast({ tone: 'error', title: '撤销失败', detail: String(error) });
    } finally {
      finish();
      for (const id of undo.ids) manualReadPendingRef.current.delete(id);
      readStateBusyRef.current = false;
      setReadStateBusy(false);
      requestUnreadRefreshRef.current?.();
    }
  }
  useReadStateUndo(
    !qqReadOnly && readUndo?.accountUin === openedUin && messagesTabActive && !readStateBusy,
    () => void undoConversationReadState(),
    readUndo?.action,
  );
  const mergeChatJumpButtons = usePreferenceValue('mergeChatJumpButtons');
  const combinedJumpMode = usePreferenceValue('combinedChatJumpMode');
  const firstUnreadJumpMode = usePreferenceValue('firstUnreadJumpMode');
  const importantUnreadJumpMode = usePreferenceValue('importantJumpMode');
  const firstJumpMode = mergeChatJumpButtons ? combinedJumpMode : firstUnreadJumpMode;
  const importantJumpMode = mergeChatJumpButtons ? combinedJumpMode : importantUnreadJumpMode;
  const readingJumpMode = useReadingPositionJumpMode();
  const showMessageUnreadBadge = usePreferenceValue(
    'showMessageUnreadBadge',
    displaySettings.data?.showMessageUnreadBadge,
  );
  const unreadSelectionId =
    (!mobileLayout || !mobileConversationList) &&
    selectedConversation &&
    (selectedConversation.type === 'direct' || selectedConversation.type === 'group')
      ? selectedConversation.id
      : null;
  const unreadSelectionChatType =
    selectedConversation?.type === 'direct'
      ? (unreadChatType(selectedConversation.chatType ?? 1) ?? 1)
      : 2;
  const cachedReadPosition =
    unreadSelectionId !== null && unreadReadPositions?.scope === messageScope
      ? unreadReadPositions.positions.get(`${unreadSelectionChatType}:${unreadSelectionId}`)
      : undefined;
  const unreadEntryKey = JSON.stringify([messageScope, unreadSelectionChatType, unreadSelectionId]);
  const currentUnreadEntry = unreadEntry?.key === unreadEntryKey ? unreadEntry : undefined;
  // 首屏使用打开时的列表快照，实时刷新只更新读进度和计数。
  if (!currentUnreadEntry) {
    setUnreadEntry({ key: unreadEntryKey, cached: cachedReadPosition });
    const departing = unreadEntry?.key;
    if (departing && (firstJumpMode === 'entry' || importantJumpMode === 'entry')) {
      setUnreadDocks((current) => {
        if (current?.scope !== messageScope) return current;
        const progress = current.byConversation.get(departing);
        if (!progress?.dock) return current;
        const next = consumeUnreadDock(
          progress,
          undefined,
          firstJumpMode !== 'entry'
            ? 'important'
            : importantJumpMode !== 'entry'
              ? 'unread'
              : undefined,
        );
        if (progress === next) return current;
        return { ...current, byConversation: new Map(current.byConversation).set(departing, next) };
      });
    }
  }
  // undefined 表示等待进会话时的快照，null 表示没有可用跳转点。
  const unreadDockProgress =
    unreadDocks?.scope === messageScope
      ? unreadDocks.byConversation.get(unreadEntryKey)
      : undefined;
  const queuedUnreadDock = unreadDockProgress
    ? unreadDockProgress.dock
    : currentUnreadEntry?.snapshot?.dock;
  const unreadDock = useMemo(
    () =>
      displayedUnreadDock(
        queuedUnreadDock,
        firstJumpMode !== 'off',
        importantJumpMode !== 'off',
        !mergeChatJumpButtons,
      ),
    [queuedUnreadDock, firstJumpMode, importantJumpMode, mergeChatJumpButtons],
  );
  const onConsumeUnreadDock = useCallback(
    (seqs: string[], kind?: UnreadDockKind) => {
      setUnreadDocks((current) => {
        if (current?.scope !== messageScope) return current;
        const progress = current.byConversation.get(unreadEntryKey);
        if (!progress) return current;
        const next = consumeUnreadDock(progress, seqs, kind);
        if (next === progress) return current;
        const byConversation = new Map(current.byConversation).set(unreadEntryKey, next);
        return { ...current, byConversation };
      });
    },
    [messageScope, unreadEntryKey],
  );
  const entryPosition = currentUnreadEntry?.snapshot?.position ?? currentUnreadEntry?.cached;
  const entryFirstUnreadSeq = unreadTimelineStart(
    currentUnreadEntry?.snapshot?.dock,
    entryPosition?.unreadCount,
    entryPosition?.readSeq ?? undefined,
  );
  const entryLastUnreadSeq = entryPosition?.latestSeq;

  useEffect(() => {
    unreadDockRequestRef.current = null;
    unreadSnapshotPendingRef.current = null;
    setMissingJumpSeq(null);
  }, [messageScope, unreadSelectionId, unreadSelectionChatType]);

  useEffect(() => {
    const conv = selectedConversation;
    if (!messagesTabActive) return undefined;
    if (!readSettingsReady) return undefined;
    if (unreadSelectionId === null || !conv || (conv.type !== 'direct' && conv.type !== 'group')) {
      return undefined;
    }
    const chatType = unreadSelectionChatType;
    const device = chatType === 8 || chatType === 134;
    // 设备会话必须用已交付的本地末条记录核对设备水位。
    if (device && (messagesLoading || !loaded.length || !anchoredToLatest || !readViewportActive))
      return undefined;
    const convId = conv.id;
    const deviceTail = device ? loaded.at(-1)?.msgId : undefined;
    const source = messageScope;
    const recovered =
      unreadEntryRetry &&
      unreadEntryRetry.request === unreadDockRequestRef.current &&
      unreadEntryRetry.request.convId === convId &&
      unreadEntryRetry.request.scope === source &&
      unreadEntryRetry.request.chatType === chatType
        ? unreadEntryRetry.row
        : undefined;
    if (
      !recovered &&
      unreadDockRequestRef.current?.convId === convId &&
      unreadDockRequestRef.current.scope === source &&
      unreadDockRequestRef.current.chatType === chatType &&
      unreadDockRequestRef.current.deviceTail === deviceTail
    )
      return undefined;
    const binding = messageBindingRef.current;
    if (!binding) return undefined;
    const request: NonNullable<typeof unreadDockRequestRef.current> = {
      scope: source,
      convId,
      chatType,
      deviceTail,
    };
    unreadDockRequestRef.current = request;
    // 只在「还是同一个会话」时落地结果 —— 用 ref 而非 effect cleanup，
    // 因为 loaded / recentContactsData 的后续变化会重跑本 effect（此时早退），
    // 若用 cleanup 的 cancelled 会把刚拿到、还该用的结果一并丢掉。
    const stillCurrent = () => {
      if (!messagesTabActiveRef.current) {
        if (unreadDockRequestRef.current === request) unreadDockRequestRef.current = null;
        return false;
      }
      return (
        messageScopeRef.current === source &&
        selectedUidRef.current === convId &&
        unreadDockRequestRef.current === request
      );
    };
    const finishSnapshot = (dock: UnreadDock | null, position?: UnreadReadPosition) => {
      if (dock) {
        setUnreadDocks((current) => {
          const previous = current?.scope === source ? current.byConversation : undefined;
          const byConversation = new Map(previous);
          const next = mergeUnreadDock(
            byConversation.get(unreadEntryKey),
            dock,
            position?.latestSeq,
          );
          if (!next) return current;
          byConversation.delete(unreadEntryKey);
          byConversation.set(unreadEntryKey, next);
          while (byConversation.size > 512)
            byConversation.delete(byConversation.keys().next().value!);
          return { scope: source, byConversation };
        });
      }
      setUnreadEntry((current) =>
        current?.key === unreadEntryKey ? { ...current, snapshot: { dock, position } } : current,
      );
    };

    unreadSnapshotPendingRef.current = request;
    (async () => {
      let info: UnreadRows[number] | undefined = recovered;
      const guard = unreadUpdateGuardRef.current;
      const startedAt = guard.revision();
      let startedAutoRead = false;
      try {
        if (device) {
          info = await client.account.getDeviceReadSnapshot.query({
            ...binding,
            chatType,
            uid: convId,
          });
        } else if (!info) {
          info = await readEntryUnreadInfo(chatType, convId);
        }
        // 当前会话已加载到目标最新水位时，转场期间可并发发出已读写入，UI 提交仍等转场落稳。
        const targetLatestSeq = !device && info && !info.readError ? info.latestSeq : null;
        if (
          info &&
          targetLatestSeq !== null &&
          !qqReadOnlyRef.current &&
          readPolicy.current.readSettingsReady &&
          !readPolicy.current.readThroughViewport &&
          document.visibilityState !== 'hidden' &&
          !manualReadPendingRef.current.has(convId) &&
          !initialMessagesPendingRef.current &&
          loaded.some((row) => row.msgSeq === targetLatestSeq) &&
          stillCurrent()
        ) {
          startedAutoRead = true;
          void markVisibleConversationRead(conv, { snapshot: info });
        }
        if (isMobileNavigationBusy()) await waitForMobileNavigationIdle();
      } catch (err) {
        console.error('[unread-dock] getUnreadInfo failed', err);
      } finally {
        if (unreadSnapshotPendingRef.current === request) unreadSnapshotPendingRef.current = null;
      }
      if (!stillCurrent()) return;
      if (!info || info.readError) {
        finishSnapshot(null);
        if (!device) {
          request.retrySnapshot = true;
          requestUnreadRefreshRef.current?.({ chatType, uid: convId });
        }
        return;
      }
      if (device) {
        const position = info.deviceLatest;
        const [, time, id] = position?.split(':') ?? [];
        if (position && loaded.some((row) => row.msgId === id && String(row.sendTime) === time)) {
          await markVisibleConversationRead(conv, { snapshot: info, devicePosition: position });
        }
        if (stillCurrent()) finishSnapshot(null);
        return;
      }

      const readSeq = info.readSeq ?? null;
      const unread = info.unreadCount ?? 0;
      if (guard.accepts(convId, startedAt)) {
        applyUnreadReadPositions([info]);
        if (readPolicy.current.readThroughViewport) {
          // 目录批量读取可能还没返回，首屏用同一次小表结果更新已读水位和未读数。
          applyDirectoryUnread([info], archivedUnreadRef.current);
        }
      }

      const dock = buildUnreadDock({
        conversationType: conv.type,
        highlights: info.highlights,
        readSeq,
        unread,
      });

      if (!startedAutoRead && !qqReadOnlyRef.current && !readPolicy.current.readThroughViewport)
        request.autoRead = { snapshot: info, revision: startedAt };
      finishSnapshot(dock, {
        readSeq: info.readSeq,
        unreadCount: unread,
        latestSeq: info.latestSeq,
      });
    })();
    return undefined;
  }, [
    messagesTabActive,
    readSettingsReady,
    selectedConversation,
    messagesLoading,
    anchoredToLatest,
    readViewportActive,
    loaded,
    markVisibleConversationRead,
    messageScope,
    messageScopeRef,
    messageBindingRef,
    applyUnreadReadPositions,
    applyDirectoryUnread,
    readEntryUnreadInfo,
    unreadSelectionChatType,
    unreadSelectionId,
    unreadEntryKey,
    unreadEntryRetry,
  ]);

  useEffect(() => {
    const request = unreadDockRequestRef.current;
    if (
      !currentUnreadEntry?.snapshot ||
      !messagesTabActive ||
      !readSettingsReady ||
      readThroughViewport ||
      messagesLoading ||
      !loaded.length ||
      !selectedConversation ||
      !request?.autoRead ||
      request.scope !== messageScope ||
      request.convId !== unreadSelectionId ||
      request.chatType !== unreadSelectionChatType
    )
      return;
    const { snapshot, revision } = request.autoRead;
    request.autoRead = undefined;
    void markVisibleConversationRead(selectedConversation, {
      snapshot: unreadUpdateGuardRef.current.accepts(request.convId, revision)
        ? snapshot
        : undefined,
    });
  }, [
    currentUnreadEntry?.snapshot,
    messagesTabActive,
    readSettingsReady,
    readThroughViewport,
    messagesLoading,
    loaded.length,
    selectedConversation,
    messageScope,
    unreadSelectionId,
    unreadSelectionChatType,
    markVisibleConversationRead,
  ]);

  useEffect(() => {
    // 恢复的会话可能在后续分页、隐藏/删除目录中，不能用尚未读齐的目录清掉选择。
    if (
      !contacts.isSuccess ||
      contacts.isFetching ||
      recentHead.isFetching ||
      contacts.hasNextPage ||
      !hiddenSessions.isSuccess ||
      hiddenSessions.isFetching ||
      !deletedSessions.isSuccess ||
      deletedSessions.isFetching ||
      !allGroups.isSuccess ||
      allGroups.isFetching ||
      !topContacts.isSuccess ||
      topContacts.isFetching
    )
      return;
    // Don't auto-open the first conversation: land on the empty placeholder and
    // let the user pick. Only clear a selection that no longer exists — hidden
    // sessions are deliberately absent from `conversations` (see hiddenConversationsById),
    // so they must be exempted here too or this immediately un-selects them right
    // after the hidden-session picker sets them. Same for deleted sessions.
    if (
      shell.activeConversationId &&
      !conversations.some((conversation) => conversation.id === shell.activeConversationId) &&
      !hiddenConversationsById.has(shell.activeConversationId) &&
      !deletedConversationsById.has(shell.activeConversationId)
    ) {
      shell.setActiveConversationId(null);
    }
  }, [
    contacts.isSuccess,
    contacts.isFetching,
    recentHead.isFetching,
    contacts.hasNextPage,
    hiddenSessions.isSuccess,
    hiddenSessions.isFetching,
    deletedSessions.isSuccess,
    deletedSessions.isFetching,
    allGroups.isSuccess,
    allGroups.isFetching,
    topContacts.isSuccess,
    topContacts.isFetching,
    conversations,
    hiddenConversationsById,
    deletedConversationsById,
    shell.activeConversationId,
    shell.setActiveConversationId,
  ]);

  useEffect(() => {
    const selection = selectionRef.current;
    const binding = messageBindingRef.current;
    const scope = messageScopeRef.current;
    if (!selection || !binding || !scope || !messagesTabActive) return;
    const attempted = attemptedReplyNames ?? attemptedReplyMedia;
    const pending = loaded.filter(
      (row) => needsReplyMedia(row, includeReplySnapshotNames) && !attempted.has(row),
    );
    if (!pending.length) return;
    for (const row of pending) attempted.add(row);
    let active = true;
    let completed = 0;
    const current = () =>
      active && messageScopeRef.current === scope && selectionRef.current === selection;
    void (async () => {
      for (let offset = 0; offset < pending.length && current(); offset += 200) {
        const page = pending.slice(offset, offset + 200);
        try {
          const patches = await client.account.replyMedia.query({
            ...binding,
            kind: selection.kind === 'group' ? 'group' : 'c2c',
            conv: selection.id,
            readWindow: selection.readWindow,
            ...(includeReplySnapshotNames ? { includeHistoricalNames: true } : {}),
            msgIds: page.map((row) => row.msgId),
          });
          if (!current()) return;
          completed = offset + page.length;
          const originals = new Map(page.map((row) => [row.msgId, row]));
          const rows = loadedRef.current;
          const next = applyReplyMedia(rows, originals, patches);
          if (next !== rows) {
            next.forEach((row, index) => {
              if (row !== rows[index]) replyMediaRows.set(rows[index]!, row);
            });
            setReplyMediaRevision((revision) => revision + 1);
          }
        } catch (error) {
          if (current()) console.error('[msgs] reply media failed', error);
        }
      }
    })();
    if (includeReplySnapshotNames)
      return () => {
        active = false;
        for (const row of pending.slice(completed)) attempted.delete(row);
      };
  }, [
    loaded,
    messageScope,
    messagesTabActive,
    selectedUid,
    attemptedReplyMedia,
    attemptedReplyNames,
    includeReplySnapshotNames,
    replyMediaRows,
    selectionRef,
    messageBindingRef,
    messageScopeRef,
    loadedRef,
    setReplyMediaRevision,
  ]);

  useMessageWindowDescriptor(messageWindow);

  const previewReconciliationRef = useRef('');
  useEffect(() => {
    if (!messageScope || trackedMessageScope !== messageScope || !trackedConversationId) return;
    const unplaced =
      unplacedRoaming?.conversation.id === trackedConversationId ? unplacedRoaming.messages : [];
    if (!anchoredToLatest && !unplaced.length) return;
    const contact = rawRecentContactsData.find((row) => row.targetUid === trackedConversationId);
    if (!contact) return;
    const candidates = unplaced.length ? [...loaded, ...unplaced] : loaded;
    const newest = latestContactPreviewMessage(contact, candidates);
    const latest =
      newest && canPreviewContactMessage(newest)
        ? newest
        : latestContactPreviewMessage(contact, candidates, canPreviewContactMessage);
    setObservedContactPreviews((previous) =>
      observeContactPreview(previous, contact, latest, anchoredToLatest ? loaded : undefined),
    );
    if (!latest || !recentContactPreviewIsBehind(contact, latest)) return;
    // 漫游摘要独立于 QQ 最近会话表，重读旧表不能补齐它。
    if (latest.source === 'roaming') return;
    const key = JSON.stringify([
      messageScope,
      trackedConversationId,
      latest.msgId,
      latest.msgSeq,
      latest.sendTime,
    ]);
    if (previewReconciliationRef.current === key) return;
    previewReconciliationRef.current = key;
    // 只校准最新页；同一消息只请求一次，失败由刷新队列退避重试。
    refreshRecentHead();
  }, [
    loaded,
    unplacedRoaming,
    anchoredToLatest,
    trackedConversationId,
    trackedMessageScope,
    messageScope,
    rawRecentContactsData,
    refreshRecentHead,
  ]);

  // Scroll the loaded list to a message row by id and briefly flash it.
  const {
    run: runMessageLocate,
    cancel: cancelMessageLocate,
    locating: locatingMessage,
  } = useMessageLocateFeedback(`${messageScope}:${shell.view}:${selectedUid ?? ''}`);
  const scrollToMsgId = useStableCallback(
    (msgId: string, flash: boolean = true, onSettled?: TimelineLocationSettled): boolean => {
      const scroll = nativeMessageScrollRef.current;
      if (!scroll) return false;
      // 本地发送占位被正式记录替换后，仍可使用发送时的 ID 定位。
      const id = msgId.startsWith('optimistic-')
        ? (templateMessages.find((message) => message.outgoingId === msgId)?.id ?? msgId)
        : msgId;
      if (!revealTimelineMessage(scroll, id, flash, onSettled)) return false;
      cachedScrollRef.current = null;
      pendingScrollRestoreRef.current = null;
      return true;
    },
  );
  const confirmMessagePosition = useStableCallback(
    (id: string, flash: boolean = true) =>
      new Promise<TimelineLocationResult>((resolve) => {
        if (!scrollToMsgId(id, flash, resolve)) resolve('unavailable');
      }),
  );

  // Rebuild the loaded window centred on `targetSeq` straight from the DB,
  // discarding whatever is loaded now. Keeps long jumps (reply to an ancient
  // message, or search → jump years back) constant-cost instead of loading
  // everything between the latest and the target.
  //
  // The target seq does NOT have to exist as a row: when QQ never synced it
  // (recalled / deleted / unsynced hole) we STILL swap in the window centred on
  // that seq. Landing there makes the neighbouring rows' seq gap render the
  // clickable 「此处有 N 条消息缺失，点击拉取」 divider, and Toast explains the
  // miss — i.e. the user can pull the missing messages instead of being dumped
  // back at the latest page. 普通未读跳转只要求找到区间内第一条真实消息。
  // 等会话选中后，按实际读取窗口的身份拒收迟到结果。
  const centerWindowOnSeq = useStableCallback(
    (
      conv: string,
      kind: 'group' | 'c2c',
      targetSeq?: string,
      exactRecord?: ChatMsgWire,
      messageId?: string,
      {
        mode,
        importantMessage,
        onMissing,
        readingPosition,
        notification,
      }: Pick<ReplyJumpTarget, 'mode' | 'importantMessage' | 'onMissing'> & {
        readingPosition?: ConversationReadingPosition;
        notification?: true;
      } = {},
    ): Promise<boolean> =>
      runMessageLocate(async (isCurrent) => {
        cancelProxyJump();
        const pushLocateToast = sourceToastPush(
          notificationSource({ kind: 'conversation', conversationKind: kind, conv }),
        );
        const scope = messageScopeRef.current,
          binding = messageBindingRef.current,
          revision = conversationWindows.revision;
        const selection = selectionRef.current;
        if (
          !scope ||
          !binding ||
          selection?.id !== conv ||
          selection.kind !== (kind === 'group' ? 'group' : 'direct')
        )
          return false;
        const current = () =>
          isCurrent() && scope === messageScopeRef.current && selectionRef.current === selection;
        const proxyTarget = messageId?.startsWith('proxy:') ? messageId : undefined;
        const notifyPositionFailure = () =>
          pushLocateToast({ tone: 'info', title: '暂时无法滚动到目标消息' });
        const positionTarget = async (
          id: string,
          rows: MessageWire[],
        ): Promise<TimelineLocationResult | 'filtered'> => {
          if (!notification) return confirmMessagePosition(id);
          const scroll = nativeMessageScrollRef.current;
          const hasMessage = scroll && timelineViewport(scroll)?.hasMessage;
          // 聊天重新挂载时，读取持久隐藏名单的 effect 可能还没刷新可见列表。
          const hidden = loadHiddenMessageIds(conv);
          const visible = (rowId: string) => !hidden.has(rowId) && hasMessage?.(rowId) !== false;
          if (visible(id)) return confirmMessagePosition(id);
          const exact = findTimelineMessageById(rows, id, targetSeq);
          const nearby = targetSeq
            ? nearestBySeq(
                rows.filter((row) => visible(timelineRowKey(row))),
                targetSeq,
              )
            : null;
          const sameSeqPlaceholder =
            exact && !isRenderableMessage(exact) && nearby?.msgSeq === targetSeq;
          if (nearby) {
            const result = await confirmMessagePosition(timelineRowKey(nearby), sameSeqPlaceholder);
            if (!current() || result === 'cancelled') return 'cancelled';
            if (sameSeqPlaceholder && result === 'positioned') return result;
          }
          pushLocateToast({
            tone: 'info',
            title: '这条消息在聊天中不可显示',
            detail: '已打开对应会话。',
          });
          return 'filtered';
        };
        const revealLoadedTarget = async (id: string) => {
          if (entryLoadingRef.current || messagesLoading) return;
          const exact = findTimelineMessageById(loadedRef.current, id, targetSeq);
          if (!exact) return;
          const result = await positionTarget(timelineRowKey(exact), loadedRef.current);
          if (!current()) return 'cancelled';
          if (result === 'positioned') {
            selection.explicitWindow = true;
            setMissingJumpSeq(null);
          }
          return result;
        };
        const loadedTarget = proxyTarget ?? (notification ? messageId : undefined);
        if (loadedTarget) {
          const result = await revealLoadedTarget(loadedTarget);
          if (!current() || result === 'cancelled' || result === 'filtered') return false;
          if (result === 'positioned') return true;
          if (notification && result === 'unavailable') {
            notifyPositionFailure();
            return false;
          }
        }
        const query = {
          ...binding,
          readWindow: selection.readWindow,
          deferReplyMedia: true,
          kind,
          conv,
        };
        const readWindow = async (): Promise<[ChatMsgWire[], ChatMsgWire[]]> =>
          targetSeq
            ? Promise.all([
                // listBefore 不含边界，加 1 才能把目标算进这一页。
                client.account.listBefore.query({
                  ...query,
                  beforeSeq: String(BigInt(targetSeq) + 1n),
                  limit: PAGE_SIZE,
                }),
                client.account.listAfter.query({ ...query, afterSeq: targetSeq, limit: PAGE_SIZE }),
              ])
            : [await client.account.listLatest.query({ ...query, limit: PAGE_SIZE }), []];
        // 先登记身份，落库事件可能在定点查询返回之前到达。
        let resolveAvailable: ((value: boolean) => void) | undefined;
        const available = proxyTarget
          ? new Promise<boolean>((resolve) => {
              resolveAvailable = resolve;
            })
          : undefined;
        const wait =
          proxyTarget && resolveAvailable
            ? { scope, selection, id: proxyTarget, resolve: resolveAvailable }
            : null;
        if (wait) pendingProxyJump.current = wait;
        let before: ChatMsgWire[];
        let after: ChatMsgWire[];
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          [before, after] = await readWindow();
          if (!current()) return false;
          if (
            proxyTarget &&
            available &&
            resolveAvailable &&
            !before.some((row) => proxyNoticeIdentity(row) === proxyTarget)
          ) {
            const loaded = await revealLoadedTarget(proxyTarget);
            if (!current() || loaded === 'cancelled' || loaded === 'filtered') return false;
            if (loaded === 'positioned') return true;
            timeout = setTimeout(() => resolveAvailable?.(true), 30_000);
            if (!(await available) || !current()) return false;
            const settled = await revealLoadedTarget(proxyTarget);
            if (!current() || settled === 'cancelled' || settled === 'filtered') return false;
            if (settled === 'positioned') return true;
            [before, after] = await readWindow();
          }
        } catch (err) {
          if (!current()) return false;
          if (notification && !loadedRef.current.length) setMessagesLoading(false);
          console.error('[centerWindowOnSeq] fetch failed', err);
          pushToast({
            system: false,
            tone: 'info',
            durationKind: 'failure',
            title: mode === 'firstUnread' ? '未读消息加载失败' : '目标消息加载失败',
            detail:
              mode === 'firstUnread'
                ? err instanceof Error
                  ? err.message
                  : String(err)
                : '暂时无法读取这段聊天记录，可重试定位。',
            action: {
              label: '重试定位',
              icon: 'conversation',
              run: () => {
                if (
                  scope === messageScopeRef.current &&
                  selectionRef.current === selection &&
                  messagesTabActiveRef.current
                )
                  void centerWindowOnSeq(conv, kind, targetSeq, exactRecord, messageId, {
                    mode,
                    importantMessage,
                    onMissing,
                    readingPosition,
                    notification,
                  });
              },
            },
          });
          return false;
        } finally {
          clearTimeout(timeout);
          if (pendingProxyJump.current === wait) pendingProxyJump.current = null;
        }
        if (!current()) return false;

        const seen = new Set<string>();
        let merged: MessageWire[] = [];
        // before is DESC (newest-first) incl. centre → reverse to ASC; after is ASC.
        for (const m of [...before.map(toMessageWire).reverse(), ...after.map(toMessageWire)]) {
          if (seen.has(timelineRowKey(m))) continue;
          seen.add(timelineRowKey(m));
          merged.push(m);
        }

        if (exactRecord && !merged.some((message) => message.msgId === exactRecord.msgId))
          merged.unshift(toMessageWire(exactRecord));
        const exactId = messageId ?? exactRecord?.msgId;
        const findTarget = () => {
          if (mode === 'firstUnread' && targetSeq) return firstUnreadMessage(merged, targetSeq);
          if (exactId) return findTimelineMessageById(merged, exactId, targetSeq);
          if (targetSeq) return findUnreadMessage(merged, targetSeq, importantMessage);
        };
        let target = findTarget();
        const autoContext = () =>
          preferenceValue('autoFetchMissingMessages') || preferenceValue('autoFetchMissingContext');
        let contextFetchFailed = false;
        if (!target && targetSeq && !proxyTarget && autoContext()) {
          try {
            const rows = await fetchMissingContext(
              targetSeq,
              preferenceValue('missingMessageContextCount'),
              (range) =>
                client.account.fetchGapMessages.query({ ...binding, kind, conv, ...range }),
              () => current() && autoContext(),
            );
            if (!current()) return false;
            merged = mergeRoamingTimeline(
              kind,
              merged,
              rows
                .filter((row) => kind === 'group' || row.ntSeqVerified === true)
                .map((row) => ({ ...toMessageWire(row), source: 'roaming' as const })),
            );
            target = findTarget();
          } catch (error) {
            if (!current()) return false;
            contextFetchFailed = true;
            pushLocateToast({
              tone: 'warning',
              title: '自动拉取上下文失败',
              detail: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (!current()) return false;
        if (!target && mode === 'firstUnread') {
          pushLocateToast({
            tone: 'info',
            durationKind: 'failure',
            title: '未找到可定位的未读消息',
            detail: '本地未读区间暂无可用消息，可稍后重试或拉取缺失消息。',
          });
          return false;
        }
        if (target) setMissingJumpSeq(null);

        const atLatest =
          after.length < PAGE_SIZE && (!exactRecord || BigInt(targetSeq ?? '0') > 0n);
        // Update the live-subscription's window descriptor synchronously: a
        // db-changed tick between this setLoaded and the passive windowRef effect
        // must not see the stale (anchored, old-minSeq) descriptor and replace our
        // freshly-jumped window via refreshWindow's listFrom.
        selection.explicitWindow = true;
        entryLoadingRef.current = false;
        entryScrollIntentRef.current = null;
        cachedScrollRef.current = null;
        pendingScrollRestoreRef.current = null;
        windowRef.current = { minSeq: merged[0]?.msgSeq ?? null, anchored: atLatest };
        loadedRef.current = merged;
        verifiedWindowRowsRef.current = merged;
        loadedRevisionRef.current = revision;
        windowVerifiedAtRef.current = Date.now();
        // 目标和这次提交的窗口同帧交付，避免先绘制在旧的滚动坐标上。
        flushSync(() => {
          setLoaded(merged);
          setMessagesLoading(false);
          setLoadingNewerMessages(false);
          setInitialReadingPosition(undefined);
          setHasOlder(before.length >= PAGE_SIZE);
          setHasNewer(!atLatest);
          setAnchoredToLatest(atLatest);
        });
        // Exact row present → flash it. Otherwise fall back to the nearest real
        // message: the clickable gap divider sits right beside it.
        if (!current()) return false;
        if (!targetSeq && exactId) {
          const result = target
            ? await positionTarget(timelineRowKey(target), merged)
            : await confirmMessagePosition(exactId);
          if (!current() || result === 'cancelled' || result === 'filtered') return false;
          if (result === 'unavailable') notifyPositionFailure();
          return result === 'positioned';
        }
        const anchor = target ?? (targetSeq ? nearestBySeq(merged, targetSeq) : undefined);
        if (!target && targetSeq) {
          if (!contextFetchFailed) onMissing?.();
          setMissingJumpSeq(targetSeq);
          pushLocateToast({
            tone: 'info',
            durationKind: 'success',
            title: '原消息不在本地或已失效',
            detail: anchor
              ? '已定位到附近，可在缺口条上点击拉取。'
              : '当前也没有可定位的附近消息。',
          });
        }
        if (anchor) {
          const scroll = nativeMessageScrollRef.current;
          if (readingPosition && scroll) {
            restoreReadingPosition(scroll, {
              ...readingPosition,
              anchorId: timelineRowKey(anchor),
            });
            return true;
          }
          const result = target
            ? await positionTarget(timelineRowKey(anchor), merged)
            : await confirmMessagePosition(timelineRowKey(anchor), false);
          if (!current() || result === 'cancelled' || result === 'filtered') return false;
          if (
            target &&
            result === 'unavailable' &&
            (notification || exactId || importantMessage || mode === 'firstUnread')
          ) {
            notifyPositionFailure();
            return false;
          }
        }
        return Boolean(target);
      }),
  );

  // Scroll the loaded message list to a reply target, then briefly flash it. The
  // 40003 anchor lives in a different reply field per kind (verified against the
  // live DB): group → origMsgSeq (47402); c2c → origMsgIndex (47419).
  //
  // Fast vs. slow is decided from the loaded window's seq range — there is no
  // paging probe. The window is a contiguous seq range (holes are recalled /
  // deleted rows, which no fetch can bring back), so:
  //   - target in the window                 → scroll + flash (fast path)
  //   - inside [minSeq, maxSeq] but absent   → a hole: toast, then scroll to the
  //     nearest neighbour so the clickable 「消息缺失，点击拉取」 divider shows
  //   - outside the range                    → rebuild a centred window (slow
  //     path, constant-cost 2 queries). If the target turns out to be a hole
  //     there too, we still land beside it and toast.
  const jumpToSeq = useCallback(
    async (jumpTarget: ReplyJumpTarget): Promise<boolean> => {
      const sel = selectionRef.current;
      if (!sel) {
        return false;
      }
      cancelProxyJump();
      closeForwardWindows();
      cancelMessageLocate();
      setMissingJumpSeq(null);
      if (jumpTarget.msgId) {
        const exact = findTimelineMessageById(
          loadedRef.current,
          jumpTarget.msgId,
          jumpTarget.seq == null ? undefined : String(jumpTarget.seq),
        );
        if (exact && scrollToMsgId(timelineRowKey(exact))) return true;
      }
      const notFound = (anchored = false): void => {
        pushToast({
          tone: 'info',
          durationKind: 'success',
          title: '原消息不在本地或已失效',
          source: notificationSource({
            kind: 'conversation',
            conversationKind: sel.kind === 'group' ? 'group' : 'c2c',
            conv: sel.id,
          }),
          detail: anchored
            ? '已定位到附近，可在缺口条上点击拉取。'
            : '该消息可能已被撤回、删除或未同步。',
        });
      };
      const kind: 'group' | 'c2c' = sel.kind === 'group' ? 'group' : 'c2c';
      const positive = (value: unknown): string | undefined =>
        /^\d+$/.test(String(value)) && BigInt(String(value)) > 0n ? String(value) : undefined;
      let rawSeq =
        kind === 'group'
          ? (positive(jumpTarget.seq) ?? positive(jumpTarget.index))
          : (positive(jumpTarget.index) ?? positive(jumpTarget.seq));
      const replyMsgId = positive(jumpTarget.replyMsgId);
      if (
        kind === 'c2c' &&
        !positive(jumpTarget.index) &&
        (positive(jumpTarget.clientSeq) || replyMsgId)
      ) {
        try {
          rawSeq =
            (await client.account.resolveReplySeq.query({
              kind: 'c2c',
              conv: sel.id,
              clientSeq: positive(jumpTarget.clientSeq),
              replyMsgId,
              senderUid: jumpTarget.senderUid?.trim() || undefined,
              senderUin: positive(jumpTarget.senderUin),
              sendTime: positive(jumpTarget.sendTime),
            })) ?? undefined;
        } catch (error) {
          console.error('[reply-jump] resolution failed', error);
          rawSeq = undefined;
        }
        if (selectionRef.current !== sel) return false;
      } else if (kind === 'group' && !rawSeq && replyMsgId) {
        try {
          rawSeq =
            (await client.account.resolveReplySeq.query({
              kind: 'group',
              conv: sel.id,
              replyMsgId,
            })) ?? undefined;
        } catch (error) {
          console.error('[reply-jump] resolution failed', error);
          rawSeq = undefined;
        }
        if (selectionRef.current !== sel) return false;
      }
      if (rawSeq === undefined || rawSeq === null || rawSeq === '') {
        notFound();
        return false;
      }
      const targetSeq = String(rawSeq);

      const here =
        !jumpTarget.msgId &&
        findUnreadMessage(loadedRef.current, targetSeq, jumpTarget.importantMessage);
      if (here && scrollToMsgId(timelineRowKey(here))) return true;

      const current = loadedRef.current;
      const minSeq = current[0]?.msgSeq;
      const maxSeq = current[current.length - 1]?.msgSeq;
      let targetNum: bigint | null = null;
      try {
        targetNum = BigInt(targetSeq);
      } catch {
        targetNum = null;
      }
      if (minSeq && maxSeq) {
        if (targetNum === null) {
          notFound();
          return false;
        }
        if (targetNum >= BigInt(minSeq) && targetNum <= BigInt(maxSeq)) {
          if (jumpTarget.mode === 'firstUnread') {
            const first = firstUnreadMessage(current, targetSeq);
            if (first && scrollToMsgId(timelineRowKey(first))) return true;
          }
          if (
            jumpTarget.msgId ||
            jumpTarget.importantMessage ||
            preferenceValue('autoFetchMissingMessages') ||
            preferenceValue('autoFetchMissingContext')
          ) {
            return centerWindowOnSeq(
              sel.id,
              kind,
              targetSeq,
              undefined,
              jumpTarget.msgId,
              jumpTarget,
            );
          }
          // 在已加载范围内却没有这一行 ⇒ 一条被撤回/删除/从未同步的「空消息」。
          // 不把用户丢回原地：滚到最近的邻居，并挂一条「点击拉取」的缺口条，
          // 同时 Toast 说明原因。
          notFound(true);
          jumpTarget.onMissing?.();
          setMissingJumpSeq(targetSeq);
          const anchor = nearestBySeq(current, targetSeq);
          if (anchor) scrollToMsgId(timelineRowKey(anchor), false);
          return false;
        }
      }

      return centerWindowOnSeq(sel.id, kind, targetSeq, undefined, jumpTarget.msgId, jumpTarget);
    },
    [
      centerWindowOnSeq,
      scrollToMsgId,
      pushToast,
      cancelMessageLocate,
      cancelProxyJump,
      selectionRef,
      loadedRef,
    ],
  );

  const [regexSearch, setRegexSearch] = useState(false);
  const regexSnapshotRef = useRef<RegexSearchSnapshot | null>(null);
  const searchQuery = shell.query.trim();
  const searchAccountKey = noticeAccountKey || openedUin;
  useEffect(() => {
    setRegexSearch(false);
    regexSnapshotRef.current = null;
  }, [searchAccountKey]);
  const [searchResourceGroup, setSearchResourceGroup] = useState<{
    accountKey: string;
    resource: 'group-files' | 'group-albums';
    group: SearchFileGroup | null;
    fromPicker: boolean;
  } | null>(null);
  const activeSearchResourceGroup =
    searchResourceGroup?.accountKey === searchAccountKey ? searchResourceGroup : null;
  const searchOpenedSettings = useRef<string | null>(null);
  const returnFromSearchTarget = useRef(false);
  const globalSearch = useGlobalSearch(
    regexSearch ? '' : searchQuery,
    searchCategories,
    searchAccountKey,
    searchSources,
  );
  const searchHistory = useSearchHistory(
    searchAccountKey || null,
    Boolean(searchFocused && !searchDismissed && !searchQuery && !regexSearch),
  );
  const searchReturn = useSearchReturn(
    searchAccountKey,
    searchQuery,
    searchCategories,
    searchSources,
  );
  const handleSearchReturnKey = useStableCallback((event: KeyboardEvent) => {
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      !searchDismissed ||
      !returnFromSearchTarget.current ||
      (!searchReturn.target && !(regexSearch && regexSnapshotRef.current)) ||
      settingsOpen ||
      topSurface(document) ||
      useAppLock.getState().locked ||
      (event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable="true"]') &&
        !event.target.closest('.composer-editor'))
    )
      return;
    returnFromSearchTarget.current = false;
    event.preventDefault();
    restoreGlobalSearch();
  });
  useEffect(() => {
    // 挂在 document 冒泡阶段，确保从全局搜索跳入会话后按 Esc 先回到搜索，不被 window 阶段的关闭会话兜底抢先消费。
    document.addEventListener('keydown', handleSearchReturnKey);
    const leaveTarget = () => {
      returnFromSearchTarget.current = false;
    };
    document.addEventListener('pointerdown', leaveTarget, true);
    return () => {
      document.removeEventListener('keydown', handleSearchReturnKey);
      document.removeEventListener('pointerdown', leaveTarget, true);
    };
  }, [handleSearchReturnKey, searchAccountKey]);
  useEffect(() => {
    if (searchQuery) setSearchDismissed(false);
  }, [searchQuery]);

  // Jump to a conversation, optionally centred on a message seq (files / chat
  // records). When no seq anchor exists, just open the chat (+toast on demand).
  const jumpToConvSeq = useStableCallback(
    (
      kind: 'group' | 'c2c',
      conv: string,
      seq?: string,
      toastOnMissingSeq = false,
      record?: ChatMsgWire,
      messageId?: string,
      searchTarget?: {
        preferredView?: ConversationView;
        retainChatRecords?: boolean;
        notification?: true;
      },
    ): void => {
      setSearchDismissed(true);
      if (!conv) return;
      pendingSearchJumpRef.current = null;
      cancelProxyJump();
      cancelMessageLocate();
      closeForwardWindows();
      if (!searchTarget?.retainChatRecords) setChatRecordsTarget(null);
      setGroupSidebarPopover(null);
      setMobileConversationList(false);
      const { notification } = searchTarget ?? {};
      if (notification) setSurfaceNavigation((value) => value + 1);
      const fromSearch = Boolean(searchTarget && !notification);
      const feed = [
        ...(conversationViewsRef.current?.official ?? []),
        ...(conversationViewsRef.current?.service ?? []),
      ].find((row) => row.id === conv || (row.type === 'direct' && row.otherUser.id === conv));
      setSpecialChat(null);
      if (feed && (feed.directoryKind === 'official' || feed.directoryKind === 'service')) {
        locateConversationInView(feed.id, fromSearch ? feed.directoryKind : undefined, fromSearch);
        setArkFeedState({
          kind: feed.directoryKind,
          conversationId: feed.id,
          title: conversationRowName(feed),
          anchorId: messageId,
        });
        shell.switchView('messages', 'detail');
        return;
      }
      locateConversationInView(conv, searchTarget?.preferredView, fromSearch);
      setArkFeedState(null);
      if (notification && (seq || messageId)) {
        pendingSearchJumpRef.current = { conv, kind, seq, record, messageId, notification };
        shell.selectConversation(conv);
        return;
      }
      const selection = selectionRef.current;
      const alreadyOpen =
        messagesTabActive &&
        selection?.id === conv &&
        selection.kind === (kind === 'group' ? 'group' : 'direct');
      if (
        messageId &&
        alreadyOpen &&
        !entryLoadingRef.current &&
        !messagesLoading &&
        (windowRef.current.anchored || !messageId.startsWith('optimistic-'))
      ) {
        const exact = findTimelineMessageById(loadedRef.current, messageId, seq);
        if (scrollToMsgId(exact ? timelineRowKey(exact) : messageId)) {
          selection.explicitWindow = true;
          setMissingJumpSeq(null);
          shell.selectConversation(conv);
          return;
        }
      }
      if (!seq && !messageId) {
        if (toastOnMissingSeq) {
          pushToast({
            tone: 'info',
            durationKind: 'success',
            title: '未找到该消息位置',
            source: notificationSource({ kind: 'conversation', conversationKind: kind, conv }),
            detail: '该消息可能已被撤回或删除。',
          });
        }
        shell.selectConversation(conv);
        return;
      }
      if (alreadyOpen) {
        // Already open — jump straight away.
        shell.selectConversation(conv);
        void centerWindowOnSeq(conv, kind, seq, record, messageId);
        return;
      }
      // 等目标会话的窗口挂载后再执行定位。
      pendingSearchJumpRef.current = { conv, kind, seq, record, messageId };
      shell.selectConversation(conv);
    },
  );

  const jumpToNotificationMessage = useStableCallback(
    (kind: 'group' | 'c2c', conv: string, seq?: string, msgId?: string) => {
      const scope = messageScope;
      settingsNavigation.navigate(() => {
        if (scope === messageScopeRef.current)
          jumpToConvSeq(kind, conv, seq, false, undefined, msgId, { notification: true });
      });
    },
  );

  const jumpToSearchConversation = useCallback(
    (
      kind: 'group' | 'c2c',
      id: string,
      seq?: string,
      messageId?: string,
      toastOnMissingSeq = false,
      preferredView?: ConversationView,
    ) => {
      returnFromSearchTarget.current = true;
      jumpToConvSeq(kind, id, seq, toastOnMissingSeq, undefined, messageId, { preferredView });
    },
    [jumpToConvSeq],
  );

  const handleOpenGroupFiles = useCallback(
    (conversation: Extract<Conversation, { type: 'group' }>) => {
      const group = {
        code: conversation.id,
        name: displayGroupName(conversation.group, conversation.id),
      };
      if (
        resolveWorkspaceFeature(
          { id: 'groups.files', group },
          messageScope,
          messageScopeRef.current,
        ).status !== 'available'
      )
        return;
      setGroupSidebarPopover(null);
      openGroupResourceWindow({
        kind: 'files',
        groupCode: group.code,
        groupName: group.name,
        onJumpToMessage: (sequence, messageId) =>
          jumpToConvSeq('group', conversation.id, sequence, false, undefined, messageId),
      });
    },
    [messageScope, messageScopeRef, openGroupResourceWindow, jumpToConvSeq],
  );

  const rememberSearchGroup = useStableCallback(
    ({
      code,
      name,
      remark,
      view,
    }: {
      code: string;
      name: string;
      remark?: string | null;
      view?: ConversationView;
    }) => {
      const known =
        conversations.some((conversation) => conversation.id === code) ||
        hiddenConversationsById.has(code) ||
        deletedConversationsById.has(code);
      if (!known)
        setTemporaryConversations((current) =>
          current[code]
            ? current
            : {
                ...current,
                [code]: {
                  appearedAt: Date.now(),
                  conversation: {
                    id: code,
                    type: 'group',
                    updatedAt: new Date(0).toISOString(),
                    hidden: view === 'hidden',
                    deleted: view === 'deleted',
                    otherUser: null,
                    group: {
                      id: code,
                      name: name || code,
                      remark: remark || null,
                      identityLabel: 'Group',
                      identityValue: code,
                      avatarUrl: groupAvatarSrc(code),
                      announcement: null,
                      memberCount: 0,
                      role: 'member',
                    },
                    members: [],
                    preference: fallbackPreference,
                    unreadCount: 0,
                    lastMessage: null,
                  },
                },
              },
        );
    },
  );

  const openGroupHistoryMessage = useStableCallback(
    (group: { code: string; name: string }, anchor: { msgId: string; msgSeq: string }) => {
      rememberSearchGroup(group);
      setMemberCard(null);
      jumpToSearchConversation(
        'group',
        group.code,
        anchor.msgSeq === '0' ? undefined : anchor.msgSeq,
        anchor.msgId,
      );
    },
  );

  // Click a search hit: resolve conversation key + kind,
  // then jump. Files additionally carry a seq anchor.
  const openSearchHit = useCallback(
    (hit: SearchHit): void => {
      returnFromSearchTarget.current = true;
      setSearchDismissed(true);
      setSearchFocused(false);
      if ((hit.category === 'contact' || hit.category === 'group') && hit.target) {
        if (hit.target.kind === 'guild') {
          setMobileConversationList(false);
          locateConversationInView(`guild:${hit.target.nodeId}`, 'guild', true);
          setSpecialChat('guild');
          setArkFeedState(null);
          setGuildSearchTarget({
            kind: 'guildMessage',
            nodeId: hit.target.nodeId,
            msgId: '',
            msgSeq: '',
            revision: crypto.randomUUID(),
          });
          shell.switchView('messages', 'detail');
        } else {
          locateConversationInView(
            `virtual:${hit.target.kind}:${hit.target.ownerId}`,
            'clone',
            true,
          );
          setMobileConversationList(false);
          setSpecialChat(null);
          setCloneSearchTarget(null);
          setVirtualOpen({ kind: hit.target.kind, id: hit.target.ownerId, revision: Date.now() });
          shell.switchView('agentlab', 'detail');
        }
        return;
      }
      if (isContentSearchHit(hit)) {
        setSearchDismissed(true);
        const target = hit.target;
        const revision = createMediaId('search');
        switch (target.kind) {
          case 'qzonePost':
          case 'qzoneAlbum':
          case 'qzoneComment':
            setQzoneSpaceRequest({
              accountUin: user.identityValue,
              uin: target.uin,
              revision,
              target:
                target.kind === 'qzonePost' || target.kind === 'qzoneComment'
                  ? {
                      kind: 'post',
                      uin: target.uin,
                      tid: target.tid,
                      ...(target.kind === 'qzoneComment'
                        ? {
                            commentId: target.commentId,
                            parentCommentId: target.parentCommentId,
                            replyId: target.replyId,
                            commentText: hit.content,
                          }
                        : {}),
                    }
                  : { kind: 'album', uin: target.uin, topicId: target.albumId },
            });
            shell.switchView('qzone', 'open');
            break;
          case 'mailMessage':
            setMailOpenTarget({ id: target.id, folderId: target.folderId, revision });
            shell.switchView('mail', 'open');
            break;
          case 'guildMessage':
            setMobileConversationList(false);
            locateConversationInView(`guild:${target.nodeId}`, 'guild', true);
            setSpecialChat('guild');
            setArkFeedState(null);
            setGuildSearchTarget({ ...target, revision });
            shell.switchView('messages', 'detail');
            break;
          case 'marketEmoji':
            // 商城表情已并入个性装扮的「商城表情」页签，搜索直达该页签。
            setDressUpTarget({
              kind: 'emoji',
              pack: { id: target.packId, name: hit.title },
              revision,
            });
            openShellPage('dressup');
            break;
        }
        return;
      }
      if (hit.category === 'collection') {
        setSearchDismissed(true);
        setCollectionSearchTarget({ cid: hit.cid, revision: Date.now() });
        shell.switchView('collections', 'open');
        return;
      }
      if (isGeneratedSearchHit(hit)) {
        setSearchDismissed(true);
        if (hit.category === 'assistantMessage' && hit.sessionId) {
          locateConversationInView(`assistant:${hit.sessionId}`, 'assistant', true);
          openAssistantConversation(hit.sessionId, { ...hit });
        } else {
          locateConversationInView(`virtual:${hit.kind}:${hit.ownerId}`, 'clone', true);
          setMobileConversationList(false);
          setSpecialChat(null);
          setCloneSearchTarget({ ...hit });
          shell.switchView('agentlab', 'detail');
        }
        return;
      }
      if (hit.category === 'contact') {
        if (hit.hasConversation || hit.chatType === 103 || hit.chatType === 118) {
          const id = hit.chatType === 118 ? `service:${hit.uid}` : hit.uid;
          const preferred =
            hit.chatType === 103
              ? 'official'
              : hit.chatType === 118
                ? 'service'
                : hit.conversationView;
          if (hit.chatType === 103 || hit.chatType === 118) {
            locateConversationInView(id, preferred, true);
            setSpecialChat(null);
            setArkFeedState({
              kind: hit.chatType === 103 ? 'official' : 'service',
              conversationId: id,
              title: hit.remark || hit.nick || hit.uin || hit.uid,
            });
            shell.switchView('messages', 'detail');
          } else {
            if (
              !conversations.some((row) => row.id === id) &&
              !hiddenConversationsById.has(id) &&
              !deletedConversationsById.has(id)
            )
              setTemporaryConversations((current) => ({
                ...current,
                [id]: {
                  appearedAt: Date.now(),
                  conversation: {
                    id,
                    type: 'direct',
                    directoryKind: 'qq',
                    hidden: preferred === 'hidden',
                    deleted: preferred === 'deleted',
                    chatType: hit.chatType,
                    otherUser: {
                      id,
                      username: hit.nick || id,
                      displayName: hit.remark || hit.nick || hit.uin || id,
                      identityLabel: hit.uin ? 'QQ' : 'UID',
                      identityValue: hit.uin || id,
                      avatarUrl: resolveAvatar({ uin: hit.uin, profileAvatarUrl: hit.avatarUrl }),
                    },
                    group: null,
                    members: [],
                    updatedAt: '',
                    preference: fallbackPreference,
                    unreadCount: 0,
                    lastMessage: null,
                  },
                },
              }));
            jumpToSearchConversation('c2c', id, undefined, undefined, false, preferred);
          }
          return;
        }
        const anchor = document.querySelector('.weq-titlebar-search')?.getBoundingClientRect();
        setMemberCard({
          member: {
            id: hit.uid,
            identityLabel: 'QQ',
            identityValue: hit.uin,
            username: hit.nick || hit.uin || hit.uid,
            displayName: hit.remark || hit.nick || hit.uin || hit.uid,
            avatarUrl: resolveAvatar({ uin: hit.uin, profileAvatarUrl: hit.avatarUrl }),
          },
          anchor: { x: anchor?.left ?? 24, y: anchor?.bottom ?? 48 },
          groupContext: hit.groups[0]
            ? { code: hit.groups[0].groupCode, name: hit.groups[0].groupName }
            : null,
        });
        return;
      }
      if (hit.category === 'group') {
        rememberSearchGroup({
          code: hit.groupCode,
          name: hit.name,
          remark: hit.remark,
          view: hit.conversationView,
        });
        jumpToSearchConversation(
          'group',
          hit.groupCode,
          undefined,
          undefined,
          false,
          hit.conversationView,
        );
        return;
      }
      const kind: 'group' | 'c2c' =
        hit.category === 'conversation'
          ? hit.chatType === 2
            ? 'group'
            : 'c2c'
          : hit.category === 'friend'
            ? 'c2c'
            : hit.category === 'groupMember'
              ? 'group'
              : hit.source === 'group'
                ? 'group'
                : 'c2c';
      const conv =
        hit.category === 'conversation' || hit.category === 'file'
          ? hit.targetUid
          : hit.category === 'friend'
            ? hit.uid
            : hit.category === 'groupMember'
              ? hit.groupCode
              : hit.targetUid;
      if (hit.category === 'file') {
        jumpToSearchConversation(kind, conv, hit.msgSeq || undefined, hit.msgId, true);
      } else {
        jumpToSearchConversation(kind, conv);
      }
    },
    [
      jumpToSearchConversation,
      rememberSearchGroup,
      shell,
      user.identityValue,
      conversations,
      hiddenConversationsById,
      deletedConversationsById,
      openShellPage,
      locateConversationInView,
      openAssistantConversation,
    ],
  );

  // 群关键词通知被点击：主进程唤起窗口并记下一个「打开该群、跳到该 seq」的请求，
  // 这里领走并走同一套跳转。每次信号可能积压多条，领到空为止。
  useEffect(() => {
    let cancelled = false;
    const drain = () => {
      void (async () => {
        for (;;) {
          let jump: { groupCode: string; msgSeq: string; msgId?: string } | null = null;
          try {
            jump = await client.bootstrap.consumeGroupKeywordJump.query();
          } catch {
            return;
          }
          if (cancelled || !jump) return;
          jumpToNotificationMessage('group', jump.groupCode, jump.msgSeq, jump.msgId);
        }
      })();
    };
    const sub = client.bootstrap.onGroupKeywordJump.subscribe(undefined, {
      onData() {
        drain();
      },
      onError(err) {
        console.error('[keyword] onGroupKeywordJump subscription error', err);
      },
    });
    // 订阅建立前主进程可能已积压了跳转（例如窗口刚被通知唤起），先领一次。
    drain();
    return () => {
      cancelled = true;
      sub.unsubscribe();
    };
  }, [jumpToNotificationMessage]);

  useEffect(() => {
    const open = (event: Event) => {
      const notice = (event as CustomEvent<WebNotice>).detail;
      if (
        !notice ||
        notice.uin !== user.identityValue ||
        notice.configId !== noticeConfig.data?.configId
      )
        return;
      if (notice.kind === 'mail') {
        if (notice.mail)
          setMailOpenTarget({
            ...notice.mail,
            revision: String(Date.now()),
          });
        openMailView();
      } else if (notice.target)
        jumpToNotificationMessage(
          notice.target.kind,
          notice.target.conv,
          notice.target.seq || undefined,
          notice.target.msgId,
        );
    };
    window.addEventListener(WEB_NOTICE_OPEN, open);
    return () => window.removeEventListener(WEB_NOTICE_OPEN, open);
  }, [jumpToNotificationMessage, openMailView, user.identityValue, noticeConfig.data?.configId]);

  // 撤回通知被点击：主进程唤起窗口并记下「打开该会话、跳到该 seq」，这里领走。
  // 私聊 / 群聊共用同一条跳转（与群关键词通知同一套机制）。
  useEffect(() => {
    let cancelled = false;
    const drain = () => {
      void (async () => {
        for (;;) {
          let jump: { kind: 'c2c' | 'group'; conv: string; seq?: string; msgId?: string } | null =
            null;
          try {
            jump = await client.bootstrap.consumeConversationJump.query();
          } catch {
            return;
          }
          if (cancelled || !jump) return;
          jumpToNotificationMessage(jump.kind, jump.conv, jump.seq || undefined, jump.msgId);
        }
      })();
    };
    const sub = client.bootstrap.onConversationJump.subscribe(undefined, {
      onData() {
        drain();
      },
      onError(err) {
        console.error('[recall] onConversationJump subscription error', err);
      },
    });
    drain();
    return () => {
      cancelled = true;
      sub.unsubscribe();
    };
  }, [jumpToNotificationMessage]);

  const { requestOlderMessages, requestNewerMessages, failedStage, retryEntry, readingPosition } =
    useConversationWindowEntry(messageWindow, {
      selectedConversation,
      selectedUid,
      isDirect,
      isGroup,
      messagesTabActive,
      resumeReadingPosition: displaySettings.data?.readFromFirstUnread ?? false,
      centerWindowOnSeq,
    });
  const jumpToReadingPosition = useCallback(async () => {
    const scroll = nativeMessageScrollRef.current;
    const selection = selectionRef.current;
    if (!readingPosition || !scroll || !selection || selection.id !== selectedUid) return false;
    const { anchorId, anchorSeq } = readingPosition;
    if (
      anchorId &&
      (timelineViewport(scroll)?.offset(anchorId) !== undefined || messageElement(scroll, anchorId))
    ) {
      restoreReadingPosition(scroll, readingPosition);
      visitedHistoryRef.current = true;
      return true;
    }
    const positioned = anchorSeq
      ? await centerWindowOnSeq(
          selection.id,
          selection.kind === 'group' ? 'group' : 'c2c',
          anchorSeq,
          undefined,
          anchorId,
          { readingPosition },
        )
      : false;
    if (positioned && selectionRef.current === selection) visitedHistoryRef.current = true;
    return positioned;
  }, [
    centerWindowOnSeq,
    nativeMessageScrollRef,
    readingPosition,
    selectedUid,
    selectionRef,
    visitedHistoryRef,
  ]);
  const readingPositionTarget =
    unreadSelectionId !== null &&
    readSettingsReady &&
    !displaySettings.data?.readFromFirstUnread &&
    readingPosition &&
    (readingPosition.anchorSeq ||
      loaded.some((row) => timelineRowKey(row) === readingPosition.anchorId))
      ? JSON.stringify([
          readingPosition.anchorId,
          readingPosition.anchorSeq,
          Math.round(readingPosition.offset ?? 0),
          readingPosition.alignToEnd,
          Math.round(readingPosition.bottomInset ?? 0),
        ])
      : undefined;
  const readingPrompt = useReadingJumpPrompt(messageScope, {
    conversation: unreadEntryKey,
    target: readingPositionTarget,
    mode: readingJumpMode,
  });
  // 目标已是选中的会话，但从联系人等页面返回时不会重新触发会话首屏读取。
  useEffect(() => {
    const jump = pendingSearchJumpRef.current;
    if (
      !messagesTabActive ||
      !jump ||
      jump.notification ||
      jump.conv !== selectedUid ||
      jump.kind !== (isGroup ? 'group' : 'c2c')
    )
      return;
    pendingSearchJumpRef.current = null;
    void centerWindowOnSeq(jump.conv, jump.kind, jump.seq, jump.record, jump.messageId);
  }, [messagesTabActive, selectedUid, isGroup, pendingSearchJumpRef, centerWindowOnSeq]);

  const runPendingNotificationJump = useStableCallback(() => {
    const jump = pendingSearchJumpRef.current;
    const scroll = nativeMessageScrollRef.current;
    if (
      !jump?.notification ||
      !messagesTabActive ||
      (mobileLayout && mobileConversationList) ||
      selectionRef.current?.id !== jump.conv ||
      selectionRef.current.kind !== (jump.kind === 'group' ? 'group' : 'direct') ||
      !scroll?.isConnected ||
      scroll.dataset.snapshotConversation !==
        JSON.stringify([user.id, selectionRef.current.kind, jump.conv])
    )
      return;
    pendingSearchJumpRef.current = null;
    void centerWindowOnSeq(jump.conv, jump.kind, jump.seq, jump.record, jump.messageId, {
      notification: true,
    });
  });
  const captureNotificationTimeline = useStableCallback((element: HTMLDivElement | null) => {
    captureNativeTimeline(element);
    if (element && pendingSearchJumpRef.current?.notification)
      queueMicrotask(runPendingNotificationJump);
  });
  useEffect(() => {
    runPendingNotificationJump();
  }, [
    runPendingNotificationJump,
    messageScope,
    messagesTabActive,
    mobileLayout,
    mobileConversationList,
    selectedUid,
    isDirect,
    isGroup,
    surfaceNavigation,
  ]);

  useLayoutEffect(
    () => cancelProxyJump,
    [messageScope, selectedUid, messagesTabActive, cancelProxyJump],
  );
  useEffect(() => {
    const jump = pendingProxyJump.current;
    if (jump && findTimelineMessageById(loaded, jump.id)) jump.resolve(true);
  }, [loaded]);

  function updateConversationPreference(
    conversationId: string,
    key: keyof ConversationPreference,
    value: boolean,
  ): void {
    const pushToast = sourceToastPush(
      conversationNotificationSource(conversations.find((row) => row.id === conversationId)),
    );
    if (key === 'pinned' && conversationId.startsWith('merged:')) {
      if (!messageScope || currentAccountScope() !== messageScope) {
        pushToast({ tone: 'error', title: '账号状态未就绪，请稍后重试置顶' });
        return;
      }
      void patchAccountRecords('pins', { [conversationId]: value }).catch((error) => {
        if (messageScopeRef.current !== messageScope) return;
        pushToast({
          tone: 'error',
          title: '聚合入口置顶状态保存失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      });
      return;
    }
    if (key === 'pinned' && !conversationId.startsWith('virtual:')) {
      const conversation =
        conversations.find((row) => row.id === conversationId) ??
        hiddenConversationsById.get(conversationId) ??
        contactDirectoryConversations.find((row) => row.id === conversationId);
      const target = conversationRoamingTarget(conversation);
      if (!target) {
        pushToast({ tone: 'error', title: '该会话没有可用的 QQ 置顶目标' });
        return;
      }
      if (!pinSession.available || pinSession.busy) {
        pushToast({
          tone: 'info',
          durationKind: pinSession.busy ? 'success' : 'failure',
          title: pinSession.busy ? '请等待当前置顶操作完成' : 'QQ 在线能力未就绪，未改变置顶状态',
        });
        return;
      }
      void pinSession.run(
        (binding) =>
          pinMutation.mutateAsync({
            ...binding,
            target:
              target.kind === 'group'
                ? { kind: 'group', groupId: Number(target.conv) }
                : { kind: 'c2c', uid: target.conv },
            enabled: value,
          }),
        undefined,
        {
          backgroundRefresh: true,
          readbackSuccessText: value ? '已置顶' : '已取消置顶',
          source: conversationNotificationSource(conversation),
          readback: async () => {
            const result = await topContacts.refetch();
            if (result.error) throw result.error;
            return result.data?.some((row) => row.targetId === conversationId) === value;
          },
        },
      );
      return;
    }
    setConversationPrefs((current) => ({
      ...current,
      [conversationId]: {
        ...fallbackPreference,
        ...conversations.find((conversation) => conversation.id === conversationId)?.preference,
        ...current[conversationId],
        [key]: value,
      },
    }));
  }

  /**
   * 从表情面板目录里抽出「能按超级表情发」的 faceId → packId/stickerId。
   *
   * 面板 overview 的形状随分组嵌套，这里不写死结构：递归扫出带 `sticker===true`
   * 且 `id/packId/stickerId` 齐全的项。`(packId, stickerId)` 不唯一，所以键必须是
   * faceId（`id`）。
   */
  function collectSuperStickers(value: unknown, out: Map<string, ComposerSuperSticker>): void {
    if (Array.isArray(value)) {
      for (const item of value) collectSuperStickers(item, out);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (
      record.sticker === true &&
      typeof record.id === 'string' &&
      typeof record.packId === 'string' &&
      record.packId &&
      typeof record.stickerId === 'string' &&
      record.stickerId
    ) {
      out.set(record.id, {
        packId: record.packId,
        stickerId: record.stickerId,
        ...(typeof record.desc === 'string' ? { desc: record.desc } : {}),
        ...(typeof record.stickerType === 'number' ? { stickerType: record.stickerType } : {}),
      });
    }
    for (const child of Object.values(record)) collectSuperStickers(child, out);
  }

  /**
   * 发消息（输入框主链路）。
   *
   * `body` 是输入框序列化正文（文本 / @ / 引用 / 表情 / 图片 / 视频 / 语音 / 文件 /
   * 弹射表情 / AI 声聊… 都可能在里面），`locals` 是其中媒体 / 文件的本地句柄。
   * 这里把它翻成协议元素（见 {@link buildComposerSendPlan}）再分派 IPC：
   *   - `elements` → `account.sendElements`（媒体在服务层真实上传）；
   *   - `file`     → `account.sendFile`（独立文件管线，需要本机路径）；
   *   - `aiVoice`  → `account.sendAiVoice`（0x929b_0，合成即发送，仅群聊）。
   *
   * 失败一律抛错，服务端拒绝也不算成功。输入区在提交时交接内容；失败消息保留
   * 原稿与重新编辑入口，不自动回填或覆盖下一条草稿。
   */
  const repeatContext = useRef<string | null>(selectedConversation?.id ?? null);
  const [forwardBatch, setForwardBatch] = useState<{
    account: string;
    configId?: string;
    messages: Message[];
    sourceKind?: ForwardChatKind;
    includeReplyExcerpt: boolean;
  } | null>(null);
  const openSequentialForward = useStableCallback(
    async (messages: Message[], conversation?: Conversation) => {
      if (forwardReview.review) return;
      if (forwardPreparation.current) {
        pushToast({
          key: 'forward-prepare-busy',
          tone: 'info',
          durationKind: 'success',
          title: '正在准备上一批消息，请稍候',
        });
        return;
      }
      forwardPreparation.current = true;
      forwardReplyExcerpt.current = false;
      const scope = forwardReviewScopeRef.current;
      const prepared = new Map<string, NonNullable<Message['composerDraft']>>();
      const assessments = new Map<string, MessageBatchDecision>();
      const stopHint = startForwardPreparationHint('正在准备转发内容');
      try {
        for (const message of messages) {
          if (scope !== forwardReviewScopeRef.current || messageScopeRef.current !== messageScope)
            return;
          const draft = failedForwardDraft(message);
          if (!draft) continue;
          try {
            const locals = await resolveFailedForwardMedia(draft);
            const stickers = new Map<string, ComposerSuperSticker>();
            if (composerNeedsStickerCatalog(draft.body))
              collectSuperStickers(await client.account.emojiPanel.overview.query(), stickers);
            buildComposerSendPlan({ body: draft.body, locals, superStickers: stickers });
            prepared.set(message.id, { body: draft.body, locals });
          } catch (error) {
            assessments.set(message.id, {
              label: '原稿或附件不可用',
              detail: composerSendError(error),
            });
          }
        }
        stopHint();
        if (scope !== forwardReviewScopeRef.current) return;
        const accepted = await reviewForwardSelection(
          'forward',
          messages,
          conversation,
          assessments,
        );
        if (!accepted?.length || scope !== forwardReviewScopeRef.current) return;
        setForwardBatch({
          account: user.identityValue,
          configId,
          sourceKind:
            conversation?.type === 'group'
              ? 'group'
              : conversation?.type === 'direct'
                ? 'c2c'
                : undefined,
          includeReplyExcerpt: forwardReplyExcerpt.current,
          messages: structuredClone(
            accepted.map((message) => {
              const draft = prepared.get(message.id);
              return draft ? { ...message, composerDraft: draft } : message;
            }),
          ),
        });
      } catch (error) {
        pushToast({ tone: 'error', title: '准备转发失败', detail: composerSendError(error) });
      } finally {
        stopHint();
        forwardPreparation.current = false;
      }
    },
  );
  const openForwardTarget = (target: MfTarget) => {
    if (useViewState.getState().openedUin !== user.identityValue) {
      pushToast({
        tone: 'warning',
        durationKind: 'success',
        message: '请先切回转发时的账号再打开对话',
        source: notificationSource(
          { kind: 'app', target: { kind: 'view', view: 'home' } },
          '查看账号与来源',
          null,
        ),
      });
      return;
    }
    openNotificationSource(
      notificationSource(
        {
          kind: 'conversation',
          conversationKind: target.kind,
          conv: target.id,
          dismissTaskPanel: true,
        },
        '打开转发目标会话',
        pinSession.binding,
      ),
    );
  };
  repeatContext.current = selectedConversation?.id ?? null;
  useEffect(() => {
    repeatContext.current = selectedConversation?.id ?? null;
    return () => {
      repeatContext.current = null;
    };
  }, [selectedConversation?.id]);

  /** 逐条转发的视频封面要和原片一样按源消息的身份现签：带上本地 msgId 与源会话。 */
  function repeatVideoCoverContext(
    message: Pick<Message, 'msgId' | 'conversationId'>,
    conversation?: Conversation,
  ) {
    const conv = conversation
      ? conversation.type === 'group'
        ? (conversation.group?.identityValue ?? conversation.id)
        : conversation.otherUser?.id
      : message.conversationId;
    return {
      ...(message.msgId ? { msgId: message.msgId } : {}),
      ...(conv && !conv.startsWith('forward:') ? { conv } : {}),
      ...(conversation?.type === 'group'
        ? { scene: 'group' as const }
        : conversation?.type === 'direct'
          ? { scene: 'c2c' as const }
          : {}),
    };
  }

  async function repeatMessage(message: Message, conversation: Conversation): Promise<void> {
    const context = conversation.id;
    if (repeatContext.current !== context) throw new Error('会话已切换，未发送。');
    const sourceFile = singleChatFile(message);
    const elements = ((message as Message & { qqElements?: RepeatElement[] }).qqElements ?? []).map(
      (element) =>
        sourceFile && element.type === 'file'
          ? { ...element, data: { ...element.data, chatFile: sourceFile } }
          : element,
    );
    const videoCoverContext = repeatVideoCoverContext(message, conversation);
    await sendMessage(messageBody(elements), undefined, {
      elements,
      plan: () =>
        prepareRepeatPlan(
          elements,
          conversation,
          message.createdAt,
          () => repeatContext.current === context,
          undefined,
          videoCoverContext,
        ),
    });
  }

  async function prepareRepeatPlan(
    source: RepeatElement[],
    conversation: Conversation,
    createdAt: string,
    isCurrent: () => boolean,
    signal?: AbortSignal,
    videoCoverContext?: {
      msgId?: string;
      conv?: string;
      scene?: 'group' | 'c2c';
      peerUid?: string;
    },
  ) {
    const elements = await resolveMentions(source, conversation, isCurrent);
    const stickers = new Map<string, ComposerSuperSticker>();
    if (repeatNeedsStickerCatalog(elements))
      collectSuperStickers(await client.account.emojiPanel.overview.query(), stickers);
    const images = await repeatImageSources(
      elements,
      Date.parse(createdAt),
      signal,
      undefined,
      videoCoverContext,
    );
    if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
    return repeatSendPlan(
      elements,
      stickers,
      conversation.type === 'group',
      images,
      isDatalineUid(conversation.id),
    );
  }

  async function resolveMentions(
    elements: RepeatElement[],
    conversation: Conversation,
    isCurrent = () => repeatContext.current === conversation.id,
  ): Promise<RepeatElement[]> {
    const members =
      selectedConversation?.id === conversation.id ? currentGroupMembers : conversation.members;
    const people: MentionIdentity[] = members.map((member) => ({
      uid: member.id,
      uin: member.identityValue,
      nick: member.nick,
    }));
    people.push({
      uid: user.uid ?? user.id,
      uin: user.identityValue,
      nick: selfProfile.data?.nick,
    });
    for (const [uid, profile] of profileByUid)
      if (!people.some((person) => person.uid === uid))
        people.push({
          uid,
          uin: String(profile.uin ?? ''),
          nick: profile.nick,
        });
    const uids = new Set<string>();
    const uins = new Set<string>();
    const groupUids = new Set(members.map((member) => member.id));
    const visit = (list: RepeatElement[]) => {
      for (const element of list) {
        const data = element.data ?? {};
        if (element.type === 'at') {
          const uid = String(data.atTargetUid ?? '');
          const uin = String(data.atTargetUin ?? '');
          if (
            uid &&
            uid !== 'all' &&
            (conversation.type === 'group'
              ? !groupUids.has(uid)
              : !people.some((person) => person.uid === uid))
          )
            uids.add(uid);
          else if (!uid && isMemberUin(uin)) uins.add(uin);
        }
        if (Array.isArray(data.origElements)) visit(data.origElements);
      }
    };
    visit(elements);
    if (conversation.type === 'group') {
      const ids = [...uids];
      const numbers = [...uins];
      for (let offset = 0; offset < Math.max(ids.length, numbers.length); offset += 200) {
        if (!isCurrent()) throw new Error('会话已切换，未继续解析提及。');
        const rows = [
          ...(ids.slice(offset, offset + 200).length
            ? await client.account.getGroupMembersByUids.query({
                groupCode: conversation.id,
                uids: ids.slice(offset, offset + 200),
              })
            : []),
          ...(numbers.slice(offset, offset + 200).length
            ? await client.account.getGroupMembersByUins.query({
                groupCode: conversation.id,
                uins: numbers.slice(offset, offset + 200),
              })
            : []),
        ];
        for (const row of rows) {
          const member = mapGroupMemberWire(row);
          people.unshift({
            uid: member.id,
            uin: member.identityValue,
            nick: member.nick,
          });
        }
      }
    }
    if (!isCurrent()) throw new Error('会话已切换，未继续解析提及。');
    return resolveMentionLabels(elements, people);
  }

  async function resolveOriginalForwardReply(
    message: Message,
    kind: ForwardChatKind,
    conv: string,
    data: Record<string, unknown>,
    expectedAccountUin: string,
    expectedAccountConfigId: string | undefined,
    isCurrent: () => boolean,
  ) {
    const lookup = forwardReplyLookup(kind, data);
    let seq = lookup.index ? String(lookup.index) : null;
    const senderUid = typeof data.origSenderUid === 'string' ? data.origSenderUid.trim() : '';
    if (!seq && lookup.clientSeq && (senderUid || lookup.senderUin || lookup.sendTime)) {
      seq = await client.account.resolveReplySeq.query({
        conv,
        clientSeq: String(lookup.clientSeq),
        senderUid: senderUid || undefined,
        senderUin: lookup.senderUin ? String(lookup.senderUin) : undefined,
        sendTime: lookup.sendTime ? String(lookup.sendTime) : undefined,
      });
    }
    if (!seq || !isCurrent()) return;
    const { items } = await client.account.readSelectionRange.query({
      kind,
      conv,
      startSeq: seq,
      endSeq: seq,
      limit: 2,
      expectedAccountUin,
      expectedAccountConfigId,
    });
    if (!isCurrent()) return;
    const matches = items.filter(
      (row) =>
        row.msgId !== (message.msgId ?? message.id) &&
        !row.deletedKind &&
        !row.recall &&
        !grayTipOf(row) &&
        matchesForwardReply(kind, data, row),
    );
    if (matches.length === 1) return originalForwardReplyTarget(kind, matches[0]!);
  }

  async function forwardMessage(
    message: Message,
    target: MfTarget,
    signal: AbortSignal,
    account = forwardBatch?.account,
    expectedAccountConfigId?: string,
    reply?: { receipt?: ForwardReceipt; includeExcerpt: boolean; sourceKind?: ForwardChatKind },
  ) {
    const scope = messageScopeRef.current;
    const isCurrent = () =>
      !signal.aborted &&
      scope === messageScopeRef.current &&
      account === useViewState.getState().openedUin;
    if (!isCurrent()) throw new ForwardNotSubmitted('账号已切换或转发已停止');
    const reason = forwardMessageBlockReason(message);
    if (reason) throw new ForwardNotSubmitted(reason);
    const destination = conversations.find((item) => item.id === target.id);
    if (!destination || destination.type === 'merged')
      throw new ForwardNotSubmitted('目标会话已不存在');
    const draft = failedForwardDraft(message);
    const file = draft ? undefined : singleChatFile(message);
    if (file) {
      const peer = sendTargetOf(destination);
      if (!peer) throw new Error('此会话暂不支持转发文件');
      const sourceConfigId = expectedAccountConfigId ?? configId;
      if (!sourceConfigId) throw new Error('账号来源未就绪，请重新打开会话');
      const id = `optimistic-${mfId('file')}`;
      const element = message.qqElements?.find((item) => item.type === 'file');
      const existingMsgIds = loadedRef.current.map((row) => row.msgId);
      setOptimisticMessages((current) => [
        ...current,
        {
          id,
          convId: target.id,
          afterSeq: outgoingAfterSeq(target.id),
          body: message.body,
          elements: [
            {
              type: 'file',
              data: {
                fileName: file.name,
                fileSize: element?.data?.fileSize,
                ...(file.token ? { fileToken: file.token } : {}),
                chatFile: file,
              },
            },
          ],
          state: 'sending',
          at: Date.now(),
        },
      ]);
      const patch = (update: Partial<OptimisticMessage>) =>
        setOptimisticMessages((current) =>
          current.map((item) => (item.id === id ? { ...item, ...update } : item)),
        );
      try {
        const sent = await forwardWithFileConfirmation<SentChatFileForward>(
          (confirmed) =>
            client.account.forwardChatFiles.mutate({
              ...outgoingReceipt(id),
              expectedAccountUin: user.identityValue,
              expectedAccountConfigId: sourceConfigId,
              peerType: peer.peerType,
              targetId: peer.targetId,
              ...(peer.tempGroupCode ? { tempGroupCode: peer.tempGroupCode } : {}),
              confirmed,
              content: { mode: 'single', source: file },
            }),
          target.name,
          isCurrent,
        );
        if (!sent) {
          setOptimisticMessages((current) => current.filter((item) => item.id !== id));
          throw new Error('已取消转发此文件');
        }
        if (!('file' in sent)) throw new Error('未收到文件转发结果');
        const keys = expectedKeysOf({
          peerType: peer.peerType,
          targetId: peer.targetId,
          ...sent.file,
          ok: true,
        });
        if (keys.seqRejected) throw new Error('QQ 未分配消息序号，文件转发结果未确认');
        patch({ state: 'sent', fileSync: { fileId: sent.file.fileId, existingMsgIds }, ...keys });
        return sent.file;
      } catch (error) {
        patch({ state: 'failed', error: composerSendError(error) });
        throw error;
      }
    }
    const quote = reply && forwardReplyData(message);
    const kind = destination.type === 'group' ? 'group' : 'c2c';
    const prefix =
      quote && reply && account
        ? await resolveForwardReplyPrefix({
            data: quote,
            kind,
            uin: account,
            receipt: reply.receipt,
            includeExcerpt: reply.includeExcerpt,
            original:
              !message.forwardSnapshot &&
              message.conversationId === destination.id &&
              reply.sourceKind === kind
                ? () =>
                    resolveOriginalForwardReply(
                      message,
                      kind,
                      destination.id,
                      quote,
                      account,
                      expectedAccountConfigId,
                      isCurrent,
                    ).catch(() => undefined)
                : undefined,
          })
        : undefined;
    if (draft)
      return sendMessage(
        draft.body,
        draft.locals,
        undefined,
        destination,
        isCurrent,
        expectedAccountConfigId,
        undefined,
        prefix,
      );
    const source = (
      (message as Message & { qqElements?: RepeatElement[] }).qqElements ?? []
    ).filter((element) => element.type !== 'reply');
    return sendMessage(
      messageBody(source),
      undefined,
      {
        elements: source,
        plan: () =>
          prepareRepeatPlan(
            source,
            destination,
            message.createdAt,
            isCurrent,
            signal,
            repeatVideoCoverContext(message),
          ),
      },
      destination,
      isCurrent,
      expectedAccountConfigId,
      undefined,
      prefix,
    );
  }

  const resumeForwardRef = useRef<(id: string, plan: ForwardPlan) => Promise<void>>(() =>
    Promise.resolve(),
  );
  resumeForwardRef.current = (id, plan) => {
    const { uin, configId: source } = plan.scope;
    if (!source || uin !== user.identityValue || source !== configId)
      throw new Error('请回到原账号和数据源继续。');
    if (sendBlockedReason) throw new Error(sendBlockedReason);
    if (plan.kind === 'merged') {
      const sourceScope = messageScopeRef.current;
      return runMergeForwardTask({
        draft: plan.draft,
        targets: plan.targets,
        binding: { expectedAccountUin: uin, expectedAccountConfigId: source },
        send: forwardMergeDraft,
        isCurrent: () =>
          sourceScope === messageScopeRef.current && uin === useViewState.getState().openedUin,
        resume: { id, plan },
      }).then(() => undefined);
    }
    if (!conversations.some((item) => item.id === plan.target.id && item.type !== 'merged'))
      throw new Error('目标会话尚未加载或已不存在。');
    return startSequentialForward({
      scope: plan.scope,
      targets: [plan.target],
      messages: plan.messages,
      options: plan.options,
      sourceKind: plan.sourceKind,
      includeExcerpt: plan.includeExcerpt,
      onOpenTarget: openForwardTarget,
      onSend: (message, target, signal, receipt) =>
        forwardMessage(message, target, signal, uin, source, {
          receipt,
          includeExcerpt: plan.includeExcerpt,
          sourceKind: plan.sourceKind,
        }),
      resume: { id, plan },
    }).done;
  };
  useEffect(() => {
    if (configId)
      return registerForwardResumeHandler({ uin: user.identityValue, configId }, (id, plan) =>
        resumeForwardRef.current(id, plan),
      );
  }, [configId, user.identityValue]);

  function outgoingFontRequest(
    target: ReturnType<typeof sendTargetOf>,
    elements: readonly unknown[],
  ): NonNullable<PreparedChatFont> | 'configured' | undefined {
    if (!target || isDatalineUid(target.targetId) || !hasOutgoingText(elements)) return;
    const settings = utils.bootstrap.getSettings.getData();
    if (settings?.showMessageFont === false) return;
    const fontSize = settings?.composerFont?.size;
    if (target.peerType === 'group' && developmentDressTools && fontSize === 'mixed')
      return 'configured';
    if (target.peerType === 'group' && developmentDressTools) {
      const choice = settings?.composerFont?.choice;
      if (typeof choice === 'number') {
        const installed = utils.account.dressup.getState
          .getData()
          ?.manifest.fonts.some(({ itemId }) => itemId === choice);
        if (installed && choice > 0 && choice <= 0xffff)
          return { fontId: choice, fontId2Raw: encodeSelectedDressFont(choice) };
        return 'configured';
      }
      if (choice === 'legacy-dress') return 'configured';
    }
    if (target.peerType === 'group' && settings?.defaultMessageFont !== 'plain')
      return 'configured';
  }

  function outgoingFontDecoration(font: PreparedChatFont): Message['decoration'] {
    if (!font) return undefined;
    return {
      ...font,
      bubbleId: utils.account.dressup.getState.getData()?.own.bubbleId ?? 0,
      widgetId: 0,
    };
  }

  async function prepareOutgoingFont(
    target: NonNullable<ReturnType<typeof sendTargetOf>>,
    request: NonNullable<ReturnType<typeof outgoingFontRequest>>,
    optimisticId: string,
    isCurrent: () => boolean,
    expectedAccountConfigId?: string,
  ): Promise<PreparedChatFont> {
    if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
    const font =
      request === 'configured'
        ? await client.account.prepareChatFont.query({
            ...target,
            expectedAccountUin: user.identityValue,
            expectedAccountConfigId,
          })
        : request;
    if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
    if (!font || font.fontId === 0) return font;

    const ids = { fontId: font.fontId, bubbleId: 0, widgetId: 0 };
    const installed = utils.account.dressup.getState
      .getData()
      ?.manifest.fonts.find((entry) => entry.itemId === font.fontId);
    const cached = utils.account.dressup.resolveMsgDecoration.getData(ids)?.font;
    if (installed && !cached)
      utils.account.dressup.resolveMsgDecoration.setData(ids, {
        font: installed,
        bubble: null,
        widget: null,
      });
    const resolved =
      cached ??
      installed ??
      (await utils.account.dressup.resolveMsgDecoration
        .fetch(ids, { staleTime: Infinity, retry: false })
        .then(
          (data) => data.font,
          () => null,
        ));
    if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
    if (!resolved) return font;

    const lease = injectFontCss(font.fontId, resolved, true);
    // 字形就绪后由已经回显的消息行接续持有，QQ 回读复用同一字形。
    await lease.ready;
    if (!isCurrent()) {
      lease();
      throw new Error('账号或会话已切换，未发送');
    }
    const releases = composerPreviewReleases.current.get(optimisticId) ?? [];
    releases.push(lease);
    composerPreviewReleases.current.set(optimisticId, releases);
    return font;
  }

  /** 无本机路径的文件附件在发送期间也保留浏览器 Blob 地址，待回读接管后随预览释放。 */
  function withOutgoingFilePreviews(
    optimisticId: string,
    body: string,
    locals: LocalMediaRef[] | undefined,
  ): LocalMediaRef[] | undefined {
    if (!locals?.length) return locals;
    const fileKeys = new Set<string>();
    for (const element of composerTextToElements(body) as Record<string, unknown>[]) {
      if (element.kind !== 'file') continue;
      const key = localKeyOf(element);
      if (key) fileKeys.add(key);
    }
    if (!fileKeys.size) return locals;
    const created: string[] = [];
    const next = locals.map((local) => {
      if (!fileKeys.has(local.key) || local.path || local.previewUrl) return local;
      const blob =
        local.file ?? (local.bytes?.length ? new Blob([new Uint8Array(local.bytes)]) : undefined);
      if (!blob) return local;
      const previewUrl = URL.createObjectURL(blob);
      created.push(previewUrl);
      return { ...local, previewUrl };
    });
    if (created.length) {
      const releases = composerPreviewReleases.current.get(optimisticId) ?? [];
      for (const url of created) releases.push(() => releaseObjectUrl(url));
      composerPreviewReleases.current.set(optimisticId, releases);
    }
    return created.length ? next : locals;
  }

  async function cancelOutgoing(message: Message): Promise<void> {
    const binding = pinSession.binding;
    if (!binding) return;
    if (message.optimistic === 'queued') {
      if (!outgoingQueue.current.cancel(message.id)) return;
      outgoingActive.current.get(message.id)?.abort();
      outgoingActive.current.delete(message.id);
      removeOutgoing(message.id);
      return;
    }
    if (
      message.optimistic !== 'sending' &&
      !(message.optimistic === 'sent' && message.outgoingUpload)
    )
      return;
    const operation = outgoingReceipt.operation(message.id);
    if (!operation) {
      const controller = outgoingActive.current.get(message.id);
      if (!controller) return;
      controller.abort();
      outgoingActive.current.delete(message.id);
      outgoingQueue.current.cancel(message.id, true);
      removeOutgoing(message.id);
      return;
    }
    try {
      const result = await client.account.cancelOutgoing.mutate({ ...binding, id: operation });
      if (result === 'cancelled') {
        outgoingActive.current.get(message.id)?.abort();
        outgoingActive.current.delete(message.id);
        outgoingQueue.current.cancel(message.id, true);
        removeOutgoing(message.id);
      } else if (result === 'upload-stopped') {
        setOptimisticMessages((rows) =>
          rows.map((row) => (row.id === message.id ? { ...row, outgoingUpload: false } : row)),
        );
        pushToast({ tone: 'info', durationKind: 'success', message: '已停止上传，闪传卡片仍保留' });
      } else if (result === 'submitted' || result === 'missing') {
        if (message.outgoingUpload)
          setOptimisticMessages((rows) =>
            rows.map((row) => (row.id === message.id ? { ...row, outgoingUpload: false } : row)),
          );
        pushToast({
          tone: 'info',
          durationKind: 'success',
          message: '消息已提交或结果待确认，无法取消',
        });
      }
    } catch (error) {
      pushToast({
        tone: 'warning',
        message: '无法确认取消结果，请核对原消息',
        detail: composerSendError(error),
      });
    }
  }

  async function sendComposerMessage(
    body: string,
    locals?: LocalMediaRef[],
    onAccepted?: () => void,
  ): Promise<void> {
    const conversation = selectedConversation;
    if (!conversation) return;
    // 阻止快捷操作与旧回调在受限时提前准备字体或生成待发送的气泡。
    if (sendBlockedReason) throw new Error(sendBlockedReason);
    const account = openedUin;
    const scope = messageScopeRef.current;
    const submission: FontAwareSubmission = {
      id: `optimistic-${mfId('msg')}`,
      draft: { body, locals },
      started: false,
      accepted: false,
      afterSeq: outgoingAfterSeq(conversation?.id),
      at: Date.now(),
    };
    const controller = beginOutgoing(submission.id);
    let render = { body: '消息未发送', elements: [] as unknown[] };
    try {
      const renderLocals = withOutgoingFilePreviews(submission.id, body, locals);
      render = buildOptimisticRender({
        body,
        locals: renderLocals ?? [],
        superStickers: new Map(),
      });
    } catch {
      // 原稿仍交给发送计划校验，失败时保留编辑和重试入口。
    }
    const isCurrent = () =>
      !controller.signal.aborted &&
      useViewState.getState().openedUin === account &&
      messageScopeRef.current === scope;
    const target = sendTargetOf(conversation);
    const fontRequest = outgoingFontRequest(target, render.elements);
    const expectedAccountConfigId = pinSession.binding?.expectedAccountConfigId;
    const needsFontPreparation = Boolean(fontRequest && sendAvailable);
    submission.mediaSend = outgoingMediaSend(
      render.elements,
      { name: conversationRowName(conversation), type: conversation.type },
      scope,
    );
    submission.pictures = outgoingPicturePreviews(render.elements);
    // 会话切换时输入框会释放自己的持有，已发气泡仍需要这些 Blob。
    const urls = new Set(
      submission.pictures?.urls.filter((url): url is string => Boolean(url?.startsWith('blob:'))),
    );
    if (urls.size) {
      const releases = composerPreviewReleases.current.get(submission.id) ?? [];
      releases.push(...[...urls].map(retainObjectUrl));
      composerPreviewReleases.current.set(submission.id, releases);
    }
    setOptimisticMessages((current) => [
      ...current,
      {
        id: submission.id,
        convId: conversation.id,
        afterSeq: submission.afterSeq,
        ...render,
        composerDraft: submission.draft,
        mediaSend: submission.mediaSend,
        state: 'queued',
        at: submission.at ?? Date.now(),
      },
    ]);
    function prepareQueuedFont() {
      if (!needsFontPreparation || !target || !fontRequest) return;
      return prepareOutgoingFont(
        target,
        fontRequest,
        submission.id,
        isCurrent,
        expectedAccountConfigId,
      ).then(
        (font) => {
          if (font) {
            const decoration = outgoingFontDecoration(font);
            setOptimisticMessages((current) =>
              current.map((item) => (item.id === submission.id ? { ...item, decoration } : item)),
            );
          }
          return { font };
        },
        (error: unknown) => ({ error }),
      );
    }
    let fontPreparation = prepareQueuedFont();
    outgoingQueue.current.add(
      submission.id,
      conversation.id,
      async () => {
        setOptimisticMessages((current) =>
          current.map((item) =>
            item.id === submission.id
              ? {
                  ...item,
                  state: 'sending',
                  hostReceived: false,
                  transferId: undefined,
                  error: undefined,
                }
              : item,
          ),
        );
        try {
          fontPreparation ??= prepareQueuedFont();
          if (fontPreparation) {
            const result = await fontPreparation;
            if ('error' in result) {
              fontPreparation = undefined;
              if (isCurrent() && !submission.mediaSend) {
                const pushToast = sourceToastPush(conversationNotificationSource(conversation));
                pushToast({
                  tone: 'error',
                  message: '发送失败',
                  detail: composerSendError(result.error),
                });
              }
              throw result.error;
            }
            submission.preparedChatFont = result.font;
          }
          await sendMessage(
            body,
            locals,
            undefined,
            conversation,
            isCurrent,
            expectedAccountConfigId,
            submission,
          );
        } catch (error) {
          if (outgoingCancelled(error) || controller.signal.aborted) {
            removeOutgoing(submission.id);
            return;
          }
          setOptimisticMessages((current) =>
            current.map((item) =>
              item.id === submission.id && !item.seqRejected
                ? {
                    ...item,
                    state: 'failed',
                    error: composerSendError(error),
                  }
                : item,
            ),
          );
          throw error;
        }
        if (submission.accepted && isCurrent()) onAccepted?.();
        finishOutgoing(submission.id, controller);
      },
      outgoingBlocksQueue(render.elements),
    );
  }

  async function sendMessage(
    body: string,
    locals?: LocalMediaRef[],
    repeated?: {
      plan: ComposerSendPlan | (() => Promise<ComposerSendPlan>);
      elements: RepeatElement[];
    },
    destination?: Conversation,
    isCurrent = () => repeatContext.current === selectedConversation?.id,
    expectedAccountConfigId = pinSession.binding?.expectedAccountConfigId,
    submission?: FontAwareSubmission,
    forwardPrefix?: ForwardReplyPrefix,
  ): Promise<ForwardReceipt | undefined> {
    if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
    const conversation = destination ?? selectedConversation;
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    if (!conversation) {
      pushToast({ tone: 'warning', durationKind: 'success', message: '没有选中的会话' });
      throw new Error('no conversation');
    }
    let mediaSend = submission?.mediaSend;
    const target = sendTargetOf(conversation);
    if (!target) {
      if (!mediaSend)
        pushToast({
          tone: 'warning',
          message: '这个会话不支持发送消息',
          durationKind: 'success',
          detail: '服务号 / 公众号这类聚合会话不能作为发送目标。',
        });
      throw new Error(mediaSend ? '这个会话不支持发送附件' : 'unsupported conversation');
    }
    const blocked = sendOnlineBlockedNotice('发送消息');
    if (blocked) {
      if (!mediaSend)
        pushToast({
          tone: 'warning',
          message: blocked.message,
          detail: blocked.detail,
        });
      throw new Error(mediaSend ? blocked.detail : 'qq offline');
    }

    // 正文回显与请求共用字体快照，目录、媒体和提及仍在回显后准备。
    const fileExistingMsgIds = loadedRef.current.map((message) => message.msgId);
    const optimisticId = submission?.id ?? `optimistic-${mfId('msg')}`;
    const controller = beginOutgoing(optimisticId);
    const current = isCurrent;
    isCurrent = () => !controller.signal.aborted && current();
    const operationRequest = outgoingReceipt(optimisticId);
    let preparedChatFont = submission?.preparedChatFont;
    if (submission) submission.started = true;
    const render = submission
      ? undefined
      : repeated
        ? { body, elements: repeated.elements }
        : buildOptimisticRender({
            body,
            locals: withOutgoingFilePreviews(optimisticId, body, locals) ?? [],
            superStickers: new Map(),
          });
    if (render) {
      mediaSend = outgoingMediaSend(
        render.elements,
        { name: conversationRowName(conversation), type: conversation.type },
        messageScopeRef.current,
      );
      const fontRequest = outgoingFontRequest(target, render.elements);
      if (fontRequest)
        preparedChatFont = await prepareOutgoingFont(
          target,
          fontRequest,
          optimisticId,
          isCurrent,
          expectedAccountConfigId,
        );
      const pending: OptimisticMessage = {
        id: optimisticId,
        convId: conversation.id,
        afterSeq: outgoingAfterSeq(conversation.id),
        body: render.body,
        mediaSend,
        elements: render.elements,
        decoration: preparedChatFont ? outgoingFontDecoration(preparedChatFont) : undefined,
        ...(!repeated ? { composerDraft: { body, locals } } : {}),
        state: 'sending',
        at: Date.now(),
      };
      setOptimisticMessages((current) =>
        current.some((item) => item.id === optimisticId)
          ? current.map((item) => (item.id === optimisticId ? pending : item))
          : [...current, pending],
      );
    }
    const patchOptimistic = (next: Partial<OptimisticMessage>): void => {
      setOptimisticMessages((current) =>
        current.map((item) => (item.id === optimisticId ? { ...item, ...next } : item)),
      );
    };
    const patchOptimisticFilePath = (path: string): void => {
      if (!path) return;
      setOptimisticMessages((current) =>
        current.map((item) => {
          if (item.id !== optimisticId) return item;
          let changed = false;
          const elements = item.elements.map((raw) => {
            const element = raw as { type?: string; data?: Record<string, unknown> };
            if (element?.type !== 'file' || element.data?.localPath) return raw;
            changed = true;
            return { ...element, data: { ...element.data, localPath: path } };
          });
          return changed ? { ...item, elements } : item;
        }),
      );
    };
    const registerRequestRandom = () => {
      // 与协议默认 random 一样使用正的 31 位值，保证正式回声先到时也能精确对账。
      const random = (crypto.getRandomValues(new Uint32Array(1))[0]! % 0x7fff_fffe) + 1;
      patchOptimistic({ requestRandom: String(random) });
      return random;
    };

    let plan: ComposerSendPlan | undefined;
    let transferId: string | undefined;
    const reportToHost = (received: number, total: number) => {
      if (transferId && isCurrent())
        transferActivity?.setLocal(transferId, { phase: 'to-host', received, total });
    };
    let outcome: {
      ok: boolean;
      result?: number;
      errMsg?: string;
      hint?: string;
      groupSequence?: number;
      privateSequence?: number;
      clientSequence?: number;
      timestamp?: number;
      random?: number;
      fileHash?: string;
      fileName?: string;
    };
    try {
      const superStickers = new Map<string, ComposerSuperSticker>();
      if (composerNeedsStickerCatalog(body)) {
        try {
          collectSuperStickers(await client.account.emojiPanel.overview.query(), superStickers);
        } catch {
          // 原发送计划负责报告缺少目录，不静默降级超级表情。
        }
      }
      locals = await resolveComposerMedia(body, locals);
      plan = repeated
        ? typeof repeated.plan === 'function'
          ? await repeated.plan()
          : repeated.plan
        : buildComposerSendPlan({ body, locals: locals ?? [], superStickers });
      if (forwardPrefix && render && plan.kind === 'elements') {
        plan = { ...plan, elements: [forwardPrefix.element, ...plan.elements] };
        const elements = [forwardPrefix.preview, ...render.elements];
        patchOptimistic({ elements, body: messageBody(elements) });
      }
      if (
        plan.kind === 'file' ||
        (plan.kind === 'elements' &&
          plan.elements.some((element) =>
            ['image', 'video', 'bubbleVideo', 'flashPhoto'].includes(
              String((element as { kind?: string })?.kind),
            ),
          ))
      ) {
        transferId = newOutgoingRequestId();
        patchOptimistic({ transferId });
      }
      if (plan.kind === 'elements')
        plan.elements = await resolveSendMentions(plan.elements, (elements) =>
          resolveMentions(elements, conversation, isCurrent),
        );
      if (plan.kind === 'file')
        patchOptimistic({ fileSync: { fileId: '', existingMsgIds: fileExistingMsgIds } });
      if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
      if (plan.kind === 'flashTransfer') {
        outcome = await client.account.forwardFlashTransfer.mutate({
          ...operationRequest,
          expectedAccountUin: user.identityValue,
          ...(expectedAccountConfigId ? { expectedAccountConfigId } : {}),
          peerType: target.peerType,
          targetId: target.targetId,
          ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
          fileSetId: plan.fileSetId,
        });
      } else if (plan.kind === 'file') {
        const fileName = plan.fileName;
        const sendFile = (source: { path: string } | { uploadId: string }) =>
          client.account.sendFile.mutate({
            ...operationRequest,
            expectedAccountUin: user.identityValue,
            ...(expectedAccountConfigId ? { expectedAccountConfigId } : {}),
            peerType: target.peerType,
            targetId: target.targetId,
            ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
            transferId,
            ...source,
            fileName,
          });
        if (plan.file !== undefined) {
          if (!expectedAccountConfigId) throw new Error('账号来源未就绪，请重新打开会话');
          const staged = await stageAccountFile(
            plan.file,
            {
              expectedAccountUin: user.identityValue,
              expectedAccountConfigId,
            },
            controller.signal,
            reportToHost,
          );
          if (!isCurrent()) throw new Error('账号或会话已切换，未发送文件');
          if (!IS_WEB) patchOptimisticFilePath(staged.path);
          outcome = await sendFile({ path: staged.path });
        } else if (plan.path !== undefined) {
          if (!IS_WEB) patchOptimisticFilePath(plan.path);
          outcome = await sendFile({ path: plan.path });
        } else {
          if (!expectedAccountConfigId) throw new Error('账号来源未就绪，请重新打开会话');
          outcome = await withBrowserFile(
            client.account,
            {
              expectedAccountUin: user.identityValue,
              expectedAccountConfigId,
            },
            plan.bytes,
            isCurrent,
            (uploadId) => sendFile({ uploadId }),
            reportToHost,
            `${target.peerType}:${target.targetId}`,
            (result) => !result.ok && (result.scene === 'group' || Boolean(result.result)),
            controller.signal,
          );
        }
      } else if (plan.kind === 'voice') {
        // 录音是 webm/opus，主进程只收 WAV/SILK：先在渲染层解成 24k WAV。
        const wav = await decodeRecordingToWav(plan.recording);
        const voiceBinding = expectedAccountConfigId
          ? { expectedAccountUin: user.identityValue, expectedAccountConfigId }
          : undefined;
        if (voiceBinding && (IS_WEB || hasElectronBinaryUpload())) {
          const wavFile = new File([new Uint8Array(wav)], plan.fileName || 'voice.wav', {
            type: 'audio/wav',
          });
          const staged = await stageAccountFile(wavFile, voiceBinding, controller.signal);
          try {
            if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
            outcome = await client.account.sendVoice.mutate({
              ...operationRequest,
              random: registerRequestRandom(),
              expectedAccountUin: user.identityValue,
              expectedAccountConfigId,
              peerType: target.peerType,
              targetId: target.targetId,
              ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
              wavPath: staged.path,
              ...(plan.durationSec ? { durationSec: plan.durationSec } : {}),
              ...(plan.voiceChanged ? { voiceChanged: true } : {}),
              fileName: plan.fileName,
              voiceTranscript: plan.voiceTranscript,
            });
          } finally {
            void client.account.pickedFileDiscard
              .mutate({ ...voiceBinding, uploadId: staged.uploadId })
              .catch(() => {});
          }
        } else {
          outcome = await client.account.sendVoice.mutate({
            ...operationRequest,
            random: registerRequestRandom(),
            expectedAccountUin: user.identityValue,
            expectedAccountConfigId,
            peerType: target.peerType,
            targetId: target.targetId,
            ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
            wav: toIpcElements([wav])[0],
            ...(plan.durationSec ? { durationSec: plan.durationSec } : {}),
            ...(plan.voiceChanged ? { voiceChanged: true } : {}),
            fileName: plan.fileName,
            voiceTranscript: plan.voiceTranscript,
          });
        }
      } else if (plan.kind === 'aiVoice') {
        if (target.peerType !== 'group') {
          pushToast({
            tone: 'warning',
            message: 'AI 声聊只支持群聊',
            durationKind: 'success',
            detail: '私聊没有这个能力，内容已为你保留在输入框里。',
          });
          throw new Error('ai voice requires group');
        }
        patchOptimistic({ awaitingAiVoice: true, generatedExistingMsgIds: fileExistingMsgIds });
        outcome = await client.account.sendAiVoice.mutate({
          ...operationRequest,
          expectedAccountUin: user.identityValue,
          expectedAccountConfigId,
          groupId: target.targetId,
          voiceId: plan.voiceId,
          text: plan.text,
        });
      } else {
        const sendBinding = expectedAccountConfigId
          ? { expectedAccountUin: user.identityValue, expectedAccountConfigId }
          : undefined;
        outcome = await withStagedSendElements(
          plan.elements,
          sendBinding,
          { signal: controller.signal, onProgress: reportToHost },
          async (elements) => {
            if (!isCurrent()) throw new Error('账号或会话已切换，未发送');
            return client.account.sendElements.mutate({
              ...operationRequest,
              random: registerRequestRandom(),
              expectedAccountUin: user.identityValue,
              ...(expectedAccountConfigId ? { expectedAccountConfigId } : {}),
              peerType: target.peerType,
              targetId: target.targetId,
              ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
              elements: toIpcElements(elements),
              ...(preferenceValue('sendBareReply') ? { allowBareReply: true } : {}),
              preparedChatFont,
              transferId,
            });
          },
        );
      }
    } catch (error) {
      if (outgoingCancelled(error) || controller.signal.aborted) {
        removeOutgoing(optimisticId);
        throw error;
      }
      const reason = composerSendError(error);
      patchOptimistic({ state: 'failed', error: reason });
      if (!mediaSend || (plan?.kind === 'file' && isCurrent()))
        pushToast({
          tone: 'error',
          message: plan?.kind === 'file' ? '文件发送失败' : '发送失败',
          detail: reason,
        });
      throw error;
    } finally {
      if (transferId) transferActivity?.setLocal(transferId);
      finishOutgoing(optimisticId, controller);
    }

    // 服务端明确拒绝（result≠0）不抛传输异常，只能靠回执判断 —— 不把「调用了」当「发成功」。
    if (!outcome.ok) {
      const reason = outcome.errMsg || outcome.hint || '服务端拒绝了这条消息';
      patchOptimistic({ state: 'failed', error: reason });
      if (!mediaSend || (plan?.kind === 'file' && isCurrent()))
        pushToast({
          tone: 'error',
          message: plan?.kind === 'file' ? '文件发送失败' : '发送失败',
          detail: reason,
        });
      throw new Error(reason);
    }

    if (submission) submission.accepted = true;
    if (outcome.hint?.includes('本地保存失败')) {
      pushToast({
        tone: 'warning',
        message: '消息已发送，本地保存失败',
        detail: '请勿重复发送；可稍后通过漫游拉取补回。',
      });
    }

    // 回执里的 random / seq 用来对账与排序（与 Ark 同）。文件回执只有 random /
    // privateSequence，AI 声聊回执两者都没有，所以分类处理。
    if (plan.kind === 'file') {
      const fileOutcome = outcome as Awaited<ReturnType<typeof client.account.sendFile.mutate>>;
      if (!IS_WEB) {
        void utils.account.mediaResource.messageLocations.invalidate();
        void utils.account.mediaResource.groupFileLocations.invalidate();
      }
      const fileReceipt = {
        peerType: target.peerType,
        targetId: target.targetId,
        ok: fileOutcome.ok,
        ...(fileOutcome.result !== undefined ? { result: fileOutcome.result } : {}),
        ...(fileOutcome.privateSequence !== undefined
          ? { privateSequence: fileOutcome.privateSequence }
          : {}),
        ...(fileOutcome.random !== undefined ? { random: fileOutcome.random } : {}),
      };
      const fileRejected = target.peerType === 'c2c' && isSeqRejected(fileReceipt);
      patchOptimistic({
        fileSync: { fileId: fileOutcome.fileId, existingMsgIds: fileExistingMsgIds },
        ...expectedKeysOf(fileReceipt),
        ...(fileRejected ? { seqRejected: true } : {}),
        state: 'sent',
      });
      if (fileRejected) {
        pushToast({
          tone: 'warning',
          message: '文件可能未被服务端接收',
          detail: '服务端未分配有效消息序号，文件可能未成功送达；可右键移除此占位后重试。',
        });
      }
      return outcome;
    }
    if (plan.kind === 'aiVoice' || plan.kind === 'flashTransfer') {
      // AI 声聊回执提供音频哈希，QQ 的正式语音元素也携带该文件标识。
      const hash =
        plan.kind === 'aiVoice'
          ? voiceFileHash({ md5: outcome.fileHash, fileName: outcome.fileName })
          : '';
      if (plan.kind === 'aiVoice' && !hash) {
        setOptimisticMessages((current) => current.filter((item) => item.id !== optimisticId));
        return;
      }
      patchOptimistic({
        state: 'sent',
        awaitingAiVoice: false,
        generatedExistingMsgIds: fileExistingMsgIds,
        signatures: [plan.kind === 'aiVoice' ? `aiVoice:${hash}` : `flash:${plan.fileSetId}`],
      });
      return;
    }
    const receipt = { ...outcome, peerType: target.peerType, targetId: target.targetId };
    const keys = expectedKeysOf(receipt);
    const rejected = isSeqRejected(receipt);
    if (submission?.pictures && keys.cid && !rejected && isCurrent()) {
      const entry = {
        ...submission.pictures,
        id: submission.id,
        convId: conversation.id,
        cid: keys.cid,
      };
      setSentPicturePreviews((current) => {
        const next = [...current, entry].slice(-SENT_PICTURE_PREVIEW_LIMIT);
        let bytes = next.reduce((total, item) => total + item.bytes, 0);
        // 单条大图文也需要完整回显，下次发送时优先回收旧条目。
        while (next.length > 1 && bytes > SENT_PICTURE_PREVIEW_BYTES) bytes -= next.shift()!.bytes;
        return next;
      });
    }
    patchOptimistic({
      ...keys,
      ...(mediaSend && rejected ? { seqRejected: true } : {}),
      state: 'sent',
    });
    if (rejected) {
      if (!mediaSend)
        pushToast({
          tone: 'warning',
          message: '这条消息可能未被服务端接收',
          detail: '服务端未分配消息序号，这条消息可能未被送达，请与对方确认。',
        });
      throw new Error('服务端未分配消息序号，未确认发送成功');
    }
    return outcome;
  }

  /**
   * 输入联想梗图：点一张直接发送（不进输入框、不参与 composer 草稿）。
   *
   * 主进程收到 CDN 直链后自己按 URL 有界下载再作为动画表情上传，所以这里只传
   * 目标和宽高。成功后 QQ 会正常同步回一条 pic 消息，落到会话里。
   */
  async function sendMeme(conversation: Conversation, item: MemeSendItem): Promise<void> {
    const target = sendTargetOf(conversation);
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    if (!target) {
      pushToast({
        tone: 'warning',
        message: '这个会话不支持发送表情',
        durationKind: 'success',
      });
      throw new Error('unsupported conversation');
    }
    const blocked = sendOnlineBlockedNotice('发送表情');
    if (blocked) {
      pushToast({
        tone: 'warning',
        message: blocked.message,
        detail: blocked.detail,
      });
      throw new Error('qq offline');
    }
    const id = `optimistic-${mfId('meme')}`;
    const controller = beginOutgoing(id);
    const request = outgoingReceipt(id);
    setOptimisticMessages((rows) => [
      ...rows,
      {
        id,
        convId: conversation.id,
        body: '[动画表情]',
        elements: [
          {
            type: 'pic',
            data: {
              subType: 1,
              localPreviewUrl: item.thumbUrl,
              originalUrl: item.url,
              imgWidth: item.width,
              imgHeight: item.height,
            },
          },
        ],
        state: 'sending',
        afterSeq: outgoingAfterSeq(conversation.id),
        at: Date.now(),
      },
    ]);
    try {
      controller.signal.throwIfAborted();
      const outcome = await client.account.memeSuggest.send.mutate({
        ...request,
        peerType: target.peerType,
        targetId: target.targetId,
        ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
        url: item.url,
        width: item.width,
        height: item.height,
      });
      if (!outcome.ok) throw new Error(outcome.errMsg || outcome.hint || '表情发送失败');
      setOptimisticMessages((rows) =>
        rows.map((row) =>
          row.id === id
            ? {
                ...row,
                ...expectedKeysOf({
                  ...outcome,
                  peerType: target.peerType,
                  targetId: target.targetId,
                }),
                state: 'sent',
              }
            : row,
        ),
      );
    } catch (error) {
      if (outgoingCancelled(error) || controller.signal.aborted) {
        removeOutgoing(id);
        throw error;
      }
      setOptimisticMessages((rows) =>
        rows.map((row) =>
          row.id === id ? { ...row, state: 'failed', error: composerSendError(error) } : row,
        ),
      );
      pushToast({
        tone: 'error',
        message: '表情发送失败',
        detail: composerSendError(error),
      });
      throw error;
    } finally {
      finishOutgoing(id, controller);
    }
  }

  /** 发起通话。群聊先选择邀请对象。 */
  async function startVoiceCall(
    conversation: Extract<Conversation, { type: 'direct' | 'group' }>,
    media: 'audio' | 'video' = 'audio',
  ) {
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    const blocked = sendOnlineBlockedNotice('发起通话');
    if (blocked) {
      pushToast({
        tone: 'warning',
        message: blocked.message,
        detail: blocked.detail,
      });
      throw new Error('qq offline');
    }

    if (conversation.type === 'group') {
      setGroupCallDraft({
        accountUin: user.identityValue,
        groupId: conversation.group.identityValue || conversation.id,
        groupName: displayGroupName(conversation.group, conversation.id),
        media,
      });
      return;
    }

    const other = conversation.otherUser;
    const peerUin = /^\d+$/.test(other.identityValue) ? other.identityValue : other.id;
    try {
      const call = await client.call.start.mutate({
        peerUin,
        peerName: other.displayName || other.username || peerUin,
        peerAvatar: other.avatarUrl ?? undefined,
        media,
      });
      setActiveCall(call as never);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      pushToast({ tone: 'error', message: '无法发起通话', detail: reason });
      throw error;
    }
  }

  /**
   * 位置卡片要用的地理能力：地点搜索 + 逆地址解析，都走主进程的腾讯位置服务
   * （渲染层 CSP 是 `connect-src 'self'`，而且 key 不该落进前端）。
   *
   * IPC 返回的形状与模板层的 `ArkPlaceSuggestion` / `ArkResolvedAddress` 结构一致，
   * 所以这里直接透传，不做二次搬运。
   */
  const arkLocation = useMemo<ArkLocationProvider>(
    () => ({
      suggest: (keyword, center) =>
        client.account.lbsSuggestPlaces.query({
          keyword,
          latitude: center.latitude,
          longitude: center.longitude,
        }),
      reverse: (latitude, longitude) =>
        client.account.lbsReverseGeocode.query({ latitude, longitude }),
    }),
    [],
  );

  /**
   * Ark 面板「推荐好友 / 推荐群」的可选项：把好友、私聊会话对象及已缓存的个人资料
   * 与全部群（`allGroups`）拍平成面板能直接过滤的列表（好友优先，按 QQ 号去重），
   * 并按最近会话顺序优先、其余按名称排序。
   *
   * 面板自己不碰 trpc（与 `arkLocation` 同一约定），所以这里只交数据、不做增量拉取：
   * 复用主界面已加载的好友、会话与资料缓存，放宽到非好友私聊与已知联系人。
   */
  const arkContacts = useMemo<ArkContactSource>(() => {
    const profileByUid = new Map(
      (profiles.data ?? []).map((profile) => [profile.uid, profile] as const),
    );
    const recentFriendOrder = new Map<string, number>();
    const recentGroupOrder = new Map<string, number>();
    for (const [i, conv] of conversations.entries()) {
      if (conv.type === 'direct') {
        const uin = conv.otherUser.identityValue?.trim() ?? '';
        if (/^[1-9]\d*$/.test(uin) && !recentFriendOrder.has(uin)) {
          recentFriendOrder.set(uin, i);
        }
      } else if (conv.type === 'group') {
        const code = conv.group.identityValue?.trim() ?? '';
        if (/^[1-9]\d*$/.test(code) && !recentGroupOrder.has(code)) {
          recentGroupOrder.set(code, i);
        }
      }
    }
    const seenPersonIds = new Set<string>();
    const friends: ArkContactSource['friends'] = [];
    const pushPerson = (
      id: string,
      name: string,
      originalName: string | undefined,
      sub: string,
    ) => {
      const normalizedId = id.trim();
      if (!normalizedId || seenPersonIds.has(normalizedId)) return;
      seenPersonIds.add(normalizedId);
      friends.push({
        id: normalizedId,
        name: name.trim() || normalizedId,
        originalName,
        sub,
        avatarUrl: cachedAvatarUrl(avatarFromUin(normalizedId, 100) ?? undefined) ?? undefined,
      });
    };
    for (const buddy of effectiveBuddies.buddies ?? []) {
      const profile = profileByUid.get(buddy.uid);
      // 发给服务端的是 QQ 号（纯数字）；uid 只有当好友列表里没号时才退化使用。
      const id = buddy.uin || profile?.uin || '';
      pushPerson(id, profile?.remark || profile?.nick || '', profile?.nick, `QQ ${id}`);
    }
    for (const conv of conversations) {
      if (conv.type !== 'direct') continue;
      const uin = conv.otherUser.identityValue?.trim() ?? '';
      if (!/^[1-9]\d*$/.test(uin)) continue;
      const profile = profileByUid.get(conv.otherUser.id);
      if (profile?.isBot) continue;
      pushPerson(
        uin,
        profile?.remark || profile?.nick || conv.otherUser.displayName || '',
        profile?.nick || conv.otherUser.username,
        `QQ ${uin}`,
      );
    }
    for (const profile of profiles.data ?? []) {
      if (profile.isBot) continue;
      const uin = profile.uin?.trim() ?? '';
      if (!/^[1-9]\d*$/.test(uin)) continue;
      pushPerson(uin, profile.remark || profile.nick || '', profile.nick, `QQ ${uin}`);
    }
    const groups = (allGroups.data ?? []).map((group) => ({
      id: group.groupCode,
      name: (group.remark || group.groupName || '').trim() || group.groupCode,
      originalName: group.groupName,
      sub: group.memberCount ? `${group.memberCount} 人` : '群聊',
      avatarUrl:
        cachedAvatarUrl(avatarFromGroupCode(group.groupCode, 100) ?? undefined) ?? undefined,
    }));
    return {
      friends: sortArkContacts(friends, recentFriendOrder),
      groups: sortArkContacts(groups, recentGroupOrder),
    };
  }, [effectiveBuddies.buddies, conversations, profiles.data, allGroups.data]);

  /**
   * 闪传文件框「发送」—— 面板给一组本地文件 + 封面，这里补上目标会话走 IPC。
   *
   * 与 Ark 卡片同一套：先插一条**乐观渲染**的闪传卡片（走真消息同一条渲染通路，
   * 见 `buildFlashOptimisticElement`），再发。flash 的回执不给 seq（0x93d7 只回显目标），
   * 所以对账靠**签名**：发出后拿到 `filesetUuid` + `shareUrl`，真消息回来时要么带
   * `flashTransferInfo.fileSetId`（Win / 安卓的真卡片），要么是被降级成纯文本的分享
   * 短码（Linux / 鸿蒙）—— 两条签名扫到任一条就把乐观条目收掉（见上面对账 effect）。
   */
  /**
   * 闪照「选图即发」。
   *
   * 协议上闪照是一条普通消息，只是元素换成 `flashPhoto`（老式图片上传 +
   * `commonElem{serviceType:3}` + 兜底文本），所以直接复用 `sendElements`：
   * 服务层看到 `flashPhoto` 就会带上传上下文（`elementsNeedUpload`）。
   *
   * 乐观渲染：先按**本地图片**画一条闪照气泡（`pic` + `isFlash` + `localPreviewUrl`），
   * 上传完拿到服务端签发的 offpic 路径后再换成真图（`localPath` 换成服务端 token，
   * 见 `flashPhotoOptimisticElement`）。对账走回执里的 `random` —— 与其它消息同一条
   * 链路（`expectedKeysOf`），所以同步到位后不会重影。
   */
  async function sendFlashPhoto(
    conversation: Conversation,
    payload: FlashPhotoSendPayload,
  ): Promise<void> {
    const scope = messageScopeRef.current;
    const expectedAccountConfigId = pinSession.binding?.expectedAccountConfigId;
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    const target = sendTargetOf(conversation);
    if (!target) {
      pushToast({
        tone: 'warning',
        message: '这个会话不支持发送闪照',
        durationKind: 'success',
        detail: '服务号 / 公众号这类聚合会话不能作为发送目标。',
      });
      throw new Error('unsupported conversation');
    }
    if (target.tempGroupCode) {
      // 闪照走老式图片上传 + c2c 路由，临时会话这条还没验过。
      pushToast({
        tone: 'warning',
        message: '群临时会话暂不支持发闪照',
        durationKind: 'success',
        detail: '闪照的老式图片上传还没有对应的临时会话实现。',
      });
      throw new Error('temp session flash photo unsupported');
    }
    if (isDatalineUid(target.targetId)) {
      pushToast({
        tone: 'warning',
        message: '设备会话暂不支持发闪照',
        durationKind: 'success',
        detail: '请通过「发送图片」或「发送文件」向设备传输图片。',
      });
      throw new Error('dataline flash photo unsupported');
    }
    const blocked = sendOnlineBlockedNotice('发送闪照');
    if (blocked) {
      pushToast({
        tone: 'warning',
        message: blocked.message,
        detail: blocked.detail,
      });
      throw new Error('qq offline');
    }
    // 乐观气泡：先拿本地字节画一张预览图（与真实闪照气泡同形），上传完成后再换真图。
    const previewUrl = URL.createObjectURL(
      payload.file ??
        new Blob([new Uint8Array(payload.bytes ?? new Uint8Array(0))], {
          type: 'image/*',
        }),
    );
    const optimisticId = `optimistic-${mfId('flp')}`;
    const controller = beginOutgoing(optimisticId);
    const transferId = newOutgoingRequestId();
    const optimisticElement = (url: string, name: string): unknown => ({
      type: 'pic',
      data: {
        fileName: name,
        // 闪照在渲染层靠 `isFlash` + `localPreviewUrl` 直接显示本地预览；
        // 服务端 token 回来之前 `fileToken` 留空（`flashPicUrl` 会返回 null）。
        isFlash: true,
        imgWidth: 0,
        imgHeight: 0,
        summary: ['[闪照]'],
        localPreviewUrl: url,
      },
    });
    setOptimisticMessages((current) => [
      ...current,
      {
        id: optimisticId,
        transferId,
        mediaSend: {
          scope,
          subject: payload.name || '闪照',
          conversationName: conversationRowName(conversation),
          conversationKind: target.peerType,
        },
        convId: conversation.id,
        body: FLASH_PHOTO_PLACEHOLDER_TEXT,
        afterSeq: outgoingAfterSeq(conversation.id),
        elements: [optimisticElement(previewUrl, payload.name)],
        state: 'sending',
        at: Date.now(),
      },
    ]);
    const patchOptimistic = (next: Partial<OptimisticMessage>): void =>
      setOptimisticMessages((current) =>
        current.map((item) => (item.id === optimisticId ? { ...item, ...next } : item)),
      );
    try {
      const source = payload.file
        ? IS_WEB || hasElectronBinaryUpload()
          ? payload.file
          : new Uint8Array(await payload.file.arrayBuffer())
        : (payload.bytes ?? payload.path);
      if (
        (source instanceof Uint8Array && source.length === 0) ||
        (source instanceof File && source.size === 0)
      )
        throw new Error('图片是空的，无法发送闪照。');
      if (messageScopeRef.current !== scope) throw new Error('账号数据源已切换，未发送闪照');
      controller.signal.throwIfAborted();
      const sendBinding = expectedAccountConfigId
        ? { expectedAccountUin: user.identityValue, expectedAccountConfigId }
        : undefined;
      const outcome = await withStagedSendElements(
        [{ kind: 'flashPhoto', source }],
        sendBinding,
        {
          signal: controller.signal,
          onProgress: (received, total) => {
            if (messageScopeRef.current === scope)
              transferActivity?.setLocal(transferId, { phase: 'to-host', received, total });
          },
        },
        async (elements) => {
          if (messageScopeRef.current !== scope) throw new Error('账号数据源已切换，未发送闪照');
          controller.signal.throwIfAborted();
          return client.account.sendElements.mutate({
            ...outgoingReceipt(optimisticId),
            expectedAccountUin: user.identityValue,
            expectedAccountConfigId,
            transferId,
            peerType: target.peerType,
            targetId: target.targetId,
            elements: toIpcElements(elements),
          });
        },
      );
      if (!outcome.ok) {
        const reason = outcome.errMsg || outcome.hint || '服务端拒绝了这条闪照';
        patchOptimistic({ state: 'failed', error: reason });
        throw new Error(reason);
      }
      patchOptimistic({
        ...expectedKeysOf({
          peerType: target.peerType,
          ...(outcome.groupSequence !== undefined ? { groupSequence: outcome.groupSequence } : {}),
          ...(outcome.privateSequence !== undefined
            ? { privateSequence: outcome.privateSequence }
            : {}),
          ...(outcome.random !== undefined ? { random: outcome.random } : {}),
        }),
        seqRejected: isSeqRejected({
          ...outcome,
          peerType: target.peerType,
          targetId: target.targetId,
        }),
        state: 'sent',
      });
    } catch (error) {
      if (outgoingCancelled(error) || controller.signal.aborted) {
        removeOutgoing(optimisticId);
        throw error;
      }
      patchOptimistic({
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      transferActivity?.setLocal(transferId);
      finishOutgoing(optimisticId, controller);
      // blob 由乐观条目持有：真消息回来后整条被收掉，届时统一释放。
      // 这里不释放 —— 提前 revoke 会让气泡里的预览图当场裂开。
      optimisticBlobs.current.set(optimisticId, previewUrl);
    }
  }

  /**
   * 泡泡消息「选视频即发」。
   *
   * 协议上它就是一条视频消息，只是 `commonElem.businessType=14` 且 `pbElem.extBizInfo`
   * 里带模板名（见 `@weqbot/protocol` 的 `SendBubbleVideoElement`），所以复用
   * `sendElements`；服务层看到 `bubbleVideo` 会带上媒体上传上下文。
   *
   * 乐观渲染按 `bubbleVideo` 画圆形循环预览（与真消息同一条渲染通路），对账走回执
   * 里的 `random`。
   */
  async function sendBubbleVideo(
    conversation: Conversation,
    payload: BubbleVideoSendPayload,
  ): Promise<void> {
    const scope = messageScopeRef.current;
    const expectedAccountConfigId = pinSession.binding?.expectedAccountConfigId;
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    const target = sendTargetOf(conversation);
    if (!target) {
      pushToast({
        tone: 'warning',
        message: '这个会话不支持发送泡泡消息',
        durationKind: 'success',
        detail: '服务号 / 公众号这类聚合会话不能作为发送目标。',
      });
      throw new Error('unsupported conversation');
    }
    if (isDatalineUid(target.targetId)) {
      pushToast({
        tone: 'warning',
        message: '设备会话暂不支持发送泡泡消息',
        durationKind: 'success',
        detail: '请通过「发送视频」或「发送文件」向设备传输视频。',
      });
      throw new Error('dataline bubble video unsupported');
    }
    const blocked = sendOnlineBlockedNotice('发送泡泡消息');
    if (blocked) {
      pushToast({
        tone: 'warning',
        message: blocked.message,
        detail: blocked.detail,
      });
      throw new Error('qq offline');
    }

    const bytes = new Uint8Array(payload.bytes ?? new Uint8Array(0));
    const previewUrl = URL.createObjectURL(
      payload.file ?? new Blob([bytes], { type: 'video/mp4' }),
    );
    const optimisticId = `optimistic-${mfId('bub')}`;
    const controller = beginOutgoing(optimisticId);
    const transferId = newOutgoingRequestId();
    setOptimisticMessages((current) => [
      ...current,
      {
        id: optimisticId,
        transferId,
        mediaSend: {
          scope,
          subject: payload.name || '泡泡视频',
          conversationName: conversationRowName(conversation),
          conversationKind: target.peerType,
        },
        convId: conversation.id,
        body: '[泡泡消息]',
        afterSeq: outgoingAfterSeq(conversation.id),
        elements: [
          {
            type: 'bubbleVideo',
            data: {
              fileName: payload.name,
              videoWidth: payload.width ?? 0,
              videoHeight: payload.height ?? 0,
              videoDuration: payload.duration ?? 0,
              ...(payload.templateName ? { templateName: payload.templateName } : {}),
              localPreviewUrl: previewUrl,
            },
          },
        ],
        state: 'sending',
        at: Date.now(),
      },
    ]);
    const patchOptimistic = (next: Partial<OptimisticMessage>): void =>
      setOptimisticMessages((current) =>
        current.map((item) => (item.id === optimisticId ? { ...item, ...next } : item)),
      );
    try {
      const source = payload.file
        ? IS_WEB || hasElectronBinaryUpload()
          ? payload.file
          : new Uint8Array(await payload.file.arrayBuffer())
        : (payload.bytes ?? payload.path);
      if (
        (source instanceof Uint8Array && source.length === 0) ||
        (source instanceof File && source.size === 0)
      )
        throw new Error('视频是空的，无法发送泡泡消息。');
      const meta = payload.file ? await readVideoMeta(previewUrl) : payload;
      if (messageScopeRef.current !== scope) throw new Error('账号数据源已切换，未发送泡泡消息');
      controller.signal.throwIfAborted();
      const sendBinding = expectedAccountConfigId
        ? { expectedAccountUin: user.identityValue, expectedAccountConfigId }
        : undefined;
      const outcome = await withStagedSendElements(
        [
          {
            kind: 'bubbleVideo',
            source,
            ...('coverDataUrl' in meta && meta.coverDataUrl
              ? { thumb: videoCoverBytes(meta.coverDataUrl) }
              : {}),
            ...(meta.duration !== undefined ? { duration: meta.duration } : {}),
            ...(meta.width !== undefined ? { width: meta.width } : {}),
            ...(meta.height !== undefined ? { height: meta.height } : {}),
            fileName: payload.name,
            ...(payload.templateName ? { templateName: payload.templateName } : {}),
          },
        ],
        sendBinding,
        {
          signal: controller.signal,
          onProgress: (received, total) => {
            if (messageScopeRef.current === scope)
              transferActivity?.setLocal(transferId, { phase: 'to-host', received, total });
          },
        },
        async (elements) => {
          if (messageScopeRef.current !== scope)
            throw new Error('账号数据源已切换，未发送泡泡消息');
          controller.signal.throwIfAborted();
          return client.account.sendElements.mutate({
            ...outgoingReceipt(optimisticId),
            expectedAccountUin: user.identityValue,
            expectedAccountConfigId,
            transferId,
            peerType: target.peerType,
            targetId: target.targetId,
            ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
            elements: toIpcElements(elements),
          });
        },
      );
      if (!outcome.ok) {
        const reason = outcome.errMsg || outcome.hint || '服务端拒绝了这条泡泡消息';
        patchOptimistic({ state: 'failed', error: reason });
        throw new Error(reason);
      }
      patchOptimistic({
        ...expectedKeysOf({
          peerType: target.peerType,
          ...(outcome.groupSequence !== undefined ? { groupSequence: outcome.groupSequence } : {}),
          ...(outcome.privateSequence !== undefined
            ? { privateSequence: outcome.privateSequence }
            : {}),
          ...(outcome.random !== undefined ? { random: outcome.random } : {}),
        }),
        seqRejected: isSeqRejected({
          ...outcome,
          peerType: target.peerType,
          targetId: target.targetId,
        }),
        state: 'sent',
      });
    } catch (error) {
      if (outgoingCancelled(error) || controller.signal.aborted) {
        removeOutgoing(optimisticId);
        throw error;
      }
      patchOptimistic({
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      transferActivity?.setLocal(transferId);
      finishOutgoing(optimisticId, controller);
      optimisticBlobs.current.set(optimisticId, previewUrl);
    }
  }

  async function sendFlashTransfer(
    conversation: Conversation,
    payload: FlashSendPayload,
  ): Promise<void> {
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    const target = sendTargetOf(conversation);
    if (!target) {
      pushToast({
        tone: 'warning',
        message: '这个会话不支持发送闪传',
        durationKind: 'success',
        detail: '服务号 / 公众号这类聚合会话不能作为发送目标。',
      });
      throw new Error('unsupported conversation');
    }
    if (isDatalineUid(target.targetId)) {
      pushToast({
        tone: 'warning',
        message: '设备会话暂不支持发送闪传',
        durationKind: 'success',
        detail: '请通过「发送文件」向设备传输文件。',
      });
      throw new Error('dataline flash transfer unsupported');
    }
    const blocked = sendOnlineBlockedNotice('发送闪传');
    if (blocked) {
      pushToast({
        tone: 'warning',
        message: blocked.message,
        detail: blocked.detail,
      });
      throw new Error('qq offline');
    }

    const first = payload.files[0];
    const title =
      payload.name.trim() ||
      payload.defaultName ||
      (payload.files.length === 1 && first
        ? first.name
        : `${first?.name ?? '文件'}等${payload.files.length}个文件`);
    const validityDays = payload.validityDays ?? FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS;
    const fileBytes = payload.files.reduce((sum, file) => sum + (file.size || 0), 0);
    const desc = flashDescOf(payload.files, payload.files.length, validityDays);
    const coverUrl = payload.coverDataUrl || undefined;

    const optimisticId = `optimistic-${mfId('fl')}`;
    const controller = beginOutgoing(optimisticId);
    const request = outgoingReceipt(optimisticId);
    setOptimisticMessages((current) => [
      ...current,
      {
        id: optimisticId,
        convId: conversation.id,
        transferId: request.outgoingId,
        mediaSend: {
          scope: messageScopeRef.current,
          subject: title,
          conversationName: conversationRowName(conversation),
          conversationKind: target.peerType,
        },
        body: `[QQ闪传] ${title}`,
        generatedExistingMsgIds: loadedRef.current.map((message) => message.msgId),
        afterSeq: outgoingAfterSeq(conversation.id),
        elements: [
          buildFlashOptimisticElement({
            title,
            desc,
            ...(coverUrl ? { coverUrl } : {}),
            fileBytes,
            validityDays,
          }),
        ],
        state: 'sending',
        at: Date.now(),
      },
    ]);
    const patchOptimistic = (next: Partial<OptimisticMessage>): void =>
      setOptimisticMessages((current) =>
        current.map((item) => (item.id === optimisticId ? { ...item, ...next } : item)),
      );

    try {
      controller.signal.throwIfAborted();
      const result = await client.account.sendFlashTransfer.mutate({
        ...request,
        peerType: target.peerType,
        targetId: target.targetId,
        files: payload.files.map((file) => ({
          path: file.path,
          name: file.name,
          ...(file.relativePath ? { relativePath: file.relativePath } : {}),
        })),
        ...(payload.name.trim() || payload.defaultName
          ? { name: payload.name.trim() || payload.defaultName }
          : {}),
        validityDays,
        ...(payload.coverDataUrl ? { coverBase64: payload.coverDataUrl } : {}),
        ...(payload.previewDataUrl ? { previewBase64: payload.previewDataUrl } : {}),
      });
      // 给乐观卡片补上 filesetId（自己点开也能看文件），并打上对账签名。
      // Windows / 安卓端回来的真卡片带 filesetUuid；Linux / 鸿蒙端被服务端降级成纯文本，
      // 只剩回执 shareUrl 里的分享短码 —— 两条都登记，哪条先到都能把乐观卡片收掉。
      const shareCode = flashShareCodeOfUrl(result.shareUrl);
      patchOptimistic({
        state: 'sent',
        outgoingUpload: result.uploadPending,
        signatures: [`flash:${result.filesetUuid}`, ...(shareCode ? [`flash:${shareCode}`] : [])],
        elements: [
          buildFlashOptimisticElement({
            title,
            desc,
            ...(coverUrl ? { coverUrl } : {}),
            fileBytes,
            filesetId: result.filesetUuid,
            validityDays,
          }),
        ],
      });
    } catch (err) {
      if (outgoingCancelled(err) || controller.signal.aborted) {
        removeOutgoing(optimisticId);
        throw err;
      }
      patchOptimistic({
        state: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      pushToast({
        tone: 'error',
        message: '发送失败',
        detail: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      finishOutgoing(optimisticId, controller);
    }
  }

  /**
   * 会话 → IPC 的 `{peerType, targetId, tempGroupCode?}`。
   * 聚合会话（服务号 / 公众号 / 隐藏 / 删除）没有可发送的目标，返回 null。
   *
   * 群聊发起的临时会话仍是 c2c 形状，但要多带一个**来源群号** —— 服务层据此改走
   * `routingHead.grpTmp`（见 `MessageSendService` 的 `GroupTempSource`），否则服务端
   * 会把它当成非好友之间的普通私聊拒收。
   */
  /**
   * 红包面板「发红包」—— 面板只收「金额 / 个数 / 是否口令 / 祝福语」，这里补目标会话走
   * IPC 下单出码（`hb_pc_pre_pack`），成功后弹二维码灯箱。
   *
   * **不做乐观渲染**：这一步只是下单出码，不扣钱，真实红包消息要等 QQ 付款后自己同步
   * 回来。在线校验与消息发送按钮同一套。
   */
  async function sendRedPacket(conversation: Conversation, draft: RedPacketDraft): Promise<void> {
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    const target = sendTargetOf(conversation);
    if (!target) {
      pushToast({
        tone: 'warning',
        message: '这个会话不支持发红包',
        durationKind: 'success',
        detail: '服务号 / 公众号这类聚合会话不能作为发送目标。',
      });
      throw new Error('unsupported conversation');
    }
    if (isDatalineUid(target.targetId)) {
      pushToast({
        tone: 'warning',
        message: '设备会话暂不支持发红包',
        durationKind: 'success',
      });
      throw new Error('dataline red packet unsupported');
    }
    const blocked = sendOnlineBlockedNotice('发红包');
    if (blocked) {
      pushToast({
        tone: 'warning',
        message: blocked.message,
        detail: blocked.detail,
      });
      throw new Error('qq offline');
    }

    // 私聊给 uid（路由器会查 uid→uin），群聊给群号。
    const conv =
      target.peerType === 'group'
        ? target.targetId
        : conversation.type === 'direct'
          ? conversation.otherUser.id
          : target.targetId;

    try {
      const result = await client.account.redbagSend.mutate({
        kind: target.peerType,
        conv,
        totalNum: draft.totalNum,
        totalAmount: draft.totalAmount,
        lucky: draft.lucky,
        ...(draft.password ? { password: draft.password } : {}),
        // 普通红包的祝福语（协议侧与口令共用 f5）；口令红包时 draft.wishing 为 null。
        ...(draft.wishing ? { wishing: draft.wishing } : {}),
      });
      if (result.qrcodeBase64) {
        openRedBagQrcode({
          qrcodeBase64: result.qrcodeBase64,
          lucky: result.lucky,
          password: draft.password !== null,
          totalNum: draft.totalNum,
          totalAmount: draft.totalAmount,
        });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      pushToast({ tone: 'error', title: '红包发送失败', detail: message });
      throw e;
    }
  }

  const arkContext = useMemo<ArkSegEditorContext>(() => {
    const binding = pinSession.binding;
    return {
      contacts: arkContacts,
      disabled: !sendAvailable,
      disabledHint: sendBlockedReason,
      ...(binding && sendAvailable
        ? {
            onFetchContactArk: async (input) => {
              const res = await client.account.qqActions.contactArk.mutate({
                ...binding,
                ...input,
              });
              return res.arkJson;
            },
            onPrepareMiniApp: (input) =>
              client.account.qqActions.miniAppCard.mutate({ ...binding, ...input }),
          }
        : {}),
    };
  }, [arkContacts, pinSession.binding, sendAvailable, sendBlockedReason]);

  async function sendElementMode(
    conversation: Conversation,
    plan: Exclude<ComposerElementSendPlan, { kind: 'normal' }>,
  ): Promise<boolean> {
    if (sendBlockedReason) throw new Error(sendBlockedReason);
    if (plan.kind === 'forward') {
      const target = sendTargetOf(conversation);
      if (!target) throw new Error('这个会话不支持发送聊天记录。');
      const forwardTarget: MfTarget = {
        id: conversation.id,
        kind: target.peerType,
        conv: target.targetId,
        ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
        name: conversationRowName(conversation),
        avatarUrl:
          conversation.type === 'group'
            ? conversation.group.avatarUrl
            : conversation.type === 'direct'
              ? conversation.otherUser.avatarUrl
              : null,
      };
      const outcome = await forwardMergeDraft(
        plan.draft,
        forwardTarget,
        pinSession.binding ?? undefined,
      );
      return outcome !== false;
    }

    const renderElements = plan.renderElements as RepeatElement[];
    const body = messageBody(renderElements);
    const buildPlan = async (): Promise<ComposerSendPlan> => {
      if (plan.isSingleFile) {
        const first = plan.elements[0] as { kind: 'file'; source?: unknown; fileName?: string };
        const stashed = plan.fileAttachments.find((item) => item.index === 0)?.attachment;
        const fileName = first.fileName || stashed?.name || '文件';
        if (stashed) {
          const path = window.weq?.pathForFile?.(stashed.file) ?? '';
          return path
            ? { kind: 'file', fileName, path }
            : { kind: 'file', fileName, file: stashed.file };
        }
        if (typeof first.source === 'string' && first.source.trim()) {
          return { kind: 'file', fileName, path: first.source.trim() };
        }
      }

      const elements = plan.elements.map((item) => ({
        ...(item as unknown as Record<string, unknown>),
      }));
      for (const { index, attachment } of plan.fileAttachments) {
        const entry = elements[index];
        if (!entry) continue;
        const path = window.weq?.pathForFile?.(attachment.file) ?? '';
        entry.source = path
          ? path
          : IS_WEB
            ? attachment.file
            : new Uint8Array(await attachment.file.arrayBuffer());
      }
      return { kind: 'elements', elements };
    };

    const scope = messageScopeRef.current;
    await sendMessage(
      body,
      undefined,
      { plan: buildPlan, elements: renderElements },
      conversation,
      () =>
        scope === messageScopeRef.current &&
        user.identityValue === useViewState.getState().openedUin,
      pinSession.binding?.expectedAccountConfigId,
    );
    return true;
  }

  /**
   * Ark 卡片面板「发送」—— 面板把卡片内容交上来，这里补上**当前会话**的
   * peerType / targetId 再走 IPC。三类载荷对应三条 route：
   *
   *   推荐好友 / 推荐群 → account.sendContactArkCard（服务端取卡 → 发 lightApp 元素）
   *   位置卡片          → account.sendLocationArkCard（trpc LocationArk 裸 SSO）
   *   图文              → account.sendTuwenArk（0xdc2_34 服务端下发，与群反馈的
   *                        GitHub issue/PR 卡片同一条路）
   *   自定义 JSON       → account.sendArkCard（自己拼的 ark JSON → lightApp 元素）
   *
   * 失败一律抛错（面板显示原因并保留已填内容），不把「调用了」当「发成功」。
   */
  async function sendArkCard(
    conversation: Conversation,
    payload: ArkPayload,
    binding?: QQWriteBinding,
  ): Promise<{ messageId: string } | undefined | 'unconfirmed'> {
    const pushToast = sourceToastPush(conversationNotificationSource(conversation));
    if (payload.type === 'location') {
      const reason = locationCardBlockReason(conversation);
      if (reason) throw new Error(reason);
    }
    // 目标会话：群聊给群号，私聊优先给 QQ 号（服务层会顺手补上 uid）。
    const target = sendTargetOf(conversation);
    if (!target) {
      pushToast({
        tone: 'warning',
        message: '这个会话不支持发送卡片',
        durationKind: 'success',
        detail: '服务号 / 公众号这类聚合会话不能作为发送目标。',
      });
      throw new Error('unsupported conversation');
    }
    const blocked = sendOnlineBlockedNotice('发送卡片');
    if (blocked) {
      pushToast({
        tone: 'warning',
        message: blocked.message,
        detail: blocked.detail,
      });
      throw new Error('qq offline');
    }

    // ── 乐观卡片 ───────────────────────────────────────────────────────────
    // 与合并转发同一条路子（见 forwardMergeDraft）：发出去之后不等 QQ 同步回来，先在
    // 会话末尾插一张卡片 + 状态标识。只活在前端 state 里，不写库、不落缓存。
    // 位置卡片与自定义 JSON 从一开始就是最终形状；推荐好友 / 推荐群先画一张本地占位
    // 卡，拿到服务端取回的那份 arkJson 后原位替换（所以同步到位时不会跳变）。
    const optimisticId = `optimistic-${mfId('oa')}`;
    const controller = beginOutgoing(optimisticId);
    const startOptimistic = (arkData: string): void => {
      setOptimisticArks((current) => [
        ...current,
        {
          id: optimisticId,
          convId: conversation.id,
          arkData,
          afterSeq: outgoingAfterSeq(conversation.id),
          signature: arkCardSignature(arkData),
          state: 'sending',
          at: Date.now(),
        },
      ]);
    };
    const patchOptimistic = (next: Partial<OptimisticArk>): void =>
      setOptimisticArks((current) =>
        current.map((item) => (item.id === optimisticId ? { ...item, ...next } : item)),
      );

    try {
      if (payload.type === 'contact') {
        startOptimistic(buildContactPlaceholderArk(payload.kind, payload.contactId));
        controller.signal.throwIfAborted();
        const outcome = await client.account.sendContactArkCard.mutate({
          ...outgoingReceipt(optimisticId),
          peerType: target.peerType,
          targetId: target.targetId,
          ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
          kind: payload.kind,
          contactId: payload.contactId,
          ...(payload.phoneNumber ? { phoneNumber: payload.phoneNumber } : {}),
        });
        if (!outcome.ok) {
          throw new Error(outcome.hint ?? outcome.errMsg ?? '服务端拒绝了这张卡片');
        }
        // 服务端取回的那份 arkJson 就是它下发的内容：用它替掉占位卡，顺便对齐签名；
        // 同时记下回执给的 random（cid，对账主键）与群聊辅助 seq —— 真消息一回来
        // 就靠它们把乐观卡片收掉。
        patchOptimistic({
          ...(outcome.arkJson
            ? { arkData: outcome.arkJson, signature: arkCardSignature(outcome.arkJson) }
            : {}),
          ...expectedKeysOf(outcome),
          state: 'sent',
        });
        if (isSeqRejected({ ...outcome, peerType: target.peerType, targetId: target.targetId })) {
          pushToast({
            tone: 'warning',
            message: `${payload.kind === 'qq' ? '推荐好友卡片' : '推荐群卡片'}可能未被服务端接收`,
            detail:
              '服务端未分配消息序号，卡片可能未被送达。' +
              '请与对方确认，如未收到请调整内容后重发。',
          });
          return;
        }
        return;
      }

      if (payload.type === 'signup') {
        // 群报名卡片：服务端按 0x921b_0 的字段生成卡片（与图文同理，客户端拼的 JSON
        // 只是预览 / 乐观卡片）。它**以群号寻址**，与当前会话无关，所以不走 target。
        startOptimistic(
          buildGroupSignupArkJson({
            groupCode: String(payload.groupCode),
            title: payload.title,
            detail: payload.detail,
            deadline: payload.deadline ? String(payload.deadline) : '',
            method: payload.method === 2 ? 'image' : 'direct',
            maxCount: String(payload.maxCount),
            imageUrl: payload.imageUrl ?? '',
          }),
        );
        controller.signal.throwIfAborted();
        await client.account.sendGroupSignup.mutate({
          ...outgoingReceipt(optimisticId),
          groupCode: String(payload.groupCode),
          title: payload.title,
          detail: payload.detail,
          ...(payload.deadline ? { deadline: payload.deadline } : {}),
          method: payload.method === 2 ? 'image' : 'direct',
          maxCount: payload.maxCount,
          ...(payload.imageUrl ? { imageUrl: payload.imageUrl } : {}),
        });
        // 回执是空 ack（没有 random / seq），乐观卡片只能靠标题签名对账。
        patchOptimistic({ state: 'sent' });
        return;
      }

      if (payload.type === 'location') {
        startOptimistic(buildLocationArkJson(payload));
        controller.signal.throwIfAborted();
        const outcome = await client.account.sendLocationArkCard.mutate({
          ...outgoingReceipt(optimisticId),
          expectedAccountUin: binding?.expectedAccountUin ?? user.identityValue,
          expectedAccountConfigId: binding?.expectedAccountConfigId,
          peerType: target.peerType,
          targetId: target.targetId,
          address: payload.address,
          region: payload.region,
          latitude: payload.latitude,
          longitude: payload.longitude,
        });
        // 这条 trpc 的回包格式没抓到样本，拿不到 random / seq —— 乐观卡片只能靠
        // 「坐标签名」对账（服务端会重写卡片文案，但经纬度就是我们发出去的那两个数）。
        patchOptimistic({ state: 'sent' });
        // 业务结果无法从回包判定（见服务层 hint），所以如实说明「无法确认结果」，
        // 不给一个「已送达」的假信号。
        pushToast({
          tone: 'info',
          durationKind: 'failure',
          message: '位置卡片请求已发出',
          detail: outcome.hint,
        });
        return;
      }

      if (payload.type === 'tuwen') {
        // 图文卡片：**服务端下发**（0xdc2_34），与群反馈的 GitHub issue/PR 卡片同一条路 ——
        // 不再自己拼一段 `com.tencent.tuwen.lua` 的 ark JSON 当 lightApp 元素发（那样必然
        // 失败）。协议要的是纯数字目标（私聊 = QQ 号，群聊 = 群号）。
        const targetId = target.targetId;
        if (!/^\d+$/.test(targetId)) {
          throw new Error(
            '图文卡片需要纯数字目标：私聊要 QQ 号。当前会话只拿得到 UID，请改用「自定义 JSON」发送。',
          );
        }
        // 乐观卡片：用同一份字段拼出与旧版同形的 news 卡，发出去就有反馈。真卡片由服务端
        // 生成、靠 `tuwen:<jumpUrl>` 签名收掉（见 arkCardSignature）。
        startOptimistic(
          buildTuwenArkJson({
            jumpUrl: payload.jumpUrl,
            title: payload.title,
            desc: payload.desc,
            previewUrl: payload.previewUrl,
          }),
        );
        controller.signal.throwIfAborted();
        const outcome = await client.account.sendTuwenArk.mutate({
          ...outgoingReceipt(optimisticId),
          peerType: target.peerType,
          targetId,
          title: payload.title,
          desc: payload.desc,
          jumpUrl: payload.jumpUrl,
          previewUrl: payload.previewUrl,
        });
        if (!outcome.ok) {
          throw new Error(outcome.hint ?? outcome.errMsg ?? '服务端拒绝了这张卡片');
        }
        // 0xdc2_34 的回包没有 random / seq（服务端也不给 message_id），乐观条目只能靠
        // jumpUrl 签名对账，这里只把状态改成已发送。
        patchOptimistic({ state: 'sent' });
        return;
      }

      startOptimistic(payload.arkData);
      controller.signal.throwIfAborted();
      const outcome = await client.account.sendArkCard.mutate({
        ...outgoingReceipt(optimisticId),
        ...binding,
        peerType: target.peerType,
        targetId: target.targetId,
        ...(target.tempGroupCode ? { tempGroupCode: target.tempGroupCode } : {}),
        arkData: payload.arkData,
      });
      if (!outcome.ok) {
        throw new Error(outcome.hint ?? outcome.errMsg ?? '服务端拒绝了这张卡片');
      }
      patchOptimistic({
        ...expectedKeysOf(outcome),
        state: 'sent',
      });
      if (isSeqRejected({ ...outcome, peerType: target.peerType, targetId: target.targetId })) {
        pushToast({
          tone: 'warning',
          message: '卡片可能未被服务端接收',
          detail:
            '服务端未分配消息序号，卡片可能已被拦截（常见于签名或内容不合规）。' +
            '请与对方确认，如未收到请调整内容后重发。',
        });
        return 'unconfirmed';
      }
      return { messageId: optimisticId };
    } catch (error) {
      if (outgoingCancelled(error) || controller.signal.aborted) {
        removeOutgoing(optimisticId);
        throw error;
      }
      // 失败不删卡：留着那张卡片 + 「发送失败」标识，比一个只闪现几秒的 toast 有用。
      patchOptimistic({
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      pushToast({
        tone: 'error',
        message: '卡片发送失败',
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      finishOutgoing(optimisticId, controller);
    }
  }

  async function noopAsync(): Promise<void> {
    return undefined;
  }

  // 独占整个内容区、不要左侧列表的视图（含主页）。
  // 数据量大时列表查询耗时明显，侧边栏先用 skeleton 占位。
  const sidebarLoading =
    shell.view === 'messages'
      ? contacts.isLoading && recentContactsData.length === 0
      : shell.view === 'contacts'
        ? shell.contactTab === 'friends'
          ? buddies.isLoading || profiles.isLoading
          : allGroups.isLoading
        : false;

  const timeMachineActive = useTimeMachineStore((state) => state.active);
  const timeMachineHiddenConvs = useMemo(() => [...hiddenUidSet], [hiddenUidSet]);
  const timeMachineDeletedConvs = useMemo(() => [...deletedUidSet], [deletedUidSet]);

  useEffect(() => {
    if (!messageScope) return;
    if (useTimeMachineStore.getState().active) {
      useTimeMachineStore.getState().exit(null);
    }
  }, [messageScope]);

  const fullBleedView =
    timeMachineActive ||
    shell.view === 'home' ||
    shell.view === 'settings' ||
    shell.view === 'dressup' ||
    shell.view === 'collections' ||
    shell.view === 'guild-direct' ||
    shell.view === 'export' ||
    shell.view === 'analysis' ||
    shell.view === 'calendar' ||
    shell.view === 'composition' ||
    shell.view === 'qzone' ||
    shell.view === 'mail' ||
    shell.view === 'channel';
  const generatedDirectoryOptions = IS_WEB ? regularDirectoryOptions : onlineOptions;
  const directoryPersonas = trpc.account.listAgentLabPersonas.useQuery(
    undefined,
    generatedDirectoryOptions,
  );
  useCloneTaskRefresh();
  const directoryGroups = trpc.account.listAgentLabGroups.useQuery(
    undefined,
    generatedDirectoryOptions,
  );
  const directoryAssistant = trpc.account.listAssistantSessions.useQuery(undefined, {
    ...generatedDirectoryOptions,
    refetchInterval:
      generatedDirectoryOptions.enabled &&
      (conversationView === 'assistant' || conversationView === 'all' || assistantVisited)
        ? 2500
        : false,
  });
  const virtualRows = useMemo(
    () => [
      ...(directoryPersonas.data ?? []).map((item) => ({
        id: `virtual:persona:${item.id}`,
        kind: 'persona' as const,
        ownerId: item.id,
        name: item.name,
        uin: item.sourceUin,
        unreadCount: item.unreadCount,
        directoryRead: item.directoryRead,
        updatedAt: item.updatedAt,
        draftPreview: item.draftPreview,
        ...(item.lastMessageTime ? { lastMessageTime: item.lastMessageTime } : {}),
        ...(item.preview ? { preview: item.preview, previewMine: item.previewMine } : {}),
      })),
      ...(directoryGroups.data ?? []).map((item) => ({
        id: `virtual:group:${item.id}`,
        kind: 'group' as const,
        ownerId: item.id,
        name: item.name,
        updatedAt: item.updatedAt,
        ...(item.lastMessageTime ? { lastMessageTime: item.lastMessageTime } : {}),
        ...(item.preview ? { preview: item.preview, previewMine: item.previewMine } : {}),
        previewSender: item.previewSender,
        draftPreview: item.draftPreview,
        // 九宫格头像用成员源好友的 QQ 号。
        memberUins: item.memberUins,
        unreadCount: item.unreadCount,
        directoryRead: item.directoryRead,
      })),
    ],
    [directoryPersonas.data, directoryGroups.data],
  );
  const [virtualOpen, setVirtualOpen] = useState<{
    kind: 'persona' | 'group';
    id: string;
    revision: number;
  } | null>(null);
  const activeCloneId =
    cloneSearchTarget && cloneSearchTarget.kind !== 'assistant'
      ? `virtual:${cloneSearchTarget.kind}:${cloneSearchTarget.ownerId}`
      : virtualOpen && `virtual:${virtualOpen.kind}:${virtualOpen.id}`;
  const activeDirectoryConversation = ((): ActiveDirectoryConversation | null => {
    if (shell.view === 'agentlab')
      return activeCloneId ? { id: activeCloneId, category: 'clone' } : null;
    if (shell.view !== 'messages') return null;
    if (specialChat === 'assistant')
      return assistantSessionId
        ? { id: `assistant:${assistantSessionId}`, category: 'assistant' }
        : null;
    if (specialChat === 'guild')
      return activeGuildNodeId ? { id: `guild:${activeGuildNodeId}`, category: 'guild' } : null;
    // AI 助手（小Q）在常规视图里，不另设 category —— 目录行本身就能对上。
    if (arkFeedState)
      return {
        id: arkFeedState.conversationId,
        category: arkFeedState.kind === 'aiAssistant' ? undefined : arkFeedState.kind,
      };
    return shell.activeConversationId ? { id: shell.activeConversationId } : null;
  })();
  useGeneratedReplyNotifications(
    noticeAccountKey ? (openedUin ?? '') : '',
    noticeAccountKey ? (noticeConfig.data?.configId ?? '') : '',
    !settingsOpen && (!mobileLayout || !mobileConversationList)
      ? shell.view === 'messages' && specialChat === 'assistant' && assistantSessionId
        ? `assistant:${assistantSessionId}`
        : shell.view === 'agentlab'
          ? (activeCloneId ?? undefined)
          : undefined
      : undefined,
  );
  const accountNotifications = useAccountRecords('notifications', messageScope);
  const phoneBackupRows = useMemo(() => {
    const active = phoneBackupOverview.data?.active;
    if (!active) return [];
    const record = active.record;
    const dt = new Date(record.backupTime);
    const date = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    const sourceTag = `${record.dirName.slice(0, 6)}（${date}）`;
    const detailByCode = new Map(
      ((allGroups.data ?? []) as GroupDetailWire[]).map((detail) => [detail.groupCode, detail]),
    );
    return active.conversations.map((conv) =>
      phoneBackupConversationRow(
        {
          backupId: record.id,
          chatUin: conv.chatUin,
          title: conv.title,
          kind: conv.kind,
          peerUid: conv.peerUid,
          peerUin: conv.peerUin,
          lastTime: conv.lastTime,
          lastPreview: conv.lastPreview,
          lastSenderName: conv.lastSenderName,
          sourceTag,
        },
        {
          user,
          detail: detailByCode.get(conv.chatUin) ?? null,
          profileByUid,
          groupNameByCode,
          botUids,
        },
      ),
    );
  }, [phoneBackupOverview.data, allGroups.data, user, profileByUid, groupNameByCode, botUids]);
  const conversationViews = useMemo<ConversationViewDirectory>(() => {
    const withMute = (row: Conversation): Conversation =>
      accountNotifications[generatedMuteKey(row.id)] === true
        ? { ...row, preference: { ...fallbackPreference, ...row.preference, muted: true } }
        : row;
    const clone = virtualRows.map(virtualConversationRow).map(withMute);
    const assistant = (directoryAssistant.data ?? []).map(assistantConversationRow).map(withMute);
    const archivedIds = new Set([...hiddenUidSet, ...deletedUidSet]);
    const temporaryRows = Object.values(temporaryConversations).map((entry) => entry.conversation);
    for (const row of temporaryRows) if (row.hidden || row.deleted) archivedIds.add(row.id);
    const regular = sidebarConversations
      .filter((row) => row.type === 'merged' || !archivedIds.has(row.id))
      .map((row) =>
        row.type === 'merged' && (row.mergedKind === 'hidden' || row.mergedKind === 'deleted')
          ? { ...row, title: row.mergedKind === 'hidden' ? '已隐藏会话' : '已删除会话' }
          : row,
      );
    const directory: ConversationViewDirectory = {
      regular: [
        ...regular,
        generatedAggregateRow('clone', clone),
        generatedAggregateRow('assistant', assistant),
      ],
      groupAssistant: conversations.filter(
        (row) => row.type === 'group' && groupAssistantIds.has(row.id) && !archivedIds.has(row.id),
      ),
      official: (officialAccounts.data ?? []).map((item) =>
        feedConversationRow(
          {
            id: item.peerUid,
            name: item.displayName,
            uin: item.targetUin,
            avatarUrl: item.avatarUrl,
            sendTime: item.sendTime,
            prompt: item.prompt,
            unreadCount: item.unreadCount,
            directoryRead: item.directoryRead,
          },
          'official',
        ),
      ),
      service: (serviceAccounts.data ?? []).map((item) =>
        feedConversationRow(
          {
            id: item.appId,
            name: item.displayName,
            avatarUrl: item.avatarUrl,
            sendTime: item.sendTime,
            prompt: item.prompt,
            unreadCount: item.unreadCount,
            directoryRead: item.directoryRead,
          },
          'service',
        ),
      ),
      phoneBackup: phoneBackupRows,
      guild: guildConversationRows,
      hidden: [
        ...temporaryRows.filter((row) => row.hidden),
        ...hiddenConversationsById.values(),
      ].map((row) => ({
        ...row,
        unreadCount:
          archivedUnreadRef.current.get(row.id) ?? unreadByConv[row.id] ?? row.unreadCount ?? 0,
      })),
      deleted: [
        ...temporaryRows.filter((row) => row.deleted),
        ...deletedConversationsById.values(),
      ].map((row) => ({
        ...row,
        unreadCount:
          archivedUnreadRef.current.get(row.id) ?? unreadByConv[row.id] ?? row.unreadCount ?? 0,
      })),
      clone,
      assistant,
    };
    directory.regular = directory.regular.map((row) => {
      if (row.type !== 'merged') return row;
      const members = new Map(
        directory[aggregateView(row.mergedKind)].map((member) => [member.id, member]),
      );
      const unreadMembers = [...members.values()].filter((member) => (member.unreadCount ?? 0) > 0);
      const muted =
        (row.mergedKind === 'clone' || row.mergedKind === 'assistant') &&
        unreadMembers.length > 0 &&
        unreadMembers.every((member) => member.preference?.muted);
      return {
        ...row,
        ...(muted ? { preference: { ...fallbackPreference, ...row.preference, muted: true } } : {}),
        unreadCount: unreadMembers.reduce((count, member) => count + (member.unreadCount ?? 0), 0),
      };
    });
    return directory;
  }, [
    virtualRows,
    accountNotifications,
    unreadByConv,
    directoryAssistant.data,
    sidebarConversations,
    conversations,
    groupAssistantIds,
    groupAssistantPins,
    officialAccounts.data,
    serviceAccounts.data,
    phoneBackupRows,
    guildConversationRows,
    hiddenConversationsById,
    deletedConversationsById,
    hiddenUidSet,
    deletedUidSet,
    temporaryConversations,
  ]);
  const messageBadgeCount = useMemo(
    () => countMessageBadgeUnread(conversationViews, conversationPrefs, unreadMarkers.aggregates),
    [conversationViews, conversationPrefs, unreadMarkers.aggregates],
  );
  const { notifyInput, notifyReaction } = useMessageNotifications({
    selfUin: user.identityValue,
    selfUid: user.uid,
    conversations,
    preferences: conversationPrefs,
    groupAssistantIds,
    resolveGroupSenderName: resolveNoticeGroupSenderName,
    onMessageBatch: (messages) => {
      const jump = pendingProxyJump.current;
      if (!jump || jump.scope !== messageScope || jump.selection !== selectionRef.current) return;
      const { selection, id } = jump;
      if (
        messages.some(
          (row) =>
            !row.live &&
            row.conv === selection.id &&
            row.kind === (selection.kind === 'group' ? 'group' : 'c2c') &&
            proxyNoticeIdentity(row) === id,
        )
      )
        jump.resolve(true);
    },
    badgeCount: messageBadgeCount,
    foregroundConversation:
      messagesTabActive && !settingsOpen && !dressUpOpen ? selectedUid : undefined,
  });
  const keepInputBadgeHistory = showTypingBadge && showInputStatusEvents !== 'off';
  const unseenInputBadgesQuery = trpc.account.inputStatus.unseenBadges.useQuery(
    {
      expectedAccountUin: pinSession.binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: pinSession.binding?.expectedAccountConfigId ?? '',
    },
    {
      enabled: Boolean(keepInputBadgeHistory && pinSession.binding),
      staleTime: 0,
      cacheTime: 0,
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
    },
  );
  const markInputStatusSeen = useStableCallback((uid: string, at: number) => {
    const scope = pinSession.binding;
    if (!scope || !uid.startsWith('u_')) return;
    void client.account.inputStatus.markSeen.mutate({ ...scope, uid, at }).catch(() => undefined);
  });
  const viewedDirectUid =
    messagesTabActive &&
    isDirect &&
    !interactionViewportLocked &&
    !settingsOpen &&
    !dressUpOpen &&
    !(mobileLayout && mobileConversationList)
      ? selectedUid
      : '';
  const inputBadges = useInputBadges(
    showTypingBadge ? messageScope : '',
    recentContactsByUid,
    viewedDirectUid,
    unseenInputBadgesQuery.data,
    markInputStatusSeen,
    keepInputBadgeHistory,
  );
  useEffect(() => {
    if (!keepInputBadgeHistory && inputBadges.focused && viewedDirectUid.startsWith('u_')) {
      markInputStatusSeen(viewedDirectUid, Date.now());
    }
  }, [keepInputBadgeHistory, inputBadges.focused, viewedDirectUid, markInputStatusSeen]);
  const viewedConversationKey =
    inputBadges.focused &&
    messagesTabActive &&
    !interactionViewportLocked &&
    !settingsOpen &&
    !dressUpOpen &&
    !(mobileLayout && mobileConversationList) &&
    selectedConversation &&
    selectedConversation.type !== 'merged'
      ? `${selectedConversation.type === 'group' ? 'group' : 'c2c'}:${selectedConversation.id}`
      : '';
  const notificationForegroundView = !settingsOpen && !dressUpOpen ? shell.view : '';
  const notificationForegroundConversation =
    messagesTabActive &&
    !settingsOpen &&
    !dressUpOpen &&
    !(mobileLayout && mobileConversationList) &&
    selectedConversation &&
    selectedConversation.type !== 'merged'
      ? `${selectedConversation.type === 'group' ? 'group' : 'c2c'}:${selectedConversation.id}`
      : null;
  useEffect(() => {
    setNotificationForegroundState(notificationForegroundView, notificationForegroundConversation);
  }, [notificationForegroundView, notificationForegroundConversation]);
  useEffect(() => () => setNotificationForegroundState('', null), []);
  const visibleInteractionBadges = useMemo(() => {
    if (!showInteractionBadge) return undefined;
    if (!viewedConversationKey || !interactionBadges.badgeConversations.has(viewedConversationKey))
      return interactionBadges.badgeConversations;
    const next = new Set(interactionBadges.badgeConversations);
    next.delete(viewedConversationKey);
    return next;
  }, [showInteractionBadge, viewedConversationKey, interactionBadges.badgeConversations]);
  const handleLiveReaction = useStableCallback((event: ReactionEventWire) => {
    notifyReaction(event);
    if (event.groupCode !== selectedUid || !isGroup) return;
    setLiveReactionEvents((previous) =>
      previous.some((item) => item.id === event.id) ? previous : [...previous, event].slice(-256),
    );
  });
  const handleInputStatusRecord = useStableCallback((event: InputStatusEventWire) => {
    if (inputBadges.focused && event.uid === viewedDirectUid) {
      markInputStatusSeen(event.uid, Math.max(event.at, event.endedAt));
    }
    if (!isDirectPeer || event.uid !== selectedUid) return;
    setInputStatusNow(Date.now());
    setLiveInputStatusEvents((previous) => {
      const idx = previous.findIndex((item) => item.id === event.id);
      if (idx < 0) return [...previous, event].slice(-256);
      const next = previous.slice();
      next[idx] = {
        ...event,
        endedAt: Math.max(previous[idx]!.endedAt, event.endedAt),
        sampleCount: Math.max(previous[idx]!.sampleCount, event.sampleCount),
        stopped: previous[idx]!.stopped || event.stopped,
      };
      return next;
    });
  });
  const latestPeerMessage = useMemo(() => {
    if (!isDirectPeer || !selectedConversation) return undefined;
    for (let i = templateMessages.length - 1; i >= 0; i--) {
      const msg = templateMessages[i]!;
      const sender = msg.senderUid || msg.senderId;
      if (sender !== selectedConversation.id || grayTipOf(msg)) continue;
      const atMs = msg.createdAt ? Date.parse(msg.createdAt) : Number.NaN;
      if (!Number.isFinite(atMs)) continue;
      return { uid: selectedConversation.id, id: msg.id, atMs };
    }
    return undefined;
  }, [isDirectPeer, selectedConversation, templateMessages]);
  const qqPeerTyping = useQqLiveBusiness(
    pinSession.binding,
    selectedConversation?.type === 'direct' && shell.view === 'messages' ? selectedUid : '',
    user?.uid ?? '',
    notifyInput,
    inputBadges.record,
    handleLiveReaction,
    handleInputStatusRecord,
    latestPeerMessage,
    (uids) => {
      void refreshProfileCacheRef.current?.(uids);
    },
  );
  const notificationSettingsState = (() => {
    if (!convSettings || convSettings.ownerKey !== messageScope || convSettings.kind === 'dataline')
      return undefined;
    const type = convSettings.kind === 'group' ? 'group' : 'direct';
    const row = conversations.find((row) => row.id === convSettings.conv && row.type === type);
    if (!row) return undefined;
    const groupAssistant = type === 'group' && groupAssistantIds.has(row.id);
    return {
      groupAssistant,
      muted: groupAssistant || Boolean(conversationPrefs[row.id]?.muted ?? row.preference?.muted),
    };
  })();
  conversationViewsRef.current = conversationViews;
  const currentViewRows = useMemo(() => {
    const rows = conversationViewRows(conversationViews, conversationView, allConversationOptions);
    return conversationView === 'groupAssistant'
      ? rows.map((row) => ({
          ...row,
          pinStateKnown: false,
          preference: {
            ...fallbackPreference,
            ...row.preference,
            pinned: isAssistantPinned(row, groupAssistantPins),
          },
        }))
      : rows;
  }, [conversationViews, conversationView, allConversationOptions, groupAssistantPins]);
  const accountPins = useAccountRecords('pins', messageScope);
  const regularViewPreferences = useMemo(
    () => aggregatePinPreferences(conversationViews.regular, conversationPrefs, accountPins),
    [conversationViews.regular, conversationPrefs, accountPins],
  );
  const currentViewPreferences = useMemo(
    () =>
      conversationView === 'groupAssistant'
        ? groupAssistantPreferences(
            conversationViews.groupAssistant,
            conversationPrefs,
            groupAssistantPins,
          )
        : conversationView === 'regular'
          ? regularViewPreferences
          : conversationPrefs,
    [
      conversationView,
      conversationPrefs,
      conversationViews.groupAssistant,
      groupAssistantPins,
      regularViewPreferences,
    ],
  );
  const currentViewPaged =
    conversationView === 'regular' ||
    conversationView === 'all' ||
    conversationView === 'groupAssistant';
  const currentViewQueries =
    conversationView === 'all'
      ? [
          contacts,
          allGroups,
          officialAccounts,
          serviceAccounts,
          guildDirectSessions,
          directoryPersonas,
          directoryGroups,
          directoryAssistant,
          ...(allConversationOptions.includeHidden ? [hiddenSessions] : []),
          ...(allConversationOptions.includeDeleted ? [deletedSessions] : []),
        ]
      : conversationView === 'clone'
        ? [directoryPersonas, directoryGroups]
        : conversationView === 'assistant'
          ? [directoryAssistant]
          : conversationView === 'official'
            ? [officialAccounts]
            : conversationView === 'service'
              ? [serviceAccounts]
              : conversationView === 'phoneBackup'
                ? [phoneBackupOverview]
                : conversationView === 'guild'
                  ? [guildDirectSessions]
                  : conversationView === 'hidden'
                    ? [hiddenSessions]
                    : conversationView === 'deleted'
                      ? [deletedSessions]
                      : [contacts, allGroups, hiddenSessions, deletedSessions];
  const { error: currentViewError } = summarizeConversationDirectoryReads(currentViewQueries);
  const currentViewLoading =
    !currentViewRows.length && currentViewQueries.some((query) => query.isLoading);

  async function createAssistantConversation(): Promise<void> {
    if (aiApiBlockedReason) return;
    const pushToast = sourceToastPush(notificationSource({ kind: 'assistant' }));
    const source = messageScope;
    try {
      const session = await client.account.createAssistantSession.mutate();
      if (messageScopeRef.current !== source) return;
      void utils.account.listAssistantSessions.invalidate();
      if (conversationView !== 'assistant') changeConversationView('assistant');
      openAssistantConversation(session.id);
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '新建助手会话失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const [deletingAi, setDeletingAi] = useState(false);
  async function deleteAiConversations(rows: Conversation[]): Promise<void> {
    const pushToast = sourceToastPush(
      notificationSource({ kind: 'app', target: { kind: 'conversation-directory', scope: 'all' } }),
    );
    if (deletingAi || !rows.length) return;
    const source = messageScope;
    setDeletingAi(true);
    try {
      const [cloneRuns, assistantSessions] = await Promise.all([
        rows.some((row) => row.generated?.kind !== 'assistant')
          ? client.account.getAgentLabRunningConversations.query()
          : Promise.resolve([]),
        rows.some((row) => row.generated?.kind === 'assistant')
          ? client.account.listAssistantSessions.query()
          : Promise.resolve([]),
      ]);
      if (messageScopeRef.current !== source) return;
      const running = rows.filter((row) =>
        row.generated?.kind === 'assistant'
          ? assistantSessions.some(
              (session) => session.id === row.generated?.sessionId && session.running,
            )
          : cloneRuns.some(
              (run) => run.kind === row.generated?.kind && run.id === row.generated?.ownerId,
            ),
      );
      const deletion = generatedConversationDeletion(rows, running);
      const confirmed = await confirmReadState(deletion.title, deletion.message, {
        tone: 'warning',
        danger: 'solid',
        okLabel: '永久删除',
        cancelLabel: '取消',
      });
      if (!confirmed || messageScopeRef.current !== source) return;
      const failed: string[] = [];
      const assistantRows = rows.filter((row) => row.generated?.kind === 'assistant');
      const sessionIds = assistantRows.flatMap((row) =>
        row.generated?.sessionId ? [row.generated.sessionId] : [],
      );
      await Promise.all([
        ...(sessionIds.length
          ? [
              client.account.deleteAssistantSessions.mutate({ sessionIds }).then(
                () => {
                  if (messageScopeRef.current !== source) return;
                  setDeletedAssistantSessions((current) => [
                    ...new Set([...current, ...sessionIds]),
                  ]);
                  if (assistantSessionId && sessionIds.includes(assistantSessionId))
                    setSpecialChat(null);
                },
                () => {
                  failed.push(...assistantRows.map(conversationRowName));
                },
              ),
            ]
          : []),
        ...rows
          .filter((row) => row.generated?.kind !== 'assistant')
          .map(async (row) => {
            const target = row.generated;
            if (!target || target.kind === 'assistant' || messageScopeRef.current !== source)
              return;
            try {
              if (target.kind === 'persona')
                await client.account.deleteAgentLabPersona.mutate({ personaId: target.ownerId });
              else await client.account.deleteAgentLabGroup.mutate({ groupId: target.ownerId });
              if (messageScopeRef.current !== source) return;
              if (
                (virtualOpen?.kind === target.kind && virtualOpen.id === target.ownerId) ||
                (cloneSearchTarget?.kind === target.kind &&
                  cloneSearchTarget.ownerId === target.ownerId)
              ) {
                setVirtualOpen(null);
                setCloneSearchTarget(null);
                shell.switchView('messages');
                shell.backConversation();
              }
            } catch {
              failed.push(conversationRowName(row));
            }
          }),
      ]);
      if (messageScopeRef.current !== source) return;
      await Promise.all([
        utils.account.listAgentLabPersonas.invalidate(),
        utils.account.listAgentLabGroups.invalidate(),
        utils.account.listAssistantSessions.invalidate(),
        utils.account.generatedConversations.invalidate(),
      ]);
      if (failed.length)
        pushToast({ tone: 'error', title: '部分会话删除失败', detail: failed.join('、') });
    } catch (error) {
      pushToast({
        tone: 'error',
        title: '删除会话失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setDeletingAi(false);
    }
  }
  function exportConversationRows(rows: Conversation[]): void {
    requestConversationExport?.(
      conversationBatchSelection(
        rows.map((row) => ({
          id: row.id,
          name: conversationRowName(row),
          kind:
            row.generated?.kind === 'assistant'
              ? 'assistant'
              : row.generated?.kind === 'group'
                ? 'cloneGroup'
                : row.generated?.kind === 'persona'
                  ? 'persona'
                  : row.directoryKind === 'guild'
                    ? 'guild'
                    : row.directoryKind === 'service'
                      ? 'service'
                      : row.directoryKind === 'official'
                        ? 'official'
                        : row.type === 'group'
                          ? 'group'
                          : 'c2c',
          ownerId:
            row.generated?.ownerId ??
            (row.directoryKind === 'guild'
              ? row.id.slice(6)
              : row.directoryKind === 'service'
                ? row.id.slice(8)
                : row.id),
          sessionId: row.generated?.sessionId,
        })),
      ),
    );
  }
  const [cloneCreation, setCloneCreation] = useState<{
    scope: string;
    request: CloneCreationRequest;
  } | null>(null);
  function handleCreateClone(friendUids?: string[]): void {
    if (aiApiBlockedReason) return;
    setCloneCreation({ scope: messageScope, request: { kind: 'persona', friendUids } });
  }
  function handleCreateCloneGroup(): void {
    if (aiApiBlockedReason) return;
    setCloneCreation({ scope: messageScope, request: { kind: 'group' } });
  }
  const [calendarPageState, setCalendarPageState] = useState<{
    query: string;
    mode: CalendarWorkspaceMode;
    task: (CalendarTaskOpening & { accountScope: string }) | null;
    person: (PersonCalendarOpening & { accountScope: string }) | null;
    returnView: TemplateMainView | null;
    returnLabel?: string;
    revision: number;
  }>({
    query: '',
    mode: 'overview',
    task: null,
    person: null,
    returnView: null,
    revision: 0,
  });
  const calendarTask =
    calendarPageState.task?.accountScope === messageScope ? calendarPageState.task : null;
  const calendarPerson =
    calendarPageState.person?.accountScope === messageScope ? calendarPageState.person : null;
  const openOverviewCalendarPage = useStableCallback(
    (
      query: string = '',
      mode: CalendarWorkspaceMode = 'overview',
      options?: { returnView?: TemplateMainView | null },
    ) => {
      const originView =
        options?.returnView !== undefined
          ? options.returnView
          : shell.view !== 'calendar'
            ? shell.view
            : (calendarPageState.returnView ?? null);
      if (shell.view === 'messages') flushAllDirtyDrafts();
      setCalendarPageState((previous) => ({
        query: mode === 'on-this-day' ? '' : query,
        mode,
        person: null,
        task: null,
        returnView: originView,
        returnLabel:
          originView === 'home'
            ? '返回主页'
            : originView === 'messages'
              ? '返回会话'
              : originView
                ? '返回原处'
                : undefined,
        revision: previous.revision + 1,
      }));
      shell.switchView('calendar', 'open');
    },
  );
  const openPersonCalendar = useStableCallback((person: PersonCalendarOpening) => {
    if (!messageScope) return;
    const originView =
      shell.view !== 'calendar' ? shell.view : (calendarPageState.returnView ?? null);
    if (shell.view === 'messages') flushAllDirtyDrafts();
    setCalendarPageState((previous) => ({
      query: '',
      mode: 'person',
      person: { ...person, accountScope: messageScope },
      task: null,
      returnView: originView,
      returnLabel:
        originView === 'contacts'
          ? '返回联系人'
          : originView === 'messages'
            ? '返回原会话'
            : originView
              ? '返回原处'
              : undefined,
      revision: previous.revision + 1,
    }));
    shell.switchView('calendar', 'open');
  });
  const openCalendarTask = async (taskId: string) => {
    if (!pinSession.binding || !messageScope) return false;
    const task = await client.account.calendarOverview.openTask.query({
      ...pinSession.binding,
      taskId,
    });
    if (messageScopeRef.current !== messageScope) return false;
    const originView =
      shell.view !== 'calendar' ? shell.view : (calendarPageState.returnView ?? null);
    if (shell.view === 'messages') flushAllDirtyDrafts();
    setCalendarPageState((previous) => ({
      query: '',
      mode: 'overview',
      person: null,
      task: { ...task, taskId, accountScope: messageScope },
      returnView: originView,
      returnLabel: originView ? '返回原处' : undefined,
      revision: previous.revision + 1,
    }));
    shell.switchView('calendar', 'open');
    return true;
  };
  calendarOpenRef.current = shell.view === 'calendar';
  const knownCalendarTargets = useMemo(() => {
    if (shell.view !== 'calendar') return [];
    const known = new Map<string, OverviewCalendarTarget>();
    for (const row of [
      ...conversations,
      ...hiddenConversationsById.values(),
      ...deletedConversationsById.values(),
      ...Object.values(temporaryConversations).map((entry) => entry.conversation),
    ]) {
      if (row.type === 'direct' || row.type === 'group') {
        const target = calendarTargetForConversation(row);
        known.set(`${target.kind}:${target.conv}`, target);
      }
    }
    return [...known.values()];
  }, [
    shell.view,
    conversations,
    hiddenConversationsById,
    deletedConversationsById,
    temporaryConversations,
  ]);
  const sidebarView = shell.view === 'agentlab' ? 'messages' : shell.view;
  useLayoutEffect(() => {
    // 离开消息页后只恢复列表现场，不在列表重新挂载时重放上一次定位。
    if (sidebarView !== 'messages') setConversationLocate(null);
  }, [sidebarView]);
  const qzonePageReady = useMobilePageSettled(
    shell.view === 'qzone' && !arkFeedState,
    user.identityValue,
  );
  const [contactDirectoryQuery, setContactDirectoryQuery] = useState('');

  /** 防撤回面板「记录」页点一行：打开该会话的撤回列表（复用聊天区气泡与筛选）。 */
  function handleOpenRecallsAt(kind: 'c2c' | 'group', conv: string): void {
    const pushToast = sourceToastPush(
      notificationSource({ kind: 'conversation', conversationKind: kind, conv }),
    );
    // 同 id 理论上不会横跨群/私聊，但类型对得上才更稳（群号纯数字、uid 是 u_ 前缀）。
    const wantGroup = kind === 'group';
    const target = [
      conversations.find((c) => c.id === conv),
      hiddenConversationsById.get(conv),
      deletedConversationsById.get(conv),
    ].find((c) => c && c.type === (wantGroup ? 'group' : 'direct'));
    if (!target) {
      pushToast({
        tone: 'info',
        durationKind: 'failure',
        title: '找不到该会话',
        detail: '它可能已不在会话列表里，无法打开撤回列表。',
      });
      return;
    }
    void recalls.open(target, 'settings');
  }

  const findCachedGroupSourceForPeer = (
    peer: User,
  ): { groupCode: string; groupName?: string } | undefined => {
    const uid = peer.uid || peer.id;
    const uin =
      ['QQ', 'UIN'].includes(peer.identityLabel) && /^[1-9]\d{4,19}$/.test(peer.identityValue)
        ? peer.identityValue
        : '';
    const candidates: Array<{ groupCode: string; groupName?: string; active: boolean }> = [];
    const seen = new Set<string>();
    const add = (rawCode: string | undefined, groupName?: string, left = false) => {
      const code = normalizeGroupTempCode(rawCode);
      if (!code || seen.has(code)) return;
      seen.add(code);
      const listed = relationshipDirectory.groups.get(code)?.listed === true;
      candidates.push({ groupCode: code, groupName, active: listed && !left });
    };
    if (pinSession.binding && /^u_/.test(uid)) {
      const cachedGroups = queryClient.getQueryData<GroupMemberWire[]>([
        'contact-user-groups',
        pinSession.binding,
        uid,
        'all',
      ]);
      for (const row of cachedGroups ?? []) {
        add(row.groupCode, undefined, row.memberFlag === 1);
      }
    }
    if (pinSession.binding && uin) {
      const common = utils.account.qqWrite.commonRelationships.getData({
        ...pinSession.binding,
        target: uin,
      });
      for (const group of common?.groups ?? []) {
        add(group.groupCode, group.name);
      }
    }
    const snapshot = groupMemberResults.snapshot();
    for (const [groupCode, members] of Object.entries(snapshot)) {
      const member = members[uid];
      if (member) add(groupCode, undefined, member.memberFlag === 1);
    }
    for (const conv of conversations) {
      if (conv.type !== 'group' || conv.generated) continue;
      const member = conv.members.find(
        (item) => item.id === uid || (uin && item.identityValue === uin),
      );
      if (member) add(conv.id, conv.group.name, member.memberFlag === 1);
    }
    return candidates.find((item) => item.active) ?? candidates[0];
  };

  const openProfileChat = async (target: ProfileChatTarget): Promise<void> => {
    const pushToast = sourceToastPush(
      memberCard
        ? restoreNotificationSource(memberCard, setMemberCard)
        : notificationSource({ kind: 'app', target: { kind: 'view', view: 'contacts' } }),
    );
    const accountUin = user.identityValue;
    let known: Conversation;
    let patchedTempSource = false;
    if (target.kind === 'group') {
      const id = target.conversation.id;
      known =
        conversations.find((conversation) => conversation.id === id) ??
        hiddenConversationsById.get(id) ??
        deletedConversationsById.get(id) ??
        target.conversation;
    } else {
      let peer = target.user;
      if (peer.id === user.id) {
        peer = { ...peer, id: user.uid ?? '', identityLabel: 'QQ', identityValue: accountUin };
      }
      if (!peer.id && peer.identityLabel === 'QQ') {
        const profile = await client.account.getProfileByUin.query({ uin: peer.identityValue });
        if (profile?.uid) peer = { ...peer, id: profile.uid };
      }
      if (!peer.id) {
        pushToast({ tone: 'info', durationKind: 'failure', title: '暂时无法确定此人的会话身份' });
        return;
      }
      const local =
        profileByUid.get(peer.id) ?? (await client.account.getProfile.query({ uid: peer.id }));
      peer = localProfileUser(peer, local ?? undefined);
      if (useViewState.getState().openedUin !== accountUin) return;
      const existing =
        conversations.find((conversation) => conversation.id === peer.id) ??
        hiddenConversationsById.get(peer.id) ??
        deletedConversationsById.get(peer.id) ??
        temporaryConversations[peer.id]?.conversation;
      const resolved = resolveProfileDirectConversation({
        peer,
        currentUser: user,
        existing,
        relationshipDirectory,
        profileFriendship: local
          ? { isFriend: local.isFriend, friendshipKnown: local.friendshipKnown }
          : undefined,
        explicitSource: {
          groupCode: target.tempSourceGroupCode,
          groupName: target.tempSourceGroupName,
        },
        fallbackSource:
          !normalizeGroupTempCode(target.tempSourceGroupCode) &&
          !normalizeGroupTempCode(peer.profileContext?.groupCode)
            ? findCachedGroupSourceForPeer(peer)
            : undefined,
        groupNameByCode,
        fallbackPreference,
      });
      known = resolved.conversation;
      patchedTempSource = resolved.patchedTempSource;
    }
    if (useViewState.getState().openedUin !== accountUin) return;
    const id = known.id;
    const needsAppearance =
      !recentContactsData.some((contact) => contact.targetUid === id) || hiddenUidSet.has(id);
    if (needsAppearance || patchedTempSource)
      setTemporaryConversations((current) => {
        const previous = current[id];
        if (
          previous &&
          !patchedTempSource &&
          (previous.conversation.type !== 'direct' ||
            known.type !== 'direct' ||
            (previous.conversation.chatType === known.chatType &&
              previous.conversation.tempSourceGroupCode === known.tempSourceGroupCode &&
              previous.conversation.tempSourceGroupName === known.tempSourceGroupName))
        ) {
          return current;
        }
        return {
          ...current,
          [id]: {
            conversation: known,
            appearedAt:
              previous?.appearedAt ??
              (needsAppearance ? Date.now() : Date.parse(known.updatedAt) || 0),
          },
        };
      });
    setSpecialChat(null);
    setMobileConversationList(false);
    setArkFeedState(null);
    shell.openConversation(id);
    setConversationLocate({ id, revision: Date.now() });
  };

  type PreviewSource = 'member' | 'latest' | 'contact' | 'group-profile' | 'speech' | 'menu';
  const [specialPreview, setSpecialPreview] = useState<ConcreteConversation | null>(null);
  const [privatePreview, setPrivatePreview] = useState<{
    account: string;
    scope: string;
    source: PreviewSource;
    anchor?: HTMLElement;
    contactScope: string | null;
    conversation: Conversation;
    sender?: string;
    senderUin?: string;
    focusMessageId?: string;
    cursor?: ProfilePreviewCursor;
    rows: MessageWire[];
    deletedIds?: ReadonlySet<string>;
    hiddenIds?: ReadonlySet<string>;
    loading: boolean;
    loadingMore: boolean;
    cancelled?: boolean;
    moreCancelled?: boolean;
    error: string | null;
    hasMore: boolean;
  } | null>(null);
  const previewRequest = useRef(0);
  const anchoredPreviewTrigger = useRef<HTMLElement | undefined>(undefined);
  const privatePreviewGroup =
    privatePreview?.conversation.type === 'group' ? privatePreview.conversation.id : '';
  const activeMemberGroup = isGroup ? selectedUid : '';
  useLayoutEffect(() => {
    groupMemberResults.protect(
      [
        activeMemberGroup,
        deletedGroup,
        recalledGroup,
        recordsGroup,
        privatePreviewGroup,
        ...visibleConversationIds,
      ].filter(Boolean),
    );
  }, [
    groupMemberResults,
    activeMemberGroup,
    deletedGroup,
    recalledGroup,
    recordsGroup,
    privatePreviewGroup,
    visibleConversationIds,
  ]);
  const cancelPrivatePreview = () => {
    previewRequest.current++;
    setPrivatePreview((current) =>
      current && current.scope === messageScope && current.loading
        ? { ...current, loading: false, cancelled: true, error: null }
        : current,
    );
  };
  const cancelPrivatePreviewMore = () => {
    previewRequest.current++;
    setPrivatePreview((current) =>
      current && current.scope === messageScope && current.loadingMore
        ? { ...current, loadingMore: false, moreCancelled: true, error: null }
        : current,
    );
  };
  const closePrivatePreview = () => {
    previewRequest.current++;
    anchoredPreviewTrigger.current = undefined;
    setPrivatePreview(null);
  };
  function previewMenuConversation(conversation: ConcreteConversation) {
    // AI 助手（小Q）消息不在 c2c_msg_table，预览读不到内容；不弹空预览。
    if (conversation.type === 'direct' && conversation.directoryKind === 'aiAssistant') {
      closePrivatePreview();
      setSpecialPreview(null);
      return;
    }
    if (conversation.generated || readonlyConversationKind(conversation)) {
      closePrivatePreview();
      setSpecialPreview(conversation);
    } else {
      setSpecialPreview(null);
      void previewConversation(conversation, 'menu');
    }
  }
  const contactPreviewScope = JSON.stringify([
    shell.view,
    shell.contactTab,
    shell.selectedContactId,
    shell.selectedGroupConversationId,
    shell.contactWorkspaceTab,
    shell.contactOverviewOpen,
    shell.contactNotice,
  ]);
  useEffect(() => {
    previewRequest.current++;
    setPrivatePreview(null);
  }, [memberCard?.member.id, memberCard?.member.identityValue, user.identityValue, messageScope]);
  useEffect(() => {
    if (
      (privatePreview?.source !== 'contact' && privatePreview?.source !== 'group-profile') ||
      privatePreview.contactScope === contactPreviewScope
    )
      return;
    previewRequest.current++;
    setPrivatePreview(null);
  }, [contactPreviewScope, privatePreview?.source, privatePreview?.contactScope]);
  useEffect(() => {
    if (privatePreview?.source === 'latest' && privatePreview.conversation.id !== selectedUid) {
      previewRequest.current++;
      setPrivatePreview(null);
    }
  }, [privatePreview?.source, privatePreview?.conversation.id, selectedUid]);
  async function previewPrivateChat(peer: User, source: 'member' | 'contact' = 'member') {
    await previewConversation(
      {
        id: peer.uid || (peer.id.startsWith('u_') ? peer.id : ''),
        type: 'direct',
        otherUser: peer,
        group: null,
        members: [],
        updatedAt: new Date(0).toISOString(),
        preference: fallbackPreference,
        unreadCount: 0,
        lastMessage: null,
      },
      source,
    );
  }
  async function previewConversation(
    conversation: Conversation,
    source: PreviewSource,
    sender?: string,
    anchor?: HTMLElement,
    senderUin?: string,
    options?: { aroundSeq?: string; focusMessageId?: string },
  ) {
    // 小Q 不在 c2c_msg_table 里，预览读不到消息；不弹空预览。
    if (conversation.type === 'direct' && conversation.directoryKind === 'aiAssistant') {
      closePrivatePreview();
      setSpecialPreview(null);
      return;
    }
    const account = user.identityValue;
    const binding = messageBindingRef.current ?? undefined;
    const scope = messageScope;
    const contactScope =
      source === 'contact' || source === 'group-profile' ? contactPreviewScope : null;
    const request = ++previewRequest.current;
    anchoredPreviewTrigger.current = anchor;
    const isCurrent = () =>
      request === previewRequest.current &&
      messageScopeRef.current === scope &&
      useViewState.getState().openedUin === account;
    setPrivatePreview({
      account,
      scope,
      source,
      anchor,
      contactScope,
      conversation,
      sender,
      senderUin,
      focusMessageId: options?.focusMessageId,
      rows: [],
      loading: true,
      loadingMore: false,
      cancelled: false,
      moreCancelled: false,
      error: null,
      hasMore: false,
    });
    try {
      if (
        conversation.type === 'direct' &&
        !conversation.id &&
        /^\d+$/.test(conversation.otherUser.identityValue)
      ) {
        const profile = await client.account.getProfileByUin.query({
          uin: conversation.otherUser.identityValue,
          ...binding,
        });
        if (profile?.uid)
          conversation = {
            ...conversation,
            id: profile.uid,
            otherUser: { ...conversation.otherUser, id: profile.uid },
          };
      }
      if (!conversation.id) throw new Error('缺少会话身份');
      if (conversation.type === 'direct' && source !== 'menu') {
        const peer = conversation.otherUser;
        const local =
          profileByUid.get(peer.uid || peer.id) ??
          (await client.account.getProfile.query({ uid: peer.uid || peer.id, ...binding }));
        conversation = { ...conversation, otherUser: localProfileUser(peer, local ?? undefined) };
      }
      if (!isCurrent()) return;
      const target = convFetchKey(conversation);
      const [page, deleted, hidden] = await Promise.all([
        readProfilePreviewPage({
          ...target,
          binding,
          sender,
          senderUin,
          aroundSeq: options?.aroundSeq,
        }),
        client.account.deletedMsgIds.query(target),
        client.account.hiddenDeletedMsgIds.query(target),
      ]);
      if (!isCurrent()) return;
      setPrivatePreview({
        account,
        scope,
        source,
        anchor,
        contactScope,
        conversation,
        sender,
        senderUin,
        focusMessageId: options?.focusMessageId,
        cursor: page.cursor,
        rows: page.rows.map(toMessageWire),
        deletedIds: new Set(deleted.map(deletionIdentity)),
        hiddenIds: new Set(hidden.map(deletionIdentity)),
        loading: false,
        loadingMore: false,
        error: null,
        hasMore: page.hasMore,
      });
    } catch (error) {
      if (isCurrent())
        setPrivatePreview((current) =>
          current
            ? {
                ...current,
                loading: false,
                error: error instanceof Error ? error.message : String(error),
              }
            : null,
        );
    }
  }

  async function loadPrivatePreview() {
    const snapshot = privatePreview;
    if (!snapshot || snapshot.scope !== messageScope || snapshot.loadingMore || !snapshot.hasMore)
      return;
    const request = previewRequest.current;
    const first = snapshot.rows[0];
    if (!first && !snapshot.sender) return;
    setPrivatePreview({ ...snapshot, loadingMore: true, moreCancelled: false, error: null });
    try {
      const target = convFetchKey(snapshot.conversation);
      const page = await readProfilePreviewPage({
        binding: messageBindingRef.current ?? undefined,
        ...target,
        beforeSeq: first?.msgSeq,
        sender: snapshot.sender,
        senderUin: snapshot.senderUin,
        cursor: snapshot.cursor,
      });
      if (
        request !== previewRequest.current ||
        messageScopeRef.current !== messageScope ||
        useViewState.getState().openedUin !== snapshot.account
      )
        return;
      setPrivatePreview({
        ...snapshot,
        rows: [...page.rows.map(toMessageWire), ...snapshot.rows],
        cursor: page.cursor,
        loadingMore: false,
        hasMore: page.hasMore,
      });
    } catch (error) {
      if (request === previewRequest.current && messageScopeRef.current === messageScope)
        setPrivatePreview({
          ...snapshot,
          loadingMore: false,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  }

  useEffect(() => {
    if (!isGroup) resolveProfiles(loaded.map((message) => message.senderUid));
  }, [isGroup, loaded, resolveProfiles]);

  useEffect(() => {
    if (!privatePreview || privatePreview.scope !== messageScope) return;
    resolveProfiles([
      ...privatePreview.rows.map((row) => row.senderUid),
      ...(privatePreview.conversation.type === 'direct'
        ? [privatePreview.conversation.otherUser.id]
        : []),
    ]);
    if (privatePreview?.conversation.type !== 'group') return;
    const group = privatePreview.conversation;
    const account = privatePreview.account;
    const known = new Set(
      [...group.members, ...(selectedUid === group.id ? currentGroupMembers : [])].flatMap(
        (member) => [member.id, member.uin ?? ''],
      ),
    );
    const uids = privatePreview.rows.flatMap((row) => [
      row.senderUid,
      ...extractGrayTipUids(row.elements),
      ...row.elements.flatMap((element) => {
        const reply = element as RenderElementWire | null | undefined;
        const uid = reply?.type === 'reply' ? reply.data?.origSenderUid : undefined;
        return typeof uid === 'string' ? [uid] : [];
      }),
    ]);
    resolveProfiles(uids);
    resolvePreviewMembers(
      group.id,
      [...uids, ...senderUinsWithoutUid(privatePreview.rows)],
      known,
      () => useViewState.getState().openedUin === account,
    );
  }, [
    privatePreview,
    messageScope,
    currentGroupMembers,
    selectedUid,
    resolvePreviewMembers,
    resolveProfiles,
  ]);

  const previewEssence = trpc.account.listGroupEssenceSeqs.useQuery(
    { groupCode: privatePreviewGroup },
    {
      enabled: Boolean(privatePreviewGroup && privatePreview?.scope === messageScope),
      staleTime: 5 * 60 * 1000,
      refetchOnWindowFocus: false,
    },
  );
  const resolvedPreviewConversation = useMemo(() => {
    const conversation = privatePreview?.conversation;
    if (conversation?.type === 'direct')
      return {
        ...conversation,
        otherUser: localProfileUser(
          conversation.otherUser,
          profileByUid.get(conversation.otherUser.uid || conversation.otherUser.id),
        ),
      };
    if (conversation?.type !== 'group') return conversation;
    const members = new Map(
      [
        ...conversation.members,
        ...(selectedUid === conversation.id ? currentGroupMembers : []),
        ...Object.values(missingMembers[conversation.id] ?? {}).map(mapGroupMemberWire),
      ].map((member) => [member.id, member]),
    );
    return {
      ...conversation,
      members: [...members.values()],
      group: {
        ...conversation.group,
        essenceSeqs:
          selectedUid === conversation.id
            ? effectiveEssenceSeqs
            : (previewEssence.data ?? conversation.group.essenceSeqs),
        todoStates:
          selectedUid === conversation.id ? groupTodoStatesMap : conversation.group.todoStates,
      },
    };
  }, [
    privatePreview?.conversation,
    selectedUid,
    currentGroupMembers,
    missingMembers,
    mapGroupMemberWire,
    profileByUid,
    effectiveEssenceSeqs,
    groupTodoStatesMap,
    previewEssence.data,
  ]);

  const previewMemberMap = useMemo(
    () => new Map(resolvedPreviewConversation?.members.map((member) => [member.id, member]) ?? []),
    [resolvedPreviewConversation?.members],
  );
  const previewRows = privatePreview?.rows;
  const previewAccount = privatePreview?.account;
  const previewScope = privatePreview?.scope;
  const previewTarget = resolvedPreviewConversation
    ? convFetchKey(resolvedPreviewConversation)
    : null;
  const showPreviewHistoricalNames = useShowHistoricalNames(
    previewTarget && !isDatalineUid(previewTarget.conv)
      ? conversationDisplayKey(previewTarget.kind, previewTarget.conv)
      : undefined,
  );
  const withPreviewRecordedSenderName = useRecordedSenderNameProjection(
    showPreviewHistoricalNames && previewScope === messageScope ? previewTarget : null,
    pinSession.binding,
    previewRows ?? [],
  );
  const previewTemplateMessages = useMemo(() => {
    if (
      !previewRows ||
      !resolvedPreviewConversation ||
      previewAccount !== user.identityValue ||
      previewScope !== messageScope
    )
      return [];
    const baseRows =
      resolvedPreviewConversation.type === 'direct' &&
      previewTarget?.kind === 'c2c' &&
      previewTarget.conv.startsWith('u_')
        ? withWindowDevices(previewRows, previewTarget.conv)
        : previewRows;
    const rows = withPreviewRecordedSenderName
      ? baseRows.map(withPreviewRecordedSenderName)
      : baseRows;
    const replyIndex = createReplyPreviewIndex(rows);
    const lookupByUin = createMemberUinLookup(previewMemberMap);
    return rows.map((row) =>
      messageToTemplate(
        row,
        resolvedPreviewConversation,
        user,
        previewMemberMap,
        botUids,
        replyIndex,
        profileByUid,
        lookupByUin,
        showPreviewHistoricalNames,
      ),
    );
  }, [
    previewRows,
    previewAccount,
    previewScope,
    messageScope,
    resolvedPreviewConversation,
    previewTarget?.kind,
    previewTarget?.conv,
    user,
    previewMemberMap,
    botUids,
    profileByUid,
    withPreviewRecordedSenderName,
    showPreviewHistoricalNames,
  ]);
  const floatingPreview =
    privatePreview?.source === 'latest' ||
    privatePreview?.source === 'speech' ||
    privatePreview?.source === 'menu';
  function locatePreviewMessage(target: ReplyJumpTarget) {
    const conversation = resolvedPreviewConversation;
    if (!conversation || previewScope !== messageScopeRef.current || (!target.seq && !target.msgId))
      return false;
    if (
      !conversations.some((item) => item.id === conversation.id) &&
      !hiddenConversationsById.has(conversation.id) &&
      !deletedConversationsById.has(conversation.id)
    )
      setTemporaryConversations((current) => ({
        ...current,
        [conversation.id]: { conversation, appearedAt: Date.now() },
      }));
    closePrivatePreview();
    setMemberCard(null);
    setNumberGroupCard(null);
    const { kind, conv } = convFetchKey(conversation);
    jumpToConvSeq(
      kind,
      conv,
      target.seq == null ? undefined : String(target.seq),
      true,
      undefined,
      target.msgId,
    );
    return true;
  }
  async function locatePreviewReply(target: ReplyJumpTarget) {
    if (!previewTarget || previewScope !== messageScopeRef.current) return false;
    const request = previewRequest.current;
    const positive = (value: unknown) =>
      /^[1-9]\d*$/.test(String(value)) ? String(value) : undefined;
    const index = positive(target.index);
    const clientSeq = positive(target.clientSeq);
    let seq: string | null | undefined =
      previewTarget.kind === 'group' ? (positive(target.seq) ?? index) : index;
    if (previewTarget.kind === 'c2c' && !seq) {
      if (clientSeq && !target.msgId) {
        try {
          seq = await client.account.resolveReplySeq.query({
            conv: previewTarget.conv,
            clientSeq,
            senderUid: target.senderUid?.trim() || undefined,
            senderUin: positive(target.senderUin),
            sendTime: positive(target.sendTime),
          });
        } catch {
          seq = undefined;
        }
      } else if (!clientSeq) {
        seq = positive(target.seq);
      }
    }
    if (request !== previewRequest.current) return false;
    return locatePreviewMessage({ seq: seq ?? undefined, msgId: target.msgId });
  }
  const conversationPreviewContent =
    privatePreview &&
    resolvedPreviewConversation &&
    previewScope === messageScope &&
    privatePreview.account === user.identityValue ? (
      <GapMessagesModal
        key={`${previewScope}:${resolvedPreviewConversation.id}:${privatePreview.source}:${privatePreview.sender ?? ''}`}
        preview
        independent={Boolean(privatePreview.sender)}
        showTimeDividers
        embedded={!floatingPreview && !privatePreview.anchor}
        anchor={privatePreview.anchor}
        title={
          privatePreview.sender
            ? '本群发言'
            : privatePreview.source === 'latest'
              ? '预览新消息'
              : privatePreview.source === 'menu'
                ? '预览会话'
                : undefined
        }
        conversation={resolvedPreviewConversation}
        user={user}
        detailsBinding={pinSession.binding}
        messages={previewTemplateMessages}
        deletedIds={privatePreview.deletedIds}
        hiddenIds={privatePreview.hiddenIds}
        renderers={messageRenderers}
        loading={privatePreview.loading}
        loadingMore={privatePreview.loadingMore}
        cancelled={privatePreview.cancelled}
        moreCancelled={privatePreview.moreCancelled}
        error={privatePreview.rows.length ? null : privatePreview.error}
        hasMore={privatePreview.hasMore}
        moreFailed={Boolean(privatePreview.error)}
        totalCount={privatePreview.rows.length}
        onLoadMore={() => void loadPrivatePreview()}
        onCancel={cancelPrivatePreview}
        onCancelMore={cancelPrivatePreviewMore}
        onRetry={() =>
          void previewConversation(
            privatePreview.conversation,
            privatePreview.source,
            privatePreview.sender,
            privatePreview.anchor,
            privatePreview.senderUin,
          )
        }
        onClose={closePrivatePreview}
        focusMessageId={privatePreview.focusMessageId}
        onLocateMessage={(target) => {
          locatePreviewMessage(target);
        }}
        onLocateReply={locatePreviewReply}
        actions={{
          conversation: resolvedPreviewConversation,
          sendBlockedReason,
          quote:
            !qqReadOnly &&
            ordinaryQqConversation(resolvedPreviewConversation) &&
            previewTarget &&
            !isDatalineUid(previewTarget.conv)
              ? (message) => {
                  if (locatePreviewMessage({ seq: message.msgSeq, msgId: message.id }))
                    setSearchQuote({ scope: previewScope, message });
                }
              : undefined,
          forward: (messages) => void openSequentialForward(messages, resolvedPreviewConversation),
          merge: (messages) => handleMergeForward(messages, resolvedPreviewConversation),
          addMaterial: pinSession.binding
            ? (messages) => handleAddToComposition(messages, resolvedPreviewConversation)
            : undefined,
        }}
      />
    ) : null;

  const recalledView = recalledConv ? (
    <RecalledMessagesModal
      key={JSON.stringify([messageScope, recalledConv.type, recalledConv.id])}
      embedded={recalls.origin === 'settings'}
      conversation={recalledConv}
      user={user}
      detailsBinding={pinSession.binding}
      messages={recalledTemplateMessages}
      renderers={messageRenderers}
      loading={recalledLoading}
      hasMore={recalls.hasMore}
      onLoadMore={recalls.loadMore}
      error={recalls.error}
      onRetry={() => void recalls.retry()}
      onClose={() => recalls.close()}
      onJumpToMessage={(seq, messageId) => {
        const target = convFetchKey(recalledConv);
        if (recalls.origin === 'settings' || mobileLayout) recalls.close();
        jumpToConvSeq(target.kind, target.conv, seq, true, undefined, messageId);
      }}
    />
  ) : null;
  const conversationRecords = !messagesTabActive ? null : deletedConv?.id === selectedUid ? (
    <DeletedMessagesModal
      key={deletedConv.id}
      conversation={deletedConv}
      user={user}
      messages={deletedTemplateMessages}
      hiddenIds={hiddenDeletedIds}
      loading={deletedLoading}
      hasMore={deletions.hasMore}
      onLoadMore={deletions.loadMore}
      error={deletions.error}
      onRetry={() => void deletions.retry()}
      onRestore={qqReadOnly ? undefined : (msgId) => handleRestoreMessage(msgId, deletedConv)}
      onLocate={(seq, messageId) => {
        const target = convFetchKey(deletedConv);
        if (mobileLayout) closeConversationRecords();
        jumpToConvSeq(target.kind, target.conv, seq, true, undefined, messageId);
      }}
      onClose={closeConversationRecords}
    />
  ) : recalls.origin === 'conversation' && recalledConv?.id === selectedUid ? (
    recalledView
  ) : null;

  const openMainNavSettings = useStableCallback(() => {
    settingsNavigation.navigate(() => {
      if (shell.view === 'messages') flushAllDirtyDrafts();
      setMaintenanceTool(null);
      setSettingsSection('main-navigation');
      setSettingsSearchTarget({
        section: 'main-navigation',
        settingId: 'main-navigation-layout',
        revision: Date.now(),
      });
      shell.openPage('settings');
    });
  });

  const resetDirectNavigationContext = useStableCallback((nextView: TemplateMainView) => {
    if (nextView === 'calendar') {
      setCalendarPageState((previous) => ({
        query: '',
        mode: 'overview',
        person: null,
        task: null,
        returnView: null,
        returnLabel: undefined,
        revision: previous.revision + 1,
      }));
    } else if (nextView === 'analysis') {
      setAnalysisPageState((previous) => ({
        section: 'hub',
        tab: 'create',
        report: null,
        returnView: null,
        returnLabel: undefined,
        revision: previous.revision + 1,
      }));
    }
  });

  const navigateExperienceView = useStableCallback((nextView: TemplateMainView) => {
    if (nextView === 'home' && !showHome) {
      shell.switchView('messages');
      return;
    }
    if (shell.view === 'messages' && nextView !== 'messages') flushAllDirtyDrafts();
    resetDirectNavigationContext(nextView);
    shell.switchView(nextView, 'open');
  });

  const openArchiveExportPage = useStableCallback(
    (request?: Omit<ArchiveExportPageRequest, 'revision'>) => {
      if (shell.view === 'messages') flushAllDirtyDrafts();
      if (request) {
        setArchiveExportRequest((previous) => ({
          ...request,
          revision: (previous?.revision ?? 0) + 1,
        }));
      }
      shell.switchView('export', 'open');
    },
  );

  const openAnalysisWorkspacePage = useStableCallback(
    (options?: {
      section?: AnalysisWorkspaceSection;
      tab?: AnalysisWorkspaceTab;
      report?: AnalysisReportRequest | null;
      returnView?: TemplateMainView | null;
      returnLabel?: string;
    }) => {
      const originView =
        options?.returnView !== undefined
          ? options.returnView
          : shell.view !== 'analysis'
            ? shell.view
            : analysisPageState.returnView;
      if (shell.view === 'messages') flushAllDirtyDrafts();
      const targetSection: AnalysisWorkspaceSection =
        options?.section ?? (options?.report || options?.tab ? 'targeted' : 'hub');
      setAnalysisPageState((previous) => ({
        section: targetSection,
        tab: options?.tab ?? (options?.report ? 'reports' : 'create'),
        report: options?.report ?? null,
        returnView: originView,
        returnLabel:
          options?.returnLabel ??
          (originView === 'messages'
            ? '返回原会话'
            : originView === 'contacts'
              ? '返回联系人'
              : originView
                ? '返回原处'
                : undefined),
        revision: previous.revision + 1,
      }));
      shell.switchView('analysis', 'open');
    },
  );

  const openAnalysisReport = useStableCallback(async (id: string) => {
    const binding = messageBindingRef.current;
    const scope = messageScopeRef.current;
    const isCurrent = () =>
      messageScopeRef.current === scope &&
      useViewState.getState().openedUin === binding?.expectedAccountUin &&
      !useAppLock.getState().locked;
    if (!scope || !binding || !isCurrent()) return false;
    const saved = await client.account.analysisReports.get.query({ ...binding, id });
    if (!isCurrent()) return false;
    const request = restoredAnalysisRequest(saved.request);
    if (!request) throw new Error('暂时无法读取这份分析报告。');
    openAnalysisWorkspacePage({ tab: 'reports', report: request });
    return true;
  });

  useEffect(() => {
    const open = (event: Event) => {
      const id: unknown = (event as CustomEvent<unknown>).detail;
      if (typeof id !== 'string') return;
      void openAnalysisReport(id).catch((error: unknown) =>
        console.error('[analysis-reports] 无法打开报告', error),
      );
    };
    window.addEventListener('weq:open-saved-analysis', open);
    return () => window.removeEventListener('weq:open-saved-analysis', open);
  }, [openAnalysisReport]);

  const openCompositionPage = useStableCallback(() => {
    if (compositionWindow.popup && !compositionWindow.popup.closed) {
      compositionWindow.open();
      return;
    }
    if (shell.view === 'messages') flushAllDirtyDrafts();
    shell.switchView('composition', 'open');
  });

  const handleEnterTimeMachine = useStableCallback((dateKey: string, asOfSec?: number) => {
    if (shell.view === 'messages' && !isTimeMachineReadOnly()) flushAllDirtyDrafts();
    useTimeMachineStore.getState().enter(dateKey, asOfSec, { returnView: shell.view });
    shell.switchView('messages');
  });

  useEffect(() => {
    const onTimeMachineExit = (event: Event) => {
      const detail = (event as CustomEvent<TimeMachineExitEventDetail>).detail;
      const target = detail?.jumpToConv ?? useTimeMachineStore.getState().consumeExitTarget();
      if (target) {
        const jumpKind: 'group' | 'c2c' = target.kind === 'group' ? 'group' : 'c2c';
        jumpToConvSeq(jumpKind, target.conv, target.msgSeq, false, undefined, target.msgId);
        return;
      }
      if (detail?.returnView && detail.returnView !== shell.view) {
        shell.switchView(detail.returnView);
      }
    };
    window.addEventListener(TIME_MACHINE_EXIT_EVENT, onTimeMachineExit);
    return () => window.removeEventListener(TIME_MACHINE_EXIT_EVENT, onTimeMachineExit);
  }, [jumpToConvSeq, shell]);

  useEffect(() => {
    const onNavigate = (event: Event) => {
      const detail = (
        event as CustomEvent<
          Partial<Omit<OnThisDayCalendarNavigationPayload, 'view'>> & {
            view?: MainViewNavigationTarget;
          }
        >
      ).detail;
      const nextView = detail?.view;
      if (!nextView) return;
      if (
        nextView === 'on-this-day' ||
        (nextView === 'calendar' && detail?.calendarMode === 'on-this-day')
      ) {
        openOverviewCalendarPage('', 'on-this-day');
        return;
      }
      if (
        nextView === 'group-intersection' ||
        nextView === 'annual' ||
        nextView === 'star-orbit' ||
        nextView === 'meme-museum'
      ) {
        openAnalysisWorkspacePage({ section: nextView });
        return;
      }
      navigateExperienceView(nextView);
    };
    window.addEventListener(MAIN_VIEW_NAVIGATE_EVENT, onNavigate);
    return () => window.removeEventListener(MAIN_VIEW_NAVIGATE_EVENT, onNavigate);
  }, [navigateExperienceView, openAnalysisWorkspacePage, openOverviewCalendarPage]);

  const handleFeatureLocateMessage = useStableCallback((target: FeatureMessageLocateTarget) => {
    jumpToConvSeq(target.kind, target.conv, target.msgSeq, false, undefined, target.msgId);
  });

  const handleFeatureOpenConversation = useStableCallback(
    (target: { kind: 'group' | 'c2c'; conv: string }) => {
      jumpToConvSeq(target.kind, target.conv);
    },
  );

  const handleFeatureOpenGapPreview = useStableCallback((target: FeatureGapPreviewTarget) => {
    const existing = conversations.find((item) => item.id === target.conv);
    let conversation: Conversation;
    if (existing && existing.type !== 'merged') {
      conversation = existing;
    } else if (target.kind === 'group') {
      const name = target.title || groupNameByCode.get(target.conv) || target.conv;
      conversation = {
        id: target.conv,
        type: 'group',
        otherUser: null,
        group: {
          id: target.conv,
          name,
          identityLabel: '群号',
          identityValue: target.conv,
          avatarUrl: null,
          announcement: null,
          memberCount: 0,
          role: 'member',
        },
        members: [],
        updatedAt: new Date(0).toISOString(),
        preference: fallbackPreference,
        unreadCount: 0,
        lastMessage: null,
      };
    } else {
      const profile = profileByUid.get(target.conv);
      const displayName = target.title || profile?.remark || profile?.nick || target.conv;
      conversation = {
        id: target.conv,
        type: 'direct',
        otherUser: {
          id: target.conv,
          uid: target.conv.startsWith('u_') ? target.conv : undefined,
          identityLabel: 'QQ',
          identityValue: profile?.uin || target.conv,
          username: target.conv,
          displayName,
          avatarUrl: null,
        },
        group: null,
        members: [],
        updatedAt: new Date(0).toISOString(),
        preference: fallbackPreference,
        unreadCount: 0,
        lastMessage: null,
      };
    }
    void previewConversation(
      conversation,
      'menu',
      target.senderUid,
      undefined,
      target.senderUin,
      target.msgSeq || target.msgId
        ? { aroundSeq: target.msgSeq, focusMessageId: target.msgId }
        : undefined,
    );
  });

  const openAnnouncements = useOpenAnnouncement();
  const openAppSearchEntryNow = (entry: AppSearchEntry) => {
    if (
      (entry.target.kind === 'conversation-view' ||
        entry.target.kind === 'conversation-calendar' ||
        entry.target.kind === 'contact-notice' ||
        entry.target.kind === 'contact-overview' ||
        entry.target.kind === 'qzone-section' ||
        entry.target.kind === 'self-qzone-albums' ||
        entry.target.kind === 'task-tab') &&
      (!messageScope || messageScope !== messageScopeRef.current)
    )
      return;
    if (
      entry.target.kind === 'self-profile' &&
      entry.target.tab === 'edit' &&
      resolveWorkspaceFeature(
        { id: 'contacts.self-profile.edit' },
        messageScope,
        messageScopeRef.current,
      ).status !== 'available'
    )
      return;
    const target = entry.target;
    if (target.kind === 'group-files' || target.kind === 'group-albums') {
      if (!searchAccountKey || !messageScope || messageScope !== messageScopeRef.current) return;
      const current =
        shell.view === 'contacts'
          ? shell.selectedGroupConversation
          : messagesTabActive
            ? activeConversation
            : null;
      const group =
        current?.type === 'group' ? { code: current.id, name: current.group.name } : null;
      setSearchResourceGroup({
        accountKey: searchAccountKey,
        resource: target.kind,
        group,
        fromPicker: !group,
      });
      if (shell.view === 'settings' || shell.view === 'dressup') backShellPage();
      restoreGlobalSearch();
      return;
    }
    const isTransientPage = shell.view === 'settings' || shell.view === 'dressup';
    const leaveTransientPage = () => {
      if (isTransientPage) backShellPage();
    };
    setSearchDismissed(true);
    setSearchFocused(false);
    setSettingsSearchTarget(null);
    setMaintenanceTool(null);
    if (target.kind === 'setting') {
      if (shell.view === 'messages') flushAllDirtyDrafts();
      setSettingsSection(target.section);
      if (target.item || target.settingId)
        setSettingsSearchTarget({
          section: target.section,
          item: target.item,
          settingId: target.settingId,
          revision: Date.now(),
        });
      shell.openPage('settings');
    } else if (target.kind === 'contact-notice') {
      shell.openContactNotice(target.notice);
    } else if (target.kind === 'contact-overview') {
      leaveTransientPage();
      openAnalysisWorkspacePage({
        section: 'group-intersection',
        returnView: isTransientPage ? null : undefined,
      });
    } else if (target.kind === 'qzone-section') {
      setArkFeedState(null);
      setQzoneSpaceRequest({
        accountUin: user.identityValue,
        uin: user.identityValue,
        revision: crypto.randomUUID(),
        catalog: { section: target.section, source: messageScope },
      });
      shell.switchView('qzone', 'open');
    } else if (target.kind === 'self-qzone-albums') {
      leaveTransientPage();
      setQzoneAlbumOpen(true);
    } else if (target.kind === 'task-tab') {
      leaveTransientPage();
      setToolSearchRequest((previous) => ({
        scope: messageScope,
        tool: 'tasks',
        taskTab: target.tab,
        revision: (previous?.revision ?? 0) + 1,
      }));
    } else if (target.kind === 'conversation-calendar') {
      leaveTransientPage();
      openOverviewCalendarPage(
        target.mode === 'on-this-day' ? '' : (readConversationListQuery.current?.() ?? ''),
        target.mode ?? 'overview',
        isTransientPage ? { returnView: null } : undefined,
      );
    } else if (target.kind === 'conversation-view') {
      setSurfaceNavigation((value) => value + 1);
      setMobileConversationList(true);
      if (mobileLayout) changeConversationView(target.view, 'switch');
      else switchConversationView(target.view);
      shell.switchView('messages', 'detail');
    } else if (target.kind === 'conversation-directory') {
      flushAllDirtyDrafts();
      setSurfaceNavigation((value) => value + 1);
      setMobileConversationList(true);
      if (!mobileLayout) shell.setQuery('');
      changeConversationView(
        target.scope === 'virtual'
          ? 'clone'
          : target.scope === 'guild'
            ? 'guild'
            : target.scope === 'all'
              ? 'all'
              : 'regular',
      );
      shell.switchView('messages', 'detail');
    } else if (target.kind === 'tool') {
      if (target.tool === 'assistant') {
        changeConversationView('assistant');
        setMobileConversationList(true);
        const session = directoryAssistant.data?.[0];
        if (session) openAssistantConversation(session.id);
        else shell.switchView('messages', 'detail');
        return;
      }
      leaveTransientPage();
      if (target.tool === 'backfill') {
        if (shell.view === 'messages') flushAllDirtyDrafts();
        setArchiveExportRequest((previous) => ({
          tab: 'backfill',
          roamingDraft: { targets: [], targetMode: 'select' },
          revision: (previous?.revision ?? 0) + 1,
        }));
        shell.switchView('export', 'open');
        return;
      }
      if (target.tool === 'export') {
        if (shell.view === 'messages') flushAllDirtyDrafts();
        setArchiveExportRequest((previous) => ({
          tab: target.exportTab === 'viewer' ? 'viewer' : 'export',
          exportDraft:
            target.exportTab === 'viewer'
              ? null
              : target.exportMode
                ? { mode: target.exportMode, fixedScope: false }
                : null,
          revision: (previous?.revision ?? 0) + 1,
        }));
        shell.switchView('export', 'open');
        return;
      }
      if (target.tool === 'analysis') {
        openAnalysisWorkspacePage({
          section: target.analysisSection ?? 'targeted',
          tab: target.analysisTab ?? 'create',
          ...(isTransientPage ? { returnView: null } : {}),
        });
        return;
      }
      setToolSearchRequest((previous) => ({
        scope: messageScope,
        tool: target.tool,
        exportMode: target.exportMode,
        exportTab: target.exportTab,
        analysisTab: target.analysisTab,
        revision: (previous?.revision ?? 0) + 1,
      }));
    } else if (target.kind === 'clone-create') {
      leaveTransientPage();
      if (target.group) handleCreateCloneGroup();
      else handleCreateClone();
    } else if (target.kind === 'self-profile') {
      if (shell.view === 'messages') flushAllDirtyDrafts();
      setMemberCard(null);
      setPrivatePreview(null);
      shell.openContactDetails({ ...user, createdAt: '' }, target.tab);
    } else if (target.kind === 'composition') {
      leaveTransientPage();
      if (target.tab === 'material') setMaterialTabRequest((current) => current + 1);
      if (compositionWindow.popup && !compositionWindow.popup.closed) {
        compositionWindow.open();
      } else {
        if (shell.view === 'messages') flushAllDirtyDrafts();
        shell.switchView('composition', 'open');
      }
    } else if (target.kind === 'announcements') {
      leaveTransientPage();
      openAnnouncements();
    } else if (target.kind === 'dressup') {
      if (shell.view === 'messages') flushAllDirtyDrafts();
      setDressUpTarget(target.dressKind ? { kind: target.dressKind, revision: Date.now() } : null);
      shell.openPage('dressup');
    } else {
      if (shell.view === 'messages' && target.view !== 'messages') flushAllDirtyDrafts();
      if (target.view === 'home' && !showHome) {
        shell.switchView('messages', 'open');
        return;
      }
      if (target.view === 'guild-direct') {
        setMobileConversationList(true);
        changeConversationView('guild');
        shell.switchView('messages', 'detail');
        return;
      }
      if (target.view === 'analysis') {
        openAnalysisWorkspacePage({
          section: 'hub',
          tab: 'create',
          report: null,
          ...(isTransientPage ? { returnView: null } : {}),
        });
        return;
      }
      if (target.view === 'calendar') {
        openOverviewCalendarPage(
          '',
          'overview',
          isTransientPage ? { returnView: null } : undefined,
        );
        return;
      }
      shell.switchView(target.view, 'open');
    }
  };

  const openAppSearchEntry = (entry: AppSearchEntry) => {
    settingsNavigation.navigate(() => openAppSearchEntryNow(entry));
  };

  const openAppSearchResult = (entry: AppSearchEntry) => {
    searchOpenedSettings.current = entry.target.kind === 'setting' ? searchAccountKey : null;
    returnFromSearchTarget.current =
      entry.target.kind !== 'group-files' &&
      entry.target.kind !== 'group-albums' &&
      entry.target.kind !== 'setting';
    openAppSearchEntry(entry);
  };

  const closeSearchedSettings = () => {
    const restore =
      searchOpenedSettings.current === searchAccountKey && Boolean(searchReturn.target);
    searchOpenedSettings.current = null;
    backShellPage();
    if (restore) restoreGlobalSearch();
  };

  const openJoinedProjectGroup = useStableCallback(async (isActive: () => boolean) => {
    if (!pinSession.binding) throw new Error('账号与数据源尚未就绪，请稍后重试。');
    const isCurrent = () => isActive() && messageScopeRef.current === messageScope;
    const inGroup = await client.account.isProjectGroupJoined.query(pinSession.binding);
    if (!isCurrent() || !inGroup) return false;
    settingsNavigation.navigate(() => {
      if (!isCurrent()) return;
      searchOpenedSettings.current = null;
      rememberSearchGroup({ code: PROJECT_GROUP_CODE, name: PROJECT_GROUP_NAME });
      jumpToConvSeq('group', PROJECT_GROUP_CODE);
    });
    return true;
  });

  const groupSearchTarget = activeSearchResourceGroup?.group;
  const closeGroupSearch = () => {
    setSearchResourceGroup((current) =>
      current?.fromPicker && current.group ? { ...current, group: null } : null,
    );
  };
  const searchPanelOpen = (searchQuery || searchFocused) && !searchDismissed;
  const groupResourceSearchPanel =
    searchPanelOpen && activeSearchResourceGroup ? (
      <SearchGroupFiles
        key={`${activeSearchResourceGroup.accountKey}:${activeSearchResourceGroup.resource}`}
        group={groupSearchTarget ?? null}
        onPick={(group) =>
          setSearchResourceGroup({ ...activeSearchResourceGroup, group, fromPicker: true })
        }
        onBack={closeGroupSearch}
      >
        {groupSearchTarget && activeSearchResourceGroup.resource === 'group-albums' ? (
          <GroupAlbumDialog
            embedded
            groupCode={groupSearchTarget.code}
            groupName={groupSearchTarget.name}
            onClose={closeGroupSearch}
          />
        ) : groupSearchTarget ? (
          <GroupFileDialog
            embedded
            groupCode={groupSearchTarget.code}
            groupName={groupSearchTarget.name}
            onJumpToMessage={(seq, msgId) =>
              jumpToSearchConversation('group', groupSearchTarget.code, seq, msgId)
            }
            onClose={closeGroupSearch}
          />
        ) : null}
      </SearchGroupFiles>
    ) : null;

  const openFeatureLink = useStableCallback((event: Event) => {
    const id: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof id !== 'string' || useAppLock.getState().locked) return;
    const entry = findLinkedAppEntry(id, showHome);
    if (entry) openAppSearchEntry(entry);
  });
  useEffect(() => {
    window.addEventListener(OPEN_FEATURE_EVENT, openFeatureLink);
    return () => window.removeEventListener(OPEN_FEATURE_EVENT, openFeatureLink);
  }, [openFeatureLink]);

  const openForwardedConversations = (target: ForwardedConversations) => {
    const { binding, targets } = target;
    const isCurrent = () => {
      const current = sharedAccountBinding();
      return (
        !useAppLock.getState().locked &&
        useViewState.getState().openedUin === binding.expectedAccountUin &&
        current?.expectedAccountUin === binding.expectedAccountUin &&
        current.expectedAccountConfigId === binding.expectedAccountConfigId
      );
    };
    if (!isCurrent()) return;
    if (targets.length > 1) {
      setForwardedConversations(target);
      return;
    }
    const [destination] = targets;
    if (!destination) return;
    settingsNavigation.navigate(() => {
      if (!isCurrent()) return;
      const directory = conversationViewsRef.current;
      const type = destination.kind === 'group' ? 'group' : 'direct';
      if (
        !directory ||
        !Object.values(directory).some((rows: readonly Conversation[]) =>
          rows.some((row) => row.id === destination.id && row.type === type),
        )
      ) {
        pushToast({ tone: 'info', title: '目标会话当前不可打开' });
        return;
      }
      setForwardedConversations(null);
      jumpToConvSeq(
        destination.kind,
        destination.id,
        destination.seq,
        false,
        undefined,
        destination.messageId,
      );
      target.onOpened?.();
    });
  };

  const openNotificationTarget = useStableCallback(
    (target: import('../lib/notificationNavigation').NotificationTarget) => {
      if (target.kind === 'forwarded-conversations') {
        openForwardedConversations(target);
        return;
      }
      settingsNavigation.navigate(() => {
        if (target.kind === 'app') {
          openAppSearchEntryNow({
            id: 'notification',
            title: '',
            path: '',
            keywords: [],
            target: target.target,
          });
          if (target.target.kind === 'setting' && target.recordId)
            setSettingsSearchTarget({
              ...target.target,
              recordId: target.recordId,
              revision: Date.now(),
            });
        } else if (target.kind === 'task') {
          if (shell.view === 'settings' || shell.view === 'dressup') backShellPage();
          setToolSearchRequest((previous) => ({
            scope: messageScope,
            tool: 'tasks',
            revision: (previous?.revision ?? 0) + 1,
          }));
          useWorkspaceMenu.getState().focusTask(target.id);
        } else if (target.kind === 'conversation') {
          const kind = target.conversationKind === 'group' ? 'group' : 'c2c';
          if (
            target.conv &&
            target.conversationKind !== 'dataline' &&
            !conversations.some((row) => row.id === target.conv) &&
            !hiddenConversationsById.has(target.conv) &&
            !deletedConversationsById.has(target.conv) &&
            !temporaryConversations[target.conv] &&
            ![
              ...(conversationViewsRef.current?.official ?? []),
              ...(conversationViewsRef.current?.service ?? []),
            ].some(
              (row) =>
                row.id === target.conv ||
                (row.type === 'direct' && row.otherUser.id === target.conv),
            )
          ) {
            const profile = kind === 'c2c' ? profileByUid.get(target.conv) : undefined;
            const displayName =
              kind === 'group'
                ? groupNameByCode.get(target.conv) || target.conv
                : profile?.remark || profile?.nick || target.conv;
            const fallbackConversation: Conversation =
              kind === 'group'
                ? sharedGroupConversation({
                    code: target.conv,
                    name: displayName,
                    avatar: avatarFromGroupCode(target.conv) ?? '',
                  })
                : {
                    id: target.conv,
                    type: 'direct',
                    directoryKind: 'qq',
                    chatType: 'c2c',
                    otherUser: {
                      id: target.conv,
                      uid: target.conv,
                      username: displayName,
                      displayName,
                      identityLabel: 'UID',
                      identityValue: target.conv,
                      avatarUrl: null,
                    },
                    group: null,
                    members: [],
                    updatedAt: '',
                    preference: fallbackPreference,
                    unreadCount: 0,
                    lastMessage: null,
                  };
            setTemporaryConversations((current) =>
              current[target.conv]
                ? current
                : {
                    ...current,
                    [target.conv]: { conversation: fallbackConversation, appearedAt: Date.now() },
                  },
            );
          }
          jumpToConvSeq(kind, target.conv, target.seq, false, undefined, target.msgId, {
            notification: true,
          });
        } else if (target.kind === 'flash-share') {
          if (shell.view === 'settings' || shell.view === 'dressup') backShellPage();
          setTaskFlashShare({ ...target, scope: messageScope });
        } else if (target.kind === 'mail') {
          setMailOpenTarget({
            id: target.mailId,
            folderId: target.folderId,
            revision: crypto.randomUUID(),
          });
          openMailView();
        } else if (target.kind === 'contact') {
          const contact = profileContacts.find(
            (person) => person.id === target.id || person.uid === target.id,
          );
          if (contact) shell.openContactDetails(contact, target.tab);
          else shell.switchView('contacts', 'open');
        } else if (target.kind === 'contact-notice') {
          shell.openContactNotice(target.notice);
        } else if (target.kind === 'assistant') {
          changeConversationView('assistant');
          setMobileConversationList(true);
          shell.switchView('messages', 'detail');
        } else if (target.kind === 'generated-reply') {
          const { conversationKind: kind, conversationId: id, messageId } = target;
          const rowId = kind === 'assistant' ? `assistant:${id}` : `virtual:${kind}:${id}`;
          const view = kind === 'assistant' ? 'assistant' : 'clone';
          const row = conversationViewsRef.current?.[view].find((item) => item.id === rowId);
          const title = row
            ? conversationRowName(row)
            : kind === 'assistant'
              ? 'WeQ 助手'
              : '克隆会话';
          const hit: GeneratedSearchHit | undefined = messageId
            ? {
                category: kind === 'assistant' ? 'assistantMessage' : 'cloneMessage',
                kind,
                ownerId: kind === 'assistant' ? 'assistant' : id,
                sessionId: kind === 'assistant' ? id : null,
                messageId,
                title,
                sessionTitle: title,
                content: '',
                ts: 0,
              }
            : undefined;
          if (kind === 'assistant') {
            changeConversationView('assistant');
            openAssistantConversation(id, hit);
          } else {
            flushAllDirtyDrafts();
            locateConversationInView(rowId, 'clone');
            setMobileConversationList(false);
            setSpecialChat(null);
            setArkFeedState(null);
            setCloneSearchTarget(hit ?? null);
            setVirtualOpen({ kind, id, revision: Date.now() });
            shell.switchView('agentlab', 'detail');
          }
        } else if (target.kind === 'group') {
          if (target.memberSort) {
            const binding = sharedAccountBinding();
            if (binding)
              openRosterSort(
                `${binding.expectedAccountUin}:${binding.expectedAccountConfigId}`,
                target.id,
                target.memberSort,
              );
          }
          const group = contactDirectoryConversations.find(
            (conversation) => conversation.type === 'group' && conversation.id === target.id,
          );
          setGroupWorkspaceLocation({ code: target.id, section: target.section ?? 'profile' });
          shell.openGroupDetails(
            group?.type === 'group'
              ? group
              : sharedGroupConversation({
                  code: target.id,
                  name: target.id,
                  avatar: avatarFromGroupCode(target.id) ?? '',
                }),
          );
        } else if (target.kind === 'qzone') {
          flushAllDirtyDrafts();
          setArkFeedState(null);
          setQzoneSpaceRequest({
            accountUin: user.identityValue,
            uin: target.target.uin,
            target: target.target,
            revision: crypto.randomUUID(),
          });
          shell.switchView('qzone', 'open');
        } else if (target.kind === 'group-resource') {
          openGroupResourceWindow(target.request);
        }
      });
    },
  );
  useEffect(() => onNotificationNavigation(openNotificationTarget), [openNotificationTarget]);
  const mailBadge = useMailNavigation(
    openedUin,
    !IS_WEB || firstPageStreamReady,
    openNotificationTarget,
  );
  const openMailCard = useStableCallback((mailId: string) => {
    if (!useAppLock.getState().locked) openNotificationTarget({ kind: 'mail', mailId });
  });

  useMobileBack(
    mobileLayout &&
      !mobileConversationList &&
      ((shell.view === 'messages' && Boolean(specialChat || arkFeedState || phoneBackupChat)) ||
        shell.view === 'agentlab'),
    () => setMobileConversationList(true),
    8,
    () => document.querySelector<HTMLElement>('.app-shell > .chat-main'),
  );
  const backSpecialConversation = () => {
    if (!mobileLayout || !mobileBack()) setMobileConversationList(true);
  };
  const closeSpecialConversation = useStableCallback(() => {
    if (mobileLayout) {
      backSpecialConversation();
      return;
    }
    flushAllDirtyDrafts();
    setSpecialChat(null);
    setArkFeedState(null);
    setPhoneBackupChat(null);
    setVirtualOpen(null);
    setCloneSearchTarget(null);
    setGuildSearchTarget(null);
    setAssistantSearchTarget(null);
    shell.backConversation();
    if (shell.view === 'agentlab') shell.switchView('messages');
  });
  const openPhoneBackupRecord = useStableCallback(async (id: string) => {
    if (!pinSession.binding) throw new Error('当前账号尚未准备就绪，无法打开手机备份');
    await client.phoneBackup.setActive.mutate({ id, ...pinSession.binding });
    await utils.phoneBackup.overview.invalidate();
    setPhoneBackupChat(null);
    setMobileConversationList(false);
    switchConversationView('phoneBackup');
    setRegularReturnScope(messageScope);
    shell.switchView('messages', 'detail');
  });

  const locateCalendarMessage: CalendarNavigate = (target, anchor, record) => {
    flushAllDirtyDrafts();
    setMobileConversationList(false);
    if (target.kind === 'guild') {
      locateConversationInView(`guild:${target.conv}`, 'guild');
      setSpecialChat('guild');
      setArkFeedState(null);
      setGuildSearchTarget({
        kind: 'guildMessage',
        nodeId: target.conv,
        msgId: anchor.id,
        msgSeq: anchor.seq,
        revision: crypto.randomUUID(),
      });
      shell.switchView('messages', 'detail');
    } else if (target.kind === 'assistant') {
      changeConversationView('assistant');
      openAssistantConversation(target.conv, {
        category: 'assistantMessage',
        kind: 'assistant',
        ownerId: 'assistant',
        sessionId: target.conv,
        messageId: anchor.id,
        title: target.name,
        sessionTitle: target.name,
        content: '',
        ts: anchor.time * 1000,
      });
    } else if (target.kind === 'persona' || target.kind === 'cloneGroup') {
      changeConversationView('clone');
      setSpecialChat(null);
      setCloneSearchTarget({
        category: 'cloneMessage',
        kind: target.kind === 'persona' ? 'persona' : 'group',
        ownerId: target.conv,
        sessionId: anchor.sessionId ?? null,
        messageId: anchor.id,
        title: target.name,
        sessionTitle: '',
        content: '',
        ts: anchor.time * 1000,
      });
      shell.switchView('agentlab', 'detail');
    } else if (target.kind === 'official' || target.kind === 'service') {
      changeConversationView(target.kind);
      setSpecialChat(null);
      setArkFeedState({
        kind: target.kind,
        conversationId: target.kind === 'service' ? `service:${target.conv}` : target.conv,
        title: target.name,
        anchorId: anchor.id,
      });
      shell.switchView('messages', 'detail');
    } else {
      if (
        resolveWorkspaceFeature(
          {
            id: 'messages.locate',
            message: { conversation: target.conv, seq: anchor.seq, msgId: anchor.id },
          },
          messageScope,
          messageScopeRef.current,
        ).status !== 'available'
      )
        return;
      if (
        (target.kind === 'group' || target.kind === 'c2c') &&
        !conversations.some((row) => row.id === target.conv) &&
        !hiddenConversationsById.has(target.conv) &&
        !deletedConversationsById.has(target.conv) &&
        !temporaryConversations[target.conv]
      ) {
        const fallbackConversation: Conversation =
          target.kind === 'group'
            ? sharedGroupConversation({
                code: target.conv,
                name: target.name || target.conv,
                avatar: target.avatar ?? avatarFromGroupCode(target.conv) ?? '',
              })
            : {
                id: target.conv,
                type: 'direct',
                directoryKind: 'qq',
                chatType: 'c2c',
                otherUser: {
                  id: target.conv,
                  uid: target.conv,
                  username: target.name || target.conv,
                  displayName: target.name || target.conv,
                  identityLabel: 'UID',
                  identityValue: target.conv,
                  avatarUrl: target.avatar,
                },
                group: null,
                members: [],
                updatedAt: '',
                preference: fallbackPreference,
                unreadCount: 0,
                lastMessage: null,
              };
        setTemporaryConversations((current) =>
          current[target.conv]
            ? current
            : {
                ...current,
                [target.conv]: { conversation: fallbackConversation, appearedAt: Date.now() },
              },
        );
      }
      jumpToConvSeq(
        target.kind === 'group' ? 'group' : 'c2c',
        target.conv,
        anchor.seq,
        false,
        record,
        anchor.id,
      );
    }
  };

  const selectSidebarContact = useStableCallback((contact: Contact) =>
    settingsNavigation.navigate(() => {
      setSurfaceNavigation((value) => value + 1);
      shell.selectContact(contact);
    }),
  );
  const selectSidebarGroup = useStableCallback((id: string) =>
    settingsNavigation.navigate(() => {
      setSurfaceNavigation((value) => value + 1);
      setGroupWorkspaceLocation({ code: id, section: 'profile' });
      shell.selectGroup(id);
    }),
  );
  const calendarPreviewActions = useStableCallback((conversation: Conversation) => {
    const target = convFetchKey(conversation);
    return {
      conversation,
      sendBlockedReason,
      quote:
        !qqReadOnly && ordinaryQqConversation(conversation) && !isDatalineUid(target.conv)
          ? (message: Message) => {
              if (
                !conversations.some((item) => item.id === conversation.id) &&
                !hiddenConversationsById.has(conversation.id) &&
                !deletedConversationsById.has(conversation.id)
              )
                setTemporaryConversations((current) => ({
                  ...current,
                  [conversation.id]: { conversation, appearedAt: Date.now() },
                }));
              jumpToConvSeq(
                target.kind,
                target.conv,
                message.msgSeq,
                true,
                undefined,
                message.msgId || message.id,
              );
              setSearchQuote({ scope: messageScope, message });
            }
          : undefined,
      forward: (messages: Message[]) => void openSequentialForward(messages, conversation),
      merge: (messages: Message[]) => handleMergeForward(messages, conversation),
      addMaterial: pinSession.binding
        ? (messages: Message[]) => handleAddToComposition(messages, conversation)
        : undefined,
    };
  });
  const calendarPreviewContext = useMemo<CalendarPreviewContext>(
    () => ({
      user,
      renderers: messageRenderers,
      conversations,
      virtual: virtualRows,
      profileByUid,
      botUids,
      resolveProfiles,
      groupMembers: memberMapForGroup,
      resolveGroupMembers: resolveRecordsMembers,
      actionsFor: calendarPreviewActions,
    }),
    [
      user,
      messageRenderers,
      conversations,
      virtualRows,
      profileByUid,
      botUids,
      resolveProfiles,
      memberMapForGroup,
      resolveRecordsMembers,
      calendarPreviewActions,
    ],
  );
  const canLocateUnreadInView = conversationView === 'regular' || conversationView === 'all';
  const openSettingsPage = useStableCallback(() => {
    useWorkspaceMenu.getState().close();
    if (shell.view === 'settings') return;
    settingsNavigation.navigate(() => {
      if (shell.view === 'messages') flushAllDirtyDrafts();
      setMaintenanceTool(null);
      setSettingsSection(undefined);
      setSettingsSearchTarget(null);
      shell.openPage('settings');
    });
  });
  const jumpToNextUnreadConversation = useStableCallback((openTarget: boolean) =>
    settingsNavigation.navigate(() => {
      if (!openTarget) setSidebarCollapsed(false);
      if (!canLocateUnreadInView) {
        setSidebarCollapsed(false);
        setConversationLocate(null);
        switchConversationView('regular');
        return;
      }
      const target = unreadConversationCycle.next(
        currentViewRows,
        currentViewPreferences,
        unreadMarkers.aggregates,
      );
      if (!target) return;
      setSurfaceNavigation((value) => value + 1);
      setMaintenanceTool(null);
      shell.switchView('messages');
      setArkFeedState(null);
      shell.setQuery('');
      if (openTarget && target.type !== 'merged') {
        setSpecialChat(null);
        setPhoneBackupChat(null);
        setMobileConversationList(false);
        handleSelectConversation(target.id);
      } else {
        setSidebarCollapsed(false);
        if (isMobileShell()) {
          setMobileConversationList(true);
          shell.backConversation();
        }
      }
      setConversationLocate((previous) => ({
        id: target.id,
        revision: Math.max(Date.now(), (previous?.revision ?? 0) + 1),
        align: 'start',
      }));
    }),
  );
  const reselectMessages = useStableCallback(() => jumpToNextUnreadConversation(false));
  const handleGlobalWorkspaceShortcut = useStableCallback((event: KeyboardEvent) => {
    if (useAppLock.getState().locked || hasActiveModal() || topSurface(document)) return;
    const action = matchMainViewShortcut(event);
    if (!action) return;
    if (action === 'open-settings') {
      event.preventDefault();
      openSettingsPage();
      return;
    }
    const workspaceMainPageOpen = Boolean(
      document.querySelector(
        '.weq-workspace-page:not(.weq-workspace-sidecar-page):not([hidden]):not([inert])',
      ),
    );
    const workspaceAnyPageOpen =
      workspaceMainPageOpen ||
      Boolean(document.querySelector('.weq-workspace-page:not([hidden]):not([inert])'));
    if (action === 'toggle-sidebar') {
      if (mobileLayout || fullBleedView || workspaceAnyPageOpen) return;
      if (shell.view !== 'messages' && shell.view !== 'contacts') return;
      event.preventDefault();
      setSidebarCollapsed((collapsed) => !collapsed);
      return;
    }
    if (action === 'next-unread') {
      event.preventDefault();
      jumpToNextUnreadConversation(true);
      return;
    }
    if (action === 'prev-conversation' || action === 'next-conversation') {
      if (
        shell.view !== 'messages' ||
        settingsOpen ||
        workspaceMainPageOpen ||
        maintenanceTool ||
        arkFeedState ||
        phoneBackupChat ||
        specialChat
      )
        return;
      const next = adjacentSelectableConversation(
        currentViewRows,
        currentViewPreferences,
        shell.activeConversationId,
        action === 'prev-conversation' ? -1 : 1,
      );
      if (!next) return;
      event.preventDefault();
      handleSelectConversation(next.id);
      setConversationLocate((previous) => ({
        id: next.id,
        revision: Math.max(Date.now(), (previous?.revision ?? 0) + 1),
      }));
    }
  });
  useEffect(() => {
    window.addEventListener('keydown', handleGlobalWorkspaceShortcut);
    return () => window.removeEventListener('keydown', handleGlobalWorkspaceShortcut);
  }, [handleGlobalWorkspaceShortcut]);
  const replyJump = useStableCallback(jumpToSeq);
  const forwardQzoneShare = useStableCallback(
    async (ark: string, target: MfTarget, binding: QQWriteBinding) => {
      if (
        binding.expectedAccountUin !== useViewState.getState().openedUin ||
        binding.expectedAccountConfigId !== configId
      )
        throw new Error('账号数据源已切换，未转发');
      const conversation = conversations.find((item) => item.id === target.id);
      if (!conversation || conversation.type === 'merged') throw new Error('目标会话已不存在');
      return sendArkCard(conversation, { type: 'ark', arkData: ark }, binding);
    },
  );
  const qzoneShareForward = useMemo(
    () => ({ targets: mergeForwardTargets, send: forwardQzoneShare }),
    [mergeForwardTargets, forwardQzoneShare],
  );
  const returnToRecording = useStableCallback((id: string) => {
    setSpecialChat(null);
    setArkFeedState(null);
    setMaintenanceTool(null);
    setMobileConversationList(false);
    shell.openConversation(id);
  });
  const chatContent = (
    <ReplyJumpContext.Provider value={replyJump}>
      <ForwardKindContext.Provider value={isGroup ? 'group' : 'c2c'}>
        <ConvContext.Provider value={isGroup ? (selectedConversation?.id ?? '') : ''}>
          <ChatShell
            user={user}
            selfProfileGroup={
              messagesTabActive && selectedConversation?.type === 'group'
                ? { code: selectedConversation.id, name: selectedConversation.group.name }
                : undefined
            }
            view={sidebarView}
            query={shell.query}
            contactTab={shell.contactTab}
            activeNotice={shell.contactNotice}
            activeOnlineStatus={shell.contactOnlineStatus}
            sidebarWidth={fullBleedView || sidebarCollapsed ? 0 : shell.sidebarWidth}
            sidebarCollapsed={!fullBleedView && sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((collapsed) => !collapsed)}
            mainOpen={
              (shell.view === 'contacts' || !mobileLayout || !mobileConversationList) &&
              (shell.mainOpen ||
                shell.view === 'mail' ||
                (shell.view === 'messages' && Boolean(arkFeedState)) ||
                (shell.view === 'messages' && Boolean(phoneBackupChat)) ||
                (shell.view === 'messages' && Boolean(specialChat)) ||
                (shell.view === 'agentlab' && Boolean(virtualOpen || cloneSearchTarget)))
            }
            messageBadgeCount={
              timeMachineActive ? 0 : showMessageUnreadBadge ? messageBadgeCount : 0
            }
            contactBadgeCount={
              timeMachineActive
                ? 0
                : unreadMarkers.contactNavigation
                  ? friendNoticeCount + groupNoticeCount
                  : 0
            }
            onMessageBadgeClick={reselectMessages}
            messageBadgeActionLabel={canLocateUnreadInView ? '定位未读会话' : '返回常规视图'}
            mailBadgeCount={timeMachineActive ? 0 : mailBadge.count}
            mailBadgePending={timeMachineActive ? false : mailBadge.pending}
            showTools={false}
            railFooterContent={
              <>
                <TimeMachineTrigger currentView={shell.view} variant="rail" />
                <WorkspaceMenuButton
                  activeView={shell.view}
                  legacyShowHome={displaySettings.data?.home?.showHome}
                />
              </>
            }
            friendNoticeCount={
              timeMachineActive ? 0 : unreadMarkers.requests ? friendNoticeCount : 0
            }
            groupNoticeCount={timeMachineActive ? 0 : unreadMarkers.requests ? groupNoticeCount : 0}
            onViewChange={(view, navigation) =>
              settingsNavigation.navigate(() => {
                if (timeMachineActive) {
                  shell.switchView(view, navigation);
                  return;
                }
                if (view === 'home' && !showHome) {
                  setSidebarCollapsed(false);
                  shell.switchView('messages', navigation);
                  return;
                }
                if (view === 'guild-direct' || view === 'agentlab') {
                  setSidebarCollapsed(false);
                  setMobileConversationList(true);
                  changeConversationView(view === 'guild-direct' ? 'guild' : 'clone');
                  shell.switchView('messages');
                  return;
                }
                setSurfaceNavigation((value) => value + 1);
                if (view === 'messages' || view === 'contacts') setSidebarCollapsed(false);
                // 离开消息页 —— 另一个草稿落库时机。
                if (shell.view === 'messages' && view !== 'messages' && !isTimeMachineReadOnly()) {
                  flushAllDirtyDrafts();
                }
                resetDirectNavigationContext(view);
                shell.switchView(view, navigation);
              })
            }
            showHome={showHome}
            onOpenSettings={openSettingsPage}
            onOpenMainNavSettings={openMainNavSettings}
            onOpenTool={(tool) => {
              if (tool === 'composition') openCompositionPage();
              else if (tool === 'export') openArchiveExportPage({ tab: 'export' });
              else if (tool === 'backfill')
                openArchiveExportPage({
                  tab: 'backfill',
                  roamingDraft: { targets: [], targetMode: 'select' },
                });
              else if (tool === 'analysis') openAnalysisWorkspacePage({ tab: 'create' });
              else useWorkspaceMenu.getState().openMobileTool(tool);
            }}
            onOpenCollection={() =>
              settingsNavigation.navigate(() => shell.switchView('collections', 'open'))
            }
            onOpenWonderfulTools={() => {
              settingsNavigation.navigate(() => {
                if (shell.view === 'messages') flushAllDirtyDrafts();
                setSettingsSection('diagnostics');
                shell.openPage('settings');
              });
            }}
            onOpenAntiRecall={() => {
              settingsNavigation.navigate(() => {
                if (shell.view === 'messages') flushAllDirtyDrafts();
                setSettingsSection('anti-recall');
                setSettingsSearchTarget({
                  section: 'anti-recall',
                  settingId: 'anti-recall',
                  revision: Date.now(),
                });
                shell.openPage('settings');
              });
            }}
            apiPending={aiApiStatus?.pending}
            onOpenApiSettings={() => {
              settingsNavigation.navigate(() => {
                if (shell.view === 'messages') flushAllDirtyDrafts();
                setSettingsSearchTarget(null);
                setSettingsSection('agentlab');
                shell.openPage('settings');
              });
            }}
            onOpenDbRepair={() => openMaintenance('db-repair')}
            onOpenQzoneAlbum={() => setQzoneAlbumOpen(true)}
            onOpenDressUp={() =>
              settingsNavigation.navigate(() => {
                if (shell.view === 'messages') flushAllDirtyDrafts();
                setDressUpTarget(null);
                shell.openPage('dressup');
              })
            }
            onOpenProfile={noopAsync}
            onOpenAbout={noopAsync}
            onOpenInvite={noopAsync}
            onQueryChange={(query) => {
              searchReturn.clear();
              regexSnapshotRef.current = null;
              returnFromSearchTarget.current = false;
              setSearchResourceGroup(null);
              shell.setQuery(query);
            }}
            regexSearch={regexSearch}
            onRegexSearch={(enabled) => {
              searchReturn.clear();
              regexSnapshotRef.current = null;
              setRegexSearch(enabled);
              setSearchResourceGroup(null);
              setSearchDismissed(false);
            }}
            onSearchFocus={() => {
              setSearchFocused(true);
              setSearchDismissed(false);
            }}
            onSearchDismiss={dismissGlobalSearch}
            // 搜索框下方的浮层：范围先于输入显示，结果由关键词控制。
            // 它挂在搜索框上（不是可滚动列表里），所以会话列表怎么滚都看得见。
            searchPanel={
              searchPanelOpen && regexSearch ? (
                <RegexResults
                  pattern={shell.query}
                  binding={pinSession.binding ?? undefined}
                  initialSnapshot={regexSnapshotRef.current}
                  onNavigate={(snapshot) => {
                    regexSnapshotRef.current = snapshot;
                  }}
                  label={(id, kind) => {
                    const row = recentContactsByUid.get(id);
                    if (row) return row.targetRemark || row.targetDisplayName || id;
                    if (kind === 'group') return groupNameByCode.get(id) || id;
                    return id;
                  }}
                  open={(hit) => {
                    setSearchDismissed(true);
                    setSearchFocused(false);
                    jumpToSearchConversation(hit.kind, hit.conv, hit.msgSeq, hit.msgId, true);
                  }}
                />
              ) : searchPanelOpen && !groupResourceSearchPanel ? (
                <SearchResultsPanel
                  key={searchAccountKey}
                  showHome={showHome}
                  navigation={searchReturn}
                  renderers={messageRenderers}
                  user={user}
                  groupMembers={memberMapForGroup}
                  resolveGroupMembers={resolveRecordsMembers}
                  onJumpMessage={({ source, targetUid, msgSeq, msgId }) =>
                    jumpToSearchConversation(
                      source === 'group' ? 'group' : 'c2c',
                      targetUid,
                      msgSeq,
                      msgId,
                    )
                  }
                  renderDetail={(hit, onBack) => {
                    if (!isContentSearchHit(hit)) return null;
                    const target = hit.target;
                    const binding = sharedAccountBinding();
                    if (!binding)
                      return <div className="weq-search-empty">账号已关闭，请重新打开搜索</div>;
                    switch (target.kind) {
                      case 'groupBulletin':
                      case 'groupEssence':
                        return (
                          <SearchGroupContentResult
                            target={{ ...target, ...binding }}
                            onClose={onBack}
                            onJump={(group, seq, msgId) =>
                              jumpToSearchConversation('group', group, seq, msgId, true)
                            }
                          />
                        );
                      case 'flashFile':
                        return (
                          <SearchFlashTransferViewer
                            embedded
                            filesetId={target.filesetId}
                            title="闪传搜索结果"
                            initialTarget={target}
                            onClose={onBack}
                          />
                        );
                      case 'qzonePublicComment':
                        return (
                          <QzonePublicSearchResult
                            selfUin={user.identityValue}
                            target={target}
                            onClose={onBack}
                          />
                        );
                      case 'groupAlbum':
                        return (
                          <GroupAlbumDialog
                            embedded
                            groupCode={target.groupCode}
                            groupName={hit.sourceName}
                            initialAlbumId={target.albumId}
                            onClose={onBack}
                          />
                        );
                      case 'groupFile':
                        return (
                          <GroupFileDialog
                            embedded
                            groupCode={target.groupCode}
                            groupName={hit.sourceName}
                            initialFolderId={target.folderId}
                            initialFileId={target.fileId}
                            onJumpToMessage={(seq, msgId) =>
                              jumpToSearchConversation('group', target.groupCode, seq, msgId)
                            }
                            onClose={onBack}
                          />
                        );
                      default:
                        return null;
                    }
                  }}
                  keyword={searchQuery}
                  numberLookupKeyword={shell.query}
                  onOpenNumberProfile={(profile, anchor) => {
                    if (profile.kind === 'group') {
                      setMemberCard(null);
                      setNumberGroupCard({
                        accountUin: openedUin,
                        conversation: sharedGroupConversation({
                          code: profile.id,
                          name: profile.name || profile.id,
                          avatar: avatarFromGroupCode(profile.id) ?? '',
                        }),
                        anchor,
                      });
                    } else {
                      setNumberGroupCard(null);
                      const rect = anchor.getBoundingClientRect();
                      setMemberCard({
                        member: {
                          id: '',
                          username: profile.id,
                          identityLabel: 'QQ',
                          identityValue: profile.id,
                          displayName: profile.name || profile.id,
                          avatarUrl: avatarFromUin(profile.id),
                        },
                        anchor: { x: rect.right, y: rect.bottom, trigger: anchor },
                        groupContext: null,
                      });
                    }
                  }}
                  quick={globalSearch.quick}
                  quickLoading={globalSearch.quickLoading}
                  slow={globalSearch.slow}
                  slowLoading={globalSearch.slowLoading}
                  quickError={globalSearch.quickError}
                  slowError={globalSearch.slowError}
                  categoryStates={globalSearch.categoryStates}
                  categories={searchCategories}
                  onCategoriesChange={setSearchCategories}
                  sources={searchSources}
                  accountBinding={pinSession.binding ?? undefined}
                  onSourcesChange={setSearchSources}
                  onRetry={globalSearch.retry}
                  onSelect={openSearchHit}
                  history={searchHistory}
                  onSelectHistory={(item) => {
                    if (historyItemFillsQuery(item)) {
                      searchReturn.clear();
                      setSearchDismissed(false);
                      setSearchFocused(true);
                      shell.setQuery(item.kind === 'file' ? item.fileName || item.name : item.name);
                      return;
                    }
                    if (item.kind === 'friend' && item.uid) {
                      setSearchDismissed(true);
                      setSearchFocused(false);
                      jumpToSearchConversation('c2c', item.uid);
                    } else if (
                      (item.kind === 'group' || item.kind === 'groupMember') &&
                      item.groupCode
                    ) {
                      setSearchDismissed(true);
                      setSearchFocused(false);
                      jumpToSearchConversation('group', item.groupCode);
                    }
                  }}
                  appSearchEnabled={appSearchEnabled}
                  aiCreateBlockedReason={aiApiBlockedReason}
                  numberLookupEnabled={numberLookupEnabled}
                  onNumberLookupEnabledChange={setNumberLookupEnabled}
                  onAppSearchEnabledChange={(enabled) => {
                    searchReturn.clear();
                    setAppSearchEnabled(enabled);
                  }}
                  onSelectAppEntry={openAppSearchResult}
                />
              ) : (
                groupResourceSearchPanel
              )
            }
            onOpenNotices={() =>
              settingsNavigation.navigate(() => shell.toggleContactNotice('all'))
            }
            onOpenFriendNotices={() =>
              settingsNavigation.navigate(() => shell.openContactNotice('friend'))
            }
            onOpenGroupNotices={() =>
              settingsNavigation.navigate(() => shell.openContactNotice('group'))
            }
            onOpenOnlineOverview={() =>
              settingsNavigation.navigate(() => shell.toggleContactOnlineStatus())
            }
            onContactTabChange={shell.changeContactTab}
            onRefreshContacts={() => {
              void refreshContacts();
            }}
            refreshingContacts={refreshingContacts}
            onSidebarWidthChange={shell.updateSidebarWidth}
            sidebarContent={(view) =>
              view === 'messages' || view === 'contacts' || !fullBleedView ? (
                <>
                  <ChatSidebarContent
                    active={view === sidebarView}
                    user={user}
                    view={view}
                    contactTab={shell.contactTab}
                    onContactTabChange={shell.changeContactTab}
                    conversations={
                      view === 'contacts'
                        ? contactDirectoryConversations
                        : view === 'messages'
                          ? currentViewRows
                          : conversations
                    }
                    activeConversationId={
                      activeDirectoryConversation?.id ?? shell.activeConversationId
                    }
                    selectedGroupConversationId={shell.selectedGroupConversationId}
                    selectedContactId={shell.selectedContactId}
                    conversationPrefs={currentViewPreferences}
                    drafts={drafts}
                    contacts={buddyContacts}
                    contactsError={buddiesError}
                    contactsUsingFallback={effectiveBuddies.usedOnlineFallback}
                    onRetryContacts={retryBuddies}
                    categoryDefinitions={(categories.data ?? []) as CategoryWire[]}
                    specialContactSections={specialContactSections}
                    historicalContactSections={historicalContactSections}
                    loading={view === 'messages' ? currentViewLoading : sidebarLoading}
                    onLoadMoreConversations={
                      view === sidebarView && currentViewPaged ? loadMoreContacts : undefined
                    }
                    conversationsHasMore={currentViewPaged && contactsHasMore}
                    conversationsLoadingMore={contactsLoadingMore}
                    query={shell.query}
                    onSelectConversation={handleSelectConversation}
                    onSelectContact={selectSidebarContact}
                    onSelectGroup={selectSidebarGroup}
                    activateToolsOnSelect={false}
                  />
                  {view === sidebarView && (
                    <OverlayScrollbar
                      targetSelector={
                        view === 'messages' || view === 'contacts'
                          ? '.app-shell .sidebar-body [data-mobile-sidebar-active="true"] [data-retained-panel]:not([hidden]) :is(.weq-conversation-window, .weq-contact-directory-scroll)'
                          : '.app-shell .sidebar-body [data-mobile-sidebar-active="true"] [data-retained-panel]:not([hidden])'
                      }
                      className="weq-sidebar-scrollbar"
                      refreshKey={`sidebar:${shell.view}:${shell.contactTab}:${shell.query}`}
                    />
                  )}
                </>
              ) : null
            }
            mainContent={
              <WorkspaceContent>
                {timeMachineActive ? (
                  <TimeMachineShell
                    view={shell.view}
                    onNavigateView={(nextView) => shell.switchView(nextView)}
                    user={user}
                    binding={pinSession.binding}
                    hiddenConvs={timeMachineHiddenConvs}
                    deletedConvs={timeMachineDeletedConvs}
                    renderers={messageRenderers}
                    profileByUid={profileByUid}
                    botUids={botUids}
                    groupMembers={memberMapForGroup}
                    contacts={buddyContacts}
                    renderCalendarView={() => (
                      <Suspense fallback={workspaceLoading}>
                        <CalendarWorkspacePage
                          knownTargets={knownCalendarTargets}
                          sourceRevision={`${dbRevisionRef.current}:${calendarDataRevision}:${calendarCloneRevision(directoryPersonas.data ?? [], directoryGroups.data ?? [])}:${calendarAssistantRevision(directoryAssistant.data ?? [])}`}
                          binding={pinSession.binding}
                          preview={calendarPreviewContext}
                          initialMode={calendarPageState.mode}
                          requestRevision={calendarPageState.revision}
                          person={calendarPerson}
                          task={calendarTask}
                          onLocate={(target, anchor, record) => {
                            if (
                              target.kind === 'group' ||
                              target.kind === 'c2c' ||
                              target.kind === 'dataline'
                            ) {
                              useTimeMachineStore.getState().exit({
                                kind: target.kind,
                                conv: target.conv,
                                name: target.name,
                                msgId: record?.msgId ?? anchor.id,
                                msgSeq: record?.msgSeq ?? anchor.seq,
                              });
                              return;
                            }
                            useTimeMachineStore.getState().exit(null);
                            locateCalendarMessage(target, anchor, record);
                          }}
                          onLocateMessage={(target) =>
                            useTimeMachineStore.getState().exit({
                              kind: target.kind,
                              conv: target.conv,
                              msgId: target.msgId,
                              msgSeq: target.msgSeq,
                            })
                          }
                          onOpenGapPreview={handleFeatureOpenGapPreview}
                          onOpenConversation={(target) =>
                            useTimeMachineStore.getState().exit({
                              kind: target.kind,
                              conv: target.conv,
                            })
                          }
                          onEnterTimeMachine={handleEnterTimeMachine}
                          onTaskDismiss={() =>
                            setCalendarPageState((previous) => ({ ...previous, task: null }))
                          }
                          onPersonChange={(person) =>
                            setCalendarPageState((previous) => ({
                              ...previous,
                              mode: person ? 'person' : 'overview',
                              person:
                                person && messageScope
                                  ? { ...person, accountScope: messageScope }
                                  : null,
                            }))
                          }
                        />
                      </Suspense>
                    )}
                  />
                ) : (
                  <>
                    <MailWorkspace
                      key={`mail:${user.identityValue}`}
                      active={shell.view === 'mail'}
                      selfUin={user.identityValue}
                      searchTarget={mailOpenTarget}
                    />
                    {shell.view === 'qzone' ? (
                      <QzoneWorkspace
                        key={user.identityValue}
                        active={shell.view === 'qzone' && !arkFeedState}
                        readEnabled={qzonePageReady}
                        selfUin={user.identityValue}
                        nickname={user.displayName}
                        localProfiles={profileByUid}
                        spaceRequest={scopedQzoneRequest(qzoneSpaceRequest, messageScope)}
                        onSpaceChange={setCurrentQzoneUin}
                      />
                    ) : null}
                    {channelActive || channelVisited ? (
                      <ChannelView
                        key={messageScope}
                        active={channelActive}
                        initialDirectOpen={shell.view === 'guild-direct'}
                        binding={pinSession.binding}
                        nickname={user.displayName}
                        avatarUrl={user.avatarUrl}
                        online={
                          sendAccess.data?.source?.expectedAccountConfigId === configId &&
                          sendAccess.data
                            ? sendAccess.data.accountIsStatic
                              ? 'static'
                              : sendAccess.data.safeMode
                                ? 'safe-mode'
                                : sendAccess.data.qqOnline && sendAccess.data.attachEnabled
                            : sendAccess.isError
                              ? 'error'
                              : undefined
                        }
                        onOpenDirect={() => {
                          setMobileConversationList(true);
                          changeConversationView('guild');
                          shell.switchView('messages');
                        }}
                      />
                    ) : null}
                    {assistantVisited ? (
                      <AssistantConversationPane
                        accountScope={messageScope}
                        apiBlockedReason={aiApiBlockedReason}
                        sessionId={assistantSessionId}
                        deletedSessionIds={deletedAssistantSessions}
                        searchTarget={assistantSearchTarget}
                        active={
                          !settingsOpen &&
                          !dressUpOpen &&
                          shell.view === 'messages' &&
                          specialChat === 'assistant' &&
                          (!mobileLayout || !mobileConversationList)
                        }
                        onBackToDirectory={closeSpecialConversation}
                        onSessionCreated={(id) => {
                          setAssistantSessionId(id);
                          void utils.account.listAssistantSessions.invalidate();
                        }}
                        onNewSession={() => void createAssistantConversation()}
                      />
                    ) : null}
                    {settingsOpen ? (
                      <SettingsDialog
                        key={`settings:${messageScope}`}
                        open
                        embedded
                        navigationGuard={settingsNavigation.guard}
                        onClose={closeSearchedSettings}
                        initialSection={settingsSection}
                        searchTarget={settingsSearchTarget}
                        onOpenMaintenance={openMaintenance}
                        onOpenRecalls={handleOpenRecallsAt}
                        onOpenJoinedProjectGroup={openJoinedProjectGroup}
                        recallDetails={recalls.origin === 'settings' ? recalledView : null}
                        onCloseRecalls={closeSettingsRecalls}
                        isCurrentSource={() => messageScopeRef.current === messageScope}
                      />
                    ) : null}
                    {dressUpOpen ? (
                      <DressUpDialog
                        key={dressUpTarget?.revision}
                        embedded
                        initialKind={dressUpTarget?.kind}
                        initialEmojiPackId={dressUpTarget?.pack?.id}
                        initialEmojiPackName={dressUpTarget?.pack?.name}
                        onOpenConversationSettings={openProfileConversationSettings}
                        onClose={() => {
                          setDressUpTarget(null);
                          backShellPage();
                        }}
                      />
                    ) : null}
                    {settingsOpen ||
                    dressUpOpen ||
                    shell.view === 'qzone' ||
                    shell.view === 'mail' ||
                    channelActive ? null : (
                      <RetainedTabs
                        snapshotKey="main"
                        activeKey={
                          mobileLayout && shell.mobileChatUnderlay ? 'messages' : shell.view
                        }
                        panelRef={mainPanelRef}
                      >
                        <TabActivity
                          active={
                            shell.view === 'contacts' ||
                            !mobileLayout ||
                            fullBleedView ||
                            !mobileConversationList
                          }
                        >
                          {shell.view === 'messages' &&
                          specialChat === 'assistant' ? null : shell.view === 'messages' &&
                            specialChat === 'guild' ? (
                            <GuildDirectDialog
                              open
                              embedded
                              chatOnly
                              selfUser={user}
                              renderers={messageRenderers}
                              searchTarget={guildSearchTarget}
                              onActiveSessionChange={setActiveGuildNodeId}
                              onClose={closeSpecialConversation}
                            />
                          ) : shell.view === 'messages' && phoneBackupChat ? (
                            <PhoneBackupConversationPane
                              key={`${phoneBackupChat.backupId}:${phoneBackupChat.chatUin}`}
                              backupId={phoneBackupChat.backupId}
                              chatUin={phoneBackupChat.chatUin}
                              kind={phoneBackupChat.kind}
                              peerUid={phoneBackupChat.peerUid}
                              peerUin={phoneBackupChat.peerUin}
                              title={phoneBackupChat.title}
                              sourceTag={phoneBackupChat.sourceTag}
                              user={user}
                              onBack={closeSpecialConversation}
                            />
                          ) : shell.view === 'messages' && arkFeedState?.kind === 'aiAssistant' ? (
                            <AiAssistantConversationPane
                              user={user}
                              conversationId={arkFeedState.conversationId}
                              sessionId={arkFeedState.sessionId}
                              onBack={closeSpecialConversation}
                            />
                          ) : shell.view === 'messages' && arkFeedState ? (
                            <OfficialConversationPane
                              user={user}
                              conversationId={arkFeedState.conversationId}
                              anchorId={arkFeedState.anchorId}
                              title={arkFeedState.title}
                              onBack={closeSpecialConversation}
                            />
                          ) : shell.view === 'home' && showHome ? (
                            <ChatHome nickname={user.displayName} avatarUrl={user.avatarUrl} />
                          ) : shell.view === 'agentlab' ? (
                            <Suspense fallback={workspaceLoading}>
                              <AgentLabView
                                apiBlockedReason={aiApiBlockedReason}
                                searchTarget={cloneSearchTarget}
                                openTarget={virtualOpen}
                                embedded
                                onBackToDirectory={closeSpecialConversation}
                              />
                            </Suspense>
                          ) : shell.view === 'collections' ? (
                            <CollectionDialog
                              open
                              embedded
                              searchTarget={collectionSearchTarget}
                              onClose={() => {
                                if (!mobileLayout || !mobileBack()) shell.switchView('messages');
                              }}
                            />
                          ) : !(mobileLayout && shell.mobileChatUnderlay) &&
                            shell.view === 'contacts' &&
                            shell.contactNotice ? (
                            <ContactNoticesPanel
                              open
                              tab={shell.contactNotice}
                              onTabChange={shell.openContactNotice}
                              friendRequests={effectiveContactRequests}
                              groupRequests={groupRequests}
                              friendInbox={friendNoticeInbox}
                              groupInbox={groupNoticeInbox}
                              friendError={
                                buddyRequests.isError
                                  ? buddyRequests.error instanceof Error
                                    ? buddyRequests.error.message
                                    : String(buddyRequests.error ?? '读取好友通知失败')
                                  : undefined
                              }
                              groupError={
                                groupNotifies.isError
                                  ? groupNotifies.error instanceof Error
                                    ? groupNotifies.error.message
                                    : String(groupNotifies.error ?? '读取群通知失败')
                                  : undefined
                              }
                              friendUnreadCount={unreadMarkers.requests ? friendNoticeCount : 0}
                              groupUnreadCount={unreadMarkers.requests ? groupNoticeCount : 0}
                              onViewedGroup={
                                canReportRead && readSequence != null
                                  ? reportViewedGroupNotices
                                  : undefined
                              }
                              onClose={shell.backContactNotice}
                              onOpenProfile={(member, anchor, group) =>
                                setMemberCard({ member, anchor, groupContext: group ?? null })
                              }
                              onOpenGroupProfile={openNoticeGroupProfile}
                            />
                          ) : !(mobileLayout && shell.mobileChatUnderlay) &&
                            shell.view === 'contacts' &&
                            shell.contactOnlineStatus ? (
                            <OnlineStatusOverviewPage
                              onClose={shell.backContactOnlineStatus}
                              showBack={shell.onlineStatusReturnPending}
                              onOpenProfile={(member, anchor) =>
                                setMemberCard({ member, anchor, groupContext: null })
                              }
                            />
                          ) : shell.view === 'export' ? (
                            <Suspense fallback={workspaceLoading}>
                              <ArchiveExportPage
                                accountScope={messageScope}
                                request={archiveExportRequest}
                                onOpenTaskFocus={(taskId) =>
                                  useWorkspaceMenu.getState().focusTask(taskId)
                                }
                                onNavigateFromViewer={() => {
                                  if (shell.view === 'export') shell.switchView('messages');
                                }}
                              />
                            </Suspense>
                          ) : shell.view === 'analysis' ? (
                            <Suspense fallback={workspaceLoading}>
                              <AnalysisWorkspacePage
                                initialSection={analysisPageState.section}
                                onSectionChange={(section) =>
                                  setAnalysisPageState((previous) => ({ ...previous, section }))
                                }
                                initialTab={analysisPageState.tab}
                                onTabChange={(tab) =>
                                  setAnalysisPageState((previous) => ({ ...previous, tab }))
                                }
                                requestRevision={analysisPageState.revision}
                                activeReport={analysisPageState.report}
                                onActiveReportChange={(report) =>
                                  setAnalysisPageState((previous) => ({ ...previous, report }))
                                }
                                returnLabel={analysisPageState.returnLabel}
                                onReturn={
                                  analysisPageState.returnView
                                    ? () => {
                                        const targetView = analysisPageState.returnView!;
                                        setAnalysisPageState((previous) => ({
                                          ...previous,
                                          report: null,
                                          returnView: null,
                                          returnLabel: undefined,
                                        }));
                                        shell.switchView(targetView);
                                      }
                                    : undefined
                                }
                                onOpenGraphMember={handleOpenGraphMember}
                                onLocateMessage={handleFeatureLocateMessage}
                                onOpenGapPreview={handleFeatureOpenGapPreview}
                                onOpenConversation={handleFeatureOpenConversation}
                                onNavigateView={navigateExperienceView}
                              />
                            </Suspense>
                          ) : shell.view === 'calendar' ? (
                            <Suspense fallback={workspaceLoading}>
                              <CalendarWorkspacePage
                                knownTargets={knownCalendarTargets}
                                sourceRevision={`${dbRevisionRef.current}:${calendarDataRevision}:${calendarCloneRevision(directoryPersonas.data ?? [], directoryGroups.data ?? [])}:${calendarAssistantRevision(directoryAssistant.data ?? [])}`}
                                binding={pinSession.binding}
                                preview={calendarPreviewContext}
                                initialMode={calendarPageState.mode}
                                requestRevision={calendarPageState.revision}
                                person={calendarPerson}
                                task={calendarTask}
                                onLocate={locateCalendarMessage}
                                onLocateMessage={handleFeatureLocateMessage}
                                onOpenGapPreview={handleFeatureOpenGapPreview}
                                onOpenConversation={handleFeatureOpenConversation}
                                onEnterTimeMachine={handleEnterTimeMachine}
                                onTaskDismiss={() =>
                                  setCalendarPageState((previous) => ({ ...previous, task: null }))
                                }
                                onPersonChange={(person) =>
                                  setCalendarPageState((previous) => ({
                                    ...previous,
                                    mode: person ? 'person' : 'overview',
                                    person:
                                      person && messageScope
                                        ? { ...person, accountScope: messageScope }
                                        : null,
                                  }))
                                }
                                returnLabel={calendarPageState.returnLabel}
                                onReturn={
                                  calendarPageState.returnView
                                    ? () => {
                                        const targetView = calendarPageState.returnView!;
                                        setCalendarPageState((previous) => ({
                                          ...previous,
                                          returnView: null,
                                          returnLabel: undefined,
                                        }));
                                        shell.switchView(targetView);
                                      }
                                    : undefined
                                }
                              />
                            </Suspense>
                          ) : shell.view === 'composition' ? (
                            compositionWindow.popup && !compositionWindow.popup.closed ? (
                              <PageShell
                                icon={<FEATURE_ICONS.composition size={16} aria-hidden />}
                                title={APP_NAVIGATION.composition.label}
                              >
                                <EmptyState
                                  icon={<FEATURE_ICONS.composition size={28} aria-hidden />}
                                  title="合成聊天记录已在独立窗口打开"
                                  body="你可以继续在独立窗口编辑，或将工作区收回主窗口。"
                                  action={
                                    <div style={{ display: 'flex', gap: 8 }}>
                                      <button
                                        type="button"
                                        className="weq-set-btn weq-set-btn-primary"
                                        onClick={compositionWindow.open}
                                      >
                                        切换到独立窗口
                                      </button>
                                      <button
                                        type="button"
                                        className="weq-set-btn"
                                        onClick={() =>
                                          void requestCloseToolPopup(
                                            compositionWindow.popup,
                                            compositionWindow.close,
                                          )
                                        }
                                      >
                                        收回主窗口
                                      </button>
                                    </div>
                                  }
                                />
                              </PageShell>
                            ) : (
                              <CompositionWorkspace
                                presentation="page"
                                active
                                materialTabRequest={materialTabRequest}
                                onPopOut={IS_ELECTRON ? compositionWindow.open : undefined}
                                self={mergeForwardSelf}
                                targets={mergeForwardTargets}
                                sendAvailable={mergeForwardSendAvailable}
                                arkContext={arkContext}
                                onClose={compositionWindow.close}
                                onForward={forwardMergeDraft}
                                onOpenTarget={openForwardTarget}
                                onSend={async (message, target, signal, binding) => {
                                  await forwardMessage(
                                    message,
                                    target,
                                    signal,
                                    user.identityValue,
                                    binding.expectedAccountConfigId,
                                  );
                                }}
                              />
                            )
                          ) : (
                            <div className="weq-template-main-wrap">
                              <div
                                className="weq-readonly-chat"
                                inert={mobileLayout && shell.mobileChatUnderlay ? true : undefined}
                                aria-hidden={
                                  mobileLayout && shell.mobileChatUnderlay ? true : undefined
                                }
                              >
                                <TabActivity
                                  active={!(mobileLayout && shell.mobileChatUnderlay)}
                                  keepMounted={mobileLayout && shell.mobileChatUnderlay}
                                >
                                  <ChatMainContent
                                    key={messageScope}
                                    draftScope={messageScope || undefined}
                                    onLoadOlder={requestOlderMessages}
                                    onLoadNewer={requestNewerMessages}
                                    hasOlder={hasOlder}
                                    onTimelineElement={captureNotificationTimeline}
                                    user={user}
                                    view={
                                      mobileLayout && shell.mobileChatUnderlay
                                        ? 'messages'
                                        : shell.view
                                    }
                                    contactTab={shell.contactTab}
                                    selectedContact={selectedContactForDetail}
                                    onPreviewContactChat={(contact) =>
                                      void previewPrivateChat(contact, 'contact')
                                    }
                                    contactPreviewContent={
                                      privatePreview?.source === 'contact' && !privatePreview.anchor
                                        ? conversationPreviewContent
                                        : null
                                    }
                                    contactWorkspaceTab={shell.contactWorkspaceTab}
                                    contactWorkspaceRequest={shell.contactWorkspaceRequest}
                                    onContactWorkspaceTabChange={shell.setContactWorkspaceTab}
                                    selectedGroupConversation={selectedGroupConversationForDetail}
                                    groupWorkspaceLocation={groupWorkspaceLocation ?? undefined}
                                    activeConversation={
                                      activeConversation?.type === 'merged'
                                        ? undefined
                                        : activeConversation
                                    }
                                    peerProfiles={profileByUid}
                                    messages={templateMessages}
                                    peerTyping={qqPeerTyping}
                                    messageRenderers={messageRenderers}
                                    loadingMessages={messagesLoading}
                                    locatingMessage={locatingMessage}
                                    loadError={
                                      failedStage === 'entry'
                                        ? loaded.length
                                          ? '部分聊天记录暂时无法加载'
                                          : '这段聊天记录暂时无法加载'
                                        : undefined
                                    }
                                    onRetryMessageLoad={retryEntry}
                                    pagingLoadError={
                                      failedStage === 'entry' ? undefined : failedStage
                                    }
                                    loadingNewer={loadingNewerMessages}
                                    entryCalibrationRevision={entryCalibrationRevision}
                                    initialReadingPosition={initialReadingPosition}
                                    atLatest={anchoredToLatest}
                                    latestMessageSeq={
                                      selectedUid
                                        ? recentContactsByUid.get(selectedUid)?.msgSeq
                                        : undefined
                                    }
                                    onPreviewLatest={(conversation) =>
                                      void previewConversation(conversation, 'latest')
                                    }
                                    onJumpToLatest={async () => {
                                      const selection = selectionRef.current;
                                      const previousWindow = windowRef.current;
                                      const account = user.identityValue;
                                      const scroll = nativeMessageScrollRef.current;
                                      const viewport = scroll && timelineViewport(scroll);
                                      const scrollRevision = viewport?.scrollRevision?.();
                                      if (!selection) return false;
                                      try {
                                        const page = await client.account.listLatest.query({
                                          ...messageBindingRef.current,
                                          readWindow: selection.readWindow,
                                          deferReplyMedia: true,
                                          kind: selection.kind === 'group' ? 'group' : 'c2c',
                                          conv: selection.id,
                                          limit: PAGE_SIZE,
                                        });
                                        if (
                                          selectionRef.current !== selection ||
                                          windowRef.current !== previousWindow ||
                                          viewport?.scrollRevision?.() !== scrollRevision ||
                                          useViewState.getState().openedUin !== account
                                        )
                                          return false;
                                        const rows = page.map(toMessageWire).reverse();
                                        pendingScrollRestoreRef.current = null;
                                        cachedScrollRef.current = null;
                                        windowRef.current = {
                                          minSeq: rows[0]?.msgSeq ?? null,
                                          anchored: true,
                                        };
                                        loadedRef.current = rows;
                                        verifiedWindowRowsRef.current = rows;
                                        loadedRevisionRef.current = conversationWindows.revision;
                                        windowVerifiedAtRef.current = Date.now();
                                        setLoaded(rows);
                                        setAnchoredToLatest(true);
                                        setHasNewer(false);
                                        setHasOlder(page.length >= PAGE_SIZE);
                                        return true;
                                      } catch (error) {
                                        pushToast({
                                          tone: 'error',
                                          message: '无法定位到最新消息',
                                          source:
                                            conversationNotificationSource(selectedConversation),
                                          detail:
                                            error instanceof Error ? error.message : String(error),
                                        });
                                        return false;
                                      }
                                    }}
                                    onJumpToReadingPosition={
                                      readingPrompt.show ? jumpToReadingPosition : undefined
                                    }
                                    onDismissReadingJump={readingPrompt.dismiss}
                                    chatJumpLayout={mergeChatJumpButtons ? 'combined' : 'separate'}
                                    readThroughViewport={readThroughViewport}
                                    confirmedReadSeq={cachedReadPosition?.readSeq ?? undefined}
                                    unreadDividerRange={
                                      entryFirstUnreadSeq && entryLastUnreadSeq
                                        ? {
                                            firstSeq: entryFirstUnreadSeq,
                                            lastSeq: entryLastUnreadSeq,
                                          }
                                        : undefined
                                    }
                                    onReadCurrentConversation={
                                      readThroughViewport && !readViewportActive
                                        ? undefined
                                        : (conv, visibleSeqs, throughSeq) => {
                                            if (
                                              visibleSeqs ||
                                              throughSeq ||
                                              unreadSnapshotPendingRef.current?.convId !== conv.id
                                            )
                                              return markVisibleConversationRead(conv, {
                                                visibleSeqs,
                                                throughSeq,
                                              });
                                            return undefined;
                                          }
                                    }
                                    onSeeReplies={
                                      readViewportActive && (!IS_WEB || firstPageStreamReady)
                                        ? confirmVisibleReplies
                                        : undefined
                                    }
                                    pendingInteractions={
                                      messagesTabActive &&
                                      !settingsOpen &&
                                      !dressUpOpen &&
                                      !interactionViewportLocked &&
                                      (!mobileLayout || !mobileConversationList) &&
                                      selectedConversation &&
                                      selectedConversation.type !== 'merged'
                                        ? interactionBadges.byConversation.get(
                                            `${selectedConversation.type === 'group' ? 'group' : 'c2c'}:${selectedConversation.id}`,
                                          )
                                        : undefined
                                    }
                                    onSeeInteractions={
                                      qqReadOnly ? undefined : interactionBadges.acknowledge
                                    }
                                    conversationPrefs={conversationPrefs}
                                    drafts={drafts}
                                    query={shell.query}
                                    onBackContact={shell.backContact}
                                    onBackGroup={shell.backGroup}
                                    onLoadMoreGroupMembers={requestMoreGroupMembers}
                                    onGroupMemberDemand={onGroupMemberDemand}
                                    groupMembersLoading={selectedGroupMembersLoading}
                                    groupMembersError={selectedGroupMembersError}
                                    mapGroupRosterMember={mapGroupMemberWire}
                                    profileLoading={groupDetail.isLoading}
                                    sendAvailable={sendAvailable}
                                    sendBlockedReason={sendBlockedReason}
                                    onSend={sendComposerMessage}
                                    onSendMeme={sendMeme}
                                    onStartOutgoingMessage={(message) => {
                                      if (
                                        message.conversationId === selectedConversation?.id &&
                                        sendAvailable
                                      )
                                        outgoingQueue.current.start(message.id);
                                    }}
                                    onCancelOutgoingMessage={cancelOutgoing}
                                    onRepeatMessage={repeatMessage}
                                    onResolveMentions={resolveMentions}
                                    onSearchMentionMembers={async (query, conversation) => {
                                      const result = await client.account.searchGroupMembers.query({
                                        groupCode: conversation.id,
                                        keyword: query,
                                        limit: 200,
                                        offset: 0,
                                      });
                                      return result.members.map(mapGroupMemberWire);
                                    }}
                                    onStartCall={startVoiceCall}
                                    onSendArk={sendArkCard}
                                    arkLocation={arkLocation}
                                    arkContacts={arkContacts}
                                    arkContext={arkContext}
                                    onSendElementMode={sendElementMode}
                                    onSendFlash={sendFlashTransfer}
                                    onSendFlashPhoto={sendFlashPhoto}
                                    onSendBubbleVideo={sendBubbleVideo}
                                    onSendRedPacket={sendRedPacket}
                                    onDraftChange={updateDraft}
                                    onSentSpeechDraft={clearSentSpeechDraft}
                                    onDraftClear={(_conversationId) =>
                                      updateDraft(_conversationId, '')
                                    }
                                    onBackConversation={shell.backConversation}
                                    onMessageRecordEdited={
                                      qqReadOnly ? undefined : handleMessageRecordEdited
                                    }
                                    onDeleteMessage={qqReadOnly ? undefined : handleDeleteMessage}
                                    onDismissUnsentMessage={dismissUnsentOutgoing}
                                    onRemoveForwardSupplement={handleRemoveForwardSupplement}
                                    onOpenGroupAlbums={handleOpenGroupAlbums}
                                    onOpenGroupFiles={handleOpenGroupFiles}
                                    onOpenGroupAnnouncements={handleOpenGroupAnnouncements}
                                    groupSidebarFeature={
                                      activeGroupSidebarPopover?.groupCode === selectedUid
                                        ? activeGroupSidebarPopover.kind
                                        : undefined
                                    }
                                    groupTodos={
                                      selectedConversation?.type === 'group' ? (
                                        <GroupTodos
                                          key={`${noticeAccountKey}:${selectedConversation.id}`}
                                          groupId={Number(selectedConversation.group.identityValue)}
                                          groupName={selectedConversation.group.name}
                                          onJumpToMessage={(sequence) =>
                                            jumpToConvSeq(
                                              'group',
                                              selectedConversation.id,
                                              sequence,
                                            )
                                          }
                                          popoverOpen={activeGroupSidebarPopover?.kind === 'todos'}
                                          onPopoverOpenChange={(open, anchor) => {
                                            if (open && anchor)
                                              toggleGroupSidebarPopover(
                                                'todos',
                                                selectedConversation,
                                                anchor,
                                              );
                                            else
                                              setGroupSidebarPopover((current) =>
                                                current?.kind === 'todos' ? null : current,
                                              );
                                          }}
                                          embedded
                                        />
                                      ) : undefined
                                    }
                                    onOpenGroupSign={handleOpenGroupSign}
                                    onOpenGroupEssence={handleOpenGroupEssence}
                                    onOpenGroupLuckyWord={handleOpenGroupLuckyWord}
                                    onOpenFriendLuckyWord={handleOpenFriendLuckyWord}
                                    onOpenOnlineOverview={() =>
                                      settingsNavigation.navigate(() => {
                                        if (shell.view === 'messages') flushAllDirtyDrafts();
                                        shell.openContactOnlineStatus();
                                      })
                                    }
                                    onOpenGroupInfoDetail={handleOpenGroupInfoDetail}
                                    onRenameGroupMember={handleRenameGroupMember}
                                    onChangeGroupMemberTitle={handleChangeGroupMemberTitle}
                                    onKickGroupMember={handleKickGroupMember}
                                    onOpenConversationSettings={handleOpenConversationSettings}
                                    onOpenGroupBug={handleOpenGroupBug}
                                    onOpenGroupEvents={handleOpenGroupEvents}
                                    onOpenGroupLeftMembers={handleOpenGroupLeftMembers}
                                    groupBugOnline={groupBugStatus.data?.online ?? false}
                                    onOpenGroupMember={handleOpenGroupMember}
                                    onAddMessage={handleAddMessage}
                                    onMergeForward={handleMergeForward}
                                    onAddToComposition={handleAddToComposition}
                                    onForwardMessages={(messages) =>
                                      openSequentialForward(
                                        messages,
                                        selectedConversation ?? undefined,
                                      )
                                    }
                                    onViewDeleted={handleViewDeleted}
                                    onViewRecalled={handleViewRecalled}
                                    messageRecords={conversationRecords}
                                    onCloseMessageRecords={closeConversationRecords}
                                    onOpenGapMessages={handleOpenGapMessages}
                                    onLoadSelectionMessages={loadSelectionMessages}
                                    onSearchChatRecords={handleSearchChatRecords}
                                    searchQuote={
                                      searchQuote?.scope === messageScope
                                        ? searchQuote.message
                                        : undefined
                                    }
                                    onSearchQuoteHandled={clearSearchQuote}
                                    onOpenRoamingBackfill={(conversation) => {
                                      const target = conversationRoamingTarget(conversation);
                                      if (target) handleRoamingTargets([target]);
                                    }}
                                    deletedIds={deletedIds}
                                    hiddenDeletedIds={hiddenDeletedIds}
                                    onRestoreMessage={
                                      qqReadOnly
                                        ? undefined
                                        : (msgId) =>
                                            handleRestoreMessage(msgId, selectedConversation)
                                    }
                                    unreadDock={unreadSelectionId === null ? null : unreadDock}
                                    unreadDockEntryPending={
                                      unreadSelectionId !== null && !currentUnreadEntry?.snapshot
                                    }
                                    unreadDockViewportActive={readViewportActive}
                                    onConsumeUnreadDock={onConsumeUnreadDock}
                                    missingJumpSeq={missingJumpSeq}
                                    resolvedGapIds={resolvedGaps}
                                    knownEmptySeqs={knownEmptySeqs}
                                  />
                                </TabActivity>
                              </div>
                              {mobileLayout && shell.mobileChatUnderlay ? (
                                <div className="weq-mobile-chat-subdetail">
                                  {shell.contactNotice ? (
                                    <ContactNoticesPanel
                                      open
                                      tab={shell.contactNotice}
                                      onTabChange={shell.openContactNotice}
                                      friendRequests={effectiveContactRequests}
                                      groupRequests={groupRequests}
                                      friendInbox={friendNoticeInbox}
                                      groupInbox={groupNoticeInbox}
                                      friendError={
                                        buddyRequests.isError
                                          ? buddyRequests.error instanceof Error
                                            ? buddyRequests.error.message
                                            : String(buddyRequests.error ?? '读取好友通知失败')
                                          : undefined
                                      }
                                      groupError={
                                        groupNotifies.isError
                                          ? groupNotifies.error instanceof Error
                                            ? groupNotifies.error.message
                                            : String(groupNotifies.error ?? '读取群通知失败')
                                          : undefined
                                      }
                                      friendUnreadCount={
                                        unreadMarkers.requests ? friendNoticeCount : 0
                                      }
                                      groupUnreadCount={
                                        unreadMarkers.requests ? groupNoticeCount : 0
                                      }
                                      onViewedGroup={
                                        canReportRead && readSequence != null
                                          ? reportViewedGroupNotices
                                          : undefined
                                      }
                                      onClose={shell.backContactNotice}
                                      onOpenProfile={(member, anchor, group) =>
                                        setMemberCard({
                                          member,
                                          anchor,
                                          groupContext: group ?? null,
                                        })
                                      }
                                      onOpenGroupProfile={openNoticeGroupProfile}
                                    />
                                  ) : shell.contactOnlineStatus ? (
                                    <OnlineStatusOverviewPage
                                      onClose={shell.backContactOnlineStatus}
                                      showBack={shell.onlineStatusReturnPending}
                                      onOpenProfile={(member, anchor) =>
                                        setMemberCard({ member, anchor, groupContext: null })
                                      }
                                    />
                                  ) : (
                                    <ChatMainContent
                                      key={`${messageScope}:subdetail`}
                                      draftScope={messageScope || undefined}
                                      user={user}
                                      view="contacts"
                                      contactTab={shell.contactTab}
                                      selectedContact={selectedContactForDetail}
                                      onPreviewContactChat={(contact) =>
                                        void previewPrivateChat(contact, 'contact')
                                      }
                                      contactPreviewContent={
                                        privatePreview?.source === 'contact' &&
                                        !privatePreview.anchor
                                          ? conversationPreviewContent
                                          : null
                                      }
                                      contactWorkspaceTab={shell.contactWorkspaceTab}
                                      contactWorkspaceRequest={shell.contactWorkspaceRequest}
                                      onContactWorkspaceTabChange={shell.setContactWorkspaceTab}
                                      selectedGroupConversation={selectedGroupConversationForDetail}
                                      groupWorkspaceLocation={groupWorkspaceLocation ?? undefined}
                                      messages={[]}
                                      loadingMessages={false}
                                      conversationPrefs={conversationPrefs}
                                      drafts={drafts}
                                      query={shell.query}
                                      onBackContact={shell.backContact}
                                      onBackGroup={shell.backGroup}
                                      onBackConversation={shell.backConversation}
                                      onLoadMoreGroupMembers={requestMoreGroupMembers}
                                      onGroupMemberDemand={onGroupMemberDemand}
                                      groupMembersLoading={selectedGroupMembersLoading}
                                      groupMembersError={selectedGroupMembersError}
                                      mapGroupRosterMember={mapGroupMemberWire}
                                      profileLoading={groupDetail.isLoading}
                                      sendAvailable={false}
                                      onSend={async () => {}}
                                      onDraftChange={() => {}}
                                      onDraftClear={() => {}}
                                    />
                                  )}
                                </div>
                              ) : null}
                            </div>
                          )}
                        </TabActivity>
                      </RetainedTabs>
                    )}
                  </>
                )}
              </WorkspaceContent>
            }
          />

          {maintenanceTool ? (
            <DataMaintenanceDialog
              key={`maintenance:${messageScope}`}
              source={messageScope}
              tool={maintenanceTool}
              account={{
                uin: openedUin ?? '',
                configId,
                name: user.displayName,
                avatarUrl: user.avatarUrl ?? '',
              }}
              onClose={() => {
                setMaintenanceTool(null);
              }}
            />
          ) : null}
          <RailAccountFooter
            currentUin={user.identityValue}
            currentName={user.displayName}
            currentAvatarUrl={user.avatarUrl}
          >
            {(controls) => (
              <WorkspaceTools
                key={messageScope}
                accountScope={messageScope}
                footerControls={controls}
                activeView={shell.view}
                legacyShowHome={displaySettings.data?.home?.showHome}
                onNavigateView={navigateExperienceView}
                onOpenDressUp={() =>
                  settingsNavigation.navigate(() => {
                    if (shell.view === 'messages') flushAllDirtyDrafts();
                    setDressUpTarget(null);
                    shell.openPage('dressup');
                  })
                }
                onOpenCollection={() =>
                  settingsNavigation.navigate(() => shell.switchView('collections', 'open'))
                }
                onOpenSettings={() =>
                  settingsNavigation.navigate(() => {
                    if (shell.view === 'messages') flushAllDirtyDrafts();
                    setMaintenanceTool(null);
                    setSettingsSection(undefined);
                    setSettingsSearchTarget(null);
                    shell.openPage('settings');
                  })
                }
                onOpenMainNavSettings={openMainNavSettings}
                onOpenCalendarTask={openCalendarTask}
                onOpenAnalysisReport={openAnalysisReport}
                onOpenAssistant={(target) => {
                  changeConversationView('assistant');
                  if (target?.sessionId) openAssistantConversation(target.sessionId, target);
                  else if (directoryAssistant.data?.[0])
                    openAssistantConversation(directoryAssistant.data[0].id);
                  else void createAssistantConversation();
                }}
                onOpenClone={(id) => {
                  flushAllDirtyDrafts();
                  setCloneSearchTarget(null);
                  setMobileConversationList(false);
                  setVirtualOpen({ kind: 'persona', id, revision: Date.now() });
                  if (conversationView !== 'clone') changeConversationView('clone');
                  setSpecialChat(null);
                  shell.switchView('agentlab', 'detail');
                }}
                currentConversation={
                  shell.view === 'messages' && !specialChat && !arkFeedState
                    ? activeConversation
                    : null
                }
                conversationMessages={
                  messagesTabActive &&
                  !interactionViewportLocked &&
                  activeConversation?.id === selectedConversation?.id
                    ? templateMessages
                    : undefined
                }
                messageScroll={nativeMessageScrollRef}
                workspace={{
                  view: shell.view,
                  conversation:
                    shell.view === 'messages' && !specialChat && !arkFeedState
                      ? activeConversation
                      : null,
                  specialChat: shell.view === 'messages' ? specialChat : null,
                  assistantSessionId: specialChat === 'assistant' ? assistantSessionId : null,
                  officialFeed: shell.view === 'messages' ? arkFeedState : null,
                  contact: shell.view === 'contacts' ? (shell.selectedContact ?? null) : null,
                  groupConversation:
                    shell.view === 'contacts' ? (shell.selectedGroupConversation ?? null) : null,
                  spaceUin: shell.view === 'qzone' ? currentQzoneUin : null,
                  virtual:
                    shell.view === 'agentlab' && virtualOpen
                      ? {
                          kind: virtualOpen.kind,
                          ownerId: virtualOpen.id,
                          name:
                            virtualRows.find(
                              (row) =>
                                row.kind === virtualOpen.kind && row.ownerId === virtualOpen.id,
                            )?.name ?? '',
                        }
                      : null,
                  guildNodeId:
                    shell.view === 'channel' || specialChat === 'guild' ? activeGuildNodeId : null,
                }}
                analysisRequest={analysisRequest}
                roamingRequest={roamingRequest}
                onOpenExportPage={openArchiveExportPage}
                onOpenComposition={openCompositionPage}
                assistantSearchTarget={assistantSearchTarget}
                searchRequest={toolSearchRequest}
                onOpenAnalysis={(request) =>
                  openAnalysisWorkspacePage({ tab: 'reports', report: request })
                }
              />
            )}
          </RailAccountFooter>
          {groupResourceWindows}
          <QzoneAlbumDialog
            selfUin={user.identityValue}
            open={qzoneAlbumOpen}
            onClose={() => setQzoneAlbumOpen(false)}
            hostUin={user.identityValue}
          />
          {albumDialog ? (
            <GroupAlbumDialog
              key={`${albumDialog.groupCode}:${albumDialog.initialAlbumId ?? ''}:${albumDialog.searchRevision ?? ''}`}
              groupCode={albumDialog.groupCode}
              groupName={groupNameByCode.get(albumDialog.groupCode) || albumDialog.groupName}
              initialAlbumId={albumDialog.initialAlbumId}
              onClose={() => setAlbumDialog(null)}
            />
          ) : null}
          {groupFileDialog ? (
            <GroupFileDialog
              key={`${groupFileDialog.groupCode}:${groupFileDialog.initialFolderId ?? ''}:${groupFileDialog.initialFileId ?? ''}:${groupFileDialog.searchRevision ?? ''}`}
              groupCode={groupFileDialog.groupCode}
              groupName={
                groupNameByCode.get(groupFileDialog.groupCode) || groupFileDialog.groupName
              }
              initialFolderId={groupFileDialog.initialFolderId}
              initialFileId={groupFileDialog.initialFileId}
              onJumpToMessage={(sequence, messageId) =>
                jumpToConvSeq(
                  'group',
                  groupFileDialog.groupCode,
                  sequence,
                  false,
                  undefined,
                  messageId,
                )
              }
              onClose={() => setGroupFileDialog(null)}
            />
          ) : null}
          {groupSignDialog ? (
            <GroupSignDialog
              presentation="popover"
              anchor={groupSignDialog.anchor}
              groupCode={groupSignDialog.groupCode}
              groupName={
                groupNameByCode.get(groupSignDialog.groupCode) || groupSignDialog.groupName
              }
              avatarMenuContext={openChatAvatarMenuFromHost}
              onClose={() => setGroupSidebarPopover(null)}
            />
          ) : null}
          {announcementsDialog ? (
            <GroupAnnouncementsDialog
              presentation="popover"
              anchor={announcementsDialog.anchor}
              groupCode={announcementsDialog.groupCode}
              avatarMenuContext={announcementsInCurrentGroup ? openChatAvatarMenuFromHost : null}
              groupName={
                groupNameByCode.get(announcementsDialog.groupCode) || announcementsDialog.groupName
              }
              initialNoticeId={announcementsDialog.noticeId}
              onLocate={(seq, msgId) =>
                jumpToConvSeq('group', announcementsDialog.groupCode, seq, true, undefined, msgId)
              }
              currentAnnouncement={
                announcementsInCurrentGroup && selectedConversation?.type === 'group'
                  ? selectedConversation.group?.announcement
                  : null
              }
              bulletinsStatus={announcementsInCurrentGroup ? groupBulletinsStatus : undefined}
              bulletins={(announcementsInCurrentGroup ? groupBulletins.data : undefined)?.map(
                (bulletin) => {
                  // publisherUid 可能是 UID（数据库）或 UIN（Web API），尝试两者匹配
                  const publisher = currentGroupMembers.find(
                    (m) =>
                      m.id === bulletin.publisherUid || m.identityValue === bulletin.publisherUid,
                  );
                  return {
                    ...bulletin,
                    publisherName: publisher?.displayName,
                    publisherAvatar: publisher?.avatarUrl ?? undefined,
                  };
                },
              )}
              onClose={() => setGroupSidebarPopover(null)}
            />
          ) : null}
          {convSettings && convSettings.ownerKey === messageScope ? (
            <ConversationSettingsDialog
              key={`${convSettings.ownerKey}:${convSettings.kind}:${convSettings.conv}:${convSettings.initialSection ?? 'qq'}:${convSettings.initialDressSlot ?? ''}`}
              initialSection={convSettings.initialSection}
              initialDressSlot={convSettings.initialDressSlot}
              kind={convSettings.kind}
              conv={convSettings.conv}
              title={
                convSettings.kind === 'group'
                  ? groupNameByCode.get(convSettings.conv) || convSettings.title
                  : convSettings.title
              }
              anchor={convSettings.anchor}
              notificationState={notificationSettingsState}
              members={(convSettings.groupConversation?.members ?? []).map((m) => ({
                uid: m.id,
                displayName: m.displayName,
                aliases: [m.card, m.nick, m.remark],
                avatarUrl: m.avatarUrl ?? null,
                uin: m.uin,
                role: m.role,
              }))}
              onClose={() => setConvSettings(null)}
              onReopen={reopenConversationSettings}
              onOpenGroupEvents={
                convSettings.kind === 'group'
                  ? () => {
                      const groupId = convSettings.conv;
                      const groupName =
                        groupNameByCode.get(convSettings.conv) || convSettings.title;
                      setConvSettings(null);
                      setGroupEventsDialog({ groupId, groupName });
                    }
                  : undefined
              }
            />
          ) : null}
          {remarkTarget && (
            <QQRemarkDialog
              key={`${remarkTarget.kind}:${remarkTarget.conv}`}
              target={remarkTarget}
              onClose={() => setRemarkTarget(null)}
            />
          )}
          {renameCloneTarget ? (
            <RenameCloneDialog
              key={`${renameCloneTarget.kind}:${renameCloneTarget.id}`}
              target={renameCloneTarget}
              onClose={() => setRenameCloneTarget(null)}
            />
          ) : null}
          {groupBugDialog ? (
            <GroupBugDialog
              groupId={groupBugDialog.groupCode}
              groupName={groupNameByCode.get(groupBugDialog.groupCode) || groupBugDialog.groupName}
              onClose={() => setGroupBugDialog(null)}
            />
          ) : null}
          {groupEventsDialog ? (
            <GroupEventsDialog
              key={groupEventsDialog.groupId}
              groupId={groupEventsDialog.groupId}
              groupName={
                groupNameByCode.get(groupEventsDialog.groupId) || groupEventsDialog.groupName
              }
              profiles={profileByUid}
              lookupMembers={groupMemberLookup.load}
              onClose={() => setGroupEventsDialog(null)}
              onLocateSource={(seq, msgId) =>
                jumpToConvSeq('group', groupEventsDialog.groupId, seq, true, undefined, msgId)
              }
            />
          ) : null}
          {groupLeftMembersDialog ? (
            <GroupLeftMembersDialog
              groupCode={groupLeftMembersDialog.groupCode}
              groupName={
                groupNameByCode.get(groupLeftMembersDialog.groupCode) ||
                groupLeftMembersDialog.groupName
              }
              members={groupLeftMemberRows}
              loading={groupLeftMembers.isFetching}
              error={groupLeftMembers.error ? (groupLeftMembers.error.message ?? '查询失败') : null}
              onClose={() => setGroupLeftMembersDialog(null)}
            />
          ) : null}
          {groupTitleDialog ? (
            <GroupMemberTitleDialog
              key={`${groupTitleDialog.groupCode}:${groupTitleDialog.uid}`}
              groupCode={groupTitleDialog.groupCode}
              uid={groupTitleDialog.uid}
              memberName={groupTitleDialog.name}
              onClose={() => setGroupTitleDialog(null)}
            />
          ) : null}
          {groupMemberDialog?.kind === 'rename' ? (
            <GroupMemberRenameDialog
              memberName={groupMemberDialog.name}
              initialCard={groupMemberDialog.initialCard}
              busy={renameGroupMember.isLoading}
              onCancel={() => setGroupMemberDialog(null)}
              onConfirm={submitGroupMemberRename}
            />
          ) : null}
          {groupMemberDialog?.kind === 'kick' ? (
            <GroupMemberKickDialog
              memberName={groupMemberDialog.name}
              busy={kickGroupMember.isLoading}
              onCancel={() => setGroupMemberDialog(null)}
              onConfirm={submitGroupMemberKick}
            />
          ) : null}
          {essenceDialog ? (
            <GroupEssenceDialog
              presentation="popover"
              anchor={essenceDialog.anchor}
              groupCode={essenceDialog.groupCode}
              groupName={groupNameByCode.get(essenceDialog.groupCode) || essenceDialog.groupName}
              initialMsgSeq={essenceDialog.initialMsgSeq}
              essenceMessages={(() => {
                const essence = (
                  selectedUid === essenceDialog.groupCode ? (groupEssence.data ?? []) : []
                ) as GroupEssenceWire[];
                const essenceWeb =
                  selectedUid === essenceDialog.groupCode
                    ? (groupEssencePage.data?.messages ?? [])
                    : [];
                const complete = hasCompleteEssenceSnapshot({
                  success: groupEssencePage.isSuccess,
                  complete: fullEssenceComplete === true,
                  updatedAt: fullEssenceUpdatedAt,
                  localUpdatedAt: Math.max(
                    groupEssence.dataUpdatedAt,
                    groupEssenceSeqs.dataUpdatedAt,
                  ),
                });
                return projectGroupEssence(essence, essenceWeb, complete);
              })()}
              loading={groupEssence.isLoading || groupEssencePage.isLoading}
              onlineError={groupEssencePage.isError}
              onClose={() => setGroupSidebarPopover(null)}
              onJumpToMessage={(seq) => {
                setGroupSidebarPopover(null);
                if (seq == null) {
                  console.warn('[essence-jump] missing msgSeq, cannot jump', seq);
                  return;
                }
                jumpToSeq({ seq });
              }}
            />
          ) : null}
          {mutualMarkDialog && mutualMarkDialog.ownerKey === messageScope ? (
            <MutualMarkDialog
              uin={mutualMarkDialog.uin}
              name={mutualMarkDialog.name}
              initialMarkId={mutualMarkDialog.markId}
              onClose={() => setMutualMarkDialog(null)}
            />
          ) : null}
          {numberGroupCard && numberGroupCard.accountUin === openedUin ? (
            <GroupProfileDialog
              conversation={numberGroupCard.conversation}
              anchor={numberGroupCard.anchor}
              detailsKnown={numberGroupCard.detailsKnown ?? false}
              onClose={() => setNumberGroupCard(null)}
            />
          ) : null}
          {conversationIdentity ? (
            <ConversationIdentityCard
              key={conversationIdentity.conversation.id}
              conversation={conversationIdentity.conversation}
              virtual={virtualRows.find((row) => row.id === conversationIdentity.conversation.id)}
              anchor={conversationIdentity.anchor}
              onClose={() => setConversationIdentity(null)}
            />
          ) : null}
          {memberCard
            ? (() => {
                const memberCardGroupCode =
                  memberCard.groupContext !== undefined
                    ? memberCard.groupContext?.code
                    : (memberCard.groupCode ??
                      (!memberCard.fromSpace &&
                      selectedConversation?.type === 'group' &&
                      !selectedConversation.generated
                        ? selectedConversation.id
                        : undefined));
                const memberCardGroupName =
                  memberCard.groupContext !== undefined
                    ? memberCard.groupContext?.name
                    : (memberCard.groupName ??
                      (!memberCard.fromSpace &&
                      selectedConversation?.type === 'group' &&
                      !selectedConversation.generated
                        ? displayGroupName(selectedConversation.group, selectedConversation.id)
                        : undefined));
                return (
                  <MemberProfileCard
                    key={memberCard.member.id}
                    member={memberCard.member}
                    anchor={memberCard.anchor}
                    groupCode={memberCardGroupCode}
                    groupName={memberCardGroupName}
                    onClose={() => setMemberCard(null)}
                    onAnalyze={(target) => {
                      setMemberCard(null);
                      setAnalysisRequest((previous) => ({
                        target,
                        revision: (previous?.revision ?? 0) + 1,
                      }));
                    }}
                    onOpenChat={() => {
                      void openProfileChat({
                        kind: 'direct',
                        user: memberCard.member,
                        tempSourceGroupCode: memberCardGroupCode,
                        tempSourceGroupName: memberCardGroupName,
                      }).catch(() =>
                        pushToast({
                          tone: 'info',
                          durationKind: 'failure',
                          title: '暂时无法打开私聊，请稍后重试',
                          source: notificationOrigin,
                        }),
                      );
                    }}
                    onPreviewChat={() => void previewPrivateChat(memberCard.member)}
                    previewContent={
                      privatePreview?.source === 'member' ? conversationPreviewContent : null
                    }
                  />
                );
              })()
            : null}
          {addMessageConv ? (
            <AddMessageModal
              conversation={addMessageConv}
              selfUser={user}
              selfUid={selfProfile.data?.uid}
              onClose={() => setAddMessageConv(null)}
              onInserted={() => void refreshWindow()}
            />
          ) : null}
          {mergeForwardDraft ? (
            <MergeForwardDialog
              key={`${mergeForwardDraft.draft.id}:${mergeForwardDraft.draft.version ?? ''}`}
              initialDraft={mergeForwardDraft.draft}
              self={mergeForwardSelf}
              senderMode={mergeForwardDraft.senderMode}
              members={mergeForwardDraft.members}
              arkContext={arkContext}
              targets={mergeForwardTargets}
              binding={pinSession.binding}
              sendAvailable={mergeForwardSendAvailable}
              onClose={() => setMergeForwardDraft(null)}
              onPersist={persistMergeForwardDraft}
              onForward={forwardMergeDraft}
            />
          ) : null}
          {taskFlashShare?.scope === messageScope && !interactionViewportLocked ? (
            <Suspense
              fallback={
                <DeferredSurfaceLoading
                  title={taskFlashShare.name || '闪传文件'}
                  presentation="floating"
                  width={520}
                  onClose={() => setTaskFlashShare(null)}
                />
              }
            >
              <SearchFlashTransferViewer
                key={taskFlashShare.filesetId}
                filesetId={taskFlashShare.filesetId}
                title={taskFlashShare.name}
                onClose={() => setTaskFlashShare(null)}
              />
            </Suspense>
          ) : null}
          {forwardedConversations && !interactionViewportLocked ? (
            <ForwardedConversationsDialog
              targets={forwardedConversations.targets}
              title={forwardedConversations.title}
              onOpenTarget={(target) =>
                openNotificationTarget({ ...forwardedConversations, targets: [target] })
              }
              onClose={() => setForwardedConversations(null)}
            />
          ) : null}
          {compositionWindow.popup ||
          (compositionWindow.fallback && shell.view !== 'composition') ? (
            <CompositionWorkspace
              presentation={compositionWindow.popup ? 'popup' : 'fallback'}
              popup={compositionWindow.popup}
              fallback={compositionWindow.fallback}
              materialTabRequest={materialTabRequest}
              onPopOut={IS_ELECTRON ? compositionWindow.open : undefined}
              self={mergeForwardSelf}
              targets={mergeForwardTargets}
              sendAvailable={mergeForwardSendAvailable}
              arkContext={arkContext}
              onClose={compositionWindow.close}
              onForward={forwardMergeDraft}
              onOpenTarget={openForwardTarget}
              onSend={async (message, target, signal, binding) => {
                await forwardMessage(
                  message,
                  target,
                  signal,
                  user.identityValue,
                  binding.expectedAccountConfigId,
                );
              }}
            />
          ) : null}
          {floatingPreview ? conversationPreviewContent : null}
          {specialPreview && messageBindingRef.current ? (
            <SpecialConversationPreview
              key={specialPreview.id}
              conversation={specialPreview}
              binding={messageBindingRef.current}
              user={user}
              virtual={virtualRows}
              renderers={messageRenderers}
              onClose={() => setSpecialPreview(null)}
              onLocateMessage={(message) => {
                setSpecialPreview(null);
                locateCalendarMessage(calendarTargetForConversation(specialPreview), {
                  id: message.msgId || message.id,
                  seq: String(message.msgSeq ?? ''),
                  time: (Date.parse(message.createdAt) || 0) / 1000,
                });
              }}
            />
          ) : null}
          {unplacedRoaming ? (
            <GapMessagesModal
              conversation={unplacedRoaming.conversation}
              user={user}
              messages={unplacedRoaming.messages.map((row) =>
                messageToTemplate(
                  row,
                  unplacedRoaming.conversation,
                  user,
                  undefined,
                  botUids,
                  undefined,
                  profileByUid,
                ),
              )}
              renderers={messageRenderers}
              loading={false}
              loadingMore={false}
              error={null}
              hasMore={false}
              moreFailed={false}
              totalCount={unplacedRoaming.messages.length}
              notice="这些记录缺少已确认的 NT 会话序号，仅单独展示，未混入主时间线。"
              onLoadMore={noopAsync}
              onClose={() => setUnplacedRoaming(null)}
            />
          ) : null}
          {forwardReview.review ? (
            <MessageBatchActionDialog
              {...forwardReview.review}
              conversation={forwardReviewSource ?? selectedConversation}
              user={user}
              detailsBinding={pinSession.binding}
              renderers={messageRenderers}
              deleted={(message) => deletedIdentities.has(deletionIdentity(message.id))}
              onClose={() => forwardReview.finish(null)}
              onContinue={(messages, includeReplyExcerpt) => {
                forwardReplyExcerpt.current = includeReplyExcerpt;
                forwardReview.finish(messages);
              }}
            />
          ) : null}
          {forwardBatch &&
          forwardBatch.account === user.identityValue &&
          forwardBatch.configId === configId ? (
            <SequentialForwardDialog
              messages={forwardBatch.messages}
              user={user}
              targets={mergeForwardTargets}
              sourceKind={forwardBatch.sourceKind}
              includeExcerpt={forwardBatch.includeReplyExcerpt}
              onSend={(message, target, signal, receipt) =>
                forwardMessage(
                  message,
                  target,
                  signal,
                  forwardBatch.account,
                  forwardBatch.configId,
                  {
                    receipt,
                    includeExcerpt: forwardBatch.includeReplyExcerpt,
                    sourceKind: forwardBatch.sourceKind,
                  },
                )
              }
              onOpenTarget={openForwardTarget}
              onClose={() => setForwardBatch(null)}
            />
          ) : null}
          {cloneCreation?.scope === messageScope ? (
            <CloneCreationDialog
              apiBlockedReason={aiApiBlockedReason}
              request={cloneCreation.request}
              profiles={profileByUid}
              resolveProfiles={resolveProfiles}
              onClose={() =>
                setCloneCreation((current) => (current === cloneCreation ? null : current))
              }
            />
          ) : null}
          {chatRecordsTarget?.scope === messageScope ? (
            <ChatRecordsModal
              key={`${chatRecordsTarget.scope}:${chatRecordsTarget.hit.source}:${chatRecordsTarget.hit.targetUid}`}
              initialHit={chatRecordsTarget.hit}
              initialKeyword=""
              recentRows={chatRecordsTarget.recentRows}
              fixed
              accountBinding={pinSession.binding ?? undefined}
              actions={{
                conversation: chatRecordsTarget.conversation,
                sendBlockedReason,
                quote: chatRecordsTarget.quote
                  ? (message) => {
                      if (selectedConversation?.id === chatRecordsTarget.conversation.id) {
                        chatRecordsTarget.quote?.(message);
                        return;
                      }
                      const { source, targetUid } = chatRecordsTarget.hit;
                      setSearchQuote({ scope: chatRecordsTarget.scope, message });
                      jumpToConvSeq(
                        source === 'group' ? 'group' : 'c2c',
                        targetUid,
                        undefined,
                        false,
                        undefined,
                        undefined,
                        { retainChatRecords: true },
                      );
                    }
                  : undefined,
                forward: (messages) =>
                  void openSequentialForward(messages, chatRecordsTarget.conversation),
                merge: (messages) => handleMergeForward(messages, chatRecordsTarget.conversation),
                addMaterial: pinSession.binding
                  ? (messages) => handleAddToComposition(messages, chatRecordsTarget.conversation)
                  : undefined,
              }}
              suspended={chatRecordsTarget.suspended}
              renderers={messageRenderers}
              user={user}
              groupMembers={memberMapForGroup}
              resolveGroupMembers={resolveRecordsMembers}
              onClose={() => setChatRecordsTarget(null)}
              onSuspend={() =>
                setChatRecordsTarget((previous) =>
                  previous ? { ...previous, suspended: true } : null,
                )
              }
              onJumpMessage={({ source, targetUid, msgSeq, msgId }) =>
                jumpToConvSeq(
                  source === 'group' ? 'group' : 'c2c',
                  targetUid,
                  msgSeq,
                  false,
                  undefined,
                  msgId,
                  { retainChatRecords: true },
                )
              }
            />
          ) : null}
        </ConvContext.Provider>
      </ForwardKindContext.Provider>
    </ReplyJumpContext.Provider>
  );
  const previousDirectoryIds = useRef<string[]>([]);
  const contactDirectoryIds = useMemo(() => {
    const needle = contactDirectoryQuery.trim().toLocaleLowerCase();
    const pinyin = createPinyinMatcher(needle);
    const ids =
      shell.contactTab === 'friends'
        ? [
            ...buddyContacts,
            ...specialContactSections.flatMap((section) => section.items),
            ...historicalContactSections.flatMap((section) => section.items),
          ]
            .filter(
              (contact) =>
                !needle ||
                `${displayUserName(contact)} ${'nick' in contact ? (contact.nick ?? '') : ''} ${contact.identityValue}`
                  .toLocaleLowerCase()
                  .includes(needle) ||
                pinyin?.test(
                  displayUserName(contact),
                  'nick' in contact && typeof contact.nick === 'string' ? contact.nick : undefined,
                ) === true,
            )
            .map((contact) => contact.id)
        : contactDirectoryConversations
            .filter(
              (conversation) =>
                conversation.type === 'group' &&
                (!needle ||
                  `${conversation.group.name} ${conversation.group.remark ?? ''} ${conversation.id}`
                    .toLocaleLowerCase()
                    .includes(needle) ||
                  pinyin?.test(conversation.group.remark, conversation.group.name) === true),
            )
            .map((conversation) => conversation.id);
    const previous = previousDirectoryIds.current;
    return previous.length === ids.length && previous.every((id, index) => id === ids[index])
      ? previous
      : ids;
  }, [
    shell.contactTab,
    buddyContacts,
    specialContactSections,
    historicalContactSections,
    contactDirectoryConversations,
    contactDirectoryQuery,
  ]);
  useLayoutEffect(() => {
    previousDirectoryIds.current = contactDirectoryIds;
  }, [contactDirectoryIds]);
  const [filteredDirectory, setFilteredDirectory] = useState<{
    tab: typeof shell.contactTab;
    ids: string[];
  }>();
  const updateFilteredIds = useCallback(
    (tab: typeof shell.contactTab, ids: string[] | undefined) => {
      setFilteredDirectory((current) => {
        if (!ids) return current?.tab === tab ? undefined : current;
        if (
          current?.tab === tab &&
          current.ids.length === ids.length &&
          current.ids.every((id, index) => id === ids[index])
        )
          return current;
        return { tab, ids };
      });
    },
    [],
  );
  const contactDirectoryValue = useMemo(
    () => ({
      query: contactDirectoryQuery,
      onQuery: setContactDirectoryQuery,
      ids:
        filteredDirectory?.tab === shell.contactTab ? filteredDirectory.ids : contactDirectoryIds,
      onFilteredIds: updateFilteredIds,
    }),
    [
      contactDirectoryQuery,
      contactDirectoryIds,
      shell.contactTab,
      filteredDirectory,
      updateFilteredIds,
    ],
  );
  const profileNavigation = useCallback<
    NonNullable<React.ContextType<typeof ProfileNavigationContext>>
  >((member, anchor, group) => setMemberCard({ member, anchor, groupContext: group ?? null }), []);
  // 消息刷新不重建来源回调，避免重置正在等待读回的提示与计时。
  const notificationContactId = shell.selectedContact?.id;
  const notificationGroupId = shell.selectedGroupConversation?.id;
  const notificationConversationId = selectedConversation?.id;
  const notificationConversationKind = selectedConversation?.type === 'group' ? 'group' : 'c2c';
  const notificationOrigin = useMemo(() => {
    if (memberCard) return restoreNotificationSource(memberCard, setMemberCard);
    if (groupMemberDialog)
      return restoreNotificationSource(groupMemberDialog, setGroupMemberDialog);
    if (groupTitleDialog) return restoreNotificationSource(groupTitleDialog, setGroupTitleDialog);
    if (remarkTarget) return restoreNotificationSource(remarkTarget, setRemarkTarget);
    if (groupFileDialog) return restoreNotificationSource(groupFileDialog, setGroupFileDialog);
    if (albumDialog) return restoreNotificationSource(albumDialog, setAlbumDialog);
    if (groupBugDialog) return restoreNotificationSource(groupBugDialog, setGroupBugDialog);
    if (shell.view === 'contacts' && shell.contactNotice)
      return notificationSource({
        kind: 'contact-notice',
        notice: shell.contactNotice,
      });
    if (shell.view === 'contacts' && notificationContactId)
      return notificationSource({
        kind: 'contact',
        id: notificationContactId,
        tab: shell.contactWorkspaceTab,
      });
    if (shell.view === 'contacts' && notificationGroupId)
      return notificationSource({ kind: 'group', id: notificationGroupId });
    if (shell.view === 'messages' && notificationConversationId)
      return notificationSource({
        kind: 'conversation',
        conversationKind: notificationConversationKind,
        conv: notificationConversationId,
      });
    return notificationSource({ kind: 'app', target: { kind: 'view', view: shell.view } });
  }, [
    messageScope,
    memberCard,
    groupMemberDialog,
    groupTitleDialog,
    remarkTarget,
    groupFileDialog,
    albumDialog,
    groupBugDialog,
    shell.view,
    shell.contactNotice,
    notificationContactId,
    shell.contactWorkspaceTab,
    notificationGroupId,
    notificationConversationId,
    notificationConversationKind,
  ]);
  const navigateProfileChat = useStableCallback((target: ProfileChatTarget) => {
    void openProfileChat(target).catch(() =>
      pushToast({
        tone: 'info',
        durationKind: 'failure',
        title: '暂时无法打开会话，请稍后重试',
        source: notificationOrigin,
      }),
    );
  });
  const pokeProfile = useStableCallback(
    (binding: QQWriteBinding, targetId: string, groupCode?: string, peerId?: string) => {
      if (
        !sendAvailable ||
        useViewState.getState().openedUin !== binding.expectedAccountUin ||
        pinSession.binding?.expectedAccountConfigId !== binding.expectedAccountConfigId
      )
        return;
      setMemberCard((card) =>
        card && (card.member.id === targetId || card.member.identityValue === targetId)
          ? null
          : card,
      );
      const pendingToastId = pushToast({
        key: `poke:${groupCode ?? peerId ?? targetId}`,
        tone: 'info',
        durationKind: 'success',
        title: '正在戳一戳…',
        source: notificationOrigin,
      });
      void client.account.sendPoke
        .mutate(
          groupCode
            ? { ...binding, peerType: 'group', targetId: groupCode, targetUin: targetId }
            : peerId && peerId !== targetId
              ? { ...binding, peerType: 'c2c', targetId: peerId, targetUin: targetId }
              : { ...binding, peerType: 'c2c', targetId },
        )
        .then(() => {
          useToast.getState().update(pendingToastId, {
            tone: 'success',
            title: '已戳一戳',
            ttl: 1800,
          });
        })
        .catch((error: unknown) =>
          useToast.getState().update(pendingToastId, {
            tone: 'error',
            title: '戳一戳失败',
            detail: error instanceof Error ? error.message : String(error),
          }),
        );
    },
  );
  const profileChatShortcut = useStableCallback((target: ProfileShortcutTarget) => {
    let isSelf = false;
    if (target.kind === 'direct') {
      const peer = target.user;
      const self = selfIdentityValues(user);
      isSelf = selfIdentityValues(peer).some((identity) => self.includes(identity));
      const hasUid = /^u_[A-Za-z0-9_-]+$/.test(peer.id);
      const hasQqNumber =
        (peer.identityLabel === 'QQ' || peer.id === user.id) &&
        /^[1-9]\d{4,19}$/.test(peer.identityValue);
      if (peer.clone || (!hasUid && !hasQqNumber)) return;
    } else {
      const { id, group, generated, lastMessage } = target.conversation;
      if (
        generated ||
        !(
          lastMessage ||
          recentContactsData.some((contact) => contact.targetUid === id) ||
          hiddenConversationsById.has(id) ||
          deletedConversationsById.has(id) ||
          groupRelationship(group, relationshipDirectory) === 'member'
        )
      )
        return;
    }
    const openChat = () =>
      settingsNavigation.navigate(() => {
        if (useViewState.getState().openedUin !== openedUin) return;
        if (searchPanelOpen) {
          returnFromSearchTarget.current = true;
          setSearchDismissed(true);
          setSearchFocused(false);
        }
        if (privatePreview) closePrivatePreview();
        closeConversationProfile();
        navigateProfileChat(target);
      });
    const binding = pinSession.binding;
    if (target.kind !== 'direct' || !sendAvailable || !binding) return { openChat };
    const { user: peer, pokeGroupCode, pokePeerId } = target;
    const selfSet = selfIdentityValues(user);
    const selfUin = /^[1-9]\d{4,19}$/.test(user.identityValue) ? user.identityValue : undefined;
    const normalizedPeerId =
      pokePeerId && selfUin && selfSet.includes(pokePeerId) ? selfUin : pokePeerId;
    const validPeerId =
      normalizedPeerId &&
      (/^[1-9]\d{4,19}$/.test(normalizedPeerId) || /^u_[A-Za-z0-9_-]+$/.test(normalizedPeerId))
        ? normalizedPeerId
        : undefined;
    if (isSelf && !pokeGroupCode && !validPeerId) return { openChat };
    const pokeTargetId =
      isSelf && selfUin
        ? selfUin
        : peer.identityLabel === 'QQ' && /^[1-9]\d{4,19}$/.test(peer.identityValue)
          ? peer.identityValue
          : peer.id;
    return {
      openChat,
      poke: () => pokeProfile(binding, pokeTargetId, pokeGroupCode, validPeerId),
    };
  });
  const workspace = notificationContent(
    notificationOrigin,
    <ConversationSettingsNavigationContext.Provider value={openProfileConversationSettings}>
      <CalendarNavigationContext.Provider value={locateCalendarMessage}>
        <PersonCalendarNavigationContext.Provider value={openPersonCalendar}>
          <ContactWorkspaceNavigationContext.Provider
            value={(target) =>
              settingsNavigation.navigate(() => {
                if (settingsOpen) {
                  searchOpenedSettings.current = null;
                }
                if (shell.view === 'messages') flushAllDirtyDrafts();
                setMemberCard(null);
                setPrivatePreview(null);
                if (target.kind === 'person') {
                  const contact = profileContacts.find(
                    (person) =>
                      person.id === target.contact.id ||
                      (person.identityLabel === 'QQ' &&
                        person.identityValue === target.contact.identityValue),
                  );
                  shell.openContactDetails(
                    {
                      ...target.contact,
                      ...contact,
                      profileContext: target.group
                        ? {
                            groupCode: target.group.code,
                            groupName: target.group.name,
                            member: target.contact.profileContext?.member,
                          }
                        : target.contact.profileContext,
                    },
                    target.tab,
                  );
                } else {
                  setGroupWorkspaceLocation({
                    code: target.conversation.id,
                    section: target.section ?? 'profile',
                    albumId: target.albumId,
                    folderId: target.folderId,
                    fileId: target.fileId,
                  });
                  const known = contactDirectoryConversations.find(
                    (conversation) =>
                      conversation.type === 'group' && conversation.id === target.conversation.id,
                  );
                  shell.openGroupDetails(known?.type === 'group' ? known : target.conversation);
                }
              })
            }
          >
            <ProfileNavigationGuardContext.Provider value={settingsNavigation.register}>
              <ProfileNavigationContext.Provider value={profileNavigation}>
                <QzoneNavigationContext.Provider
                  value={(uin, nickname) => {
                    if (!/^[1-9]\d{4,19}$/.test(uin)) return;
                    if (shell.view === 'messages') flushAllDirtyDrafts();
                    setArkFeedState(null);
                    setQzoneSpaceRequest({
                      accountUin: user.identityValue,
                      uin,
                      nickname,
                      revision: crypto.randomUUID(),
                    });
                    shell.switchView('qzone', 'open');
                  }}
                >
                  <QzoneProfileContext.Provider
                    value={(uin, nickname, anchor) => {
                      const contact = buddyContacts.find((person) => person.identityValue === uin);
                      const profile = [...profileByUid.values()].find(
                        (person) => person.uin === uin,
                      );
                      const conversation = [
                        ...conversations,
                        ...hiddenConversationsById.values(),
                        ...deletedConversationsById.values(),
                      ].find(
                        (conv) => conv.type === 'direct' && conv.otherUser.identityValue === uin,
                      );
                      const peer = conversation?.type === 'direct' ? conversation.otherUser : null;
                      setMemberCard({
                        member: contact ??
                          peer ?? {
                            id: profile?.uid || '',
                            identityLabel: 'QQ',
                            identityValue: uin,
                            username: profile?.uid || uin,
                            displayName: profile?.nick || nickname || uin,
                            avatarUrl: senderAvatarSrc(uin) || null,
                          },
                        anchor,
                        fromSpace: true,
                      });
                    }}
                  >
                    <ChatNavigationContext.Provider value={navigateProfileChat}>
                      <QzoneCardNavigationContext.Provider
                        value={(target) => {
                          flushAllDirtyDrafts();
                          setArkFeedState(null);
                          setQzoneSpaceRequest({
                            accountUin: user.identityValue,
                            uin: target.uin,
                            nickname:
                              target.uin === user.identityValue
                                ? user.displayName
                                : buddyContacts.find(
                                    (person) => person.identityValue === target.uin,
                                  )?.displayName,
                            target,
                            revision: crypto.randomUUID(),
                          });
                          shell.switchView('qzone', 'open');
                        }}
                      >
                        <ConversationDirectoryContext.Provider
                          value={useEventContextValue<
                            NonNullable<React.ContextType<typeof ConversationDirectoryContext>>
                          >({
                            real: conversations,
                            profileConversationExists: (person) => {
                              const id = person.uid || person.id;
                              return (
                                conversations.some(
                                  (item) =>
                                    item.id === id ||
                                    (item.type === 'direct' &&
                                      item.otherUser.identityValue === person.identityValue),
                                ) ||
                                hiddenConversationsById.has(id) ||
                                deletedConversationsById.has(id) ||
                                Boolean(temporaryConversations[id])
                              );
                            },
                            guild: guildConversationRows,
                            view: conversationView,
                            views: conversationViews,
                            rows: currentViewRows,
                            interactionBadges: visibleInteractionBadges,
                            typingBadges: inputBadges.conversations,
                            returnToRegular,
                            searchReturnView,
                            captureListPosition: captureConversationListPosition,
                            readListQuery: readConversationListQuery,
                            onViewChange: (view, fromAggregate) =>
                              switchConversationView(view, fromAggregate ? 'open' : 'switch'),
                            onReturnToRegular: () => switchConversationView('regular'),
                            onReturnToSearchView: returnToSearchView,
                            onAssistant: (id) => openAssistantConversation(id),
                            aiCreateBlockedReason: aiApiBlockedReason,
                            onCreateAssistant: () => void createAssistantConversation(),
                            onDelete: deleteAiConversations,
                            deleteBusy: deletingAi,
                            onRetry: () => {
                              for (const query of currentViewQueries) void query.refetch();
                            },
                            onExportBatch: exportConversationRows,
                            preferences: currentViewPreferences,
                            showContactUnreadCount:
                              displaySettings.data?.showContactUnreadCount ??
                              preferenceDefaults.showContactUnreadCount,
                            groupAssistantIds,
                            loadingError: currentViewError,
                            virtual: virtualRows,
                            locate: conversationLocate,
                            onListInteraction: unreadConversationCycle.reset,
                            onAnalyze: handleAnalyzeConversation,
                            onOpenProfile: openConversationProfile,
                            onCloseProfile: closeConversationProfile,
                            onPreview: previewMenuConversation,
                            onMuteGenerated: (conversation, muted) => {
                              if (
                                !conversation.generated ||
                                !messageScope ||
                                currentAccountScope() !== messageScope
                              )
                                return;
                              void patchAccountRecords('notifications', {
                                [generatedMuteKey(conversation.id)]: muted,
                              }).catch((error) => {
                                if (messageScopeRef.current !== messageScope) return;
                                pushToast({
                                  tone: 'error',
                                  title: '免打扰保存失败',
                                  detail: String(error),
                                });
                              });
                            },
                            onPin: (conversation, pinned) => {
                              if (
                                conversationView === 'groupAssistant' &&
                                conversation.type === 'group'
                              ) {
                                const next = { ...groupAssistantPins, [conversation.id]: pinned };
                                try {
                                  saveGroupAssistantPins(user.identityValue, next);
                                  setGroupAssistantPins(next);
                                } catch (error) {
                                  pushToast({
                                    tone: 'error',
                                    title: '群助手置顶保存失败',
                                    source: conversationNotificationSource(conversation),
                                    detail: error instanceof Error ? error.message : String(error),
                                  });
                                }
                              } else
                                updateConversationPreference(conversation.id, 'pinned', pinned);
                            },
                            onEditRemark: (conversation) => {
                              const target = conversationRoamingTarget(conversation);
                              if (target) setRemarkTarget(target);
                            },
                            onRenameGenerated: (conversation) => {
                              const target = conversation.generated;
                              if (!target || target.kind === 'assistant') return;
                              setRenameCloneTarget({
                                kind: target.kind,
                                id: target.ownerId,
                                name: conversationRowName(conversation),
                              });
                            },
                            onAnalyzeMember: (conversation, member) => {
                              setAnalysisRequest((previous) => ({
                                target: {
                                  kind: 'member',
                                  groupCode: conversation.group.id,
                                  memberUid: member.id.startsWith('u_') ? member.id : '',
                                  memberUin: member.identityValue || undefined,
                                },
                                revision: (previous?.revision ?? 0) + 1,
                              }));
                            },
                            onRoaming: handleRoamingTargets,
                            onReadState: qqReadOnly
                              ? undefined
                              : (rows, unread) => void changeConversationReadState(rows, unread),
                            readStateBusy,
                            onVisibleConversations: prefetchVisibleConversations,
                            onPreviewWindow: prefetchPreviews,
                            onConversationIntent: (row) => {
                              if (
                                !row.generated &&
                                (!row.directoryKind || row.directoryKind === 'qq')
                              )
                                prefetchIntent(row);
                            },
                            onCalendar: (query) => openOverviewCalendarPage(query),
                            onVirtual: (item) => {
                              flushAllDirtyDrafts();
                              setMobileConversationList(false);
                              setCloneSearchTarget(null);
                              setVirtualOpen({
                                kind: item.kind,
                                id: item.ownerId,
                                revision: Date.now(),
                              });
                              setSpecialChat(null);
                              setArkFeedState(null);
                              shell.switchView('agentlab', 'detail');
                            },
                            onCreate: handleCreateClone,
                            onCreateGroup: handleCreateCloneGroup,
                            onOpenPhoneBackup: () => usePhoneBackupWindow.getState().open(),
                          })}
                        >
                          <FriendDirectoryControls>
                            <ContactDirectoryContext.Provider value={contactDirectoryValue}>
                              <WorkspacePages
                                suspended={shell.profileReturnPending}
                                navigationKey={`${shell.view}:${shell.activeConversationId ?? ''}:${shell.selectedContactId ?? ''}:${shell.selectedGroupConversationId ?? ''}:${shell.contactNotice ?? ''}:${shell.contactOnlineStatus ? 'online' : ''}:${surfaceNavigation}`}
                                onNavigate={() => {
                                  setConvSettings(null);
                                  setRemarkTarget(null);
                                  setRenameCloneTarget(null);
                                }}
                              >
                                <RendererRecoveryNotice
                                  ready={
                                    Boolean(messageScope) &&
                                    !loadingInitialMessages &&
                                    (!shell.activeConversationId ||
                                      (Boolean(selectedConversation) &&
                                        (loaded.length > 0 || windowVerifiedAtRef.current > 0)))
                                  }
                                />
                                <GroupAlbumCardNavigationProvider binding={pinSession.binding}>
                                  <RelationshipDirectoryContext.Provider
                                    value={relationshipDirectory}
                                  >
                                    <GroupMessagePreviewContext.Provider
                                      value={useEventContextValue<
                                        NonNullable<
                                          React.ContextType<typeof GroupMessagePreviewContext>
                                        >
                                      >({
                                        open: (conversation) =>
                                          void previewConversation(conversation, 'group-profile'),
                                        close: () => {
                                          previewRequest.current++;
                                          setPrivatePreview(null);
                                        },
                                        conversationId:
                                          privatePreview?.source === 'group-profile'
                                            ? privatePreview.conversation.id
                                            : null,
                                        content:
                                          privatePreview?.source === 'group-profile'
                                            ? conversationPreviewContent
                                            : null,
                                      })}
                                    >
                                      <GroupSpeechPreviewContext.Provider
                                        value={useEventContextValue<
                                          NonNullable<
                                            React.ContextType<typeof GroupSpeechPreviewContext>
                                          >
                                        >({
                                          open: (person, source, anchor) => {
                                            const group = person.profileContext;
                                            if (!group) return;
                                            const known = conversations.find(
                                              (item) =>
                                                item.type === 'group' &&
                                                item.id === group.groupCode,
                                            );
                                            const conversation =
                                              known?.type === 'group'
                                                ? known
                                                : sharedGroupConversation({
                                                    code: group.groupCode,
                                                    name: group.groupName || group.groupCode,
                                                    avatar:
                                                      avatarFromGroupCode(group.groupCode) ?? '',
                                                  });
                                            void previewConversation(
                                              {
                                                ...conversation,
                                                members: [
                                                  ...conversation.members.filter(
                                                    (member) => member.id !== person.id,
                                                  ),
                                                  {
                                                    ...person,
                                                    nick: person.nick ?? undefined,
                                                    remark: person.remark ?? undefined,
                                                    role: group.member?.role ?? 'member',
                                                    joinedAt: group.member?.joinedAt ?? '',
                                                    card: group.member?.card,
                                                  },
                                                ],
                                              },
                                              source === 'contact' ? 'contact' : 'speech',
                                              person.uid || person.id,
                                              anchor,
                                              /^[1-9]\d*$/.test(person.uin || '')
                                                ? person.uin
                                                : ['QQ', 'UIN'].includes(person.identityLabel) &&
                                                    /^[1-9]\d*$/.test(person.identityValue || '')
                                                  ? person.identityValue
                                                  : undefined,
                                            );
                                          },
                                          close: (anchor) => {
                                            if (
                                              !anchor ||
                                              anchoredPreviewTrigger.current === anchor
                                            )
                                              closePrivatePreview();
                                          },
                                          anchored: privatePreview?.anchor
                                            ? {
                                                anchor: privatePreview.anchor,
                                                content: conversationPreviewContent,
                                              }
                                            : undefined,
                                        })}
                                      >
                                        <VoiceWorkspace
                                          key={messageScope || user.identityValue}
                                          onReturn={returnToRecording}
                                          obscured={
                                            settingsOpen || Boolean(maintenanceTool) || dressUpOpen
                                          }
                                        >
                                          <MailCardNavigationContext.Provider value={openMailCard}>
                                            <QzoneShareForwardContext.Provider
                                              value={qzoneShareForward}
                                            >
                                              {chatContent}
                                            </QzoneShareForwardContext.Provider>
                                          </MailCardNavigationContext.Provider>
                                        </VoiceWorkspace>
                                      </GroupSpeechPreviewContext.Provider>
                                    </GroupMessagePreviewContext.Provider>
                                  </RelationshipDirectoryContext.Provider>
                                </GroupAlbumCardNavigationProvider>
                              </WorkspacePages>
                            </ContactDirectoryContext.Provider>
                          </FriendDirectoryControls>
                        </ConversationDirectoryContext.Provider>
                      </QzoneCardNavigationContext.Provider>
                      <ForwardWindowHost
                        key={messageScope}
                        viewer={user}
                        actions={{
                          binding: pinSession.binding,
                          sendAvailable,
                          forward: openSequentialForward,
                          merge: handleSnapshotMerge,
                          addMaterial: handleAddToComposition,
                        }}
                      />
                    </ChatNavigationContext.Provider>
                  </QzoneProfileContext.Provider>
                </QzoneNavigationContext.Provider>
                {/* 通话窗口盖在最上层：它是一次性的模态浮层，与主界面的浮层栈无关。 */}
                {groupCallDraft && groupCallDraft.accountUin === openedUin ? (
                  <GroupCallInvite
                    groupId={groupCallDraft.groupId}
                    selfUin={user.identityValue}
                    title={groupCallDraft.media === 'video' ? '发起群视频' : '发起群语音'}
                    submitLabel="呼叫"
                    onClose={() => setGroupCallDraft(null)}
                    onSubmit={async (uids) => {
                      const { accountUin, groupId, groupName, media } = groupCallDraft;
                      const call = await client.groupCall.start.mutate({
                        expectedAccountUin: accountUin,
                        groupId,
                        uids,
                        media,
                      });
                      if (useViewState.getState().openedUin !== accountUin) return;
                      setActiveGroupCall({ ...call, groupId, groupName });
                      setGroupCallDraft(null);
                    }}
                  />
                ) : null}
                {activeGroupCall ? (
                  <GroupCallWindow
                    key={activeGroupCall.id}
                    {...activeGroupCall}
                    onClose={() => setActiveGroupCall(null)}
                  />
                ) : null}
                <HistoryTaskResult key={JSON.stringify([openedUin, configId])} />
                {activeCall ? (
                  <CallWindow initial={activeCall} onClose={() => setActiveCall(null)} />
                ) : null}
              </ProfileNavigationContext.Provider>
            </ProfileNavigationGuardContext.Provider>
          </ContactWorkspaceNavigationContext.Provider>
        </PersonCalendarNavigationContext.Provider>
      </CalendarNavigationContext.Provider>
    </ConversationSettingsNavigationContext.Provider>,
  );
  const fileTransferTipScope = useMemo(
    () =>
      messageScope && selectedUid && openedUin && configId
        ? {
            kind: isGroup ? ('group' as const) : ('c2c' as const),
            conv: selectedUid,
            expectedAccountUin: openedUin,
            expectedAccountConfigId: configId,
          }
        : null,
    [messageScope, selectedUid, openedUin, configId, isGroup],
  );
  return (
    <ChatAvatarMenuHostContext.Provider value={chatAvatarMenuHost}>
      <ProfileChatShortcutContext.Provider value={profileChatShortcut}>
        <GrayTipNamesContext.Provider value={previewDisplayNames}>
          <FileTransferTipScopeContext.Provider value={fileTransferTipScope}>
            <GroupHistoryNavigationContext.Provider value={openGroupHistoryMessage}>
              <GroupFeatureNavigationContext.Provider value={groupFeatureNavigation}>
                <MutualMarkNavigationContext.Provider value={mutualMarkNavigation}>
                  <CalendarPreviewContextProvider.Provider value={calendarPreviewContext}>
                    {workspace}
                    <PhoneBackupWindowHost onOpenRecord={openPhoneBackupRecord} />
                  </CalendarPreviewContextProvider.Provider>
                </MutualMarkNavigationContext.Provider>
              </GroupFeatureNavigationContext.Provider>
            </GroupHistoryNavigationContext.Provider>
          </FileTransferTipScopeContext.Provider>
        </GrayTipNamesContext.Provider>
      </ProfileChatShortcutContext.Provider>
    </ChatAvatarMenuHostContext.Provider>
  );
}
