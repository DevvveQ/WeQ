/**
 * BotDetectionService — 账号级 / 成员级 / 消息级机器人来源融合识别与过滤统计。
 *
 * 汇总四类本地与实时证据，交由 `@weq/codec` 统一分类器归并：
 *  1. `profile_info_v6`（21000 `botMark` 原始值 + UIN 号段 + 企点标记）；
 *  2. `profile_info_adelie`（已缓存机器人档案与小Q 开场白）；
 *  3. `group_member3`（跨全部在群记录的 `64022=310`、`64027=1`、`64020`、`64035`）；
 *  4. 可选的实时 / 离线消息证据提供者（`from_appid=3091` / 人类客户端构建号 / `40801.52346`）。
 *
 * 同时提供消息去重计数与机器人主动排除计数的分离账本（`MessageExclusionStats`），
 * 避免重复副本被误算为机器人排除，也避免被主动排除的机器人消息混入重复数。
 */

import type { AccountSession } from '@weq/account';
import {
  classifyBotAccount,
  classifyBotMessage,
  type BotGroupMemberObservation,
  type BotMessageObservation,
  type BotSourceClassification,
  type ConfirmedBotSourceKind,
} from '@weq/codec';
import type { BotProfile, GroupMemberBotSignal, ProfileBotCandidate, UserProfile } from '@weq/db';

export type BotSourceCountMap = Record<ConfirmedBotSourceKind, number>;

export const BOT_SOURCE_KINDS: readonly ConfirmedBotSourceKind[] = [
  'third-party',
  'xiaoq',
  'ai-agent',
  'official-other',
  'unknown-bot',
];

export function createEmptyBotSourceCounts(): BotSourceCountMap {
  return {
    'third-party': 0,
    xiaoq: 0,
    'ai-agent': 0,
    'official-other': 0,
    'unknown-bot': 0,
  };
}

export interface ExcludedBotProvenanceEntry {
  senderKey: string;
  source: ConfirmedBotSourceKind;
  label: string;
  count: number;
  summary: string;
  hasConflict: boolean;
}

/**
 * 过滤与报告场景的统一消息计数账本：严格区分「重复消息」与「主动排除的机器人消息」。
 *
 * 恒等式：`scannedMessages === duplicateMessages + excludedBotMessages + excludedOtherMessages + retainedMessages`
 * 且 `excludedBotMessages === sum(Object.values(excludedBotBySource))`。
 */
export interface MessageExclusionStats {
  /** 扫描到的原始消息总数（含去重丢弃与过滤排除）。 */
  scannedMessages: number;
  /** 仅因身份重复（如本地与漫游重复副本）被去重丢弃的条数，绝不计入机器人排除。 */
  duplicateMessages: number;
  /** 去重后因命中机器人过滤条件被主动排除的条数。 */
  excludedBotMessages: number;
  /** 按机器人来源拆分的被主动排除条数。 */
  excludedBotBySource: BotSourceCountMap;
  /** 去重后因时间窗、关键词、类型或发送者等非机器人过滤条件被排除的条数。 */
  excludedOtherMessages: number;
  /** 最终保留用于展示 / 导出 / 统计的有效消息条数。 */
  retainedMessages: number;
  /** 被主动排除的机器人发送者去重人数。 */
  excludedBotAccountCount: number;
  /** 按发送者和来源分别汇总判断依据，同一发送者可占多行。 */
  excludedBotProvenance: ExcludedBotProvenanceEntry[];
}

export class MessageExclusionTracker {
  private scanned = 0;
  private duplicates = 0;
  private excludedBots = 0;
  private excludedOthers = 0;
  private retained = 0;
  private readonly bySource: BotSourceCountMap = createEmptyBotSourceCounts();
  private readonly provenance = new Map<string, ExcludedBotProvenanceEntry>();

  /** 记录一条因身份重复被丢弃的消息（在机器人过滤之前调用，避免重复消息污染机器人排除计数）。 */
  recordDuplicate(): void {
    this.scanned += 1;
    this.duplicates += 1;
  }

  /** 记录一条去重后被主动排除的机器人消息及其分类依据。 */
  recordExcludedBot(
    senderKey: string,
    classification: Pick<BotSourceClassification, 'source' | 'label' | 'summary' | 'conflicts'>,
  ): void {
    const source: ConfirmedBotSourceKind =
      classification.source === 'human' ? 'unknown-bot' : classification.source;
    this.scanned += 1;
    this.excludedBots += 1;
    this.bySource[source] += 1;
    // 单条消息可以提供和其他时期不同的确证，不能把后续消息全部算在首条来源下。
    const sender = senderKey || `source:${source}`;
    const key = `${source}:${sender}`;
    const prev = this.provenance.get(key);
    if (prev) {
      prev.count += 1;
      if (classification.conflicts.length > 0) prev.hasConflict = true;
    } else {
      this.provenance.set(key, {
        senderKey: sender,
        source,
        label: classification.label,
        count: 1,
        summary: classification.summary,
        hasConflict: classification.conflicts.length > 0,
      });
    }
  }

