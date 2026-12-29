import { setTimeout as wait } from 'node:timers/promises';
import { OperationError } from '../common/operation_error';
import type { Buddy, Category } from '@weq/db';
import type { ContactMetricsService } from './contact_metrics';
import { SelfProfileDisplayService } from './profile_display';
import { ProfileInteractionWrites } from './profile_interactions';
import {
  BATTERY_STATUS,
  ClearFriendRemark,
  DeleteFriend,
  FetchStrangerRemarks,
  FetchUserProfile,
  FetchRobotUinRanges,
  isRobotUin,
  REMARK_SCENE,
  SetFriendRemark,
  SetGroupRemark,
  SetPeerPin,
  SetFriendDisturb,
  GetFriendSnsPage,
  SetFriendSpecialCare,
  type FriendSnsPage,
  type RemarkSign,
  type StrangerRemarkItem,
  getCloudProfile,
  getCommonAttributes,
  getCommonFriendCount,
  getFriendClue,
  GetGroupJoinInfo,
  readEditableProfile,
  writeEditableProfile,
  encodeEditableProfile,
  type EditableProfilePatch,
  SetGroupMessagePolicy,
  MoveFriendCategory,
  CreateFriendCategory,
  UpdateFriendCategories,
  DeleteFriendCategory,
  SetSelfProfile,
  SetBusinessInfo,
  SetOnlineStatus,
  SyncBusinessInfo,
  WEATHER_STATUS,
  setSelfAvatar,
  setGroupAvatar,
  type PacketNative,
  type PeerPreferenceTarget,
  type GroupMessagePolicy,
  type SelfProfilePatch,
  type SetOnlineStatusParams,
  type BatteryStatusDetails,
  type WeatherStatusDetails,
} from '@weqbot/protocol';

export interface AccountWriteIdentity {
  uin: string;
  selfUid: string;
  getBuddy: (uid: string) => Promise<Buddy | null>;
  listCategories: () => Promise<Category[]>;
  /** 解析非好友备注所需的交集来源群号（优先群临时会话来源群，其次当前共同群）。 */
  resolveRemarkGroupId?: (uid: string) => Promise<number | null>;
  clientVersion?: () => string | Promise<string>;
}

export interface RemarkWriteContext {
  /** 同群非好友所在群号（显式指定时优先使用）。 */
  groupId?: number;
  /** 临时会话非好友的签名上下文（无同群关系时使用）。 */
  tempChat?: { c2cType: number; serviceType: number; sig: Uint8Array };
}

export interface AccountWriteOutcome {
  /** confirmed 仅表示服务端确认了目标和值，不代表 QQ 本地缓存已经刷新。 */
  state: 'confirmed' | 'accepted' | 'unconfirmed' | 'unchanged';
}

export type OnlineStatusWriteParams = SetOnlineStatusParams & {
  details?:
    | { kind: 'battery'; value: BatteryStatusDetails }
    | { kind: 'weather'; value: WeatherStatusDetails };
};

const ONLINE_PERSON_CACHE_MS = 5 * 60_000;
const ONLINE_PERSON_ERROR_COOLDOWN_MS = 60_000;
const ONLINE_PERSON_CACHE_LIMIT = 200;
const STRANGER_REMARKS_CACHE_MS = 30_000;
const APPROVED_FRIEND_ROSTER_RETRY_DELAYS_MS = [300, 600, 1000, 1500] as const;

class FriendNotInRosterError extends Error {
  constructor() {
    super('部分目标已不是好友，请刷新后重试');
    this.name = 'FriendNotInRosterError';
  }
}

export interface OnlinePersonResult extends Awaited<ReturnType<typeof FetchUserProfile.invoke>> {
  robotCandidate: boolean;
}

/** 编排账号操作及配套读回；不写 QQ 原库、不自动重发写请求。 */
export class AccountWriteService {
  contactMetrics?: ContactMetricsService;
  private displaySettingsService?: SelfProfileDisplayService;
  private interactionWrites?: ProfileInteractionWrites;
  private readonly onlinePersonCache = new Map<
    string,
    { at: number; value?: OnlinePersonResult; error?: Error }
  >();
  private readonly onlinePersonInflight = new Map<string, Promise<OnlinePersonResult>>();
  private robotRangesCache?: {
    pid: number;
    at: number;
    value: Awaited<ReturnType<typeof FetchRobotUinRanges.invoke>> | null;
  };
  private strangerRemarksCache?: {
    pid: number;
    at: number;
    items: Map<string, StrangerRemarkItem>;
  };
  private strangerRemarksInflight?: {
    pid: number;
    version: number;
    promise: Promise<Map<string, StrangerRemarkItem>>;
  };
  private strangerRemarksVersion = 0;
  private writingOnlineStatus = false;
  constructor(
    private readonly nt: PacketNative,
    private readonly identity: AccountWriteIdentity,
    private readonly resolvePid: () => number,
  ) {}

