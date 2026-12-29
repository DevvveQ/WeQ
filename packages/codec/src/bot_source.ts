import type { MessageBotType } from './client_cluster';

/**
 * 统一的、可解释的 QQ 机器人来源分类器。
 *
 * 将分散在资料扩展（`profile_info_v6.21000`）、QQ 号段、群成员字段
 * （`group_member3.64022/64027/64020/64035`）、机器人档案（`profile_info_adelie`）
 * 以及实时 / 离线消息证据（`from_appid=3091`、`40801.41502=22 / 52346.29101`）中的线索
 * 统一归并，输出五类清晰结论及完整证据链：
 *
 * - `third-party`：第三方机器人
 * - `xiaoq`：小Q（QQ 官方 AI）
 * - `ai-agent`：AI 智能体（QQ Adelie AI 机器人，29101=2；不含已确认为小Q 的官方号）
 * - `official-other`：其他官方机器人（如 Q群管家 / 小冰）
 * - `unknown-bot`：未知来源机器人（已确认或疑似为机器人，但具体来源未明或存在来源冲突）
 * - `human`：普通用户
 *
 * 设计红线：
 * 1. **禁止默认补值伪造来源**：`21000.22007.29100` 或 `40801.52346` 存在但 `29101` 缺失/为 0 时，
 *    只能确认「是机器人」而归为 `unknown-bot`，绝不私自补成 `1`（第三方机器人）。
 * 2. **禁止弱伴随字段单独定性**：`64027=1`（`mssVipType`）、`64020>=7`、`64035=NULL`、
 *    `64011=5/133`、`64012=3`、企业号（`isEnterprise`）及昵称文本均不能单独作为机器人判据。
 * 3. **识别同源证据，不重复计票**：同一帧消息的 `from_appid=3091` 与 `40801.52346.29101`、
 *    同一群成员行的 `64022=310` 与 `64027=1/64035=NULL`、以及同源于后端 `29101` 的资料与消息标记，
 *    均显式标注同源关系并在独立证据计数中去重。
 * 4. **避免仅凭宽号段误标普通用户**：`3889` / `401` 等候选号段若缺乏任何机器人标记且存在明确的人类
 *    客户端证据，撤回机器人判定并记录冲突。
 */

export type BotSourceKind =
  | 'third-party'
  | 'xiaoq'
  | 'ai-agent'
  | 'official-other'
  | 'unknown-bot'
  | 'human';

export type ConfirmedBotSourceKind = Exclude<BotSourceKind, 'human'>;
export type SpecificBotSourceKind = 'third-party' | 'xiaoq' | 'ai-agent' | 'official-other';
export type BotSourceCountMap = Record<ConfirmedBotSourceKind, number>;

/** `group_member3.64022`（`memberTitleId`）官方机器人固定枚举值。 */
export const OFFICIAL_BOT_TITLE_DISPLAY = 310 as const;

/** 判断 `group_member3.64022` 是否命中官方机器人徽标枚举（310）。 */
export function isOfficialBotTitleDisplay(titleDisplay?: number | null): boolean {
  return titleDisplay === OFFICIAL_BOT_TITLE_DISPLAY;
}

/** 构造全零的 5 键机器人来源计数映射（单源定义，替代各处手写字面量）。 */
export function createEmptyBotSourceCounts(): BotSourceCountMap {
  return {
    'third-party': 0,
    xiaoq: 0,
    'ai-agent': 0,
    'official-other': 0,
    'unknown-bot': 0,
  };
}

export type BotProvenanceLayer = 'profile' | 'uin' | 'group' | 'message-live' | 'message-offline';

export type BotEvidenceOriginGroup =
  | 'qq-bot-type-29101'
  | 'msg-gateway-3091'
  | 'group-title-310'
  | 'uin-pool'
  | 'adelie-profile'
  | 'ai-assistant-session'
  | 'human-client'
  | 'group-human-role'
  | 'enterprise-account';

export type BotEvidenceStrength = 'strong' | 'supporting' | 'weak';

export interface BotEvidenceItem {
  id: string;
  layer: BotProvenanceLayer;
  originGroup: BotEvidenceOriginGroup;
  direction: 'bot' | 'human' | 'neutral';
  impliedSource?: ConfirmedBotSourceKind;
  strength: BotEvidenceStrength;
  label: string;
  detail: string;
  /** 命中容器字段但缺少具体枚举值或显式写 0（默认补值场景）。 */
  defaultFilled?: boolean;
  /** 与本条证据同源的其他证据 ID（避免把同一来源误算作多路独立佐证）。 */
  coSourcedWith?: string[];
  groupCode?: string;
}

export type BotEvidenceConflictKind =
  | 'source-mismatch'
  | 'uin-range-vs-human'
  | 'bot-vs-human-signal'
  | 'cross-group-mismatch'
  | 'default-fill-ambiguous';

export interface BotEvidenceConflict {
  kind: BotEvidenceConflictKind;
  summary: string;
  evidenceIds: string[];
}

export interface BotCrossGroupSummary {
  totalGroups: number;
  officialBotGroups: string[];
  nonBotTitleGroups: string[];
  missingTitleGroups: string[];
  hasDifference: boolean;
  hasConflict: boolean;
}

export interface BotSourceClassification {
  isBot: boolean;
  source: BotSourceKind;
  label: string;
  shortLabel: string;
  confidence: 'high' | 'medium' | 'low' | 'none';
  summary: string;
  evidence: BotEvidenceItem[];
  conflicts: BotEvidenceConflict[];
  /** 去重同源信号后支持「是机器人」的独立证据族数量。 */
  independentSourceCount: number;
  crossGroup?: BotCrossGroupSummary;
}

export interface BotSourceDisplayMeta {
  label: string;
  shortLabel: string;
}

export const BOT_SOURCE_META: Readonly<Record<BotSourceKind, BotSourceDisplayMeta>> = {
  'third-party': { label: '第三方机器人', shortLabel: '第三方机器人' },
  xiaoq: { label: '小Q', shortLabel: '小Q' },
  'ai-agent': { label: 'AI 智能体', shortLabel: 'AI 智能体' },
  'official-other': { label: '其他官方机器人', shortLabel: '官方机器人' },
  'unknown-bot': { label: '未知来源机器人', shortLabel: '未知机器人' },
  human: { label: '普通用户', shortLabel: '普通用户' },
};