  /** 记录一条去重后因非机器人过滤条件（时间窗/关键词/类别等）被排除的消息。 */
  recordExcludedOther(): void {
    this.scanned += 1;
    this.excludedOthers += 1;
  }

  /** 记录一条通过全部筛选、最终保留的消息。 */
  recordRetained(): void {
    this.scanned += 1;
    this.retained += 1;
  }

  snapshot(): MessageExclusionStats {
    const excludedBotProvenance = [...this.provenance.values()].sort(
      (a, b) =>
        b.count - a.count ||
        a.senderKey.localeCompare(b.senderKey) ||
        a.source.localeCompare(b.source),
    );
    return {
      scannedMessages: this.scanned,
      duplicateMessages: this.duplicates,
      excludedBotMessages: this.excludedBots,
      excludedBotBySource: { ...this.bySource },
      excludedOtherMessages: this.excludedOthers,
      retainedMessages: this.retained,
      excludedBotAccountCount: new Set(excludedBotProvenance.map((item) => item.senderKey)).size,
      excludedBotProvenance,
    };
  }
}

export interface BotMessageEvidenceProvider {
  /** 返回指定发送者的实时 / 离线消息证据（如 `from_appid=3091` 或真实人类客户端构建号）。 */
  getSenderEvidence(uid: string): BotMessageObservation[] | Promise<BotMessageObservation[]>;
  /** 可选：列出实时来源库中观测到 `from_appid=3091` 的全部发送者 uid。 */
  listRealtimeBotSenderUids?(): string[] | Promise<string[]>;
}

function toGroupObservation(row: GroupMemberBotSignal): BotGroupMemberObservation {
  return {
    groupCode: row.groupCode,
    titleDisplay: row.titleDisplay,
    mssVipType: row.mssVipType,
    globalGroupLevel: row.globalGroupLevel,
    memberLevel: row.memberLevel,
    memberLevelNull: row.memberLevelNull,
    privilege: row.privilege,
  };
}

export class BotDetectionService {
  private cache: Promise<{
    bots: Map<string, BotSourceClassification>;
    clearedHumanUids: Set<string>;
  }> | null = null;

  constructor(
    private readonly session: Pick<AccountSession, 'profileInfo' | 'groupMembers' | 'botProfiles'>,
    private messageEvidenceProvider?: BotMessageEvidenceProvider,
  ) {}

  setMessageEvidenceProvider(provider?: BotMessageEvidenceProvider): void {
    this.messageEvidenceProvider = provider;
    this.cache = null;
  }

  invalidate(): void {
    this.cache = null;
  }

  private async getComputed(refresh = false): Promise<{
    bots: Map<string, BotSourceClassification>;
    clearedHumanUids: Set<string>;
  }> {
    if (refresh) this.cache = null;
    if (!this.cache) {
      this.cache = this.computeBotClassifications().catch((error) => {
        this.cache = null;
        throw error;
      });
    }
    return this.cache;
  }

  /**
   * 汇总账号内所有可检出的机器人（`profile_info_v6` + `group_member3.64022=310`
   * + `profile_info_adelie` + 实时 `from_appid=3091`），并做跨群与消息证据融合。
   */
  async listBotClassifications(refresh = false): Promise<Map<string, BotSourceClassification>> {
    return (await this.getComputed(refresh)).bots;
  }

  /**
   * 返回在机器人号段候选中因人类客户端证据被排除误标的普通用户 uid 集合，
   * 供过滤与统计层避免重新回落到宽号段误判。
   */
  async listClearedHumanUids(refresh = false): Promise<Set<string>> {
    return (await this.getComputed(refresh)).clearedHumanUids;
  }

  /** 生成完整的消息过滤上下文（同时带权威机器人映射与已排除误标的号段人类集合）。 */
  async filterContext(refresh = false): Promise<{
    botClassifications: ReadonlyMap<string, BotSourceClassification>;
    clearedHumanUids: ReadonlySet<string>;
    botDirectoryAuthoritative: true;
  }> {
    const { bots, clearedHumanUids } = await this.getComputed(refresh);
    return {
      botClassifications: bots,
      clearedHumanUids,
      botDirectoryAuthoritative: true,
    };
  }

