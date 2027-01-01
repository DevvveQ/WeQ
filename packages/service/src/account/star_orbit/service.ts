/**
 * 社交星轨延时摄影服务（StarOrbitService）。
 *
 * 职责：
 * 1. 按需聚合「月 × 会话（好友/群聊）」互动强度，结果落独立 SQLite 派生缓存；
 *    静态备份直接命中缓存，活库自动从最近月份增量刷新，支持强制重建。
 * 2. 查询任意会话在指定北京自然月的高频词与代表性消息（附 msgId / msgSeq 供一键直跳）。
 * 3. 严格只读 `nt_msg.db`，绝不写入或改动 QQ 原库，构造阶段零 DB I/O。
 */

import type { AccountSession } from '@weq/account';
import type { C2cMsg, GroupMsg } from '@weq/db';
import {
  normalizeNumericUin,
  resolveContactDisplayName,
  resolveGroupDisplayName,
} from '../annual_report/pages/contact-name';
import {
  resolveStarOrbitCachePath,
  starOrbitDatabaseRevision,
  StarOrbitCacheStore,
  type CachedMonthlyActivityRow,
} from './cache';
import { extractTextForKeywords, extractTopKeywords, summarizeElementsPreview } from './keywords';
import type {
  StarOrbitCacheStatus,
  StarOrbitConversationKind,
  StarOrbitDataset,
  StarOrbitMonthSummary,
  StarOrbitMonthlyCell,
  StarOrbitNode,
  StarOrbitNodeDetailRequest,
  StarOrbitNodeMonthDetail,
  StarOrbitOverviewOptions,
  StarOrbitSampleMessage,
} from './types';

const DEFAULT_MAX_NODES = 120;
const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** 将 `YYYY-MM` 转为北京时间半开 unix 秒区间 `[start, end)`。 */
export function beijingMonthUnixRange(month: string): { startTime: number; endTime: number } {
  const match = MONTH_PATTERN.exec(month);
  if (!match) throw new Error(`无效月份格式：${month}（需 YYYY-MM）`);
  const year = Number(match[1]);
  const mon = Number(match[2]);
  const startMs = Date.parse(`${year}-${String(mon).padStart(2, '0')}-01T00:00:00+08:00`);
  const nextYear = mon === 12 ? year + 1 : year;
  const nextMon = mon === 12 ? 1 : mon + 1;
  const endMs = Date.parse(`${nextYear}-${String(nextMon).padStart(2, '0')}-01T00:00:00+08:00`);
  return {
    startTime: Math.floor(startMs / 1000),
    endTime: Math.floor(endMs / 1000),
  };
}

/** 根据字符串生成稳定 0..1 哈希值，用于星体初始轨道相位。 */
function stableSeed(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 10000) / 10000;
}

/** 计算单月互动强度与双向互动度。 */
export function computeMonthlyMetrics(
  kind: StarOrbitConversationKind,
  total: number,
  sent: number,
  received: number,
  activeDays: number,
): { reciprocity: number; intensity: number } {
  const safeTotal = Math.max(0, total);
  const safeSent = Math.max(0, sent);
  const safeReceived = Math.max(0, received);
  const safeDays = Math.max(0, activeDays);
  if (safeTotal === 0) return { reciprocity: 0, intensity: 0 };

  if (kind === 'c2c') {
    const reciprocity = (2 * Math.min(safeSent, safeReceived)) / safeTotal;
    const intensity = Math.log1p(safeTotal) * (0.65 + 0.35 * reciprocity) + safeDays * 0.14;
    return {
      reciprocity: Number(Math.min(1, Math.max(0, reciprocity)).toFixed(3)),
      intensity: Number(intensity.toFixed(4)),
    };
  }

  // 群聊中「我」的消息通常占比低于私聊，采用温和饱和函数衡量我的参与感。
  const selfRatio = safeSent / safeTotal;
  const reciprocity = Math.min(1, Math.sqrt(selfRatio * 4));
  const weightedVolume = safeSent * 2.6 + safeReceived * 0.42;
  const intensity =
    Math.log1p(weightedVolume) * (0.58 + 0.42 * Math.min(1, Math.log1p(safeSent) / 3.2)) +
    safeDays * 0.09;
  return {
    reciprocity: Number(Math.min(1, Math.max(0, reciprocity)).toFixed(3)),
    intensity: Number(intensity.toFixed(4)),
  };
}