export interface BotUinRangeRule {
  id: string;
  min: bigint;
  max: bigint;
  kind: 'exact' | 'range';
  impliedSource: ConfirmedBotSourceKind;
  strength: BotEvidenceStrength;
  label: string;
  detail: string;
}

/**
 * QQ 机器人号段与已知官方固定号（单源定义，供 `ProfileInfoDb` SQL 预筛与分类器共用）。
 *
 * 精确匹配优先于宽区间，避免 `2854196310` 被笼统归成宽号段。
 */
export const BOT_UIN_RANGE_RULES: ReadonlyArray<BotUinRangeRule> = [
  {
    id: 'uin:exact:xiaoq',
    min: 66600000n,
    max: 66600000n,
    kind: 'exact',
    impliedSource: 'xiaoq',
    strength: 'strong',
    label: '小Q 官方固定号',
    detail: 'UIN=66600000（QQ 官方 AI 小Q 固定号）',
  },
  {
    id: 'uin:exact:qqunguanjia',
    min: 2854196310n,
    max: 2854196310n,
    kind: 'exact',
    impliedSource: 'official-other',
    strength: 'strong',
    label: 'Q群管家官方号',
    detail: 'UIN=2854196310（QQ 官方 Q群管家）',
  },
  {
    id: 'uin:range:official',
    min: 2854196301n,
    max: 2854216399n,
    kind: 'range',
    impliedSource: 'official-other',
    strength: 'supporting',
    label: 'QQ 官方机器人号段',
    detail: 'UIN 落在官方机器人号段 2854196301–2854216399',
  },
  {
    id: 'uin:exact:known-unknown',
    min: 3328144510n,
    max: 3328144510n,
    kind: 'range',
    impliedSource: 'unknown-bot',
    strength: 'weak',
    label: '已知机器人候选号',
    detail: 'UIN=3328144510（历史观测机器人号，来源未明）',
  },
  {
    id: 'uin:range:3889',
    min: 3889000000n,
    max: 3889999999n,
    kind: 'range',
    impliedSource: 'unknown-bot',
    strength: 'weak',
    label: 'QQ 机器人候选号段 (3889)',
    detail: 'UIN 落在机器人候选号段 3889000000–3889999999（单凭号段无法区分具体来源）',
  },
  {
    id: 'uin:range:401',
    min: 4010000000n,
    max: 4019999999n,
    kind: 'range',
    impliedSource: 'unknown-bot',
    strength: 'weak',
    label: 'QQ 机器人候选号段 (401)',
    detail: 'UIN 落在机器人候选号段 4010000000–4019999999（单凭号段无法区分具体来源）',
  },
];

/** SQL 层预筛使用的合并区间列表（避免重复扫子区间）。 */
export const BOT_UIN_SQL_RANGES: ReadonlyArray<readonly [bigint, bigint]> = [
  [3328144510n, 3328144510n],
  [2854196301n, 2854216399n],
  [66600000n, 66600000n],
  [3889000000n, 3889999999n],
  [4010000000n, 4019999999n],
];

export function parseUinBigInt(value?: bigint | number | string | null): bigint | null {
  if (typeof value === 'bigint') return value > 0n ? value : null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d{4,15}$/.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

export function matchBotUinRange(value?: bigint | number | string | null): BotUinRangeRule | null {
  const uin = parseUinBigInt(value);
  if (uin === null) return null;
  for (const rule of BOT_UIN_RANGE_RULES) {
    if (uin >= rule.min && uin <= rule.max) return rule;
  }
  return null;
}

export function isKnownBotUin(value?: bigint | number | string | null): boolean {
  return matchBotUinRange(value) !== null;
}

export interface BotProfileEvidenceInput {
  uid?: string;
  uin?: bigint | number | string | null;
  /** `profile_info_v6.21000` 里的 `22007.29100` 子块是否存在。 */
  botMarkPresent?: boolean;
  /** `21000.22007.29100.29101` 原始数值；`undefined` 或 `null` 表示子块内省略该字段。 */
  rawBotType?: number | null;
  /** 企点主号 / 员工标记；明确属于企业人类账号，不按机器人处理。 */
  isEnterprise?: boolean;
  /** `profile_info_adelie` 中是否存在已缓存的机器人资料卡。 */
  hasAdelieProfile?: boolean;
  /** `profile_info_adelie` 是否包含小Q 专属开场白结构。 */
  adelieHasGreeting?: boolean;
  /** 是否来自 AI 助手会话（chatType=45 / 小Q 主入口）。 */
  isAiAssistantSession?: boolean;
}

export interface BotGroupMemberObservation {
  groupCode: string;
  /** `group_member3.64022`（`memberTitleId`；310=官方机器人，300=群主，301=管理员，332-335=校园身份，10315=默认自动）。 */
  titleDisplay?: number | null;
  /** `group_member3.64027`（`mssVipType`；官方机器人样本均=1，但普通会员也可能=1，不可单独判机器人）。 */
  mssVipType?: number | null;
  /** `group_member3.64020`（`globalGroupLevel`；官方机器人样本通常 >=7，但活跃用户同样 >=7）。 */
  globalGroupLevel?: number | null;
  /** `group_member3.64035`（`memberLevel`；官方机器人 310 通常为 NULL）。 */
  memberLevel?: number | null;
  /** 显式标注 SQL `64035 IS NULL`（用于与 `memberLevel=0` 区分）。 */
  memberLevelNull?: boolean;
  /** `group_member3.64017`（1=群主，2=管理员，0=普通成员）。 */
  privilege?: number | null;
}

export interface BotOffline40801Evidence {
  /** 是否存在 `40801.52346` 机器人扩展子块。 */
  present: boolean;
  /** `52346.29101` 原始数值；缺省或 0 视为默认补值，不能强行解释为 1。 */
  rawBotType?: number | null;
  /** 是否同时出现 `41502=22` 机器人扩展分项版本。 */
  hasProtoVersion22?: boolean;
}

export interface BotMessageObservation {
  /** 可选消息唯一键（如 `group:123:456`），用于追踪同帧共现的同源证据。 */
  msgKey?: string;
  scope?: 'c2c' | 'group';
  fromAppId?: number | null;
  fromInstId?: number | string | null;
  /** `fromInstId` 是否已命中构建表中的真实人类客户端（Android/iOS/Windows/macOS/Linux/HarmonyOS/Watch）。 */
  hasVerifiedHumanBuild?: boolean;
  liveCluster?: 'android-main' | 'desktop' | 'ios-ipad' | 'bot' | null;
  offlineBotExt?: BotOffline40801Evidence | null;
  offlineCluster?: 'android-main' | 'desktop' | 'ios-ipad' | 'bot' | null;
  /** 本机 WeQ 发出标记（跳过人类端簇归因，避免混淆）。 */
  sentFromWeq?: boolean;
}

export interface BotAccountClassificationInput {
  profile?: BotProfileEvidenceInput | null;
  groupMembers?: readonly BotGroupMemberObservation[] | null;
  messages?: readonly BotMessageObservation[] | null;
}

export interface BotMessageClassificationInput {
  message: BotMessageObservation;
  senderClassification?: BotSourceClassification | null;
}

const EXPLICIT_HUMAN_TITLE_IDS = new Set([300, 332, 333, 334, 335]);

function isPositiveInt(value?: number | string | null): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0;
  if (typeof value === 'string') return /^[1-9]\d{0,15}$/.test(value.trim());
  return false;
}

