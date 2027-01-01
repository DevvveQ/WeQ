import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOME_SETTINGS } from '@weq/service/home-settings';
import { acceptPreferences, retryPreferences } from '../src/renderer/src/lib/clientPreferences';
import { ChatHome } from '../src/renderer/src/views/ChatHome';
import {
  computeSolarRingGeometry,
  formatHitokotoSource,
  formatHomeMoment,
} from '../src/renderer/src/views/chatHome.helpers';
import { HomeSettingsSection } from '../src/renderer/src/components/settings/HomeSettingsSection';
import { SETTINGS_GROUPS } from '../src/renderer/src/components/settings/navigation';
import {
  findLinkedAppEntry,
  searchAppEntries,
} from '../src/renderer/src/components/search/appSearchCatalog';
import { navigationEntries } from '../src/renderer/src/lib/appNavigation';
import { TitleBar } from '../src/renderer/src/im-template/template/TitleBar';
import {
  findSettingElement,
  revealSetting,
} from '../src/renderer/src/components/settings/searchTarget';
import { MAIN_VIEW_NAVIGATE_EVENT } from '../src/renderer/src/views/FeatureExperiencesHost.shared';
import {
  clearPendingOnThisDayAnchor,
  consumePendingOnThisDayAnchor,
  type OnThisDayCalendarNavigationPayload,
} from '../src/renderer/src/views/on-this-day/navigationAnchor';
import type { OnThisDayCapsuleSummaryPayload } from '../src/renderer/src/views/on-this-day/ChatHomeOnThisDayCapsule';

const fixture = vi.hoisted(() => ({
  home: {
    showHome: true,
    preferQqShow: true,
    showTags: true,
    showGreeting: true,
    showHitokoto: true,
    showOnThisDay: true,
    blockedWords: [] as string[],
  },
  qqShow: { hasShow: false, url: '', displayStatus: 0 as number | null | undefined, expiresAt: 1 },
  qqShowEnabled: false,
  save: vi.fn(),
  invalidate: vi.fn(),
  sampleEnabled: false,
  hitokoto: {
    data: [{ text: '今天也要开心', from: '日常' }],
    isFetching: false,
    isFetchedAfterMount: true,
  },
  onThisDaySummary: undefined as OnThisDayCapsuleSummaryPayload | undefined,
}));
vi.mock('../src/renderer/src/hooks/useContactCard', () => ({
  useContactQqShow: (_: string, enabled: boolean) => {
    fixture.qqShowEnabled = enabled;
    return { data: fixture.qqShow };
  },
}));
vi.mock('../src/renderer/src/components/dressPieces', () => ({
  AvatarOrb: ({ widgetUrl }: { widgetUrl: string }) =>
    createElement('div', { 'data-avatar': true, 'data-widget': widgetUrl }),
  CardBackdrop: () => null,
  ScreenRain: () => null,
  TagRing: ({ tags }: { tags: unknown[] }) => createElement('div', { 'data-tags': tags.length }),
}));
vi.mock('../src/renderer/src/components/SelfProfileAvatar', () => ({
  SelfProfileAvatar: ({ children }: { children?: unknown }) => createElement('div', null, children),
}));
vi.mock('../src/renderer/src/components/OnlineStatus', () => ({
  OnlineStatus: () => null,
}));
vi.mock('../src/renderer/src/components/VipBadge', () => ({
  VipBadge: () => null,
}));
vi.mock('../src/renderer/src/components/RestrictedMode', () => ({
  RestrictedModeIndicator: () => null,
}));
vi.mock('../src/renderer/src/components/DataSaverMenu', () => ({
  DataSaverMenu: () => null,
}));
vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    clientState: {
      patch: {
        mutate: async (patch: Record<string, unknown>) => ({
          revision: 1,
          values: patch,
          records: {},
        }),
      },
    },
  },
  trpc: {
    useUtils: () => ({
      bootstrap: {
        getSettings: {
          setData: (_: unknown, updater: (data: unknown) => unknown) =>
            updater({ home: fixture.home }),
        },
      },
      account: { sampleHitokoto: { invalidate: fixture.invalidate } },
    }),
    bootstrap: {
      getSettings: { useQuery: () => ({ data: { home: fixture.home }, isError: false }) },
      setHomeSettings: { useMutation: () => ({ mutateAsync: fixture.save, isLoading: false }) },
    },
    account: {
      getHomeDress: {
        useQuery: () => ({ data: { tags: ['标签'], widgetUrl: 'https://example.com/widget.png' } }),
      },
      sampleHitokoto: {
        useQuery: (_: unknown, options: { enabled: boolean }) => {
          fixture.sampleEnabled = options.enabled;
          return fixture.hitokoto;
        },
      },
      onThisDay: {
        summary: {
          useQuery: () => ({ data: fixture.onThisDaySummary, isLoading: false }),
        },
      },
    },
  },
}));

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await act(async () => {
    retryPreferences();
    await new Promise((resolve) => setTimeout(resolve, 0));
    acceptPreferences({ epoch: `home-${Date.now()}`, revision: 0, values: {}, records: {} }, false);
  });
  fixture.home = { ...DEFAULT_HOME_SETTINGS, blockedWords: [] };
  fixture.qqShow = { ...fixture.qqShow, hasShow: false, url: '', displayStatus: 0 };
  fixture.hitokoto = {
    data: [{ text: '今天也要开心', from: '日常' }],
    isFetching: false,
    isFetchedAfterMount: true,
  };
  fixture.onThisDaySummary = undefined;
  clearPendingOnThisDayAnchor();
  fixture.save.mockReset().mockImplementation(async (patch) => {
    fixture.home = { ...fixture.home, ...patch };
    return fixture.home;
  });
  fixture.invalidate.mockReset();
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(component: typeof HomeSettingsSection | typeof ChatHome) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = () => act(() => root.render(createElement(component, { nickname: '测试' })));
  render();
  return {
    host,
    render,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function wordsEditor() {
  const input = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="一言屏蔽词（每行一个）"]',
  );
  return input?.closest('[hidden]') ? null : input;
}

