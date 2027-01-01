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
  { value: 'all', label: '全部表情' },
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
  if (!status) return '尚未扫描';
  if (status.phase === 'scanning_group') return '正在扫描群聊消息…';
  if (status.phase === 'scanning_c2c') return '正在扫描私聊消息…';
  if (status.phase === 'paused') return '已暂停，可随时继续';
  if (status.phase === 'completed') return '扫描完成';
  if (status.phase === 'error') return status.error || '扫描遇到异常，可重试或续扫';
  return '尚未扫描';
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
          <h1 className="mm-brand-title">表情包博物馆</h1>
        </div>

        <nav className="mm-mode-tabs" aria-label="展馆分区">
          <button
            type="button"
            className={`mm-mode-tab${activeTab === 'gallery' ? ' is-active' : ''}`}
            onClick={() => onTabChange('gallery')}
          >
            <LayoutGrid size={15} />
            <span>表情展厅</span>
          </button>
          <button
            type="button"
            className={`mm-mode-tab${activeTab === 'leaderboards' ? ' is-active' : ''}`}
            onClick={() => onTabChange('leaderboards')}
          >
            <Trophy size={15} />
            <span>首发与二传榜</span>
          </button>
        </nav>
      </div>

      {/* 展馆统计与实时扫描控制台 */}
      <div className="mm-console">
        <div className="mm-stats-strip">
          <div className="mm-stat-chip">
            <span className="mm-stat-label">收录表情</span>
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
            <span className="mm-stat-label">高频复用图</span>
            <strong className="mm-stat-value weq-number">
              {(stats?.reusedMemeCount ?? 0).toLocaleString()}
            </strong>
          </div>
          <div className="mm-stat-chip is-muted">
            <span className="mm-stat-label">已过滤普通图</span>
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
              <span>{(status?.scannedMessages ?? 0).toLocaleString()} 条消息</span>
              <span>命中 {(status?.matchedEvents ?? 0).toLocaleString()} 次表情</span>
              {status?.lastSendTime ? (
                <span>覆盖至 {formatBeijingDateShort(status.lastSendTime)}</span>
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
              <button type="button" className="weq-set-btn mm-btn" onClick={onPauseScan}>
                <Pause size={14} />
                <span>暂停扫描</span>
              </button>
            ) : paused ? (
              <>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary mm-btn"
                  onClick={() => onStartScan('resume')}
                >
                  <Play size={14} />
                  <span>继续扫描</span>
                </button>
                <button
                  type="button"
                  className="weq-set-btn mm-btn is-ghost"
                  onClick={() => onStartScan('rebuild')}
                >
                  <RotateCcw size={14} />
                  <span>重建</span>
                </button>
              </>
            ) : complete ? (
              <>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary mm-btn"
                  onClick={() => onStartScan('incremental')}
                >
                  <RefreshCw size={14} />
                  <span>增量更新</span>
                </button>
                <button
                  type="button"
                  className="weq-set-btn mm-btn is-ghost"
                  onClick={() => onStartScan('rebuild')}
                >
                  <RotateCcw size={14} />
                  <span>重建索引</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary mm-btn"
                onClick={() => onStartScan('resume')}
              >
                <Play size={14} />
                <span>{hasData ? '继续扫描' : '开始扫描'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 展厅筛选、排序、搜索与批量打包条 */}
      {activeTab === 'gallery' && (
        <div className="mm-toolbar">
          <div className="mm-filter-group" role="tablist" aria-label="表情分类筛选">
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
                placeholder="搜索昵称、群名、表情名或 MD5"
                aria-label="搜索表情"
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
              className={`weq-set-btn mm-btn${selectionMode ? ' weq-set-btn-primary' : ''}`}
              onClick={onToggleSelectionMode}
              disabled={(stats?.qualifiedCount ?? 0) === 0}
            >
              <CheckSquare size={14} />
              <span>{selectionMode ? `已选 ${selectedCount}` : '多选打包'}</span>
            </button>

            {!selectionMode && (stats?.qualifiedCount ?? 0) > 0 && (
              <button
                type="button"
                className="weq-set-btn mm-btn"
                disabled={exportingPack}
                onClick={() => onExportPack('zip')}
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
            已选 <strong>{selectedCount}</strong> 张表情（点击卡片可勾选或取消）
          </span>
          <div className="mm-selection-actions">
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary mm-btn"
              disabled={selectedCount === 0 || exportingPack}
              onClick={() => onExportPack('zip')}
            >
              <Download size={14} />
              <span>{exportingPack ? '正在打包…' : '打包为 ZIP'}</span>
            </button>
            {!IS_WEB && (
              <button
                type="button"
                className="weq-set-btn mm-btn"
                disabled={selectedCount === 0 || exportingPack}
                onClick={() => onExportPack('directory')}
              >
                <FolderOutput size={14} />
                <span>导出到文件夹</span>
              </button>
            )}
            <button
              type="button"
              className="weq-set-btn mm-btn is-ghost"
              onClick={onClearSelection}
            >
              取消多选
            </button>
          </div>
        </div>
      )}
    </header>
  );
}