function isSpecificBotSource(source?: ConfirmedBotSourceKind): source is SpecificBotSourceKind {
  return (
    source === 'third-party' ||
    source === 'xiaoq' ||
    source === 'ai-agent' ||
    source === 'official-other'
  );
}

function addCoSourceLink(a: BotEvidenceItem, b: BotEvidenceItem): void {
  a.coSourcedWith = a.coSourcedWith ? [...new Set([...a.coSourcedWith, b.id])] : [b.id];
  b.coSourcedWith = b.coSourcedWith ? [...new Set([...b.coSourcedWith, a.id])] : [a.id];
}

function countIndependentBotSources(evidence: readonly BotEvidenceItem[]): number {
  const botItems = evidence.filter((item) => item.direction === 'bot');
  if (botItems.length === 0) return 0;
  const byId = new Map(botItems.map((item) => [item.id, item]));
  const groups = new Set<string>();
  for (const item of botItems) {
    // 若实时 from_appid=3091 与同帧 40801.52346 共现，归入同一次帧观察，不重复计作两路独立来源。
    if (
      item.originGroup === 'msg-gateway-3091' &&
      item.coSourcedWith?.some((id) => byId.get(id)?.originGroup === 'qq-bot-type-29101')
    ) {
      continue;
    }
    groups.add(item.originGroup);
  }
  return groups.size;
}

