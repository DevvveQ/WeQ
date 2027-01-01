import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  House,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RefreshCw,
} from 'lucide-react';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import type { ReportManifest } from '@weq/service';
import { z } from 'zod/v3';
import {
  ALL_TIME_YEAR,
  isAllTimeYear,
  reportEraLabel,
  reportKindLabel,
  reportPeriodLabel,
  reportTimePhrase,
} from '@weq/service/report-time';
import { client, trpc } from '../../trpc/client';
import { EmptyState } from '../../components/EmptyState';
import { AnnualReportStage } from './AnnualReportStage';
import { AnnualReportEntry } from './AnnualReportEntry';
import { renderReportPage } from './pageRegistry.shared';
import { usePrefersReducedMotion } from './Odometer.shared';
import { applyReportFont, clearReportFont } from './reportFont';
import {
  ReportViewContext,
  type PageTurnGuard,
  type ReportDeckSummary,
  type ReportViewContextValue,
} from './reportContext';
import '../../styles/annual-report.css';
import { useTabActive } from '../../components/RetainedTabs.shared';
import { usePageDataCache, usePageState } from '../../components/PageSnapshots.shared';
import { pageValue } from '../../lib/pageSnapshots';
import { useMobileBack } from '../../hooks/useMobileNavigation';
import { scheduleBackgroundLoad } from '../../lib/backgroundLoad';
import { useOverlayLayer } from '../../lib/overlayStack';
import type { ExportSlide } from './exportHtml';
import type { AnalysisScope } from '../analysis/model';

type PageState = {
  status: 'idle' | 'loading' | 'ok' | 'error' | 'cancelled';
  data?: unknown;
  error?: string;
};
type CachedReportPage =
  | { version: string; status: 'ok'; data: unknown }
  | { version: string; status: 'unavailable' };
type CachedReportPages = { pages: Record<string, CachedReportPage> };

const ENTRY_SLIDE = 'entry';
const reportSlideSchema = z.object({ year: pageValue.number, pageId: z.string() }).nullable();
const SLIDE_EXIT_MS = 360;
const EMPTY_PAGES: ReportManifest['pages'] = [];
const IDLE_PAGE: PageState = { status: 'idle' };
const EMPTY_SLIDES: ExportSlide[] = [];

/** 共享同一重查询来源的页面组：用户取消其中一页后，后台预取不再立刻拉起同源邻页。 */
const SHARED_HEAVY_PAGE_GROUPS: readonly (readonly string[])[] = [['at', 'poke', 'echo']];

function sharedHeavySiblings(pageId: string): readonly string[] {
  for (const group of SHARED_HEAVY_PAGE_GROUPS) {
    if (group.includes(pageId)) return group;
  }
  return [pageId];
}

function isAbortError(error: unknown) {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.message === 'This operation was aborted')
  );
}

/** 把底层错误码或英文异常翻译为清晰友好的中文说明，避免裸露内部标识。 */
function formatReportError(raw?: string | null, code?: string | null): string {
  const text = (raw ?? '').trim();
  const combined = `${code ?? ''} ${text}`.toLowerCase();
  if (
    combined.includes('database_query_execution_timeout') ||
    combined.includes('query_timeout') ||
    /\btimeout\b/.test(combined) ||
    combined.includes('timed out')
  ) {
    return '这一页涉及的消息较多，本地查询超时了。你可以重试本页，或先翻看其他页面。';
  }
  if (combined.includes('sqlite_busy') || combined.includes('database is locked')) {
    return '本地聊天数据库正被占用，暂时无法读取，请稍后重试。';
  }
  if (
    combined.includes('sqlite_corrupt') ||
    combined.includes('malformed') ||
    combined.includes('not a database')
  ) {
    return '本地聊天数据库读取异常，暂时无法统计这一页。';
  }
  if (
    combined.includes('enotfound') ||
    combined.includes('econnrefused') ||
    combined.includes('etimedout') ||
    combined.includes('fetch failed') ||
    combined.includes('failed to fetch') ||
    combined.includes('network')
  ) {
    return '网络连接异常，暂时无法获取这一页的数据，请检查网络后重试。';
  }
  if (
    combined.includes('unauthorized') ||
    combined.includes('not_logged_in') ||
    combined.includes('qq offline')
  ) {
    return '需要 QQ 保持在线才能拉取这一页的数据，请确认登录状态后重试。';
  }
  if (!text) return '这一页暂时加载失败，请稍后重试。';
  // 含有中文说明的错误（如 QQ 空间分页提示）直接保留。
  if (/[\u4e00-\u9fff]/.test(text)) return text;
  // 其余裸露英文码或堆栈统一收束为中文提示。
  return '本地统计遇到异常，暂时无法生成这一页，请稍后重试。';
}

/** 从当前页向两侧扩散选取最近的空闲页，让后台预取优先覆盖相邻页面。 */
function pickNearestIdlePage(
  pages: ReportManifest['pages'],
  currentIndex: number,
  isIdle: (pageId: string) => boolean,
  predicate: (pageId: string) => boolean,
): ReportManifest['pages'][number] | undefined {
  if (currentIndex < 0) return pages.find((page) => predicate(page.id) && isIdle(page.id));
  for (let distance = 1; distance < pages.length; distance += 1) {
    const next = pages[currentIndex + distance];
    if (next && predicate(next.id) && isIdle(next.id)) return next;
    const prev = pages[currentIndex - distance];
    if (prev && predicate(prev.id) && isIdle(prev.id)) return prev;
  }
  return undefined;
}

const ReportPageContent = memo(function ReportPageContent({
  page,
  data,
  active,
}: {
  page: ReportManifest['pages'][number];
  data: unknown;
  active: boolean;
}) {
  return renderReportPage(page, data, active);
});

/**
 * 每页真正的等待工作。年度报告页面共享同一批内存缓存，但每个页面的统计仍然
 * 各自要扫自己的那几列 / 解自己的正文 —— 这里把它翻译成人话，告诉用户主进程
 * 此刻卡在哪一步，而不是只转一个圈。
 */
