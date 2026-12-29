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

/** 自包含投影器，随历史 worker 序列化执行；只返回实际出现的项目，不把缺字段当作清空。 */
export function projectContactHistoryFields(
  category: string,
  value: unknown,
  memberUid = '',
  groupCode = '',
  extraMigrations?: Readonly<Record<string, UnmappedFieldMigration>>,
): Array<[string, unknown]> {
  // 内联内置迁移表，确保随 worker 序列化执行时不依赖外部模块闭包。
  const builtinMigrations: Record<string, UnmappedFieldMigration> = {
    // 示例（未来查清语义时按此格式新增并递增 FIELD_INDEX_FORMAT）：
    // 'g88d.tag_92': { field: 'msgLimitFrequency' },
  };
  const migrations: Record<string, UnmappedFieldMigration> = extraMigrations
    ? { ...builtinMigrations, ...extraMigrations }
    : builtinMigrations;
  const name = category.split('.').at(-1) ?? category;
  const memberCategory =
    /^(member|members|memberJoinMethod|listUserGroups|listMembersInGroup|listLeftMembersInGroup|listMembersByLevel|searchMembersInGroup|getMemberInfo|getMembersByUids|getMembersByUins|listAnalysisMembers|listExportMembers)$/.test(
      name,
    );
  const personCategory =
    /^(profile|getProfile|getBuddy|getBotProfile|exactProfile|nickname|profilesByUids|listProfiles|listBuddies|listFriendsByIntimacy|listExportFriends|editableSelfProfile|friendRosterItem|getCloudProfile|details|getFriendRemark|commonRelationships|friendClue|personalityLabels|educationHistory|getQqLevel|getLikeCount|getProfileLike|getPeerStats|energy|getFriendMutualMark|getQqShow|fetchShow|getFriendDress|getSelfDress|anonymousQuestions|getOnlineStatus|fetchOnlineStatus|qzoneSpaceProfile|sports)$/.test(
      name,
    );
  const groupCategory =
    /^(groupDetail|groupExt|onlineGroupList|fetchOnlineGroupList|getGroupDetail|listAllGroups|listGroupDirectory|listExportGroups|listAnalysisGroups|getJoinInfo|joinValidation|joinProfile|extendedProfile|getGroupExt|listAllGroupsExt|messagePolicy|getMessagePolicy)$/.test(
      name,
    );
  if (
    memberUid
      ? !memberCategory
      : !personCategory && !groupCategory && !category.startsWith('metric.')
  )
    return [];
  // 无关的大名单和照片正文不解压，按批索引只投影当前对象实际需要的资料。
  if (typeof value === 'function') value = value();
  const entries: Array<[string, unknown]> = [];
  const object = (input: unknown): Record<string, unknown> =>
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const add = (field: string, input: unknown) => {
    if (input === undefined || object(input).$type === 'undefined') return;
    if (entries.some(([key]) => key === field)) return;
    entries.push([field, input]);
  };
  const projectUnmapped = (scope: string, input: unknown) => {
    const bag = object(input);
    for (const [rawKey, rawVal] of Object.entries(bag)) {
      if (rawVal === undefined || object(rawVal).$type === 'undefined') continue;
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
  const row = object(value);
  const fieldMap: Record<string, string> = {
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
  const ext = object(row.extInfo);
  const stableList = (input: unknown, keys: string[]) =>
    Array.isArray(input)
      ? input
          .map((item) => {
            if (!item || typeof item !== 'object') return item;
            const data = object(item);
            return Object.fromEntries(
              keys.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]),
            );
          })
          .sort((a, b) => {
            const left = String(JSON.stringify(a));
            const right = String(JSON.stringify(b));
            return left < right ? -1 : left > right ? 1 : 0;
          })
      : input;
  if (category.startsWith('metric.')) {
    const metricValue = Object.hasOwn(row, 'value') ? row.value : value;
    if (metricValue === null || metricValue === undefined) return [];
    const metric = category.slice(7);
    // 纯刷新时间戳哨兵不投影进字段历史，避免与真实资料（如 QQ 秀 URL、群策略）混在同字段下。
    if (metric === 'qqShow' || metric === 'profileDetails' || metric === 'groupList') return [];
    add(
      (
        {
          likeCount: 'likes',
          schools: 'school',
          addedAt: 'addedAt',
          direction: 'direction',
          sourceGroup: 'sourceGroup',
        } as Record<string, string>
      )[metric] ?? metric,
      metricValue,
    );
    return entries;
  }
  if (memberUid) {
    const candidates = Array.isArray(value)
      ? value
      : Array.isArray(row.members)
        ? row.members
        : [row];
    const member = candidates
      .map(object)
      .find(
        (item) =>
          item.uid === memberUid &&
          (name !== 'listUserGroups' ||
            String(object(item.groupCode).value ?? item.groupCode) === groupCode),
      );
    if (!member) return [];
    for (const [source, field] of Object.entries({
      card: 'card',
      customTitle: 'customTitle',
      specialTitle: 'customTitle',
      adminFlag: 'role',
      permission: 'role',
      memberLevel: 'groupLevel',
      level: 'groupLevel',
      realLevel: 'realGroupLevel',
      globalGroupLevel: 'globalGroupLevel',
      globalGroupPoint: 'globalGroupPoint',
      titleId: 'titleId',
      specialTitleExpireTime: 'specialTitleExpireTime',
      autoRemark: 'autoRemark',
      honorIds: 'honorIds',
      specialConcerned: 'specialConcerned',
      specialShield: 'specialShield',
      memberShowFlag: 'memberShowFlag',
      memberShowNewFlag: 'memberShowNewFlag',
      userShowFlag: 'userShowFlag',
      userShowFlagNew: 'userShowFlagNew',
      mssVipType: 'mssVipType',
      bigClubFlag: 'bigClubFlag',
      creditLevel: 'creditLevel',
      memberFlag: 'memberFlag',
      memberFlagEx: 'memberFlagEx',
      memberMobileFlag: 'memberMobileFlag',
      memberFlagEx2: 'memberFlagEx2',
      joinTime: 'joinedAt',
      lastSpeakTime: 'lastSpeakAt',
      lastSentTime: 'lastSpeakAt',
      muteUntil: 'muteUntil',
      shutUpTime: 'muteUntil',
      joinMethod: 'joinMethod',
    }))
      add(field, member[source]);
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
            const content = typeof label === 'string' ? label : object(label).content;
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
    addReturned('addressName', row.addressName ?? object(row.address).name);
    addReturned('avatar', row.avatarUrl);
    const profile = name === 'joinProfile' || name === 'getJoinInfo' ? object(row.extensions) : row;
    for (const field of ['grade', 'activeMemberCount', 'freezeState', 'freezeReason'])
      addReturned(field, profile[field]);
    if (typeof profile.joinedAt === 'number' && profile.joinedAt > 1)
      add('joinedAt', profile.joinedAt);
    projectUnmapped('g88d', profile.unmapped);
    projectUnmapped('g88d', row.unmapped);
    return entries;
  }
  if (
    /^(profile|getProfile|getBuddy|getBotProfile|exactProfile|nickname|profilesByUids|listProfiles|listBuddies|listFriendsByIntimacy|listExportFriends|editableSelfProfile)$/.test(
      name,
    )
  ) {
    for (const [source, field] of Object.entries(fieldMap)) add(field, row[source]);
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
    const care = object(row.specialCare);
    if (care.enabledPresent || care.zonePresent || care.ringPresent) {
      add('specialCare', {
        enabled: care.enabled ?? null,
        zone: care.zone ?? null,
        ring: care.ring ?? null,
      });
    }
    const pub = object(row.profile);
    add('signature', pub.sign);
    add('email', pub.email);
    add('phoneNum', pub.phoneNum);
    add('college', pub.college);
    add('age', pub.age);
    add('level', pub.level);
    add('gender', pub.sex);
    if (['country', 'province', 'city'].some((key) => Object.hasOwn(pub, key)))
      add(
        'region',
        Object.fromEntries(
          ['country', 'province', 'city']
            .filter((key) => Object.hasOwn(pub, key))
            .map((key) => [key, pub[key]]),
        ),
      );
    if (['birthdayYear', 'birthdayMonth', 'birthdayDay'].some((key) => Object.hasOwn(pub, key)))
      add('birthday', {
        ...(Object.hasOwn(pub, 'birthdayYear') ? { birthYear: pub.birthdayYear } : {}),
        ...(Object.hasOwn(pub, 'birthdayMonth') ? { birthMonth: pub.birthdayMonth } : {}),
        ...(Object.hasOwn(pub, 'birthdayDay') ? { birthDay: pub.birthdayDay } : {}),
      });
    if (['vipFlag', 'yearVipFlag', 'svipFlag', 'vipLevel'].some((key) => Object.hasOwn(pub, key)))
      add(
        'vip',
        Object.fromEntries(
          ['vipFlag', 'yearVipFlag', 'svipFlag', 'vipLevel']
            .filter((key) => Object.hasOwn(pub, key))
            .map((key) => [key, pub[key]]),
        ),
      );
    if (pub.privilegeIcons !== undefined) add('privilegeIcons', pub.privilegeIcons);
    const metrics = object(row.metrics);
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
    add('signature', row.sign);
    add('email', row.email);
    add('phoneNum', row.phoneNum);
    add('college', row.college);
    add('age', row.age);
    add('level', row.level);
    add('gender', row.sex);
    add('avatarProto', row.avatarProto);
    if (Array.isArray(row.region) && row.region.length > 0)
      add('regionCode', { path: row.region, text: row.regionText ?? null });
    if (['country', 'province', 'city'].some((key) => Object.hasOwn(row, key)))
      add(
        'region',
        Object.fromEntries(
          ['country', 'province', 'city']
            .filter((key) => Object.hasOwn(row, key))
            .map((key) => [key, row[key]]),
        ),
      );
    if (['birthdayYear', 'birthdayMonth', 'birthdayDay'].some((key) => Object.hasOwn(row, key)))
      add('birthday', {
        ...(Object.hasOwn(row, 'birthdayYear') ? { birthYear: row.birthdayYear } : {}),
        ...(Object.hasOwn(row, 'birthdayMonth') ? { birthMonth: row.birthdayMonth } : {}),
        ...(Object.hasOwn(row, 'birthdayDay') ? { birthDay: row.birthdayDay } : {}),
      });
    if (['vipFlag', 'yearVipFlag', 'svipFlag', 'vipLevel'].some((key) => Object.hasOwn(row, key)))
      add(
        'vip',
        Object.fromEntries(
          ['vipFlag', 'yearVipFlag', 'svipFlag', 'vipLevel']
            .filter((key) => Object.hasOwn(row, key))
            .map((key) => [key, row[key]]),
        ),
      );
    if (row.privilegeIcons !== undefined) add('privilegeIcons', row.privilegeIcons);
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
      if (!object(row.errors)[source] && row[source] !== null) add(field, row[source]);
    }
    if (!object(row.errors).hometown && row.hometown !== undefined && row.hometown !== null)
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
    const vote = object(row.voteInfo);
    const fav = object(row.favoriteInfo);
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
