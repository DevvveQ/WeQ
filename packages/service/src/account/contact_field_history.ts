/**
 * 临时字段迁移规则：当某协议未具名字段调查确认后，在此登记 `<scope>.<tempKey> -> 正式字段名`
 * 并递增 `contact_history_worker.ts` 中的 `FIELD_INDEX_FORMAT`，历史库打开时会自动全量重算
 * `field_versions` 并将旧版本里的临时字段无缝并入新正式字段时间线。
 */
export interface UnmappedFieldMigration {
  field: string;
  /** 可选解码转换；若返回 `undefined` 则跳过该条。 */
  transform?: (raw: unknown) => unknown;
}

/** 群成员在线名单的扩展字段清单，供 `GroupMemberRosterCache` 与字段历史投影共用。 */
export const GROUP_ROSTER_EXTRA_FIELDS = [
  'permission',
  'specialTitle',
  'specialTitleExpireTime',
  'joinTime',
  'lastSentTime',
  'shutUpTime',
  'honorIds',
  'realLevel',
  'globalGroupLevel',
  'globalGroupPoint',
  'titleId',
  'autoRemark',
  'specialConcerned',
  'specialShield',
  'memberShowFlag',
  'memberShowNewFlag',
  'userShowFlag',
  'userShowFlagNew',
  'mssVipType',
  'bigClubFlag',
  'creditLevel',
  'memberFlag',
  'memberFlagEx',
  'memberMobileFlag',
  'memberFlagEx2',
  'unmapped',
] as const;

export type GroupRosterExtraField = (typeof GROUP_ROSTER_EXTRA_FIELDS)[number];

/** BigInt、Map、二进制均带类型封装，避免 JSON 丢字段或损失整数精度。 */
export function encodeContactValue(value: unknown): unknown {
  if (typeof value === 'bigint') return { $type: 'bigint', value: String(value) };
  if (value === undefined) return { $type: 'undefined' };
  if (value instanceof Uint8Array)
    return { $type: 'bytes', value: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return { $type: 'date', value: value.toISOString() };
  if (value instanceof Map)
    return {
      $type: 'map',
      value: [...value].map(([key, item]) => [encodeContactValue(key), encodeContactValue(item)]),
    };
  if (value instanceof Set) return { $type: 'set', value: [...value].map(encodeContactValue) };
  if (Array.isArray(value)) return value.map(encodeContactValue);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => [key, encodeContactValue(item)]);
    return Object.hasOwn(value, '$type')
      ? { $type: 'object', value: entries }
      : Object.fromEntries(entries);
  }
  if (typeof value === 'number' && !Number.isFinite(value))
    return { $type: 'number', value: String(value) };
  return value;
}

export function decodeContactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeContactValue);
  if (!value || typeof value !== 'object') return value;
  const row = value as Record<string, unknown>;
  if (row.$type === 'bigint') return BigInt(String(row.value));
  if (row.$type === 'undefined') return undefined;
  if (row.$type === 'bytes') return new Uint8Array(Buffer.from(String(row.value), 'base64'));
  if (row.$type === 'date') return new Date(String(row.value));
  if (row.$type === 'number') return Number(row.value);
  if (row.$type === 'map')
    return new Map(
      (row.value as unknown[][]).map(([key, item]) => [
        decodeContactValue(key),
        decodeContactValue(item),
      ]),
    );
  if (row.$type === 'set') return new Set((row.value as unknown[]).map(decodeContactValue));
  if (row.$type === 'object')
    return Object.fromEntries(
      (row.value as Array<[string, unknown]>).map(([key, item]) => [key, decodeContactValue(item)]),
    );
  return Object.fromEntries(
    Object.entries(row).map(([key, item]) => [key, decodeContactValue(item)]),
  );
}

const BUILTIN_MIGRATIONS: Readonly<Record<string, UnmappedFieldMigration>> = {
  // 示例（未来查清语义时按此格式新增并递增 FIELD_INDEX_FORMAT）：
  // 'g88d.tag_92': { field: 'msgLimitFrequency' },
};

const MEMBER_CATEGORY_RE =
  /^(member|members|memberJoinMethod|listUserGroups|listMembersInGroup|listLeftMembersInGroup|listMembersByLevel|searchMembersInGroup|getMemberInfo|getMembersByUids|getMembersByUins|listAnalysisMembers|listExportMembers)$/;

