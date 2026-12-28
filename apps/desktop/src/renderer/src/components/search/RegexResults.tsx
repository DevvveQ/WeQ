import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { RefreshCw, Regex, SearchX } from 'lucide-react';
import { validateMessageRegexPattern } from '@weq/service/regex-search-pattern';
import { formatListTimestamp, unixDate } from '@weq/time';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import { resolveAvatar } from '../../lib/avatarResolver';
import { client } from '../../trpc/client';
import { EmptyState } from '../EmptyState';
import { AutoPageSentinel } from '../AutoPageSentinel';
import { SearchAvatar } from './SearchResultCard';
import { groupAvatarSrc } from './SearchResultCard.shared';
import { SearchListSkeleton } from './SearchSkeleton';
import '../../styles/search-more.css';

type Page = Awaited<ReturnType<typeof client.account.regexMessages.query>>;
type Hit = Page['hits'][number];
type Kind = Hit['kind'];

export interface RegexSearchSnapshot {
  key: string;
  pages: Partial<Record<Kind, Page>>;
  scrollTop: number;
  focusKey: string | null;
}

function formatHitTime(sendTime: number): string {
  const date = unixDate(sendTime);
  return date && date.getTime() > 0 ? formatListTimestamp(date) : '';
}

/** 按来源分别保存游标，少量命中不必等另一个大库扫描结束。 */
function Matches({
  pattern,
  binding,
  kind,
  label,
  open,
  initialPage,
  onPageChange,
}: {
  pattern: string;
  binding: QQWriteBinding;
  kind: Kind;
  label: (id: string, kind: Kind) => string;
  open: (hit: Hit, focusKey: string) => void;
  initialPage?: Page;
  onPageChange?: (kind: Kind, page: Page) => void;
}) {
  const [page, setPage] = useState<Page | undefined>(initialPage);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(!initialPage);
  const [before, setBefore] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const initialPageRef = useRef(initialPage);
  const progressRef = useRef<{ cursor: string | undefined; hasFailedRound: boolean }>({
    cursor: undefined,
    hasFailedRound: false,
  });
  const { expectedAccountUin, expectedAccountConfigId } = binding;

  useEffect(() => {
    if (page) onPageChange?.(kind, page);
  }, [kind, page, onPageChange]);

  useEffect(() => {
    if (initialPageRef.current && before === undefined && attempt === 0) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setLoading(true);
    const startCursor = progressRef.current.hasFailedRound ? progressRef.current.cursor : before;
    progressRef.current.hasFailedRound = false;
    const timer = window.setTimeout(
      async () => {
        let cursor = startCursor;
        try {
          for (let round = 0; round < 6; round++) {
            const result = await client.account.regexMessages.query(
              { pattern, kind, before: cursor, expectedAccountUin, expectedAccountConfigId },
              { signal },
            );
            if (signal.aborted) return;
            setPage((last) => ({
              cursor: result.cursor,
              scanned: (last?.scanned ?? 0) + result.scanned,
              hits: [...(last?.hits ?? []), ...result.hits],
            }));
            if (result.cursor && result.cursor === cursor) throw new Error('搜索进度未推进');
            progressRef.current.cursor = result.cursor ?? undefined;
            if (!result.cursor || result.hits.length) break;
            cursor = result.cursor;
          }
        } catch (e) {
          if (!signal.aborted) {
            progressRef.current.cursor = cursor;
            progressRef.current.hasFailedRound = true;
            setError(e instanceof Error ? e.message : '搜索失败');
          }
        } finally {
          if (!signal.aborted) setLoading(false);
        }
      },
      before || attempt > 0 ? 0 : 320,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [pattern, kind, before, attempt, expectedAccountUin, expectedAccountConfigId]);

  const sectionLabel = kind === 'group' ? '群聊' : '私聊';
  const statusText = error
    ? error
    : loading
      ? '正在搜索…'
      : page?.cursor
        ? `已查 ${page.scanned} 条`
        : '搜索完成';

  return (
    <section className="weq-search-section">
      <div className="weq-search-section-head weq-regex-section-head" role="status">
        <span>{sectionLabel}</span>
        <span className="weq-regex-status">
          {statusText}
          {page ? `，${page.hits.length} 条匹配` : ''}
        </span>
      </div>
      {error ? (
        <div className="weq-search-failure" role="status">
          <span>{error}</span>
          <button
            type="button"
            title={`重试${sectionLabel}正则搜索`}
            aria-label={`重试${sectionLabel}正则搜索`}
            onClick={() => setAttempt((value) => value + 1)}
          >
            <RefreshCw size={14} aria-hidden />
          </button>
        </div>
      ) : null}
      {loading && !page?.hits.length ? (
        <SearchListSkeleton rows={2} />
      ) : !loading && !error && page && !page.hits.length && !page.cursor ? (
        <EmptyState
          variant="compact"
          icon={<SearchX size={16} aria-hidden />}
          title={`未找到匹配的${sectionLabel}消息`}
        />
      ) : null}
      {page?.hits.map((hit) => {
        const displayName = hit.convName || label(hit.conv, kind);
        const avatarUrl =
          kind === 'group'
            ? groupAvatarSrc(hit.conv)
            : resolveAvatar({ uin: hit.convUin, profileAvatarUrl: hit.convAvatar });
        const focusKey = `${kind}:${hit.conv}:${hit.msgId}`;
        return (
          <button
            key={JSON.stringify([hit.conv, hit.msgId])}
            type="button"
            role="option"
            data-search-hit-key={focusKey}
            className="weq-search-row weq-regex-row"
            onClick={() => open(hit, focusKey)}
          >
            <SearchAvatar url={avatarUrl} group={kind === 'group'} />
            <span className="weq-search-text">
              <span className="weq-search-row-top">
                <span className="weq-search-name" data-privacy-sensitive>
                  {displayName}
                </span>
                <span
                  className="weq-regex-time"
                  title={hit.sendTime ? new Date(hit.sendTime * 1000).toLocaleString() : undefined}
                >
                  {formatHitTime(hit.sendTime)}
                </span>
              </span>
              <span className="weq-search-snippet">
                {hit.before}
                <mark className="weq-search-hl">{hit.matched}</mark>
                {hit.after}
              </span>
            </span>
          </button>
        );
      })}
      {page?.cursor && page.hits.length > 0 ? (
        <AutoPageSentinel
          hasMore
          loading={loading}
          error={Boolean(error)}
          loadingText="正在搜索…"
          onLoad={() => setBefore(page.cursor!)}
          resetKey={page.cursor}
        />
      ) : !loading && !error && page?.cursor ? (
        <div className="weq-regex-more">
          <button
            type="button"
            className="weq-set-btn weq-set-btn-sm"
            onClick={() => setBefore(page.cursor!)}
          >
            继续搜索{sectionLabel}
          </button>
        </div>
      ) : null}
    </section>
  );
}

export function RegexResults({
  pattern,
  binding,
  label,
  open,
  initialSnapshot,
  onNavigate,
}: {
  pattern: string;
  binding?: QQWriteBinding;
  label: (id: string, kind?: Kind) => string;
  open: (hit: Hit, snapshot?: RegexSearchSnapshot) => void;
  initialSnapshot?: RegexSearchSnapshot | null;
  onNavigate?: (snapshot: RegexSearchSnapshot) => void;
}) {
  const validation = pattern ? validateMessageRegexPattern(pattern) : null;
  const invalidHint = validation && !validation.ok ? validation.error : '';
  const rootRef = useRef<HTMLDivElement>(null);
  const key = JSON.stringify([
    binding?.expectedAccountUin,
    binding?.expectedAccountConfigId,
    pattern,
  ]);
  // 仅在首次挂载时读取快照，避免父组件重渲染或传入新引用时重置页缓存或抢焦点。
  const initialSnapshotRef = useRef(initialSnapshot);
  const snapshot = initialSnapshotRef.current?.key === key ? initialSnapshotRef.current : null;
  const pagesRef = useRef<Partial<Record<Kind, Page>>>(snapshot?.pages ?? {});
  const restoredOnceRef = useRef(false);
  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node || !snapshot || restoredOnceRef.current) return;
    restoredOnceRef.current = true;
    if (snapshot.focusKey) {
      const target = [...node.querySelectorAll<HTMLButtonElement>('[data-search-hit-key]')].find(
        (item) => item.dataset.searchHitKey === snapshot.focusKey,
      );
      target?.focus({ preventScroll: true });
    }
    node.scrollTop = snapshot.scrollTop;
  }, [snapshot]);
  const handlePageChange = useRef((kind: Kind, page: Page) => {
    pagesRef.current = { ...pagesRef.current, [kind]: page };
  }).current;

  return (
    <div ref={rootRef} className="weq-search-dropdown weq-regex-results">
      {!binding ? (
        <EmptyState
          variant="compact"
          role="status"
          icon={<Regex size={18} aria-hidden />}
          title="请先打开账号"
        />
      ) : !pattern ? (
        <EmptyState
          variant="compact"
          role="status"
          icon={<Regex size={18} aria-hidden />}
          title="正则搜索聊天记录"
          body="输入正则表达式，例如 订单\d+。搜索本机 QQ 私聊和群聊的文字索引，忽略大小写。"
        />
      ) : invalidHint ? (
        <EmptyState
          variant="compact"
          role="status"
          icon={<SearchX size={18} aria-hidden />}
          title={invalidHint}
        />
      ) : (
        <div role="listbox" aria-label="正则搜索结果">
          {(['c2c', 'group'] as const).map((kind) => (
            <Matches
              key={JSON.stringify([key, kind])}
              kind={kind}
              pattern={pattern}
              label={(id, hitKind) => label(id, hitKind)}
              initialPage={snapshot?.pages[kind]}
              onPageChange={handlePageChange}
              open={(hit, focusKey) => {
                const next: RegexSearchSnapshot = {
                  key,
                  pages: { ...pagesRef.current },
                  scrollTop: rootRef.current?.scrollTop ?? 0,
                  focusKey,
                };
                onNavigate?.(next);
                open(hit, next);
              }}
              binding={binding}
            />
          ))}
        </div>
      )}
    </div>
  );
}
