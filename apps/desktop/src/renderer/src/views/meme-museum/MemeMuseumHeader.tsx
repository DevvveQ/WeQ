/**
 * 表情包博物馆顶部展馆控制台：
 * - 实时扫描进度条（如实展示批次/消息数/命中数，无可靠总量不硬算假百分比）
 * - 开始 / 暂停 / 继续 / 增量更新 / 重建索引按钮
 * - 展厅 / 排行榜视图切换
 * - 筛选（全部 / 显式表情 / 复用梗图 / 商城表情）、排序（最热门 / 最早起源 / 扩散最广）、搜索与批量打包条
 */

import type { ReactElement } from 'react';
import {
  CheckSquare,
  Download,
  FolderOutput,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trophy,
  X,
  LayoutGrid,
} from 'lucide-react';
import type { MemeFilterCategory, MemeScanMode, MemeScanProgress, MemeSortBy } from '@weq/service';
import { IS_WEB } from '../../lib/target.shared';
import { formatBeijingDateShort } from './types';

export type MemeMuseumTab = 'gallery' | 'leaderboards';

export interface MemeMuseumHeaderProps {
  status: MemeScanProgress | null;
  activeTab: MemeMuseumTab;
  onTabChange: (tab: MemeMuseumTab) => void;
  filter: MemeFilterCategory;
  onFilterChange: (filter: MemeFilterCategory) => void;
  sort: MemeSortBy;
  onSortChange: (sort: MemeSortBy) => void;
  search: string;
  onSearchChange: (search: string) => void;
  onStartScan: (mode: MemeScanMode) => void;
  onPauseScan: () => void;
  selectionMode: boolean;
  selectedCount: number;
  exportingPack: boolean;
  onToggleSelectionMode: () => void;
  onClearSelection: () => void;
  onExportPack: (format: 'zip' | 'directory') => void;
}

const FILTERS: ReadonlyArray<{ value: MemeFilterCategory; label: string }> = [
  { value: 'all', label: '全部藏品' },
  { value: 'explicit', label: '显式表情' },
  { value: 'reused', label: '复用梗图' },
  { value: 'market', label: '商城表情' },
];

const SORTS: ReadonlyArray<{ value: MemeSortBy; label: string }> = [
  { value: 'hot', label: '最热门' },
  { value: 'earliest', label: '最早起源' },
  { value: 'spread', label: '扩散最广' },
];

function phaseLabel(status: MemeScanProgress | null): string {
  if (!status) return '准备就绪';
  if (status.phase === 'scanning_group') return '后台流式扫描群聊消息…';
  if (status.phase === 'scanning_c2c') return '后台流式扫描私聊消息…';
  if (status.phase === 'paused') return '已暂停（游标断点已持久化，可随时续扫）';
  if (status.phase === 'completed') return '全历史索引已完成';
  if (status.phase === 'error') return status.error || '扫描遇到异常，可重试或续扫';
  return '尚未开始扫描（按需启动，不占用日常内存）';
}