function isSelfMessage(
  msg: { senderUid: string; senderUin: bigint; sendType?: bigint },
  selfUid: string,
  selfUin: bigint,
): boolean {
  if (msg.sendType != null) {
    const st = Number(msg.sendType);
    if (st === 1 || st === 2 || st === 4 || st === 5) return true;
    if (st === 0) return false;
  }
  if (selfUid && msg.senderUid === selfUid) return true;
  if (selfUin > 0n && msg.senderUin === selfUin) return true;
  return false;
}

function truncatePreview(text: string, maxLen = 96): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

export interface StarOrbitServiceOptions {
  cacheRoot?: string | null;
  configId?: string;
  now?: () => number;
}

export class StarOrbitService {
  private store: StarOrbitCacheStore | null = null;
  private readonly cachePath: string;
  private readonly now: () => number;
  private inFlightOverview: Promise<StarOrbitDataset> | null = null;

  constructor(
    private readonly session: AccountSession,
    options: StarOrbitServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.cachePath = resolveStarOrbitCachePath({
      uin: String(session.context.uin ?? ''),
      configId: options.configId,
      msgDbPath: session.msgDbPath,
      cacheRoot: options.cacheRoot,
    });
  }

  /** 按需打开派生缓存库（构造阶段不碰磁盘或 QQ 库）。 */
  private getStore(): StarOrbitCacheStore {
    if (!this.store) {
      this.store = new StarOrbitCacheStore(this.cachePath);
    }
    return this.store;
  }

  /** 读取当前缓存文件路径（供测试断言与诊断）。 */
  getCacheDbPath(): string {
    return this.cachePath;
  }

  /**
   * 获取全历史「月 × 会话」星轨总览数据。
   * - 静态备份：修订不变直接走缓存；
   * - 活库：修订变化时从最后已索引自然月起始增量更新；
   * - `forceRefresh: true`：全量重建缓存。
   */
  async getOverview(options: StarOrbitOverviewOptions = {}): Promise<StarOrbitDataset> {
    const forceRefresh = Boolean(options.forceRefresh);
    const maxNodes = Math.max(12, Math.min(300, Math.floor(options.maxNodes ?? DEFAULT_MAX_NODES)));

    if (!forceRefresh && this.inFlightOverview) {
      const shared = await this.inFlightOverview;
      if (shared.nodes.length <= maxNodes) return shared;
    }

    const work = this.computeOverview(forceRefresh, maxNodes);
    if (!forceRefresh) {
      this.inFlightOverview = work;
    }
    try {
      return await work;
    } finally {
      if (this.inFlightOverview === work) {
        this.inFlightOverview = null;
      }
    }
  }

