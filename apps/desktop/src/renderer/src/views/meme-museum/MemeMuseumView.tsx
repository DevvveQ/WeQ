/**
 * 表情包博物馆 & 梗起源考古（独立页）。
 *
 * 导出签名遵循群板 #10 `FeatureExperienceViewProps` 契约：
 * - `export function MemeMuseumView(props: MemeMuseumViewProps)`
 * - `export default MemeMuseumView`
 */

import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { Loader2, Play, Sparkles } from 'lucide-react';
import type {
  MemeFavoriteResult,
  MemeFilterCategory,
  MemeItemDetail,
  MemeItemSummary,
  MemeLeaderboardsResult,
  MemeScanMode,
  MemeScanProgress,
  MemeSortBy,
} from '@weq/service';
import { exportAnalyticsCard } from '../../components/analyticsShot';
import { useToastApi } from '../../components/Toast.shared';
import { savedFileNotificationSource } from '../../lib/notificationNavigation.shared';
import { IS_WEB } from '../../lib/target.shared';
import { useViewState } from '../../state/view';
import { client } from '../../trpc/client';
import { MemeArchaeologyDrawer } from './MemeArchaeologyDrawer';
import { renderMemeIdCardCanvasPng } from './memeIdCardCanvas';
import { MemeLeaderboards } from './MemeLeaderboards';
import { MemeMasonryGrid } from './MemeMasonryGrid';
import { MemeMuseumHeader, type MemeMuseumTab } from './MemeMuseumHeader';
import { buildMemeIdCardData, memeDisplayTitle, type MemeMuseumViewProps } from './types';
import './MemeMuseum.css';

const PAGE_SIZE = 48;

