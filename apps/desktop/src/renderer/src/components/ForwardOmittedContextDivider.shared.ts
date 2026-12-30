import type {
  OmittedContextCursor,
  OmittedContextGap,
  OmittedContextMessageItem,
  OmittedContextPageResult,
} from '@weq/service';

export interface OmittedGapUiState {
  expanded: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  items: OmittedContextMessageItem[];
  hasMore: boolean;
  nextCursor?: OmittedContextCursor;
}

export const INITIAL_OMITTED_GAP_STATE: OmittedGapUiState = {
  expanded: false,
  loading: false,
  loadingMore: false,
  error: null,
  items: [],
  hasMore: false,
};

export function omittedGapCollapsedLabel(gap: OmittedContextGap): string {
  if (gap.position === 'before-head') {
    return `此前还有 ${gap.displayCount} 条本地消息`;
  }
  if (gap.position === 'after-tail') {
    return `此后还有 ${gap.displayCount} 条本地消息`;
  }
  return `本地省略了 ${gap.displayCount} 条消息`;
}

/** 合并分页拉取的省略上下文消息并按 msgId 去重，严格保留 `isOmittedContext: true`。 */
export function mergeOmittedContextPage(
  previous: OmittedGapUiState | undefined,
  page: OmittedContextPageResult,
  append: boolean,
): OmittedGapUiState {
  const base = append ? (previous?.items ?? []) : [];
  const seen = new Set(base.map((item) => item.msgId));
  const merged = [...base];
  for (const item of page.items) {
    if (seen.has(item.msgId)) continue;
    seen.add(item.msgId);
    merged.push(item);
  }
  return {
    expanded: true,
    loading: false,
    loadingMore: false,
    error: null,
    items: merged,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}
