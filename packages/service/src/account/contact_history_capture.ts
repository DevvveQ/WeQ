import { createHash } from 'node:crypto';
import {
  type ContactHistoryService,
  type ContactObservation,
  canonicalContactValue,
  encodeContactValue,
} from './contact_history';

type Capture = {
  service: string;
  methods: string[];
  kind: 'friend' | 'group' | 'account';
  source: 'local' | 'online';
  self?: boolean;
  page?: boolean;
  collection?: boolean;
  fallback?: boolean;
  complete?: boolean;
  /** 仅原地保留最新快照供离线回退，不追加 versions 或 content 历史链。 */
  latestOnly?: boolean;
};
/** 接入清单只列只读业务方法；写操作仅通过其内部确认回读留存，不缓存写请求。 */
export const CONTACT_HISTORY_CAPTURE: readonly Capture[] = [
  { service: 'qqShow.opts', methods: ['fetchShow'], kind: 'friend', source: 'online' },
  {
    service: 'peerDress',
    methods: ['getUsingDress'],
    kind: 'friend',
    source: 'online',
    latestOnly: true,
  },
  {
    service: 'profile',
    methods: ['getProfile', 'getProfileByUin', 'getBotProfile', 'getBuddy'],
    kind: 'friend',
    source: 'local',
  },
  {
    service: 'profile',
    methods: [
      'profilesByUids',
      'listProfiles',
      'listFriendsByIntimacy',
      'listBuddies',
      'listExportFriends',
    ],
    kind: 'account',
    source: 'local',
    collection: true,
    page: true,
  },
  {
    service: 'profile',
    methods: ['listCategories', 'listBuddyRequests', 'listDoubtFriendRequests'],
    kind: 'account',
    source: 'local',
    self: true,
    page: true,
  },
  { service: 'profile', methods: ['getSelfProfile'], kind: 'friend', source: 'local', self: true },
  {
    service: 'profile',
    methods: ['nicksByUids', 'nicksByUins', 'botUids'],
    kind: 'account',
    source: 'local',
    self: true,
    page: true,
  },
  {
    service: 'groupNotify',
    methods: [
      'listAllNotifications',
      'listNormalNotifications',
      'listDoubtNotifications',
      'fetchOnlineRequests',
    ],
    kind: 'account',
    source: 'local',
    collection: true,
    page: true,
  },
  {
    service: 'peerStats',
    methods: ['getQqLevel', 'getCloudProfile', 'getLikeCount', 'getQqShow', 'getPeerStats'],
    kind: 'friend',
    source: 'online',
  },
  {
    service: 'peerStats',
    methods: ['getProfileLike'],
    kind: 'friend',
    source: 'online',
    fallback: false,
  },
  {
    service: 'profileExtras',
    methods: ['details', 'energy', 'educationHistory', 'personalityLabels'],
    kind: 'friend',
    source: 'online',
  },
  {
    service: 'profileExtras',
    methods: ['sports', 'region', 'similarity'],
    kind: 'friend',
    source: 'online',
    latestOnly: true,
  },
  {
    service: 'profileExtras',
    methods: [
      'signatureHistory',
      'signatureLikes',
      'anonymousDetail',
      'anonymousComments',
      'personalityPhotos',
      'anonymousQuestions',
    ],
    kind: 'friend',
    source: 'online',
    page: true,
  },
  {
    service: 'profileExtras',
    methods: ['avatarHistory'],
    kind: 'friend',
    source: 'online',
    self: true,
    page: true,
  },
  {
    service: 'accountWrite',
    methods: [
      'commonRelationships',
      'friendClue',
      'getFriendRemark',
      'getFriendDisturb',
      'getFriendSpecialCare',
    ],
    kind: 'friend',
    source: 'online',
  },
  {
    service: 'accountWrite',
    methods: ['editableSelfProfile', 'selfProfileDisplaySettings'],
    kind: 'friend',
    source: 'online',
    self: true,
  },
  {
    service: 'accountWrite',
    methods: ['onlinePerson'],
    kind: 'friend',
    source: 'online',
    latestOnly: true,
  },
  {
    service: 'accountWrite',
    methods: ['friendRoster'],
    kind: 'account',
    source: 'online',
    self: true,
    collection: true,
    page: true,
  },
  {
    service: 'groupInfo',
    methods: ['getJoinInfo', 'getMessagePolicy'],
    kind: 'group',
    source: 'online',
  },
  {
    service: 'groupInfo',
    methods: ['getMemberLevelInfo', 'getGroupDetail', 'getGroupExt'],
    kind: 'group',
    source: 'local',
  },
  { service: 'groupInfo', methods: ['fetchOnlineMembers'], kind: 'group', source: 'online' },
  {
    service: 'groupInfo',
    methods: ['getMemberNotify'],
    kind: 'group',
    source: 'online',
    page: true,
  },
  {
    service: 'groupInfo',
    methods: ['getMemberPreview'],
    kind: 'group',
    source: 'local',
    latestOnly: true,
  },
  {
    service: 'groupInfo',
    methods: [
      'getMemberInfo',
      'getMembersByUids',
      'getMembersByUins',
      'listMembersInGroup',
      'listLeftMembersInGroup',
      'listMembersByLevel',
      'searchMembersInGroup',
      'getGroupBulletins',
      'getEssenceMessages',
    ],
    kind: 'group',
    source: 'local',
    page: true,
  },
  {
    service: 'groupInfo',
    methods: ['getEssencePageWithContent', 'listMutedMembers'],
    kind: 'group',
    source: 'online',
    page: true,
  },
  {
    service: 'groupInfo',
    methods: [
      'listGroupDirectory',
      'listAllGroups',
      'listAllGroupsExt',
      'listExportGroups',
      'listAnalysisGroups',
    ],
    kind: 'account',
    source: 'local',
    collection: true,
    page: true,
  },
  {
    service: 'groupInfo',
    methods: ['fetchOnlineGroupList'],
    kind: 'account',
    source: 'online',
    collection: true,
    page: true,
  },
  {
    service: 'groupInfo',
    methods: ['listUserGroups'],
    kind: 'friend',
    source: 'local',
    page: true,
  },
  {
    service: 'groupInfo',
    methods: ['listAnalysisMembers', 'listExportMembers'],
    kind: 'group',
    source: 'local',
  },
  {
    service: 'onlineStatus',
    methods: ['getOnlineStatus'],
    kind: 'friend',
    source: 'local',
    fallback: false,
  },
  {
    service: 'onlineStatus',
    methods: ['fetchOnlineStatus'],
    kind: 'friend',
    source: 'online',
    fallback: false,
  },
  {
    service: 'webQuery',
    methods: ['getFriendDress', 'getFriendMutualMark'],
    kind: 'friend',
    source: 'online',
  },
  {
    service: 'webQuery',
    methods: ['qzoneSpaceProfile'],
    kind: 'friend',
    source: 'online',
    latestOnly: true,
  },
  {
    service: 'webQuery',
    methods: ['getSelfDress', 'getVipInfo', 'getSpecialCare', 'getQzoneFriendPermissionList'],
    kind: 'friend',
    source: 'online',
    self: true,
  },
  {
    service: 'webQuery',
    methods: ['getGroupNotice'],
    kind: 'group',
    source: 'online',
    complete: true,
  },
  {
    service: 'webQuery',
    methods: [
      'getGroupEssence',
      'getGroupEssencePage',
      'getGroupAlbumList',
      'getGroupAlbumDetails',
      'getGroupAlbumFeed',
      'getGroupAlbumUploadPermission',
    ],
    kind: 'group',
    source: 'online',
    page: true,
  },
  {
    service: 'webQuery',
    methods: ['getQzoneNicknames'],
    kind: 'account',
    source: 'online',
    self: true,
    page: true,
  },
  {
    service: 'groupAlbumMedia',
    methods: ['getMediaList'],
    kind: 'group',
    source: 'online',
    page: true,
  },
  {
    service: 'groupFile',
    methods: ['list', 'listRecursive', 'count', 'space'],
    kind: 'group',
    source: 'online',
    page: true,
  },
  { service: 'groupGift', methods: ['getPanel'], kind: 'group', source: 'online' },
  {
    service: 'webQuery',
    methods: ['getHonorList', 'getDaySignedList'],
    kind: 'group',
    source: 'online',
    page: true,
  },
  {
    service: 'groupModeration',
    methods: ['getAtAllRemain', 'getTodoList', 'joinValidation'],
    kind: 'group',
    source: 'online',
  },
  {
    service: 'groupModeration',
    methods: ['getSelectedTags'],
    kind: 'group',
    source: 'online',
    latestOnly: true,
  },
];