  selfIdentity(): { uin: string; uid: string } {
    return { uin: this.identity.uin, uid: this.identity.selfUid };
  }
  private get profileInteractions() {
    this.interactionWrites ??= new ProfileInteractionWrites(
      this.nt,
      this.identity.uin,
      this.resolvePid,
    );
    return this.interactionWrites;
  }
  signatureLike(
    uin: string,
    signature: import('@weqbot/protocol').SignatureTarget,
    liked: boolean,
  ) {
    return this.profileInteractions.signatureLike(uin, signature, liked);
  }
  signatureComment(uin: string, feedId: string, text: string, replyId?: string) {
    return this.profileInteractions.signatureComment(uin, feedId, text, replyId);
  }
  deleteSignatureComment(
    uin: string,
    signature: import('@weqbot/protocol').SignatureTarget,
    commentId: string,
  ) {
    return this.profileInteractions.removeSignatureComment(uin, signature, commentId);
  }
  uploadPersonalityPhoto(
    uin: string,
    labelId: string,
    source: Uint8Array,
    batch?: { count: number; index: number; timestamp: number },
  ) {
    return this.profileInteractions.uploadPhoto(uin, labelId, source, batch);
  }

  private get profileDisplay() {
    this.displaySettingsService ??= new SelfProfileDisplayService(
      this.nt,
      this.identity.uin,
      this.resolvePid,
    );
    return this.displaySettingsService;
  }

  selfProfileDisplaySettings() {
    return this.profileDisplay.read();
  }

  setSelfProfileDisplaySetting(
    field: import('@weqbot/protocol').ProfileDisplayField,
    value: number,
  ) {
    return this.profileDisplay.set(field, value);
  }

  private async fetchRobotRanges(pid: number, force: boolean) {
    const cached = this.robotRangesCache;
    if (!force && cached && cached.pid === pid && Date.now() - cached.at < ONLINE_PERSON_CACHE_MS)
      return cached.value;
    const value = await FetchRobotUinRanges.invoke(this.nt, pid).catch(() => null);
    if (this.resolvePid() === pid && value !== null)
      this.robotRangesCache = { pid, at: Date.now(), value };
    return value;
  }

  async onlinePerson(uin: string, options?: { force?: boolean }): Promise<OnlinePersonResult> {
    const pid = this.resolvePid();
    const number = Number(uin);
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('QQ 号不合法');
    const force = options?.force === true;
    const key = `${pid}:${uin}`;
    const now = Date.now();
    if (!force) {
      const cached = this.onlinePersonCache.get(key);
      if (cached) {
        if (cached.value && now - cached.at < ONLINE_PERSON_CACHE_MS) return cached.value;
        if (cached.error && now - cached.at < ONLINE_PERSON_ERROR_COOLDOWN_MS) throw cached.error;
      }
    }
    const existing = this.onlinePersonInflight.get(key);
    if (existing) return existing;
    const task = (async () => {
      try {
        const [profile, robots] = await Promise.all([
          FetchUserProfile.invoke(this.nt, pid, { uin: number }),
          this.fetchRobotRanges(pid, force),
        ]);
        this.assertCurrentPid(pid);
        const result: OnlinePersonResult = {
          ...profile,
          robotCandidate: robots !== null && isRobotUin(robots, number),
        };
        this.onlinePersonCache.delete(key);
        this.onlinePersonCache.set(key, { at: Date.now(), value: result });
        if (this.onlinePersonCache.size > ONLINE_PERSON_CACHE_LIMIT)
          this.onlinePersonCache.delete(this.onlinePersonCache.keys().next().value!);
        return result;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (this.resolvePid() === pid) {
          this.onlinePersonCache.delete(key);
          this.onlinePersonCache.set(key, { at: Date.now(), error: err });
          if (this.onlinePersonCache.size > ONLINE_PERSON_CACHE_LIMIT)
            this.onlinePersonCache.delete(this.onlinePersonCache.keys().next().value!);
        }
        throw err;
      } finally {
        this.onlinePersonInflight.delete(key);
      }
    })();
    this.onlinePersonInflight.set(key, task);
    return task;
  }

  async exactProfile(kind: 'user' | 'group', target: string) {
    const pid = this.resolvePid();
    if (kind === 'group') {
      const group = await GetGroupJoinInfo.invoke(this.nt, pid, {
        groupId: Number(target),
        includeQuestion: false,
      });
      this.assertCurrentPid(pid);
      return {
        kind,
        id: String(group.groupId),
        name: group.name,
        level: null,
        category: group.categoryName,
      };
    }
    const fetch = () => getCloudProfile(this.nt, pid, target, [105, 20002]);
    const profile = this.contactMetrics
      ? await this.contactMetrics.schedule(`exact-profile:${target}`, fetch)
      : await fetch();
    this.assertCurrentPid(pid);
    const level = profile.numbers.get(105);
    if (level !== undefined) await this.contactMetrics?.record(`friend:${target}`, { level });
    const nick = profile.bytes.get(20002);
    return {
      kind,
      id: target,
      name: nick === undefined ? '' : new TextDecoder('utf-8', { fatal: true }).decode(nick),
      level: profile.numbers.get(105) ?? null,
      category: null,
    };
  }