function reconcileClassification(
  evidence: BotEvidenceItem[],
  crossGroup?: BotCrossGroupSummary,
): BotSourceClassification {
  const conflicts: BotEvidenceConflict[] = [];
  const botEvidence = evidence.filter((item) => item.direction === 'bot');
  const humanEvidence = evidence.filter((item) => item.direction === 'human');

  // 关联资料 21000.29101 与消息 40801.52346.29101：同属 QQ 后端 29101 标识体系。
  const profile29101 = botEvidence.find((item) => item.id === 'profile:21000.29101');
  const msg29101Items = botEvidence.filter(
    (item) => item.layer === 'message-offline' && item.originGroup === 'qq-bot-type-29101',
  );
  if (profile29101 && msg29101Items.length > 0) {
    for (const msgItem of msg29101Items) addCoSourceLink(profile29101, msgItem);
  }

  if (crossGroup?.hasConflict) {
    const ids = evidence.filter((item) => item.layer === 'group').map((item) => item.id);
    conflicts.push({
      kind: 'cross-group-mismatch',
      summary: `跨群成员标记不一致：在 ${crossGroup.officialBotGroups.length} 个群为官方机器人（64022=310），在 ${crossGroup.nonBotTitleGroups.length} 个群表现为普通成员身份或有真实群等级`,
      evidenceIds: ids,
    });
  }

  if (botEvidence.length === 0) {
    return {
      isBot: false,
      source: 'human',
      ...BOT_SOURCE_META.human,
      confidence: 'none',
      summary: evidence.some((item) => item.originGroup === 'enterprise-account')
        ? '企业/企点账号标记命中，非 QQ 机器人'
        : humanEvidence.length > 0
          ? `仅观测到普通用户特征（${humanEvidence[0]!.label}），无机器人依据`
          : '无机器人标记或消息证据，按普通用户处理',
      evidence,
      conflicts,
      independentSourceCount: 0,
      ...(crossGroup ? { crossGroup } : {}),
    };
  }

  const strongBot = botEvidence.filter((item) => item.strength === 'strong');
  const hasNonUinBotEvidence = botEvidence.some((item) => item.layer !== 'uin');
  const strongHuman = humanEvidence.filter((item) => item.strength === 'strong');
  const supportingHuman = humanEvidence.filter((item) => item.strength === 'supporting');
  const distinctHumanGroups = new Set(humanEvidence.map((item) => item.originGroup)).size;

  // 防止仅凭宽号段误标普通用户：没有任何非号段机器人证据且没有精确官方固定号，
  // 同时存在强人类客户端证据（如 from_appid=1001 + 已核验人类构建号）或多路人类辅证时，撤回机器人判定。
  const onlyNonExactUinRange =
    strongBot.length === 0 &&
    !hasNonUinBotEvidence &&
    botEvidence.every((item) => item.layer === 'uin');
  if (
    onlyNonExactUinRange &&
    (strongHuman.length > 0 || (distinctHumanGroups >= 2 && supportingHuman.length >= 2))
  ) {
    conflicts.push({
      kind: 'uin-range-vs-human',
      summary:
        'QQ 号落在机器人候选号段，但缺失资料/群内/消息机器人标记且存在真实人类客户端证据，已按普通用户处理以避免号段误标',
      evidenceIds: [...botEvidence.map((item) => item.id), ...humanEvidence.map((item) => item.id)],
    });
    return {
      isBot: false,
      source: 'human',
      ...BOT_SOURCE_META.human,
      confidence: 'none',
      summary: conflicts[0]!.summary,
      evidence,
      conflicts,
      independentSourceCount: 0,
      ...(crossGroup ? { crossGroup } : {}),
    };
  }

  // 强机器人证据与强人类客户端证据同时存在：维持机器人判定，但显式暴露冲突。
  if (strongBot.length > 0 && strongHuman.length > 0) {
    conflicts.push({
      kind: 'bot-vs-human-signal',
      summary: '同时存在明确机器人标记与人类客户端发送记录，建议结合单条消息来源核对',
      evidenceIds: [...strongBot.map((item) => item.id), ...strongHuman.map((item) => item.id)],
    });
  }

  // ── 来源归并（third-party / xiaoq / ai-agent / official-other / unknown-bot） ──
  const strongSpecific = strongBot.filter((item) => isSpecificBotSource(item.impliedSource));
  const weakOrSupportingSpecific = botEvidence.filter(
    (item) => item.strength !== 'strong' && isSpecificBotSource(item.impliedSource),
  );

  const pickResolvedSource = (
    items: readonly BotEvidenceItem[],
  ): {
    source: ConfirmedBotSourceKind;
    mismatch: boolean;
    mismatchSources: SpecificBotSourceKind[];
  } => {
    const sourceSet = new Set<SpecificBotSourceKind>();
    for (const item of items) {
      if (isSpecificBotSource(item.impliedSource)) sourceSet.add(item.impliedSource);
    }
    if (sourceSet.size === 0) {
      return { source: 'unknown-bot', mismatch: false, mismatchSources: [] };
    }
    if (sourceSet.size === 1) {
      return { source: [...sourceSet][0]!, mismatch: false, mismatchSources: [] };
    }
    // 兼容特例：
    // 1) 小Q 本身属于 AI 智能体（29101=2）也是官方机器人（64022=310），与 ai-agent 或仅来自通用
    //    群官方机器人徽标 `64022=310` 的 official-other 并存时，以更具体的 `xiaoq` 为准，不视为冲突。
    // 2) AI 智能体（29101=2）仅与通用群官方机器人徽标 `64022=310` 并存（无 Q群管家固定号或 2854 号段冲突）
    //    时，以更具体的 `ai-agent` 为准，不视为冲突。
    const hasNonGenericOfficial = items.some(
      (item) => item.impliedSource === 'official-other' && item.originGroup !== 'group-title-310',
    );
    if (
      sourceSet.has('xiaoq') &&
      !sourceSet.has('third-party') &&
      (!sourceSet.has('official-other') || !hasNonGenericOfficial)
    ) {
      return { source: 'xiaoq', mismatch: false, mismatchSources: [] };
    }
    if (
      sourceSet.size === 2 &&
      sourceSet.has('ai-agent') &&
      sourceSet.has('official-other') &&
      !hasNonGenericOfficial
    ) {
      return { source: 'ai-agent', mismatch: false, mismatchSources: [] };
    }
    return {
      source: 'unknown-bot',
      mismatch: true,
      mismatchSources: [...sourceSet],
    };
  };

  let resolvedSource: ConfirmedBotSourceKind = 'unknown-bot';
  let hadStrongSourceConflict = false;

  if (strongSpecific.length > 0) {
    const strongPick = pickResolvedSource(strongSpecific);
    if (strongPick.mismatch) {
      hadStrongSourceConflict = true;
      resolvedSource = 'unknown-bot';
      conflicts.push({
        kind: 'source-mismatch',
        summary: `多条强证据指向不同机器人来源（${strongPick.mismatchSources
          .map((s) => BOT_SOURCE_META[s].label)
          .join(' vs ')}），暂归为未知来源机器人`,
        evidenceIds: strongSpecific.map((item) => item.id),
      });
    } else {
      resolvedSource = strongPick.source;
      const strongOnlyGeneric310 =
        resolvedSource === 'official-other' &&
        strongSpecific.every((item) => item.originGroup === 'group-title-310');
      const hasHardWeakConflict = weakOrSupportingSpecific.some(
        (item) =>
          item.impliedSource === 'third-party' ||
          (item.impliedSource === 'official-other' && item.originGroup !== 'group-title-310'),
      );
      // AI 智能体（29101=2）或通用群官方机器人（仅 64022=310）强证据叠加小Q 专属辅证（如开场白）时，
      // 无其他来源冲突则细化为小Q。
      if (
        (resolvedSource === 'ai-agent' || strongOnlyGeneric310) &&
        weakOrSupportingSpecific.some((item) => item.impliedSource === 'xiaoq') &&
        !hasHardWeakConflict
      ) {
        resolvedSource = 'xiaoq';
      }
      // 强证据内部一致时，仍检查是否与弱/辅助号段冲突（记录冲突但不覆盖强证据，除非属于强强冲突）。
      const disagreeingWeak = weakOrSupportingSpecific.filter((item) => {
        if (!item.impliedSource || item.impliedSource === resolvedSource) return false;
        if (
          resolvedSource === 'xiaoq' &&
          (item.impliedSource === 'ai-agent' || item.originGroup === 'group-title-310')
        )
          return false;
        if (
          resolvedSource === 'ai-agent' &&
          (item.impliedSource === 'xiaoq' || item.originGroup === 'group-title-310')
        )
          return false;
        if (
          strongOnlyGeneric310 &&
          (item.impliedSource === 'xiaoq' || item.impliedSource === 'ai-agent')
        )
          return false;
        return true;
      });
      if (disagreeingWeak.length > 0) {
        conflicts.push({
          kind: 'source-mismatch',
          summary: `强证据指向${BOT_SOURCE_META[resolvedSource].label}，但辅助证据指向${[
            ...new Set(disagreeingWeak.map((item) => BOT_SOURCE_META[item.impliedSource!].label)),
          ].join('、')}`,
          evidenceIds: [
            ...strongSpecific.map((item) => item.id),
            ...disagreeingWeak.map((item) => item.id),
          ],
        });
      }
    }
  } else if (weakOrSupportingSpecific.length > 0) {
    const weakPick = pickResolvedSource(weakOrSupportingSpecific);
    if (weakPick.mismatch) {
      resolvedSource = 'unknown-bot';
      conflicts.push({
        kind: 'source-mismatch',
        summary: `辅助证据指向不同机器人来源（${weakPick.mismatchSources
          .map((s) => BOT_SOURCE_META[s].label)
          .join(' vs ')}），暂归为未知来源机器人`,
        evidenceIds: weakOrSupportingSpecific.map((item) => item.id),
      });
    } else {
      resolvedSource = weakPick.source;
    }
  } else {
    resolvedSource = 'unknown-bot';
  }

  const defaultFilledItems = botEvidence.filter((item) => item.defaultFilled);
  if (resolvedSource === 'unknown-bot' && defaultFilledItems.length > 0) {
    conflicts.push({
      kind: 'default-fill-ambiguous',
      summary:
        '命中机器人标记但 botType 缺失或为默认零值，保留为未知来源机器人（不默认归类为第三方）',
      evidenceIds: defaultFilledItems.map((item) => item.id),
    });
  }

  const independentSourceCount = countIndependentBotSources(evidence);
  let confidence: BotSourceClassification['confidence'];
  if (hadStrongSourceConflict) {
    confidence = 'medium';
  } else if (strongBot.length > 0 && resolvedSource !== 'unknown-bot') {
    confidence = 'high';
  } else if (strongBot.length > 0) {
    confidence = 'medium';
  } else if (botEvidence.some((item) => item.strength === 'supporting')) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  const meta = BOT_SOURCE_META[resolvedSource];
  const primaryReasons = (strongBot.length > 0 ? strongBot : botEvidence)
    .slice(0, 2)
    .map((item) => item.label);
  const conflictNote = conflicts.length > 0 ? `；注意：${conflicts[0]!.summary}` : '';
  const summary = `${meta.label}（依据：${primaryReasons.join('、')}${
    independentSourceCount > 1 ? `，共 ${independentSourceCount} 路独立证据` : ''
  }）${conflictNote}`;

  return {
    isBot: true,
    source: resolvedSource,
    ...meta,
    confidence,
    summary,
    evidence,
    conflicts,
    independentSourceCount,
    ...(crossGroup ? { crossGroup } : {}),
  };
}

