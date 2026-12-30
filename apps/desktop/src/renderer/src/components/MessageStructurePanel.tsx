import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  Braces,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Code2,
  Copy,
  Database,
  FileJson,
  ListTree,
  Pencil,
  Search,
  X,
} from 'lucide-react';
import type { Message } from '../im-template/template/types';
import { copyTextToClipboard } from '../im-template/template/clipboard';
import { useRenderDocument } from '../lib/renderDocument';
import { EmptyState } from './EmptyState';
import { MsgElementEditor } from './MsgElementEditor';
import { useToastApi } from './Toast.shared';
import {
  buildSearchMatchIndex,
  DEFAULT_EXPAND_DEPTH,
  encodeStructureJson,
  formatJsonPath,
  formatNodeCopyValue,
  MAX_INLINE_STRING_CHARS,
  MAX_RAW_EXPAND_CHARS,
  MAX_RAW_PREVIEW_CHARS,
  normalizeStructureValue,
  parseCardStructureData,
  splitHighlightSegments,
  TREE_CHILDREN_PAGE_SIZE,
  type MessageStructureSection,
  type SearchMatchIndex,
} from './MessageStructurePanel.shared';
import '../styles/message-structure.css';

export type { MessageStructureSection };

export interface MessageStructurePanelProps {
  /** Displayed elements (e.g. record?.elements ?? message.qqElements ?? []) */
  elements: readonly unknown[];
  /** Raw local DB elements passed to MsgElementEditor when editing (defaults to elements) */
  editableElements?: readonly unknown[];
  /** Card elements for the 'card' section (hidden when empty) */
  cards: NonNullable<Message['qqElements']>;
  /** Sub-messages / cache entries for the 'cache' section (hidden when empty) */
  cacheData?: readonly unknown[];
  /** Raw DB row object or forward/cache snapshot for the 'row' section */
  rowData?: unknown;
  /** Label for 'row' section: '原始记录' | '转发快照' | '缓存记录' (default '原始记录') */
  rowLabel?: string;
  /** Whether local raw editing is allowed */
  canEdit?: boolean;
  /** Message identifiers for MsgElementEditor */
  msgId?: string;
  msgSeq?: number;
  /** External saving flag (disables nav switching while saving) */
  saving?: boolean;
  /** Persist edited raw elements */
  onSave?: (elements: unknown[]) => Promise<void>;
  /** Fallback node when section data is loading / failed / missing */
  unavailable?: ReactNode;
  /** Optional controlled section (defaults to internal state starting at 'elements') */
  section?: MessageStructureSection;
  onSectionChange?: (section: MessageStructureSection) => void;
  /** Enter raw edit mode on mount or when toggled true (resets to 'elements' section) */
  initialEditMode?: boolean;
  onEditModeChange?: (editing: boolean) => void;
  /** Reports true when MsgElementEditor has unsaved changes */
  onDirtyChange?: (dirty: boolean) => void;
  /** Switch from raw field editor back to Body visual segment editor */
  onSwitchToVisualEdit?: () => void;
}

const SECTION_ITEMS = [
  ['elements', '消息元素', ListTree],
  ['card', '卡片载荷', Braces],
  ['cache', '引用与转发快照', FileJson],
  ['row', '原始记录', Database],
] as const;

type ExpandPolicy = { mode: 'default' | 'all' | 'collapsed'; version: number };

