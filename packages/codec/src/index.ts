// Schema DSL
export * from './core';

// Schema-free decoder (for the Protobuf Lab and reverse-engineering)
export * as raw from './raw';

// Layer 2 — Element abstraction (wire ↔ Element)
export * from './element';

// Layer 3 — Domain Message (SqlRow + Element[] → Message)
export * from './domain';
export {
  POKE_DETAILED_ID,
  POKE_RECALL_EXTRA_BUSI_ID,
  POKE_RECALL_WINDOW_MS,
  POKE_RECALL_COMPAT_TEXT,
  POKE_RECALL_COMPAT_TOOLTIP,
  POKE_RECALL_FALLBACK_TEXT,
  extractRecallablePokeTarget,
  isPokeRecallCompatTip,
  isRecalledPokeTip,
  parsePokeDirection,
  parsePokeParties,
  type PokeParties,
  type PokePartiesInput,
  type PokeRecallInspectInput,
  type RecallablePokeTarget,
} from './domain/msg/poke_event';
export {
  QQ_DYNAMIC_TYPE_LABELS,
  extractQqDynamicContentBlocks,
  isQqDynamicMiniCard,
  parseQqDynamicMiniCard,
  parseQqRichStatusText,
  qqDynamicContentText,
  qqDynamicPlainParts,
  qqDynamicSummaryText,
  qqDynamicTypeLabel,
  resolveQqDynamicSubjects,
  type QqDynamicDescBlock,
  type QqDynamicLikeData,
  type QqDynamicMiniCard,
  type QqDynamicMiniCardBasic,
  type QqDynamicMiniCardQuest,
  type QqDynamicMiniCardQzone,
  type QqDynamicSubject,
  type QqDynamicSubjectInput,
  type QqDynamicTagItem,
} from './domain/msg/qq_dynamic';
export {
  ANTI_RECALL_INTERCEPT_TIP_TEXTS,
  isAntiRecallInterceptTipData,
  isAntiRecallInterceptTipPreview,
  type AntiRecallInterceptTipPayload,
} from './domain/msg/anti_recall_tip';
export {
  FRIEND_ACCEPT_GREETING_TEXT,
  LIVE_CLIENT_CLUSTER_RULES,
  SYSTEM_DEVICE_FROM_APP_IDS,
  isNonClientDeviceFromAppId,
  systemDeviceFromAppIdKind,
  messageBotType,
  type LiveClientClusterRule,
  type MessageBotType,
  type PrivateTextContext,
  type SystemDeviceFromAppIdKind,
  analyzeOfflineClientCluster,
  analyzeOfflineClientClusterFromBlob,
  inferLiveClientClusterFromElems,
  inferOfflineClientCluster,
  inferOfflineClientClusterFromBlob,
  parse40801MergedFields,
  type LiveWireClientClusterHint,
  type Merged40801Fields,
  type OfflineClientClusterAnalysis,
  type OfflineClientClusterDiagnostic,
  type OfflineClientClusterHint,
  type OfflineClientClusterKind,
  type OfflineClientClusterScope,
} from './client_cluster';
export { GROUP_HONOR_NAMES, GROUP_HONOR_ICON_URLS } from './group_honor';
export {
  BOT_MSG_EXT_WIRE_KEY,
  BOT_MSG_EXT_WIRE_KEY_HEX,
  BOT_PROFILE_MARK_WIRE_KEY,
  BOT_PROFILE_MARK_WIRE_KEY_HEX,
  GRAY_TIP_GROUP_SUBTYPE_WIRE_BYTES,
  GROUP_TIP_MEMBER_ADD_WIRE_BYTES,
  containsWireBytes,
  mayContainGroupInvitationGrayTip,
  type GroupInvitationGrayTipPrescanOptions,
} from './wire_prescan';
export {
  BOT_SOURCE_META,
  OFFICIAL_BOT_TITLE_DISPLAY,
  isOfficialBotTitleDisplay,
  createEmptyBotSourceCounts,
  groupBotDecision,
  resolveGroupBotPresentation,
  BOT_UIN_RANGE_RULES,
  BOT_UIN_SQL_RANGES,
  classifyBotAccount,
  classifyBotMessage,
  isKnownBotUin,
  matchBotUinRange,
  parseUinBigInt,
  type BotAccountClassificationInput,
  type BotCrossGroupSummary,
  type BotEvidenceConflict,
  type BotEvidenceConflictKind,
  type BotEvidenceItem,
  type BotEvidenceOriginGroup,
  type BotEvidenceStrength,
  type BotGroupMemberObservation,
  type BotMessageClassificationInput,
  type BotMessageObservation,
  type BotOffline40801Evidence,
  type BotProfileEvidenceInput,
  type BotProvenanceLayer,
  type BotSourceClassification,
  type BotSourceCountMap,
  type BotSourceDisplayMeta,
  type BotSourceKind,
  type ConfirmedBotSourceKind,
  type GroupBotDecision,
  type GroupBotEvidenceKind,
  type GroupBotPresentation,
  type GroupBotPresentationInput,
  type GroupBotSignals,
  type SpecificBotSourceKind,
} from './bot_source';

// Wire schemas are intentionally NOT re-exported wholesale here — import them
// directly from `@weq/codec/proto/<area>/<table>` so the import path stays
// self-documenting about which table is being parsed.
