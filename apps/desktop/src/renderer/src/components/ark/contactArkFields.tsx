import {
  useCallback,
  useDeferredValue,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Search, Sparkles, UserPlus, Users, X } from 'lucide-react';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { useTabActive } from '../RetainedTabs.shared';
import { useOverlayLayer } from '../../lib/overlayStack';
import { useSurfaceEscapeDismissal } from '../../lib/surfaceEscape';
import { filterByName } from '../../lib/nameSearch';
import { useRenderDocument } from '../../lib/renderDocument';
import { observeVisibleViewport, visibleViewport } from '../../lib/visibleViewport';
import { cn } from '../../im-template/template/classNames';
import type { ArkContactEntry, ArkContactSource } from '../../im-template/template/arkCards';
import { previewableArk } from './contactArkFields.shared';
import { QqArk } from './QqArk';

const CONTACT_LIST_PAGE_SIZE = 50;

/**
 * 卡片预览 —— 直接调渲染器本体（`QqArk`）画，整块禁用指针事件避免误触跳转。
 */
export function ArkPreview({
  arkData,
  compact,
  loading,
}: {
  arkData: string | null;
  compact?: boolean;
  loading?: boolean;
}) {
  const preview = previewableArk(arkData);
  return (
    <div
      className={cn('ark-preview', compact && 'is-compact')}
      aria-live="polite"
      aria-busy={loading || undefined}
    >
      {loading ? (
        <div className={cn('ark-preview-skeleton')} role="status" aria-label="正在获取网页预览">
          <div className={cn('ark-preview-skeleton-main')}>
            <span className={cn('skel-block', 'ark-preview-skeleton-title')} />
            <span className={cn('skel-block', 'ark-preview-skeleton-line')} />
            <span className={cn('skel-block', 'ark-preview-skeleton-line', 'is-short')} />
          </div>
          <span className={cn('skel-block', 'ark-preview-skeleton-thumb')} />
        </div>
      ) : preview ? (
        <div className={cn('ark-preview-stage')}>
          <QqArk arkData={preview} />
        </div>
      ) : (
        <div className={cn('ark-preview-empty')} aria-hidden>
          <Sparkles size={16} strokeWidth={1.7} />
        </div>
      )}
    </div>
  );
}

/** 字段容器：label + 内容 + 错误行。 */
export function ArkField({
  label,
  required,
  error,
  plain,
  children,
}: {
  label: string;
  required?: boolean;
  error?: string | null;
  plain?: boolean;
  children: ReactNode;
}) {
  const content = (
    <>
      <span className={cn('link-card-label')}>
        {label}
        {required ? (
          <em className={cn('ark-req')} title="必填">
            *
          </em>
        ) : null}
      </span>
      {children}
      {error ? <em className={cn('link-card-error')}>{error}</em> : null}
    </>
  );
  const className = cn('link-card-field', error && 'is-invalid');
  if (plain) return <div className={className}>{content}</div>;
  return <label className={className}>{content}</label>;
}

/**
 * 号码输入 + 「从自己的好友 / 群列表里选」的搜索下拉。
 * 支持手填纯数字与拼音/备注搜索，下拉 portal 到当前渲染文档的 body。
 */