  private async computeOverview(
    forceRefresh: boolean,
    maxNodes: number,
  ): Promise<StarOrbitDataset> {
    const store = this.getStore();
    const meta = store.readMeta();
    const currentRevision = starOrbitDatabaseRevision(this.session.msgDbPath) ?? '';
    const selfUin = BigInt(Number(this.session.context.uin) || 0);
    const selfUid = this.session.selfUid ?? '';

    let cacheStatus: StarOrbitCacheStatus = 'hit';
    let rows: CachedMonthlyActivityRow[];

    const canHitDirectly =
      !forceRefresh &&
      meta.builtAt > 0 &&
      Boolean(currentRevision) &&
      meta.dbRevision === currentRevision;

    if (canHitDirectly) {
      rows = store.readAll();
      cacheStatus = 'hit';
    } else if (!forceRefresh && meta.builtAt > 0 && MONTH_PATTERN.test(meta.lastMonth)) {
      const { startTime } = beijingMonthUnixRange(meta.lastMonth);
      const freshRows = await this.scanSourceMonthlyRows({ startTime, selfUid, selfUin });
      const maxFreshMonth = freshRows.reduce(
        (acc, row) => (row.month > acc ? row.month : acc),
        meta.lastMonth,
      );
      store.upsertFromMonth(meta.lastMonth, freshRows, {
        dbRevision: currentRevision,
        lastMonth: maxFreshMonth,
        builtAt: this.now(),
      });
      rows = store.readAll();
      cacheStatus = 'incremental';
    } else {
      const freshRows = await this.scanSourceMonthlyRows({ selfUid, selfUin });
      const maxFreshMonth = freshRows.reduce((acc, row) => (row.month > acc ? row.month : acc), '');
      store.replaceAll(freshRows, {
        dbRevision: currentRevision,
        lastMonth: maxFreshMonth,
        builtAt: this.now(),
      });
      rows = store.readAll();
      cacheStatus = 'rebuilt';
    }

    return this.assembleDataset(rows, cacheStatus, maxNodes);
  }

  private async scanSourceMonthlyRows(params: {
    startTime?: number;
    selfUid: string;
    selfUin: bigint;
  }): Promise<CachedMonthlyActivityRow[]> {
    const [c2cRows, groupRows] = await Promise.all([
      this.session.c2cMsgs.monthlyPeerTallies(
        params.startTime ? { startTime: params.startTime } : {},
      ),
      this.session.groupMsgs.monthlyGroupTallies({
        ...(params.startTime ? { startTime: params.startTime } : {}),
        ...(params.selfUid ? { senderUid: params.selfUid } : {}),
        ...(params.selfUin > 0n ? { selfUin: params.selfUin } : {}),
      }),
    ]);

    const merged: CachedMonthlyActivityRow[] = [];
    for (const row of c2cRows) {
      merged.push({
        kind: 'c2c',
        targetId: row.peerUid,
        month: row.month,
        total: row.total,
        sent: row.sent,
        received: row.received,
        activeDays: row.activeDays,
        firstTime: row.firstTime,
        lastTime: row.lastTime,
        peerUin: row.peerUin,
      });
    }
    for (const row of groupRows) {
      merged.push({
        kind: 'group',
        targetId: row.groupCode,
        month: row.month,
        total: row.total,
        sent: row.sent,
        received: row.received,
        activeDays: row.activeDays,
        firstTime: row.firstTime,
        lastTime: row.lastTime,
        peerUin: row.groupCode,
      });
    }
    return merged;
  }