export function MemeMuseumHeader({
  status,
  activeTab,
  onTabChange,
  filter,
  onFilterChange,
  sort,
  onSortChange,
  search,
  onSearchChange,
  onStartScan,
  onPauseScan,
  selectionMode,
  selectedCount,
  exportingPack,
  onToggleSelectionMode,
  onClearSelection,
  onExportPack,
}: MemeMuseumHeaderProps): ReactElement {
  const stats = status?.stats;
  const running = Boolean(status?.running);
  const paused = Boolean(status?.paused);
  const complete = Boolean(status?.complete);
  const hasData = Boolean(status?.hasData);

  return (
    <header className="mm-header">
      <div className="mm-masthead">
        <div className="mm-brand">
          <div className="mm-brand-emblem" aria-hidden="true">
            <Sparkles size={18} />
          </div>
          <div className="mm-brand-copy">
            <div className="mm-brand-eyebrow">MEME ARCHAEOLOGY · CURATED GALLERY</div>
            <h1 className="mm-brand-title">表情包博物馆</h1>
          </div>
        </div>

        <nav className="mm-mode-tabs" aria-label="展馆分区">
          <button
            type="button"
            className={`mm-mode-tab${activeTab === 'gallery' ? ' is-active' : ''}`}
            onClick={() => onTabChange('gallery')}
          >
            <LayoutGrid size={15} />
            <span>镇店之宝展厅</span>
          </button>
          <button
            type="button"
            className={`mm-mode-tab${activeTab === 'leaderboards' ? ' is-active' : ''}`}
            onClick={() => onTabChange('leaderboards')}
          >
            <Trophy size={15} />
            <span>供货商 & 偷图榜</span>
          </button>
        </nav>
      </div>

      {/* 展馆统计 & 实时扫描控制台 */}
      <div className="mm-console">
        <div className="mm-stats-strip">
          <div className="mm-stat-chip">
            <span className="mm-stat-label">馆藏件数</span>
            <strong className="mm-stat-value weq-number">
              {(stats?.qualifiedCount ?? 0).toLocaleString()}
            </strong>
          </div>
          <div className="mm-stat-chip">
            <span className="mm-stat-label">跨群热梗</span>
            <strong className="mm-stat-value weq-number">
              {(stats?.crossGroupMemeCount ?? 0).toLocaleString()}
            </strong>
          </div>
          <div className="mm-stat-chip">
            <span className="mm-stat-label">复用晋升梗图</span>
            <strong className="mm-stat-value weq-number">
              {(stats?.reusedMemeCount ?? 0).toLocaleString()}
            </strong>
          </div>
          <div className="mm-stat-chip is-muted" title="自动过滤仅出现 1 次的普通生活照与截图">
            <span className="mm-stat-label">已滤除单次普通图</span>
            <strong className="mm-stat-value weq-number">
              {(stats?.filteredSinglePhotoCount ?? 0).toLocaleString()}
            </strong>
          </div>
        </div>

        <div className="mm-scan-panel">
          <div className="mm-scan-info">
            <div className="mm-scan-status-line">
              <span
                className={`mm-scan-dot${running ? ' is-running' : complete ? ' is-complete' : paused ? ' is-paused' : ''}`}
                aria-hidden="true"
              />
              <span className="mm-scan-phase">{phaseLabel(status)}</span>
            </div>
            <div className="mm-scan-metrics weq-number">
              <span>已扫 {status?.scannedBatches ?? 0} 批</span>
              <span>·</span>
              <span>{(status?.scannedMessages ?? 0).toLocaleString()} 条消息</span>
              <span>·</span>
              <span>捕获 {(status?.matchedEvents ?? 0).toLocaleString()} 次表情事件</span>
              {status?.lastSendTime ? (
                <>
                  <span>·</span>
                  <span>覆盖至 {formatBeijingDateShort(status.lastSendTime)}</span>
                </>
              ) : null}
            </div>
            <div
              className={`mm-progress-track${running ? ' is-indeterminate' : complete ? ' is-done' : paused ? ' is-paused' : ''}`}
              role="progressbar"
              aria-label="表情包历史扫描进度"
            >
              <div className="mm-progress-fill" />
            </div>
          </div>

          <div className="mm-scan-actions">
            {running ? (
              <button type="button" className="mm-btn" onClick={onPauseScan}>
                <Pause size={14} />
                <span>暂停扫描</span>
              </button>
            ) : paused ? (
              <>
                <button
                  type="button"
                  className="mm-btn is-primary"
                  onClick={() => onStartScan('resume')}
                >
                  <Play size={14} />
                  <span>继续扫描</span>
                </button>
                <button
                  type="button"
                  className="mm-btn is-ghost"
                  onClick={() => onStartScan('rebuild')}
                  title="清空缓存并重新全量扫描"
                >
                  <RotateCcw size={14} />
                  <span>重建</span>
                </button>
              </>
            ) : complete ? (
              <>
                <button
                  type="button"
                  className="mm-btn is-primary"
                  onClick={() => onStartScan('incremental')}
                >
                  <RefreshCw size={14} />
                  <span>增量更新</span>
                </button>
                <button
                  type="button"
                  className="mm-btn is-ghost"
                  onClick={() => onStartScan('rebuild')}
                  title="清空缓存并重新全量扫描"
                >
                  <RotateCcw size={14} />
                  <span>重建索引</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="mm-btn is-primary"
                onClick={() => onStartScan('resume')}
              >
                <Play size={14} />
                <span>{hasData ? '继续扫描' : '开始建馆扫描'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 展厅筛选、排序、搜索与批量打包条 */}
      {activeTab === 'gallery' && (
        <div className="mm-toolbar">
          <div className="mm-filter-group" role="tablist" aria-label="藏品分类筛选">
            {FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                role="tab"
                aria-selected={filter === f.value}
                className={`mm-chip${filter === f.value ? ' is-active' : ''}`}
                onClick={() => onFilterChange(f.value)}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="mm-toolbar-right">
            <div className="mm-sort-group" aria-label="排序方式">
              {SORTS.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  className={`mm-sort-btn${sort === s.value ? ' is-active' : ''}`}
                  onClick={() => onSortChange(s.value)}
                >
                  {s.label}
                </button>
              ))}
            </div>

            <label className="mm-search-box">
              <Search size={14} className="mm-search-icon" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="搜昵称 / 群名 / 表情名 / MD5"
                aria-label="搜索表情包藏品"
              />
              {search && (
                <button
                  type="button"
                  className="mm-search-clear"
                  onClick={() => onSearchChange('')}
                  aria-label="清除搜索"
                >
                  <X size={13} />
                </button>
              )}
            </label>

            <button
              type="button"
              className={`mm-btn${selectionMode ? ' is-primary' : ''}`}
              onClick={onToggleSelectionMode}
              disabled={(stats?.qualifiedCount ?? 0) === 0}
            >
              <CheckSquare size={14} />
              <span>{selectionMode ? `已选 ${selectedCount}` : '多选打包'}</span>
            </button>

            {!selectionMode && (stats?.qualifiedCount ?? 0) > 0 && (
              <button
                type="button"
                className="mm-btn"
                disabled={exportingPack}
                onClick={() => onExportPack('zip')}
                title="将当前筛选下前 50 张藏品打包为高清原图 ZIP"
              >
                <Download size={14} />
                <span>{exportingPack ? '打包中…' : '打包 Top 50'}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {activeTab === 'gallery' && selectionMode && (
        <div className="mm-selection-bar">
          <span className="mm-selection-summary weq-number">
            已选择 <strong>{selectedCount}</strong> 件馆藏原图（点选卡片即可勾选/取消）
          </span>
          <div className="mm-selection-actions">
            <button
              type="button"
              className="mm-btn is-primary"
              disabled={selectedCount === 0 || exportingPack}
              onClick={() => onExportPack('zip')}
            >
              <Download size={14} />
              <span>{exportingPack ? '正在打包…' : '打包为 ZIP'}</span>
            </button>
            {!IS_WEB && (
              <button
                type="button"
                className="mm-btn"
                disabled={selectedCount === 0 || exportingPack}
                onClick={() => onExportPack('directory')}
              >
                <FolderOutput size={14} />
                <span>导出到文件夹</span>
              </button>
            )}
            <button type="button" className="mm-btn is-ghost" onClick={onClearSelection}>
              取消多选
            </button>
          </div>
        </div>
      )}
    </header>
  );
}