function scalar(value: unknown): string {
  return typeof value === 'string' || typeof value === 'bigint' || typeof value === 'number'
    ? String(value)
    : '';
}
function rowOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function serviceAt(services: object, path: string): object | null {
  const direct: unknown = Reflect.get(services, path);
  if (direct && typeof direct === 'object') return direct;
  let value: unknown = services;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object') return null;
    value = Reflect.get(value, key);
  }
  return value && typeof value === 'object' ? value : null;
}
function scopeOf(args: unknown[]) {
  return createHash('sha256')
    .update(canonicalContactValue(encodeContactValue(args)))
    .digest('hex');
}

/** 同构资料流统一归一名；历史旧库读取时通过回退列表无缝兼容。 */
const HISTORY_CATEGORY_MAP: Readonly<Record<string, string>> = {
  fetchOnlineMembers: 'members',
  getProfile: 'profile',
  getProfileByUin: 'profile',
  getSelfProfile: 'profile',
  'profile.profilesByUids': 'profile',
  'profile.listProfiles': 'profile',
  getGroupDetail: 'groupDetail',
  'groupInfo.listAllGroups': 'groupDetail',
  getGroupExt: 'groupExt',
  'groupInfo.listAllGroupsExt': 'groupExt',
  'groupInfo.fetchOnlineGroupList': 'onlineGroupList',
  getJoinInfo: 'joinProfile',
};
const HISTORY_CATEGORY_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  profile: ['profile', 'getProfile', 'profile.profilesByUids', 'profile.listProfiles'],
  groupDetail: ['groupDetail', 'groupInfo.listAllGroups', 'getGroupDetail'],
  groupExt: ['groupExt', 'groupInfo.listAllGroupsExt', 'getGroupExt'],
  onlineGroupList: ['onlineGroupList', 'groupInfo.fetchOnlineGroupList'],
  joinProfile: ['joinProfile', 'getJoinInfo'],
};
export function normalizeHistoryCategory(name: string): string {
  return HISTORY_CATEGORY_MAP[name] ?? name;
}
function historyCategoryFallbacks(name: string): readonly string[] | undefined {
  return HISTORY_CATEGORY_FALLBACKS[name];
}

