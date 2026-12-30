/**
 * OnlineStatusService — fetch and format user online status.
 */

import { readFileSync } from 'node:fs';
import {
  OptionalOnlineRead,
  OptionalReadCooldown,
  stopOptionalOnlineRead,
} from './optional_online_read';
import type { AccountSession } from '@weq/account';
import type { OnlineStatusData } from '@weq/db';
import type { NtHelperBinding } from '@weq/native';
import type { Platform } from '@weq/platform';
import {
  BATTERY_STATUS,
  GetContactOnlineStatus,
  GetContactOnlineStatusList,
  GetUserOnlineStatus,
  GetUserStep,
  SetDiyOnlineStatus,
  SetOnlineStatus,
  WEATHER_STATUS,
  type ContactOnlineStatusListItem,
  type SetOnlineStatusParams,
  type UserOnlineStatus,
} from '@weqbot/protocol';
import { writeFileAtomicSync } from '../common/atomic_write';
import {
  AutoOnlineCircuitOpenError,
  runWithOnlineRequestOrigin,
  type OnlineRequestOrigin,
} from '../common/auto_online_circuit_breaker';
import type { AutoOnlineCooldownStore } from '../common/auto_online_cooldown';
import {
  fallbackOnlineStatusCatalog,
  loadAccountOnlineStatusCatalog,
  type OnlineStatusCatalog,
  type OnlineStatusCatalogEntry,
} from './online_status_catalog';

/** 启动自动预拉批量在线状态的默认冷却时长（15 分钟）。 */
const DEFAULT_ONLINE_STATUS_PRIME_COOLDOWN_MS = 15 * 60 * 1000;
const ONLINE_STATUS_PRIME_TASK = 'online-status-prime';

export interface OnlineStatusServiceOptions {
  cacheFilePath?: string;
  cooldownStore?: AutoOnlineCooldownStore;
  primeCooldownMs?: number;
}

/** 在线写操作 / 实时查询需要的最小原生面。 */
export interface OnlineStatusOnlineDeps {
  nt: Pick<NtHelperBinding, 'sendOidbPacket' | 'sendPacket'>;
  resolvePid: () => number;
}

export enum OnlineType {
  ONLINE = 10,
  Q_ME = 60,
  AWAY = 30,
  BUSY = 50,
  DND = 70, // Do Not Disturb
  INVISIBLE = 40,
  OFFLINE = 0,
}

export const ONLINE_TYPE_NAMES: Record<number, string> = {
  [OnlineType.ONLINE]: '在线',
  [OnlineType.Q_ME]: 'Q我吧',
  [OnlineType.AWAY]: '离开',
  [OnlineType.BUSY]: '忙碌',
  [OnlineType.DND]: '勿扰',
  [OnlineType.INVISIBLE]: '隐身',
  [OnlineType.OFFLINE]: '离线',
};

export interface FormattedOnlineStatus {
  uid: string;
  uin: string;
  type: number;
  typeName: string;
  subType: number;
  subTypeName: string;
  /** 扩展状态图标文件名（`weq-asset://onlinestatus/<file>`）；无图标时省略。 */
  subTypeIcon?: string;
  /** 含天气 / 电量 / 步数详情的扩展状态文案；普通扩展或自定义状态省略。 */
  statusDetail?: string;
  displayStatus: string; // The combination for UI
  customStatus?: { faceId: number; text: string; faceType: number };
  weather?: NonNullable<OnlineStatusData['weather']>;
  battery?: NonNullable<OnlineStatusData['battery']>;
  steps?: { count: number; wording: string };
}

export type OnlineStatusSource = 'database' | 'protocol';

export interface OnlineStatusOverviewEntry {
  uid: string;
  /** 原始 QQ 账号，仅数据库回退记录会带上。 */
  uin?: string;
  status: number;
  statusLabel: string;
  /** 在线状态文案（如「手机在线」「电脑在线」「离开」）。 */
  statusText?: string;
  /** 状态更新时间（Unix 秒）。 */
  statusUpdatedAt?: number;
  /** 最后在线/活跃时间（Unix 秒）。 */
  lastOnlineAt?: number;
  /** 仅协议来源能判断；数据库回退省略。 */
  sameScreenOnline?: boolean;
  customStatus?: { faceId: number; text: string; faceType: number };
}

export interface OnlineStatusOverview {
  source: OnlineStatusSource;
  /** 协议查询时间（毫秒时间戳）；数据库回退省略。 */
  queriedAt?: number;
  entries: OnlineStatusOverviewEntry[];
}

export interface ContactOnlineStatusMeta {
  sameScreenOnline: boolean;
  statusUpdatedAt?: number;
  lastOnlineAt?: number;
  /** 协议查询时间（毫秒时间戳）。 */
  queriedAt: number;
}

