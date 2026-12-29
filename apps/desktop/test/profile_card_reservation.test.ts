import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTACT_CARD } from '@weq/service/contact-card';
import type { ProfilePerson } from '../src/renderer/src/hooks/useContactCard';

const state = vi.hoisted(() => ({
  onlineFetching: false,
  spaceFetching: false,
  statsFetching: false,
  statsError: null as Error | null,
  statsData: undefined as { level?: number; likeCount?: number } | undefined,
  labelsFetching: false,
  labelsError: null as Error | null,
  labelsData: undefined as
    | { targetUin: string; labels: Array<{ id: string; name: string }> }
    | undefined,
  onlineData: undefined as
    | { sex?: 'male' | 'female' | 'unknown'; age: number; sign: string }
    | undefined,
  spaceData: undefined as
    | { name: string; description: string; personal: Record<string, never> }
    | undefined,
  commonFetching: false,
  commonError: null as Error | null,
  commonData: undefined as
    | {
        attributeFriendCount?: number;
        friendCount?: number;
        friendError?: string;
        groupError?: string;
        groups?: Array<{ groupCode: string; name: string }>;
      }
    | undefined,
  detailsData: undefined as
    | {
        targetUin: string;
        hometownText?: string | null;
        errors: Record<string, string | undefined>;
      }
    | undefined,
  detailsError: null as Error | null,
  detailsFetching: false,
  memberJoinMethod: vi.fn(async () => null as string | null),
  botProfile: vi.fn(async () => ({
    uid: 'u_bot',
    uin: '2854196306',
    nick: '合成机器人',
    avatarUrl: '',
    description: '本地机器人简介',
    welcome: '',
    wakeCommand: '',
    themeColor: '',
    commands: [],
  })),
  retry: vi.fn(),
  historyEnabled: false,
}));

vi.mock('../src/renderer/src/components/contactProfile/ContactFieldHistory.shared', async () => {
  const actual = await vi.importActual<
    typeof import('../src/renderer/src/components/contactProfile/ContactFieldHistory.shared')
  >('../src/renderer/src/components/contactProfile/ContactFieldHistory.shared');
  return {
    ...actual,
    useContactFieldHistoryAvailable: (label: string, field?: string) => {
      const available = actual.useContactFieldHistoryAvailable(label, field);
      return state.historyEnabled || available;
    },
  };
});

vi.mock('../src/renderer/src/components/qq-actions/shared.shared', () => ({
  withQQAccountScope: (component: unknown) => component,
}));

vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    available: true,
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'source' },
  }),
}));

vi.mock('../src/renderer/src/hooks/useContactOnlinePerson', () => ({
  useContactOnlinePerson: () => ({
    data: state.onlineData,
    isFetching: state.onlineFetching,
    forceRefreshed: false,
  }),
}));

vi.mock('../src/renderer/src/hooks/useQzoneSpaceProfile', () => ({
  useQzoneSpaceProfile: () => ({
    data: state.spaceData,
    isFetching: state.spaceFetching,
  }),
}));

vi.mock('../src/renderer/src/hooks/useContactCard', () => ({
  PROFILE_QUERY_OPTIONS: { staleTime: 60_000, refetchOnWindowFocus: false, retry: false },
  useContactDress: () => ({ data: undefined }),
  useContactQqShow: () => ({ data: undefined }),
  useContactStats: () => ({
    data: state.statsData,
    isFetching: state.statsFetching,
    error: state.statsError,
    refetch: state.retry,
  }),
}));

vi.mock('../src/renderer/src/hooks/useGroupMemberUnmute', () => ({
  useGroupMemberUnmute: () => ({
    muted: false,
    until: 0,
    available: false,
    canModerate: false,
    busy: false,
    unmute: vi.fn(),
    member: { uid: 'u_peer', joinTime: 1725120000, memberFlag: 0 },
    memberTarget: {
      expectedAccountUin: '10001',
      expectedAccountConfigId: 'source',
      groupId: 20001,
      uid: 'u_peer',
    },
    memberLoading: true,
  }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getCardDisplayNames: { query: async () => null },
      getBotProfile: { query: state.botProfile },
      qqWrite: { memberJoinMethod: { query: state.memberJoinMethod } },
    },
  },
  trpc: {
    useUtils: () => ({}),
    account: {
      getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: 'source' } }) },
      getOnlineStatus: { useQuery: () => ({ data: undefined }) },
      profileExtras: {
        details: {
          useQuery: () => ({
            data: state.detailsData,
            error: state.detailsError,
            isFetching: state.detailsFetching,
            refetch: state.retry,
          }),
        },
        region: {
          useQuery: () => ({
            data: undefined,
            error: null,
            isFetching: false,
            refetch: state.retry,
          }),
        },
        educationHistory: {
          useQuery: () => ({
            data: undefined,
            error: null,
            isFetching: false,
            refetch: state.retry,
          }),
        },
        personalityLabels: {
          useQuery: () => ({
            data: state.labelsData,
            error: state.labelsError,
            isFetching: state.labelsFetching,
            refetch: state.retry,
          }),
        },
        energy: { useQuery: () => ({ data: undefined }) },
        sports: { useQuery: () => ({ data: undefined }) },
      },
      qqWrite: {
        commonRelationships: {
          useQuery: () => ({
            data: state.commonData,
            error: state.commonError,
            isFetching: state.commonFetching,
            refetch: state.retry,
          }),
        },
        friendClue: { useQuery: () => ({ data: undefined, error: null, isFetching: false }) },
      },
      mutualMark: { get: { useQuery: () => ({ data: undefined }) } },
    },
  },
}));