  private async assembleDataset(
    rows: readonly CachedMonthlyActivityRow[],
    cacheStatus: StarOrbitCacheStatus,
    maxNodes: number,
  ): Promise<StarOrbitDataset> {
    const self = await this.resolveSelfIdentity();
    if (rows.length === 0) {
      return {
        self,
        months: [],
        monthSummaries: [],
        nodes: [],
        totalConversations: 0,
        totalMessages: 0,
        cacheStatus,
        generatedAt: this.now(),
      };
    }

    type Accumulator = {
      id: string;
      kind: StarOrbitConversationKind;
      targetId: string;
      peerUin: string;
      firstMonth: string;
      lastMonth: string;
      peakMonth: string;
      peakTotal: number;
      lifetimeTotal: number;
      lifetimeSent: number;
      lifetimeReceived: number;
      bestRank: number;
      maxIntensity: number;
      months: Record<string, StarOrbitMonthlyCell>;
    };

    const byNode = new Map<string, Accumulator>();
    const monthSet = new Set<string>();
    const monthBuckets = new Map<
      string,
      Array<{ nodeId: string; kind: StarOrbitConversationKind; total: number; intensity: number }>
    >();

    let totalMessages = 0;
    for (const row of rows) {
      if (row.total <= 0 || !MONTH_PATTERN.test(row.month)) continue;
      monthSet.add(row.month);
      totalMessages += row.total;
      const id = `${row.kind}:${row.targetId}`;
      const { reciprocity, intensity } = computeMonthlyMetrics(
        row.kind,
        row.total,
        row.sent,
        row.received,
        row.activeDays,
      );
      let acc = byNode.get(id);
      if (!acc) {
        acc = {
          id,
          kind: row.kind,
          targetId: row.targetId,
          peerUin: row.peerUin,
          firstMonth: row.month,
          lastMonth: row.month,
          peakMonth: row.month,
          peakTotal: row.total,
          lifetimeTotal: 0,
          lifetimeSent: 0,
          lifetimeReceived: 0,
          bestRank: Number.MAX_SAFE_INTEGER,
          maxIntensity: intensity,
          months: {},
        };
        byNode.set(id, acc);
      }
      if (!acc.peerUin && row.peerUin) acc.peerUin = row.peerUin;
      if (row.month < acc.firstMonth) acc.firstMonth = row.month;
      if (row.month > acc.lastMonth) acc.lastMonth = row.month;
      if (row.total > acc.peakTotal) {
        acc.peakTotal = row.total;
        acc.peakMonth = row.month;
      }
      if (intensity > acc.maxIntensity) acc.maxIntensity = intensity;
      acc.lifetimeTotal += row.total;
      acc.lifetimeSent += row.sent;
      acc.lifetimeReceived += row.received;
      acc.months[row.month] = {
        total: row.total,
        sent: row.sent,
        received: row.received,
        reciprocity,
        activeDays: row.activeDays,
        intensity,
        orbitStrength: 0,
        orbitRank: 1,
        firstTime: row.firstTime,
        lastTime: row.lastTime,
      };

      let bucket = monthBuckets.get(row.month);
      if (!bucket) {
        bucket = [];
        monthBuckets.set(row.month, bucket);
      }
      bucket.push({ nodeId: id, kind: row.kind, total: row.total, intensity });
    }

    const months = [...monthSet].sort();

    // 逐月计算排名与归一化轨道热度（orbitStrength: 0..1）
    const monthTopNode = new Map<
      string,
      { nodeId: string; kind: StarOrbitConversationKind; total: number } | null
    >();
    for (const month of months) {
      const bucket = monthBuckets.get(month) ?? [];
      bucket.sort(
        (a, b) =>
          b.intensity - a.intensity || b.total - a.total || a.nodeId.localeCompare(b.nodeId),
      );
      const maxInt = Math.max(0.0001, bucket[0]?.intensity ?? 1);
      for (let idx = 0; idx < bucket.length; idx++) {
        const entry = bucket[idx]!;
        const acc = byNode.get(entry.nodeId);
        if (!acc) continue;
        const cell = acc.months[month];
        if (!cell) continue;
        const rank = idx + 1;
        cell.orbitRank = rank;
        // 混合相对强度与位次权重，避免某单月超大群导致其它活跃星体全部挤到外环
        const ratioScore = (entry.intensity / maxInt) ** 0.72;
        const rankScore = 1 / (1 + idx * 0.14);
        cell.orbitStrength = Number(
          Math.min(1, Math.max(0.04, ratioScore * 0.72 + rankScore * 0.28)).toFixed(4),
        );
        if (rank < acc.bestRank) acc.bestRank = rank;
      }
      monthTopNode.set(
        month,
        bucket[0]
          ? { nodeId: bucket[0].nodeId, kind: bucket[0].kind, total: bucket[0].total }
          : null,
      );
    }

    // 选出最具代表性的 Top maxNodes 颗星体：优先保证每月前排明星入列，再按综合历史权重排序
    const allAccs = [...byNode.values()];
    allAccs.sort((a, b) => {
      const aStar = a.bestRank <= 3 ? 1 : 0;
      const bStar = b.bestRank <= 3 ? 1 : 0;
      if (aStar !== bStar) return bStar - aStar;
      const scoreA =
        Math.log1p(a.lifetimeTotal) * 0.7 +
        a.maxIntensity * 0.3 +
        Object.keys(a.months).length * 0.15;
      const scoreB =
        Math.log1p(b.lifetimeTotal) * 0.7 +
        b.maxIntensity * 0.3 +
        Object.keys(b.months).length * 0.15;
      return scoreB - scoreA || b.lifetimeTotal - a.lifetimeTotal || a.id.localeCompare(b.id);
    });

    const keptAccs = allAccs.slice(0, maxNodes);

    // 批量解析好友名称/UIN 与群名称
    const { peerNames, peerUins, groupNames } = await this.resolveDisplayMetadata(keptAccs);

    const nodes: StarOrbitNode[] = keptAccs.map((acc) => {
      const uin =
        acc.kind === 'group'
          ? acc.targetId
          : normalizeNumericUin(peerUins.get(acc.targetId) || acc.peerUin);
      const name =
        acc.kind === 'group'
          ? resolveGroupDisplayName(groupNames.get(acc.targetId), acc.targetId)
          : resolveContactDisplayName({
              names: [peerNames.get(acc.targetId)],
              uin,
              role: 'friend',
            });
      const lifetimeMetrics = computeMonthlyMetrics(
        acc.kind,
        acc.lifetimeTotal,
        acc.lifetimeSent,
        acc.lifetimeReceived,
        Object.keys(acc.months).length,
      );
      return {
        id: acc.id,
        kind: acc.kind,
        targetId: acc.targetId,
        uin,
        name,
        firstMonth: acc.firstMonth,
        lastMonth: acc.lastMonth,
        peakMonth: acc.peakMonth,
        peakTotal: acc.peakTotal,
        lifetimeTotal: acc.lifetimeTotal,
        lifetimeSent: acc.lifetimeSent,
        lifetimeReceived: acc.lifetimeReceived,
        lifetimeReciprocity: lifetimeMetrics.reciprocity,
        activeMonths: Object.keys(acc.months).length,
        seed: stableSeed(acc.id),
        months: acc.months,
      };
    });

    const nodeNameMap = new Map(nodes.map((node) => [node.id, node.name]));

    // 逐月构建快照摘要
    const seenEver = new Set<string>();
    const monthSummaries: StarOrbitMonthSummary[] = months.map((month) => {
      const bucket = monthBuckets.get(month) ?? [];
      let total = 0;
      let c2cMessages = 0;
      let groupMessages = 0;
      let activeFriends = 0;
      let activeGroups = 0;
      let newcomers = 0;

      for (const entry of bucket) {
        total += entry.total;
        if (entry.kind === 'c2c') {
          c2cMessages += entry.total;
          activeFriends++;
        } else {
          groupMessages += entry.total;
          activeGroups++;
        }
        if (!seenEver.has(entry.nodeId)) {
          seenEver.add(entry.nodeId);
          newcomers++;
        }
      }

      const top = monthTopNode.get(month);
      return {
        month,
        totalMessages: total,
        c2cMessages,
        groupMessages,
        activeNodes: bucket.length,
        activeFriends,
        activeGroups,
        newcomers,
        topNodeId: top?.nodeId ?? null,
        topNodeName: top ? (nodeNameMap.get(top.nodeId) ?? null) : null,
        topNodeKind: top?.kind ?? null,
        topNodeTotal: top?.total ?? 0,
      };
    });

    return {
      self,
      months,
      monthSummaries,
      nodes,
      totalConversations: byNode.size,
      totalMessages,
      cacheStatus,
      generatedAt: this.now(),
    };
  }