  async botUids(refresh = false): Promise<Set<string>> {
    const map = await this.listBotClassifications(refresh);
    return new Set(map.keys());
  }

  /**
   * 对单个账号 / 群成员进行完整来源核验，保留全部证据链、跨群差异与冲突说明。
   */
  async classifyAccount(
    uid: string,
    opts?: {
      uin?: bigint | string | null;
      extraGroupMembers?: readonly BotGroupMemberObservation[];
      extraMessages?: readonly BotMessageObservation[];
      isAiAssistantSession?: boolean;
    },
  ): Promise<BotSourceClassification> {
    const cleanUid = uid.trim();
    const [profile, adelie, groupSignals, providerMessages] = await Promise.all([
      cleanUid && typeof this.session.profileInfo?.getProfile === 'function'
        ? this.session.profileInfo.getProfile(cleanUid).catch(() => null)
        : Promise.resolve(null),
      cleanUid && typeof this.session.botProfiles?.getBotProfile === 'function'
        ? this.session.botProfiles.getBotProfile(cleanUid).catch(() => null)
        : Promise.resolve(null),
      cleanUid && typeof this.session.groupMembers?.listMemberBotSignalsByUids === 'function'
        ? this.session.groupMembers.listMemberBotSignalsByUids([cleanUid]).catch(() => [])
        : Promise.resolve([]),
      cleanUid && this.messageEvidenceProvider
        ? Promise.resolve(this.messageEvidenceProvider.getSenderEvidence(cleanUid)).catch(() => [])
        : Promise.resolve([]),
    ]);

    const groupMembers: BotGroupMemberObservation[] = [
      ...groupSignals.map(toGroupObservation),
      ...(opts?.extraGroupMembers ?? []),
    ];
    const messages: BotMessageObservation[] = [...providerMessages, ...(opts?.extraMessages ?? [])];
    const resolvedUin =
      profile && profile.uin > 0n
        ? profile.uin
        : (opts?.uin ?? (groupSignals.find((row) => row.uin)?.uin || null));

    return classifyBotAccount({
      profile: {
        uid: cleanUid,
        uin: resolvedUin,
        botMarkPresent: profile?.extInfo?.botMarkPresent === true,
        rawBotType: profile?.extInfo?.rawBotType ?? profile?.extInfo?.botType,
        isEnterprise: profile?.extInfo?.isEnterprise === true,
        hasAdelieProfile: adelie !== null,
        adelieHasGreeting: Boolean(adelie?.greeting),
        isAiAssistantSession: opts?.isAiAssistantSession === true,
      },
      groupMembers,
      messages,
    });
  }

  /** 单条消息级机器人来源核验：融合消息自身实时/离线字段与发送者账号分类。 */
  async classifyMessage(
    message: BotMessageObservation,
    sender?: { uid?: string; uin?: bigint | string | null },
  ): Promise<BotSourceClassification> {
    let senderClassification: BotSourceClassification | null = null;
    const uid = sender?.uid?.trim();
    if (uid) {
      const directory = await this.listBotClassifications().catch(() => new Map());
      senderClassification = directory.get(uid) ?? null;
      if (!senderClassification && (message.fromAppId === 3091 || message.offlineBotExt?.present)) {
        senderClassification = await this.classifyAccount(uid, { uin: sender?.uin }).catch(
          () => null,
        );
      }
    } else if (sender?.uin) {
      const uinOnly = classifyBotAccount({ profile: { uin: sender.uin } });
      if (uinOnly.isBot) senderClassification = uinOnly;
    }
    return classifyBotMessage({ message, senderClassification });
  }

