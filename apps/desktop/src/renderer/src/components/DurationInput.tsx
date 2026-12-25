import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { formatDurationValue, parseDurationText, type DurationUnit } from '../lib/durationInput';
import { AutoSaveValidationContext } from './settings/controls.shared';
import '../styles/duration-input.css';

export interface DurationInputProps {
  /** 当前保存的时长值（以 storageUnit 为单位）；若等于 offValue 则显示 offLabel。 */
  value: number | null | undefined;
  /** 底层存储单位（如 'ms' | 's' | 'm' | 'h' | 'd'）。 */
  storageUnit: DurationUnit;
  /** 省略单位键入纯数字时默认采用的单位，默认等于 storageUnit。 */
  defaultUnit?: DurationUnit;
  /** 允许输入和展示的单位集合，默认全部单位。 */
  allowedUnits?: readonly DurationUnit[];
  /** 可选预设值列表（以 storageUnit 为单位）。 */
  presets?: readonly number[];
  /** 代表「不限 / 关闭 / 不自动关闭」的特殊值（如 -1、0 或 null）。 */
  offValue?: number | null;
  /** 特殊值的可读标签（如「不自动关闭」「不限时长」）。 */
  offLabel?: string;
  /** 最小值（不含 offValue，以 storageUnit 为单位）。 */
  min?: number;
  /** 最大值（以 storageUnit 为单位）。 */
  max?: number;
  /** 步进校验（以 storageUnit 为单位）。 */
  step?: number;
  /** 是否允许小数（如 0.5 秒）。 */
  allowDecimal?: boolean;
  /** 校验通过且值变化时回调。 */
  onChange: (value: number) => void;
  /** 控件可读名称。 */
  ariaLabel: string;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * 借鉴 Floway RetentionCombobox 的单控件自由时长输入组合框：
 * - 单一输入框即可点选预设或特殊项（不自动关闭 / 不限），也可直接键入 `30s`、`5m`、`2h`、`7d` 或中文单位；
 * - 失焦 / 回车 / 点选预设时自动格式化为规范可读展示，非法输入保留草稿与错误态而不抢光标。
 */
export function DurationInput({
  value,
  storageUnit,
  defaultUnit = storageUnit,
  allowedUnits,
  presets = [],
  offValue,
  offLabel,
  min,
  max,
  step,
  allowDecimal = false,
  onChange,
  ariaLabel,
  id,
  placeholder,
  disabled = false,
  className,
}: DurationInputProps) {
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const editingRef = useRef(false);
  const setAutoSaveInvalid = useContext(AutoSaveValidationContext);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);

  useEffect(() => () => setAutoSaveInvalid?.(listboxId, false), [setAutoSaveInvalid, listboxId]);

  const formattedValue = useMemo(() => {
    if (value === undefined) return '';
    if (offValue !== undefined && value === offValue) return offLabel ?? '';
    if (value === null || !Number.isFinite(value)) return '';
    return formatDurationValue(value, storageUnit, allowedUnits);
  }, [value, offValue, offLabel, storageUnit, allowedUnits]);

  useEffect(() => {
    if (!editing) {
      setDraft(formattedValue);
      setInvalid(false);
    }
  }, [formattedValue, editing]);