  async commonRelationships(target: string, priority = 0, source: 'both' | 'attributes' = 'both') {
    const pid = this.resolvePid();
    const loadFriends = () => getCommonFriendCount(this.nt, pid, this.identity.uin, target);
    const loadAttributes = async () => {
      const version = (await this.identity.clientVersion?.()) ?? '';
      this.assertCurrentPid(pid);
      return getCommonAttributes(this.nt, pid, this.identity.uin, target, version);
    };
    const loadBatchFriends = () =>
      this.contactMetrics
        ? this.contactMetrics.schedule(`friend:${target}:batchCommonFriends`, loadFriends, priority)
        : loadFriends();
    const loadAttributesCached = () =>
      this.contactMetrics
        ? this.contactMetrics.query(
            `friend:${target}`,
            ['commonFriends', 'commonGroups'],
            loadAttributes,
            (value) => ({ commonFriends: value.friendCount, commonGroups: value.groups }),
            priority,
          )
        : loadAttributes();
    const [friends, attributes] = await Promise.allSettled([
      source === 'both' ? loadBatchFriends() : null,
      loadAttributesCached(),
    ]);
    this.assertCurrentPid(pid);
    const data = attributes.status === 'fulfilled' ? attributes.value : null;
    return {
      friendCount: friends.status === 'fulfilled' ? friends.value : null,
      attributeFriendCount: data?.friendCount ?? null,
      groups: data?.groups ?? null,
      friendError: friends.status === 'rejected' ? '共同好友读取失败' : null,
      groupError:
        attributes.status === 'rejected' || data?.groups === null ? '共同群读取失败' : null,
      ...(data?.recentGroup ? { recentGroup: data.recentGroup } : {}),
      ...(data?.dnaItems ? { dnaItems: data.dnaItems } : {}),
      ...(data?.unmapped ? { unmapped: data.unmapped } : {}),
    };
  }

  async friendClue(uid: string, priority = 0) {
    const pid = this.resolvePid();
    const buddy = await this.friend(uid);
    this.assertCurrentPid(pid);
    if (buddy.uid !== uid || uid === this.identity.selfUid) throw new Error('好友线索读取目标无效');
    const result = this.contactMetrics
      ? await this.contactMetrics.query(
          `friend:${buddy.uin}`,
          ['addedAt', 'direction', 'source', 'sourceGroup'],
          () => getFriendClue(this.nt, pid, String(buddy.uin)),
          (value) => ({
            addedAt: value.addedAt,
            direction: value.direction,
            source: value.source ?? '',
            sourceGroup: value.sourceGroupCode ?? '',
          }),
          priority,
          ['addedAt', 'direction'],
        )
      : await getFriendClue(this.nt, pid, String(buddy.uin));
    this.assertCurrentPid(pid);
    return { uid, ...result };
  }

  async editableSelfProfile() {
    const pid = this.resolvePid();
    const result = await readEditableProfile(
      this.nt,
      pid,
      this.identity.uin,
      this.identity.selfUid,
    );
    this.assertCurrentPid(pid);
    return result;
  }

  async editSelfProfile(patch: EditableProfilePatch): Promise<AccountWriteOutcome> {
    encodeEditableProfile(patch);
    const pid = this.resolvePid();
    try {
      await writeEditableProfile(this.nt, pid, this.identity.uin, patch);
    } catch {
      this.assertCurrentPid(pid);
      return { state: 'unconfirmed' };
    }
    this.assertCurrentPid(pid);
    return { state: 'unconfirmed' };
  }

  private async friend(uid: string): Promise<Buddy> {
    const buddy = await this.identity.getBuddy(uid);
    if (!buddy || buddy.uid !== uid) throw new Error('目标不是当前账号的好友');
    return buddy;
  }

  async deleteFriend(uid: string, beforeSend: () => void): Promise<AccountWriteOutcome> {
    await this.friend(uid);
    const pid = this.resolvePid();
    const baseline = await this.friendRoster(false);
    if (!baseline.friends.some((row) => row.uid === uid))
      throw new Error('在线好友名册没有该联系人，请刷新后重试');
    beforeSend();
    this.assertCurrentPid(pid);
    await DeleteFriend.invoke(this.nt, pid, { targetUid: uid, block: false });
    const after = await this.friendRoster(false).catch(() => null);
    beforeSend();
    this.assertCurrentPid(pid);
    return {
      state: after && !after.friends.some((row) => row.uid === uid) ? 'confirmed' : 'unconfirmed',
    };
  }