function collectMessageEvidence(
  obs: BotMessageObservation,
  index: number,
  target: BotEvidenceItem[],
): void {
  const prefix = obs.msgKey ? `msg:${obs.msgKey}` : `msg:${index}`;
  const live3091 = obs.fromAppId === 3091;
  const offlineExt = obs.offlineBotExt?.present === true;
  let liveItem: BotEvidenceItem | undefined;
  let offlineItem: BotEvidenceItem | undefined;

  if (live3091) {
    liveItem = {
      id: `${prefix}:live-3091`,
      layer: 'message-live',
      originGroup: 'msg-gateway-3091',
      direction: 'bot',
      impliedSource: 'unknown-bot',
      strength: 'strong',
      label: '实时来源 from_appid=3091',
      detail: offlineExt
        ? 'MsgPush RoutingHead.from_appid=3091（与同帧 40801.52346 同源）'
        : 'MsgPush RoutingHead.from_appid=3091（机器人通道，单字段未区分具体来源）',
    };
    target.push(liveItem);
  } else if (obs.fromAppId === 1016) {
    target.push({
      id: `${prefix}:live-1016`,
      layer: 'message-live',
      originGroup: 'enterprise-account',
      direction: 'neutral',
      strength: 'supporting',
      label: '公众号来源 from_appid=1016',
      detail: 'MsgPush RoutingHead.from_appid=1016（公众号/服务号，非机器人）',
    });
  }

  if (offlineExt && obs.offlineBotExt) {
    const raw = obs.offlineBotExt.rawBotType;
    const proto22Note = obs.offlineBotExt.hasProtoVersion22 ? '41502=22, ' : '';
    if (raw === 1) {
      offlineItem = {
        id: `${prefix}:40801-29101`,
        layer: 'message-offline',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'third-party',
        strength: 'strong',
        label: '离线消息 40801 第三方机器人标记',
        detail: `40801(${proto22Note}52346.29101=1)`,
      };
    } else if (raw === 2) {
      offlineItem = {
        id: `${prefix}:40801-29101`,
        layer: 'message-offline',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'ai-agent',
        strength: 'strong',
        label: '离线消息 40801 AI 智能体标记',
        detail: `40801(${proto22Note}52346.29101=2)`,
      };
    } else if (raw === undefined || raw === null || raw === 0) {
      offlineItem = {
        id: `${prefix}:40801-29101`,
        layer: 'message-offline',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'unknown-bot',
        strength: 'strong',
        defaultFilled: true,
        label: '离线消息 40801 机器人扩展（botType 缺省/为 0）',
        detail: `40801(${proto22Note}52346 存在但 29101=${raw ?? '缺失'}，不默认补值为第三方)`,
      };
    } else {
      offlineItem = {
        id: `${prefix}:40801-29101`,
        layer: 'message-offline',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'unknown-bot',
        strength: 'strong',
        label: `离线消息 40801 未识别机器人类型 (${raw})`,
        detail: `40801(${proto22Note}52346.29101=${raw})`,
      };
    }
    target.push(offlineItem);
  } else if (obs.offlineCluster === 'bot') {
    offlineItem = {
      id: `${prefix}:40801-bot-cluster`,
      layer: 'message-offline',
      originGroup: 'qq-bot-type-29101',
      direction: 'bot',
      impliedSource: 'unknown-bot',
      strength: 'strong',
      label: '离线消息 40801 机器人簇',
      detail: '40801 命中机器人端簇（未带具体 botType）',
    };
    target.push(offlineItem);
  }

  if (liveItem && offlineItem) {
    addCoSourceLink(liveItem, offlineItem);
  }

  if (!live3091 && !offlineExt && obs.offlineCluster !== 'bot' && obs.liveCluster !== 'bot') {
    if (obs.fromAppId === 1016 || obs.sentFromWeq) return;
    if (
      (obs.fromAppId === 1001 || obs.fromAppId === 1) &&
      (obs.hasVerifiedHumanBuild || isPositiveInt(obs.fromInstId))
    ) {
      target.push({
        id: `${prefix}:human-live-build`,
        layer: 'message-live',
        originGroup: 'human-client',
        direction: 'human',
        strength: 'strong',
        label: '人类客户端实时构建号',
        detail: `from_appid=${obs.fromAppId}${obs.fromInstId ? `, from_instid=${obs.fromInstId}` : ''}`,
      });
    } else if (
      obs.liveCluster === 'android-main' ||
      obs.liveCluster === 'ios-ipad' ||
      obs.liveCluster === 'desktop'
    ) {
      target.push({
        id: `${prefix}:human-live-cluster`,
        layer: 'message-live',
        originGroup: 'human-client',
        direction: 'human',
        strength: 'supporting',
        label: `实时人类客户端特征 (${obs.liveCluster})`,
        detail: `liveCluster=${obs.liveCluster}`,
      });
    } else if (
      obs.offlineCluster === 'android-main' ||
      obs.offlineCluster === 'ios-ipad' ||
      obs.offlineCluster === 'desktop'
    ) {
      target.push({
        id: `${prefix}:human-offline-cluster`,
        layer: 'message-offline',
        originGroup: 'human-client',
        direction: 'human',
        strength: 'supporting',
        label: `离线人类客户端特征 (${obs.offlineCluster})`,
        detail: `40801 offlineCluster=${obs.offlineCluster}`,
      });
    }
  }
}