interface OnlineStatusListSnapshot {
  generation?: number;
  uid: string;
  pid: number;
  queriedAt: number;
  entries: OnlineStatusOverviewEntry[];
  byUid?: Map<string, OnlineStatusOverviewEntry>;
}

interface PersistedOnlineStatusSnapshot {
  version: 1;
  uin: string;
  pid: number;
  fetchedAt: number;
  items: OnlineStatusOverviewEntry[];
}

function parsePersistedSnapshot(
  raw: string,
  expectedUin: string,
  expectedPid: number,
): { fetchedAt: number; entries: OnlineStatusOverviewEntry[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || record.uin !== expectedUin || record.pid !== expectedPid) return null;
  if (
    typeof record.fetchedAt !== 'number' ||
    !Number.isFinite(record.fetchedAt) ||
    record.fetchedAt <= 0
  ) {
    return null;
  }
  if (!Array.isArray(record.items)) return null;
  const entries: OnlineStatusOverviewEntry[] = [];
  for (const item of record.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawEntry = item as Record<string, unknown>;
    if (
      typeof rawEntry.uid !== 'string' ||
      rawEntry.uid.length === 0 ||
      typeof rawEntry.status !== 'number' ||
      !Number.isFinite(rawEntry.status) ||
      typeof rawEntry.statusLabel !== 'string'
    ) {
      continue;
    }
    const entry: OnlineStatusOverviewEntry = {
      uid: rawEntry.uid,
      status: rawEntry.status,
      statusLabel: rawEntry.statusLabel,
    };
    if (typeof rawEntry.uin === 'string' && rawEntry.uin) entry.uin = rawEntry.uin;
    if (typeof rawEntry.statusText === 'string' && rawEntry.statusText)
      entry.statusText = rawEntry.statusText;
    if (typeof rawEntry.statusUpdatedAt === 'number' && Number.isFinite(rawEntry.statusUpdatedAt))
      entry.statusUpdatedAt = rawEntry.statusUpdatedAt;
    if (typeof rawEntry.lastOnlineAt === 'number' && Number.isFinite(rawEntry.lastOnlineAt))
      entry.lastOnlineAt = rawEntry.lastOnlineAt;
    if (typeof rawEntry.sameScreenOnline === 'boolean')
      entry.sameScreenOnline = rawEntry.sameScreenOnline;
    if (
      rawEntry.customStatus &&
      typeof rawEntry.customStatus === 'object' &&
      !Array.isArray(rawEntry.customStatus)
    ) {
      const custom = rawEntry.customStatus as Record<string, unknown>;
      if (
        typeof custom.faceId === 'number' &&
        typeof custom.text === 'string' &&
        typeof custom.faceType === 'number'
      ) {
        entry.customStatus = {
          faceId: custom.faceId,
          text: custom.text,
          faceType: custom.faceType,
        };
      }
    }
    entries.push(entry);
  }
  return { fetchedAt: record.fetchedAt, entries };
}

const STEPS_STATUS = 2017;
/** 好友自定义在线状态文案补查缓存时长（15 分钟），避免频繁触发 0x116c_1 签名查询。 */
const PEER_DETAIL_CACHE_TTL_MS = 15 * 60_000;
/** 单次瞬时查询失败时的较短负缓存（2 分钟），避免短暂超时遮蔽状态 15 分钟。 */
const PEER_DETAIL_ERROR_CACHE_TTL_MS = 2 * 60_000;

type OnlineStatusRecord = OnlineStatusData & { source: OnlineStatusSource };

function statusLabelFor(status: number): string {
  if (status === 20 || status === OnlineType.OFFLINE) return ONLINE_TYPE_NAMES[OnlineType.OFFLINE]!;
  return ONLINE_TYPE_NAMES[status] || '未知';
}

function overviewEntryFromProtocol(item: ContactOnlineStatusListItem): OnlineStatusOverviewEntry {
  const entry: OnlineStatusOverviewEntry = {
    uid: item.uid,
    status: item.status,
    statusLabel: statusLabelFor(item.status),
    sameScreenOnline: item.sameScreenOnline,
  };
  if (item.statusText) entry.statusText = item.statusText;
  if (item.statusUpdatedAt) entry.statusUpdatedAt = item.statusUpdatedAt;
  if (item.lastOnlineAt) entry.lastOnlineAt = item.lastOnlineAt;
  if (item.customStatus) entry.customStatus = item.customStatus;
  return entry;
}

