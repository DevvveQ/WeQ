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
  parsePokeDirection,
  parsePokeParties,
  type PokeParties,
  type PokePartiesInput,
} from './domain/msg/poke_event';
export {
  ANTI_RECALL_INTERCEPT_TIP_TEXTS,
  isAntiRecallInterceptTipData,
  isAntiRecallInterceptTipPreview,
  type AntiRecallInterceptTipPayload,
} from './domain/msg/anti_recall_tip';
export {
  messageBotType,
  type MessageBotType,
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
export {
  BOT_SOURCE_META,
  groupBotDecision,
  describeGroupBotDecision,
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
  type BotSourceDisplayMeta,
  type BotSourceKind,
  type ConfirmedBotSourceKind,
  type SpecificBotSourceKind,
} from './bot_source';

// Wire schemas are intentionally NOT re-exported wholesale here — import them
// directly from `@weq/codec/proto/<area>/<table>` so the import path stays
// self-documenting about which table is being parsed.