  async resolveRemarkGroupId(uid: string, hintGroupId?: number): Promise<number | null> {
    if (!uid || uid === this.identity.selfUid) return null;
    if (hintGroupId !== undefined && Number.isSafeInteger(hintGroupId) && hintGroupId > 0) {
      return hintGroupId;
    }
    const resolved = await this.identity.resolveRemarkGroupId?.(uid);
    return resolved !== null &&
      resolved !== undefined &&
      Number.isSafeInteger(resolved) &&
      resolved > 0
      ? resolved
      : null;
  }

  private invalidateStrangerRemarksCache(): void {
    this.strangerRemarksVersion += 1;
    this.strangerRemarksCache = undefined;
    this.strangerRemarksInflight = undefined;
  }

  private async loadStrangerRemarkMap(force = false): Promise<Map<string, StrangerRemarkItem>> {
    const pid = this.resolvePid();
    const cached = this.strangerRemarksCache;
    if (
      !force &&
      cached &&
      cached.pid === pid &&
      Date.now() - cached.at < STRANGER_REMARKS_CACHE_MS
    ) {
      return cached.items;
    }
    if (!force && this.strangerRemarksInflight?.pid === pid) {
      return this.strangerRemarksInflight.promise;
    }
    const version = force ? ++this.strangerRemarksVersion : this.strangerRemarksVersion;
    const task = (async () => {
      const result = await FetchStrangerRemarks.fetchAll(this.nt, pid);
      this.assertCurrentPid(pid);
      const map = new Map(result.items.map((item) => [item.uid, item]));
      if (this.strangerRemarksVersion === version) {
        this.strangerRemarksCache = { pid, at: Date.now(), items: map };
      }
      return map;
    })();
    this.strangerRemarksInflight = { pid, version, promise: task };
    try {
      return await task;
    } finally {
      if (this.strangerRemarksInflight?.promise === task) {
        this.strangerRemarksInflight = undefined;
      }
    }
  }

  async listStrangerRemarks(options?: { force?: boolean }): Promise<StrangerRemarkItem[]> {
    const map = await this.loadStrangerRemarkMap(options?.force === true);
    return [...map.values()];
  }

  async friendRemark(
    uid: string,
    remark: string,
    context?: RemarkWriteContext,
  ): Promise<AccountWriteOutcome> {
    if (uid === this.identity.selfUid) throw new Error('不能给自己设置备注');
    const pid = this.resolvePid();
    const buddy = await this.identity.getBuddy(uid);
    const isFriend = Boolean(buddy && buddy.uid === uid);

    let sign: RemarkSign | undefined;
    if (remark !== '') {
      if (isFriend) {
        SetFriendRemark.serialize({ uid, remark });
      } else if (context?.groupId !== undefined) {
        sign = { scene: REMARK_SCENE.GROUP, groupCode: context.groupId };
        SetFriendRemark.serialize({ uid, remark, sign });
      } else if (context?.tempChat) {
        sign = { scene: REMARK_SCENE.TEMP_CHAT, ...context.tempChat };
        SetFriendRemark.serialize({ uid, remark, sign });
      } else {
        const groupId = await this.resolveRemarkGroupId(uid);
        if (groupId === null) {
          throw new Error('目标不是当前账号的好友，且缺少同群或临时会话来源，无法设置备注');
        }
        sign = { scene: REMARK_SCENE.GROUP, groupCode: groupId };
        SetFriendRemark.serialize({ uid, remark, sign });
      }
    } else if (!isFriend) {
      ClearFriendRemark.serialize({ uid });
    }

    this.assertCurrentPid(pid);
    try {
      if (remark === '') {
        await ClearFriendRemark.invoke(this.nt, pid, { uid });
        if (!isFriend) this.invalidateStrangerRemarksCache();
        this.assertCurrentPid(pid);
        return { state: 'accepted' };
      }
      await SetFriendRemark.invoke(this.nt, pid, sign ? { uid, remark, sign } : { uid, remark });
      if (!isFriend) this.invalidateStrangerRemarksCache();
      this.assertCurrentPid(pid);
      return { state: 'confirmed' };
    } catch {
      if (!isFriend) this.invalidateStrangerRemarksCache();
      this.assertCurrentPid(pid);
      return { state: 'unconfirmed' };
    }
  }

  async getFriendRemark(uid: string, options?: { force?: boolean }) {
    const buddy = await this.identity.getBuddy(uid);
    if (buddy && buddy.uid === uid) {
      const row = await this.friendSns(uid, false, true);
      return { uid, remark: row.remark ?? null };
    }
    const map = await this.loadStrangerRemarkMap(options?.force === true);
    const entry = map.get(uid);
    return { uid, remark: entry?.remark ? entry.remark : null };
  }