function overviewEntryFromDatabase(row: OnlineStatusData): OnlineStatusOverviewEntry {
  const status = row.type === 11 ? OnlineType.ONLINE : row.type;
  const entry: OnlineStatusOverviewEntry = {
    uid: row.uid,
    status,
    statusLabel: statusLabelFor(status),
  };
  if (row.uin) entry.uin = row.uin;
  if (row.statusName) entry.statusText = row.statusName;
  if (row.customStatus) entry.customStatus = row.customStatus;
  return entry;
}

function formatWeather(weather: NonNullable<OnlineStatusData['weather']>): string {
  const parts: string[] = [];
  const condition = weather.condition.trim();
  if (condition) parts.push(condition);
  const location = [weather.city.trim(), weather.district.trim()].filter(Boolean).join('');
  if (location) parts.push(location);
  if (Number.isFinite(weather.temperature)) parts.push(`${weather.temperature}°C`);
  return parts.join(' ');
}

function formatBattery(battery: NonNullable<OnlineStatusData['battery']>): string {
  return `${battery.percent}%${battery.charging ? '（充电中）' : ''}`;
}

function statusKey(status: OnlineStatusData | null): string {
  if (!status) return '';
  const subType = status.type === OnlineType.ONLINE ? status.subType : 0;
  const custom = subType === 2000 ? status.customStatus : undefined;
  return JSON.stringify([status.type, subType, custom?.text, custom?.faceId, custom?.faceType]);
}

function matchesStatus(actual: OnlineStatusData | null, expected: SetOnlineStatusParams): boolean {
  if (!actual || actual.type !== expected.status) return false;
  const subType = actual.type === OnlineType.ONLINE ? actual.subType : 0;
  if (subType !== (expected.extStatus ?? 0)) return false;
  const { custom } = expected;
  if (!custom) return subType !== 2000;
  return (
    actual.customStatus?.text === custom.wording &&
    actual.customStatus.faceId === custom.faceId &&
    actual.customStatus.faceType === custom.faceType
  );
}

// QQ 的空自定义状态有时只有分隔符、对象占位符或不可见字符。
function statusText(value?: string) {
  const text = value?.replace(/[\u200b\ufeff\ufffc]/gu, '').trim() ?? '';
  return /^(?:在线\s*)?[-—·|]+$/u.test(text) ? '' : text;
}

export class OnlineStatusService {
  private readonly statusCooldown: OptionalReadCooldown;
  private readonly liveReads: OptionalOnlineRead<UserOnlineStatus | null>;
  private readonly detailReads: OptionalOnlineRead<OnlineStatusData['customStatus']>;
  private readonly stepReads: OptionalOnlineRead<{ count: number; wording: string } | undefined>;
  /** 仅记录瞬时空结果或瞬时错误的短期负缓存截止时间；正向缓存、并发去重与冷却均交由 detailReads 单一承载。 */
  private readonly detailMissUntil = new Map<string, number>();

  private rememberDetailMiss(key: string, now: number): void {
    if (this.detailMissUntil.size >= 64 && !this.detailMissUntil.has(key)) {
      for (const [id, until] of this.detailMissUntil) {
        if (until <= now) this.detailMissUntil.delete(id);
      }
      if (this.detailMissUntil.size >= 64) {
        const oldest = this.detailMissUntil.keys().next().value;
        if (oldest !== undefined) this.detailMissUntil.delete(oldest);
      }
    }
    this.detailMissUntil.set(key, now + PEER_DETAIL_ERROR_CACHE_TTL_MS);
  }

  private async missingPeerDetail(uid: string) {
    const pid = this.onlinePid();
    if (!this.online || !pid || !this.selfPresence?.isOnline() || !uid) return;
    const generation = this.selfPresence.generation?.();
    // 若同一轮在线总览正在返回，先用已有查询的结果，避免每个头像各自补查。
    const pending = this.currentRefresh();
    if (pending) {
      await pending.promise.catch(() => undefined);
      if (
        !this.selfPresence.isOnline() ||
        this.onlinePid() !== pid ||
        this.selfPresence.generation?.() !== generation
      )
        return;
    }
    const now = Date.now();
    const snapshot = this.validListSnapshot();
    if (snapshot && now >= snapshot.queriedAt && now - snapshot.queriedAt < 60_000) {
      // 同一轮可能有多张资料卡。仅在需要补查时索引一次，保留首条匹配的语义。
      if (!snapshot.byUid) {
        snapshot.byUid = new Map();
        for (const item of snapshot.entries)
          if (!snapshot.byUid.has(item.uid)) snapshot.byUid.set(item.uid, item);
      }
      const row = snapshot.byUid.get(uid);
      if (row?.status === OnlineType.ONLINE && statusText(row.customStatus?.text))
        return row.customStatus;
    }
    const key = `${generation}:${pid}:${uid}`;
    const missUntil = this.detailMissUntil.get(key);
    if (missUntil !== undefined) {
      if (now < missUntil) return undefined;
      this.detailMissUntil.delete(key);
    }
    const { nt } = this.online;
    try {
      const value = await this.detailReads.read(
        key,
        async () => {
          const peer = await GetContactOnlineStatus.invoke(nt, pid, uid);
          return peer?.uid === uid && peer.status === 10 && peer.extStatus === 2000
            ? peer.customStatus
            : undefined;
        },
        () =>
          this.onlinePid() === pid &&
          this.selfPresence?.isOnline() === true &&
          this.selfPresence.generation?.() === generation,
      );
      if (value === undefined) this.rememberDetailMiss(key, Date.now());
      else this.detailMissUntil.delete(key);
      return value;
    } catch (error) {
      if (!stopOptionalOnlineRead(error)) {
        this.rememberDetailMiss(key, Date.now());
      }
      return undefined;
    }
  }