const PERSON_CATEGORY_RE =
  /^(profile|getProfile|getBuddy|getBotProfile|exactProfile|nickname|profilesByUids|listProfiles|listBuddies|listFriendsByIntimacy|listExportFriends|editableSelfProfile|friendRosterItem|getCloudProfile|details|getFriendRemark|commonRelationships|friendClue|personalityLabels|educationHistory|getQqLevel|getLikeCount|getProfileLike|getPeerStats|energy|getFriendMutualMark|getQqShow|fetchShow|getFriendDress|getSelfDress|anonymousQuestions|getOnlineStatus|fetchOnlineStatus|qzoneSpaceProfile|sports)$/;

const GROUP_CATEGORY_RE =
  /^(groupDetail|groupExt|onlineGroupList|fetchOnlineGroupList|getGroupDetail|listAllGroups|listGroupDirectory|listExportGroups|listAnalysisGroups|getJoinInfo|joinValidation|joinProfile|extendedProfile|getGroupExt|listAllGroupsExt|messagePolicy|getMessagePolicy)$/;

const LOCAL_PROFILE_CATEGORY_RE =
  /^(profile|getProfile|getBuddy|getBotProfile|exactProfile|nickname|profilesByUids|listProfiles|listBuddies|listFriendsByIntimacy|listExportFriends|editableSelfProfile)$/;

const PROFILE_FIELD_MAP: Readonly<Record<string, string>> = {
  nick: 'nick',
  nickname: 'nick',
  remark: 'remark',
  signature: 'signature',
  gender: 'gender',
  age: 'age',
  qid: 'qid',
  avatarUrl: 'avatar',
  intimacy: 'intimacy',
  intimacyScore: 'intimacyScore',
  isFriend: 'relationship',
  categoryId: 'category',
};

const METRIC_FIELD_ALIASES: Readonly<Record<string, string>> = {
  likeCount: 'likes',
  schools: 'school',
  addedAt: 'addedAt',
  direction: 'direction',
  sourceGroup: 'sourceGroup',
};

const ROSTER_FIELD_ALIASES: Readonly<Partial<Record<GroupRosterExtraField, string>>> = {
  specialTitle: 'customTitle',
  permission: 'role',
  realLevel: 'realGroupLevel',
  joinTime: 'joinedAt',
  lastSentTime: 'lastSpeakAt',
  shutUpTime: 'muteUntil',
};

/** 群成员字段投影映射：共享 `GROUP_ROSTER_EXTRA_FIELDS` 并叠加本地/在线兼容别名。 */
const MEMBER_FIELD_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['card', 'card'],
  ['customTitle', 'customTitle'],
  ['adminFlag', 'role'],
  ['memberLevel', 'groupLevel'],
  ['level', 'groupLevel'],
  ['lastSpeakTime', 'lastSpeakAt'],
  ['muteUntil', 'muteUntil'],
  ['joinMethod', 'joinMethod'],
  ...GROUP_ROSTER_EXTRA_FIELDS.filter((field) => field !== 'unmapped').map(
    (field): readonly [string, string] => [field, ROSTER_FIELD_ALIASES[field] ?? field],
  ),
];

function objectRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function stableList(input: unknown, keys: readonly string[]): unknown {
  if (!Array.isArray(input)) return input;
  return input
    .map((item) => {
      if (!item || typeof item !== 'object') return item;
      const data = objectRecord(item);
      return Object.fromEntries(
        keys.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]),
      );
    })
    .sort((a, b) => {
      const left = String(JSON.stringify(a));
      const right = String(JSON.stringify(b));
      return left < right ? -1 : left > right ? 1 : 0;
    });
}

/**
 * 投影 `friendRosterItem`（`row.profile`）与 `getCloudProfile`（`row`）共用的云端基础资料字段。
 */
