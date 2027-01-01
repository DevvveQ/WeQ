import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  FileCode2,
  Film,
  Pause,
  Play,
  RefreshCw,
  Search,
  Square,
  UserRound,
  UsersRound,
  X,
} from 'lucide-react';
import { FEATURE_ICONS } from '../../lib/featureIcons.shared';
import type { StarOrbitNode } from '@weq/service/star-orbit';
import { EmptyState } from '../../components/EmptyState';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { useToastApi } from '../../components/Toast.shared';
import { savedFileNotificationSource } from '../../lib/notificationNavigation.shared';
import { topSurface } from '../../lib/surfaceEscape';
import { trpc } from '../../trpc/client';
import { IS_ELECTRON } from '../../lib/target.shared';
import { StarOrbitCanvas, type StarOrbitCanvasHandle } from './StarOrbitCanvas';
import { StarOrbitDetailCard } from './StarOrbitDetailCard';
import { StarOrbitPreviewModal } from './StarOrbitPreviewModal';
import {
  buildStandaloneOrbitHtml,
  canRecordStarOrbitWebM,
  dataUrlToBlob,
  recordStarOrbitWebM,
  saveOrbitArtifact,
} from './exportOrbit';
import { formatCompactCount, formatMonthShort, formatMonthZh } from './orbitMath';
import type { StarOrbitFilterKind, StarOrbitPlaybackSpeed, StarOrbitViewProps } from './types';
import './star-orbit.css';

const PLAYBACK_SPEEDS: readonly StarOrbitPlaybackSpeed[] = [0.5, 1, 2, 4];