  private confirmedSelf?: {
    generation?: number;
    pid: number;
    status: OnlineStatusRecord;
    previousLocal: string;
  };
  private readbackRevision = 0;
  private listSnapshot?: OnlineStatusListSnapshot;
  private diskGeneration?: number;
  private readonly listReads: OptionalOnlineRead<OnlineStatusOverviewEntry[]>;
  private listRefresh?: {
    generation?: number;
    uid: string;
    pid: number;
    origin: OnlineRequestOrigin;
    promise: Promise<OnlineStatusOverviewEntry[]>;
  };
  private readonly cacheFilePath?: string;
  private readonly cooldownStore?: AutoOnlineCooldownStore;
  private readonly primeCooldownMs: number;

  constructor(
    private readonly session: {
      misc: Pick<AccountSession['misc'], 'getUserOnlineStatus'> & {
        listUserOnlineStatuses?: () => Promise<OnlineStatusData[]>;
      };
    },
    private readonly online?: OnlineStatusOnlineDeps,
    private readonly selfPresence?: {
      uid: string;
      uin: string;
      isOnline: () => boolean;
      generation?: () => number;
    },
    private readonly platform?: Pick<Platform, 'ntDataDir'>,
    options?: OnlineStatusServiceOptions,
  ) {
    this.cacheFilePath = options?.cacheFilePath;
    this.cooldownStore = options?.cooldownStore;
    this.primeCooldownMs =
      options?.primeCooldownMs !== undefined &&
      Number.isFinite(options.primeCooldownMs) &&
      options.primeCooldownMs >= 0
        ? Math.floor(options.primeCooldownMs)
        : DEFAULT_ONLINE_STATUS_PRIME_COOLDOWN_MS;
    const resolvePid = () => this.onlinePid();
    this.statusCooldown = new OptionalReadCooldown(selfPresence?.uin, 'online-status', resolvePid);
    this.liveReads = new OptionalOnlineRead(0, this.statusCooldown);
    this.detailReads = new OptionalOnlineRead(PEER_DETAIL_CACHE_TTL_MS, this.statusCooldown, {
      maxEntries: 64,
    });
    this.listReads = new OptionalOnlineRead(0, this.statusCooldown);
    this.stepReads = new OptionalOnlineRead(
      60_000,
      new OptionalReadCooldown(selfPresence?.uin, 'steps', resolvePid),
    );
  }

  private requireOnline(): OnlineStatusOnlineDeps {
    if (!this.online) throw new Error('该账号当前不在线，无法执行在线状态操作。');
    return this.online;
  }

  editableStatuses(): Array<{ value: number; label: string }> {
    return Object.entries(ONLINE_TYPE_NAMES)
      .filter(([value]) => Number(value) !== OnlineType.OFFLINE)
      .map(([value, label]) => ({ value: Number(value), label }));
  }

  private catalogPromise?: Promise<OnlineStatusCatalog>;

  /** 本账号的扩展状态目录：优先读 QQ 本机配置，缺失时用随包回退。 */
  private catalog(): Promise<OnlineStatusCatalog> {
    if (!this.catalogPromise) {
      const session = this.session as { context?: { uin?: string } };
      const uin = session.context?.uin || this.selfPresence?.uin;
      this.catalogPromise = loadAccountOnlineStatusCatalog(this.platform, uin).catch(() =>
        fallbackOnlineStatusCatalog(),
      );
    }
    return this.catalogPromise;
  }