  private async computeBotClassifications(): Promise<{
    bots: Map<string, BotSourceClassification>;
    clearedHumanUids: Set<string>;
  }> {
    const [profileCandidates, officialGroupRows, adelieProfiles, realtimeBotUids] =
      await Promise.all([
        typeof this.session.profileInfo?.botCandidates === 'function'
          ? this.session.profileInfo.botCandidates().catch((): ProfileBotCandidate[] => [])
          : typeof this.session.profileInfo?.botUids === 'function'
            ? this.session.profileInfo
                .botUids()
                .then((set): ProfileBotCandidate[] =>
                  [...set].map((uid) => ({
                    uid,
                    uin: 0n,
                    botMarkPresent: false,
                    isEnterprise: false,
                    classification: classifyBotAccount({ profile: { uid } }),
                  })),
                )
                .catch((): ProfileBotCandidate[] => [])
            : Promise.resolve([] as ProfileBotCandidate[]),
        typeof this.session.groupMembers?.listOfficialBotSignals === 'function'
          ? this.session.groupMembers
              .listOfficialBotSignals()
              .catch((): GroupMemberBotSignal[] => [])
          : Promise.resolve([] as GroupMemberBotSignal[]),
        typeof this.session.botProfiles?.listBotProfiles === 'function'
          ? this.session.botProfiles.listBotProfiles().catch((): BotProfile[] => [])
          : Promise.resolve([] as BotProfile[]),
        this.messageEvidenceProvider?.listRealtimeBotSenderUids
          ? Promise.resolve(this.messageEvidenceProvider.listRealtimeBotSenderUids()).catch(
              (): string[] => [],
            )
          : Promise.resolve([] as string[]),
      ]);

    const candidateByUid = new Map<string, ProfileBotCandidate>();
    for (const item of profileCandidates) {
      if (item.uid) candidateByUid.set(item.uid, item);
    }
    const adelieByUid = new Map<string, BotProfile>();
    for (const item of adelieProfiles) {
      if (item.uid) adelieByUid.set(item.uid, item);
    }

    const allUids = new Set<string>([
      ...candidateByUid.keys(),
      ...officialGroupRows.map((row) => row.uid).filter(Boolean),
      ...adelieByUid.keys(),
      ...realtimeBotUids.filter(Boolean),
    ]);

    if (allUids.size === 0) return { bots: new Map(), clearedHumanUids: new Set() };

    // 批量补齐非 profile 候选人的资料记录与全部候选人的跨群成员记录
    const missingProfileUids = [...allUids].filter((uid) => !candidateByUid.has(uid));
    const [extraProfiles, crossGroupSignals] = await Promise.all([
      missingProfileUids.length > 0 &&
      typeof this.session.profileInfo?.profilesByUids === 'function'
        ? this.session.profileInfo.profilesByUids(missingProfileUids).catch((): UserProfile[] => [])
        : Promise.resolve([] as UserProfile[]),
      typeof this.session.groupMembers?.listMemberBotSignalsByUids === 'function'
        ? this.session.groupMembers
            .listMemberBotSignalsByUids([...allUids])
            .catch((): GroupMemberBotSignal[] => [])
        : Promise.resolve([] as GroupMemberBotSignal[]),
    ]);

    const extraProfileByUid = new Map(extraProfiles.map((p) => [p.uid, p]));
    const signalsByUid = new Map<string, BotGroupMemberObservation[]>();
    for (const row of [...officialGroupRows, ...crossGroupSignals]) {
      if (!row.uid) continue;
      let list = signalsByUid.get(row.uid);
      if (!list) {
        list = [];
        signalsByUid.set(row.uid, list);
      }
      list.push(toGroupObservation(row));
    }

    const uinFromGroupByUid = new Map<string, string>();
    for (const row of [...officialGroupRows, ...crossGroupSignals]) {
      if (row.uid && row.uin && !uinFromGroupByUid.has(row.uid)) {
        uinFromGroupByUid.set(row.uid, row.uin);
      }
    }

    const bots = new Map<string, BotSourceClassification>();
    const clearedHumanUids = new Set<string>();
    for (const uid of allUids) {
      const cand = candidateByUid.get(uid);
      // 同 UID 出现互斥号码或类型，不能把任意一行升级为全局身份，也不能再用纯号码兜底。
      if (cand?.identityConflict) {
        clearedHumanUids.add(uid);
        continue;
      }
      const extra = extraProfileByUid.get(uid);
      const adelie = adelieByUid.get(uid);
      const messages = this.messageEvidenceProvider
        ? await Promise.resolve(this.messageEvidenceProvider.getSenderEvidence(uid)).catch(() => [])
        : [];
      const uin =
        cand && cand.uin > 0n
          ? cand.uin
          : extra && extra.uin > 0n
            ? extra.uin
            : adelie && adelie.uin > 0n
              ? adelie.uin
              : (uinFromGroupByUid.get(uid) ?? null);
      const classification = classifyBotAccount({
        profile: {
          uid,
          uin,
          botMarkPresent: cand ? cand.botMarkPresent : extra?.extInfo?.botMarkPresent === true,
          rawBotType: cand
            ? cand.rawBotType
            : (extra?.extInfo?.rawBotType ?? extra?.extInfo?.botType),
          isEnterprise: cand ? cand.isEnterprise : extra?.extInfo?.isEnterprise === true,
          hasAdelieProfile: adelie !== undefined,
          adelieHasGreeting: Boolean(adelie?.greeting),
        },
        groupMembers: signalsByUid.get(uid),
        messages,
      });
      if (classification.isBot) {
        bots.set(uid, classification);
      } else {
        clearedHumanUids.add(uid);
      }
    }

    return { bots, clearedHumanUids };
  }
}