  private async resolveSelfIdentity(): Promise<{ uin: string; uid: string; name: string }> {
    const uin = normalizeNumericUin(String(this.session.context.uin ?? ''));
    const uid = this.session.selfUid ?? '';
    let name = '我';
    try {
      if (uid && typeof this.session.profileInfo?.profilesByUids === 'function') {
        const profiles = await this.session.profileInfo.profilesByUids([uid]);
        const nick = String(profiles[0]?.nick ?? '').trim();
        if (nick) name = nick;
      }
    } catch {
      /* 资料库缺失时回退「我」。 */
    }
    return { uin, uid, name };
  }

  private async resolveDisplayMetadata(
    accs: ReadonlyArray<{ kind: StarOrbitConversationKind; targetId: string; peerUin: string }>,
  ): Promise<{
    peerNames: Map<string, string>;
    peerUins: Map<string, string>;
    groupNames: Map<string, string>;
  }> {
    const peerNames = new Map<string, string>();
    const peerUins = new Map<string, string>();
    const groupNames = new Map<string, string>();

    const peerUids = accs.filter((a) => a.kind === 'c2c').map((a) => a.targetId);
    const groupCodes = accs.filter((a) => a.kind === 'group').map((a) => a.targetId);

    if (peerUids.length > 0) {
      const peerSet = new Set(peerUids);
      // 1. ProfileInfo 批量读取备注与昵称（备注优先于昵称）
      if (typeof this.session.profileInfo?.profilesByUids === 'function') {
        try {
          const profiles = await this.session.profileInfo.profilesByUids(peerUids);
          for (const profile of profiles) {
            const label = String(profile.remark ?? '').trim() || String(profile.nick ?? '').trim();
            if (label) peerNames.set(profile.uid, label);
            const uin = normalizeNumericUin(String(profile.uin ?? ''));
            if (uin) peerUins.set(profile.uid, uin);
          }
        } catch {
          /* 资料库不可用时降级查好友名册与 UidMap。 */
        }
      }

      // 2. 好友名册补充 UIN
      if (
        peerUids.some((uid) => !peerUins.has(uid)) &&
        typeof this.session.buddies?.listBuddies === 'function'
      ) {
        try {
          const buddies = await this.session.buddies.listBuddies();
          for (const buddy of buddies) {
            if (!peerSet.has(buddy.uid)) continue;
            const uin = normalizeNumericUin(String(buddy.uin ?? ''));
            if (uin && !peerUins.has(buddy.uid)) peerUins.set(buddy.uid, uin);
          }
        } catch {
          /* ignore */
        }
      }

      // 3. UidMap 补充 UIN
      for (const uid of peerUids) {
        if (!peerUins.has(uid)) {
          try {
            const mapped = this.session.uidMap?.uinByUid?.(uid);
            const uin = normalizeNumericUin(mapped != null ? String(mapped) : '');
            if (uin) peerUins.set(uid, uin);
          } catch {
            /* ignore */
          }
        }
      }
    }

    if (groupCodes.length > 0) {
      const numericCodes = groupCodes.filter((code) => /^\d+$/.test(code));
      try {
        if (
          numericCodes.length > 0 &&
          typeof this.session.groupDetail?.detailsByGroupCodes === 'function'
        ) {
          const details = await this.session.groupDetail.detailsByGroupCodes(
            numericCodes.map((code) => BigInt(code)),
          );
          for (const detail of details) {
            const code = String(detail.groupCode);
            const name =
              String((detail as { remarkName?: string }).remarkName ?? '').trim() ||
              String(detail.groupName ?? '').trim();
            if (name) groupNames.set(code, name);
          }
        } else if (typeof this.session.groupDetail?.listAll === 'function') {
          const details = await this.session.groupDetail.listAll(2000, 0);
          for (const detail of details) {
            const code = String(detail.groupCode);
            const name =
              String((detail as { remarkName?: string }).remarkName ?? '').trim() ||
              String(detail.groupName ?? '').trim();
            if (name) groupNames.set(code, name);
          }
        }
      } catch {
        /* 群资料缺失时使用群号兜底。 */
      }
    }

    return { peerNames, peerUins, groupNames };
  }