export function ContactSearch({
  entries,
  icon: Icon,
  placeholder,
  title,
  value,
  selectedId,
  onChange,
  onPick,
  disabled,
  freeText = false,
  showPicked = true,
  pickedQuery = 'name',
  minListWidth,
}: {
  entries: readonly ArkContactEntry[];
  icon: typeof UserPlus;
  placeholder: string;
  title?: string;
  value: string;
  selectedId?: string;
  onChange: (next: string) => void;
  onPick?: (entry: ArkContactEntry) => void;
  disabled?: boolean;
  freeText?: boolean;
  showPicked?: boolean;
  pickedQuery?: 'name' | 'id';
  minListWidth?: number;
}) {
  const tabActive = useTabActive();
  const ownerDocument = useRenderDocument();
  const viewport = ownerDocument.defaultView ?? window;
  const [query, setQuery] = useState(value);
  const [prevValue, setPrevValue] = useState(value);
  const [expectedValue, setExpectedValue] = useState<string | null>(null);
  if (!freeText && prevValue !== value) {
    setPrevValue(value);
    if (value !== expectedValue) setQuery(value);
    setExpectedValue(null);
  }
  const inputText = freeText ? value : query;
  const deferredQuery = useDeferredValue(inputText);
  const [open, setOpen] = useState(false);
  const [visibleCount, setVisibleCount] = useState(CONTACT_LIST_PAGE_SIZE);
  const [prevListKey, setPrevListKey] = useState<{
    entries: readonly ArkContactEntry[];
    query: string;
    open: boolean;
  }>({ entries, query: inputText, open });
  if (
    prevListKey.entries !== entries ||
    prevListKey.query !== inputText ||
    prevListKey.open !== open
  ) {
    setPrevListKey({ entries, query: inputText, open });
    if (visibleCount !== CONTACT_LIST_PAGE_SIZE) setVisibleCount(CONTACT_LIST_PAGE_SIZE);
  }
  const inputRef = useRef<HTMLSpanElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const layer = useOverlayLayer(tabActive && open, 'menu');
  const [anchor, setAnchor] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
    flip: boolean;
  } | null>(null);

  const activeId = selectedId ?? value;
  const picked = useMemo(
    () => (showPicked ? (entries.find((entry) => entry.id === activeId) ?? null) : null),
    [showPicked, entries, activeId],
  );

  const allResults = useMemo(() => {
    if (!tabActive || !open) return [];
    return filterByName(
      entries as ArkContactEntry[],
      inputText,
      (entry) => [entry.name, entry.originalName],
      (entry, needle) =>
        entry.id.includes(needle) || Boolean(entry.sub?.toLowerCase().includes(needle)),
      inputText === deferredQuery,
    );
  }, [entries, tabActive, open, inputText, deferredQuery]);

  const results = useMemo(() => allResults.slice(0, visibleCount), [allResults, visibleCount]);

  useSurfaceEscapeDismissal(
    listRef,
    () => setOpen(false),
    tabActive && open && results.length > 0 && Boolean(anchor),
  );

  const place = useCallback((): void => {
    const node = inputRef.current;
    if (!node) return;
    const margin = 8;
    const gap = 4;
    const vp = visibleViewport(viewport);
    const rect = node.getBoundingClientRect();
    const clampedBottom = Math.max(
      vp.top + margin,
      Math.min(rect.bottom, vp.top + vp.height - margin),
    );
    const clampedTop = Math.max(vp.top + margin, Math.min(rect.top, vp.top + vp.height - margin));
    const spaceBelow = Math.max(0, vp.top + vp.height - clampedBottom - gap - margin);
    const spaceAbove = Math.max(0, clampedTop - vp.top - gap - margin);
    const list = listRef.current;
    const desiredHeight = Math.min(216, list?.scrollHeight || 216);
    const flip = spaceBelow < desiredHeight && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      1,
      Math.min(216, vp.height - margin * 2, flip ? spaceAbove : spaceBelow),
    );
    const width = minListWidth
      ? Math.min(Math.max(rect.width, minListWidth), Math.max(1, vp.width - margin * 2))
      : Math.min(rect.width, Math.max(1, vp.width - margin * 2));
    const left = Math.max(
      vp.left + margin,
      Math.min(rect.left, vp.left + vp.width - width - margin),
    );
    const rawTop = flip ? clampedTop - gap : clampedBottom + gap;
    const top = Math.max(vp.top + margin, Math.min(rawTop, vp.top + vp.height - margin));
    setAnchor((prev) =>
      prev &&
      prev.top === top &&
      prev.left === left &&
      prev.width === width &&
      prev.maxHeight === maxHeight &&
      prev.flip === flip
        ? prev
        : { top, left, width, maxHeight, flip },
    );
  }, [viewport, minListWidth]);

  useLayoutEffect(() => {
    if (!tabActive) return;
    if (!open) {
      setAnchor(null);
      return;
    }
    place();
    const onScroll = (event: Event): void => {
      if (event.target !== listRef.current) place();
    };
    viewport.addEventListener('scroll', onScroll, true);
    const stopViewport = observeVisibleViewport(viewport, place);
    return () => {
      viewport.removeEventListener('scroll', onScroll, true);
      stopViewport();
    };
  }, [tabActive, open, viewport, place]);

  const listVisible = Boolean(tabActive && open && anchor && results.length > 0);
  useSurfaceRemovalFade(listRef, { enabled: listVisible });

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!listVisible || !list || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(list);
    return () => observer.disconnect();
  }, [listVisible, place]);

  function handleType(text: string): void {
    setOpen(true);
    if (listRef.current) listRef.current.scrollTop = 0;
    if (freeText) {
      onChange(text);
      return;
    }
    setQuery(text);
    const trimmed = text.trim();
    if (/^\d+$/.test(trimmed)) {
      setExpectedValue(trimmed !== value ? trimmed : null);
      onChange(trimmed);
    } else if (value) {
      setExpectedValue('');
      onChange('');
    }
  }

  function handleListScroll(): void {
    const node = listRef.current;
    if (!node || visibleCount >= allResults.length) return;
    if (node.scrollTop + node.clientHeight < node.scrollHeight - 48) return;
    setVisibleCount((prev) => Math.min(allResults.length, prev + CONTACT_LIST_PAGE_SIZE));
  }

  function pick(entry: ArkContactEntry): void {
    if (!freeText) {
      setQuery(pickedQuery === 'id' ? entry.id : entry.name);
      setExpectedValue(entry.id !== value ? entry.id : null);
    }
    if (onPick) onPick(entry);
    else onChange(entry.id);
    setOpen(false);
  }

  function clear(): void {
    if (!freeText) {
      setQuery('');
      setExpectedValue(null);
    }
    onChange('');
    if (listRef.current) listRef.current.scrollTop = 0;
    setOpen(false);
  }

  return (
    <div className={cn('ark-contact')}>
      <span className={cn('link-card-input')} ref={inputRef}>
        <Icon size={14} strokeWidth={1.9} />
        <input
          type="text"
          value={inputText}
          placeholder={placeholder}
          title={title}
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => handleType(event.target.value)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
        />
        {entries.length > 0 ? <Search size={13} strokeWidth={2} aria-hidden /> : null}
        {value || inputText ? (
          <button
            type="button"
            className={cn('ark-contact-clear')}
            title="清空"
            aria-label="清空"
            onMouseDown={(event) => event.preventDefault()}
            onClick={clear}
          >
            <X size={12} strokeWidth={2.4} />
          </button>
        ) : null}
      </span>

      {picked ? (
        <span className={cn('ark-contact-picked')}>
          {picked.avatarUrl ? (
            <img src={picked.avatarUrl} alt="" loading="lazy" />
          ) : (
            <Icon size={12} strokeWidth={2} />
          )}
          <strong>{picked.name}</strong>
          {picked.sub ? <em>{picked.sub}</em> : null}
        </span>
      ) : null}

      {listVisible && anchor
        ? createPortal(
            <ul
              ref={listRef}
              data-weq-surface-motion="enter"
              data-weq-escape-surface
              className={cn('ark-contact-list')}
              role="listbox"
              onMouseDown={(event) => event.preventDefault()}
              onScroll={handleListScroll}
              style={{
                top: anchor.top,
                left: anchor.left,
                width: anchor.width,
                maxHeight: anchor.maxHeight,
                ...(layer === undefined ? {} : { zIndex: layer }),
                ...(anchor.flip ? { transform: 'translateY(-100%)' } : {}),
              }}
            >
              {results.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={entry.id === activeId}
                    className={cn('ark-contact-row', entry.id === activeId && 'active')}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pick(entry)}
                  >
                    {entry.avatarUrl ? (
                      <img src={entry.avatarUrl} alt="" loading="lazy" />
                    ) : (
                      <span className={cn('ark-contact-fallback')}>
                        <Icon size={12} strokeWidth={2} />
                      </span>
                    )}
                    <span className={cn('ark-contact-text')}>
                      <strong>{entry.name}</strong>
                      {entry.sub ? <em>{entry.sub}</em> : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>,
            ownerDocument.body,
          )
        : null}
    </div>
  );
}