  async groupRemark(groupId: number, remark: string): Promise<AccountWriteOutcome> {
    await SetGroupRemark.invoke(this.nt, this.resolvePid(), { groupId, remark });
    return { state: 'accepted' };
  }

  async pin(target: PeerPreferenceTarget, enabled: boolean): Promise<AccountWriteOutcome> {
    if (target.kind === 'c2c') await this.friend(target.uid);
    await SetPeerPin.invoke(this.nt, this.resolvePid(), { target, enabled });
    return { state: 'accepted' };
  }

  async friendDisturb(uid: string, enabled: boolean): Promise<AccountWriteOutcome> {
    await this.friend(uid);
    const state = await SetFriendDisturb.invoke(this.nt, this.resolvePid(), { uid, enabled });
    return { state };
  }

  async getFriendDisturb(uid: string): Promise<{ uid: string; enabled: boolean | null }> {
    const row = await this.friendSns(uid);
    return { uid, enabled: row.disturbPresent ? row.disturb : false };
  }

  async getFriendSpecialCare(uid: string) {
    const row = await this.friendSns(uid);
    const state = row.specialCare;
    return {
      uid,
      enabled: state.enabledPresent ? state.enabled : false,
      zone: state.zonePresent ? state.zone : false,
      ring: state.ringPresent ? state.ring : false,
    };
  }

  async friendSpecialCare(uid: string, enabled: boolean): Promise<AccountWriteOutcome> {
    const pid = this.resolvePid();
    await this.friend(uid);
    this.assertCurrentPid(pid);
    try {
      await SetFriendSpecialCare.invoke(this.nt, pid, { uid, enabled });
    } catch {
      this.assertCurrentPid(pid);
      return { state: 'unconfirmed' };
    }
    this.assertCurrentPid(pid);
    return { state: 'unconfirmed' };
  }

  private async friendSns(
    uid: string,
    includeDirectory = false,
    includeRemark = false,
  ): Promise<FriendSnsPage['friends'][number]> {
    const buddy = await this.friend(uid);
    const result = await this.friendRoster(includeDirectory, includeRemark);
    const found = result.friends.find((row) => row.uid === uid);
    if (!found) throw new Error('云端好友名册中没有读取目标');
    if (found.uin !== String(buddy.uin)) throw new Error('好友名册与读取目标不一致');
    return found;
  }

