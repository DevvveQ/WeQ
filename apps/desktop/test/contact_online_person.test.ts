import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ContactContent,
  ContactIdentity,
} from '../src/renderer/src/components/contactProfile/ContactContent';
import { ProfileCardControls } from '../src/renderer/src/components/ProfileCardControls';
import { ProfilePageHeader } from '../src/renderer/src/components/contactProfile/ProfilePageHeader';
import {
  clearContactOnlinePersonStateForTest,
  useContactProfileRefresh,
} from '../src/renderer/src/hooks/useContactOnlinePerson';
import { DEFAULT_CONTACT_CARD, normalizeContactCard } from '@weq/service/contact-card';
import { ConversationDirectoryContext } from '../src/renderer/src/lib/conversationDirectory';
import { ConversationSettingsNavigationContext } from '../src/renderer/src/lib/conversationSettingsNavigation';
import { useAvatarUrl } from '../src/renderer/src/hooks/useAvatarUrl';
import { QzoneNavigationContext } from '../src/renderer/src/lib/qzoneNavigation';
import type { ProfilePerson } from '../src/renderer/src/hooks/useContactCard';

const state = vi.hoisted(() => ({
  onlinePerson: vi.fn(),
  spaceProfile: vi.fn(),
  peerQqShow: vi.fn(),
  getCardDisplayNames: vi.fn(),
  details: vi.fn(),
  region: vi.fn(),
  education: vi.fn(),
  peerStats: vi.fn(),
  online: true,
}));

vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    available: state.online,
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'source' },
  }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    account: {
      getCardDisplayNames: { query: state.getCardDisplayNames },
      qqActions: {
        onlinePerson: { query: state.onlinePerson },
        qzoneSpaceProfile: { query: state.spaceProfile },
      },
      dressup: {
        peerQqShow: { query: state.peerQqShow },
        peerHome: { query: async () => ({}) },
      },
      conversationBoundary: { query: async () => null },
      getProfile: { query: async () => null },
      getProfileByUin: { query: async () => null },
    },
  },
  trpc: {
    account: {
      getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: 'source' } }) },
      getOnlineStatus: { useQuery: () => ({ data: undefined }) },
      profileExtras: {
        details: { useQuery: state.details },
        region: { useQuery: state.region },
        educationHistory: { useQuery: state.education },
        energy: { useQuery: () => ({ data: undefined }) },
        personalityLabels: { useQuery: () => ({ data: undefined }) },
        sports: { useQuery: () => ({ data: undefined }) },
        signatureHistory: { useInfiniteQuery: () => ({ data: { pages: [] }, hasNextPage: false }) },
      },
      dressup: { peerStats: { useQuery: state.peerStats } },
      mutualMark: { get: { useQuery: () => ({ data: undefined }) } },
      qqWrite: {
        commonRelationships: { useQuery: () => ({ data: undefined }) },
        friendClue: { useQuery: () => ({ data: undefined }) },
        peerState: { useQuery: () => ({ data: undefined }) },
        friendRemarkState: { useQuery: () => ({ data: undefined }) },
        friendRoster: { useQuery: () => ({ data: undefined }) },
      },
    },
    useUtils: () => ({}),
  },
}));

const sparsePerson: ProfilePerson = {
  id: 'u_stranger',
  uid: 'u_stranger',
  displayName: '10002',
  username: 'u_stranger',
  identityLabel: 'QQ',
  identityValue: '10002',
  avatarUrl: null,
  createdAt: '',
  isFriend: false,
  friendshipKnown: true,
};

const cachedPerson: ProfilePerson = {
  ...sparsePerson,
  nick: '旧昵称',
  displayName: '旧昵称',
  qid: 'old-qid',
  signature: '旧签名',
  gender: 1,
  age: 20,
  extInfo: {
    occupation: 2,
    country: '中国',
    province: '广东',
    city: '深圳',
    school: '旧学校',
    degree: '本科',
    privileges: [],
    interactMarks: [],
    album: [],
    interests: [],
  },
};

const fullSettings = normalizeContactCard({
  visible: {
    ...DEFAULT_CONTACT_CARD.visible,
    qid: true,
    signature: true,
    gender: true,
    age: true,
    occupation: true,
    region: true,
    school: true,
    qqShow: true,
  },
});