function computationDescription(pageId: string, year: number): string {
  const timePhrase = reportTimePhrase(year);
  switch (pageId) {
    case 'overview':
      return `正在扫描私聊与群聊消息，统计${timePhrase}发出与收到的消息数`;
    case 'dress':
      return `正在扫描${timePhrase}发出的消息，统计用过的气泡、字体与挂件`;
    case 'spark':
      return '正在按「会话 × 日期」扫私聊记录，找最忙的一天与最长火花';
    case 'friends':
      return '正在把同一天的私聊记录归到每个好友，排出好友榜';
    case 'openers':
      return '正在按 5 小时静默间隔切分私聊，数每段聊天由谁先开口';
    case 'rhythm':
      return '正在把发出的消息按星期与小时归桶，还原你的作息';
    case 'voice':
      return '正在逐条解码你发出的消息并分词，最慢的一页，请稍候';
    case 'home':
      return '正在统计各群发言量与每周活跃趋势';
    case 'at':
      return '正在扫描群消息正文，数你 @ 过谁、谁在人群里喊过你';
    case 'poke':
      return '正在扫描群消息正文，数戳一戳与被戳的那些一下';
    case 'echo':
      return '正在扫描群消息正文，找那些被大家接住的同一句话';
    case 'months':
      return '正在把私聊按月分桶，排出每个月的聊天第一名';
    case 'mate':
      return '正在扫群成员与好友名册，计算跨群兴趣重合度';
    case 'devices':
      return '正在汇总实时发送端记录与私聊消息特征，整理常用设备分布';
    case 'qzone':
      return '正在从你的 QQ 空间逐页拉取说说（需要 QQ 在线）';
    case 'end':
      return '正在收尾这一份报告';
    default:
      return isAllTimeYear(year) ? '正在本地统计全部记录' : '正在本地统计这一年';
  }
}

/**
 * 整页等待态 —— 展示已完成的页数。年份可选列表出现之后，剩下的
 * “等待”基本都发生在某一页的统计上：已完成页数 / 总页数就是能稳定给出的进度，
 * 正在算的那页再由 {@link computationDescription} 告诉用户具体在扫什么。
 */