/**
 * 账号 / 成员级机器人来源分类：融合资料 `21000`、UIN 号段、跨群 `group_member3` 字段、
 * `profile_info_adelie` 与实时/离线消息证据。
 */
export function classifyBotAccount(input: BotAccountClassificationInput): BotSourceClassification {
  const evidence: BotEvidenceItem[] = [];
  const profile = input.profile;

  // 1) AI 助手会话（chatType=45 / 小Q）
  if (profile?.isAiAssistantSession) {
    evidence.push({
      id: 'profile:ai-assistant-session',
      layer: 'profile',
      originGroup: 'ai-assistant-session',
      direction: 'bot',
      impliedSource: 'xiaoq',
      strength: 'strong',
      label: 'AI 助手会话（小Q）',
      detail: 'chatType=45 AI 助手主会话',
    });
  }

  // 2) 资料 21000.22007.29100 botMark（严格区分显式值与默认补值）
  if (profile?.botMarkPresent) {
    const raw = profile.rawBotType;
    if (raw === 1) {
      evidence.push({
        id: 'profile:21000.29101',
        layer: 'profile',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'third-party',
        strength: 'strong',
        label: '资料 21000 第三方机器人标记',
        detail: 'profile_info_v6.21000.22007.29100.29101=1',
      });
    } else if (raw === 2) {
      evidence.push({
        id: 'profile:21000.29101',
        layer: 'profile',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'ai-agent',
        strength: 'strong',
        label: '资料 21000 AI 智能体标记',
        detail: 'profile_info_v6.21000.22007.29100.29101=2',
      });
    } else if (raw === undefined || raw === null || raw === 0) {
      evidence.push({
        id: 'profile:21000.29101',
        layer: 'profile',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'unknown-bot',
        strength: 'strong',
        defaultFilled: true,
        label: '资料 21000 机器人标记（botType 缺省/为 0）',
        detail: `profile_info_v6.21000.22007.29100 存在但 29101=${raw ?? '缺失'}（不默认补值为 1）`,
      });
    } else {
      evidence.push({
        id: 'profile:21000.29101',
        layer: 'profile',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: 'unknown-bot',
        strength: 'strong',
        label: `资料 21000 未识别机器人类型 (${raw})`,
        detail: `profile_info_v6.21000.22007.29100.29101=${raw}`,
      });
    }
  }

  // 3) 机器人档案表 profile_info_adelie
  if (profile?.hasAdelieProfile) {
    evidence.push({
      id: 'profile:adelie',
      layer: 'profile',
      originGroup: 'adelie-profile',
      direction: 'bot',
      impliedSource: profile.adelieHasGreeting ? 'xiaoq' : 'unknown-bot',
      strength: 'supporting',
      label: profile.adelieHasGreeting
        ? '机器人档案（含小Q 开场白）'
        : '机器人档案（profile_info_adelie）',
      detail: profile.adelieHasGreeting
        ? 'profile_info_adelie 存在且包含 320065 开场白结构'
        : 'profile_info_adelie 存在已缓存机器人资料',
    });
  }

  // 4) 企业 / 企点账号（明确中性，不触发机器人）
  if (profile?.isEnterprise) {
    evidence.push({
      id: 'profile:enterprise',
      layer: 'profile',
      originGroup: 'enterprise-account',
      direction: 'neutral',
      strength: 'supporting',
      label: '企业/企点账号标记',
      detail: '21000.22006 企点标志位非零（企业账号不视为机器人）',
    });
  }

  // 5) UIN 号段与精确官方号
  const uinRule = matchBotUinRange(profile?.uin);
  if (uinRule) {
    evidence.push({
      id: uinRule.id,
      layer: 'uin',
      originGroup: 'uin-pool',
      direction: 'bot',
      impliedSource: uinRule.impliedSource,
      strength: uinRule.strength,
      label: uinRule.label,
      detail: uinRule.detail,
    });
  }

  // 6) 群成员表字段（支持跨群去重、伴随字段同源标注、跨群差异与冲突检测）
  let crossGroup: BotCrossGroupSummary | undefined;
  const rawMembers = input.groupMembers ?? [];
  if (rawMembers.length > 0) {
    const byGroup = new Map<string, BotGroupMemberObservation>();
    for (const row of rawMembers) {
      const code = String(row.groupCode ?? '').trim();
      if (!code) continue;
      const existing = byGroup.get(code);
      // 同一群重复行时保留带明确 64022 的行
      if (!existing || (existing.titleDisplay == null && row.titleDisplay != null)) {
        byGroup.set(code, row);
      }
    }

    const officialBotGroups: string[] = [];
    const nonBotTitleGroups: string[] = [];
    const missingTitleGroups: string[] = [];

    for (const [groupCode, row] of byGroup) {
      const title = row.titleDisplay;
      if (isOfficialBotTitleDisplay(title)) {
        officialBotGroups.push(groupCode);
        const titleId = `group:${groupCode}:64022=310`;
        const titleItem: BotEvidenceItem = {
          id: titleId,
          layer: 'group',
          originGroup: 'group-title-310',
          direction: 'bot',
          impliedSource: 'official-other',
          strength: 'strong',
          groupCode,
          label: '群内官方机器人身份 (64022=310)',
          detail: `群 ${groupCode} group_member3.64022=310`,
        };
        evidence.push(titleItem);

        // 伴随特征（64027=1 / 64020>=7 / 64035=NULL）与 64022=310 来自同一条 0xFE7_3 成员行：
        // 仅记录为同源辅证，绝不单列为独立证据。
        const companions: string[] = [];
        if (row.mssVipType === 1) companions.push('64027=1');
        if (typeof row.globalGroupLevel === 'number' && row.globalGroupLevel >= 7) {
          companions.push(`64020=${row.globalGroupLevel}`);
        }
        if (row.memberLevelNull === true || row.memberLevel === null) {
          companions.push('64035=NULL');
        }
        if (companions.length > 0) {
          const companionItem: BotEvidenceItem = {
            id: `group:${groupCode}:companions`,
            layer: 'group',
            originGroup: 'group-title-310',
            direction: 'neutral',
            strength: 'supporting',
            groupCode,
            label: `同群伴随特征 (${companions.join(', ')})`,
            detail: `群 ${groupCode} 同行伴随字段（与 64022=310 同源于 0xFE7_3，不单独作为机器人判据）`,
          };
          addCoSourceLink(titleItem, companionItem);
          evidence.push(companionItem);
        }
      } else {
        const hasExplicitHumanRole = title != null && EXPLICIT_HUMAN_TITLE_IDS.has(title);
        const hasPositiveMemberLevel =
          typeof row.memberLevel === 'number' &&
          Number.isFinite(row.memberLevel) &&
          row.memberLevel > 0 &&
          row.memberLevelNull !== true;
        if (hasExplicitHumanRole || hasPositiveMemberLevel) {
          nonBotTitleGroups.push(groupCode);
          const parts: string[] = [];
          if (hasExplicitHumanRole) parts.push(`64022=${title}`);
          if (hasPositiveMemberLevel) parts.push(`64035=${row.memberLevel}`);
          evidence.push({
            id: `group:${groupCode}:human-role`,
            layer: 'group',
            originGroup: 'group-human-role',
            direction: 'human',
            strength: 'supporting',
            groupCode,
            label: `群内普通成员特征 (${parts.join(', ')})`,
            detail: `群 ${groupCode} 成员字段 ${parts.join(', ')}`,
          });
        } else {
          missingTitleGroups.push(groupCode);
        }
      }
    }

    if (byGroup.size > 0) {
      const hasConflict = officialBotGroups.length > 0 && nonBotTitleGroups.length > 0;
      const hasDifference =
        officialBotGroups.length > 0 &&
        (nonBotTitleGroups.length > 0 || missingTitleGroups.length > 0);
      crossGroup = {
        totalGroups: byGroup.size,
        officialBotGroups,
        nonBotTitleGroups,
        missingTitleGroups,
        hasDifference,
        hasConflict,
      };
    }
  }

  // 7) 实时与离线消息证据
  const messages = input.messages ?? [];
  for (let i = 0; i < messages.length; i++) {
    collectMessageEvidence(messages[i]!, i, evidence);
  }

  return reconcileClassification(evidence, crossGroup);
}

