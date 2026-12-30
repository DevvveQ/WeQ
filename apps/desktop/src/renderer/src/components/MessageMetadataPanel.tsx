import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Search, X } from 'lucide-react';
import type { ForwardSourceResolution } from '@weq/service';
import { BlobHexModal } from '../views/cache/BlobHexModal';
import { NumericText } from './NumericText';
import {
  forwardSourceMetadataRows,
  isEmptyMetadataValue,
  isMessageRecordIdentifier,
  isNumericMetadataValue,
  METADATA_GROUPS,
  metadataFieldGroup,
  messageRecordField,
  messageRecordSyncHint,
  messageSnapshotField,
  messageSnapshotSanitizationHint,
  type MessageFieldValue,
  type MessageRecordFields,
  type MetadataGroupId,
} from './MessageDetails.shared';

interface MetadataEntry {
  key: string;
  group: MetadataGroupId;
  name?: string;
  fieldId?: string;
  label: string;
  display?: string;
  directDisplay?: boolean;
  rawValue: MessageFieldValue;
  rawText?: string;
  numberFont: boolean;
  isEmpty: boolean;
  forwardSourceKey?: string;
  searchIndex: string;
}

function RecordValue({ value, numberFont }: { value: string | number; numberFont: boolean }) {
  return numberFont ? <span className="weq-number weq-number-inherit">{value}</span> : value;
}

export interface MessageMetadataPanelProps {
  record: MessageRecordFields;
  snapshot?: boolean;
  forwardSource?: ForwardSourceResolution | null;
  onCopy: (value: string, successTitle?: string) => void;
}