  async friendRoster(
    includeDirectory = true,
    includeRemark = false,
    allowPartial = false,
    options?: { includeMetrics?: boolean; includeProfile?: boolean },
  ) {
    const pid = this.resolvePid();
    const cookies = new Set<string>();
    let cookie: Uint8Array | undefined;
    const observed = new Map<string, FriendSnsPage['friends'][number]>();
    const categories = new Map<string, NonNullable<FriendSnsPage['categories']>[number]>();
    let categoriesPresent = false;
    let partial = false;
    for (let page = 0; page < 100; page++) {
      this.assertCurrentPid(pid);
      const result = await GetFriendSnsPage.invoke(this.nt, pid, {
        cookie,
        includeDirectory,
        includeRemark,
        ...(options?.includeMetrics ? { includeMetrics: true } : {}),
        ...(options?.includeProfile ? { includeProfile: true } : {}),
      });
      this.assertCurrentPid(pid);
      if (result.selfUin !== undefined && result.selfUin !== this.identity.uin)
        throw new Error('好友名册与当前账号不一致');
      for (const row of result.friends) {
        const previous = observed.get(row.uid);
        if (!previous) observed.set(row.uid, row);
        else {
          if (!allowPartial || previous.uin !== row.uin)
            throw new Error('好友名册分页返回重复目标，请重新读取');
          partial = true;
          if (previous.categoryId !== row.categoryId)
            observed.set(row.uid, { ...previous, categoryId: undefined });
        }
      }
      if (result.categories !== undefined) categoriesPresent = true;
      for (const row of result.categories ?? []) {
        // 后续页的默认名称占位也可能重复人数，不能覆盖已取得的完整目录。
        if (
          page > 0 &&
          result.categories?.length === 1 &&
          row.id === null &&
          row.name === '我的好友' &&
          row.sortOrder === null &&
          [...categories.values()].some(
            (entry) =>
              (entry.id === 0 || (entry.id === null && entry.buddyCount !== null)) &&
              (row.buddyCount === null || row.buddyCount === entry.buddyCount),
          )
        )
          continue;
        const key = row.id === null ? `missing:${row.name}:${row.sortOrder}` : String(row.id);
        const previous = categories.get(key);
        const safeJson = (val: unknown) =>
          JSON.stringify(val, (_k, v: unknown) =>
            typeof v === 'bigint'
              ? `${v}n`
              : v instanceof Uint8Array
                ? Buffer.from(v).toString('base64')
                : v,
          );
        if (previous && safeJson(previous) !== safeJson(row)) {
          if (!allowPartial) throw new Error('好友分组目录分页不一致');
          partial = true;
          continue;
        }
        categories.set(key, row);
      }
      cookie = result.cookie;
      if (result.isEnd === false && !cookie?.length)
        throw new Error('好友名册尚未结束，但未返回下一页游标');
      // 只有完整请求全部走完，缺省 SNS 才能按已验证的关闭响应处理。
      if (result.isEnd === true || !cookie?.length) {
        const friends = [...observed.values()];
        const coverage = partial ? { partial: true as const } : {};
        if (!includeDirectory) return { friends, categories: null, ...coverage };
        const rawCategories = [...categories.values()];
        const missing = rawCategories.filter((row) => row.id === null);
        const memberCount = friends.filter((friend) => (friend.categoryId ?? 0) === 0).length;
        const cloudConfirmed =
          !partial &&
          missing.length === 1 &&
          missing[0]!.buddyCount === memberCount &&
          friends.every(
            (friend) =>
              (friend.categoryId ?? 0) === 0 ||
              rawCategories.some((entry) => entry.id === friend.categoryId),
          );
        const local = missing.length && !cloudConfirmed ? await this.identity.listCategories() : [];
        this.assertCurrentPid(pid);
        const zeroSortOmitted =
          rawCategories.filter((row) => row.sortOrder === null).length === 1 &&
          !rawCategories.some((row) => row.sortOrder === 0);
        const resolved = rawCategories.flatMap((row) => {
          const sortOrder = row.sortOrder ?? (zeroSortOmitted ? 0 : null);
          if (row.id !== null) return { ...row, sortOrder, id: row.id, idPresent: true };
          // 零 ID 可被省略；本地唯一同名默认组或完整云端归属均可确认身份。
          // 人数是独立的目录元数据，不能因其滞后否定已确认的本地身份。
          const candidates = local.filter((entry) => entry.id === 0 && entry.name === row.name);
          if (
            missing.length !== 1 ||
            rawCategories.some((entry) => entry.id === 0) ||
            (candidates.length !== 1 && !cloudConfirmed)
          ) {
            if (partial) return [];
            throw new OperationError('分组目录缺少可确认的 ID，请刷新本地联系人后重试', 'expected');
          }
          return { ...row, sortOrder, id: 0, idPresent: false };
        });
        const normalizedFriends = friends.map((row) =>
          row.categoryId === undefined
            ? { ...row, ...(partial ? {} : { categoryId: 0 }), categoryIdPresent: false }
            : { ...row, categoryIdPresent: true },
        );
        return {
          friends: normalizedFriends,
          categories: categoriesPresent ? resolved : null,
          ...coverage,
        };
      }
      const key = Buffer.from(cookie).toString('base64');
      if (cookies.has(key)) throw new Error('好友名册分页游标循环');
      cookies.add(key);
    }
    throw new Error('好友名册分页超过读取上限');
  }

  /**
   * 通过单次分页 `0xfd4_1`（`type=1/4/6/8` + `snsKeys`）批量刷新好友密友值（`20070`）、亲密度（`20083`）、
   * 完整公开资料、互动标识、置顶/免打扰/特别关心及未具名扩展字段。
   * 遵循官方解码语义：`type=8` 未返回 `tag 3` 时不覆写或清零本地已有缓存。
   */
  async friendMetrics(fields?: readonly ('intimacy' | 'intimacyScore')[]) {
    const pid = this.resolvePid();
    const wantIntimacy = !fields || fields.includes('intimacy');
    const wantScore = !fields || fields.includes('intimacyScore');
    const roster = await this.friendRoster(false, true, false, {
      includeMetrics: true,
      includeProfile: true,
    });
    this.assertCurrentPid(pid);
    const now = Date.now();
    let intimacyUpdated = 0;
    let intimacyScoreUpdated = 0;
    for (const friend of roster.friends) {
      this.assertCurrentPid(pid);
      const patch: { intimacy?: number; intimacyScore?: number } = {};
      if (wantIntimacy && friend.metrics?.friendScore !== undefined) {
        patch.intimacy = friend.metrics.friendScore;
        intimacyUpdated++;
      }
      if (wantScore && friend.metrics?.intimacyScore !== undefined) {
        patch.intimacyScore = friend.metrics.intimacyScore;
        intimacyScoreUpdated++;
      }
      if (this.contactMetrics && Object.keys(patch).length > 0) {
        const key = `friend:${friend.uin || friend.uid}`;
        await this.contactMetrics.project(key, patch, now);
      }
    }
    this.assertCurrentPid(pid);
    return { total: roster.friends.length, intimacyUpdated, intimacyScoreUpdated };
  }

  async groupMessagePolicy(
    groupId: number,
    policy: GroupMessagePolicy,
  ): Promise<AccountWriteOutcome> {
    await SetGroupMessagePolicy.invoke(this.nt, this.resolvePid(), {
      groupId,
      selfUid: this.identity.selfUid,
      policy,
    });
    return { state: 'accepted' };
  }

