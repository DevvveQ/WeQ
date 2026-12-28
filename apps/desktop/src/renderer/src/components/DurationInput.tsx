import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { formatDurationValue, parseDurationText, type DurationUnit } from '../lib/durationInput';
import { AutoSaveValidationContext } from './settings/controls.shared';
import { useOptionList } from './useOptionList';
import '../styles/duration-input.css';

interface DurationInputBase {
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
  /** 直接写入的操作在回车、失焦或选中预设后才执行。 */
  commitOnly?: boolean;
  onValidityChange?: (valid: boolean) => void;
  /** 控件可读名称。 */
  ariaLabel: string;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

type NumericDurationProps = DurationInputBase & {
  offValue?: number;
  onChange: (value: number) => void;
};
type NullableDurationProps = DurationInputBase & {
  offValue: null;
  offLabel: string;
  onChange: (value: number | null) => void;
};
export type DurationInputProps = NumericDurationProps | NullableDurationProps;

export function DurationInput(props: NumericDurationProps): React.ReactElement;
export function DurationInput(props: NullableDurationProps): React.ReactElement;
export function DurationInput(props: DurationInputProps) {
  const {
    value,
    storageUnit,
    allowedUnits,
    presets = [],
    offValue,
    offLabel,
    commitOnly,
    onValidityChange,
    ariaLabel,
    id,
    placeholder,
    disabled = false,
    className,
  } = props;
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const editingRef = useRef(false);
  const setAutoSaveInvalid = useContext(AutoSaveValidationContext);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);

  useEffect(() => () => setAutoSaveInvalid?.(listboxId, false), [setAutoSaveInvalid, listboxId]);

  useEffect(() => () => onValidityChange?.(true), [onValidityChange]);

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
    const items: { key: string; label: string; value: number | null }[] = [];
    if (offValue !== undefined && offLabel) {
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

  const close = useCallback(() => setOpen(false), []);
  useOptionList(rootRef, listRef, open && !disabled, close, listboxId, activeIndex);
  const parse = (text: string) => parseDurationText(text, props);
  const validate = (valid: boolean) => {
    setInvalid(!valid);
    setAutoSaveInvalid?.(listboxId, !valid);
    onValidityChange?.(valid);
  };
  const publish = (next: number | null) => {
    if (next === value) return;
    if (next !== null) props.onChange(next);
    else if (props.offValue === null) props.onChange(null);
  };
  const finish = (next: number | null) => {
    editingRef.current = false;
    setOpen(false);
    setEditing(false);
    validate(true);
    publish(next);
  };
  const commitDraft = () => {
    const parsed = parse(draft);
    if (parsed.kind === 'invalid') {
      validate(false);
      return false;
    }
    finish(parsed.value);
    return true;
  };
  const examples = options.filter((item) => item.key !== 'off' && item.value !== 0).slice(0, 2);
  const hint = examples.length ? `如 ${examples.map((item) => item.label).join('、')}` : offLabel;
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
        placeholder={placeholder ?? hint}
        aria-activedescendant={open && activeIndex >= 0 ? `${listboxId}-${activeIndex}` : undefined}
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
          const parsed = parse(next);
          validate(parsed.kind !== 'invalid');
          if (!commitOnly && parsed.kind !== 'invalid') publish(parsed.value);
        }}
        onBlur={() => {
          if (!editingRef.current) return;
          if (value === undefined && !draft && !invalid) {
            editingRef.current = false;
            setEditing(false);
            return;
          }
          if (!commitDraft() && !onValidityChange && !setAutoSaveInvalid) {
            editingRef.current = false;
            setEditing(false);
            validate(true);
          }
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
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
              event.stopPropagation();
              event.preventDefault();
              setOpen(false);
            } else {
              editingRef.current = false;
              setEditing(false);
              setDraft(formattedValue);
              validate(true);
              inputRef.current?.blur();
            }
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            if (open && activeIndex >= 0 && options[activeIndex]) {
              finish(options[activeIndex].value);
            } else {
              if (commitDraft()) {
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
            inputRef.current?.focus();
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
      {open && hasMenu && !disabled ? (
        <ul
          ref={listRef}
          popover="manual"
          data-weq-escape-surface=""
          data-search-keep-open="true"
          id={listboxId}
          role="listbox"
          className="weq-duration-menu"
          aria-label={ariaLabel}
        >
          {options.map((option, index) => {
            const selected = value === option.value;
            return (
              <li
                key={option.key}
                id={`${listboxId}-${index}`}
                role="option"
                aria-selected={selected}
                className={`weq-duration-option${selected ? ' is-selected' : ''}${index === activeIndex ? ' is-active' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  finish(option.value);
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