  /** 设置编辑器用的扩展状态列表（含图标文件名）。 */
  async editableExtendedStatuses(): Promise<
    Array<{ value: number; label: string; icon?: string }>
  > {
    const catalog = await this.catalog();
    return catalog.entries.map((entry: OnlineStatusCatalogEntry) => ({
      value: entry.id,
      label: entry.title,
      ...(entry.iconFile ? { icon: entry.iconFile } : {}),
    }));
  }

  /** 某个图标文件名对应的配置 URL；找不到返回空串。 */
  async iconUrlFor(filename: string): Promise<string> {
    const catalog = await this.catalog();
    return catalog.byIconFile.get(filename)?.icon ?? '';
  }

  /**
   * Get formatted online status for a user.
   * Pass `{ localOnly: true }` for bulk list rendering to avoid N+1 `0x116c_1` online queries.
   */
  async getOnlineStatus(
    uid: string,
    options?: { localOnly?: boolean },
  ): Promise<FormattedOnlineStatus | null> {
    const self = uid === this.selfPresence?.uid ? this.selfPresence : undefined;
    let raw: OnlineStatusRecord | null;
    try {
      const local = await this.session.misc.getUserOnlineStatus(uid);
      raw = local ? { ...local, source: 'database' } : null;
    } catch (error) {
      if (
        !self ||
        !this.confirmedSelf ||
        this.onlinePid() !== this.confirmedSelf.pid ||
        this.confirmedSelf.generation !== self.generation?.()
      )
        throw error;
      raw = null;
    }
    // 本人下线后 misc.db 仍会保留上次状态，不能用它覆盖账号监测的当前结论。
    if (self && !self.isOnline()) {
      this.confirmedSelf = undefined;
      const typeName = ONLINE_TYPE_NAMES[OnlineType.OFFLINE]!;
      return {
        uid,
        uin: self.uin,
        type: OnlineType.OFFLINE,
        typeName,
        subType: 0,
        subTypeName: '',
        displayStatus: typeName,
      };
    }
    const confirmed = this.confirmedSelf;
    if (self && confirmed) {
      if (
        this.onlinePid() === confirmed.pid &&
        self.generation?.() === confirmed.generation &&
        (!raw || statusKey(raw) === confirmed.previousLocal)
      ) {
        raw = confirmed.status;
      } else {
        // QQ 本地记录已同步或发生了另一次变化，重新以本地数据为准。
        this.confirmedSelf = undefined;
      }
    }
    if (!raw) return null;

    if (raw.type === 11) raw = { ...raw, type: OnlineType.ONLINE };
    const typeName = ONLINE_TYPE_NAMES[raw.type] || '未知';
    let subTypeName = '';
    let subTypeIcon: string | undefined;

    // As per requirement, only parse subtype for type 10 (ONLINE)
    if (raw.type === OnlineType.ONLINE) {
      const entry = (await this.catalog()).byId.get(raw.subType);
      subTypeName = entry?.title || '';
      if (entry?.iconFile) subTypeIcon = entry.iconFile;
    }

    const isCustom = raw.type === OnlineType.ONLINE && raw.subType === 2000;
    let customStatus = isCustom ? raw.customStatus : undefined;
    const name = statusText(raw.statusName);
    if (isCustom) {
      // 本地字段可能只有“在线 - 正文”，仅分隔符和占位符不算有效正文。
      const local = name === typeName ? '' : statusText(name.replace(/^在线\s*[-—·|]+\s*/u, ''));
      if (
        !options?.localOnly &&
        !self &&
        raw.uid === uid &&
        !statusText(customStatus?.text) &&
        !local
      ) {
        const detail = await this.missingPeerDetail(uid);
        if (detail && statusText(detail.text)) customStatus = detail;
      }
      const text = statusText(customStatus?.text) || local;
      if (customStatus || text)
        customStatus = {
          faceId: customStatus?.faceId ?? 0,
          faceType: customStatus?.faceType ?? 0,
          text,
        };
    }
    let statusDetail: string | undefined;
    let weather: FormattedOnlineStatus['weather'];
    let battery: FormattedOnlineStatus['battery'];
    let steps: FormattedOnlineStatus['steps'];
    if (raw.type === OnlineType.ONLINE && raw.subType === WEATHER_STATUS && raw.weather) {
      weather = raw.weather;
      const text = formatWeather(weather);
      if (text) statusDetail = subTypeName ? `${subTypeName} ${text}` : text;
    } else if (raw.type === OnlineType.ONLINE && raw.subType === BATTERY_STATUS && raw.battery) {
      battery = raw.battery;
      statusDetail = subTypeName
        ? `${subTypeName} ${formatBattery(battery)}`
        : formatBattery(battery);
    } else if (
      raw.type === OnlineType.ONLINE &&
      raw.subType === STEPS_STATUS &&
      raw.source === 'protocol' &&
      !options?.localOnly
    ) {
      // 仅协议读回的今日步数补查步数；数据库缓存的今日步数保持本地结果，不再发包。
      steps = await this.fetchSteps(raw.uin);
      if (steps)
        statusDetail =
          steps.wording || (subTypeName ? `${subTypeName} ${steps.count}步` : `${steps.count}步`);
    }
    const detail = statusDetail || subTypeName || customStatus?.text;
    const displayStatus = detail
      ? `${typeName} - ${detail}`
      : isCustom
        ? typeName
        : name || typeName;

    return {
      uid: raw.uid,
      uin: raw.uin,
      type: raw.type,
      typeName,
      subType: raw.subType,
      subTypeName,
      ...(subTypeIcon ? { subTypeIcon } : {}),
      ...(statusDetail ? { statusDetail } : {}),
      displayStatus,
      customStatus,
      ...(weather ? { weather } : {}),
      ...(battery ? { battery } : {}),
      ...(steps ? { steps } : {}),
    };
  }