export function MessageStructurePanel({
  elements,
  editableElements,
  cards,
  cacheData,
  rowData,
  rowLabel = '原始记录',
  canEdit = false,
  msgId = '',
  msgSeq,
  saving = false,
  onSave,
  unavailable,
  section: controlledSection,
  onSectionChange,
  initialEditMode = false,
  onEditModeChange,
  onDirtyChange,
  onSwitchToVisualEdit,
}: MessageStructurePanelProps): ReactElement {
  const renderDocument = useRenderDocument();
  const toast = useToastApi();

  const [internalSection, setInternalSection] = useState<MessageStructureSection>('elements');
  const rawSection = controlledSection ?? internalSection;
  const activeSection: MessageStructureSection =
    rawSection === 'card' && cards.length === 0
      ? 'elements'
      : rawSection === 'cache' && !(cacheData && cacheData.length > 0)
        ? 'elements'
        : rawSection;

  const setSection = useCallback(
    (next: MessageStructureSection) => {
      if (controlledSection === undefined) setInternalSection(next);
      onSectionChange?.(next);
    },
    [controlledSection, onSectionChange],
  );

  const [editing, setEditingState] = useState<boolean>(Boolean(initialEditMode && canEdit));
  const [viewMode, setViewMode] = useState<'tree' | 'raw'>('tree');
  const [query, setQuery] = useState('');
  const [expandPolicy, setExpandPolicy] = useState<ExpandPolicy>({ mode: 'default', version: 0 });
  const [nodeOverrides, setNodeOverrides] = useState<Map<string, boolean>>(() => new Map());
  const [rawExpanded, setRawExpanded] = useState(false);

  const setEditing = useCallback(
    (next: boolean) => {
      setEditingState(next);
      onEditModeChange?.(next);
      if (!next) onDirtyChange?.(false);
    },
    [onEditModeChange, onDirtyChange],
  );

  useEffect(() => {
    if (initialEditMode && canEdit) {
      setSection('elements');
      setEditing(true);
    }
  }, [initialEditMode, canEdit, setSection, setEditing]);

  useEffect(() => {
    if (!canEdit && editing) {
      setEditing(false);
    }
  }, [canEdit, editing, setEditing]);

  // Reset per-section ephemeral UI state when switching sections
  const switchSection = (next: MessageStructureSection) => {
    if (editing) setEditing(false);
    setSection(next);
    setQuery('');
    setRawExpanded(false);
    setNodeOverrides(new Map());
    setExpandPolicy((prev) => ({ mode: 'default', version: prev.version + 1 }));
  };

  const sectionPayload = useMemo<{ rawText: string; treeValue: unknown; hasData: boolean }>(() => {
    switch (activeSection) {
      case 'elements': {
        const rawText = encodeStructureJson(elements);
        return {
          rawText,
          treeValue: normalizeStructureValue(elements),
          hasData: rawText.length > 0,
        };
      }
      case 'card': {
        const parsed = parseCardStructureData(cards);
        return {
          rawText: parsed.rawText,
          treeValue: parsed.treeValue,
          hasData: parsed.rawText.length > 0,
        };
      }
      case 'cache': {
        const items = cacheData ?? [];
        const rawText = encodeStructureJson(items);
        return {
          rawText,
          treeValue: normalizeStructureValue(items),
          hasData: items.length > 0,
        };
      }
      case 'row': {
        if (rowData === undefined || rowData === null) {
          return { rawText: '', treeValue: undefined, hasData: false };
        }
        const rawText = encodeStructureJson(rowData);
        return {
          rawText,
          treeValue: normalizeStructureValue(rowData),
          hasData: rawText.length > 0,
        };
      }
    }
  }, [activeSection, elements, cards, cacheData, rowData]);

  const searchIndex = useMemo<SearchMatchIndex | null>(() => {
    if (viewMode !== 'tree' || !sectionPayload.hasData) return null;
    return buildSearchMatchIndex(sectionPayload.treeValue, query);
  }, [viewMode, sectionPayload.hasData, sectionPayload.treeValue, query]);

  const copyText = useCallback(
    async (value: string, successTitle = '已复制') => {
      try {
        if (!(await copyTextToClipboard(value, renderDocument))) {
          throw new Error('剪贴板写入失败');
        }
        toast.push({ tone: 'success', title: successTitle });
      } catch {
        toast.push({ tone: 'error', title: '复制失败' });
      }
    },
    [renderDocument, toast],
  );

  const toggleNode = useCallback((path: string, nextOpen: boolean) => {
    setNodeOverrides((prev) => {
      const next = new Map(prev);
      next.set(path, nextOpen);
      return next;
    });
  }, []);

  const handleExpandAll = () => {
    setNodeOverrides(new Map());
    setExpandPolicy((prev) => ({ mode: 'all', version: prev.version + 1 }));
  };

  const handleCollapseAll = () => {
    setNodeOverrides(new Map());
    setExpandPolicy((prev) => ({ mode: 'collapsed', version: prev.version + 1 }));
  };

  const isEditingElements = Boolean(editing && activeSection === 'elements' && canEdit && onSave);
  const copyLabel = activeSection === 'card' ? '复制卡片 JSON' : '复制 JSON';
  const rawTruncated = !rawExpanded && sectionPayload.rawText.length > MAX_RAW_PREVIEW_CHARS;
  const displayedRaw = rawTruncated
    ? sectionPayload.rawText.slice(0, MAX_RAW_PREVIEW_CHARS)
    : sectionPayload.rawText;

  return (
    <div className="weq-structure-panel">
      <nav className="weq-structure-nav" aria-label="结构化数据">
        {SECTION_ITEMS.filter(([id]) => id !== 'card' || cards.length > 0)
          .filter(([id]) => id !== 'cache' || Boolean(cacheData && cacheData.length > 0))
          .map(([id, name, Icon]) => {
            const label = id === 'row' ? rowLabel : name;
            return (
              <button
                key={id}
                type="button"
                className={`weq-cvs-nav-item weq-structure-nav-item${activeSection === id ? ' is-on' : ''}`}
                aria-current={activeSection === id ? 'true' : undefined}
                disabled={saving}
                onClick={() => switchSection(id)}
              >
                <span className="weq-cvs-nav-icon" aria-hidden="true">
                  <Icon size={15} />
                </span>
                <span>{label}</span>
              </button>
            );
          })}
      </nav>

      <div className="weq-structure-main">
        {isEditingElements ? (
          <div className="weq-structure-toolbar weq-structure-toolbar-editing">
            {onSwitchToVisualEdit ? (
              <div className="weq-structure-edit-switch" role="group" aria-label="编辑模式">
                <button
                  type="button"
                  className="weq-structure-mode-btn"
                  disabled={saving}
                  onClick={onSwitchToVisualEdit}
                >
                  分段编辑
                </button>
                <button
                  type="button"
                  className="weq-structure-mode-btn is-active"
                  aria-pressed="true"
                >
                  底层字段编辑
                </button>
              </div>
            ) : (
              <span className="weq-structure-edit-title">底层字段编辑</span>
            )}
          </div>
        ) : sectionPayload.hasData || (activeSection === 'elements' && canEdit) ? (
          <div className="weq-structure-toolbar">
            {sectionPayload.hasData && viewMode === 'tree' ? (
              <label className={`weq-structure-search${query ? ' has-query' : ''}`}>
                <Search size={13} className="weq-structure-search-icon" aria-hidden="true" />
                <input
                  type="text"
                  className="weq-structure-search-input"
                  value={query}
                  placeholder="搜索键或值…"
                  aria-label="搜索结构化数据"
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query ? (
                  <span className="weq-structure-search-end">
                    <span className="weq-structure-match-count">
                      <span className="weq-number weq-number-inherit">
                        {searchIndex?.matchCount ?? 0}
                      </span>{' '}
                      项
                    </span>
                    <button
                      type="button"
                      className="weq-structure-search-clear"
                      aria-label="清空搜索"
                      title="清空搜索"
                      onClick={() => setQuery('')}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ) : null}
              </label>
            ) : null}

            <div className="weq-structure-actions">
              {sectionPayload.hasData && viewMode === 'tree' ? (
                <div className="weq-structure-tree-controls">
                  <button
                    type="button"
                    className="weq-set-btn weq-structure-icon-btn"
                    title="展开全部"
                    aria-label="展开全部"
                    onClick={handleExpandAll}
                  >
                    <ChevronsUpDown size={14} />
                  </button>
                  <button
                    type="button"
                    className="weq-set-btn weq-structure-icon-btn"
                    title="折叠全部"
                    aria-label="折叠全部"
                    onClick={handleCollapseAll}
                  >
                    <ChevronsDownUp size={14} />
                  </button>
                </div>
              ) : null}

              {sectionPayload.hasData ? (
                <button
                  type="button"
                  className="weq-set-btn"
                  aria-pressed={viewMode === 'raw'}
                  onClick={() => setViewMode((m) => (m === 'tree' ? 'raw' : 'tree'))}
                >
                  <Code2 size={14} />
                  {viewMode === 'raw' ? '树形视图' : '原始文本'}
                </button>
              ) : null}

              {sectionPayload.hasData ? (
                <button
                  type="button"
                  className="weq-set-btn"
                  onClick={() => void copyText(sectionPayload.rawText)}
                >
                  <Copy size={14} /> {copyLabel}
                </button>
              ) : null}

              {activeSection === 'elements' && canEdit ? (
                <button type="button" className="weq-set-btn" onClick={() => setEditing(true)}>
                  <Pencil size={14} /> 底层字段编辑
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="weq-structure-viewport">
          {isEditingElements && onSave ? (
            <MsgElementEditor
              embedded
              msgId={msgId}
              msgSeq={msgSeq}
              elements={(editableElements ?? elements) as unknown[]}
              onClose={() => setEditing(false)}
              onSave={onSave}
              onDirtyChange={onDirtyChange}
            />
          ) : sectionPayload.hasData ? (
            viewMode === 'raw' ? (
              <div className="weq-structure-raw-wrap">
                <pre className="weq-structure-raw" data-view-mode="raw">
                  {displayedRaw}
                </pre>
                {rawTruncated ? (
                  <div className="weq-structure-trunc-bar">
                    <span>
                      预览已截短（共{' '}
                      <span className="weq-number weq-number-inherit">
                        {sectionPayload.rawText.length.toLocaleString('zh-CN')}
                      </span>{' '}
                      字符），可点击「{copyLabel}」复制完整内容。
                    </span>
                    {sectionPayload.rawText.length <= MAX_RAW_EXPAND_CHARS ? (
                      <button
                        type="button"
                        className="weq-structure-inline-link"
                        onClick={() => setRawExpanded(true)}
                      >
                        展开全部文本
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : searchIndex && searchIndex.matchCount === 0 ? (
              <EmptyState compact title={`未找到匹配「${query.trim()}」的键或值`} />
            ) : (
              <pre className="weq-json-tree" data-view-mode="tree" aria-label="结构化 JSON 视图">
                <JsonTreeNode
                  value={sectionPayload.treeValue}
                  segments={[]}
                  path="$"
                  depth={0}
                  query={query}
                  searchIndex={searchIndex}
                  expandPolicy={expandPolicy}
                  nodeOverrides={nodeOverrides}
                  onToggle={toggleNode}
                  onCopyValue={(val) => void copyText(formatNodeCopyValue(val), '已复制值')}
                  onCopyPath={(p) => void copyText(p, '已复制路径')}
                />
              </pre>
            )
          ) : (
            (unavailable ?? <EmptyState compact title="暂无结构化数据" />)
          )}
        </div>
      </div>
    </div>
  );
}

function HighlightText({ text, query }: { text: string; query: string }): ReactElement {
  const parts = splitHighlightSegments(text, query);
  if (parts.length === 1 && !parts[0]!.hit) return <>{text}</>;
  return (
    <>
      {parts.map((part, idx) =>
        part.hit ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: 静态切分片段无稳定 id
          <mark key={idx} className="weq-json-mark">
            {part.text}
          </mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: 静态切分片段无稳定 id
          <span key={idx}>{part.text}</span>
        ),
      )}
    </>
  );
}

function JsonTreeNode({
  fieldKey,
  value,
  segments,
  path,
  depth,
  query,
  searchIndex,
  ancestorMatched = false,
  expandPolicy,
  nodeOverrides,
  onToggle,
  onCopyValue,
  onCopyPath,
}: {
  fieldKey?: string | number;
  value: unknown;
  segments: readonly (string | number)[];
  path: string;
  depth: number;
  query: string;
  searchIndex: SearchMatchIndex | null;
  ancestorMatched?: boolean;
  expandPolicy: ExpandPolicy;
  nodeOverrides: ReadonlyMap<string, boolean>;
  onToggle: (path: string, nextOpen: boolean) => void;
  onCopyValue: (value: unknown) => void;
  onCopyPath: (path: string) => void;
}): ReactElement | null {
  const [stringExpanded, setStringExpanded] = useState(false);
  const [visibleCount, setVisibleCount] = useState(TREE_CHILDREN_PAGE_SIZE);

  // If filtering by search, hide subtrees that have no match and aren't descendants of a matched key
  if (searchIndex && !ancestorMatched && !searchIndex.visiblePaths.has(path)) {
    return null;
  }

  const isContainer = value !== null && typeof value === 'object';
  const isArray = Array.isArray(value);
  const entries: Array<[string | number, unknown]> = isContainer
    ? isArray
      ? value.map((item, idx) => [idx, item] as [number, unknown])
      : Object.entries(value as Record<string, unknown>)
    : [];
  const isEmptyContainer = isContainer && entries.length === 0;

  const isOpen = (() => {
    if (!isContainer || isEmptyContainer) return false;
    const override = nodeOverrides.get(path);
    if (override !== undefined) return override;
    if (searchIndex?.autoExpandPaths.has(path)) return true;
    if (expandPolicy.mode === 'all') return true;
    if (expandPolicy.mode === 'collapsed') return depth === 0;
    return depth <= DEFAULT_EXPAND_DEPTH;
  })();

  const isDirectMatch = Boolean(searchIndex?.matchedPaths.has(path));

  const renderKey = () => {
    if (fieldKey === undefined) return null;
    if (typeof fieldKey === 'number') {
      return (
        <span className="weq-json-index">
          <HighlightText text={String(fieldKey)} query={query} />
          <span className="weq-json-punct">: </span>
        </span>
      );
    }
    return (
      <span className="weq-json-key">
        <span className="weq-json-punct">&quot;</span>
        <HighlightText text={fieldKey} query={query} />
        <span className="weq-json-punct">&quot;: </span>
      </span>
    );
  };

  const renderActions = () => (
    <span className="weq-json-row-actions">
      <button
        type="button"
        className="weq-json-act-btn"
        title="复制值"
        aria-label={`复制值 ${path}`}
        onClick={() => onCopyValue(value)}
      >
        值
      </button>
      <button
        type="button"
        className="weq-json-act-btn"
        title={`复制路径 (${path})`}
        aria-label={`复制路径 ${path}`}
        onClick={() => onCopyPath(path)}
      >
        路径
      </button>
    </span>
  );

  if (!isContainer) {
    let valNode: ReactNode;
    if (value === null) {
      valNode = (
        <span className="weq-json-null">
          <HighlightText text="null" query={query} />
        </span>
      );
    } else if (typeof value === 'boolean') {
      valNode = (
        <span className="weq-json-bool">
          <HighlightText text={String(value)} query={query} />
        </span>
      );
    } else if (typeof value === 'number') {
      valNode = (
        <span className="weq-json-num">
          <HighlightText text={String(value)} query={query} />
        </span>
      );
    } else {
      const str = String(value);
      const needsTrunc = !stringExpanded && !query.trim() && str.length > MAX_INLINE_STRING_CHARS;
      const shown = needsTrunc ? `${str.slice(0, MAX_INLINE_STRING_CHARS)}…` : str;
      valNode = (
        <span className="weq-json-str">
          <span className="weq-json-punct">&quot;</span>
          <HighlightText text={shown} query={query} />
          <span className="weq-json-punct">&quot;</span>
          {str.length > MAX_INLINE_STRING_CHARS && !query.trim() ? (
            <button
              type="button"
              className="weq-json-inline-btn"
              onClick={() => setStringExpanded((v) => !v)}
            >
              {stringExpanded ? '收起' : `展开全文 (${str.length})`}
            </button>
          ) : null}
        </span>
      );
    }

    return (
      <span
        className={`weq-json-row${isDirectMatch ? ' is-match' : ''}`}
        style={{ paddingInlineStart: `${depth * 14 + 6}px` }}
      >
        <span className="weq-json-toggle-spacer" aria-hidden="true" />
        <span className="weq-json-content">
          {renderKey()}
          {valNode}
        </span>
        {renderActions()}
      </span>
    );
  }

  const openBracket = isArray ? '[' : '{';
  const closeBracket = isArray ? ']' : '}';
  const countLabel = `${entries.length} 项`;

  // Filter children if searching (unless this node or an ancestor matched by key)
  const effectiveEntries =
    searchIndex && !isDirectMatch && !ancestorMatched
      ? entries.filter(([childKey]) => {
          const childPath = formatJsonPath([...segments, childKey]);
          return searchIndex.visiblePaths.has(childPath);
        })
      : entries;

  const shownEntries = effectiveEntries.slice(0, visibleCount);
  const remaining = effectiveEntries.length - shownEntries.length;

  return (
    <span className="weq-json-branch">
      <span
        className={`weq-json-row${isDirectMatch ? ' is-match' : ''}`}
        style={{ paddingInlineStart: `${depth * 14 + 6}px` }}
      >
        {isEmptyContainer ? (
          <span className="weq-json-toggle-spacer" aria-hidden="true" />
        ) : (
          <button
            type="button"
            className="weq-json-toggle"
            aria-expanded={isOpen}
            aria-label={isOpen ? `折叠 ${path}` : `展开 ${path}`}
            onClick={() => onToggle(path, !isOpen)}
          >
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        )}
        <span className="weq-json-content">
          {renderKey()}
          <span className="weq-json-punct">{openBracket}</span>
          {isEmptyContainer ? (
            <span className="weq-json-punct">{closeBracket}</span>
          ) : !isOpen ? (
            <button type="button" className="weq-json-summary" onClick={() => onToggle(path, true)}>
              {countLabel}
            </button>
          ) : null}
          {!isEmptyContainer && !isOpen ? (
            <span className="weq-json-punct">{closeBracket}</span>
          ) : null}
          {isOpen ? <span className="weq-json-count">{countLabel}</span> : null}
        </span>
        {renderActions()}
      </span>

      {isOpen ? (
        <>
          {shownEntries.map(([childKey, childVal]) => {
            const childSegments = [...segments, childKey];
            const childPath = formatJsonPath(childSegments);
            return (
              <JsonTreeNode
                key={childPath}
                fieldKey={childKey}
                value={childVal}
                segments={childSegments}
                path={childPath}
                depth={depth + 1}
                query={query}
                searchIndex={searchIndex}
                ancestorMatched={ancestorMatched || isDirectMatch}
                expandPolicy={expandPolicy}
                nodeOverrides={nodeOverrides}
                onToggle={onToggle}
                onCopyValue={onCopyValue}
                onCopyPath={onCopyPath}
              />
            );
          })}
          {remaining > 0 ? (
            <span
              className="weq-json-row weq-json-more-row"
              style={{ paddingInlineStart: `${(depth + 1) * 14 + 24}px` }}
            >
              <button
                type="button"
                className="weq-json-inline-btn"
                onClick={() => setVisibleCount((c) => c + TREE_CHILDREN_PAGE_SIZE)}
              >
                显示更多（剩余 {remaining} 项）
              </button>
            </span>
          ) : null}
          <span
            className="weq-json-row weq-json-close-row"
            style={{ paddingInlineStart: `${depth * 14 + 24}px` }}
          >
            <span className="weq-json-punct">{closeBracket}</span>
          </span>
        </>
      ) : null}
    </span>
  );
}