/** 装在共享服务实例上，内部 this.method 调用、MCP 和所有路由均走同一留存路径。 */
export function installContactHistoryCapture(
  services: object,
  history: ContactHistoryService,
  selfUin: string,
  current: () => boolean,
  online: () => boolean = () => false,
) {
  const restore: Array<() => void> = [];
  for (const spec of CONTACT_HISTORY_CAPTURE) {
    const service = serviceAt(services, spec.service);
    if (!service || typeof service !== 'object') continue;
    for (const method of spec.methods) {
      const original: unknown = Reflect.get(service, method);
      if (typeof original !== 'function') continue;
      const owned = Object.getOwnPropertyDescriptor(service, method);
      const wrapped = async function (this: unknown, ...args: unknown[]) {
        const memberCache: unknown = Reflect.get(service, 'onlineMembersCache');
        const beforeMembers: unknown =
          method === 'fetchOnlineMembers' && memberCache instanceof Map
            ? memberCache.get(args[0])?.members
            : undefined;
        const id = spec.self || spec.kind === 'account' ? selfUin : scalar(args[0]);
        if (!id) return Reflect.apply(original, this, args);
        const entity = `${spec.kind}:${id}`;
        const category = normalizeHistoryCategory(method);
        const scopeArgs = spec.self || spec.kind === 'account' ? [...args] : args.slice(1);
        if (
          [
            'profilesByUids',
            'nicksByUids',
            'nicksByUins',
            'getMembersByUids',
            'getMembersByUins',
          ].includes(method) &&
          Array.isArray(scopeArgs[0])
        )
          scopeArgs[0] = [...new Set(scopeArgs[0].map(scalar))].sort();
        const scope = spec.page ? scopeOf(scopeArgs) : '';
        const key = { entity, category, source: spec.source, scope };
        const fallbackCategories = historyCategoryFallbacks(category);
        const lookupKey = fallbackCategories ? { ...key, categories: fallbackCategories } : key;
        let result: unknown;
        try {
          result = await Reflect.apply(original, this, args);
        } catch (error) {
          if (!current() || online() || spec.fallback === false) throw error;
          const cached = await history.latest(lookupKey, false).catch(() => null);
          if (!cached) throw error;
          history.lastError = `已回退到 ${cached.last_at} 的资料：${error instanceof Error ? error.message : String(error)}`;
          return cached.value;
        }
        if (!current()) return result;
        if (result === beforeMembers && result !== undefined) return result;
        if (result === null || result === undefined) {
          if (method === 'getLikeCount' && result === null)
            await history
              .capture([{ ...key, value: null, completeness: 'complete', at: Date.now() }], [], {
                nonBlocking: true,
              })
              .catch((error: unknown) => {
                history.lastError = String(error);
              });
          if (
            !['getProfile', 'getProfileByUin', 'getSelfProfile', 'getBotProfile'].includes(method)
          )
            return result;
          const cached = await history.latest(lookupKey, false).catch(() => null);
          return cached ? cached.value : result;
        }
        try {
          const observations: ContactObservation[] = [];
          const links: Array<{ uid: string; uin: string }> = [];
          const row = rowOf(result);
          if (row && scalar(row.targetUin) && scalar(row.targetUin) !== id) return result;
          if (
            row &&
            scalar(row.groupId ?? row.groupCode) &&
            spec.kind === 'group' &&
            scalar(row.groupId ?? row.groupCode) !== id
          )
            return result;
          if (
            row &&
            spec.kind === 'friend' &&
            id.startsWith('u_') &&
            scalar(row.uid) &&
            scalar(row.uid) !== id
          )
            return result;
          if (row?.uid && row.uin) links.push({ uid: scalar(row.uid), uin: scalar(row.uin) });
          const now = Date.now();
          const value =
            method === 'fetchOnlineMembers' && Array.isArray(result)
              ? [...result].sort((a, b) =>
                  scalar(rowOf(a)?.uin).localeCompare(scalar(rowOf(b)?.uin)),
                )
              : result;
          const wrapperCompleteness =
            method === 'fetchOnlineMembers' || spec.complete
              ? 'complete'
              : spec.page
                ? 'page'
                : 'partial';
          const fanned: ContactObservation[] = [];
          const fannedTargets: string[] = [];
          let wrapperLatestOnly = false;
          if (spec.collection && Array.isArray(result)) {
            let allFannedOut = true;
            const itemCategory = normalizeHistoryCategory(`${spec.service}.${method}`);
            for (const entry of result) {
              const item = rowOf(entry);
              if (!item) {
                allFannedOut = false;
                continue;
              }
              const group = scalar(item.groupCode ?? item.groupId ?? item.code);
              const uid = scalar(item.uid),
                uin = scalar(item.uin);
              if (uid && uin) links.push({ uid, uin });
              const target = group ? `group:${group}` : uid || uin ? `friend:${uid || uin}` : '';
              if (!target) {
                allFannedOut = false;
                continue;
              }
              fannedTargets.push(target);
              fanned.push({
                entity: target,
                category: itemCategory,
                source: spec.source,
                value: entry,
                at: now,
              });
            }
            if (allFannedOut) {
              wrapperLatestOnly = true;
              if (!(spec.service === 'profile' && method === 'profilesByUids'))
                fanned.push({
                  ...key,
                  category: `${category}.members`,
                  completeness: wrapperCompleteness,
                  value: [...new Set(fannedTargets)].sort(),
                  at: now,
                });
            }
          } else if (method === 'friendRoster' && row && Array.isArray(row.friends)) {
            let allFannedOut = true;
            for (const entry of row.friends) {
              const item = rowOf(entry);
              const uid = scalar(item?.uid);
              const uin = scalar(item?.uin);
              if (uid && uin) links.push({ uid, uin });
              const target = uid || uin ? `friend:${uid || uin}` : '';
              if (!item || !target) {
                allFannedOut = false;
                continue;
              }
              fannedTargets.push(target);
              fanned.push({
                entity: target,
                category: 'friendRosterItem',
                source: spec.source,
                value: entry,
                at: now,
              });
            }
            if (allFannedOut && fannedTargets.length > 0) {
              wrapperLatestOnly = true;
              fanned.push({
                ...key,
                category: `${category}.members`,
                completeness: wrapperCompleteness,
                value: [...new Set(fannedTargets)].sort(),
                at: now,
              });
            }
          } else if (
            (method === 'getMembersByUids' || method === 'getMembersByUins') &&
            Array.isArray(result)
          ) {
            let allIndexed = true;
            for (const entry of result) {
              const item = rowOf(entry);
              const uid = scalar(item?.uid);
              const memberGroup = scalar(item?.groupCode ?? item?.groupId);
              if (!item || !/^u_[\w-]+$/.test(uid) || (memberGroup && memberGroup !== id)) {
                allIndexed = false;
                continue;
              }
              fanned.push({
                entity,
                category: 'member',
                source: spec.source,
                scope: uid,
                completeness: 'partial',
                value: entry,
                at: now,
              });
            }
            if (allIndexed) wrapperLatestOnly = true;
          } else if (method === 'getMemberPreview' && row && Array.isArray(row.members)) {
            if (row.error && !row.members.length) return result;
            for (const entry of row.members) {
              const item = rowOf(entry);
              const uid = scalar(item?.uid);
              const uin = scalar(item?.uin);
              if (uid && uin) links.push({ uid, uin });
              if (!item || !/^u_[\w-]+$/.test(uid)) continue;
              fanned.push({
                entity,
                category: 'member',
                source: row.source === 'online' ? 'online' : spec.source,
                scope: uid,
                completeness: 'partial',
                value: entry,
                at: now,
                latestOnly: true,
              });
            }
          }
          observations.push({
            ...key,
            value,
            at: now,
            completeness: wrapperCompleteness,
            ...(spec.latestOnly || wrapperLatestOnly ? { latestOnly: true } : {}),
          });
          observations.push(...fanned);
          if (method === 'nicksByUids' && row) {
            for (const [uid, nick] of Object.entries(row))
              if (/^u_[\w-]+$/.test(uid))
                observations.push({
                  entity: `friend:${uid}`,
                  category: 'nickname',
                  source: 'local',
                  value: { uid, nick },
                  at: now,
                });
          }
          if (method === 'nicksByUins' && row) {
            for (const [uin, nick] of Object.entries(row))
              if (/^[1-9]\d*$/.test(uin))
                observations.push({
                  entity: `friend:${uin}`,
                  category: 'nickname',
                  source: 'local',
                  value: { uin, nick },
                  at: now,
                });
          }
          if (spec.kind === 'group' && Array.isArray(result)) {
            for (const member of result) {
              const identity = rowOf(member);
              if (identity?.uid && identity.uin)
                links.push({ uid: scalar(identity.uid), uin: scalar(identity.uin) });
            }
          }
          await history.capture(observations, links, { nonBlocking: true });
        } catch (error) {
          history.lastError = error instanceof Error ? error.message : String(error);
          console.error('[contacts] 资料历史保存失败', error);
        }
        return result;
      };
      const proxy = new Proxy(original, {
        apply: (_target, receiver, args) => Reflect.apply(wrapped, receiver, args),
      });
      Reflect.set(service, method, proxy);
      restore.push(() => {
        if (Reflect.get(service, method) !== proxy) return;
        if (owned) Object.defineProperty(service, method, owned);
        else Reflect.deleteProperty(service, method);
      });
    }
  }
  // 精确查询第一个参数是对象类别而不是身份，单独处理。
  const writer = Reflect.get(services, 'accountWrite');
  if (writer && typeof writer.exactProfile === 'function') {
    const original = writer.exactProfile;
    writer.exactProfile = async (kind: 'user' | 'group', target: string) => {
      const result = await original.call(writer, kind, target);
      if (current())
        try {
          await history.capture(
            [
              {
                entity: `${kind === 'user' ? 'friend' : 'group'}:${target}`,
                category: 'exactProfile',
                source: 'online',
                value: result,
                at: Date.now(),
              },
            ],
            [],
            { nonBlocking: true },
          );
        } catch (error) {
          history.lastError = String(error);
        }
      return result;
    };
    const wrapped = writer.exactProfile;
    restore.push(() => {
      if (writer.exactProfile === wrapped) writer.exactProfile = original;
    });
  }
  return () => {
    for (const undo of restore.reverse()) undo();
  };
}
