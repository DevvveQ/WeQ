import {
  firstVisiblePageView,
  isMainNavigationVisible,
  type MainNavigationLayout,
} from './main_navigation';

export interface HomeSettings {
  showHome: boolean;
  preferQqShow: boolean;
  showTags: boolean;
  showGreeting: boolean;
  showHitokoto: boolean;
  showOnThisDay: boolean;
  blockedWords: string[];
}

export const DEFAULT_HOME_SETTINGS: HomeSettings = {
  showHome: true,
  preferQqShow: true,
  showTags: true,
  showGreeting: true,
  showHitokoto: true,
  showOnThisDay: true,
  blockedWords: [],
};

export type StartupPage = 'home' | 'messages' | 'last';

/** 主页或消息隐藏时，启动页自动回退到首个可见入口，不覆盖用户保存的原始偏好。 */
export function resolveEffectiveStartupPage(
  page: StartupPage,
  home?: Pick<HomeSettings, 'showHome'> | null,
  layout?: MainNavigationLayout | null,
): StartupPage {
  const homeHidden = layout ? !isMainNavigationVisible(layout, 'home') : home?.showHome === false;
  const messagesHidden = layout ? !isMainNavigationVisible(layout, 'messages') : false;
  if (page === 'home' && homeHidden) return messagesHidden ? 'last' : 'messages';
  if (page === 'messages' && messagesHidden) return homeHidden ? 'last' : 'home';
  return page;
}

/** 运行时计算实际落地的首个视图（兼容主页或消息被隐藏的情况）。 */
export function resolveEffectiveLandingView(
  page: StartupPage,
  home?: Pick<HomeSettings, 'showHome'> | null,
  layout?: MainNavigationLayout | null,
): string {
  if (layout) {
    if (page === 'home' && isMainNavigationVisible(layout, 'home')) return 'home';
    if (page === 'messages' && isMainNavigationVisible(layout, 'messages')) return 'messages';
    if (page !== 'last') return firstVisiblePageView(layout);
  }
  return resolveEffectiveStartupPage(page, home, layout);
}

/** 屏蔽词仅作字面匹配，去空白并按不区分大小写去重。 */
export function normalizeHomeSettings(value: unknown): HomeSettings {
  const input = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const seen = new Set<string>();
  const blockedWords = (Array.isArray(input.blockedWords) ? input.blockedWords : [])
    .filter((word): word is string => typeof word === 'string')
    .map((word) => word.trim())
    .filter((word) => {
      const key = word.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return {
    showHome: typeof input.showHome === 'boolean' ? input.showHome : true,
    preferQqShow: typeof input.preferQqShow === 'boolean' ? input.preferQqShow : true,
    showTags: typeof input.showTags === 'boolean' ? input.showTags : true,
    showGreeting: typeof input.showGreeting === 'boolean' ? input.showGreeting : true,
    showHitokoto: typeof input.showHitokoto === 'boolean' ? input.showHitokoto : true,
    showOnThisDay: typeof input.showOnThisDay === 'boolean' ? input.showOnThisDay : true,
    blockedWords,
  };
}