export function StarOrbitView({
  onLocateMessage,
  onOpenGapPreview,
  onOpenConversation,
}: StarOrbitViewProps = {}) {
  const toast = useToastApi();
  const [forceToken, setForceToken] = useState(0);
  const overviewQuery = trpc.account.starOrbit.overview.useQuery(
    { forceRefresh: forceToken > 0, maxNodes: 140 },
    {
      refetchOnWindowFocus: false,
      staleTime: 120_000,
    },
  );
  const dataset = overviewQuery.data;
  const months = dataset?.months ?? [];
  const maxMonthIndex = Math.max(0, months.length - 1);

  const canvasRef = useRef<StarOrbitCanvasHandle | null>(null);
  const topbarRef = useRef<HTMLElement | null>(null);
  const [topbarBottom, setTopbarBottom] = useState<number>(68);
  const playheadRef = useRef<number>(0);
  const [playheadUi, setPlayheadUi] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(false);
  const [speed, setSpeed] = useState<StarOrbitPlaybackSpeed>(1);
  const [filter, setFilter] = useState<StarOrbitFilterKind>('all');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [highlightedNodeId, setHighlightedNodeId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [previewState, setPreviewState] = useState<{
    node: StarOrbitNode;
    month: string;
    focusMsgId?: string;
  } | null>(null);

  // 导出状态
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [recordRangeStart, setRecordRangeStart] = useState(0);
  const [recordRangeEnd, setRecordRangeEnd] = useState(0);
  const [recording, setRecording] = useState<{ active: boolean; progress: number } | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const recordAbortRef = useRef<AbortController | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);

  const webmSupported = useMemo(() => canRecordStarOrbitWebM(), []);

  // 动态测量顶栏折行后的实际底边，供下方浮层安全定位
  useEffect(() => {
    const el = topbarRef.current;
    if (!el) return;
    const syncOffset = () => {
      const next = Math.max(58, Math.ceil(el.offsetTop + el.offsetHeight + 10));
      setTopbarBottom((prev) => (prev === next ? prev : next));
    };
    syncOffset();
    const ro = new ResizeObserver(syncOffset);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dataset?.generatedAt]);

  // 首次加载完成时停在最新月份并初始化录制区间
  const initializedForRef = useRef<number>(0);
  useEffect(() => {
    if (!dataset || dataset.months.length === 0) return;
    if (initializedForRef.current === dataset.generatedAt) return;
    initializedForRef.current = dataset.generatedAt;
    const lastIdx = dataset.months.length - 1;
    playheadRef.current = lastIdx;
    setPlayheadUi(lastIdx);
    setRecordRangeStart(0);
    setRecordRangeEnd(lastIdx);
  }, [dataset]);

  // 点击外部关闭搜索下拉与导出浮层
  useEffect(() => {
    if (!exportMenuOpen && !searchOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        exportMenuOpen &&
        exportMenuRef.current &&
        target &&
        !exportMenuRef.current.contains(target)
      ) {
        setExportMenuOpen(false);
      }
      if (
        searchOpen &&
        searchWrapRef.current &&
        target &&
        !searchWrapRef.current.contains(target)
      ) {
        setSearchOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [exportMenuOpen, searchOpen]);

  // 播放驱动循环：平滑推进 playheadRef，并以 ~20Hz 同步给时间轴 UI
  useEffect(() => {
    if (!playing || months.length <= 1 || recording?.active) return;
    let rafId = 0;
    let prev = performance.now();
    let lastUiSync = 0;

    const tick = (now: number) => {
      const dt = Math.min(0.08, (now - prev) / 1000);
      prev = now;
      // 1x 速度约每秒推进 0.65 个月，节奏从容优雅
      let next = playheadRef.current + dt * 0.65 * speed;
      if (next >= maxMonthIndex) {
        next = maxMonthIndex;
        playheadRef.current = next;
        setPlayheadUi(next);
        setPlaying(false);
        return;
      }
      playheadRef.current = next;
      if (now - lastUiSync >= 45) {
        lastUiSync = now;
        setPlayheadUi(next);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, speed, months.length, maxMonthIndex, recording?.active]);

  const jumpToMonth = useCallback(
    (index: number) => {
      const clamped = Math.min(maxMonthIndex, Math.max(0, index));
      playheadRef.current = clamped;
      setPlayheadUi(clamped);
      canvasRef.current?.requestRender();
    },
    [maxMonthIndex],
  );

  const handleTogglePlay = useCallback(() => {
    if (months.length <= 1 || recording?.active) return;
    setPlaying((wasPlaying) => {
      if (!wasPlaying && playheadRef.current >= maxMonthIndex - 0.02) {
        playheadRef.current = 0;
        setPlayheadUi(0);
        canvasRef.current?.requestRender();
      }
      return !wasPlaying;
    });
  }, [months.length, maxMonthIndex, recording?.active]);

  // 快捷键：无上层浮层时 Space 播放/暂停、左右箭头切月，Esc 分层关闭单个面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (previewState || topSurface(document)) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        if (e.key === 'Escape' && searchOpen) {
          e.preventDefault();
          setSearchOpen(false);
        }
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPlaying(false);
        jumpToMonth(Math.round(playheadRef.current) - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPlaying(false);
        jumpToMonth(Math.round(playheadRef.current) + 1);
      } else if (e.key === 'Escape') {
        if (exportMenuOpen) {
          e.preventDefault();
          setExportMenuOpen(false);
        } else if (searchOpen) {
          e.preventDefault();
          setSearchOpen(false);
        } else if (selectedNodeId) {
          e.preventDefault();
          setSelectedNodeId(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exportMenuOpen, handleTogglePlay, jumpToMonth, previewState, searchOpen, selectedNodeId]);

  const currentMonthIdx = Math.min(maxMonthIndex, Math.max(0, Math.round(playheadUi)));
  const currentMonth = months[currentMonthIdx] ?? '';
  const currentSummary = dataset?.monthSummaries[currentMonthIdx] ?? null;

  const selectedNode = useMemo(
    () => (selectedNodeId ? (dataset?.nodes.find((n) => n.id === selectedNodeId) ?? null) : null),
    [dataset?.nodes, selectedNodeId],
  );

  // 搜索候选列表（按当前筛选类型过滤，按名字/QQ号/群号匹配）
  const searchResults = useMemo(() => {
    if (!dataset) return [];
    const q = searchQuery.trim().toLowerCase();
    const pool = filter === 'all' ? dataset.nodes : dataset.nodes.filter((n) => n.kind === filter);
    if (!q) return pool.slice(0, 8);
    return pool
      .filter(
        (n) =>
          n.name.toLowerCase().includes(q) ||
          n.uin.includes(q) ||
          n.targetId.toLowerCase().includes(q),
      )
      .slice(0, 10);
  }, [dataset, filter, searchQuery]);

  const handleLocateStar = useCallback(
    (node: StarOrbitNode) => {
      setSearchOpen(false);
      setSearchQuery('');
      setPlaying(false);
      setSelectedNodeId(node.id);
      setHighlightedNodeId(node.id);
      // 若当前月该星体无互动，贴心自动切到它的最热峰值月，确保立刻点亮可见
      if (!node.months[currentMonth]) {
        const peakIdx = months.indexOf(node.peakMonth);
        if (peakIdx >= 0) {
          jumpToMonth(peakIdx);
        }
      }
      window.setTimeout(() => {
        canvasRef.current?.focusNode(node.id);
      }, 60);
      window.setTimeout(() => {
        setHighlightedNodeId((prev) => (prev === node.id ? null : prev));
      }, 2400);
    },
    [currentMonth, months, jumpToMonth],
  );

  // 时间轴直方图最大值（用于背景活跃曲线）
  const maxSummaryMessages = useMemo(
    () => Math.max(1, ...(dataset?.monthSummaries.map((s) => s.totalMessages) ?? [1])),
    [dataset?.monthSummaries],
  );

  const handleRefresh = useCallback(() => {
    setPlaying(false);
    setForceToken((prev) => prev + 1);
  }, []);

  const handleExportPng = useCallback(async () => {
    setExportMenuOpen(false);
    const dataUrl = canvasRef.current?.captureSnapshotDataUrl();
    if (!dataUrl) {
      toast.push({ tone: 'warning', title: '画布尚未就绪，稍后再试' });
      return;
    }
    setExportBusy(true);
    try {
      const blob = await dataUrlToBlob(dataUrl);
      const fileName = `weq-star-orbit-${currentMonth || 'snapshot'}.png`;
      const res = await saveOrbitArtifact({ kind: 'png', fileName, blob });
      if (res.cancelled) return;
      toast.push({
        tone: 'success',
        title: res.viaBrowser ? '已下载高清 PNG 快照' : '高清 PNG 快照已保存',
        detail: res.path || fileName,
        ...(res.path ? { source: savedFileNotificationSource(res.path) } : {}),
      });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: 'PNG 导出失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setExportBusy(false);
    }
  }, [currentMonth, toast]);

  const handleExportHtml = useCallback(async () => {
    setExportMenuOpen(false);
    if (!dataset) return;
    setExportBusy(true);
    try {
      const pal = canvasRef.current?.getPalette();
      const accentHex = pal
        ? `#${[pal.accent.r, pal.accent.g, pal.accent.b]
            .map((v) => v.toString(16).padStart(2, '0'))
            .join('')}`
        : '#0099ff';
      const html = buildStandaloneOrbitHtml(dataset, {
        accentHex,
        isDark: pal?.isDark ?? true,
      });
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const fileName = `weq-star-orbit-${months[0] || 'all'}-${months[maxMonthIndex] || 'now'}.html`;
      const res = await saveOrbitArtifact({ kind: 'html', fileName, blob });
      if (res.cancelled) return;
      toast.push({
        tone: 'success',
        title: res.viaBrowser ? '已下载离线星轨 HTML' : '离线星轨 HTML 已保存',
        detail: res.path || fileName,
        ...(res.path ? { source: savedFileNotificationSource(res.path) } : {}),
      });
    } catch (error) {
      toast.push({
        tone: 'error',
        title: 'HTML 导出失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setExportBusy(false);
    }
  }, [dataset, months, maxMonthIndex, toast]);

  const handleRecordWebM = useCallback(async () => {
    setExportMenuOpen(false);
    const canvas = canvasRef.current?.getCanvas();
    if (!canvas || !dataset) {
      toast.push({ tone: 'warning', title: '画布尚未就绪，稍后再试' });
      return;
    }
    if (!webmSupported) {
      toast.push({
        tone: 'warning',
        title: '当前环境不支持 WebM 录制',
        detail: '可改用 PNG 快照或离线 HTML 导出。',
      });
      return;
    }
    const startIdx = Math.min(recordRangeStart, recordRangeEnd);
    const endIdx = Math.max(recordRangeStart, recordRangeEnd);
    const controller = new AbortController();
    recordAbortRef.current = controller;
    setPlaying(false);
    setSelectedNodeId(null);
    canvasRef.current?.resetCamera();
    setRecording({ active: true, progress: 0 });

    const title = `${dataset.self.name || '我'} 的社交星轨`;
    try {
      const blob = await recordStarOrbitWebM({
        canvas,
        startIndex: startIdx,
        endIndex: endIdx,
        signal: controller.signal,
        onPlayheadUpdate: (nextHead, progress) => {
          playheadRef.current = nextHead;
          setPlayheadUi(nextHead);
          setRecording({ active: true, progress });
          const idx = Math.min(maxMonthIndex, Math.max(0, Math.round(nextHead)));
          const sum = dataset.monthSummaries[idx];
          canvasRef.current?.setRecordingOverlay({
            active: true,
            title,
            monthLabel: formatMonthZh(dataset.months[idx] ?? ''),
            statsLine: sum
              ? `当月 ${formatCompactCount(sum.totalMessages)} 条消息，${sum.activeNodes} 颗活跃星体（WeQ）`
              : 'WeQ 社交星轨延时回放',
            progress,
          });
        },
      });
      canvasRef.current?.setRecordingOverlay(null);
      setRecording(null);
      setExportBusy(true);
      const fileName = `weq-star-orbit-${months[startIdx] ?? 'start'}-to-${months[endIdx] ?? 'end'}.webm`;
      const res = await saveOrbitArtifact({ kind: 'webm', fileName, blob });
      if (res.cancelled) return;
      toast.push({
        tone: 'success',
        title: res.viaBrowser ? '已下载 WebM 延时回放' : 'WebM 延时回放已保存',
        detail: res.path || fileName,
        ...(res.path ? { source: savedFileNotificationSource(res.path) } : {}),
      });
    } catch (error) {
      canvasRef.current?.setRecordingOverlay(null);
      setRecording(null);
      if (error instanceof DOMException && error.name === 'AbortError') {
        toast.push({ tone: 'info', title: '已取消录制' });
      } else {
        toast.push({
          tone: 'error',
          title: '录制失败',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      recordAbortRef.current = null;
      setExportBusy(false);
    }
  }, [dataset, webmSupported, recordRangeStart, recordRangeEnd, maxMonthIndex, months, toast]);

  const handleOpenPreview = useCallback(
    (node: StarOrbitNode, month: string, sample?: { msgId?: string; msgSeq?: string }) => {
      if (sample?.msgSeq && onOpenGapPreview) {
        onOpenGapPreview({
          kind: node.kind,
          conv: node.targetId,
          title: `${node.name}（${formatMonthZh(month)}）`,
          msgId: sample.msgId,
          msgSeq: sample.msgSeq,
        });
        return;
      }
      setPreviewState({ node, month, focusMsgId: sample?.msgId });
    },
    [onOpenGapPreview],
  );

  // 加载态
  if (overviewQuery.isLoading && !dataset) {
    return (
      <section className="weq-orbit-view">
        <div className="weq-orbit-state-box" role="status">
          <LoadingIndicator>正在生成社交星轨…</LoadingIndicator>
          <p>按自然月聚合好友与群聊互动轨迹，首次计算完成后将自动写入本地缓存。</p>
        </div>
      </section>
    );
  }

  // 错误态
  if (overviewQuery.error && !dataset) {
    return (
      <section className="weq-orbit-view">
        <div className="weq-orbit-state-box" role="alert">
          <EmptyState
            icon={<FEATURE_ICONS.starOrbit />}
            title="暂时没能读取星轨数据"
            body={overviewQuery.error.message}
            action={
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                onClick={() => void overviewQuery.refetch()}
              >
                <RefreshCw size={14} />
                重新加载
              </button>
            }
          />
        </div>
      </section>
    );
  }

  // 空数据态
  if (!dataset || dataset.months.length === 0 || dataset.nodes.length === 0) {
    return (
      <section className="weq-orbit-view">
        <div className="weq-orbit-state-box">
          <EmptyState
            icon={<FEATURE_ICONS.starOrbit />}
            title="暂无可显示的月度记录"
            body="当前账号还没有按月统计的好友或群聊消息。"
            action={
              <button type="button" className="weq-set-btn" onClick={handleRefresh}>
                <RefreshCw size={14} />
                重新扫描
              </button>
            }
          />
        </div>
      </section>
    );
  }

  const visibleCount =
    filter === 'all' ? dataset.nodes.length : dataset.nodes.filter((n) => n.kind === filter).length;

  return (
    <section
      className="weq-orbit-view"
      aria-label="社交星轨"
      style={{ '--orbit-topbar-bottom': `${topbarBottom}px` } as CSSProperties}
    >
      {/* 全屏高 DPI 星轨画布 */}
      <StarOrbitCanvas
        ref={canvasRef}
        dataset={dataset}
        playheadRef={playheadRef}
        filter={filter}
        selectedNodeId={selectedNodeId}
        highlightedNodeId={highlightedNodeId}
        playing={playing}
        onSelectNode={setSelectedNodeId}
      />

      {/* 顶部悬浮控制栏 */}
      <header ref={topbarRef} className="weq-orbit-topbar">
        <div className="weq-orbit-top-left">
          <div className="weq-orbit-brand">
            <span className="weq-orbit-brand-icon" aria-hidden>
              <FEATURE_ICONS.starOrbit size={16} />
            </span>
            <div>
              <h1>社交星轨</h1>
              <span className="weq-orbit-brand-sub">
                {dataset.months.length} 个月 / {visibleCount} 颗星体
              </span>
            </div>
          </div>

          <div className="weq-orbit-segmented" role="tablist" aria-label="星体筛选">
            {(
              [
                { id: 'all', label: '全部', icon: null },
                { id: 'c2c', label: '好友', icon: UserRound },
                { id: 'group', label: '群聊', icon: UsersRound },
              ] as const
            ).map((opt) => {
              const Icon = opt.icon;
              const active = filter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={active ? 'is-active' : ''}
                  onClick={() => setFilter(opt.id)}
                >
                  {Icon ? <Icon size={13} /> : null}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="weq-orbit-top-right">
          {/* 搜索定位星体 */}
          <div ref={searchWrapRef} className="weq-orbit-search-wrap">
            <div className="weq-orbit-search-box">
              <Search size={13} className="weq-orbit-search-icon" />
              <input
                type="search"
                value={searchQuery}
                placeholder="定位好友或群聊…"
                aria-label="搜索定位星体"
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setSearchOpen(true);
                }}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="weq-orbit-clear-btn"
                  onClick={() => setSearchQuery('')}
                  aria-label="清空搜索"
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
            {searchOpen ? (
              <div className="weq-orbit-search-popover" role="listbox" aria-label="星体搜索结果">
                {searchResults.length > 0 ? (
                  searchResults.map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      role="option"
                      className="weq-orbit-search-item"
                      onClick={() => handleLocateStar(node)}
                    >
                      <span className={`weq-orbit-dot is-${node.kind}`} />
                      <span className="weq-orbit-search-name">{node.name}</span>
                      <span className="weq-orbit-search-stat">
                        {formatCompactCount(node.lifetimeTotal)} 条（峰值{' '}
                        {formatMonthShort(node.peakMonth)}）
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="weq-orbit-search-empty">未找到匹配的星体</div>
                )}
              </div>
            ) : null}
          </div>

          <button
            type="button"
            className="weq-orbit-icon-btn"
            onClick={() => canvasRef.current?.resetCamera()}
            title="重置星盘视角"
            aria-label="重置星盘视角"
          >
            <Crosshair size={15} />
          </button>

          <button
            type="button"
            className="weq-orbit-icon-btn"
            onClick={handleRefresh}
            disabled={overviewQuery.isFetching || Boolean(recording?.active)}
            title={
              dataset.cacheStatus === 'hit'
                ? '当前命中本地缓存，点击强制全量重算'
                : '重新扫描并刷新星轨缓存'
            }
            aria-label="刷新星轨数据"
          >
            <RefreshCw size={15} className={overviewQuery.isFetching ? 'weq-spin' : ''} />
          </button>

          {/* 导出菜单：WebM 延时回放 / 高清 PNG / 自包含离线 HTML */}
          <div ref={exportMenuRef} className="weq-orbit-export-wrap">
            <button
              type="button"
              className="weq-set-btn weq-orbit-pill-btn"
              onClick={() => setExportMenuOpen((v) => !v)}
              disabled={exportBusy || Boolean(recording?.active)}
              aria-expanded={exportMenuOpen}
            >
              <FEATURE_ICONS.export size={14} />
              <span>导出</span>
            </button>
            {exportMenuOpen ? (
              <div className="weq-orbit-export-popover" role="menu">
                <div className="weq-orbit-export-head">
                  <strong>导出星轨</strong>
                  <span>
                    {webmSupported && IS_ELECTRON
                      ? '支持 WebM 延时回放、PNG 快照与离线 HTML'
                      : '支持高清 PNG 快照与离线交互 HTML'}
                  </span>
                </div>

                {webmSupported ? (
                  <div className="weq-orbit-export-range">
                    <label>
                      <span>起始月</span>
                      <select
                        value={recordRangeStart}
                        onChange={(e) => setRecordRangeStart(Number(e.target.value))}
                      >
                        {months.map((m, i) => (
                          <option key={m} value={i}>
                            {formatMonthShort(m)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>结束月</span>
                      <select
                        value={recordRangeEnd}
                        onChange={(e) => setRecordRangeEnd(Number(e.target.value))}
                      >
                        {months.map((m, i) => (
                          <option key={m} value={i}>
                            {formatMonthShort(m)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      role="menuitem"
                      className="weq-orbit-export-item is-featured"
                      onClick={() => void handleRecordWebM()}
                    >
                      <Film size={15} />
                      <div>
                        <strong>录制 WebM 延时回放</strong>
                        <small>自动走完所选时间轴并保存</small>
                      </div>
                    </button>
                  </div>
                ) : (
                  <div className="weq-orbit-export-fallback-note">
                    当前浏览器环境不支持 WebM 画布录制，可使用下方高清快照或离线交互网页。
                  </div>
                )}

                <button
                  type="button"
                  role="menuitem"
                  className="weq-orbit-export-item"
                  onClick={() => void handleExportPng()}
                >
                  <Camera size={15} />
                  <div>
                    <strong>保存高清 PNG 快照</strong>
                    <small>截取当前月份（{formatMonthShort(currentMonth)}）星盘</small>
                  </div>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  className="weq-orbit-export-item"
                  onClick={() => void handleExportHtml()}
                >
                  <FileCode2 size={15} />
                  <div>
                    <strong>导出自包含离线 HTML 动画</strong>
                    <small>单文件离线网页，浏览器打开即可回放</small>
                  </div>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      {/* 月度快照悬浮卡 */}
      {currentSummary ? (
        <div className="weq-orbit-snapshot" aria-live="polite">
          <div className="weq-orbit-snapshot-month">
            <strong>{formatMonthZh(currentSummary.month)}</strong>
            {currentSummary.newcomers > 0 ? (
              <span className="weq-orbit-newcomer-pill">+{currentSummary.newcomers} 新星入轨</span>
            ) : null}
          </div>
          <div className="weq-orbit-snapshot-stats">
            <span>
              <strong>{formatCompactCount(currentSummary.totalMessages)}</strong> 条消息
            </span>
            <span>
              <strong>{currentSummary.activeNodes}</strong> 颗星体
            </span>
          </div>
          {currentSummary.topNodeId && currentSummary.topNodeName ? (
            <button
              type="button"
              className="weq-orbit-snapshot-top"
              onClick={() => {
                const topNode = dataset.nodes.find((n) => n.id === currentSummary.topNodeId);
                if (topNode) handleLocateStar(topNode);
              }}
            >
              <span>本月最亮：{currentSummary.topNodeName}</span>
              <em>{formatCompactCount(currentSummary.topNodeTotal)} 条</em>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 录制进行中悬浮进度条 */}
      {recording?.active ? (
        <div className="weq-orbit-recording-banner" role="status">
          <span className="weq-orbit-rec-dot" />
          <span>
            正在录制 WebM 延时回放：{formatMonthZh(currentMonth)}（
            {Math.round(recording.progress * 100)}%）
          </span>
          <button
            type="button"
            className="weq-orbit-rec-stop"
            onClick={() => recordAbortRef.current?.abort()}
          >
            <Square size={11} />
            取消
          </button>
        </div>
      ) : null}

      {/* 选中星体侧边 / 底部详情抽屉 */}
      {selectedNode ? (
        <StarOrbitDetailCard
          node={selectedNode}
          month={currentMonth}
          allMonths={months}
          onClose={() => setSelectedNodeId(null)}
          onJumpMonth={(idx) => {
            setPlaying(false);
            jumpToMonth(idx);
          }}
          onLocateMessage={onLocateMessage}
          onOpenConversation={onOpenConversation}
          onOpenPreview={(sample) => handleOpenPreview(selectedNode, currentMonth, sample)}
        />
      ) : null}

      {/* 底部悬浮电影时间轴 */}
      <footer className="weq-orbit-timeline-dock">
        <div className="weq-orbit-timeline-panel">
          <div className="weq-orbit-tl-controls">
            <button
              type="button"
              className="weq-orbit-play-btn"
              onClick={handleTogglePlay}
              disabled={months.length <= 1 || Boolean(recording?.active)}
              title={playing ? '暂停（空格）' : '播放延时回放（空格）'}
              aria-label={playing ? '暂停' : '播放'}
            >
              {playing ? <Pause size={15} /> : <Play size={15} />}
            </button>

            <button
              type="button"
              className="weq-orbit-step-btn"
              onClick={() => {
                setPlaying(false);
                jumpToMonth(currentMonthIdx - 1);
              }}
              disabled={currentMonthIdx <= 0 || Boolean(recording?.active)}
              title="上一个月（←）"
              aria-label="上一个月"
            >
              <ChevronLeft size={15} />
            </button>

            <span className="weq-orbit-tl-month">{formatMonthZh(currentMonth)}</span>

            <button
              type="button"
              className="weq-orbit-step-btn"
              onClick={() => {
                setPlaying(false);
                jumpToMonth(currentMonthIdx + 1);
              }}
              disabled={currentMonthIdx >= maxMonthIndex || Boolean(recording?.active)}
              title="下一个月（→）"
              aria-label="下一个月"
            >
              <ChevronRight size={15} />
            </button>

            <div className="weq-orbit-speed-group" role="group" aria-label="播放倍速">
              {PLAYBACK_SPEEDS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={speed === s ? 'is-active' : ''}
                  onClick={() => setSpeed(s)}
                >
                  {s}x
                </button>
              ))}
            </div>
          </div>

          <div className="weq-orbit-scrubber-wrap">
            {/* 背景全历史月度活跃迷你柱状图 */}
            <div className="weq-orbit-scrubber-bars" aria-hidden>
              {dataset.monthSummaries.map((sum, idx) => {
                const pct = Math.max(
                  10,
                  Math.round((sum.totalMessages / maxSummaryMessages) * 100),
                );
                const passed = idx <= currentMonthIdx;
                return (
                  <span
                    key={sum.month}
                    className={passed ? 'is-passed' : ''}
                    style={{ height: `${pct}%` }}
                  />
                );
              })}
            </div>
            <input
              type="range"
              className="weq-orbit-scrubber"
              min={0}
              max={maxMonthIndex}
              step={0.01}
              value={Math.min(maxMonthIndex, playheadUi)}
              disabled={months.length <= 1 || Boolean(recording?.active)}
              aria-label="拖动切换星轨月份"
              onChange={(e) => {
                setPlaying(false);
                const val = Number(e.target.value);
                playheadRef.current = val;
                setPlayheadUi(val);
                canvasRef.current?.requestRender();
              }}
            />
          </div>

          <div className="weq-orbit-tl-bounds">
            <span>{formatMonthShort(months[0] ?? '')}</span>
            <span className="weq-orbit-legend">
              <i className="weq-orbit-dot is-c2c" /> 好友
              <i className="weq-orbit-dot is-group" /> 群聊（虚线双环）
            </span>
            <span>{formatMonthShort(months[maxMonthIndex] ?? '')}</span>
          </div>
        </div>
      </footer>

      {/* 复用 GapMessagesModal 的只读消息预览弹窗 */}
      {previewState ? (
        <StarOrbitPreviewModal
          self={dataset.self}
          node={previewState.node}
          month={previewState.month}
          focusMessageId={previewState.focusMsgId}
          onClose={() => setPreviewState(null)}
          onLocateMessage={onLocateMessage}
        />
      ) : null}
    </section>
  );
}

export default StarOrbitView;