function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function base64ToBlob(base64: string, mime: string): Blob {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function MemeMuseumView({
  onLocateMessage,
  onOpenGapPreview,
}: MemeMuseumViewProps = {}): ReactElement {
  const toast = useToastApi();
  const openedUin = useViewState((s) => s.openedUin);

  const [status, setStatus] = useState<MemeScanProgress | null>(null);
  const [activeTab, setActiveTab] = useState<MemeMuseumTab>('gallery');
  const [filter, setFilter] = useState<MemeFilterCategory>('all');
  const [sort, setSort] = useState<MemeSortBy>('hot');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  const [items, setItems] = useState<MemeItemSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [leaderboards, setLeaderboards] = useState<MemeLeaderboardsResult | null>(null);
  const [loadingBoards, setLoadingBoards] = useState(false);

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [exportingPack, setExportingPack] = useState(false);

  const [favoritingKey, setFavoritingKey] = useState<string | null>(null);
  const [favoritedKeys, setFavoritedKeys] = useState<Set<string>>(() => new Set());

  // 考古卡抽屉状态
  const [activeMemeKey, setActiveMemeKey] = useState<string | null>(null);
  const [activeDetail, setActiveDetail] = useState<MemeItemDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [drawerFavFeedback, setDrawerFavFeedback] = useState<MemeFavoriteResult | null>(null);
  const [exportingSingle, setExportingSingle] = useState(false);
  const [exportingIdCard, setExportingIdCard] = useState(false);

  const mountedRef = useRef(true);
  const listReqSeqRef = useRef(0);
  const lastRefreshQualifiedRef = useRef(-1);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 搜索防抖
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput.trim()), 220);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // 加载藏品分页
  const fetchListPage = useCallback(
    async (offset: number, append: boolean) => {
      const seq = ++listReqSeqRef.current;
      if (append) setLoadingMore(true);
      else setLoadingList(true);
      try {
        const res = await client.account.memeMuseum.list.query({
          filter,
          sort,
          search: debouncedSearch || undefined,
          limit: PAGE_SIZE,
          offset,
        });
        if (!mountedRef.current || seq !== listReqSeqRef.current) return;
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotal(res.total);
        setHasMore(res.hasMore);
      } catch (error) {
        if (mountedRef.current && seq === listReqSeqRef.current) {
          toast.push({
            tone: 'error',
            title: '读取馆藏列表失败',
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        if (mountedRef.current && seq === listReqSeqRef.current) {
          setLoadingList(false);
          setLoadingMore(false);
        }
      }
    },
    [filter, sort, debouncedSearch, toast],
  );

  // 加载双榜
  const fetchLeaderboards = useCallback(async () => {
    setLoadingBoards(true);
    try {
      const res = await client.account.memeMuseum.leaderboards.query({ limit: 30 });
      if (mountedRef.current) setLeaderboards(res);
    } catch (error) {
      if (mountedRef.current) {
        toast.push({
          tone: 'error',
          title: '读取排行榜失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (mountedRef.current) setLoadingBoards(false);
    }
  }, [toast]);

  const refreshersRef = useRef({ activeTab, fetchListPage, fetchLeaderboards });
  useEffect(() => {
    refreshersRef.current = { activeTab, fetchListPage, fetchLeaderboards };
  }, [activeTab, fetchListPage, fetchLeaderboards]);

  // 账号切换或挂载时初始化状态并订阅实时进度
  useEffect(() => {
    let active = true;
    lastRefreshQualifiedRef.current = -1;
    setActiveMemeKey(null);
    setActiveDetail(null);
    setSelectedKeys(new Set());
    setSelectionMode(false);
    setLeaderboards(null);

    const handleProgress = (next: MemeScanProgress) => {
      if (!active) return;
      setStatus(next);
      const qualified = next.stats.qualifiedCount;
      const shouldRefresh =
        lastRefreshQualifiedRef.current === -1 ||
        (!next.running && qualified !== lastRefreshQualifiedRef.current) ||
        (next.running && qualified > 0 && qualified - lastRefreshQualifiedRef.current >= 24);
      if (shouldRefresh) {
        lastRefreshQualifiedRef.current = qualified;
        const {
          activeTab: tab,
          fetchListPage: loadList,
          fetchLeaderboards: loadBoards,
        } = refreshersRef.current;
        void loadList(0, false);
        if (tab === 'leaderboards') void loadBoards();
      }
    };

    void client.account.memeMuseum.status
      .query()
      .then(handleProgress)
      .catch(() => undefined);

    const sub = client.account.memeMuseum.onProgress.subscribe(undefined, {
      onData: handleProgress,
      onError: () => {
        /* 订阅断开时由下方轮询兜底 */
      },
    });

    return () => {
      active = false;
      sub.unsubscribe();
    };
  }, [openedUin]);

  // 扫描运行中提供低频轮询兜底（兼容无 WS 推送的 HTTP Web 代理）
  useEffect(() => {
    if (!status?.running) return;
    const timer = setInterval(() => {
      void client.account.memeMuseum.status
        .query()
        .then((next) => {
          if (!mountedRef.current) return;
          setStatus(next);
          if (!next.running) {
            lastRefreshQualifiedRef.current = next.stats.qualifiedCount;
            void fetchListPage(0, false);
            if (activeTab === 'leaderboards') void fetchLeaderboards();
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => clearInterval(timer);
  }, [status?.running, activeTab, fetchListPage, fetchLeaderboards]);

  // 筛选/排序/搜索变化时刷新列表
  useEffect(() => {
    void fetchListPage(0, false);
  }, [fetchListPage]);

  // 切到双榜时加载榜单
  useEffect(() => {
    if (activeTab === 'leaderboards') {
      void fetchLeaderboards();
    }
  }, [activeTab, fetchLeaderboards]);

  // 打开考古卡时拉取详情
  useEffect(() => {
    if (!activeMemeKey) {
      setActiveDetail(null);
      setDrawerFavFeedback(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setDrawerFavFeedback(null);
    void client.account.memeMuseum.detail
      .query({ memeKey: activeMemeKey })
      .then((detail) => {
        if (!cancelled && mountedRef.current) setActiveDetail(detail);
      })
      .catch((error) => {
        if (!cancelled && mountedRef.current) {
          toast.push({
            tone: 'error',
            title: '读取梗起源考古记录失败',
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeMemeKey, toast]);

  const handleStartScan = useCallback(
    async (mode: MemeScanMode) => {
      try {
        const next = await client.account.memeMuseum.startScan.mutate({ mode });
        if (!mountedRef.current) return;
        setStatus(next);
        if (mode === 'rebuild') {
          setItems([]);
          setTotal(0);
          setHasMore(false);
          setLeaderboards(null);
          lastRefreshQualifiedRef.current = 0;
        }
      } catch (error) {
        toast.push({
          tone: 'error',
          title: '启动表情包扫描失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [toast],
  );

  const handlePauseScan = useCallback(async () => {
    try {
      const next = await client.account.memeMuseum.pauseScan.mutate();
      if (mountedRef.current) setStatus(next);
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '暂停扫描失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }, [toast]);

  const handleLoadMore = useCallback(() => {
    if (loadingMore || !hasMore) return;
    void fetchListPage(items.length, true);
  }, [fetchListPage, hasMore, items.length, loadingMore]);

  const handleToggleSelectKey = useCallback((memeKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(memeKey)) next.delete(memeKey);
      else next.add(memeKey);
      return next;
    });
  }, []);

  const handleFavorite = useCallback(
    async (item: MemeItemSummary, fromDrawer = false) => {
      if (favoritingKey) return;
      setFavoritingKey(item.memeKey);
      if (fromDrawer) setDrawerFavFeedback(null);
      try {
        const res = await client.account.memeMuseum.favoriteItem.mutate({
          memeKey: item.memeKey,
        });
        if (!mountedRef.current) return;
        if (fromDrawer) setDrawerFavFeedback(res);
        if (res.ok) {
          setFavoritedKeys((prev) => new Set(prev).add(item.memeKey));
          toast.push({
            tone: 'success',
            title: res.status === 'already_exists' ? '已在收藏列表中' : '已收藏到 QQ 表情',
            detail: res.message,
          });
        } else {
          toast.push({
            tone: 'warning',
            title: '未能完成收藏',
            detail: res.message,
          });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (fromDrawer) {
          setDrawerFavFeedback({ ok: false, status: 'error', message: msg });
        }
        toast.push({ tone: 'error', title: '收藏操作失败', detail: msg });
      } finally {
        if (mountedRef.current) setFavoritingKey(null);
      }
    },
    [favoritingKey, toast],
  );

  const handleExportPack = useCallback(
    async (format: 'zip' | 'directory', singleKeys?: string[]) => {
      const isSingle = Boolean(singleKeys?.length);
      if (isSingle) setExportingSingle(true);
      else setExportingPack(true);
      try {
        const keys = singleKeys?.length
          ? singleKeys
          : selectionMode && selectedKeys.size > 0
            ? [...selectedKeys]
            : undefined;
        const res = await client.account.memeMuseum.exportPack.mutate({
          ...(keys
            ? { memeKeys: keys }
            : { topN: 50, filter, sort, search: debouncedSearch || undefined }),
          format: IS_WEB ? 'zip' : format,
          webDownload: IS_WEB,
        });
        if (!mountedRef.current) return;
        if (res.canceled) return;
        if (!res.saved) {
          toast.push({
            tone: 'warning',
            title: '导出未完成',
            detail: res.error || '所选藏品在本地均无可用图片文件。',
          });
          return;
        }
        if (
          'downloadBase64' in res &&
          typeof res.downloadBase64 === 'string' &&
          res.downloadBase64
        ) {
          const blob = base64ToBlob(res.downloadBase64, 'application/zip');
          triggerBrowserDownload(blob, res.fileName || 'meme-museum.zip');
        }
        toast.push({
          tone: 'success',
          title: `已导出 ${res.exportedCount} 张高清原图`,
          detail:
            res.missingCount > 0
              ? `${res.path || res.fileName || ''}（另有 ${res.missingCount} 张本地暂缺已记入清单）`
              : res.path || res.fileName,
          ...(res.path ? { source: savedFileNotificationSource(res.path) } : {}),
        });
        if (!isSingle && selectionMode) {
          setSelectionMode(false);
          setSelectedKeys(new Set());
        }
      } catch (error) {
        toast.push({
          tone: 'error',
          title: '打包导出失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (mountedRef.current) {
          setExportingSingle(false);
          setExportingPack(false);
        }
      }
    },
    [debouncedSearch, filter, selectedKeys, selectionMode, sort, toast],
  );

  const handleExportIdCard = useCallback(async () => {
    if (!activeDetail || exportingIdCard) return;
    setExportingIdCard(true);
    try {
      const idCardData = buildMemeIdCardData(activeDetail, openedUin ?? undefined);
      const title = memeDisplayTitle(activeDetail.item);
      const config = await client.account.getAccountConfig.query().catch(() => null);
      const res = await exportAnalyticsCard({
        kind: 'meme-card',
        label: '表情包身份证',
        title: `${activeDetail.item.archiveCode}_${title}`,
        expectedAccountUin: openedUin ?? undefined,
        expectedAccountConfigId: config?.configId,
        data: idCardData,
      });
      if (!mountedRef.current) return;
      if (res.canceled) return;
      if (res.taskId) {
        toast.push({
          tone: 'info',
          title: '正在生成表情包身份证长图',
          detail: '已提交至导出任务列表，完成后自动保存。',
        });
        return;
      }
      if (res.saved) {
        toast.push({
          tone: 'success',
          title: '表情包身份证 PNG 已保存',
          detail: res.path,
          ...(res.path ? { source: savedFileNotificationSource(res.path) } : {}),
        });
        return;
      }

      // 独立 Web 服务无桌面渲染引擎时自动降级浏览器高清 Canvas 导出
      const blob = await renderMemeIdCardCanvasPng(idCardData);
      triggerBrowserDownload(blob, `表情包身份证_${activeDetail.item.archiveCode}.png`);
      toast.push({
        tone: 'success',
        title: '表情包身份证 PNG 已下载',
        detail: `${activeDetail.item.archiveCode} 文物档案长图已生成。`,
      });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: '生成表情包身份证失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (mountedRef.current) setExportingIdCard(false);
    }
  }, [activeDetail, exportingIdCard, openedUin, toast]);

  const showWelcomeEmpty =
    activeTab === 'gallery' &&
    !loadingList &&
    items.length === 0 &&
    !status?.running &&
    !debouncedSearch &&
    filter === 'all' &&
    (status?.stats.qualifiedCount ?? 0) === 0;

  return (
    <div className="mm-page">
      <MemeMuseumHeader
        status={status}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        filter={filter}
        onFilterChange={(f) => {
          setFilter(f);
          setSelectedKeys(new Set());
        }}
        sort={sort}
        onSortChange={setSort}
        search={searchInput}
        onSearchChange={setSearchInput}
        onStartScan={(mode) => void handleStartScan(mode)}
        onPauseScan={() => void handlePauseScan()}
        selectionMode={selectionMode}
        selectedCount={selectedKeys.size}
        exportingPack={exportingPack}
        onToggleSelectionMode={() => {
          setSelectionMode((prev) => {
            if (prev) setSelectedKeys(new Set());
            return !prev;
          });
        }}
        onClearSelection={() => {
          setSelectionMode(false);
          setSelectedKeys(new Set());
        }}
        onExportPack={(fmt) => void handleExportPack(fmt)}
      />

      <main className="mm-main">
        {activeTab === 'gallery' ? (
          showWelcomeEmpty ? (
            <section className="mm-hero-empty">
              <div className="mm-hero-badge">
                <Sparkles size={22} />
              </div>
              <h2>开启你的聊天表情包考古之旅</h2>
              <p>
                后台低优先级流式扫描本地历史聊天，自动收录 QQ 自定义表情、热图、商城表情、超级表情，
                以及普通图片中跨消息复用 ≥ 2 次的同 MD5 经典梗图，同时智能过滤单次生活照与截图。
              </p>
              <ul className="mm-hero-features">
                <li>独立派生索引库，绝不写入 QQ 原始数据库</li>
                <li>支持随时暂停与断点续扫，活库增量更新秒级补齐</li>
                <li>考据首发时间、首发人与跨群扩散链，一键生成表情包身份证长图</li>
              </ul>
              <button
                type="button"
                className="mm-btn is-primary is-lg"
                onClick={() => void handleStartScan('resume')}
              >
                <Play size={16} />
                <span>开始建馆扫描</span>
              </button>
            </section>
          ) : loadingList && items.length === 0 ? (
            <div className="mm-empty-state">
              <Loader2 size={24} className="mm-spin" />
              <p>正在陈列馆藏表情…</p>
            </div>
          ) : items.length === 0 ? (
            <div className="mm-empty-state">
              <Sparkles size={26} strokeWidth={1.4} />
              <h3>{status?.running ? '正在挖掘首批馆藏表情…' : '当前筛选下暂无匹配的馆藏'}</h3>
              <p>
                {status?.running
                  ? '扫描命中首批藏品后展厅会自动陈列，你可以先浏览其他页面或随时暂停。'
                  : '试试切换分类筛选或清空搜索关键词。'}
              </p>
            </div>
          ) : (
            <MemeMasonryGrid
              items={items}
              total={total}
              hasMore={hasMore}
              loadingMore={loadingMore}
              selectionMode={selectionMode}
              selectedKeys={selectedKeys}
              favoritingKey={favoritingKey}
              favoritedKeys={favoritedKeys}
              onSelectCard={(item) => setActiveMemeKey(item.memeKey)}
              onToggleSelectKey={handleToggleSelectKey}
              onQuickFavorite={(item) => void handleFavorite(item, false)}
              onLoadMore={handleLoadMore}
            />
          )
        ) : (
          <MemeLeaderboards
            data={leaderboards}
            loading={loadingBoards}
            onInspectMeme={(item) => setActiveMemeKey(item.memeKey)}
          />
        )}
      </main>

      {activeMemeKey && (
        <MemeArchaeologyDrawer
          detail={activeDetail}
          loading={loadingDetail}
          accountUin={openedUin ?? undefined}
          favoriting={favoritingKey === activeMemeKey}
          favoriteFeedback={drawerFavFeedback}
          exportingImage={exportingSingle}
          exportingIdCard={exportingIdCard}
          onClose={() => setActiveMemeKey(null)}
          onFavorite={() => {
            if (activeDetail) void handleFavorite(activeDetail.item, true);
          }}
          onExportOriginal={() => {
            if (activeDetail) void handleExportPack('zip', [activeDetail.item.memeKey]);
          }}
          onExportIdCard={() => void handleExportIdCard()}
          onLocateMessage={onLocateMessage}
          onOpenGapPreview={onOpenGapPreview}
        />
      )}
    </div>
  );
}

export default MemeMuseumView;