function openWords(host: HTMLElement) {
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="一言屏蔽词"]')!.click());
  return wordsEditor()!;
}

describe('主页显示与偏好', () => {
  it('关闭一言隐藏屏蔽词但保留内容，搜索回到一言开关，重开恢复草稿', () => {
    fixture.home.blockedWords = ['保留词'];
    const invalidDraft = '草稿词'.repeat(70);
    const view = mount(HomeSettingsSection);
    try {
      const input = openWords(view.host);
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          input,
          invalidDraft,
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      fixture.home = { ...fixture.home, showHitokoto: false };
      view.render();
      expect(wordsEditor()).toBeNull();
      expect(view.host.querySelector('[aria-label="一言屏蔽词"]')).toBeNull();
      expect(
        findSettingElement(view.host, { settingId: 'home-blocked-words' })?.dataset.settingId,
      ).toBe('home-hitokoto');
      fixture.home = { ...fixture.home, showHitokoto: true };
      view.render();
      expect(wordsEditor()).toBeNull();
      expect(openWords(view.host).value).toBe(invalidDraft);
      expect(fixture.home.blockedWords).toEqual(['保留词']);
      expect(fixture.save).not.toHaveBeenCalled();
    } finally {
      view.close();
    }
  });
  it('搜索一言屏蔽词打开浮层并聚焦输入，Esc 收起后焦点回到图标', () => {
    const view = mount(HomeSettingsSection);
    let cleanup: ReturnType<typeof revealSetting> | undefined;
    try {
      const trigger = view.host.querySelector('[aria-label="一言屏蔽词"]');
      act(() => {
        cleanup = revealSetting(view.host, { settingId: 'home-hitokoto' });
      });
      expect(document.activeElement).toBe(
        view.host.querySelector('[role="switch"][aria-label="一言"]'),
      );
      expect(wordsEditor()).toBeNull();
      cleanup?.();
      act(() => {
        cleanup = revealSetting(view.host, { settingId: 'home-blocked-words' });
      });
      const editor = wordsEditor()!;
      expect(document.activeElement).toBe(editor);
      act(() =>
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      expect(wordsEditor()).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      cleanup?.();
      view.close();
    }
  });
  it('主页独立成页，搜索可定位屏蔽词', () => {
    expect(SETTINGS_GROUPS.find(({ id }) => id === 'appearance')?.sections).toContain('home');
    expect(searchAppEntries('一言屏蔽词')[0]?.target).toMatchObject({
      section: 'home',
      settingId: 'home-blocked-words',
    });
    expect(searchAppEntries('优先展示 QQ 秀')[0]?.target).toMatchObject({
      section: 'home',
      settingId: 'home-prefer-qqshow',
    });
    expect(searchAppEntries('隐藏主页')[0]?.target).toMatchObject({
      section: 'home',
      settingId: 'home-show',
    });
    expect(
      searchAppEntries('往年今日').some(
        (e) =>
          e.target.kind === 'setting' &&
          e.target.section === 'home' &&
          e.target.settingId === 'home-on-this-day',
      ),
    ).toBe(true);
  });
  it('关闭显示主页禁用子开关并收起屏蔽词浮层，同时联动搜索、移动更多与顶栏图标', async () => {
    const view = mount(HomeSettingsSection);
    try {
      openWords(view.host);
      await act(async () =>
        view.host
          .querySelector<HTMLButtonElement>('[role="switch"][aria-label="显示主页"]')!
          .click(),
      );
      expect(fixture.save).toHaveBeenLastCalledWith({ showHome: false });
      view.render();
      const showSwitch = view.host.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label="显示主页"]',
      )!;
      expect(showSwitch.disabled).toBe(false);
      expect(showSwitch.getAttribute('aria-checked')).toBe('false');
      for (const label of ['优先展示 QQ 秀', '个性标签', '问候语', '一言', '那年今日']) {
        expect(
          view.host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)
            ?.disabled,
        ).toBe(true);
      }
      expect(wordsEditor()).toBeNull();
      expect(view.host.querySelector('[aria-label="一言屏蔽词"]')).toBeNull();
      expect(
        findSettingElement(view.host, { settingId: 'home-blocked-words' })?.dataset.settingId,
      ).toBe('home-hitokoto');
    } finally {
      view.close();
    }

    // 导航与全局搜索：隐藏主页跳转项，但保留设置页入口
    expect(navigationEntries('mobile-more', false, true).some((e) => e.id === 'home')).toBe(true);
    expect(navigationEntries('mobile-more', false, false).some((e) => e.id === 'home')).toBe(false);
    expect(searchAppEntries('主页', false, true).some((e) => e.id === 'general.home')).toBe(true);
    expect(searchAppEntries('主页', false, false).some((e) => e.id === 'general.home')).toBe(false);
    expect(
      searchAppEntries('主页', false, false).some(
        (e) => e.target.kind === 'setting' && e.target.section === 'home',
      ),
    ).toBe(true);
    expect(findLinkedAppEntry('general.home', true)).toBeDefined();
    expect(findLinkedAppEntry('general.home', false)).toBeUndefined();

    // 顶栏已移除重复 Logo 按钮，保留用户信息与拖拽区
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const user = {
      id: 'self:10001',
      identityLabel: 'UIN',
      identityValue: '10001',
      username: 'uin-10001',
      displayName: '测试用户',
      avatarUrl: null,
    };
    try {
      act(() => root.render(createElement(TitleBar, { user })));
      expect(host.querySelector('.app-title-bar-logo-wrap')).toBeNull();
      expect(host.querySelector('.app-title-bar-user')).not.toBeNull();
      expect(host.querySelector('.app-title-bar-drag')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
  it.each([0, 2, null, undefined])('QQ 秀展示状态为 %s 时只显示头像与挂件', (displayStatus) => {
    fixture.qqShow = {
      ...fixture.qqShow,
      hasShow: true,
      displayStatus,
      url: 'https://images.qqshow.gtimg.com/fixture.png',
    };
    const view = mount(ChatHome);
    try {
      expect(view.host.querySelector('.weq-chathome-qqshow')).toBeNull();
      expect(view.host.querySelector('[data-avatar]')?.getAttribute('data-widget')).toContain(
        'widget.png',
      );
    } finally {
      view.close();
    }
  });
  it('QQ 默认展示 QQ 秀时，主页在加载前和关闭后显示头像', () => {
    fixture.qqShow = {
      ...fixture.qqShow,
      hasShow: true,
      displayStatus: 1,
      url: 'https://images.qqshow.gtimg.com/fixture.png',
      expiresAt: 1,
    };
    const view = mount(ChatHome);
    try {
      const stage = view.host.querySelector('.weq-chathome-stage');
      const tags = stage!.querySelector('[data-tags]');
      const image = stage!.querySelector<HTMLImageElement>('.weq-chathome-qqshow')!;
      expect(image.hidden).toBe(true);
      expect(stage!.querySelector('[data-avatar]')).not.toBeNull();
      act(() => image.dispatchEvent(new Event('load')));
      expect(image.hidden).toBe(false);
      expect(stage!.querySelector('[data-avatar]')).toBeNull();
      expect(stage!.querySelector('[data-tags]')).toBe(tags);
      fixture.home = { ...fixture.home, preferQqShow: false };
      view.render();
      expect(fixture.qqShowEnabled).toBe(false);
      expect(stage!.querySelector('.weq-chathome-qqshow')).toBeNull();
      expect(stage!.querySelector('[data-avatar]')).not.toBeNull();
    } finally {
      view.close();
    }
  });
  it('没有 QQ 秀、图片失败及切换形象时均保留头像，不让失败状态污染新图片', () => {
    const view = mount(ChatHome);
    try {
      expect(view.host.querySelector('.weq-chathome-qqshow')).toBeNull();
      fixture.qqShow = {
        ...fixture.qqShow,
        hasShow: true,
        displayStatus: 1,
        url: 'https://images.qqshow.gtimg.com/one.png',
        expiresAt: 1,
      };
      view.render();
      const image = view.host.querySelector('.weq-chathome-qqshow')!;
      act(() => image.dispatchEvent(new Event('error')));
      expect(view.host.querySelector('.weq-chathome-qqshow')).toBeNull();
      expect(view.host.querySelector('[data-avatar]')).not.toBeNull();
      fixture.qqShow = { ...fixture.qqShow, url: 'https://images.qqshow.gtimg.com/two.png' };
      view.render();
      const next = view.host.querySelector<HTMLImageElement>('.weq-chathome-qqshow')!;
      act(() => next.dispatchEvent(new Event('load')));
      expect(next.hidden).toBe(false);
      fixture.qqShow = { ...fixture.qqShow, url: 'https://images.qqshow.gtimg.com/three.png' };
      view.render();
      expect(view.host.querySelector<HTMLImageElement>('.weq-chathome-qqshow')!.hidden).toBe(true);
      expect(view.host.querySelector('[data-avatar]')).not.toBeNull();
    } finally {
      view.close();
    }
  });
  it('那年今日开关默认开启并按单字段即时保存', async () => {
    const view = mount(HomeSettingsSection);
    try {
      const toggle = view.host.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label="那年今日"]',
      )!;
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      await act(async () => toggle.click());
      expect(fixture.save).toHaveBeenLastCalledWith({ showOnThisDay: false });
      view.render();
      expect(toggle.getAttribute('aria-checked')).toBe('false');
    } finally {
      view.close();
    }
  });
  it('QQ 秀开关仅保存主页偏好，不修改聊天头像开关', async () => {
    const view = mount(HomeSettingsSection);
    try {
      await act(async () =>
        view.host.querySelector<HTMLButtonElement>('[aria-label="优先展示 QQ 秀"]')!.click(),
      );
      expect(fixture.save).toHaveBeenLastCalledWith({ preferQqShow: false });
    } finally {
      view.close();
    }
  });
  it('有个性标签仍显示一言，三个开关独立生效', () => {
    const view = mount(ChatHome);
    try {
      expect(view.host.querySelectorAll('.weq-home-tag')).toHaveLength(1);
      expect(view.host.querySelector('h1')).not.toBeNull();
      expect(view.host.textContent).toContain('今天也要开心');
      fixture.home = { ...fixture.home, showTags: false, showGreeting: false };
      view.render();
      expect(view.host.querySelectorAll('.weq-home-tag')).toHaveLength(0);
      expect(view.host.querySelector('h1')).toBeNull();
      expect(view.host.textContent).toContain('今天也要开心');
      fixture.home = { ...fixture.home, showHitokoto: false };
      view.render();
      expect(fixture.sampleEnabled).toBe(false);
      expect(view.host.querySelector('.weq-chathome-hitokoto')).toBeNull();
    } finally {
      view.close();
    }
  });
  it('新的屏蔽词立即隐藏旧缓存句子', () => {
    fixture.home.blockedWords = ['日常'];
    const view = mount(ChatHome);
    try {
      expect(view.host.querySelector('.weq-chathome-hitokoto')).toBeNull();
    } finally {
      view.close();
    }
  });
  it('开关只提交单字段，屏蔽词停止输入后自动保存并刷新一言', async () => {
    const view = mount(HomeSettingsSection);
    try {
      await act(async () =>
        view.host.querySelector<HTMLButtonElement>('[aria-label="个性标签"]')!.click(),
      );
      expect(fixture.save).toHaveBeenLastCalledWith({ showTags: false });
      const input = openWords(view.host);
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          input,
          '剧透\n SPOILER \nspoiler\n',
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(fixture.save).toHaveBeenCalledTimes(1);
      expect(view.host.querySelector('button[type="submit"]')).toBeNull();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 650));
      });
      expect(fixture.save).toHaveBeenLastCalledWith({ blockedWords: ['剧透', 'SPOILER'] });
      expect(fixture.invalidate).toHaveBeenCalledTimes(1);
    } finally {
      view.close();
    }
  });
  it('后台重读不覆盖屏蔽词草稿，保存失败时保留输入', async () => {
    const view = mount(HomeSettingsSection);
    try {
      const input = openWords(view.host);
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          input,
          '尚未保存',
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      fixture.home = { ...fixture.home, blockedWords: ['后台更新'] };
      view.render();
      expect(input.value).toBe('尚未保存');
      fixture.save.mockRejectedValueOnce(new Error('保存失败'));
      await act(async () => input.dispatchEvent(new Event('focusout', { bubbles: true })));
      expect(input.value).toBe('尚未保存');
      expect(fixture.home.blockedWords).toEqual(['后台更新']);
      expect(fixture.invalidate).not.toHaveBeenCalled();
      expect(
        input.closest('[role="dialog"]')?.querySelector('[aria-label="重试保存"]'),
      ).not.toBeNull();
    } finally {
      view.close();
    }
  });
  it('重进主页刷新一言期间不先闪出旧缓存句子，且主页容器不叠加淡入类', () => {
    fixture.hitokoto = {
      data: [{ text: '上次访问的旧句子', from: '旧来源' }],
      isFetching: true,
      isFetchedAfterMount: false,
    };
    const view = mount(ChatHome);
    try {
      const section = view.host.querySelector('.weq-chathome')!;
      expect(section.classList.contains('weq-anim-fade')).toBe(false);
      expect(view.host.textContent).not.toContain('上次访问的旧句子');
      fixture.hitokoto = {
        data: [{ text: '本次新抽样句子', from: '新来源' }],
        isFetching: false,
        isFetchedAfterMount: true,
      };
      view.render();
      expect(view.host.textContent).toContain('本次新抽样句子');
    } finally {
      view.close();
    }
  });
  it('一言自动隐藏泛出处，多条候选时点击句子可原地切换下一句', () => {
    fixture.hitokoto = {
      data: [
        { text: '可以回头看，但不能回头走。', from: '网络' },
        { text: '樱花下落的速度，依然是每秒五厘米。', from: '《秒速五厘米》' },
      ],
      isFetching: false,
      isFetchedAfterMount: true,
    };
    const view = mount(ChatHome);
    try {
      expect(view.host.textContent).toContain('可以回头看，但不能回头走。');
      expect(view.host.querySelector('.weq-chathome-from')).toBeNull();
      const btn = view.host.querySelector<HTMLButtonElement>('.weq-chathome-verse-btn')!;
      expect(btn).not.toBeNull();
      act(() => btn.click());
      expect(view.host.textContent).toContain('樱花下落的速度，依然是每秒五厘米。');
      expect(view.host.querySelector('.weq-chathome-from')?.textContent).toBe('— 《秒速五厘米》');
    } finally {
      view.close();
    }
  });
  it('主页此刻天头、24 小时日光环与泛出处过滤计算准确', () => {
    expect(formatHitokotoSource('网络')).toBe('');
    expect(formatHitokotoSource('佚名')).toBe('');
    expect(formatHitokotoSource(' 《秒速五厘米》 ')).toBe('《秒速五厘米》');

    // 2027-01-01 13:26 北京时间（周五 · 元旦）
    const newYear = formatHomeMoment(Date.parse('2027-01-01T13:26:00+08:00'));
    expect(newYear).toEqual({ dateText: '1 月 1 日', weekdayText: '周五', holiday: '元旦' });
    // 2026-02-16 北京时间（农历腊月廿九 · 除夕）
    const eve = formatHomeMoment(Date.parse('2026-02-16T12:00:00+08:00'));
    expect(eve?.holiday).toBe('除夕');
    // 2026-02-17 北京时间（农历正月初一 · 春节）
    const springFestival = formatHomeMoment(Date.parse('2026-02-17T12:00:00+08:00'));
    expect(springFestival?.holiday).toBe('春节');

    // 12:00 光珠在正顶 (120, 24)，18:00 在正右 (216, 120)
    const noon = computeSolarRingGeometry(12, 0);
    expect(noon.clockLabel).toBe('12:00');
    expect(noon.beadX).toBeCloseTo(120, 1);
    expect(noon.beadY).toBeCloseTo(24, 1);
    const dusk = computeSolarRingGeometry(18, 0);
    expect(dusk.beadX).toBeCloseTo(216, 1);
    expect(dusk.beadY).toBeCloseTo(120, 1);
  });
  it('主页那年今日胶囊支持原地换一条并携带精确锚点跳入时光日历', async () => {
    fixture.onThisDaySummary = {
      hasData: true,
      month: 5,
      day: 1,
      todayDateKey: '2026-05-01',
      yearCount: 3,
      featuredYear: 2024,
      yearsAgo: 2,
      eraLabel: '2 年前的今天',
      convKind: 'c2c',
      conv: 'u_friend_1',
      convName: '阿狸',
      convUin: '10002',
      convAvatarUrl: null,
      excerpt: '今晚风很舒服',
      candidates: [
        {
          id: 'cand-1',
          source: 'friend_birthday',
          year: 2026,
          month: 5,
          day: 1,
          eraLabel: '今天',
          anchorId: 'birthday:10002',
          convKind: 'c2c',
          conv: 'u_friend_1',
          convUin: '10002',
          convName: '阿狸',
          excerpt: '今天是阿狸的生日',
          badge: '好友生日',
        },
        {
          id: 'cand-blocked',
          source: 'anti_recall',
          year: 2025,
          month: 5,
          day: 1,
          eraLabel: '1 年前',
          anchorId: 'recall:1',
          excerpt: '绝不应展示在主页胶囊',
        },
        {
          id: 'cand-2',
          source: 'chat_highlight',
          year: 2024,
          month: 5,
          day: 1,
          eraLabel: '2 年前',
          anchorId: 'highlight:m-2024',
          convKind: 'group',
          conv: '888888',
          convUin: '888888',
          convName: '周五饭搭子',
          msgId: 'm-2024',
          msgSeq: '42',
          excerpt: '下班去吃寿喜烧',
          badge: '聊过',
        },
      ],
    };

    const navEvents: OnThisDayCalendarNavigationPayload[] = [];
    const onNav = (event: Event) => {
      navEvents.push((event as CustomEvent<OnThisDayCalendarNavigationPayload>).detail);
    };
    window.addEventListener(MAIN_VIEW_NAVIGATE_EVENT, onNav);

    const view = mount(ChatHome);
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });

      const capsule = view.host.querySelector('.weq-otd-capsule');
      expect(capsule).not.toBeNull();
      // 不允许嵌套按钮
      expect(capsule!.querySelectorAll('button button')).toHaveLength(0);
      expect(capsule!.textContent).toContain('好友生日');
      expect(capsule!.textContent).toContain('今天是阿狸的生日');

      const cycleBtn = capsule!.querySelector<HTMLButtonElement>(
        'button[aria-label="换一条回忆"]',
      )!;
      expect(cycleBtn).not.toBeNull();

      // 点击「换一条」跳过 anti_recall 切到下一条且不触发页面跳转
      act(() => cycleBtn.click());
      expect(navEvents).toHaveLength(0);
      expect(capsule!.textContent).toContain('周五饭搭子');
      expect(capsule!.textContent).toContain('下班去吃寿喜烧');
      expect(capsule!.textContent).not.toContain('绝不应展示在主页胶囊');

      // 点击胶囊主体派发携带当前条目锚点的时光日历导航事件
      const mainBtn = capsule!.querySelector<HTMLButtonElement>('.weq-otd-capsule-main')!;
      act(() => mainBtn.click());

      expect(navEvents).toHaveLength(1);
      expect(navEvents[0]).toEqual({
        view: 'calendar',
        calendarMode: 'on-this-day',
        anchor: {
          year: 2024,
          month: 5,
          day: 1,
          source: 'chat_highlight',
          anchorId: 'highlight:m-2024',
          convKind: 'group',
          conv: '888888',
          msgId: 'm-2024',
          msgSeq: '42',
          collapseCalendar: true,
        },
      });
      expect(consumePendingOnThisDayAnchor()).toEqual(navEvents[0]!.anchor);
    } finally {
      window.removeEventListener(MAIN_VIEW_NAVIGATE_EVENT, onNav);
      view.close();
    }
  });
});