  const options = useMemo(() => {
    const items: { key: string; label: string; value: number }[] = [];
    if (offValue !== undefined && offValue !== null && offLabel) {
      items.push({ key: 'off', label: offLabel, value: offValue });
    }
    for (const preset of presets) {
      if (offValue !== undefined && preset === offValue) continue;
      items.push({
        key: `preset:${preset}`,
        label: formatDurationValue(preset, storageUnit, allowedUnits),
        value: preset,
      });
    }
    return items;
  }, [offValue, offLabel, presets, storageUnit, allowedUnits]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const commitDraft = (raw: string, resetOnInvalid = false) => {
    const parsed = parseDurationText(raw, {
      storageUnit,
      defaultUnit,
      allowedUnits,
      offLabel,
      offValue,
      min,
      max,
      step,
      allowDecimal,
    });
    if (parsed.kind === 'invalid') {
      if (resetOnInvalid) {
        setDraft(formattedValue);
        setInvalid(false);
        setAutoSaveInvalid?.(listboxId, false);
      } else {
        setInvalid(true);
        setAutoSaveInvalid?.(listboxId, true);
      }
      return false;
    }
    setInvalid(false);
    setAutoSaveInvalid?.(listboxId, false);
    if (parsed.kind === 'off' && parsed.value !== null) {
      setDraft(offLabel ?? String(parsed.value));
      if (parsed.value !== value) onChange(parsed.value);
      return true;
    }
    if (parsed.kind === 'value') {
      setDraft(formatDurationValue(parsed.value, storageUnit, allowedUnits));
      if (parsed.value !== value) onChange(parsed.value);
      return true;
    }
    return false;
  };

  const chooseOption = (next: number) => {
    editingRef.current = false;
    setOpen(false);
    setEditing(false);
    setInvalid(false);
    setAutoSaveInvalid?.(listboxId, false);
    const label =
      offValue !== undefined && next === offValue && offLabel
        ? offLabel
        : formatDurationValue(next, storageUnit, allowedUnits);
    setDraft(label);
    if (next !== value) onChange(next);
  };

  const hasMenu = options.length > 0;
  const displayText = editing ? draft : formattedValue;

  return (
    <div
      ref={rootRef}
      className={`weq-duration-input${invalid ? ' is-invalid' : ''}${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
    >
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        className="weq-set-input weq-duration-field weq-number"
        aria-label={ariaLabel}
        aria-expanded={hasMenu ? open : undefined}
        aria-controls={hasMenu ? listboxId : undefined}
        aria-autocomplete={hasMenu ? 'list' : undefined}
        aria-invalid={invalid || undefined}
        placeholder={placeholder ?? (offLabel ? `如 30s、5m 或${offLabel}` : '如 30s、5m')}
        value={displayText}
        disabled={disabled}
        onFocus={(event) => {
          if (!editingRef.current) {
            editingRef.current = true;
            setEditing(true);
            setDraft(formattedValue);
          }
          event.currentTarget.select();
        }}
        onChange={(event) => {
          const next = event.target.value;
          editingRef.current = true;
          setEditing(true);
          setDraft(next);
          setOpen(false);
          const parsed = parseDurationText(next, {
            storageUnit,
            defaultUnit,
            allowedUnits,
            offLabel,
            offValue,
            min,
            max,
            step,
            allowDecimal,
          });
          const bad = parsed.kind === 'invalid';
          setInvalid(next.trim().length > 0 && bad);
          setAutoSaveInvalid?.(listboxId, bad);
          if (parsed.kind === 'off' && parsed.value !== null && parsed.value !== value) {
            onChange(parsed.value);
          } else if (parsed.kind === 'value' && parsed.value !== value) {
            onChange(parsed.value);
          }
        }}
        onBlur={() => {
          if (!editingRef.current) return;
          editingRef.current = false;
          setEditing(false);
          commitDraft(draft, true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && hasMenu) {
            event.preventDefault();
            setOpen(true);
            setActiveIndex((prev) => (prev + 1) % options.length);
            return;
          }
          if (event.key === 'ArrowUp' && hasMenu) {
            event.preventDefault();
            setOpen(true);
            setActiveIndex((prev) => (prev <= 0 ? options.length - 1 : prev - 1));
            return;
          }
          if (event.key === 'Escape') {
            if (open) {
              event.preventDefault();
              setOpen(false);
            } else {
              editingRef.current = false;
              setEditing(false);
              setDraft(formattedValue);
              setInvalid(false);
              setAutoSaveInvalid?.(listboxId, false);
              inputRef.current?.blur();
            }
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            if (open && activeIndex >= 0 && options[activeIndex]) {
              chooseOption(options[activeIndex].value);
            } else {
              if (commitDraft(draft, false)) {
                editingRef.current = false;
                setEditing(false);
                inputRef.current?.blur();
              }
            }
          }
        }}
      />
      {hasMenu ? (
        <button
          type="button"
          className="weq-duration-toggle"
          tabIndex={-1}
          disabled={disabled}
          aria-label={`展开${ariaLabel}预设`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setOpen((prev) => {
              const next = !prev;
              if (next) {
                const idx = options.findIndex((item) => item.value === value);
                setActiveIndex(idx);
              }
              return next;
            });
          }}
        >
          <ChevronDown size={14} aria-hidden />
        </button>
      ) : null}
      {open && hasMenu ? (
        <ul id={listboxId} role="listbox" className="weq-duration-menu" aria-label={ariaLabel}>
          {options.map((option, index) => {
            const selected = value === option.value;
            return (
              <li
                key={option.key}
                role="option"
                aria-selected={selected}
                className={`weq-duration-option${selected ? ' is-selected' : ''}${index === activeIndex ? ' is-active' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  chooseOption(option.value);
                }}
              >
                {option.label}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