/** 推荐好友 / 推荐群表单字段（供直达面板与 ArkSegEditor 共用）。 */
export function ContactArkFields({
  kind,
  contacts,
  contactId,
  phoneNumber,
  onContactIdChange,
  onPhoneNumberChange,
  error,
  disabled,
}: {
  kind: 'qq' | 'group';
  contacts?: ArkContactSource;
  contactId: string;
  phoneNumber?: string;
  onContactIdChange: (next: string) => void;
  onPhoneNumberChange?: (next: string) => void;
  error?: string | null;
  disabled?: boolean;
}) {
  if (kind === 'qq') {
    return (
      <>
        <ArkField label="QQ 号" required error={error}>
          <ContactSearch
            key="qq"
            icon={UserPlus}
            entries={contacts?.friends ?? []}
            value={contactId}
            placeholder="搜索好友，或直接填 QQ 号"
            disabled={disabled}
            onChange={onContactIdChange}
          />
        </ArkField>
        {onPhoneNumberChange ? (
          <ArkField label="手机号">
            <span className={cn('link-card-input')}>
              <input
                type="text"
                inputMode="tel"
                value={phoneNumber ?? ''}
                placeholder="可留空"
                spellCheck={false}
                disabled={disabled}
                onChange={(event) => onPhoneNumberChange(event.target.value)}
              />
            </span>
          </ArkField>
        ) : null}
      </>
    );
  }
  return (
    <ArkField label="群号" required error={error}>
      <ContactSearch
        key="group"
        icon={Users}
        entries={contacts?.groups ?? []}
        value={contactId}
        placeholder="搜索群名，或直接填群号"
        disabled={disabled}
        onChange={onContactIdChange}
      />
    </ArkField>
  );
}