export function projectCommonProfile(
  source: Record<string, unknown>,
  add: (field: string, input: unknown) => void,
): void {
  const addDefined = (field: string, input: unknown) => {
    if (input !== undefined) add(field, input);
  };
  addDefined('signature', source.sign);
  addDefined('email', source.email);
  addDefined('phoneNum', source.phoneNum);
  addDefined('college', source.college);
  addDefined('age', source.age);
  addDefined('level', source.level);
  addDefined('gender', source.sex);
  if (['country', 'province', 'city'].some((key) => Object.hasOwn(source, key))) {
    add(
      'region',
      Object.fromEntries(
        ['country', 'province', 'city']
          .filter((key) => Object.hasOwn(source, key))
          .map((key) => [key, source[key]]),
      ),
    );
  }
  if (['birthdayYear', 'birthdayMonth', 'birthdayDay'].some((key) => Object.hasOwn(source, key))) {
    add('birthday', {
      ...(Object.hasOwn(source, 'birthdayYear') ? { birthYear: source.birthdayYear } : {}),
      ...(Object.hasOwn(source, 'birthdayMonth') ? { birthMonth: source.birthdayMonth } : {}),
      ...(Object.hasOwn(source, 'birthdayDay') ? { birthDay: source.birthdayDay } : {}),
    });
  }
  if (
    ['vipFlag', 'yearVipFlag', 'svipFlag', 'vipLevel'].some((key) => Object.hasOwn(source, key))
  ) {
    add(
      'vip',
      Object.fromEntries(
        ['vipFlag', 'yearVipFlag', 'svipFlag', 'vipLevel']
          .filter((key) => Object.hasOwn(source, key))
          .map((key) => [key, source[key]]),
      ),
    );
  }
  if (source.privilegeIcons !== undefined) add('privilegeIcons', source.privilegeIcons);
}