  async friendCategory(uid: string, categoryId: number): Promise<AccountWriteOutcome> {
    await this.friend(uid);
    return this.manageFriendCategories({ type: 'move', uids: [uid], categoryId });
  }

  /**
   * 审批刚提交后本地 buddy_list 可能尚未同步，直接按云端名册核对并在短时缺席时有限次重读。
   */
  async friendCategoryFromCloud(
    uid: string,
    categoryId: number,
    options: { beforeAttempt?: () => void; retryDelaysMs?: readonly number[] } = {},
  ): Promise<AccountWriteOutcome> {
    const pid = this.resolvePid();
    const delays = options.retryDelaysMs ?? APPROVED_FRIEND_ROSTER_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      options.beforeAttempt?.();
      this.assertCurrentPid(pid);
      try {
        return await this.manageFriendCategories({ type: 'move', uids: [uid], categoryId });
      } catch (error) {
        if (!(error instanceof FriendNotInRosterError) || attempt >= delays.length) {
          throw error instanceof FriendNotInRosterError
            ? new Error('云端好友名册暂未同步到该好友，请刷新后重试', { cause: error })
            : error;
        }
        options.beforeAttempt?.();
        this.assertCurrentPid(pid);
        await wait(delays[attempt]);
      }
    }
  }

  async manageFriendCategories(
    operation:
      | { type: 'create'; name: string }
      | { type: 'rename'; id: number; name: string }
      | { type: 'sort'; ids: number[] }
      | { type: 'delete'; id: number; mergeInto?: number }
      | { type: 'move'; uids: string[]; categoryId: number },
  ): Promise<AccountWriteOutcome> {
    const pid = this.resolvePid();
    const before = await this.friendRoster();
    this.assertCurrentPid(pid);
    if (!before.categories) throw new Error('云端未返回分组目录，请稍后重读');
    const categories = before.categories;
    const hasCategory = (id: number) => id === 0 || categories.some((row) => row.id === id);
    const write = async (action: () => Promise<unknown>) => {
      this.assertCurrentPid(pid);
      try {
        await action();
      } catch {
        throw new Error('分组操作结果待核对，请刷新后检查；不会自动重发请求');
      }
      this.assertCurrentPid(pid);
    };
    if (operation.type === 'create') {
      await write(() => CreateFriendCategory.invoke(this.nt, pid, operation));
    } else if (operation.type === 'rename') {
      if (operation.name === '') throw new Error('分组名称不能为空');
      const category = categories.find((row) => row.id === operation.id);
      if (!category) throw new Error('分组已不存在');
      const sort = category.sortOrder;
      if (sort === null)
        throw new OperationError('分组目录缺少可确认的排序，请重新读取', 'expected');
      await write(() =>
        UpdateFriendCategories.invoke(this.nt, pid, {
          categories: [{ id: operation.id, name: operation.name, sort }],
        }),
      );
    } else if (operation.type === 'sort') {
      const ids = categories.map((row) => row.id);
      if (
        operation.ids.length !== ids.length ||
        new Set(operation.ids).size !== ids.length ||
        operation.ids.some((id) => !ids.includes(id))
      )
        throw new Error('分组目录已变化，请刷新后重排');
      await write(() =>
        UpdateFriendCategories.invoke(this.nt, pid, {
          categories: operation.ids.map((id, sort) => ({
            id,
            name: categories.find((row) => row.id === id)!.name,
            sort,
          })),
        }),
      );
    } else {
      const target = operation.type === 'move' ? operation.categoryId : operation.mergeInto;
      if (operation.type === 'move' && !hasCategory(operation.categoryId))
        throw new Error('目标好友分组不存在');
      if (operation.type === 'delete' && (!operation.id || !hasCategory(operation.id)))
        throw new Error('不能删除默认分组或不存在的分组');
      const byUid = new Map(before.friends.map((row) => [row.uid, row]));
      const members =
        operation.type === 'move'
          ? [...new Set(operation.uids)].map((uid) => {
              const friend = byUid.get(uid);
              if (!friend) throw new FriendNotInRosterError();
              return friend;
            })
          : before.friends.filter((row) => row.categoryId === operation.id);
      if (before.friends.some((row) => row.categoryId === undefined))
        throw new Error('好友名册缺少分组信息，不能安全移组或删除');
      if (
        members.length &&
        (target === undefined ||
          !hasCategory(target) ||
          (operation.type === 'delete' && target === operation.id))
      )
        throw new Error('请选择有效的合并目标分组');
      let dispatched = false;
      let uncertain = false;
      for (const friend of members) {
        if (target === undefined || friend.categoryId === target) continue;
        dispatched = true;
        try {
          await write(() =>
            MoveFriendCategory.invoke(this.nt, pid, { uid: friend.uid, categoryId: target }),
          );
        } catch {
          this.assertCurrentPid(pid);
          uncertain = true;
          break;
        }
      }
      if (operation.type === 'move' && !dispatched) return { state: 'confirmed' };
      if (operation.type === 'delete') {
        if (uncertain) return { state: 'unconfirmed' };
        const current = await this.friendRoster().catch(() => null);
        this.assertCurrentPid(pid);
        const categoryByUid = new Map(current?.friends.map((row) => [row.uid, row.categoryId]));
        if (
          !current ||
          current.friends.some(
            (row) => row.categoryId === undefined || row.categoryId === operation.id,
          ) ||
          members.some((row) => categoryByUid.get(row.uid) !== target)
        )
          throw new Error('分组仍有好友或状态未知，未删除分组');
        await write(() => DeleteFriendCategory.invoke(this.nt, pid, { categoryId: operation.id }));
      }
    }
    const after = await this.friendRoster().catch(() => null);
    this.assertCurrentPid(pid);
    if (!after) return { state: 'unconfirmed' };
    if (operation.type === 'move') {
      const observed = new Map(after.friends.map((row) => [row.uid, row.categoryId]));
      return {
        state: operation.uids.every((uid) => observed.get(uid) === operation.categoryId)
          ? 'confirmed'
          : 'unconfirmed',
      };
    }
    if (!after.categories) return { state: 'unconfirmed' };
    const confirmed =
      operation.type === 'create'
        ? after.categories.some(
            (row) => row.name === operation.name && !categories.some((old) => old.id === row.id),
          )
        : operation.type === 'rename'
          ? after.categories.some(
              (row) =>
                row.id === operation.id &&
                row.name === operation.name &&
                (row.sortOrder ?? 0) ===
                  (categories.find((entry) => entry.id === operation.id)!.sortOrder ?? 0),
            )
          : operation.type === 'delete'
            ? !after.categories.some((row) => row.id === operation.id)
            : [...after.categories]
                .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
                .map((row) => row.id)
                .join(',') === operation.ids.join(',') &&
              categories.every((before) =>
                after.categories!.some((row) => row.id === before.id && row.name === before.name),
              );
    return { state: confirmed ? 'confirmed' : 'unconfirmed' };
  }

  async selfProfile(patch: SelfProfilePatch): Promise<AccountWriteOutcome> {
    await SetSelfProfile.invoke(this.nt, this.resolvePid(), { ...patch, uin: this.identity.uin });
    return { state: 'accepted' };
  }

  async onlineStatus(
    { details, ...params }: OnlineStatusWriteParams,
    assertCurrentAccount?: () => void,
  ): Promise<AccountWriteOutcome> {
    if (this.writingOnlineStatus) throw new Error('在线状态正在保存，请稍后再试');
    const pid = this.resolvePid();
    if (details) {
      const extStatus = details.kind === 'battery' ? BATTERY_STATUS : WEATHER_STATUS;
      if (params.status !== 10 || params.extStatus !== extStatus || params.custom)
        throw new Error('状态详情与所选在线状态不匹配');
      if (details.kind === 'battery') SyncBusinessInfo.serialize(details.value);
      else SetBusinessInfo.serialize(details.value);
    }
    this.writingOnlineStatus = true;
    try {
      await SetOnlineStatus.invoke(this.nt, pid, {
        ...params,
        ...(details?.kind === 'battery' ? { batteryStatus: details.value.percent } : {}),
      });
      if (details) {
        try {
          assertCurrentAccount?.();
          this.assertCurrentPid(pid);
          if (details.kind === 'battery')
            await SyncBusinessInfo.invoke(this.nt, pid, details.value);
          else await SetBusinessInfo.invoke(this.nt, pid, details.value);
        } catch (cause) {
          throw new Error(
            `QQ 已受理状态切换，详情提交未完成：${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          );
        }
      }
      return { state: 'accepted' };
    } finally {
      this.writingOnlineStatus = false;
    }
  }

  async selfAvatar(source: string): Promise<AccountWriteOutcome> {
    const pid = this.resolvePid();
    await setSelfAvatar(this.nt, pid, {
      uin: this.identity.uin,
      source,
      beforeSend: () => this.assertCurrentPid(pid),
    });
    return { state: 'accepted' };
  }

  async groupAvatar(groupId: number, source: string): Promise<AccountWriteOutcome> {
    const pid = this.resolvePid();
    await setGroupAvatar(this.nt, pid, {
      groupId,
      uin: this.identity.uin,
      source,
      beforeSend: () => this.assertCurrentPid(pid),
    });
    return { state: 'accepted' };
  }
  private assertCurrentPid(pid: number): void {
    if (this.resolvePid() !== pid) throw new Error('QQ 运行时已切换，请重新操作');
  }
}