/**
 * 单条消息级机器人来源分类：结合本条消息的实时/离线证据与可选的发送者账号分类。
 *
 * - 若消息本身带有 `from_appid=3091` 或 `40801.52346.29101`，直接产出消息级证据并核对同源性；
 * - 若消息自带来源与发送者账号来源不一致（例如发送者为官方机器人但消息带第三方标记，
 *   或发送者为强机器人但单条消息为人类客户端发出），显式保留冲突记录。
 */
export function classifyBotMessage(input: BotMessageClassificationInput): BotSourceClassification {
  const evidence: BotEvidenceItem[] = [];
  collectMessageEvidence(input.message, 0, evidence);

  const sender = input.senderClassification;
  if (sender?.isBot) {
    // 把发送者的代表性非消息证据并入本条消息归因（保留原始 originGroup 以正确去重 29101 同源）。
    const nonMsgBotEvidence = sender.evidence.filter(
      (item) =>
        item.direction === 'bot' &&
        item.layer !== 'message-live' &&
        item.layer !== 'message-offline',
    );
    if (nonMsgBotEvidence.length > 0) {
      for (const item of nonMsgBotEvidence) {
        evidence.push({
          ...item,
          coSourcedWith: item.coSourcedWith ? [...item.coSourcedWith] : undefined,
        });
      }
    } else {
      evidence.push({
        id: 'sender:account-bot',
        layer: 'profile',
        originGroup: 'qq-bot-type-29101',
        direction: 'bot',
        impliedSource: sender.source === 'human' ? 'unknown-bot' : sender.source,
        strength: sender.confidence === 'high' ? 'strong' : 'supporting',
        label: `发送者账号归类：${sender.label}`,
        detail: sender.summary,
      });
    }
  }

  return reconcileClassification(evidence, sender?.crossGroup);
}

export type GroupBotEvidenceKind = 'profile' | 'group' | 'message' | 'range' | 'app' | 'untyped';

export interface GroupBotSignals {
  /** 资料 21000.29100.29101。null 表示只有空标记，不推定类型。 */
  profileType?: number | null;
  /** 当前消息 40801.52346.29101。 */
  messageType?: MessageBotType;
  /** 仅限当前群的 64022。 */
  titleDisplay?: number | null;
  fromAppId?: number;
  uin?: bigint | number | string | null;
  /** 同一身份出现多个互斥资料或 UID 与 UIN 明确不符。 */
  identityConflict?: boolean;
}

