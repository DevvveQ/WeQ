import { useSyncExternalStore } from 'react';
import { DEFAULT_CONTACT_CARD, normalizeContactCard } from '@weq/service/contact-card';
const listeners = new Set<() => void>();
let revision = 0;
const seen = new Set<string>();
export const fixturePrivileges = [
  { bizId: 1, opened: true, level: 3, iconUrl: 'https://fixture.invalid/privilege-square.png' },
  { bizId: 2, opened: true, level: 2, iconUrl: 'https://fixture.invalid/privilege-wide.png' },
  { bizId: 3, opened: false, level: 1, iconUrl: 'https://fixture.invalid/privilege-closed.png' },
];
export const qa = {
  calls: [] as Array<{ path: string; input: Record<string, unknown> }>,
  settings: normalizeContactCard({
    visible: {
      pendant: new URLSearchParams(location.search).has('pendant'),
      qid: true,
      company: true,
      description: true,
      email: true,
      labels: true,
      common: true,
    },
    order: ['remark', 'qqNumber', 'qid', 'uid', 'signature'],
  }),
  account: '10001',
  config: 'source',
  online: true,
  mode: 'friend' as 'friend' | 'nonfriend' | 'unknown' | 'self' | 'bot' | 'enterprise' | 'clone',
  inGroup: true,
  muted: false,
  noRemark: new URLSearchParams(location.search).has('no-remark'),
  remark: '小林',
  groupName: '合成群',
  groupRemark: '群备注',
  categoryId: 1,
  role: 'owner' as 'owner' | 'admin' | 'member',
  failWrite: false,
  preferencesReady: !new URLSearchParams(location.search).has('preferences-loading'),
  failLabels: false,
  failYundong: false,
  loadingYundong: false,
  profileEnabled: false,
  noConversation: false,
  pendingProfiles: 0,
  notify() {
    revision++;
    for (const listener of listeners) listener();
  },
  configure(value: unknown) {
    qa.settings = normalizeContactCard(value);
    qa.notify();
  },
};
if (new URLSearchParams(location.search).has('minimal'))
  qa.settings = normalizeContactCard({
    visible: Object.fromEntries(
      Object.keys(DEFAULT_CONTACT_CARD.visible).map((key) => [key, false]),
    ),
  });