  private validListSnapshot(): OnlineStatusListSnapshot | undefined {
    const snapshot = this.listSnapshot;
    const self = this.selfPresence;
    if (!snapshot || !self?.uid || !self.isOnline() || snapshot.uid !== self.uid) return undefined;
    return this.onlinePid() === snapshot.pid && snapshot.generation === self.generation?.()
      ? snapshot
      : undefined;
  }

  private protocolOverview(): OnlineStatusOverview | null {
    const snapshot = this.validListSnapshot();
    if (!snapshot) return null;
    return {
      source: 'protocol',
      queriedAt: snapshot.queriedAt,
      entries: snapshot.entries,
    };
  }

  private readDiskSnapshot(
    uin: string,
    pid: number,
    now: number,
  ): { fetchedAt: number; entries: OnlineStatusOverviewEntry[] } | null {
    if (!this.cacheFilePath || !uin || this.primeCooldownMs <= 0) return null;
    try {
      const raw = readFileSync(this.cacheFilePath, 'utf-8');
      const parsed = parsePersistedSnapshot(raw, uin, pid);
      if (!parsed) return null;
      if (parsed.fetchedAt > now || now - parsed.fetchedAt >= this.primeCooldownMs) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private writeDiskSnapshot(
    uin: string,
    pid: number,
    fetchedAt: number,
    items: OnlineStatusOverviewEntry[],
  ): void {
    if (!this.cacheFilePath || !uin) return;
    const payload: PersistedOnlineStatusSnapshot = {
      version: 1,
      uin,
      pid,
      fetchedAt,
      items,
    };
    try {
      writeFileAtomicSync(this.cacheFilePath, JSON.stringify(payload));
    } catch {
      // 快照落盘失败不影响内存态与正常查询。
    }
  }

  /** 账号上线（凭据登记完成）时触发一次；不轮询，同 pid 冷却期内复用内存/磁盘快照。 */
  async primeOnlineStatusList(): Promise<void> {
    const self = this.selfPresence;
    const pid = this.onlinePid();
    if (!this.online || !self?.uid || !self.isOnline() || pid === undefined) return;

    const now = Date.now();
    const generation = self.generation?.();
    // 1. 内存或磁盘存在同 pid 且未过冷却期的快照，直接回填内存并返回（0 次 0x116D_1）。
    const mem = this.validListSnapshot();
    if (
      mem &&
      mem.pid === pid &&
      this.primeCooldownMs > 0 &&
      mem.queriedAt <= now &&
      now - mem.queriedAt < this.primeCooldownMs
    ) {
      return;
    }
    // 磁盘快照用于跨启动复用。同一服务已观测到离线重登时，不能把旧快照归入新一轮。
    const disk =
      this.diskGeneration === undefined || this.diskGeneration === generation
        ? this.readDiskSnapshot(self.uin, pid, now)
        : null;
    this.diskGeneration ??= generation;
    if (disk) {
      this.listSnapshot = {
        uid: self.uid,
        generation,
        pid,
        queriedAt: disk.fetchedAt,
        entries: disk.entries,
      };
      return;
    }

    // 2. 同 pid 仍在冷却期时直接跳过。
    if (this.cooldownStore?.isCoolingDown(pid, ONLINE_STATUS_PRIME_TASK, this.primeCooldownMs)) {
      return;
    }

    // 3. 过期旧快照先丢弃，按 'auto' 来源拉取并落盘；熔断静默降级返回。
    this.listSnapshot = undefined;
    try {
      await runWithOnlineRequestOrigin('auto', () => this.refreshOnlineStatusListInternal('auto'));
      this.cooldownStore?.record(pid, ONLINE_STATUS_PRIME_TASK);
    } catch (error) {
      if (error instanceof AutoOnlineCircuitOpenError) return;
      throw error;
    }
  }

  /** 手动刷新不受自动任务冷却限制，仍遵守服务端明确给出的等待时间。 */
  async refreshOnlineStatusList(): Promise<OnlineStatusOverview> {
    return runWithOnlineRequestOrigin('user', () => this.refreshOnlineStatusListInternal('user'));
  }

  private async refreshOnlineStatusListInternal(
    origin: OnlineRequestOrigin,
  ): Promise<OnlineStatusOverview> {
    const { nt } = this.requireOnline();
    const self = this.selfPresence;
    const pid = this.onlinePid();
    if (!self?.uid || !self.isOnline() || pid === undefined) {
      throw new Error('该账号当前不在线，无法查询好友在线状态。');
    }
    const generation = self.generation?.();
    const uid = self.uid;
    const current = () =>
      self.isOnline() &&
      self.uid === uid &&
      this.onlinePid() === pid &&
      self.generation?.() === generation;
    const existing = this.currentRefresh();
    if (existing) {
      try {
        await existing.promise;
        const overview = this.protocolOverview();
        if (!overview) throw new Error('账号已下线，在线状态结果已失效。');
        return overview;
      } catch (error) {
        if (
          origin !== 'user' ||
          existing.origin !== 'auto' ||
          !(error instanceof AutoOnlineCircuitOpenError) ||
          !current()
        ) {
          throw error;
        }
        // 预热熔断后重新检查在途请求，让同时等待的手动刷新共用同一份结果。
        return this.refreshOnlineStatusListInternal(origin);
      }
    }
    let tracked: Promise<OnlineStatusOverviewEntry[]>;
    tracked = this.listReads
      .read(JSON.stringify([generation, pid, uid]), async () => {
        const items = await GetContactOnlineStatusList.invoke(nt, pid, uid);
        if (this.listRefresh?.promise !== tracked || !current()) {
          throw new Error('账号已下线，在线状态结果已丢弃。');
        }
        const fetchedAt = Date.now();
        const entries = items.map(overviewEntryFromProtocol);
        this.listSnapshot = { uid, pid, generation, queriedAt: fetchedAt, entries };
        this.diskGeneration = generation;
        this.writeDiskSnapshot(self.uin, pid, fetchedAt, entries);
        return entries;
      })
      .finally(() => {
        if (this.listRefresh?.promise === tracked) this.listRefresh = undefined;
      });
    this.listRefresh = { uid, pid, generation, origin, promise: tracked };
    await tracked;
    const overview = this.protocolOverview();
    if (!overview) throw new Error('账号已下线，在线状态结果已失效。');
    return overview;
  }

  private currentRefresh() {
    const pending = this.listRefresh;
    const self = this.selfPresence;
    return pending &&
      self?.isOnline() &&
      pending.uid === self.uid &&
      pending.generation === self.generation?.() &&
      pending.pid === this.onlinePid()
      ? pending
      : undefined;
  }

  /**
   * 好友在线状态总览：有有效协议快照用协议，否则整表回退 misc.db。
   * 两个来源不合并；数据库回退时同屏/时间字段保持缺失。
   */
  async getOnlineStatusOverview(): Promise<OnlineStatusOverview> {
    const pending = this.currentRefresh();
    if (pending) {
      try {
        await pending.promise;
      } catch {
        // 刷新失败时继续回退当前有效快照或本地库。
      }
    }
    const protocol = this.protocolOverview();
    if (protocol) return protocol;
    const rows = this.session.misc.listUserOnlineStatuses
      ? await this.session.misc.listUserOnlineStatuses()
      : [];
    const seen = new Set<string>();
    const entries: OnlineStatusOverviewEntry[] = [];
    for (const row of rows) {
      const uid = row.uid;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      entries.push(overviewEntryFromDatabase(row));
    }
    return { source: 'database', entries };
  }

  /** 单个好友的同屏在线 / 状态更新时间 / 查询时间；无有效协议记录时返回 null。 */
  async getContactOnlineStatusMeta(uid: string): Promise<ContactOnlineStatusMeta | null> {
    const pending = this.currentRefresh();
    if (pending) {
      try {
        await pending.promise;
      } catch {
        // 忽略在途刷新失败，按当前有效快照判断。
      }
    }
    const snapshot = this.validListSnapshot();
    if (!snapshot) return null;
    const item = snapshot.entries.find((entry) => entry.uid === uid);
    if (!item) return null;
    return {
      sameScreenOnline: item.sameScreenOnline === true,
      ...(item.statusUpdatedAt ? { statusUpdatedAt: item.statusUpdatedAt } : {}),
      ...(item.lastOnlineAt ? { lastOnlineAt: item.lastOnlineAt } : {}),
      queriedAt: snapshot.queriedAt,
    };
  }

  // ───────────────────────── 在线写操作 / 实时查询 ─────────────────────────

  private onlinePid(): number | undefined {
    try {
      return this.online?.resolvePid();
    } catch {
      return undefined;
    }
  }

  private async fetchSteps(uin: string): Promise<{ count: number; wording: string } | undefined> {
    if (!this.online || !/^[1-9]\d{0,19}$/.test(uin)) return undefined;
    const pid = this.onlinePid();
    if (pid === undefined) return undefined;
    const generation = this.selfPresence?.generation?.();
    const { nt } = this.online;
    return this.stepReads
      .read(
        JSON.stringify([generation, pid, uin]),
        async () => {
          const result = await GetUserStep.invoke(nt, pid, { uin });
          if (result.uin !== uin) return undefined;
          const wording = result.wording.trim();
          if (!wording && result.steps <= 0) return undefined;
          return { count: result.steps, wording: wording || `${result.steps}步` };
        },
        () => this.onlinePid() === pid && generation === this.selfPresence?.generation?.(),
      )
      .catch(() => undefined);
  }

  /** 仅保存后主动读回；普通状态展示仍使用低成本的本地查询。 */
  async confirmSelfStatus(expected: SetOnlineStatusParams): Promise<boolean> {
    const self = this.selfPresence;
    if (!self?.uid || !self.isOnline() || !this.online) return false;
    const pid = this.onlinePid();
    if (pid === undefined) return false;
    const revision = ++this.readbackRevision;
    const generation = self.generation?.();
    const current = () =>
      revision === this.readbackRevision &&
      self.generation?.() === generation &&
      self.isOnline() &&
      this.onlinePid() === pid;
    const local = await this.session.misc.getUserOnlineStatus(self.uid).catch(() => null);
    if (!current()) return false;
    if (matchesStatus(local, expected)) {
      this.confirmedSelf = undefined;
      return true;
    }

    this.statusCooldown.requireReady();
    const observed = await GetContactOnlineStatus.invoke(this.online.nt, pid, self.uid).catch(
      (error) => {
        this.statusCooldown.record(error, current());
        throw error;
      },
    );
    if (!current() || observed?.uid !== self.uid) return false;
    const status: OnlineStatusRecord = {
      uid: self.uid,
      uin: self.uin,
      type: observed.status,
      subType: observed.extStatus,
      statusName: '',
      customStatus: observed.customStatus,
      ...(observed.weather ? { weather: observed.weather } : {}),
      ...(observed.battery ? { battery: observed.battery } : {}),
      source: 'protocol',
    };
    if (!matchesStatus(status, expected)) return false;

    this.confirmedSelf = { generation, pid, status, previousLocal: statusKey(local) };
    return true;
  }

  /**
   * 设置本账号在线状态（trpc StatusService.SetStatus）。
   *
   * `status` 见 {@link OnlineType}；`extStatus` 是扩展状态（听歌中 1028 等）。
   */
  async setOnlineStatus(status: number, extStatus = 0, batteryStatus = 100): Promise<void> {
    const { nt, resolvePid } = this.requireOnline();
    await SetOnlineStatus.invoke(nt, resolvePid(), { status, extStatus, batteryStatus });
  }

  /** 设置自定义在线状态文案（同一条 SetStatus，extStatus 固定 2000）。 */
  async setDiyOnlineStatus(faceId: number, text: string, faceType: number): Promise<void> {
    const { nt, resolvePid } = this.requireOnline();
    await SetDiyOnlineStatus.invoke(nt, resolvePid(), { faceId, text, faceType });
  }

  /**
   * 实时查询某个 QQ 号的在线 / 扩展状态（OIDB 0xFE1_2 key 27372）。
   *
   * 与 DB 里的 `getUserOnlineStatus(uid)` 不同：这条走线上，能拿到不曾在本地
   * 库留下状态的用户。对方未暴露状态时返回 null。
   */
  async fetchOnlineStatus(uin: number): Promise<UserOnlineStatus | null> {
    const { nt, resolvePid } = this.requireOnline();
    const pid = resolvePid();
    const self = this.selfPresence;
    const generation = self?.generation?.();
    return this.liveReads.read(
      JSON.stringify([generation, pid, uin]),
      () => GetUserOnlineStatus.invoke(nt, pid, { uin }),
      () =>
        (!self || self.isOnline()) &&
        self?.generation?.() === generation &&
        this.onlinePid() === pid,
    );
  }
}