  /**
   * 查询任意星体（好友/群聊）在指定自然月的当月高频词与代表性消息。
   */
  async getNodeMonthDetail(request: StarOrbitNodeDetailRequest): Promise<StarOrbitNodeMonthDetail> {
    const { startTime, endTime } = beijingMonthUnixRange(request.month);
    const keywordLimit = Math.max(4, Math.min(32, Math.floor(request.keywordLimit ?? 16)));
    const sampleLimit = Math.max(1, Math.min(16, Math.floor(request.sampleLimit ?? 8)));
    const selfUin = BigInt(Number(this.session.context.uin) || 0);
    const selfUid = this.session.selfUid ?? '';

    const rawMessages = await this.readMonthRawMessages(request.kind, request.targetId, {
      startTime,
      endTime,
      limit: 600,
    });

    // 解析展示名与 UIN
    const meta = await this.resolveDisplayMetadata([
      { kind: request.kind, targetId: request.targetId, peerUin: '' },
    ]);
    const uin =
      request.kind === 'group'
        ? request.targetId
        : normalizeNumericUin(
            meta.peerUins.get(request.targetId) ||
              String((rawMessages[0] as C2cMsg | undefined)?.targetUin ?? ''),
          );
    const name =
      request.kind === 'group'
        ? resolveGroupDisplayName(meta.groupNames.get(request.targetId), request.targetId)
        : resolveContactDisplayName({
            names: [meta.peerNames.get(request.targetId)],
            uin,
            role: 'friend',
          });

    // 提取当月高频词文本
    const keywordTexts: string[] = [];
    for (const msg of rawMessages) {
      const text = extractTextForKeywords(msg.elements);
      if (text) keywordTexts.push(text);
    }
    const keywords = extractTopKeywords(keywordTexts, keywordLimit);

    // 挑选代表性消息：按时间均匀覆盖、优先信息量充足的正文消息
    const groupSenderNames = new Map<string, string>();
    if (request.kind === 'group' && /^\d+$/.test(request.targetId)) {
      const senderUids = [...new Set(rawMessages.map((m) => m.senderUid).filter(Boolean))].slice(
        0,
        40,
      );
      if (
        senderUids.length > 0 &&
        typeof this.session.groupMembers?.getMembersByUids === 'function'
      ) {
        try {
          const members = await this.session.groupMembers.getMembersByUids(
            BigInt(request.targetId),
            senderUids,
          );
          for (const member of members) {
            const label = String(member.card ?? '').trim() || String(member.nick ?? '').trim();
            if (label) groupSenderNames.set(member.uid, label);
          }
        } catch {
          /* ignore */
        }
      }
    }

    const candidates: StarOrbitSampleMessage[] = [];
    for (const msg of rawMessages) {
      const plain = summarizeElementsPreview(msg.elements);
      const previewText = truncatePreview(plain || '[消息]', 108);
      if (!previewText || previewText === '[消息]') continue;
      const mine = isSelfMessage(msg, selfUid, selfUin);
      const senderName = mine
        ? '我'
        : request.kind === 'c2c'
          ? name
          : resolveContactDisplayName({
              names: [groupSenderNames.get(msg.senderUid)],
              uin: msg.senderUin > 0n ? String(msg.senderUin) : '',
              role: 'group-member',
            });
      candidates.push({
        msgId: String(msg.msgId),
        msgSeq: String(msg.msgSeq),
        sendTime: Number(msg.sendTime),
        senderUid: msg.senderUid,
        senderName,
        isMine: mine,
        previewText,
      });
    }

    const samples = pickRepresentativeSamples(candidates, sampleLimit);

    // 从缓存中读取该会话的当月与前后月统计（若缓存未建则直接用样本统计兜底）
    const store = this.getStore();
    const cachedRows = store
      .readAll()
      .filter((row) => row.kind === request.kind && row.targetId === request.targetId)
      .sort((a, b) => a.month.localeCompare(b.month));
    const idx = cachedRows.findIndex((row) => row.month === request.month);
    const currentRow = idx >= 0 ? cachedRows[idx]! : null;
    const prevRow = idx > 0 ? cachedRows[idx - 1]! : null;
    const nextRow = idx >= 0 && idx < cachedRows.length - 1 ? cachedRows[idx + 1]! : null;

    let total = currentRow?.total ?? rawMessages.length;
    let sent = currentRow?.sent ?? 0;
    let received = currentRow?.received ?? 0;
    let activeDays = currentRow?.activeDays ?? 0;
    if (!currentRow && rawMessages.length > 0) {
      const daySet = new Set<string>();
      for (const msg of rawMessages) {
        if (isSelfMessage(msg, selfUid, selfUin)) sent++;
        else received++;
        const day = new Date((Number(msg.sendTime) + 28800) * 1000).toISOString().slice(0, 10);
        daySet.add(day);
      }
      total = rawMessages.length;
      activeDays = daySet.size;
    }
    const { reciprocity } = computeMonthlyMetrics(request.kind, total, sent, received, activeDays);

    return {
      kind: request.kind,
      targetId: request.targetId,
      month: request.month,
      name,
      uin,
      stats: {
        total,
        sent,
        received,
        reciprocity,
        activeDays,
        prevMonth: prevRow?.month ?? null,
        prevMonthTotal: prevRow?.total ?? 0,
        nextMonth: nextRow?.month ?? null,
        nextMonthTotal: nextRow?.total ?? 0,
      },
      keywords,
      samples,
      sampledMessages: rawMessages.length,
    };
  }