/** 联系人与群资料字段历史投影器；只返回实际出现的项目，不把缺字段当作清空。 */
export function projectContactHistoryFields(
  category: string,
  value: unknown,
  memberUid = '',
  groupCode = '',
  extraMigrations?: Readonly<Record<string, UnmappedFieldMigration>>,
): Array<[string, unknown]> {
  const migrations: Readonly<Record<string, UnmappedFieldMigration>> = extraMigrations
    ? { ...BUILTIN_MIGRATIONS, ...extraMigrations }
    : BUILTIN_MIGRATIONS;
  const name = category.split('.').at(-1) ?? category;
  const memberCategory = MEMBER_CATEGORY_RE.test(name);
  const personCategory = PERSON_CATEGORY_RE.test(name);
  const groupCategory = GROUP_CATEGORY_RE.test(name);
  if (
    memberUid
      ? !memberCategory
      : !personCategory && !groupCategory && !category.startsWith('metric.')
  )
    return [];
  // 无关的大名单和照片正文不解压，按批索引只投影当前对象实际需要的资料。
  if (typeof value === 'function') value = value();
  const entries: Array<[string, unknown]> = [];
  const add = (field: string, input: unknown) => {
    if (input === undefined || objectRecord(input).$type === 'undefined') return;
    if (entries.some(([key]) => key === field)) return;
    entries.push([field, input]);
  };
  const projectUnmapped = (scope: string, input: unknown) => {
    const bag = objectRecord(input);
    for (const [rawKey, rawVal] of Object.entries(bag)) {
      if (rawVal === undefined || objectRecord(rawVal).$type === 'undefined') continue;
      const migration = migrations[`${scope}.${rawKey}`];
      if (migration) {
        const nextVal = migration.transform ? migration.transform(rawVal) : rawVal;
        if (nextVal !== undefined) add(migration.field, nextVal);
        continue;
      }
      const safeKey = rawKey.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 48);
      if (safeKey) add(`raw_${scope}_${safeKey}`, rawVal);
    }
  };
  const row = objectRecord(value);
  const ext = objectRecord(row.extInfo);

  if (category.startsWith('metric.')) {
    const metricValue = Object.hasOwn(row, 'value') ? row.value : value;
    if (metricValue === null || metricValue === undefined) return [];
    const metric = category.slice(7);
    add(METRIC_FIELD_ALIASES[metric] ?? metric, metricValue);
    return entries;
  }

  if (memberUid) {
    const candidates = Array.isArray(value)
      ? value
      : Array.isArray(row.members)
        ? row.members
        : [row];
    const member = candidates
      .map(objectRecord)
      .find(
        (item) =>
          item.uid === memberUid &&
          (name !== 'listUserGroups' ||
            String(objectRecord(item.groupCode).value ?? item.groupCode) === groupCode),
      );
    if (!member) return [];
    for (const [source, field] of MEMBER_FIELD_ENTRIES) add(field, member[source]);
    projectUnmapped('fe7', member.unmapped);
    return entries;
  }

  if (groupCategory) {
    const addReturned = (field: string, input: unknown) => {
      if (input !== null) add(field, input);
    };
    if (name === 'messagePolicy' || name === 'getMessagePolicy') {
      addReturned('messagePolicy', row.policy ?? row.rawPolicy);
      return entries;
    }
    if (name === 'onlineGroupList' || name === 'fetchOnlineGroupList') {
      addReturned('groupName', row.groupName);
      for (const field of [
        'remark',
        'description',
        'richDescription',
        'memberCount',
        'ownerUid',
        'announcement',
        'shutUpAllTimestamp',
        'topTime',
        'selfMuteUntil',
        'messagePolicy',
      ])
        addReturned(field, row[field]);
      if (row.question !== undefined) addReturned('entranceQ', row.question);
      if (row.memberMax !== undefined) addReturned('maxMemberCount', row.memberMax);
      if (typeof row.createdAt === 'number' && row.createdAt > 1) add('createTime', row.createdAt);
      if (row.role !== undefined) addReturned('selfRole', row.role);
      projectUnmapped('fe5', row.unmapped);
      return entries;
    }
    addReturned('groupName', row.groupName ?? row.name);
    for (const field of [
      'remark',
      'description',
      'memberCount',
      'maxMemberCount',
      'activityScore',
      'ownerUid',
    ])
      addReturned(field, row[field]);
    addReturned('announcement', row.pinnedAnnounce ?? row.announcement);
    for (const field of ['createTime', 'joinedAt']) {
      if (typeof row[field] === 'number' && row[field] > 1) add(field, row[field]);
    }
    const labels: Record<string, unknown> = {};
    if (typeof row.labels === 'string')
      labels.labels = [...new Set(row.labels.split(/[,，、;；\s]+/).filter(Boolean))].sort();
    if (Array.isArray(row.customLabels))
      labels.customLabels = [
        ...new Set(
          row.customLabels.flatMap((label) => {
            const content = typeof label === 'string' ? label : objectRecord(label).content;
            return typeof content === 'string' && content.trim() ? [content.trim()] : [];
          }),
        ),
      ].sort();
    if (Object.keys(labels).length) add('labels', labels);
    addReturned(
      'entranceQ',
      row.entranceQ ?? (row.questionState === 'unavailable' ? undefined : row.question),
    );
    addReturned('joinOption', row.option);
    addReturned('addressName', row.addressName ?? objectRecord(row.address).name);
    addReturned('avatar', row.avatarUrl);
    const profile =
      name === 'joinProfile' || name === 'getJoinInfo' ? objectRecord(row.extensions) : row;
    for (const field of ['grade', 'activeMemberCount', 'freezeState', 'freezeReason'])
      addReturned(field, profile[field]);
    if (typeof profile.joinedAt === 'number' && profile.joinedAt > 1)
      add('joinedAt', profile.joinedAt);
    projectUnmapped('g88d', profile.unmapped);
    projectUnmapped('g88d', row.unmapped);
    return entries;
  }

  if (LOCAL_PROFILE_CATEGORY_RE.test(name)) {
    for (const [source, field] of Object.entries(PROFILE_FIELD_MAP)) add(field, row[source]);
    const sigTime = row.signatureTime ?? row.longNickTime ?? ext.signatureTime;
    if (typeof sigTime === 'number' && sigTime > 0) add('signatureTime', sigTime);
    if (['birthYear', 'birthMonth', 'birthDay'].some((key) => Object.hasOwn(row, key)))
      add(
        'birthday',
        Object.fromEntries(
          ['birthYear', 'birthMonth', 'birthDay']
            .filter((key) => Object.hasOwn(row, key))
            .map((key) => [key, row[key]]),
        ),
      );
    if (['country', 'province', 'city'].some((key) => Object.hasOwn(ext, key)))
      add(
        'region',
        Object.fromEntries(
          ['country', 'province', 'city']
            .filter((key) => Object.hasOwn(ext, key))
            .map((key) => [key, ext[key]]),
        ),
      );
    if (
      ['hometownCountry', 'hometownProvince', 'hometownCity'].some((key) => Object.hasOwn(ext, key))
    )
      add(
        'hometown',
        Object.fromEntries(
          ['hometownCountry', 'hometownProvince', 'hometownCity']
            .filter((key) => Object.hasOwn(ext, key))
            .map((key) => [key, ext[key]]),
        ),
      );
    else if (ext.hometown !== undefined && ext.hometown !== null) add('hometown', ext.hometown);
    for (const field of [
      'occupation',
      'school',
      'bloodType',
      'zodiac',
      'constellation',
      'education',
      'maritalStatus',
      'company',
      'email',
    ])
      add(field, ext[field]);
    if (
      Object.hasOwn(ext, 'isEnterprise') ||
      Object.hasOwn(ext, 'verified') ||
      Object.hasOwn(ext, 'enterpriseName')
    )
      add(
        'enterprise',
        Object.fromEntries(
          ['isEnterprise', 'verified', 'enterpriseName']
            .filter((key) => Object.hasOwn(ext, key))
            .map((key) => [key, ext[key]]),
        ),
      );
    if (
      name === 'getBotProfile' &&
      ['description', 'wakeCommand', 'welcome', 'commands'].some((key) => Object.hasOwn(row, key))
    )
      add(
        'botInfo',
        Object.fromEntries(
          ['description', 'wakeCommand', 'welcome', 'commands']
            .filter((key) => Object.hasOwn(row, key))
            .map((key) => [
              key,
              key === 'commands'
                ? stableList(row[key], ['id', 'command', 'description'])
                : row[key],
            ]),
        ),
      );
    add('labels', stableList(ext.interests, ['id', 'text']));
    add('photos', stableList(ext.album, ['photoId']));
    add('privileges', stableList(ext.privileges, ['bizId', 'opened', 'level']));
    add('marks', ext.interactMarks);
    add('relations', row.extRelation);
  }
  if (name === 'qzoneSpaceProfile') {
    if (Object.hasOwn(row, 'name') || Object.hasOwn(row, 'description'))
      add(
        'qzoneSpace',
        Object.fromEntries(
          ['name', 'description']
            .filter((key) => Object.hasOwn(row, key) && row[key] !== null)
            .map((key) => [key, row[key]]),
        ),
      );
  }
  if (name === 'sports') {
    if (Object.hasOwn(row, 'steps') || Object.hasOwn(row, 'rank') || Object.hasOwn(row, 'summary'))
      add(
        'sports',
        Object.fromEntries(
          ['steps', 'rank', 'summary']
            .filter((key) => Object.hasOwn(row, key) && row[key] !== null)
            .map((key) => [key, row[key]]),
        ),
      );
  }
  if (name === 'friendRosterItem') {
    add('nick', row.nickname);
    add('remark', row.remark);
    add('qid', row.qid);
    add('category', row.categoryId);
    if (row.disturbPresent) add('disturb', row.disturb);
    if (row.pinPresent) add('pin', { enabled: row.pin, time: row.pinTime ?? null });
    const care = objectRecord(row.specialCare);
    if (care.enabledPresent || care.zonePresent || care.ringPresent) {
      add('specialCare', {
        enabled: care.enabled ?? null,
        zone: care.zone ?? null,
        ring: care.ring ?? null,
      });
    }
    projectCommonProfile(objectRecord(row.profile), add);
    const metrics = objectRecord(row.metrics);
    add('intimacy', metrics.friendScore);
    add('intimacyScore', metrics.intimacyScore);
    add('isIntimate', metrics.isIntimate);
    add('intimateMarkIds', metrics.intimateMarkIds);
    add('mutualMarks', metrics.mutualMarks);
    add('mutualMarkSortInfo', metrics.sortInfo);
    projectUnmapped('fd4', metrics.unmapped);
    projectUnmapped('fd4', row.unmapped);
  }
  if (name === 'getCloudProfile') {
    add('nick', row.nickname);
    add('remark', row.remark);
    add('qid', row.qid);
    add('avatarProto', row.avatarProto);
    if (Array.isArray(row.region) && row.region.length > 0)
      add('regionCode', { path: row.region, text: row.regionText ?? null });
    projectCommonProfile(row, add);
    projectUnmapped('fe1', row.unmapped);
  }
  if (name === 'details') {
    for (const [source, field] of Object.entries({
      company: 'company',
      email: 'email',
      personalDescription: 'description',
      school: 'college',
      profession: 'occupation',
    })) {
      if (!objectRecord(row.errors)[source] && row[source] !== null) add(field, row[source]);
    }
    if (!objectRecord(row.errors).hometown && row.hometown !== undefined && row.hometown !== null)
      add('hometown', { path: row.hometown, text: row.hometownText ?? null });
    projectUnmapped('details', row.unmapped);
  }
  if (name === 'getFriendRemark') add('remark', typeof value === 'string' ? value : row.remark);
  if (name === 'commonRelationships') {
    const count = Object.hasOwn(row, 'attributeFriendCount')
      ? row.attributeFriendCount
      : row.friendCount;
    if (typeof count === 'number') add('commonFriends', count);
    if (Array.isArray(row.groups))
      add('commonGroups', stableList(row.groups, ['groupCode', 'name']));
    if (row.recentGroup !== undefined) add('recentCommonGroup', row.recentGroup);
    if (Array.isArray(row.dnaItems) && row.dnaItems.length > 0) add('commonDna', row.dnaItems);
    projectUnmapped('cf4', row.unmapped);
  }
  if (name === 'friendClue') {
    for (const field of ['addedAt', 'direction', 'source', 'sourceGroup'])
      add(field, row[field === 'sourceGroup' ? 'sourceGroupCode' : field]);
    if (row.verificationMessage !== undefined && row.verificationMessage !== null)
      add('verificationMessage', row.verificationMessage);
    if (row.canOpenSourceGroup !== undefined && row.canOpenSourceGroup !== null)
      add('canOpenSourceGroup', row.canOpenSourceGroup);
    if (row.rawDirection !== undefined && row.rawDirection !== null)
      add('rawDirection', row.rawDirection);
    projectUnmapped('clue', row.unmapped);
  }
  if (name === 'personalityLabels') add('labels', stableList(row.labels, ['id', 'text']));
  if (name === 'educationHistory') {
    add('school', row.items);
    projectUnmapped('edu', row.unmapped);
  }
  if (name === 'getQqLevel' && value !== null) add('level', value);
  if (name === 'getLikeCount' && value !== null) add('likes', value);
  if (name === 'getProfileLike') {
    const vote = objectRecord(row.voteInfo);
    const fav = objectRecord(row.favoriteInfo);
    if (typeof vote.totalCount === 'number') add('likes', vote.totalCount);
    if (Object.keys(vote).length > 0) add('likeDetail', vote);
    if (Object.keys(fav).length > 0) add('favoriteDetail', fav);
    if (row.field2 !== undefined) add('likeField2', row.field2);
    projectUnmapped('like', row.unmapped);
  }
  if (name === 'getPeerStats') {
    if (row.level !== null) add('level', row.level);
    if (row.likeCount !== null) add('likes', row.likeCount);
  }
  if (name === 'energy') {
    if (row.score !== null) add('energy', row.score);
    if (row.level !== undefined && row.level !== null) add('energyLevel', row.level);
    if (row.trend !== undefined && row.trend !== null) add('energyTrend', row.trend);
    if (row.display !== undefined && row.display !== null) add('energyDisplay', row.display);
    if (row.xyId !== undefined && row.xyId !== null) add('energyXyId', row.xyId);
    if (row.url !== undefined && row.url !== null) add('energyUrl', row.url);
    if (row.materialId !== undefined && row.materialId !== null)
      add('energyMaterialId', row.materialId);
    if (Array.isArray(row.extInfo) && row.extInfo.length > 0) add('energyExtInfo', row.extInfo);
    projectUnmapped('energy', row.unmapped);
  }
  if (name === 'getFriendMutualMark') add('marks', value);
  if (name === 'getQqShow' || name === 'fetchShow') {
    if (Object.hasOwn(row, 'url')) add('qqShow', row.hasShow === false ? null : row.url);
    if (row.displayStatus !== undefined && row.displayStatus !== null)
      add('qqShowDisplay', row.displayStatus);
    if (row.chatDisplayStatus !== undefined && row.chatDisplayStatus !== null)
      add('qqShowChatDisplay', row.chatDisplayStatus);
    projectUnmapped('qqShow', row.unmapped);
  }
  if (name === 'getFriendDress' || name === 'getSelfDress') add('dress', value);
  if (name === 'anonymousQuestions') add('questions', row.items);
  if (name === 'getOnlineStatus') add('status', row.displayStatus);
  if (
    name === 'fetchOnlineStatus' &&
    ['type', 'subType', 'customStatus'].some((key) => Object.hasOwn(row, key))
  )
    add(
      'status',
      Object.fromEntries(
        ['type', 'subType', 'customStatus']
          .filter((key) => Object.hasOwn(row, key))
          .map((key) => [key, row[key]]),
      ),
    );
  return entries;
}