export function MessageMetadataPanel({
  record,
  snapshot,
  forwardSource,
  onCopy,
}: MessageMetadataPanelProps) {
  const [query, setQuery] = useState('');
  const [hideEmpty, setHideEmpty] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<MetadataGroupId>>(() => new Set());
  const [blob, setBlob] = useState<{ hex: string; columnName: string }>();

  const entries = useMemo<MetadataEntry[]>(() => {
    const describe = snapshot ? messageSnapshotField : messageRecordField;
    const syncHint = snapshot
      ? messageSnapshotSanitizationHint(record)
      : messageRecordSyncHint(record);
    const sourceRows = forwardSourceMetadataRows(forwardSource);
    const list: MetadataEntry[] = [];

    if (syncHint) {
      list.push({
        key: 'hint:sync',
        group: 'summary',
        name: syncHint.name,
        label: syncHint.name,
        display: syncHint.display,
        rawValue: syncHint.basis,
        rawText: syncHint.basis,
        numberFont: false,
        isEmpty: false,
        searchIndex: `${syncHint.name} ${syncHint.display} ${syncHint.basis}`.toLowerCase(),
      });
    }

    for (const row of sourceRows) {
      list.push({
        key: `source:${row.key}`,
        group: 'summary',
        name: row.name,
        label: row.name,
        display: row.display,
        rawValue: row.raw,
        rawText: row.raw,
        numberFont: false,
        isEmpty: false,
        forwardSourceKey: row.key,
        searchIndex: `${row.name} ${row.display} ${row.raw}`.toLowerCase(),
      });
    }

    for (const [field, value] of Object.entries(record.columns)) {
      const { name, display } = describe(field, value, record);
      const isScalar = typeof value === 'string' || typeof value === 'number';
      const isNickname =
        snapshot === true &&
        (field === 'sendNick' || field === 'sendMemberName' || field === 'peerName');
      const numberFont =
        isScalar &&
        value !== '' &&
        !isNickname &&
        (isMessageRecordIdentifier(field) || isNumericMetadataValue(value));
      const directDisplay = isScalar && display === String(value);
      const rawText =
        value === null
          ? 'NULL'
          : typeof value === 'object'
            ? `${value.bytes.toLocaleString('zh-CN')} 字节`
            : String(value);
      const label = name ?? field;
      list.push({
        key: `col:${field}`,
        group: metadataFieldGroup(field),
        name,
        fieldId: field,
        label,
        display,
        directDisplay,
        rawValue: value,
        rawText,
        numberFont,
        isEmpty: isEmptyMetadataValue(value),
        searchIndex: `${name ?? ''} ${field} ${display ?? ''} ${rawText}`.toLowerCase(),
      });
    }

    return list;
  }, [record, snapshot, forwardSource]);

  const emptyCount = useMemo(() => entries.filter((entry) => entry.isEmpty).length, [entries]);
  const normalizedQuery = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    return entries.filter((entry) => {
      if (hideEmpty && entry.isEmpty) return false;
      if (normalizedQuery && !entry.searchIndex.includes(normalizedQuery)) return false;
      return true;
    });
  }, [entries, hideEmpty, normalizedQuery]);

  const grouped = useMemo(() => {
    const byGroup = new Map<MetadataGroupId, MetadataEntry[]>();
    for (const entry of filtered) {
      const bucket = byGroup.get(entry.group);
      if (bucket) bucket.push(entry);
      else byGroup.set(entry.group, [entry]);
    }
    return METADATA_GROUPS.map((group) => ({
      ...group,
      rows: byGroup.get(group.id) ?? [],
    })).filter((group) => group.rows.length > 0);
  }, [filtered]);

  function toggleGroup(id: MetadataGroupId) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const isFiltered = Boolean(normalizedQuery) || hideEmpty;

  return (
    <div className="weq-metadata-panel">
      <div className="weq-metadata-toolbar">
        <label className="weq-metadata-search">
          <Search size={14} className="weq-metadata-search-icon" aria-hidden="true" />
          <input
            type="text"
            className="weq-metadata-search-input"
            value={query}
            placeholder="筛选字段名、列号或值…"
            aria-label="筛选元数据字段"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="weq-metadata-search-clear"
              aria-label="清空筛选"
              title="清空筛选"
              onClick={() => setQuery('')}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </label>
        <div className="weq-metadata-toolbar-meta">
          {emptyCount > 0 ? (
            <button
              type="button"
              className={`weq-metadata-toggle${hideEmpty ? ' is-active' : ''}`}
              aria-pressed={hideEmpty}
              onClick={() => setHideEmpty((current) => !current)}
            >
              <span>隐藏空值</span>
              <span className="weq-metadata-toggle-count weq-number weq-number-inherit">
                {emptyCount}
              </span>
            </button>
          ) : null}
          {record.table ? (
            <span className="weq-metadata-table-tag" title={`数据表：${record.table}`}>
              {record.table}
            </span>
          ) : null}
          <span className="weq-metadata-count">
            <NumericText>
              {isFiltered ? `${filtered.length} / ${entries.length} 项` : `${entries.length} 项`}
            </NumericText>
          </span>
        </div>
      </div>

      <div className="weq-metadata-scroll">
        {grouped.length === 0 ? (
          <div className="weq-metadata-empty">
            <p>未找到匹配的元数据字段</p>
            {isFiltered ? (
              <button
                type="button"
                className="weq-set-btn"
                onClick={() => {
                  setQuery('');
                  setHideEmpty(false);
                }}
              >
                重置筛选
              </button>
            ) : null}
          </div>
        ) : (
          <table className="weq-message-detail-table weq-metadata-table">
            <colgroup>
              <col className="weq-metadata-col-field" />
              <col className="weq-metadata-col-display" />
              <col className="weq-metadata-col-raw" />
            </colgroup>
            <thead>
              <tr>
                <th>字段</th>
                <th>可读值</th>
                <th>原始值</th>
              </tr>
            </thead>
            {grouped.map((group) => {
              const isCollapsed = !normalizedQuery && collapsed.has(group.id);
              return (
                <tbody key={group.id} data-metadata-group={group.id}>
                  <tr className="weq-metadata-group-row">
                    <th colSpan={3} scope="colgroup">
                      <button
                        type="button"
                        className="weq-metadata-group-toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() => toggleGroup(group.id)}
                      >
                        {isCollapsed ? (
                          <ChevronRight size={13} aria-hidden="true" />
                        ) : (
                          <ChevronDown size={13} aria-hidden="true" />
                        )}
                        <span>{group.label}</span>
                        <span className="weq-metadata-group-count weq-number weq-number-inherit">
                          {group.rows.length}
                        </span>
                      </button>
                    </th>
                  </tr>
                  {!isCollapsed
                    ? group.rows.map((row) => {
                        const blobValue =
                          row.rawValue !== null && typeof row.rawValue === 'object'
                            ? row.rawValue
                            : null;
                        const rawScalarCopy =
                          typeof row.rawValue === 'number'
                            ? String(row.rawValue)
                            : typeof row.rawValue === 'string' &&
                                row.rawValue !== '' &&
                                row.rawValue !== '—'
                              ? row.rawValue
                              : undefined;
                        const displayCopy =
                          row.display && row.display !== '—' && row.display !== rawScalarCopy
                            ? row.display
                            : undefined;

                        return (
                          <tr key={row.key} data-forward-source-metadata-row={row.forwardSourceKey}>
                            <th scope="row">
                              {row.name ? (
                                <span className="weq-metadata-field-name">{row.name}</span>
                              ) : null}
                              {row.fieldId ? (
                                <span
                                  className={
                                    row.name
                                      ? 'weq-message-detail-field-id'
                                      : 'weq-metadata-field-name'
                                  }
                                >
                                  <RecordValue
                                    value={row.fieldId}
                                    numberFont={isNumericMetadataValue(row.fieldId)}
                                  />
                                </span>
                              ) : null}
                            </th>
                            <td>
                              <div className="weq-metadata-cell">
                                <span className="weq-metadata-cell-value">
                                  {row.display === undefined ? (
                                    <span className="weq-metadata-muted">—</span>
                                  ) : row.directDisplay ? (
                                    <RecordValue value={row.display} numberFont={row.numberFont} />
                                  ) : (
                                    <NumericText>{row.display}</NumericText>
                                  )}
                                </span>
                                {displayCopy ? (
                                  <button
                                    type="button"
                                    className="weq-metadata-copy-btn"
                                    aria-label={`复制${row.label}可读值`}
                                    title="复制可读值"
                                    onClick={() => onCopy(displayCopy)}
                                  >
                                    <Copy size={12} aria-hidden="true" />
                                  </button>
                                ) : null}
                              </div>
                            </td>
                            <td>
                              <div className="weq-metadata-cell">
                                <span className="weq-metadata-cell-value">
                                  {row.rawValue === null ? (
                                    <span className="weq-metadata-null">NULL</span>
                                  ) : typeof row.rawValue === 'object' ? (
                                    <button
                                      type="button"
                                      className="weq-message-detail-blob"
                                      aria-haspopup="dialog"
                                      onClick={() => {
                                        if (blobValue) {
                                          setBlob({
                                            hex: blobValue.data,
                                            columnName: row.name ?? row.fieldId ?? row.label,
                                          });
                                        }
                                      }}
                                    >
                                      <NumericText>
                                        {row.rawValue.bytes.toLocaleString('zh-CN')}
                                      </NumericText>{' '}
                                      字节（查看 Hex）
                                    </button>
                                  ) : row.fieldId === undefined ? (
                                    <NumericText>{String(row.rawValue)}</NumericText>
                                  ) : row.rawValue === '' ? (
                                    <span className="weq-metadata-muted">&quot;&quot;</span>
                                  ) : (
                                    <RecordValue value={row.rawValue} numberFont={row.numberFont} />
                                  )}
                                </span>
                                {rawScalarCopy ? (
                                  <button
                                    type="button"
                                    className="weq-metadata-copy-btn"
                                    aria-label={`复制${row.label}原始值`}
                                    title="复制原始值"
                                    onClick={() => onCopy(rawScalarCopy)}
                                  >
                                    <Copy size={12} aria-hidden="true" />
                                  </button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    : null}
                </tbody>
              );
            })}
          </table>
        )}
      </div>

      {blob ? <BlobHexModal {...blob} editable={false} onClose={() => setBlob(undefined)} /> : null}
    </div>
  );
}