function ReportPageLoading({
  page,
  year,
  order,
  readyCount,
  total,
  queued,
  cancelled,
  cancellable,
  onCancel,
  onRetry,
}: {
  page: ReportManifest['pages'][number];
  year: number;
  order: number;
  readyCount: number;
  total: number;
  queued: boolean;
  cancelled: boolean;
  cancellable: boolean;
  onCancel: () => void;
  onRetry: () => void;
}): ReactElement {
  const [delayElapsed, setDelayElapsed] = useState(false);
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - (total > 0 ? readyCount / total : 0));
  useEffect(() => {
    if (cancelled || !cancellable || queued) {
      setDelayElapsed(false);
      return;
    }
    const timer = window.setTimeout(() => setDelayElapsed(true), 1500);
    return () => window.clearTimeout(timer);
  }, [cancelled, cancellable, queued]);
  return (
    <div
      className={`weq-report-page-status${cancelled ? ' is-cancelled' : ' is-progress'}`}
      role="status"
      aria-live="polite"
    >
      {cancelled ? (
        <>
          <p className="weq-report-page-status-title">已取消本页统计</p>
          <button type="button" className="weq-report-page-cancel" onClick={onRetry}>
            <RefreshCw size={14} aria-hidden />
            重新计算
          </button>
        </>
      ) : (
        <>
          <div
            className={`weq-report-page-ring${queued ? ' is-queued' : ' is-busy'}`}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={readyCount}
            aria-label="年度报告统计进度"
            aria-valuetext={`已完成 ${readyCount} / ${total} 页`}
          >
            <svg viewBox="0 0 104 104" aria-hidden>
              <circle className="weq-report-page-ring-track" cx="52" cy="52" r={radius} />
              <circle
                className="weq-report-page-ring-orbit"
                cx="52"
                cy="52"
                r={radius}
                strokeDasharray={`${Math.round(circumference * 0.24)} ${Math.round(circumference * 0.76)}`}
              />
              <circle
                className="weq-report-page-ring-bar"
                cx="52"
                cy="52"
                r={radius}
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 52 52)"
              />
            </svg>
            <span className="weq-report-page-ring-count weq-number">
              {readyCount}
              <small>/{total}</small>
            </span>
          </div>
          <p className="weq-report-page-status-title">
            {queued ? '排队等待统计' : '正在整理'}第 {order} 页：{page.title}
          </p>
          {!queued && (
            <p className="weq-report-page-status-desc">{computationDescription(page.id, year)}</p>
          )}
          {!queued && cancellable && delayElapsed ? (
            <button type="button" className="weq-report-page-cancel" onClick={onCancel}>
              取消计算
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

export function AnnualReportView({
  configuredYear,
  scope,
  instanceKey,
}: {
  configuredYear?: number;
  scope?: AnalysisScope;
  instanceKey?: string;
} = {}): ReactElement {
  const active = useTabActive();
  /**
   * `null` = 还没选过，让服务端决定开屏口径（最近一个真的有数据的年份）。
   * 不再默认 `new Date().getFullYear()` —— 今年可能一条都没发过，那样开屏
   * 就落在一个空报告上。选定之后才带上 `year` 查询。
   */
  const [selectedYear, setYear] = usePageState(
    'report:year',
    null,
    pageValue.number.nullable(),
    false,
    configuredYear === undefined,
  );
  const year = configuredYear ?? selectedYear;
  const manifestQuery = trpc.account.annualReport.getManifest.useQuery(
    {
      ...(year == null ? {} : { year }),
      ...scope,
      ...(instanceKey ? { reportInstance: instanceKey } : {}),
    },
    {
      refetchOnWindowFocus: false,
      staleTime: configuredYear === undefined ? 60_000 : Infinity,
      // 切年份时保留上一份目录继续展示、后台静默换新：availableYears（可选年份
      // 列表）本就不随年份变化，不该陪着闪一次 skeleton。
      keepPreviousData: true,
      enabled: active,
    },
  );
  /** 服务端回填的口径 —— 首次加载时它就是「开屏该看哪一段」的答案。 */
  const effectiveYear = year ?? manifestQuery.data?.year ?? ALL_TIME_YEAR;

  return (
    <ReportDeckView
      key={JSON.stringify([
        configuredYear,
        instanceKey,
        scope?.expectedAccountUin,
        scope?.expectedAccountConfigId,
      ])}
      year={effectiveYear}
      manifest={manifestQuery.data ?? null}
      manifestCurrent={manifestQuery.data?.year === effectiveYear}
      manifestLoading={manifestQuery.isLoading}
      manifestFetching={manifestQuery.isFetching}
      manifestError={manifestQuery.error?.message ?? null}
      onSelectYear={setYear}
      entry={configuredYear === undefined}
      scope={scope}
      onRetry={() => void manifestQuery.refetch()}
    />
  );
}

function ReportDeckView({
  year,
  manifest,
  manifestCurrent,
  manifestLoading,
  manifestFetching,
  manifestError,
  onSelectYear,
  entry,
  scope,
  onRetry,
}: {
  year: number;
  manifest: ReportManifest | null;
  manifestCurrent: boolean;
  manifestLoading: boolean;
  manifestFetching: boolean;
  manifestError: string | null;
  onSelectYear: (year: number) => void;
  entry: boolean;
  scope?: AnalysisScope;
  onRetry: () => void;
}): ReactElement {
  const tabActive = useTabActive();
  const pageCache = usePageDataCache();
  const pageOffset = entry ? 1 : 0;
  /**
   * manifest 里现在只带“候选页”（不再逐页探测资格）。真正会出现在 deck 里的
   * 页存在 `pages` state 里：某页 `getPageData` 返回 `unavailable` 时把它摘掉，
   * 这样年份选择不用等整份报告的资格扫描，翻页也不会遇到“今年没有这页”的哑页。
   */
  const candidatePages = manifestCurrent ? (manifest?.pages ?? EMPTY_PAGES) : EMPTY_PAGES;
  const cacheKey = useMemo(
    () => JSON.stringify(['report:pages', year, manifest?.scope ?? null]),
    [year, manifest?.scope],
  );
  const deckKey = useMemo(
    () =>
      JSON.stringify([
        year,
        manifest?.scope ?? null,
        candidatePages.map((page) => [page.id, page.version ?? '']),
      ]),
    [year, manifest?.scope, candidatePages],
  );
  const pageVersionsRef = useRef(new Map<string, string>());
  pageVersionsRef.current = new Map(candidatePages.map((page) => [page.id, page.version ?? '']));
  const [savedSlide, setSavedSlide] = usePageState(
    'report:slide',
    null,
    reportSlideSchema,
    false,
    entry,
  );
  const savedSlideRef = useRef(savedSlide);
  savedSlideRef.current = savedSlide;
  const restoreSnapshot = useCallback(() => {
    const cached = entry ? pageCache.read<CachedReportPages>(cacheKey)?.pages : undefined;
    const pages: ReportManifest['pages'] = [];
    const states: Record<string, PageState> = {};
    for (const page of candidatePages) {
      const version = page.version ?? '';
      const hit = cached?.[page.id];
      if (hit && hit.version === version) {
        if (hit.status === 'unavailable') continue;
        states[page.id] = { status: 'ok', data: hit.data };
      }
      pages.push(page);
    }
    const saved = savedSlideRef.current;
    const savedIndex =
      saved?.year === year ? pages.findIndex((page) => page.id === saved.pageId) : -1;
    const index = savedIndex < 0 ? 0 : savedIndex + pageOffset;
    return { deck: { pages, index }, states };
  }, [entry, pageCache, cacheKey, candidatePages, year, pageOffset]);
  const [{ pages, index }, setDeck] = useState(() => restoreSnapshot().deck);
  /** 该口径下所有候选页都因没有「自己发出的消息」被摘掉（可能有收到的消息）。 */
  const noOwnData = candidatePages.length > 0 && pages.length === 0;
  /**
   * 旧入口保留年份页；工具确认的报告不再重复选年，从第一张实际报告开始。
   * pageOffset 同时决定页码、边界和删除不可用页后的定位。
   */
  const setIndex = useCallback(
    (index: number) => {
      if (entry) {
        const pageId = pages[index - pageOffset]?.id;
        setSavedSlide(pageId ? { year, pageId } : null);
      }
      setDeck((deck) => (deck.index === index ? deck : { ...deck, index }));
    },
    [entry, pages, pageOffset, year, setSavedSlide],
  );
  const [states, setStates] = useState<Record<string, PageState>>(() => restoreSnapshot().states);
  const [deckVersion, setDeckVersion] = useState(0);
  const appliedDeckKeyRef = useRef(deckKey);
  const generationRef = useRef(0);
  const fontRequest = useRef(0);
  /** 用户手动取消后屏蔽后台预取的页 ID（含共享重查询的邻页），仅主动翻到或点重试才恢复。 */
  const suppressedPrefetchRef = useRef(new Set<string>());
  /** 在报告正文内通过顶栏切换年份时，新目录就绪后直接落到正文第 1 页而非回到封面。 */
  const pendingDeckYearRef = useRef<number | null>(null);
  const [yearMenuOpen, setYearMenuOpen] = useState(false);
  const yearMenuRef = useRef<HTMLDivElement>(null);
  const yearMenuLayer = useOverlayLayer(yearMenuOpen, 'menu');
  const inFlight = useRef(
    new Map<
      string,
      { requestId: string; promise: Promise<void>; foreground: boolean; demoted: boolean }
    >(),
  );
  const cancelAllInFlight = useCallback(() => {
    for (const pending of inFlight.current.values()) {
      void client.account.annualReport.cancelPageData
        .mutate({ requestId: pending.requestId })
        .catch(() => undefined);
    }
    inFlight.current.clear();
  }, []);
  const reduceMotion = usePrefersReducedMotion();
  /** 全屏播放的宿主：元素级全屏请求打在报告根节点上，应用自己的标题栏与图标栏留在外面。 */
  const rootRef = useRef<HTMLDivElement>(null);
  const pageScroll = useRef(new Map<string, number>());
  const homeCardIndex = useRef(0);
  /** 报告内的浮层宿主（目前只有 QQ 空间分享灯箱）—— 详见 ReportViewContextValue。 */
  const overlayHostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!tabActive || !rootRef.current?.querySelector('[data-layout="reading"]')) return;
    rootRef.current
      .querySelector<HTMLElement>('.weq-report-tick[aria-current="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [index, tabActive]);
  /** 由 fullscreenchange 同步，不自己猜：Esc 退出时按钮文案也要跟着回正。 */
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [immersive, setImmersive] = useState(false);
  useMobileBack(
    immersive && tabActive,
    () => setImmersive(false),
    90,
    () => rootRef.current,
  );
  useEffect(() => {
    if (!immersive) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setImmersive(false);
      }
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [immersive]);
  /**
   * 报告主字体。装扮页选中「最爱字体」后写在这里，作用于整份报告 —— 已经翻过的
   * 总览页、这一页、结尾页，以及之后加入的任何一页。换年份 / 离开报告时还原。
   */
  const [reportFontId, setReportFontIdState] = useState(0);
  /**
   * 当前页注册的翻页守卫，供「我的主场」先处理轮盘转动。
   * 存在 ref 里而不是 state：注册/注销发生在页面的 effect 里，用 state 会让
   * context value 变化再触发页面重渲，绕回来又重新注册。
   * 绑定注册时的 slide ID：退场页冻结视觉渲染态时不触发卸载前的重渲，
   * 守卫则按 currentSlideRef 立即失效，避免在退场动画期间截走新页的翻页手势。
   */
  const guardRef = useRef<{ slide: string | undefined; fn: PageTurnGuard } | null>(null);
  const currentSlideRef = useRef<string | undefined>(undefined);
  const registerPageGuard = useCallback((guard: PageTurnGuard) => {
    const entry = { slide: currentSlideRef.current, fn: guard };
    guardRef.current = entry;
    return () => {
      // 只清掉自己那个 —— 翻页时新页可能已经先注册上来了。
      if (guardRef.current === entry) guardRef.current = null;
    };
  }, []);
  const runPageGuard = useCallback((direction: 1 | -1) => {
    const entry = guardRef.current;
    if (!entry || entry.slide !== currentSlideRef.current) return false;
    return entry.fn(direction);
  }, []);

  const setReportFontId = useCallback((itemId: number | null) => {
    // applyReportFont 会先把 ttf 加载好再落 CSS；失败时静默还原（返回 false），
    // 所以 state 以它的返回值为准，不以点击意图为准。
    const request = ++fontRequest.current;
    void applyReportFont(itemId, [rootRef.current, overlayHostRef.current]).then((ok) => {
      if (fontRequest.current === request) setReportFontIdState(ok && itemId ? itemId : 0);
    });
  }, []);

  useLayoutEffect(() => {
    if (appliedDeckKeyRef.current === deckKey) return;
    // 正文内通过顶栏切换年份时，等待新目录返回的过渡期不把 deck 清回封面，避免先闪回封面再跳正文第 1 页。
    if (pendingDeckYearRef.current === year && !manifestCurrent && manifestFetching) {
      cancelAllInFlight();
      generationRef.current += 1;
      return;
    }
    appliedDeckKeyRef.current = deckKey;
    cancelAllInFlight();
    suppressedPrefetchRef.current.clear();
    const restored = restoreSnapshot();
    const jumpToFirstPage =
      entry &&
      manifestCurrent &&
      pendingDeckYearRef.current === year &&
      restored.deck.pages.length > 0;
    if (manifestCurrent && pendingDeckYearRef.current === year) {
      pendingDeckYearRef.current = null;
    }
    const nextDeck = jumpToFirstPage
      ? { pages: restored.deck.pages, index: pageOffset }
      : restored.deck;
    setDeck(nextDeck);
    if (jumpToFirstPage) {
      const firstPageId = restored.deck.pages[0]?.id;
      setSavedSlide(firstPageId ? { year, pageId: firstPageId } : null);
    }
    setStates(restored.states);
    setDeckVersion((version) => version + 1);
    pageScroll.current.clear();
    homeCardIndex.current = 0;
    generationRef.current += 1;
    setReportFontIdState(0);
    fontRequest.current++;
    clearReportFont([rootRef.current, overlayHostRef.current]);
  }, [
    deckKey,
    restoreSnapshot,
    cancelAllInFlight,
    entry,
    manifestCurrent,
    manifestFetching,
    year,
    pageOffset,
    setSavedSlide,
  ]);

  /**
   * 全屏播放：把整个报告根节点交给 Fullscreen API。
   *
   * 用元素级全屏而不是「把窗口拉大」—— 报告根节点之外还有应用自己的标题栏和
   * 左侧图标栏，元素级全屏能把它们一起挡在 fullscreen 层之外，只留报告本身。
   * 退出有两条路：浏览器原生的 Esc，或再点一次这个按钮；两条路都触发
   * fullscreenchange，按钮文案据此同步。
   */
  const toggleFullscreen = useCallback(() => {
    const element = rootRef.current;
    if (!element) return;
    if (immersive) {
      setImmersive(false);
      return;
    }
    if (document.fullscreenElement === element) {
      void document.exitFullscreen();
      return;
    }
    if (typeof element.requestFullscreen !== 'function') {
      setImmersive(true);
      return;
    }
    // 被浏览器拒绝（不是用户手势、权限策略等）时静默 —— 报告本身照常可用。
    void element.requestFullscreen().catch(() => setImmersive(true));
  }, [immersive]);

  useEffect(() => {
    const onFullscreenChange = (): void => {
      setIsFullscreen(document.fullscreenElement === rootRef.current);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  // 离开报告时取消仍在途的页面计算，并把注入的换字样式收干净，别影响应用其余部分。
  useEffect(() => {
    const fontTargets = [rootRef.current, overlayHostRef.current];
    return () => {
      generationRef.current++;
      cancelAllInFlight();
      fontRequest.current++;
      clearReportFont(fontTargets);
    };
  }, [cancelAllInFlight]);

  // 报告是全视口的固定舞台：进来时把页面滚回顶部，上一屏可能已经滚到别处。
  useEffect(() => {
    if (entry) window.scrollTo(0, 0);
  }, [entry]);

  /** 回到第 0 页（年份选择海报）。错误/空态用它兜底：海报是常驻的第 0 页。 */
  const backToEntry = useCallback(() => {
    pendingDeckYearRef.current = null;
    setIndex(0);
  }, [setIndex]);

  /** 本页今年没有数据：把它从 deck 摘掉，并保持“当前正在看的内容”不跳变。 */
  const dropUnavailablePage = useCallback(
    (pageId: string): void => {
      if (entry) {
        setSavedSlide((saved) => (saved?.year === year && saved.pageId === pageId ? null : saved));
      }
      setDeck((deck) => {
        const original = deck.pages.findIndex((page) => page.id === pageId);
        if (original < 0) return deck;
        const removed = original + pageOffset;
        const pages = deck.pages.filter((page) => page.id !== pageId);
        // 前面的候选页被摘掉时仍停留在同一页；当前页被摘则由后继填上。
        const next = removed < deck.index ? deck.index - 1 : deck.index;
        return { pages, index: Math.max(0, Math.min(next, pages.length + pageOffset - 1)) };
      });
      setStates((current) => {
        const rest = { ...current };
        delete rest[pageId];
        return rest;
      });
    },
    [entry, pageOffset, setSavedSlide, year],
  );

  const cachePageResult = useCallback(
    (
      pageId: string,
      entryValue: { status: 'ok'; data: unknown } | { status: 'unavailable' },
    ): void => {
      if (!entry) return;
      const version = pageVersionsRef.current.get(pageId) ?? '';
      const existing = pageCache.read<CachedReportPages>(cacheKey);
      pageCache.write(cacheKey, {
        pages: {
          ...existing?.pages,
          [pageId]:
            entryValue.status === 'ok'
              ? { version, status: 'ok', data: entryValue.data }
              : { version, status: 'unavailable' },
        },
      } satisfies CachedReportPages);
    },
    [entry, pageCache, cacheKey],
  );

  /** 加载一页；成功、失败、取消都 resolve，让调度队列继续往下走。 */
  const loadPage = useCallback(
    async (pageId: string, foreground = false): Promise<void> => {
      const currentGeneration = generationRef.current;
      const pending = inFlight.current.get(pageId);
      if (pending) {
        if (!foreground || pending.foreground) return pending.promise;
        // 后台预取或先前降权页再次成为当前页：沿用同一次计算并通知主进程提权。
        pending.foreground = true;
        pending.demoted = false;
        void client.account.annualReport.promotePageData
          .mutate({ requestId: pending.requestId })
          .catch(() => undefined);
        return pending.promise;
      }
      const requestId = crypto.randomUUID();
      const entry = {
        requestId,
        promise: undefined as unknown as Promise<void>,
        foreground,
        demoted: false,
      };
      const clearInFlight = () => {
        if (inFlight.current.get(pageId) === entry) inFlight.current.delete(pageId);
      };
      const isActiveEntry = () => inFlight.current.get(pageId) === entry;
      const canApplyResult = () => isActiveEntry() || !inFlight.current.has(pageId);
      const work = (async () => {
        setStates((current) => ({ ...current, [pageId]: { status: 'loading' } }));
        try {
          const result = await client.account.annualReport.getPageData.query({
            year,
            pageId,
            requestId,
            ...(foreground ? { priority: 'foreground' as const } : {}),
            ...scope,
          });
          if (generationRef.current !== currentGeneration) return;
          if (result.status === 'error' && result.error?.code === 'CANCELLED') {
            if (!isActiveEntry()) return;
            clearInFlight();
            setStates((current) => ({ ...current, [pageId]: { status: 'cancelled' } }));
            return;
          }
          if (result.status === 'ok') {
            if (!canApplyResult()) return;
            clearInFlight();
            cachePageResult(pageId, { status: 'ok', data: result.data });
            setStates((current) => ({ ...current, [pageId]: { status: 'ok', data: result.data } }));
          } else if (result.status === 'unavailable') {
            if (!canApplyResult()) return;
            clearInFlight();
            cachePageResult(pageId, { status: 'unavailable' });
            dropUnavailablePage(pageId);
          } else {
            if (!isActiveEntry()) return;
            clearInFlight();
            setStates((current) => ({
              ...current,
              [pageId]: {
                status: 'error',
                error: formatReportError(result.error?.message, result.error?.code),
              },
            }));
          }
        } catch (error) {
          if (generationRef.current !== currentGeneration || !isActiveEntry()) return;
          clearInFlight();
          if (isAbortError(error)) {
            setStates((current) => ({ ...current, [pageId]: { status: 'cancelled' } }));
            return;
          }
          setStates((current) => ({
            ...current,
            [pageId]: {
              status: 'error',
              error: formatReportError(error instanceof Error ? error.message : String(error)),
            },
          }));
        } finally {
          clearInFlight();
        }
      })();
      entry.promise = work;
      inFlight.current.set(pageId, entry);
      await work;
    },
    [year, dropUnavailablePage, scope, cachePageResult],
  );

  const onEntry = entry && index === 0;
  const currentPage = pages[index - pageOffset];
  const currentSlide = onEntry ? ENTRY_SLIDE : currentPage?.id;
  currentSlideRef.current = currentSlide;
  const isStatusSlide = (pageId: string | undefined) => {
    if (!pageId || pageId === ENTRY_SLIDE) return false;
    return states[pageId]?.status !== 'ok';
  };
  const [navigation, setNavigation] = useState({
    deckVersion,
    current: currentSlide,
    index,
    leaving: undefined as string | undefined,
    direction: 1,
    /** 两张未就绪状态页之间跳切时固化无动画切入标记，直到下次真正切页才清除，
     * 避免退场计时结束或页面加载完成时移除 .is-instant-status 凭空重播 rp-slide-in。 */
    instantSlide: undefined as string | undefined,
    transitionId: 0,
  });
  if (navigation.deckVersion !== deckVersion) {
    // 切换年份或重置目录时直接落到新首帧，不拖带旧目录的退场层或状态页切入标记。
    setNavigation((nav) => ({
      deckVersion,
      current: currentSlide,
      index,
      leaving: undefined,
      direction: 1,
      instantSlide: undefined,
      transitionId: nav.transitionId + 1,
    }));
  } else if (navigation.current !== currentSlide) {
    // 两张未就绪的加载/状态页之间跳切时直接不挂退场层，避免中段闪白或后续退场层诈尸重现。
    const suppressTransition = isStatusSlide(navigation.current) && isStatusSlide(currentSlide);
    setNavigation((nav) => ({
      deckVersion,
      current: currentSlide,
      index,
      leaving: suppressTransition ? undefined : nav.current,
      direction: index >= nav.index ? 1 : -1,
      instantSlide: suppressTransition ? currentSlide : undefined,
      transitionId: nav.transitionId + 1,
    }));
  } else if (navigation.index !== index) {
    // 同一页因前面的候选页被摘掉而改变序号时，只同步 index，不翻转方向也不重置退场计时。
    setNavigation((nav) => ({ ...nav, index }));
  }
  const leaving = tabActive && !reduceMotion ? navigation.leaving : undefined;
  const transitionId = navigation.transitionId;
  useEffect(() => {
    if (!navigation.leaving) return;
    const finish = () =>
      setNavigation((nav) =>
        nav.transitionId === transitionId ? { ...nav, leaving: undefined } : nav,
      );
    if (!leaving) {
      finish();
      return;
    }
    const timer = window.setTimeout(finish, SLIDE_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [leaving, navigation.leaving, transitionId]);

  const currentStatus = currentPage ? states[currentPage.id]?.status : undefined;
  const cancelPage = useCallback((pageId: string) => {
    const siblings = sharedHeavySiblings(pageId);
    const toCancel = new Set<string>([pageId]);
    for (const sibling of siblings) {
      suppressedPrefetchRef.current.add(sibling);
      if (sibling !== pageId && inFlight.current.get(sibling)?.demoted) {
        toCancel.add(sibling);
      }
    }
    const cancelledIds: string[] = [];
    for (const id of toCancel) {
      const pending = inFlight.current.get(id);
      if (!pending) continue;
      inFlight.current.delete(id);
      cancelledIds.push(id);
      void client.account.annualReport.cancelPageData
        .mutate({ requestId: pending.requestId })
        .catch(() => undefined);
    }
    if (cancelledIds.length === 0) return;
    setStates((current) => {
      const next = { ...current };
      for (const id of cancelledIds) {
        if (id === pageId) {
          next[id] = { status: 'cancelled' };
        } else {
          delete next[id];
        }
      }
      return next;
    });
  }, []);

  const demotePage = useCallback((pageId: string) => {
    const pending = inFlight.current.get(pageId);
    if (!pending) return;
    if (!pending.foreground && pending.demoted) return;
    pending.foreground = false;
    pending.demoted = true;
    void client.account.annualReport.demotePageData
      .mutate({ requestId: pending.requestId })
      .catch(() => undefined);
  }, []);

  // 滑离加载中的前台页时降权到后台继续算完并回填缓存，不再中止在途计算。
  const previousVisiblePage = useRef<string | undefined>(currentSlide);
  useEffect(() => {
    const previous = previousVisiblePage.current;
    previousVisiblePage.current = currentSlide;
    if (!tabActive || !previous || previous === currentSlide || previous === ENTRY_SLIDE) return;
    const pending = inFlight.current.get(previous);
    if (pending?.foreground) demotePage(previous);
  }, [demotePage, currentSlide, tabActive]);

  useLayoutEffect(() => {
    if (!tabActive || !currentSlide || (currentStatus !== 'ok' && !onEntry)) return;
    const slide = rootRef.current?.querySelector<HTMLElement>(
      '[data-layout="reading"] .weq-report-slide.is-active',
    );
    if (slide) slide.scrollTop = pageScroll.current.get(currentSlide) ?? 0;
  }, [tabActive, currentSlide, currentStatus, onEntry]);

  // 本地统计优先服务当前页：被抢占的后台预取改为降权保留，不再取消丢进度；后台预取从当前页向两侧扩散。
  // QQ 空间走独立网络，慢请求不挡住本地卡片，也不因连续翻页重复启动。
  useEffect(() => {
    if (!tabActive || onEntry || !manifestCurrent) return;
    const isIdle = (pageId: string) => !states[pageId] && !inFlight.current.has(pageId);
    const activeLocal = [...inFlight.current.entries()].filter(([pageId]) => pageId !== 'qzone');
    const localBusy = activeLocal.length > 0;
    const currentIndex = currentPage ? pages.indexOf(currentPage) : -1;

    if (currentPage) {
      const pendingCurrent = inFlight.current.get(currentPage.id);
      if (pendingCurrent && !pendingCurrent.foreground) {
        // 后台预取或降权在途页正好算到当前页：直接转正并提权，不丢掉已有进度。
        void loadPage(currentPage.id, true);
        return;
      }
      if (isIdle(currentPage.id)) {
        // 用户主动翻到了之前因同源取消而被屏蔽预取的页面：前景按需正常加载。
        suppressedPrefetchRef.current.delete(currentPage.id);
        if (currentPage.id !== 'qzone' && localBusy) {
          for (const [pageId, entry] of activeLocal) {
            if (!entry.demoted) demotePage(pageId);
          }
        }
        void loadPage(currentPage.id, true);
        return;
      }
      // 当前正停在用户刚取消的页面上时，不立刻在后台启动新的本地重查询，避免「刚取消又卡住」。
      if (states[currentPage.id]?.status === 'cancelled') return;
    }

    const canPrefetch = (pageId: string) =>
      pageId !== 'qzone' && !suppressedPrefetchRef.current.has(pageId);
    const nextLocal = pickNearestIdlePage(pages, currentIndex, isIdle, canPrefetch);
    const qzone = pages.find(
      (page) =>
        page.id === 'qzone' && isIdle(page.id) && !suppressedPrefetchRef.current.has(page.id),
    );
    const next = localBusy ? (!nextLocal ? qzone : undefined) : (nextLocal ?? qzone);
    if (next)
      return scheduleBackgroundLoad(() => {
        if (isIdle(next.id) && !suppressedPrefetchRef.current.has(next.id))
          return loadPage(next.id);
      }, SLIDE_EXIT_MS);
  }, [tabActive, onEntry, manifestCurrent, currentPage, pages, states, loadPage, demotePage]);

  const retryPage = (pageId: string) => {
    for (const sibling of sharedHeavySiblings(pageId)) {
      suppressedPrefetchRef.current.delete(sibling);
    }
    setStates((current) => {
      const next = { ...current };
      delete next[pageId];
      return next;
    });
  };

  useEffect(() => {
    if (!yearMenuOpen) return;
    if (onEntry || !tabActive) {
      setYearMenuOpen(false);
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!yearMenuRef.current?.contains(event.target as Node)) setYearMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setYearMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [yearMenuOpen, onEntry, tabActive]);

  const switchYearFromDeck = useCallback(
    (nextYear: number) => {
      setYearMenuOpen(false);
      if (nextYear === year) return;
      pendingDeckYearRef.current = nextYear;
      setSavedSlide(null);
      onSelectYear(nextYear);
    },
    [year, setSavedSlide, onSelectYear],
  );

  const moveTo = useCallback(
    (next: number) => {
      setIndex(Math.max(0, Math.min(pages.length + pageOffset - 1, next)));
    },
    [pages.length, pageOffset, setIndex],
  );

  const scopeLabel = useMemo(() => {
    const scope = manifest?.scope;
    if (!scope) return '';
    return [scope.includeC2c && '私聊', scope.includeGroups && '群聊'].filter(Boolean).join(' + ');
  }, [manifest?.scope]);

  const contextValue = useMemo<ReportViewContextValue>(
    () => ({
      year,
      scopeLabel,
      readScope: scope,
      slides: EMPTY_SLIDES,
      reportFontId,
      setReportFontId,
      registerPageGuard,
      homeCardIndex,
      overlayHostRef,
    }),
    [year, scopeLabel, scope, reportFontId, setReportFontId, registerPageGuard, overlayHostRef],
  );

  const readyPages = useMemo(
    () =>
      pages.flatMap((page) =>
        states[page.id]?.status === 'ok' ? [{ page, data: states[page.id]?.data }] : [],
      ),
    [pages, states],
  );
  const deckSummary = useMemo<ReportDeckSummary>(() => {
    let ready = 0;
    let failed = 0;
    for (const page of pages) {
      const status = states[page.id]?.status;
      if (status === 'ok') ready += 1;
      else if (status === 'error' || status === 'cancelled') failed += 1;
    }
    const total = pages.length;
    const pending = Math.max(0, total - ready - failed);
    return { total, ready, pending, failed };
  }, [pages, states]);
  const endContext = useMemo(
    () => ({ ...contextValue, slides: readyPages, deckSummary }),
    [contextValue, readyPages, deckSummary],
  );

  if ((manifestLoading && !manifest) || (!entry && !manifestCurrent && manifestFetching)) {
    return (
      <div className="weq-report-root weq-report-loading">
        <LoaderCircle className="weq-report-spin" size={32} aria-label="正在加载年度报告" />
      </div>
    );
  }
  if (!manifest) {
    return (
      <div className="weq-report-root weq-report-error">
        <p>年度报告目录加载失败</p>
        <button type="button" onClick={onRetry}>
          <RefreshCw size={16} />
          返回重试
        </button>
      </div>
    );
  }
  if ((manifestCurrent && candidatePages.length === 0) || (!entry && noOwnData)) {
    return (
      <div className="weq-report-root weq-report-empty">
        <EmptyState
          icon={<FEATURE_ICONS.annual />}
          title={`${reportEraLabel(year)}还没有可讲的卡片`}
          body="至少需要发出过一条私聊或群聊消息，这份报告才会出现。"
        />
        <button type="button" onClick={entry ? backToEntry : onRetry}>
          {entry ? '换个年份' : '重新读取'}
        </button>
      </div>
    );
  }

  const readyCount = readyPages.length;
  const visiblePages = pages.filter((page) => page.id === currentSlide || page.id === leaving);
  const availableYears = manifest.availableYears ?? [];
  const canSwitchYear = entry && !onEntry;

  return (
    <div
      className="weq-report-root is-deck"
      ref={rootRef}
      data-playing={tabActive ? 'yes' : 'no'}
      data-entry={onEntry ? 'yes' : 'no'}
      data-immersive={immersive || undefined}
    >
      <div className="weq-report-chrome">
        <button
          type="button"
          className="weq-report-fullscreen"
          onClick={toggleFullscreen}
          aria-pressed={isFullscreen || immersive}
          aria-label={isFullscreen || immersive ? '退出全屏播放' : '全屏播放'}
          title={isFullscreen || immersive ? '退出全屏（Esc）' : '全屏播放'}
        >
          {isFullscreen || immersive ? (
            <Minimize2 size={14} aria-hidden />
          ) : (
            <Maximize2 size={14} aria-hidden />
          )}
          <span>{isFullscreen || immersive ? '退出全屏' : '全屏播放'}</span>
        </button>
        <div className="weq-report-brand" ref={yearMenuRef}>
          {canSwitchYear ? (
            <div className="weq-report-year-switcher">
              <button
                type="button"
                className="weq-report-year-trigger"
                aria-haspopup="menu"
                aria-expanded={yearMenuOpen}
                aria-label={`切换报告年份或回到封面（当前：${reportPeriodLabel(year)}）`}
                onClick={() => setYearMenuOpen((open) => !open)}
              >
                <span
                  className={`weq-report-brand-year${year === ALL_TIME_YEAR ? ' is-all-time' : ' weq-number'}`}
                >
                  {reportPeriodLabel(year)}
                </span>
                <ChevronDown
                  size={13}
                  className={`weq-report-year-chevron${yearMenuOpen ? ' is-open' : ''}`}
                  aria-hidden
                />
              </button>
              {yearMenuOpen ? (
                <div
                  className="weq-report-year-menu"
                  role="menu"
                  aria-label="切换报告年份"
                  style={yearMenuLayer ? { zIndex: yearMenuLayer } : undefined}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="weq-report-year-option is-cover"
                    onClick={() => {
                      setYearMenuOpen(false);
                      backToEntry();
                    }}
                  >
                    <House size={13} aria-hidden />
                    <span>回到封面</span>
                  </button>
                  {availableYears.length > 0 ? (
                    <div className="weq-report-year-sep" role="separator" />
                  ) : null}
                  {availableYears.map((itemYear) => {
                    const isAll = isAllTimeYear(itemYear);
                    const selected = itemYear === year;
                    return (
                      <button
                        key={itemYear}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={`weq-report-year-option${selected ? ' is-selected' : ''}`}
                        onClick={() => switchYearFromDeck(itemYear)}
                      >
                        <span className={isAll ? undefined : 'weq-number'}>
                          {isAll ? '历史以来' : `${itemYear} 年`}
                        </span>
                        {selected ? <Check size={13} aria-hidden /> : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : (
            <span
              className={`weq-report-brand-year${year === ALL_TIME_YEAR ? ' is-all-time' : ' weq-number'}`}
            >
              {reportPeriodLabel(year)}
            </span>
          )}
          <span className="weq-report-brand-name">{reportKindLabel(year)}</span>
          {scopeLabel ? <span className="weq-report-brand-scope">{scopeLabel}</span> : null}
        </div>
        <div className="weq-report-progress">
          <span className="weq-number">
            {String(Math.max(1, index - pageOffset + 1)).padStart(2, '0')}
          </span>
          <span className="weq-report-progress-slash" aria-hidden>
            /
          </span>
          <span className="weq-report-progress-total weq-number">
            {String(pages.length).padStart(2, '0')}
          </span>
        </div>
      </div>

      <AnnualReportStage
        index={index}
        count={pages.length + pageOffset}
        onIndexChange={moveTo}
        guard={runPageGuard}
      >
        {entry && (onEntry || leaving === ENTRY_SLIDE) && (
          <div
            className={`weq-report-slide${onEntry ? ' is-active' : ''}`}
            data-slide-direction={navigation.direction}
            aria-hidden={!onEntry || !tabActive}
            inert={!onEntry || !tabActive}
            tabIndex={onEntry && tabActive ? 0 : -1}
          >
            <div className="weq-report-entry-wrap">
              <AnnualReportEntry
                manifest={manifest}
                loading={manifestLoading}
                isFetching={manifestFetching || !manifestCurrent}
                error={manifestError}
                noOwnData={noOwnData}
                selectedYear={year}
                onSelectYear={(nextYear) => {
                  if (nextYear !== year) setSavedSlide(null);
                  onSelectYear(nextYear);
                }}
                onGenerate={() => moveTo(1)}
              />
            </div>
          </div>
        )}
        {visiblePages.map((page) => {
          const pageIndex = pages.indexOf(page);
          const state = states[page.id] ?? IDLE_PAGE;
          const current = page.id === currentSlide;
          const interactive = current && tabActive;
          // 退场页在 rp-slide-out 期间冻结离开前的渲染态（不立刻翻 active=false），
          // 避免销毁里程表滚轮或触发 data-enter="out" 反向过渡与退场动画打架。
          const pageActive = (current || page.id === leaving) && tabActive;
          const isInstantSlide = current && navigation.instantSlide === page.id;
          return (
            <div
              className={`weq-report-slide${current ? ' is-active' : ''}${
                isInstantSlide ? ' is-instant-status' : ''
              }`}
              key={`${deckVersion}:${page.id}`}
              data-slide-direction={navigation.direction}
              aria-hidden={!interactive}
              inert={!interactive}
              tabIndex={interactive ? 0 : -1}
              onScroll={
                interactive && state.status === 'ok'
                  ? (event) => pageScroll.current.set(page.id, event.currentTarget.scrollTop)
                  : undefined
              }
            >
              {state.status === 'loading' ||
              state.status === 'idle' ||
              state.status === 'cancelled' ? (
                <ReportPageLoading
                  page={page}
                  year={year}
                  order={pageIndex + 1}
                  readyCount={readyCount}
                  total={pages.length}
                  queued={state.status === 'idle'}
                  cancelled={state.status === 'cancelled'}
                  cancellable={state.status === 'loading' && current}
                  onCancel={() => cancelPage(page.id)}
                  onRetry={() => retryPage(page.id)}
                />
              ) : null}
              {state.status === 'error' ? (
                <div className="weq-report-page-status is-error" role="alert">
                  <p className="weq-report-page-status-title">「{page.title}」未能加载</p>
                  <p className="weq-report-page-status-desc">{state.error}</p>
                  <button type="button" onClick={() => retryPage(page.id)}>
                    <RefreshCw size={15} aria-hidden />
                    重新计算
                  </button>
                </div>
              ) : null}
              {state.status === 'ok' ? (
                <ReportViewContext.Provider value={page.id === 'end' ? endContext : contextValue}>
                  <ReportPageContent page={page} data={state.data} active={pageActive} />
                </ReportViewContext.Provider>
              ) : null}
            </div>
          );
        })}
      </AnnualReportStage>

      <div className="weq-report-rail" aria-label="报告翻页">
        {currentPage ? (
          <div className="weq-report-rail-current" aria-hidden>
            <span className="weq-report-rail-current-index weq-number">
              {String(Math.max(1, index - pageOffset + 1)).padStart(2, '0')}
            </span>
            <span className="weq-report-rail-current-title">{currentPage.title}</span>
          </div>
        ) : null}
        <div className="weq-report-rail-controls">
          <button
            type="button"
            className="weq-report-rail-arrow"
            onClick={() => moveTo(index - 1)}
            disabled={index === 0}
            aria-label="上一页"
          >
            <ChevronUp size={16} aria-hidden />
          </button>
          <div className="weq-report-ticks">
            {pages.map((page, pageIndex) => (
              <button
                key={page.id}
                type="button"
                className={`weq-report-tick${pageIndex + pageOffset === index ? ' is-active' : ''}`}
                onClick={() => moveTo(pageIndex + pageOffset)}
                aria-label={`第 ${pageIndex + 1} 页：${page.title}`}
                aria-current={pageIndex + pageOffset === index}
                title={`第 ${pageIndex + 1} 页：${page.title}`}
              >
                <span className="weq-report-tick-name" aria-hidden>
                  {page.title}
                </span>
                <span className="weq-report-tick-mark" aria-hidden />
              </button>
            ))}
          </div>
          <button
            type="button"
            className="weq-report-rail-arrow"
            onClick={() => moveTo(index + 1)}
            disabled={index === pages.length + pageOffset - 1}
            aria-label="下一页"
          >
            <ChevronDown size={16} aria-hidden />
          </button>
        </div>
      </div>
      <div className="weq-report-hint" data-visible={index === 1 ? 'yes' : 'no'}>
        <span className="weq-report-hint-arrow" aria-hidden />
        向下滑动继续
      </div>
      {/* 报告内的浮层宿主 —— 全屏播放时分享灯箱挂这里，否则仍挂 body。详见 reportContext.ts。 */}
      <div className="weq-report-overlay" ref={overlayHostRef} />
    </div>
  );
}