function renderTree(client: QueryClient, node: React.ReactNode) {
  return h(
    QueryClientProvider,
    { client },
    h(
      ConversationDirectoryContext.Provider,
      {
        value: {
          real: [],
          virtual: [],
          profileConversationExists: () => false,
          onVirtual: vi.fn(),
          onCreate: vi.fn(),
        },
      },
      node,
    ),
  );
}

describe('名片在线基础资料补全、冷却与强刷', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    clearContactOnlinePersonStateForTest();
    state.online = true;
    state.getCardDisplayNames.mockResolvedValue({ name: '云端昵称', remark: '' });
    state.spaceProfile.mockReset().mockResolvedValue({ name: '', description: '', personal: {} });
    state.onlinePerson.mockResolvedValue({
      uin: 10002,
      uid: 'u_stranger',
      nickname: '云端昵称',
      remark: '',
      qid: 'cloud-qid',
      sign: '云端签名',
      sex: 'female',
      age: 25,
      level: 40,
      robotCandidate: false,
    });
    state.peerQqShow.mockResolvedValue({ hasShow: false, url: '' });
    state.details.mockReturnValue({
      data: undefined,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    });
    state.region.mockReturnValue({
      data: undefined,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    });
    state.education.mockReturnValue({
      data: undefined,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    });
    state.peerStats.mockReturnValue({ data: undefined, isFetching: false, error: null });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('完整资料复用空间个人档，名片按开关显示并打开同一个空间', async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const openSpace = vi.fn();
    const onNavigate = vi.fn();
    const person = { ...cachedPerson, extInfo: { ...cachedPerson.extInfo!, bloodType: 1 } };
    state.spaceProfile.mockResolvedValue({
      name: '合成空间',
      description: '第一行\n第二行',
      relationship: '恋爱中',
      personal: {
        bloodType: 'AB',
        hometown: '杭州',
        company: '合成公司',
        companyRegion: '浙江 杭州',
        companyAddress: '示例路',
      },
    });
    const fields = [
      'bloodType',
      'relationshipStatus',
      'region',
      'company',
      'companyRegion',
      'companyAddress',
      'qzoneName',
      'qzoneDescription',
    ] as const;
    function render(full: boolean, settings = DEFAULT_CONTACT_CARD) {
      return act(async () => {
        root.render(
          renderTree(
            queryClient,
            h(
              QzoneNavigationContext.Provider,
              { value: openSpace },
              h(ContactContent, { person, settings, full, fields: [...fields], onNavigate }),
            ),
          ),
        );
      });
    }
    await render(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.spaceProfile).toHaveBeenCalledWith(
      {
        expectedAccountUin: '10001',
        expectedAccountConfigId: 'source',
        hostUin: '10002',
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(host.querySelector('[data-profile-field="bloodType"]')?.textContent).toContain('A 型');
    expect(host.textContent).toContain('家乡杭州');
    expect(host.textContent).toContain('公司合成公司');
    expect(host.querySelector('[data-profile-field="companyAddress"]')?.textContent).toContain(
      '示例路',
    );
    expect(host.querySelector('[data-profile-field="relationshipStatus"]')?.textContent).toContain(
      '恋爱中',
    );
    expect(
      host.querySelector('[data-profile-field="qzoneName"]')?.closest('section')?.textContent,
    ).toContain('QQ 账号');
    expect(host.querySelector('[data-profile-field="qzoneDescription"] .is-summary')).toBeNull();
    await render(
      false,
      normalizeContactCard({ visible: { qzoneName: false, qzoneDescription: false } }),
    );
    expect(host.textContent).not.toContain('合成空间');
    await render(
      false,
      normalizeContactCard({ visible: { qzoneName: true, qzoneDescription: true } }),
    );
    expect(
      host.querySelector('[data-profile-field="qzoneDescription"] .is-summary')?.textContent,
    ).toBe('第一行\n第二行');
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[data-profile-field="qzoneName"] button')!.click(),
    );
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(openSpace).toHaveBeenCalledWith('10002', '旧昵称');
    expect(state.spaceProfile).toHaveBeenCalledTimes(1);
  });

  it('缺失 QID、签名、性别、年龄时只合并发一次 onlinePerson，短时间重开不重复补全', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T01:00:00+08:00'));

    const client1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        renderTree(
          client1,
          h(
            'div',
            null,
            h(ContactIdentity, { person: sparsePerson, settings: fullSettings, cardBody: true }),
            h(ContactContent, { person: sparsePerson, settings: fullSettings }),
          ),
        ),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(state.onlinePerson).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('cloud-qid');
    expect(host.textContent).toContain('云端签名');
    expect(host.textContent).toContain('女');
    expect(host.textContent).toContain('25 岁');

    // 即使重新打开卡片（甚至新建 QueryClient），在冷却窗口内不再自动发包。
    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        renderTree(
          client2,
          h(
            'div',
            null,
            h(ContactIdentity, { person: sparsePerson, settings: fullSettings, cardBody: true }),
            h(ContactContent, { person: sparsePerson, settings: fullSettings }),
          ),
        ),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.onlinePerson).toHaveBeenCalledTimes(1);

    // 超过 5 分钟冷却窗口后允许再次按需补全。
    vi.advanceTimersByTime(5 * 60_000 + 1000);
    const client3 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        renderTree(
          client3,
          h(
            'div',
            null,
            h(ContactIdentity, { person: sparsePerson, settings: fullSettings, cardBody: true }),
            h(ContactContent, { person: sparsePerson, settings: fullSettings }),
          ),
        ),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.onlinePerson).toHaveBeenCalledTimes(2);
  });

  it('按钮位于右上栏最左侧，点击强刷同时刷新头像、QQ 秀与云端覆盖资料', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let detailsData: unknown;
    let regionData: unknown;
    state.details.mockImplementation(() => ({
      data: detailsData,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    }));
    state.region.mockImplementation(() => ({
      data: regionData,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    }));

    function Harness() {
      const { canRefresh, refreshing, refresh } = useContactProfileRefresh(cachedPerson);
      const avatar = useAvatarUrl(
        'https://thirdqq.qlogo.cn/g?b=sdk&nk=10002&s=0',
        true,
        'big',
        cachedPerson.identityValue,
      );
      return h(
        'div',
        { 'data-avatar': avatar ?? '' },
        h(ProfileCardControls, {
          onRefresh: canRefresh ? () => void refresh() : undefined,
          refreshing,
          onExpand: vi.fn(),
          onClose: vi.fn(),
        }),
        h(
          ConversationSettingsNavigationContext.Provider,
          { value: vi.fn() },
          h(ProfilePageHeader, {
            title: '联系人资料',
            identity: h(ContactIdentity, {
              person: cachedPerson,
              settings: fullSettings,
              cardBody: true,
            }),
            onRefresh: canRefresh ? () => void refresh() : undefined,
            refreshing,
            onClose: vi.fn(),
            conversationSettings: { kind: 'c2c', conv: 'u_stranger', title: '旧昵称' },
          }),
        ),
        h(ContactContent, { person: cachedPerson, settings: fullSettings }),
      );
    }

    await act(async () => root.render(renderTree(queryClient, h(Harness))));
    await act(async () => {
      await Promise.resolve();
    });

    // 本地已有全部基础字段时，冷打开不主动打 onlinePerson。
    expect(state.onlinePerson).not.toHaveBeenCalled();

    const cardButtons = [...host.querySelectorAll('.weq-profile-card-controls > button')].map((b) =>
      b.getAttribute('aria-label'),
    );
    expect(cardButtons).toEqual(['刷新资料', '打开完整资料页', '关闭']);

    const toolbarButtons = [...host.querySelectorAll('.weq-profile-page-toolbar > button')].map(
      (b) => b.getAttribute('title'),
    );
    expect(toolbarButtons).toEqual(['刷新资料', '会话设置', '关闭资料']);

    detailsData = { targetUin: '10002', profession: 1, school: '新云端大学', errors: {} };
    regionData = { targetUin: '10002', regionText: '中国 四川 成都' };

    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '.weq-profile-card-controls > button[aria-label="刷新资料"]',
        )!
        .click();
      await Promise.resolve();
    });

    expect(state.onlinePerson).toHaveBeenCalledWith(
      expect.objectContaining({ uin: '10002', force: true }),
    );
    expect(state.peerQqShow).toHaveBeenCalledWith(
      expect.objectContaining({ uin: '10002', force: true }),
    );
    expect(host.querySelector('[data-avatar]')?.getAttribute('data-avatar')).toContain(
      '_weq_avatar_remote=1',
    );
    expect(host.textContent).toContain('cloud-qid');
    expect(host.textContent).toContain('云端签名');
    expect(host.textContent).toContain('女');
    expect(host.textContent).toContain('25 岁');
    expect(host.textContent).toContain('计算机／互联网／通信');
    expect(host.textContent).toContain('中国 四川 成都');
    expect(host.textContent).toContain('新云端大学');
  });
});
