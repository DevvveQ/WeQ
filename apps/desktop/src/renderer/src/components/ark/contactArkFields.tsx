import {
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
import { cn } from '../../im-template/template/classNames';
import {
  checkArkJson,
  type ArkContactEntry,
  type ArkContactSource,
} from '../../im-template/template/arkCards';
import { QqArk } from './QqArk';

const CONTACT_LIST_PAGE_SIZE = 50;
const ARK_CONTACT_NAME_COLLATOR = new Intl.Collator('zh-CN', { numeric: true });

/** 按最近会话顺序优先，其余按中文名称（含数字自然序）和号码稳定排序。 */
export function sortArkContacts(
  entries: readonly ArkContactEntry[],
  recentOrder?: ReadonlyMap<string, number>,
): ArkContactEntry[] {
  return entries.slice().sort((a, b) => {
    const rankA = recentOrder?.get(a.id);
    const rankB = recentOrder?.get(b.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return ARK_CONTACT_NAME_COLLATOR.compare(a.name, b.name) || a.id.localeCompare(b.id);
  });
}

/** 纯数字 QQ 号 / 群号校验（正整数）。 */
export function parsePositiveInt(value: string): number | null {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const num = Number(text);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/** 预览能不能画：`QqArk` 只认「合法 JSON 且带 meta」的卡片，其余返回 null。 */
export function previewableArk(arkData: string | null): string | null {
  if (!arkData) return null;
  const check = checkArkJson(arkData);
  if (!check.ok) return null;
  try {
    const parsed = JSON.parse(check.pretty) as { meta?: unknown };
    const meta = parsed?.meta;
    return meta && typeof meta === 'object' && Object.keys(meta).length > 0 ? check.pretty : null;
  } catch {
    return null;
  }
}

/**
 * 卡片预览 —— 直接调渲染器本体（`QqArk`）画，整块禁用指针事件避免误触跳转。
 */
export function ArkPreview({ arkData, compact }: { arkData: string | null; compact?: boolean }) {
  const preview = previewableArk(arkData);
  return (
    <div className={cn('ark-preview', compact && 'is-compact')} aria-live="polite">
      {preview ? (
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
  value,
  onChange,
  disabled,
}: {
  entries: readonly ArkContactEntry[];
  icon: typeof UserPlus;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const tabActive = useTabActive();
  const ownerDocument = useRenderDocument();
  const viewport = ownerDocument.defaultView ?? window;
  const [query, setQuery] = useState(value);
  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    if (!value) setQuery('');
  }
  const deferredQuery = useDeferredValue(query);
  const [open, setOpen] = useState(false);
  const [visibleCount, setVisibleCount] = useState(CONTACT_LIST_PAGE_SIZE);
  const [prevListKey, setPrevListKey] = useState<{
    entries: readonly ArkContactEntry[];
    query: string;
    open: boolean;
  }>({ entries, query, open });
  if (prevListKey.entries !== entries || prevListKey.query !== query || prevListKey.open !== open) {
    setPrevListKey({ entries, query, open });
    if (visibleCount !== CONTACT_LIST_PAGE_SIZE) setVisibleCount(CONTACT_LIST_PAGE_SIZE);
  }
  const inputRef = useRef<HTMLSpanElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const layer = useOverlayLayer(tabActive && open, 'menu');
  const [anchor, setAnchor] = useState<{
    top: number;
    left: number;
    width: number;
    flip: boolean;
  } | null>(null);

  const picked = useMemo(
    () => entries.find((entry) => entry.id === value) ?? null,
    [entries, value],
  );

  const allResults = useMemo(() => {
    if (!tabActive || !open) return [];
    return filterByName(
      entries as ArkContactEntry[],
      query,
      (entry) => [entry.name, entry.originalName],
      (entry, needle) =>
        entry.id.includes(needle) || Boolean(entry.sub?.toLowerCase().includes(needle)),
      query === deferredQuery,
    );
  }, [entries, tabActive, open, query, deferredQuery]);

  const results = useMemo(() => allResults.slice(0, visibleCount), [allResults, visibleCount]);

  useSurfaceEscapeDismissal(
    listRef,
    () => setOpen(false),
    tabActive && open && results.length > 0 && Boolean(anchor),
  );

  useLayoutEffect(() => {
    if (!tabActive) return;
    if (!open) {
      setAnchor(null);
      return;
    }
    const place = (): void => {
      const node = inputRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      const spaceBelow = viewport.innerHeight - rect.bottom;
      const flip = spaceBelow < 232 && rect.top > spaceBelow;
      setAnchor({
        top: flip ? rect.top - 4 : rect.bottom + 4,
        left: rect.left,
        width: rect.width,
        flip,
      });
    };
    place();
    viewport.addEventListener('resize', place);
    viewport.addEventListener('scroll', place, true);
    return () => {
      viewport.removeEventListener('resize', place);
      viewport.removeEventListener('scroll', place, true);
    };
  }, [tabActive, open, viewport]);

  const listVisible = Boolean(tabActive && open && anchor && results.length > 0);
  useSurfaceRemovalFade(listRef, { enabled: listVisible });

  function handleType(text: string): void {
    setQuery(text);
    setOpen(true);
    if (listRef.current) listRef.current.scrollTop = 0;
    const trimmed = text.trim();
    if (/^\d+$/.test(trimmed)) onChange(trimmed);
    else if (value) onChange('');
  }

  function handleListScroll(): void {
    const node = listRef.current;
    if (!node || visibleCount >= allResults.length) return;
    if (node.scrollTop + node.clientHeight < node.scrollHeight - 48) return;
    setVisibleCount((prev) => Math.min(allResults.length, prev + CONTACT_LIST_PAGE_SIZE));
  }

  function pick(entry: ArkContactEntry): void {
    onChange(entry.id);
    setQuery(entry.name);
    setOpen(false);
  }

  function clear(): void {
    onChange('');
    setQuery('');
    if (listRef.current) listRef.current.scrollTop = 0;
    setOpen(false);
  }

  return (
    <div className={cn('ark-contact')}>
      <span className={cn('link-card-input')} ref={inputRef}>
        <Icon size={14} strokeWidth={1.9} />
        <input
          type="text"
          value={query}
          placeholder={placeholder}
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => handleType(event.target.value)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
        />
        {entries.length > 0 ? <Search size={13} strokeWidth={2} aria-hidden /> : null}
        {value || query ? (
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
                ...(layer === undefined ? {} : { zIndex: layer }),
                ...(anchor.flip ? { transform: 'translateY(-100%)' } : {}),
              }}
            >
              {results.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={entry.id === value}
                    className={cn('ark-contact-row', entry.id === value && 'active')}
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
