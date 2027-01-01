import type { ReactNode } from 'react';
import type { RoamingTarget } from '@weq/service';
import { createToolDraft, type ContentSelection } from '../../../../shared/content_selection';
import type { DatabaseExportTarget } from '../../../../shared/database_export_target';
import type { ExportMode } from './types';

export type ArchiveExportTab = 'export' | 'viewer' | 'backfill';

export const ARCHIVE_EXPORT_TABS: ReadonlyArray<{
  value: ArchiveExportTab;
  label: string;
}> = [
  { value: 'export', label: '新建导出' },
  { value: 'viewer', label: '导出查看器' },
  { value: 'backfill', label: '漫游补录' },
];

export function isArchiveExportTab(value: unknown): value is ArchiveExportTab {
  return value === 'export' || value === 'viewer' || value === 'backfill';
}

export interface RoamingBackfillDraftRange {
  /** 北京时间起始日期（YYYY-MM-DD）；空串或省略表示不限。 */
  start?: string;
  /** 北京时间结束日期（YYYY-MM-DD）；空串或省略表示不限。 */
  end?: string;
}

export interface RoamingBackfillHandoffDraft {
  targets: RoamingTarget[];
  targetMode?: 'select' | 'fixed';
  range?: RoamingBackfillDraftRange;
  beforeOldest?: boolean;
  intervalMs?: number;
}

export interface ExportHandoffDraft {
  mode?: ExportMode;
  selection?: ContentSelection;
  fixedScope?: boolean;
  baselineDirectory?: string;
  databaseTarget?: DatabaseExportTarget;
}

export type ArchiveExportHandoff =
  | ({ tab: 'export' } & ExportHandoffDraft)
  | { tab: 'viewer' }
  | ({ tab: 'backfill' } & RoamingBackfillHandoffDraft);

export interface ArchiveExportPageRequest {
  /** 外部导航或草稿移交请求版本号；递增即可强制重新应用同页签或新草稿。 */
  revision: number;
  tab?: ArchiveExportTab;
  exportDraft?: ExportHandoffDraft | null;
  roamingDraft?: RoamingBackfillHandoffDraft | null;
}

export interface ArchiveExportViewerIncrementSource {
  conversation: { kind: 'c2c' | 'group'; conv: string };
  baselineDirectory: string;
}

export interface ArchiveExportPageProps {
  /** 账号作用域标识；切换账号时自动清理页内瞬态草稿与授权提示。 */
  accountScope?: string;
  /** 非受控模式的初始页签，默认为 `'export'`。 */
  initialTab?: ArchiveExportTab;
  /** 受控页签；传入时以该值为准，切换操作通过 `onTabChange` 交由外层更新。 */
  activeTab?: ArchiveExportTab;
  /** 页签切换回调（受控与非受控模式都会触发）。 */
  onTabChange?: (tab: ArchiveExportTab) => void;
  /** 外部导航 / 草稿移交请求（含版本号，支持精确切换页签与带入草稿）。 */
  request?: ArchiveExportPageRequest | null;
  /** 平铺形式的请求版本号，配合 `initialTab` / `initialExportDraft` / `initialRoamingDraft` 使用。 */
  requestRevision?: number;
  initialExportDraft?: ExportHandoffDraft | null;
  initialRoamingDraft?: RoamingBackfillHandoffDraft | null;
  /** 提交导出或漫游任务后，通知外层聚焦全站任务中心对应任务（`export:<id>` / `roaming:<id>`）。 */
  onOpenTaskFocus?: (taskId: string) => void;
  /** 导出查看器点击「打开会话」或定位本机消息后回调。 */
  onNavigateFromViewer?: () => void;
  /** 导出查看器触发「增量导出」时的观察回调（页内会自动切回新建导出并带入会话与基线）。 */
  onIncrementFromViewer?: (source: ArchiveExportViewerIncrementSource) => void;
  /** 页面头部左侧附加槽位（如窄屏返回按钮）。 */
  headerLeading?: ReactNode;
  /** 页面头部右侧附加操作槽位。 */
  headerActions?: ReactNode;
  /** 可选关闭按钮回调；独立主页面默认不展示关闭按钮。 */
  onClose?: () => void;
}

export function exportTaskFocusId(taskId: string): string {
  return taskId.startsWith('export:') ? taskId : `export:${taskId}`;
}

export function roamingTaskFocusId(taskId: string): string {
  return taskId.startsWith('roaming:') ? taskId : `roaming:${taskId}`;
}

export function cloneExportHandoffDraft(
  draft?: ExportHandoffDraft | null,
): ExportHandoffDraft | null {
  if (!draft) return null;
  return {
    ...(draft.mode !== undefined ? { mode: draft.mode } : {}),
    ...(draft.selection ? { selection: createToolDraft('', draft.selection).selection } : {}),
    ...(draft.fixedScope !== undefined ? { fixedScope: draft.fixedScope } : {}),
    ...(draft.baselineDirectory !== undefined
      ? { baselineDirectory: draft.baselineDirectory }
      : {}),
    ...(draft.databaseTarget ? { databaseTarget: { ...draft.databaseTarget } } : {}),
  };
}

export function cloneRoamingBackfillHandoffDraft(
  draft?: RoamingBackfillHandoffDraft | null,
): RoamingBackfillHandoffDraft | null {
  if (!draft) return null;
  const targets = [
    ...new Map(
      draft.targets.map((target) => [`${target.kind}:${target.conv}`, { ...target }]),
    ).values(),
  ];
  const start = draft.range?.start?.trim() || undefined;
  const end = draft.range?.end?.trim() || undefined;
  return {
    targets,
    ...(draft.targetMode !== undefined ? { targetMode: draft.targetMode } : {}),
    ...(start || end ? { range: { ...(start ? { start } : {}), ...(end ? { end } : {}) } } : {}),
    ...(draft.beforeOldest !== undefined ? { beforeOldest: draft.beforeOldest } : {}),
    ...(draft.intervalMs !== undefined ? { intervalMs: draft.intervalMs } : {}),
  };
}

export function createViewerIncrementDraft(
  source: ArchiveExportViewerIncrementSource,
): ExportHandoffDraft {
  return {
    mode: 'full',
    selection: {
      owner: {
        kind: 'messages',
        container: `${source.conversation.kind}:${source.conversation.conv}`,
      },
      scope: { type: 'all' },
    },
    fixedScope: true,
    baselineDirectory: source.baselineDirectory,
  };
}

export function resolveArchiveExportTab(
  request?: ArchiveExportPageRequest | null,
  fallback: ArchiveExportTab = 'export',
): ArchiveExportTab {
  if (request?.tab && isArchiveExportTab(request.tab)) return request.tab;
  if (request?.roamingDraft && !request.exportDraft) return 'backfill';
  if (request?.exportDraft && !request.roamingDraft) return 'export';
  return isArchiveExportTab(fallback) ? fallback : 'export';
}
