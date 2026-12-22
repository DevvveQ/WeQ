/**
 * OnlineStatusService — fetch and format user online status.
 */

import type { AccountSession } from '@weq/account';
import type { OnlineStatusData } from '@weq/db';
import type { NtHelperBinding } from '@weq/native';
import type { Platform } from '@weq/platform';
import {
  BATTERY_STATUS,
  GetContactOnlineStatus,
  GetUserOnlineStatus,
  GetUserStep,
  SetDiyOnlineStatus,
  SetOnlineStatus,
  WEATHER_STATUS,
  type SetOnlineStatusParams,
  type UserOnlineStatus,
} from '@weqbot/protocol';
import {
  fallbackOnlineStatusCatalog,
  loadAccountOnlineStatusCatalog,
  type OnlineStatusCatalog,
  type OnlineStatusCatalogEntry,
} from './online_status_catalog';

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

const STEPS_STATUS = 2017;

type OnlineStatusSource = 'database' | 'protocol';
type OnlineStatusRecord = OnlineStatusData & { source: OnlineStatusSource };

function formatWeather(weather: NonNullable<OnlineStatusData['weather']>): string {
  const parts: string[] = [];
  const condition = weather.condition.trim();
  if (condition) parts.push(condition);
  const location = [weather.city.trim(), weather.district.trim()].filter(Boolean).join(' · ');
  if (location) parts.push(location);
  if (Number.isFinite(weather.temperature)) parts.push(`${weather.temperature}°C`);
  return parts.join(' · ');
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
  private readonly peerDetails = new Map<
    string,
    {
      until: number;
      result: Promise<OnlineStatusData['customStatus']>;
    }
  >();

  private async missingPeerDetail(uid: string) {
    const pid = this.onlinePid();
    if (!this.online || !pid || !this.selfPresence?.isOnline() || !uid) return;
    const key = JSON.stringify([pid, uid]);
    const previous = this.peerDetails.get(key);
    if (previous && previous.until > Date.now()) return previous.result;
    for (const [id, entry] of this.peerDetails)
      if (entry.until <= Date.now()) this.peerDetails.delete(id);
    // 仅为本地标注自定义但缺少正文的联系人补查，合并并发读取及失败重试。
    if (this.peerDetails.size >= 64) return;
    const result = GetContactOnlineStatus.invoke(this.online.nt, pid, uid)
      .then((peer) =>
        peer?.uid === uid &&
        peer.status === 10 &&
        peer.extStatus === 2000 &&
        this.onlinePid() === pid
          ? peer.customStatus
          : undefined,
      )
      .catch(() => undefined);
    this.peerDetails.set(key, { until: Date.now() + 60_000, result });
    return result;
  }

  private confirmedSelf?: { pid: number; status: OnlineStatusRecord; previousLocal: string };
  private readbackRevision = 0;

  constructor(
    private readonly session: { misc: Pick<AccountSession['misc'], 'getUserOnlineStatus'> },
    private readonly online?: OnlineStatusOnlineDeps,
    private readonly selfPresence?: { uid: string; uin: string; isOnline: () => boolean },
    private readonly platform?: Pick<Platform, 'ntDataDir'>,
  ) {}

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
   */
  async getOnlineStatus(uid: string): Promise<FormattedOnlineStatus | null> {
    const self = uid === this.selfPresence?.uid ? this.selfPresence : undefined;
    let raw: OnlineStatusRecord | null;
    try {
      const local = await this.session.misc.getUserOnlineStatus(uid);
      raw = local ? { ...local, source: 'database' } : null;
    } catch (error) {
      if (!self || !this.confirmedSelf || this.onlinePid() !== this.confirmedSelf.pid) throw error;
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
      if (!self && raw.uid === uid && !statusText(customStatus?.text)) {
        const detail = await this.missingPeerDetail(uid);
        if (detail && statusText(detail.text)) customStatus = detail;
      }
      const text =
        statusText(customStatus?.text) ||
        (name === typeName ? '' : name.replace(/^在线\s*[-—·|]\s*/u, '').trim());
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
      if (text) statusDetail = subTypeName ? `${subTypeName} · ${text}` : text;
    } else if (raw.type === OnlineType.ONLINE && raw.subType === BATTERY_STATUS && raw.battery) {
      battery = raw.battery;
      statusDetail = subTypeName
        ? `${subTypeName} ${formatBattery(battery)}`
        : formatBattery(battery);
    } else if (
      raw.type === OnlineType.ONLINE &&
      raw.subType === STEPS_STATUS &&
      raw.source === 'protocol'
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
    const pid = this.online.resolvePid();
    try {
      const result = await GetUserStep.invoke(this.online.nt, pid, { uin });
      if (this.onlinePid() !== pid || result.uin !== uin) return undefined;
      const wording = result.wording.trim();
      if (!wording && result.steps <= 0) return undefined;
      return { count: result.steps, wording: wording || `${result.steps}步` };
    } catch {
      return undefined;
    }
  }

  /** 仅保存后主动读回；普通状态展示仍使用低成本的本地查询。 */
  async confirmSelfStatus(expected: SetOnlineStatusParams): Promise<boolean> {
    const self = this.selfPresence;
    if (!self?.uid || !self.isOnline() || !this.online) return false;
    const pid = this.onlinePid();
    if (pid === undefined) return false;
    const revision = ++this.readbackRevision;
    const current = () =>
      revision === this.readbackRevision && self.isOnline() && this.onlinePid() === pid;
    const local = await this.session.misc.getUserOnlineStatus(self.uid).catch(() => null);
    if (!current()) return false;
    if (matchesStatus(local, expected)) {
      this.confirmedSelf = undefined;
      return true;
    }

    const observed = await GetContactOnlineStatus.invoke(this.online.nt, pid, self.uid);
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

    this.confirmedSelf = { pid, status, previousLocal: statusKey(local) };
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
    return GetUserOnlineStatus.invoke(nt, resolvePid(), { uin });
  }
}