export function useFixture() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => revision,
  );
}
const result = (data?: unknown) => ({
  data,
  isLoading: false,
  isFetching: false,
  isSuccess: true,
  error: null,
  refetch: async () => ({ data }),
});
function yundongImage(color: string) {
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="22" fill="${color}"/><circle cx="24" cy="24" r="10" fill="rgba(255,255,255,.72)"/></svg>`,
  )}`;
}
function yundongRecordFixtures(todaySteps: number) {
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: 30 }, (_, index) => ({
    dateTimestamp: (base - (29 - index) * 86400000) / 1000 - 8 * 3600,
    daySteps: index === 29 ? todaySteps : index % 7 === 0 ? 0 : 4800 + ((index * 2711) % 15000),
    praiseCount: 0,
    praised: false,
    smartDeviceSummaries: [],
  }));
}
function yundongRankFixtures() {
  return [
    { uin: qa.account, nick: '合成名片昵称', steps: 12927 },
    { uin: '10002', nick: '林同学', steps: 11200 },
    { uin: '10003', nick: '示例好友甲', steps: 9800 },
    { uin: '10004', nick: '示例好友乙', steps: 8640 },
    { uin: '10005', nick: '示例好友丙', steps: 7200 },
  ].map((member, index) => ({
    ...member,
    icon: yundongImage(index === 0 ? '#2f9cff' : '#8fb7d9'),
    rank: index,
    phoneModel: '',
    praiseCount: 0,
    praised: false,
    state: 0,
    praiseTime: 0,
    gapSteps: 0,
    honorImage: '',
    deviceInfo: null,
  }));
}
function value(path: string, input: Record<string, unknown>) {
  if (path === 'account.qqWrite.memberDetails') {
    // 成员详情必须按群返回：否则切换群聊后在线读回会用上一个群的昵称/头衔覆盖当前群。
    const second = Number((input as { groupId?: number }).groupId) === 10004;
    return {
      uid: 'u_sample',
      uin: '10002',
      nick: '林同学',
      card: second ? '第二群昵称' : '群内小林',
      adminFlag: second ? 1 : 0,
      joinTime: second ? 1725206400 : 1725120000,
      lastSpeakTime: 1725217445,
      muteUntil: qa.muted ? 1893427200 : 0,
      memberLevel: second ? 12 : 8,
      customTitle: second ? '第二群头衔' : '',
    };
  }
  if (path === 'account.conversationBoundary')
    return { msgId: '101', msgSeq: '51', sendTime: 1725120000 };
  if (path === 'account.browseConversation')
    return {
      items: [
        {
          msgId: '102',
          msgSeq: '52',
          sendTime: '1725217445',
          content: input.filter ? '合成本群发言' : undefined,
        },
      ],
      hasMore: false,
      cursor: null,
    };
  if (path === 'account.qqActions.qzoneSpaceProfile') return null;
  if (path === 'account.listGroupEssenceSeqs') return [];
  const anchor = { kind: 'group', conv: '10003', id: '102', seq: '52', time: 1725217445 };
  const qaRecord = qa as unknown as Record<string, unknown>;
  let historyState = qaRecord.historyState as
    | Map<string, { status: string; background: boolean; pausedByUser?: boolean }>
    | undefined;
  if (!historyState) {
    historyState = new Map();
    qaRecord.historyState = historyState;
  }
  if (path === 'account.personHistory.control') {
    const target = input.target as { uid: string; scope: string; groupCode?: string };
    const key = `${target.uid}:${target.scope}:${target.groupCode ?? ''}`;
    const action = input.action as string;
    const prev = historyState.get(key) ?? {
      status: 'idle',
      background: false,
      pausedByUser: false,
    };
    const next =
      action === 'start' || action === 'restart'
        ? { status: 'running', background: false, pausedByUser: false }
        : action === 'pause'
          ? { status: 'paused', background: prev.background, pausedByUser: true }
          : action === 'background'
            ? { status: 'running', background: true, pausedByUser: false }
            : action === 'close' && !prev.background && prev.status === 'running'
              ? { status: 'paused', background: false, pausedByUser: false }
              : prev;
    historyState.set(key, next);
    return {
      ...next,
      scanned:
        next.status === 'idle'
          ? []
          : [
              ...(target.scope === 'all' || target.scope === 'c2c'
                ? [{ kind: 'c2c', scanned: 256, scannedTime: 1725217445, done: false }]
                : []),
              ...(target.scope !== 'c2c'
                ? [{ kind: 'group', scanned: 1024, scannedTime: 1725217445, done: false }]
                : []),
            ],
    };
  }
  if (path === 'account.personHistory.conversations')
    return (input.filter as { field: string }).field === 'nickname'
      ? [
          { last: anchor, count: 1 },
          { last: { ...anchor, conv: '10004' }, count: 2 },
        ]
      : [{ last: anchor, count: 1 }];
  if (path === 'account.personHistory.periods')
    return { rows: [{ first: anchor, last: anchor, count: 1 }] };
  if (path === 'account.personHistory.preview')
    return {
      mode: 'qq',
      deletedIds: [],
      hiddenIds: [],
      hasMore: false,
      nextCursor: null,
      items: [
        {
          kind: 'group',
          conv: input.conv,
          msgId: '102',
          msgSeq: '52',
          msgRandom: '12',
          senderUid: 'u_sample',
          senderUin: '10002',
          sendTime: '1725217445',
          elements: [{ type: 'text', data: { textContent: '按称呼筛选的消息' } }],
        },
      ],
    };
  if (path === 'account.personHistory.summary') {
    const target = input.target as { tab: string; scope: string };
    const point = anchor;
    const rows =
      target.tab === 'names' && target.scope !== 'c2c'
        ? [
            {
              field: 'nickname',
              value: '旧昵称',
              first: point,
              last: point,
              count: 3,
              inferred: 0,
            },
            {
              field: 'card',
              groupCode: '10003',
              groupName: '合成群',
              value: '旧群昵称',
              first: point,
              last: point,
              count: 1,
              inferred: 0,
            },
          ]
        : target.tab === 'devices'
          ? [
              {
                field: 'platform',
                value: 'Android',
                icon: 'android',
                count: 155,
                inferred: 152,
                first: { ...point, time: point.time - 64 * 86400 },
                last: point,
                children: [
                  ...['9.5.0.44475', '9.3.95.44050'].map((version, i) => {
                    const value = '小米手机 ' + (i + 1);
                    const stat = {
                      platform: 'Android',
                      count: i + 2,
                      inferred: i ? 0 : 2,
                      first: { ...point, time: point.time - 1200 },
                      last: point,
                    };
                    return {
                      ...stat,
                      field: 'device',
                      value,
                      icon: 'android',
                      children: [{ ...stat, field: 'version', device: value, value: version }],
                    };
                  }),
                  {
                    field: 'device',
                    value: '未识别设备',
                    platform: 'Android',
                    count: 150,
                    inferred: 150,
                    first: { ...point, time: point.time - 64 * 86400 },
                    last: point,
                  },
                ],
              },
            ]
          : [];
    const fullTarget = input.target as {
      uid: string;
      tab: string;
      scope: string;
      groupCode?: string;
    };
    const key = `${fullTarget.uid}:${fullTarget.scope}:${fullTarget.groupCode ?? ''}`;
    const state = historyState.get(key) ?? { status: 'idle', background: false };
    return {
      task: {
        ...state,
        scanned:
          state.status === 'idle'
            ? []
            : [
                ...(fullTarget.scope === 'all' || fullTarget.scope === 'c2c'
                  ? [{ kind: 'c2c', scanned: 256, scannedTime: 1725217445, done: false }]
                  : []),
                ...(fullTarget.scope !== 'c2c'
                  ? [{ kind: 'group', scanned: 1024, scannedTime: 1725217445, done: false }]
                  : []),
              ],
      },
      count: rows[0]?.count ?? 0,
      complete: false,
      rows,
      hints: [],
    };
  }
  const uin = String(input.uin || '10002');
  if (path === 'bootstrap.getSettings')
    return qa.preferencesReady ? { contactCard: qa.settings } : undefined;
  if (path === 'account.getAccountConfig') return { uin: qa.account, configId: qa.config };
  if (path === 'account.getGroupAlbumAccessState')
    return {
      qqOnline: true,
      attachEnabled: true,
      hasA2: true,
      hasD2: true,
      hasD2Key: true,
      hasGuid: true,
      ssoReady: true,
      source: { expectedAccountUin: qa.account, expectedAccountConfigId: qa.config },
    };
  if (path === 'account.getProfile' || path === 'account.getProfileByUin') return null;
  // 名片设置预览要「本人真实资料」，这里给当前登录账号的一份自述资料（不含任何示例联系人）。
  if (path === 'account.getSelfProfile')
    return {
      uid: 'u_self',
      uin: qa.account,
      nick: '本人的昵称',
      avatarUrl: '',
      signature: '这是我自己的签名，用来预览名片效果。',
      gender: 1,
      age: 31,
      birthYear: 1994,
      birthMonth: 3,
      birthDay: 8,
      qid: 'self-qid',
      customStatus: { desc: '在线' },
      extInfo: {
        country: '中国',
        province: '福建',
        city: '厦门',
        school: '自己的学校',
        degree: '本科',
        privileges: fixturePrivileges,
        interactMarks: [],
        album: [],
        interests: [],
      },
    };
  if (path === 'account.getCardDisplayNames')
    return {
      name: qa.mode === 'self' || String(input.target) === qa.account ? '我' : '林同学',
      remark:
        qa.noRemark || qa.mode === 'self' || String(input.target) === qa.account ? '' : qa.remark,
    };
  if (path === 'account.getBotProfile') return null;
  if (path === 'account.contactMetrics.history.fieldSummary')
    return {
      fields: input.memberUid
        ? ['card', 'customTitle']
        : ['nick', 'company', 'school', 'commonGroups', 'marks', 'labels', 'avatar'],
      pending: false,
    };
  if (path === 'account.contactMetrics.history.fieldVersions')
    return {
      rows: [
        {
          id: 2,
          first_at: 1794390000000,
          last_at: 1794390000000,
          value:
            input.field === 'avatar'
              ? 'http://qh.qlogo.cn/g?b=qq&ek=history-new&s='
              : input.field === 'company'
                ? '示例工作室'
                : '当前项目值',
        },
        {
          id: 1,
          first_at: 1794300000000,
          last_at: 1794300000000,
          value:
            input.field === 'avatar'
              ? 'https://thirdqq.qlogo.cn/g?b=sdk&nk=10002&s=0'
              : input.field === 'company'
                ? '以前的工作室'
                : '之前的项目值',
        },
      ],
      nextBefore: null,
    };
  if (path === 'account.listUserGroups')
    return [
      {
        groupCode: '10003',
        uid: 'u_sample',
        uin: '10002',
        card: '第一群昵称',
        nick: '林同学',
        joinTime: 1725120000,
        lastSpeakTime: 1794390000,
        muteUntil: null,
        adminFlag: 0,
        memberFlag: 0,
        customTitle: '第一群头衔',
        memberLevel: 8,
      },
      {
        groupCode: '10004',
        uid: 'u_sample',
        uin: '10002',
        card: '第二群昵称',
        nick: '林同学',
        joinTime: 1725206400,
        lastSpeakTime: 1794390000,
        muteUntil: null,
        adminFlag: 1,
        memberFlag: 0,
        customTitle: '第二群头衔',
        memberLevel: 12,
      },
    ];
  if (path === 'account.getGroupDetail')
    return {
      groupCode: input.groupCode,
      groupName: input.groupCode === '10004' ? '第二个合成群' : '合成群',
      ownerUid: 'u_owner',
    };
  if (path === 'account.qqWrite.peerState')
    return {
      friend: qa.mode === 'friend',
      role: qa.role,
      remark: (input.target as { kind?: string })?.kind === 'group' ? qa.groupRemark : qa.remark,
      groupName: qa.groupName,
    };
  if (path === 'account.qqWrite.friendRemarkState')
    return { uid: input.uid, remark: qa.noRemark ? '' : qa.remark };
  if (path === 'account.qqWrite.friendRoster')
    return {
      categories: [
        { id: 1, name: '朋友' },
        { id: 2, name: '同学' },
      ],
      friends: [{ uid: 'u_sample', categoryId: qa.categoryId }],
    };
  if (path === 'account.conversationBoundary')
    return qa.noConversation ? null : { msgId: '1', msgSeq: '1', sendTime: 1794390000 };
  if (path === 'account.dressup.peerQqShow')
    return new URLSearchParams(location.search).has('qqshow')
      ? { hasShow: true, url: 'https://fixture.invalid/qqshow.png' }
      : { hasShow: false, url: '' };
  if (path === 'account.mutualMark.get')
    return {
      totalNum: 3,
      lightUpNum: 2,
      rarityNum: 0,
      categories: [
        {
          id: 'common',
          name: '互动标识',
          totalNum: 3,
          lightUpNum: 2,
          marks: ['小船', '火花', '幸运字符'].map((name, index) => ({
            id: String(index),
            name,
            intro: '合成互动标识',
            level: 2,
            isLightup: index < 2,
            isWearing: index === 0,
            lightupDays: 12,
            actDays: 20,
            iconUrl: 'https://fixture.invalid/mark.png',
            levels: [],
          })),
        },
      ],
    };
  if (path === 'account.dressup.peerHome')
    return new URLSearchParams(location.search).has('pendant')
      ? { widgetUrl: 'https://fixture.invalid/contact-pendant.png' }
      : {};
  if (path === 'account.dressup.peerStats') return { level: 32, likeCount: 128 };
  if (path === 'account.qqActions.onlinePerson')
    return { uin, nickname: '合成资料', level: 64, sex: 'unknown', age: 0 };
  if (path === 'account.profileExtras.energy') return { targetUin: uin, score: 831, level: 987 };
  if (path === 'account.profileExtras.yundongActivity')
    return {
      targetUin: uin,
      profile: { uin, icon: '', nick: uin === qa.account ? '合成名片昵称' : '林同学' },
      step: {
        icon: yundongImage('#2f9cff'),
        name: '步行',
        steps: 12927,
        updateTimestamp: 1798216514,
        praiseCount: 2,
        praised: false,
        calorie: { calories: 646, prompt: '1.6个 薯条', icon: yundongImage('#ff9b42') },
        stepTitle: {
          title: '日行万里',
          emoji: yundongImage('#f3b23c'),
          nextTitle: '暴走模式',
          nextStep: 20001,
        },
        stepsChart: null,
        heartChart: null,
        device: null,
      },
      smartDeviceSummaries: [],
      activityRecordModules: [],
      smartDeviceBindRemind: false,
      aiAuthAuthorized: false,
    };
  if (path === 'account.profileExtras.yundongRecords')
    return { targetUin: uin, records: yundongRecordFixtures(12927) };
  if (path === 'account.profileExtras.yundongIndex')
    return {
      targetUin: uin,
      timestamp: Date.now(),
      newCalendarStart: 0,
      pageData: {
        honorRecords: [],
        isFollowed: false,
        stepModule: null,
        markModule: null,
        rankModule: { rankList: yundongRankFixtures(), focusedList: [] },
        news: '',
        isWelfareDay: false,
      },
      composeConfig: {},
      calendarData: null,
    };
  if (path === 'account.profileExtras.details')
    return {
      targetUin: uin,
      company: uin === qa.account ? '自己的公司' : '示例工作室',
      personalDescription: '合成说明\n保留换行。',
      email: uin === qa.account ? 'self@example.com' : 'sample@example.invalid',
      errors: {},
    };
  if (path === 'account.profileExtras.personalityLabels')
    return {
      targetUin: uin,
      closed: false,
      labels: [
        { id: 'empty', text: '没有照片的标签', photoCount: 0, photos: [], likeUsers: [], likes: 0 },
      ],
    };
  if (path === 'account.profileExtras.educationHistory')
    return {
      targetUin: uin,
      // 默认空列表；带 ?education=1 的审计页用两段合成经历压换行与分行。
      items: new URLSearchParams(location.search).has('education')
        ? [
            {
              index: 1,
              category: 3,
              schoolId: 'school',
              schoolName: '示例大学',
              departmentId: 'department',
              departmentName: '计算机学院',
              degree: 6,
              enrollmentYear: 2019,
              graduationYear: 2023,
              allowRecommend: 0,
              createSource: null,
              createdAt: null,
              updateSource: null,
              updatedAt: null,
              hidden: 0,
              verifyStatus: 2,
              verifyType: 1,
            },
            {
              index: 2,
              category: 3,
              schoolId: 'school2',
              schoolName: '示例附属中学',
              departmentId: null,
              departmentName: null,
              degree: 7,
              enrollmentYear: 2016,
              graduationYear: 2019,
              allowRecommend: 0,
              createSource: null,
              createdAt: null,
              updateSource: null,
              updatedAt: null,
              hidden: 1,
              verifyStatus: 0,
              verifyType: 0,
            },
          ]
        : [],
    };
  if (
    path === 'account.profileExtras.signatureHistory' ||
    path === 'account.profileExtras.anonymousQuestions'
  )
    return { targetUin: uin, items: [], nextCursor: null, hasMore: false, paginationError: null };
  if (path === 'account.qqWrite.commonRelationships')
    return { friendCount: 3, groups: [{ groupCode: '10003', name: '合成共同群' }] };
  if (path === 'account.qqWrite.friendClue')
    return {
      uid: input.uid,
      addedAt: 1794300000,
      direction: 'outgoing',
      source: '合成来源',
      sourceGroupCode: null,
      verificationMessage: '',
    };
  if (path === 'account.listLatest') return [{ msgId: '12', sendTime: '1794390000', elements: [] }];
  if (path === 'account.qzone.posts')
    return {
      list: [{ tid: '1', content: '合成空间预览', time: 1794390000, images: [], videos: [] }],
      total: 1,
    };
  if (path === 'account.intentSense.getStatus') return { profileEnabled: qa.profileEnabled };
  if (path === 'account.intentSense.getProfile')
    return {
      affinity: 70,
      tier: 3,
      trend: [],
      mbti: { letters: 'ENFP', dims: [], heuristic: true },
      radar: [
        { axis: '主动', value: 50 },
        { axis: '回应', value: 70 },
        { axis: '表达', value: 65 },
        { axis: '倾听', value: 60 },
        { axis: '分享', value: 80 },
      ],
      topics: [{ topic: '学习', count: 5 }],
      sampled: 8,
      analyzedSamples: 2,
      engine: 'heuristic',
    };
  if (path === 'account.contactMetrics.history.categories')
    return ['getProfile', 'commonRelationships', 'personalityLabels', 'listUserGroups'];
  if (path === 'account.contactMetrics.history.status')
    return { migrating: false, migrationErrors: [] };
  if (path === 'account.contactMetrics.history.list')
    return {
      rows: [
        {
          id: 1,
          category: input.category,
          first_at: 1794390000000,
          last_at: 1794390000000,
          source: 'local',
          completeness: 'partial',
        },
      ],
      nextBefore: null,
    };
  return undefined;
}
function record(path: string, input: Record<string, unknown>, once = false) {
  const key = JSON.stringify([qa.account, qa.config, path, input]);
  if (once && seen.has(key)) return;
  seen.add(key);
  qa.calls.push({ path, input });
}
function rpc(path: string[] = []): unknown {
  return new Proxy(() => {}, {
    get(_target, key) {
      const name = path.join('.');
      if (key === 'useUtils') return () => rpc();
      if (key === 'invalidate' || key === 'cancel') return async () => {};
      if (key === 'useQuery')
        return (input: Record<string, unknown> = {}, options: { enabled?: boolean } = {}) => {
          useFixture();
          if (options.enabled !== false) record(name, input, true);
          if (options.enabled !== false && name.startsWith('account.profileExtras.yundong')) {
            if (qa.loadingYundong)
              return {
                ...result(),
                data: undefined,
                isLoading: true,
                isInitialLoading: true,
                isFetching: true,
                error: null,
                refetch: async () => ({ data: value(name, input) }),
              };
            if (qa.failYundong)
              return {
                ...result(),
                data: undefined,
                isLoading: false,
                isInitialLoading: false,
                isFetching: false,
                error: new Error('合成运动读取失败'),
                refetch: async () => ({ data: value(name, input), isError: false }),
              };
          }
          const data = options.enabled === false ? undefined : value(name, input);
          return name.endsWith('personalityLabels') && qa.failLabels
            ? { ...result(), error: new Error('合成标签失败') }
            : {
                ...result(data),
                isInitialLoading: false,
                refetch: async () => ({ data: value(name, input) }),
              };
        };
      if (key === 'useInfiniteQuery')
        return (input: Record<string, unknown> = {}, options: { enabled?: boolean } = {}) => {
          useFixture();
          if (options.enabled !== false) record(name, input, true);
          return {
            ...result({
              pages:
                options.enabled === false || value(name, input) === undefined
                  ? []
                  : [value(name, input)],
            }),
            hasNextPage: false,
            isFetchNextPageError: false,
            fetchNextPage: async () => {},
          };
        };
      if (key === 'useMutation')
        return () => ({
          isLoading: false,
          error: null,
          mutateAsync: async (input: Record<string, unknown>) => {
            record(name, input);
            if (name === 'bootstrap.setContactCard') {
              qa.configure(input);
              return qa.settings;
            }
            if (qa.failWrite) throw new Error('合成保存失败');
            if (name === 'account.qqWrite.friendRemark') {
              qa.remark = String(input.remark);
              qa.noRemark = false;
            }
            if (name === 'account.qqWrite.groupRemark') qa.groupRemark = String(input.remark);
            if (name === 'account.qqWrite.groupName') qa.groupName = String(input.name);
            if (name === 'account.qqWrite.groupMemberMute') qa.muted = Number(input.duration) > 0;
            if (name === 'account.qqWrite.friendCategory') qa.categoryId = Number(input.categoryId);
            qa.notify();
            return { status: 'accepted' };
          },
        });
      if (key === 'query')
        return async (input: Record<string, unknown> = {}) => {
          record(name, input);
          if (name === 'account.getProfile' && new URLSearchParams(location.search).has('slow')) {
            qa.pendingProfiles++;
            await new Promise((resolve) => setTimeout(resolve, 2000));
            qa.pendingProfiles--;
          }
          return value(name, input);
        };
      if (key === 'subscribe')
        return (input: Record<string, unknown>, handlers: { onData: (value: unknown) => void }) => {
          record(name, input);
          let closed = false;
          queueMicrotask(() => {
            if (closed) return;
            if (name === 'backgroundTasks.onTaskPage') {
              handlers.onData('qa-page');
              return;
            }
            handlers.onData({
              kind: 'item',
              item: {
                revision: 101,
                url: 'https://fixture.invalid/qqshow.png',
                md5: 'fixture',
                bytes: 100,
              },
              scanned: 101,
              ceiling: 101,
            });
            handlers.onData({ kind: 'done', scanned: 101, ceiling: 101, truncated: false });
          });
          return {
            unsubscribe() {
              closed = true;
            },
          };
        };
      if (key === 'mutate')
        return async (input: Record<string, unknown> = {}) => {
          record(name, input);
          if (name === 'account.personHistory.control') return value(name, input);
        };
      if (key === 'getData') return () => undefined;
      return rpc([...path, String(key)]);
    },
  });
}
export const trpc = rpc();
export const client = rpc();
export function useQQWriteSession() {
  useFixture();
  return {
    binding: { expectedAccountUin: qa.account, expectedAccountConfigId: qa.config },
    available: qa.online,
    busy: false,
    result: null,
    run: async (action, _refresh, options) => {
      try {
        await action({ expectedAccountUin: qa.account, expectedAccountConfigId: qa.config });
        return options?.readback ? await options.readback() : true;
      } catch {
        return false;
      }
    },
  };
}