export interface GroupBotDecision {
  source?: SpecificBotSourceKind;
  conflict: boolean;
  evidence: GroupBotEvidenceKind[];
}

/**
 * 历史群消息只归并同一条消息、对应资料和本群已核实的强证据（纯无状态判定）。
 * 号段和应用号仅供解释，不单独作为排除依据。
 */
export function groupBotDecision(input: GroupBotSignals): GroupBotDecision {
  const { profileType, messageType, titleDisplay } = input;
  const evidence: GroupBotEvidenceKind[] = [];
  const profile = profileType === 1 || profileType === 2;
  const officialBotTitle = isOfficialBotTitleDisplay(titleDisplay);
  if (profile) evidence.push('profile');
  else if (profileType !== undefined) evidence.push('untyped');
  if (messageType !== undefined) evidence.push('message');
  if (officialBotTitle) evidence.push('group');
  if (input.fromAppId === 3091) evidence.push('app');
  if (isKnownBotUin(input.uin)) evidence.push('range');
  if (input.identityConflict || messageType === 'conflict') return { conflict: true, evidence };
  if (!profile && !messageType && !officialBotTitle) return { conflict: false, evidence };

  const isXiaoqUin = parseUinBigInt(input.uin) === 66600000n;
  const { source, conflicts } = classifyBotAccount({
    profile:
      profile || isXiaoqUin
        ? {
            ...(profile ? { botMarkPresent: true, rawBotType: profileType } : {}),
            ...(isXiaoqUin ? { uin: 66600000n } : {}),
          }
        : undefined,
    groupMembers: officialBotTitle
      ? [{ groupCode: 'current', titleDisplay: OFFICIAL_BOT_TITLE_DISPLAY }]
      : undefined,
    messages: messageType
      ? [{ scope: 'group', offlineBotExt: { present: true, rawBotType: messageType } }]
      : undefined,
  });

  return {
    source: source !== 'human' && isSpecificBotSource(source) ? source : undefined,
    conflict: conflicts.length > 0,
    evidence,
  };
}

export interface GroupBotPresentationInput extends GroupBotSignals {
  /** 兼容调用方已判定的发送者机器人态（如 `sender.kind === 'bot'`）。 */
  markedBot?: boolean;
}

export interface GroupBotPresentation {
  /** 是否具备本群官方机器人徽标身份（`64022 === 310`）。 */
  isOfficialBotTitle: boolean;
  /** 是否应按机器人呈现（命中有效强证据且无冲突，或调用方显式标记为机器人）。 */
  isBot: boolean;
  /** 解析出的具体机器人来源（冲突或依据不足时为 `undefined`）。 */
  source?: SpecificBotSourceKind;
  /** 是否存在证据冲突。 */
  conflict: boolean;
  /** 结构化证据渠道列表。 */
  evidence: GroupBotEvidenceKind[];
  /**
   * 群内徽标推荐展示标签（仅在需要覆盖默认头衔时有值：
   * 冲突→`'来源未确认'`、`xiaoq`→`'小Q'`、`ai-agent`→`'AI 智能体'`）。
   */
  badgeLabel?: string;
  /** 对应来源的短标签与完整标签（未确认时均为 `undefined`）。 */
  shortLabel?: string;
  label?: string;
  /** 官方机器人无真实群等级，不应渲染 Lv0。 */
  suppressGroupLevel: boolean;
  /** 供时间线等场景使用的稳定缓存签名片段（非机器人且非 310 时为 `''`）。 */
  cacheKey: string;
}

/**
 * 群内机器人展示语义单源解析器（供服务层与渲染层共用，消除分散的 `titleDisplay === 310` 魔数判断）。
 */
export function resolveGroupBotPresentation(
  input: GroupBotPresentationInput,
): GroupBotPresentation {
  const isOfficialBotTitle = isOfficialBotTitleDisplay(input.titleDisplay);
  const decision = groupBotDecision(input);
  const isBot = Boolean(
    !decision.conflict && (decision.source !== undefined || input.markedBot === true),
  );
  const meta = decision.source ? BOT_SOURCE_META[decision.source] : undefined;
  const badgeLabel = decision.conflict
    ? '来源未确认'
    : decision.source === 'xiaoq'
      ? BOT_SOURCE_META.xiaoq.shortLabel
      : decision.source === 'ai-agent'
        ? BOT_SOURCE_META['ai-agent'].shortLabel
        : undefined;
  const cacheKey =
    isOfficialBotTitle || isBot
      ? `${isOfficialBotTitle ? String(OFFICIAL_BOT_TITLE_DISPLAY) : 'bot'}:${input.profileType ?? ''}`
      : '';
  return {
    isOfficialBotTitle,
    isBot,
    source: decision.source,
    conflict: decision.conflict,
    evidence: decision.evidence,
    ...(badgeLabel ? { badgeLabel } : {}),
    ...(meta ? { shortLabel: meta.shortLabel, label: meta.label } : {}),
    suppressGroupLevel: isOfficialBotTitle,
    cacheKey,
  };
}

const EVIDENCE_LABELS: Record<GroupBotEvidenceKind, string> = {
  profile: '资料中的机器人类型',
  group: '本群的官方机器人身份',
  message: '本条消息的机器人标记',
  range: '号码落在候选号段',
  app: '实时来源标识 3091',
  untyped: '资料中的机器人类型缺失或未知',
};

/**
 * @deprecated 兼容薄层，待 Wave 2 `group_bot_filter.ts` 与 `GroupMessageBadge.tsx`
 * 改用结构化 `resolveGroupBotPresentation` / `GroupBotDecision` 后移除。
 */
export function describeGroupBotDecision(result: GroupBotDecision): string {
  const basis = result.evidence.map((source) => EVIDENCE_LABELS[source]);
  if (result.conflict) basis.push('证据有冲突，保留消息');
  else if (!result.source) basis.push('依据不足，保留消息');
  return [result.source ? BOT_SOURCE_META[result.source].shortLabel : '来源未确认', ...basis].join(
    ' · ',
  );
}