import {
  ContactContent,
  ContactGroupContent,
  ContactIdentityBody,
} from '../src/renderer/src/components/contactProfile/ContactContent';
import { CommonRelationships } from '../src/renderer/src/components/qq-actions/CommonRelationships';
import {
  RelationshipDirectoryContext,
  type RelationshipDirectory,
} from '../src/renderer/src/lib/contactRelationship';

const basePerson: ProfilePerson = {
  id: 'u_peer',
  uid: 'u_peer',
  nick: '合成昵称',
  displayName: '合成昵称',
  username: 'u_peer',
  identityLabel: 'QQ',
  identityValue: '10002',
  avatarUrl: null,
  createdAt: '',
  isFriend: true,
  friendshipKnown: true,
};

const friendDirectory: RelationshipDirectory = {
  friends: new Map([['u_peer', {}]]),
  friendsComplete: true,
  groups: new Map(),
};

describe('名片异步字段预留与不预留策略', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    state.onlineFetching = false;
    state.spaceFetching = false;
    state.statsFetching = false;
    state.statsError = null;
    state.statsData = undefined;
    state.labelsFetching = false;
    state.labelsError = null;
    state.labelsData = undefined;
    state.onlineData = undefined;
    state.spaceData = undefined;
    state.commonFetching = false;
    state.commonError = null;
    state.commonData = undefined;
    state.detailsData = undefined;
    state.detailsError = null;
    state.detailsFetching = false;
    state.memberJoinMethod.mockResolvedValue(null);
    state.historyEnabled = false;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    host.remove();
    vi.unstubAllGlobals();
  });

  async function renderContact(
    person: ProfilePerson,
    visible: Partial<typeof DEFAULT_CONTACT_CARD.visible>,
    options: { localOnly?: boolean; directory?: RelationshipDirectory } = {},
  ) {
    const settings = {
      ...DEFAULT_CONTACT_CARD,
      visible: { ...DEFAULT_CONTACT_CARD.visible, ...visible },
    };
    await act(async () =>
      root.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(
            RelationshipDirectoryContext.Provider,
            { value: options.directory ?? friendDirectory },
            h(ContactContent, { person, settings, localOnly: options.localOnly }),
          ),
        ),
      ),
    );
  }

  it('高覆盖率异步字段（性别、年龄、生日、星座、QQ 等级）加载中预留占位，无结果后隐藏', async () => {
    state.onlineFetching = true;
    state.spaceFetching = true;
    state.statsFetching = true;
    await renderContact(basePerson, {
      gender: true,
      age: true,
      birthday: true,
      constellation: true,
      level: true,
    });
    for (const field of ['gender', 'age', 'birthday', 'constellation', 'level']) {
      expect(
        host.querySelector(`[data-profile-field="${field}"] [data-status="loading"]`),
      ).not.toBeNull();
    }

    state.onlineFetching = false;
    state.spaceFetching = false;
    state.statsFetching = false;
    await renderContact(basePerson, {
      gender: true,
      age: true,
      birthday: true,
      constellation: true,
      level: true,
    });
    for (const field of ['gender', 'age', 'birthday', 'constellation', 'level']) {
      expect(
        host.querySelector(`[data-profile-field="${field}"] .weq-profile-data-row`),
      ).toBeNull();
    }
  });

  it('兴趣标签仅对好友在加载中预留占位，非好友不预留；好友报错态显示图标', async () => {
    state.labelsFetching = true;
    await renderContact(basePerson, { labels: true }, { directory: friendDirectory });
    expect(
      host.querySelector('[data-profile-field="labels"] [data-status="loading"]'),
    ).not.toBeNull();

    state.labelsFetching = false;
    state.labelsError = new Error('合成失败');
    await renderContact(basePerson, { labels: true }, { directory: friendDirectory });
    expect(
      host.querySelector('[data-profile-field="labels"] button[data-status="error"]'),
    ).not.toBeNull();
    expect(host.textContent).not.toContain('暂无当前资料');

    state.labelsFetching = true;
    state.labelsError = null;
    await renderContact(
      { ...basePerson, isFriend: false },
      { labels: true },
      {
        directory: { friends: new Map(), friendsComplete: true, groups: new Map() },
      },
    );
    expect(host.querySelector('[data-profile-field="labels"] .weq-profile-data-row')).toBeNull();
  });

  it('SignatureRow 加载中只显示图标，不与「未设置」同时出现；localOnly 不误触占位', async () => {
    state.onlineFetching = true;
    await act(async () =>
      root.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(
            RelationshipDirectoryContext.Provider,
            { value: friendDirectory },
            h(ContactIdentityBody, {
              person: { ...basePerson, signature: '' },
              settings: DEFAULT_CONTACT_CARD,
            }),
          ),
        ),
      ),
    );
    expect(host.querySelector('[data-status="loading"]')).not.toBeNull();
    expect(host.textContent).not.toContain('未设置');

    await act(async () =>
      root.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(
            RelationshipDirectoryContext.Provider,
            { value: friendDirectory },
            h(ContactIdentityBody, {
              person: { ...basePerson, signature: '' },
              settings: DEFAULT_CONTACT_CARD,
              localOnly: true,
            }),
          ),
        ),
      ),
    );
    expect(host.querySelector('[data-status="loading"]')).toBeNull();
  });

  it('已确认无值后的后台 refetch 不再重新弹出 loading 行', async () => {
    state.onlineFetching = true;
    state.spaceFetching = true;
    state.statsFetching = true;
    state.onlineData = { sex: 'unknown', age: 0, sign: '' };
    state.spaceData = { name: '', description: '', personal: {} };
    state.statsData = {};
    await renderContact(basePerson, {
      gender: true,
      age: true,
      birthday: true,
      constellation: true,
      level: true,
    });
    for (const field of ['gender', 'age', 'birthday', 'constellation', 'level']) {
      expect(
        host.querySelector(`[data-profile-field="${field}"] [data-status="loading"]`),
      ).toBeNull();
    }
  });

  it('本地字段 botDescription 在 localOnly 下不再被当作网络自动字段跳过', async () => {
    await renderContact(
      { ...basePerson, id: 'u_bot', uid: 'u_bot', kind: 'bot', identityValue: '2854196306' },
      { botDescription: true },
      { localOnly: true },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(state.botProfile).toHaveBeenCalledWith(expect.objectContaining({ uid: 'u_bot' }));
    expect(host.textContent).toContain('本地机器人简介');
  });

  it('ExtraField 家乡报错时使用 AsyncFieldStatusIcon，不把错误文本当成值渲染', async () => {
    state.detailsData = {
      targetUin: '10002',
      hometownText: null,
      errors: { hometown: 'OIDB error 500' },
    };
    await renderContact(basePerson, { region: true });
    expect(host.textContent).not.toContain('OIDB error 500');
    const retry = host.querySelector<HTMLButtonElement>('button[data-status="error"]');
    expect(retry?.title).toContain('家乡读取失败');
    await act(async () => retry!.click());
    expect(state.retry).toHaveBeenCalledOnce();
  });

  it('MemberJoinMethod 纯本地查询加载中与暂无记录时均不占位', async () => {
    let resolveJoin!: (value: string | null) => void;
    state.memberJoinMethod.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveJoin = resolve;
        }),
    );
    const person: ProfilePerson = {
      ...basePerson,
      profileContext: {
        groupCode: '20001',
        groupName: '合成群',
        member: { joinedAt: '2024-09-01T00:00:00.000Z' },
      },
    };
    await act(async () =>
      root.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(
            RelationshipDirectoryContext.Provider,
            { value: friendDirectory },
            h(ContactGroupContent, {
              person,
              settings: {
                ...DEFAULT_CONTACT_CARD,
                visible: { ...DEFAULT_CONTACT_CARD.visible, joinedAt: true },
              },
            }),
          ),
        ),
      ),
    );
    expect(host.textContent).not.toContain('进群方式');
    expect(host.querySelector('[data-status="loading"]')).toBeNull();
    await act(async () => {
      resolveJoin(null);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(host.textContent).not.toContain('进群方式');
    expect(host.textContent).not.toContain('未知（暂无入群记录）');
  });

  it('CommonRelationships 加载中预留两行并使用图标状态，错误态（含历史字段）无暂无资料文案且可重试', async () => {
    state.historyEnabled = true;
    state.commonFetching = true;
    await act(async () =>
      root.render(
        h(QueryClientProvider, { client: queryClient }, h(CommonRelationships, { uin: '10002' })),
      ),
    );
    expect(host.querySelectorAll('[data-status="loading"]')).toHaveLength(2);
    expect(host.textContent).not.toContain('读取中');
    expect(host.textContent).not.toContain('0');

    state.commonFetching = false;
    state.commonError = new Error('合成失败');
    await act(async () =>
      root.render(
        h(QueryClientProvider, { client: queryClient }, h(CommonRelationships, { uin: '10002' })),
      ),
    );
    expect(host.textContent).not.toContain('暂无当前资料');
    expect(host.querySelectorAll('[data-status="loading"]')).toHaveLength(0);
    const retries = [...host.querySelectorAll<HTMLButtonElement>('button[data-status="error"]')];
    expect(retries).toHaveLength(2);
    expect(retries[0]?.title).toContain('共同关系读取失败');
    await act(async () => retries[0]!.click());
    expect(state.retry).toHaveBeenCalledOnce();
  });
});