  /** 读取单会话指定自然月的原始解码消息（供高频词分析与只读预览共用）。 */
  async readMonthRawMessages(
    kind: StarOrbitConversationKind,
    targetId: string,
    opts: { startTime: number; endTime: number; limit?: number },
  ): Promise<Array<C2cMsg | GroupMsg>> {
    if (kind === 'c2c') {
      const sortNo = this.session.uidMap?.sortNoByUid?.(targetId);
      const part = sortNo != null ? { sortNo } : { uid: targetId };
      return this.session.c2cMsgs.monthMessages(part, opts);
    }
    return this.session.groupMsgs.monthMessages(targetId, opts);
  }

  dispose(): void {
    this.store?.close();
    this.store = null;
    this.inFlightOverview = null;
  }
}

/**
 * 从候选消息中挑出分布均匀、信息量足、兼顾双方的代表性消息（按时间正序输出）。
 */
function pickRepresentativeSamples(
  candidates: readonly StarOrbitSampleMessage[],
  limit: number,
): StarOrbitSampleMessage[] {
  if (candidates.length <= limit) {
    return [...candidates].sort((a, b) => a.sendTime - b.sendTime);
  }
  // 优先过滤纯短拟声词/占位符，保留有可读正文的记录
  const substantive = candidates.filter(
    (item) => item.previewText.length >= 4 && !/^\[[^\]]+\]$/.test(item.previewText),
  );
  const pool = substantive.length >= limit ? substantive : candidates;
  const chronological = [...pool].sort((a, b) => a.sendTime - b.sendTime);
  const picked: StarOrbitSampleMessage[] = [];
  const step = chronological.length / limit;
  for (let i = 0; i < limit; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    // 在每个时间分片里挑文本长度适中（12~72 字优先）的代表句
    let best = chronological[start]!;
    let bestScore = -1;
    for (let j = start; j < end && j < chronological.length; j++) {
      const item = chronological[j]!;
      const len = item.previewText.length;
      const lenScore = len >= 10 && len <= 72 ? 2 : len >= 4 ? 1 : 0.3;
      const nonBracketBonus = item.previewText.startsWith('[') ? 0 : 0.6;
      const score = lenScore + nonBracketBonus;
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    picked.push(best);
  }
  return picked;
}
