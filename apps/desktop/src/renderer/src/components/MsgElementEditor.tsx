/**
 * MsgElementEditor — Raw message element inspector / editor.
 * Supports nested objects/arrays, hex editing for bytes, precision-safe numeric
 * inputs, optional empty-field disclosure, and standalone or embedded chrome.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Binary, Box, ChevronLeft, ChevronRight, Copy, Hash, Info, Save, Type } from 'lucide-react';
import { ToolbarLabel } from './CompactToolbar';
import { observeCompactToolbar } from './CompactToolbar.shared';
import { cn } from '../im-template/template/classNames';
import { copyTextToClipboard } from '../im-template/template/clipboard';
import { useRenderDocument } from '../lib/renderDocument';
import { Modal } from './Dialog';
import { useToastApi } from './Toast.shared';
import {
  cloneEditableElements,
  collectNumericPaths,
  countEmptyFields,
  formatHexBytes,
  isBufferObject,
  isEmptyFieldValue,
  isNestedEditorValue,
  parseHexBytes,
  parseNumericDraft,
  serializeElementsSnapshot,
} from './MsgElementEditor.shared';
import '../styles/msg-element-editor.css';

export interface Props {
  msgId: string;
  embedded?: boolean;
  msgSeq?: number;
  elements: any[];
  onClose: () => void;
  onSave: (elements: any[]) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

export function MsgElementEditor({
  msgId,
  embedded,
  msgSeq,
  elements: initialElements,
  onClose,
  onSave,
  onDirtyChange,
}: Props) {
  const notificationToast = useToastApi();
  const renderDocument = useRenderDocument();
  const titleId = useId();
  const [elements, setElements] = useState<unknown[]>(() => cloneEditableElements(initialElements));
  const initialSnapshot = useMemo(
    () => serializeElementsSnapshot(cloneEditableElements(initialElements)),
    [initialElements],
  );
  const numericPaths = useMemo(
    () => collectNumericPaths(cloneEditableElements(initialElements)),
    [initialElements],
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [showEmpty, setShowEmpty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [invalidPaths, setInvalidPaths] = useState<Set<string>>(() => new Set());

  const dirty = useMemo(
    () => serializeElementsSnapshot(elements) !== initialSnapshot,
    [elements, initialSnapshot],
  );

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);
  useEffect(
    () => () => {
      onDirtyChangeRef.current?.(false);
    },
    [],
  );

  const setPathValidity = useCallback((pathKey: string, valid: boolean) => {
    setInvalidPaths((prev) => {
      const has = prev.has(pathKey);
      if (valid && !has) return prev;
      if (!valid && has) return prev;
      const next = new Set(prev);
      if (valid) next.delete(pathKey);
      else next.add(pathKey);
      return next;
    });
  }, []);

  const activeElement = elements[activeIndex];
  const emptyCount = useMemo(() => countEmptyFields(activeElement), [activeElement]);

  const updateActiveElement = (newEl: unknown) => {
    setElements((prev) => {
      const next = [...prev];
      next[activeIndex] = newEl;
      return next;
    });
  };

  const handleSave = async () => {
    if (invalidPaths.size > 0) {
      notificationToast.push({
        tone: 'error',
        title: '存在无效字段',
        detail: '请先修正格式有误的数字字段后再保存。',
      });
      return;
    }
    setSaving(true);
    try {
      await onSave(elements);
      onClose();
    } catch (e) {
      notificationToast.push({
        tone: 'error',
        title: '保存失败',
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setSaving(false);
    }
  };

  const copyJson = async () => {
    const replacer = (_k: string, v: unknown) => {
      if (typeof v === 'bigint') return v.toString();
      if (isBufferObject(v)) {
        return v.data.map((b: number) => (b & 0xff).toString(16).padStart(2, '0')).join('');
      }
      return v;
    };
    try {
      const ok = await copyTextToClipboard(JSON.stringify(elements, replacer, 2), renderDocument);
      if (!ok) throw new Error('无法写入剪贴板');
      notificationToast.push({ tone: 'success', title: '已复制' });
    } catch (error) {
      notificationToast.push({
        tone: 'error',
        title: '复制失败',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const content = (
    <>
      {embedded ? (
        <div className="weq-editor-notice" role="note">
          <Info size={14} aria-hidden="true" />
          <span>仅修改本机 QQ 数据库，不会同步到服务器。</span>
        </div>
      ) : (
        <header className="weq-editor-header">
          <div className="weq-editor-title">
            <h3 id={titleId}>修改本地消息元件（不同步服务器）</h3>
            <code>
              msgId: <span className="weq-number weq-number-inherit">{msgId}</span>
              {msgSeq !== undefined && (
                <>
                  {' '}
                  • seq: <span className="weq-number weq-number-inherit">{msgSeq}</span>
                </>
              )}
            </code>
          </div>
        </header>
      )}

      <div className="weq-editor-tabs-bar">
        <div className="weq-editor-tabs">
          {elements.map((el, i) => (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: tab 按位置选中,索引即语义键
              key={i}
              type="button"
              className={cn('weq-editor-tab', i === activeIndex && 'active')}
              onClick={() => setActiveIndex(i)}
            >
              <span className="weq-editor-tab-index">
                #<span className="weq-number weq-number-inherit">{i + 1}</span>
              </span>
              <span className="weq-editor-tab-kind">
                {(el as { kind?: string } | null)?.kind || 'unknown'}
              </span>
            </button>
          ))}
        </div>
        {emptyCount > 0 || showEmpty ? (
          <button
            type="button"
            className={cn('weq-editor-empty-toggle', showEmpty && 'is-on')}
            aria-pressed={showEmpty}
            onClick={() => setShowEmpty((v) => !v)}
          >
            {showEmpty ? '隐藏空字段' : `显示空字段 (${emptyCount})`}
          </button>
        ) : null}
      </div>

      <main className="weq-editor-body">
        {activeElement ? (
          <div className="weq-editor-content">
            <ObjectEditor
              key={activeIndex}
              value={activeElement}
              onChange={updateActiveElement}
              path={[String(activeIndex)]}
              showEmpty={showEmpty}
              numericPaths={numericPaths}
              onValidityChange={setPathValidity}
            />
          </div>
        ) : (
          <div className="weq-editor-empty">无效的元件数据</div>
        )}
      </main>

      <footer ref={observeCompactToolbar} className="weq-editor-footer">
        <div className="weq-editor-pager" data-toolbar-group="">
          <button
            type="button"
            className="weq-set-btn"
            title="上一个"
            disabled={activeIndex <= 0}
            onClick={() => setActiveIndex(activeIndex - 1)}
          >
            <ChevronLeft size={15} />
            <ToolbarLabel>上一个</ToolbarLabel>
          </button>
          <span className="weq-editor-pager-count">
            <span className="weq-number weq-number-inherit">{activeIndex + 1}</span> /{' '}
            <span className="weq-number weq-number-inherit">{elements.length}</span>
          </span>
          <button
            type="button"
            className="weq-set-btn"
            title="下一个"
            disabled={activeIndex >= elements.length - 1}
            onClick={() => setActiveIndex(activeIndex + 1)}
          >
            <ToolbarLabel>下一个</ToolbarLabel>
            <ChevronRight size={15} />
          </button>
        </div>
        <div className="weq-editor-actions" data-toolbar-group="">
          {!embedded ? (
            <button
              type="button"
              title="复制 JSON"
              className="weq-set-btn"
              onClick={() => void copyJson()}
            >
              <Copy size={15} />
              <ToolbarLabel>复制 JSON</ToolbarLabel>
            </button>
          ) : null}
          <button type="button" className="weq-set-btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className="weq-set-btn weq-set-btn-primary"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            <Save size={15} /> {saving ? '保存中…' : '确认修改'}
          </button>
        </div>
      </footer>
    </>
  );

  return embedded ? (
    <section className="weq-msg-editor weq-msg-editor-embedded" aria-label="底层字段编辑">
      {content}
    </section>
  ) : (
    <Modal
      onClose={onClose}
      labelledBy={titleId}
      className="weq-msg-editor"
      layerClassName="weq-msg-editor-layer"
    >
      {content}
    </Modal>
  );
}

function ObjectEditor({
  value,
  onChange,
  path,
  showEmpty,
  numericPaths,
  onValidityChange,
}: {
  value: unknown;
  onChange: (val: unknown) => void;
  path: string[];
  showEmpty: boolean;
  numericPaths: ReadonlySet<string>;
  onValidityChange: (pathKey: string, valid: boolean) => void;
}) {
  if (value === null || value === undefined) return <div className="weq-val-null">null</div>;

  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const allKeys = Object.keys(record).sort((a, b) => {
      if (a === 'kind') return -1;
      if (b === 'kind') return 1;
      return a.localeCompare(b);
    });
    const keys = showEmpty ? allKeys : allKeys.filter((key) => !isEmptyFieldValue(record[key]));

    if (keys.length === 0) {
      return (
        <div className="weq-editor-empty-hint">
          当前节点无非空字段，可点击上方「显示空字段」查看与填写。
        </div>
      );
    }

    return (
      <div className="weq-obj-fields">
        {keys.map((key) => {
          const childPath = [...path, key];
          const pathKey = childPath.join('.');
          const fieldVal = record[key];
          return (
            <div
              className={cn(
                'weq-field-row',
                isNestedEditorValue(fieldVal) && 'nested',
                isEmptyFieldValue(fieldVal) && 'is-empty-field',
              )}
              key={pathKey}
            >
              <div className="weq-field-label">
                <FieldIcon val={fieldVal} k={key} />
                <span title={key}>{key}</span>
              </div>
              <div className="weq-field-value">
                <ValueEditor
                  key={pathKey}
                  val={fieldVal}
                  onChange={(newVal) => onChange({ ...record, [key]: newVal })}
                  path={childPath}
                  showEmpty={showEmpty}
                  numericPaths={numericPaths}
                  onValidityChange={onValidityChange}
                />
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  if (Array.isArray(value)) {
    return (
      <div className="weq-array-editor">
        {value.map((v, i) => {
          const childPath = [...path, String(i)];
          const pathKey = childPath.join('.');
          return (
            <div key={pathKey} className="weq-array-item">
              <div className="weq-array-index">
                [<span className="weq-number weq-number-inherit">{i}</span>]
              </div>
              <ValueEditor
                key={pathKey}
                val={v}
                onChange={(newVal) => {
                  const next = [...value];
                  next[i] = newVal;
                  onChange(next);
                }}
                path={childPath}
                showEmpty={showEmpty}
                numericPaths={numericPaths}
                onValidityChange={onValidityChange}
              />
            </div>
          );
        })}
      </div>
    );
  }

  return <div className="weq-unsupported">Unsupported type: {typeof value}</div>;
}

function FieldIcon({ val, k }: { val: unknown; k: string }) {
  if (k === 'kind') return <Box size={14} className="weq-field-icon-kind" />;
  if (typeof val === 'string') return <Type size={14} className="weq-field-icon-muted" />;
  if (typeof val === 'number' || typeof val === 'bigint')
    return <Hash size={14} className="weq-field-icon-muted" />;
  if (isBufferObject(val)) return <Binary size={14} className="weq-field-icon-binary" />;
  return <Box size={14} className="weq-field-icon-faint" />;
}

function HexFieldEditor({
  val,
  onChange,
}: {
  val: { type?: string; data: number[] };
  onChange: (next: { type?: string; data: number[] }) => void;
}) {
  const formatted = formatHexBytes(val.data);
  const [draft, setDraft] = useState(formatted);
  const lastEmittedRef = useRef(formatted);

  useEffect(() => {
    if (formatted !== lastEmittedRef.current) {
      setDraft(formatted);
      lastEmittedRef.current = formatted;
    }
  }, [formatted]);

  const parsed = useMemo(() => parseHexBytes(draft), [draft]);

  const handleChange = (nextText: string) => {
    setDraft(nextText);
    const res = parseHexBytes(nextText);
    lastEmittedRef.current = formatHexBytes(res.bytes);
    onChange({ ...val, data: res.bytes });
  };

  const handleBlur = () => {
    if (!parsed.oddNibble && !parsed.hasInvalidChars) {
      const normalized = formatHexBytes(parsed.bytes);
      setDraft(normalized);
      lastEmittedRef.current = normalized;
    }
  };

  return (
    <div className="weq-field-stack">
      <textarea
        className={cn('weq-input-hex', parsed.oddNibble && 'is-warn')}
        spellCheck={false}
        value={draft}
        onChange={(e) => handleChange(e.target.value)}
        onBlur={handleBlur}
      />
      {parsed.oddNibble ? (
        <span className="weq-editor-field-hint is-warn">
          十六进制字符数为奇数，保存时将忽略末尾半字节。
        </span>
      ) : parsed.hasInvalidChars ? (
        <span className="weq-editor-field-hint">包含非十六进制字符，解析时已自动忽略。</span>
      ) : null}
    </div>
  );
}

function NumericFieldEditor({
  val,
  pathKey,
  onChange,
  onValidityChange,
}: {
  val: number | string;
  pathKey: string;
  onChange: (next: number | string) => void;
  onValidityChange: (pathKey: string, valid: boolean) => void;
}) {
  const [draft, setDraft] = useState(() => String(val));
  const [error, setError] = useState<string | null>(null);
  const [largeIntHint, setLargeIntHint] = useState(false);

  const onValidityChangeRef = useRef(onValidityChange);
  onValidityChangeRef.current = onValidityChange;
  useEffect(
    () => () => {
      onValidityChangeRef.current(pathKey, true);
    },
    [pathKey],
  );

  const handleChange = (nextText: string) => {
    setDraft(nextText);
    const parsed = parseNumericDraft(nextText);
    if (!parsed.ok) {
      setLargeIntHint(false);
      setError(parsed.reason === 'empty' ? '请输入数字' : '请输入有效数字');
      onValidityChangeRef.current(pathKey, false);
      return;
    }
    setError(null);
    setLargeIntHint(parsed.largeInt);
    onValidityChangeRef.current(pathKey, true);
    onChange(parsed.value);
  };

  return (
    <div className="weq-field-stack">
      <input
        className={cn('weq-input-num', error && 'is-invalid')}
        type="text"
        inputMode="decimal"
        spellCheck={false}
        aria-invalid={Boolean(error)}
        value={draft}
        onChange={(e) => handleChange(e.target.value)}
      />
      {error ? (
        <span className="weq-editor-field-hint is-error" role="alert">
          {error}
        </span>
      ) : largeIntHint ? (
        <span className="weq-editor-field-hint">超出安全整数范围，将按精确字符串保留。</span>
      ) : null}
    </div>
  );
}

function ValueEditor({
  val,
  onChange,
  path,
  showEmpty,
  numericPaths,
  onValidityChange,
}: {
  val: unknown;
  onChange: (v: unknown) => void;
  path: string[];
  showEmpty: boolean;
  numericPaths: ReadonlySet<string>;
  onValidityChange: (pathKey: string, valid: boolean) => void;
}) {
  const pathKey = path.join('.');

  if (val === null || val === undefined) {
    return (
      <input
        className="weq-input-text weq-input-empty-editable"
        type="text"
        value=""
        placeholder="(空，输入后写入)"
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  if (isBufferObject(val)) {
    return <HexFieldEditor key={pathKey} val={val} onChange={onChange} />;
  }

  if (typeof val === 'object') {
    const emptyArr = Array.isArray(val) && val.length === 0;
    const emptyObj =
      !Array.isArray(val) && Object.keys(val as Record<string, unknown>).length === 0;
    if (emptyArr || emptyObj) {
      return (
        <input
          className="weq-input-text weq-input-empty"
          type="text"
          readOnly
          value=""
          placeholder={emptyArr ? '空数组 [ ]' : '空对象 { }'}
        />
      );
    }
  }

  if (typeof val === 'number' || (typeof val === 'string' && numericPaths.has(pathKey))) {
    return (
      <NumericFieldEditor
        key={pathKey}
        val={val}
        pathKey={pathKey}
        onChange={onChange}
        onValidityChange={onValidityChange}
      />
    );
  }

  if (typeof val === 'string') {
    return (
      <input
        className="weq-input-text"
        type="text"
        value={val}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  if (typeof val === 'boolean') {
    return (
      <label className="weq-editor-bool">
        <input type="checkbox" checked={val} onChange={(e) => onChange(e.target.checked)} />
        <span>{String(val)}</span>
      </label>
    );
  }

  if (typeof val === 'object' && val !== null) {
    return (
      <ObjectEditor
        value={val}
        onChange={onChange}
        path={path}
        showEmpty={showEmpty}
        numericPaths={numericPaths}
        onValidityChange={onValidityChange}
      />
    );
  }

  return <span>{String(val)}</span>;
}
