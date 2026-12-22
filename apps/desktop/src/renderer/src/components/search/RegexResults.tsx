import { useEffect, useState } from 'react';
import { Regex, SearchX } from 'lucide-react';
import { validateMessageRegexPattern } from '@weq/service/regex-search-pattern';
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

function formatHitTime(sendTime: number): string {
  if (!sendTime) return '';
  return new Date(sendTime * 1000).toLocaleString();
}

/** 按来源分别保存游标，少量命中不必等另一个大库扫描结束。 */
function Matches({
  pattern,
  binding,
  kind,
  label,
  open,
}: {
  pattern: string;
  binding: QQWriteBinding;
  kind: Kind;
  label: (id: string, kind: Kind) => string;
  open: (hit: Hit) => void;
}) {
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [before, setBefore] = useState<string>();
  const { expectedAccountUin, expectedAccountConfigId } = binding;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    const timer = window.setTimeout(
      async () => {
        let cursor = before;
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
            if (!result.cursor || result.hits.length) break;
            cursor = result.cursor;
          }
        } catch (e) {
          if (!signal.aborted) setError(e instanceof Error ? e.message : '搜索失败');
        } finally {
          if (!signal.aborted) setLoading(false);
        }
      },
      before ? 0 : 320,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [pattern, kind, before, expectedAccountUin, expectedAccountConfigId]);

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
          {page ? ` · ${page.hits.length} 条匹配` : ''}
        </span>
      </div>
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
        return (
          <button
            key={JSON.stringify([hit.conv, hit.msgId])}
            type="button"
            data-search-hit-key={kind + hit.msgId}
            className="weq-search-row weq-regex-row"
            onClick={() => open(hit)}
          >
            <SearchAvatar url={avatarUrl} group={kind === 'group'} />
            <span className="weq-search-text">
              <span className="weq-search-row-top">
                <span className="weq-search-name" data-privacy-sensitive>
                  {displayName}
                </span>
                <span className="weq-regex-time">{formatHitTime(hit.sendTime)}</span>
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
}: {
  pattern: string;
  binding?: QQWriteBinding;
  label: (id: string, kind?: Kind) => string;
  open: (hit: Hit) => void;
}) {
  const validation = pattern ? validateMessageRegexPattern(pattern) : null;
  const invalidHint = validation && !validation.ok ? validation.error : '';

  return (
    <div className="weq-search-dropdown weq-regex-results">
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
        (['c2c', 'group'] as const).map((kind) => (
          <Matches
            key={JSON.stringify([
              binding.expectedAccountUin,
              binding.expectedAccountConfigId,
              pattern,
              kind,
            ])}
            kind={kind}
            pattern={pattern}
            label={(id, hitKind) => label(id, hitKind)}
            open={open}
            binding={binding}
          />
        ))
      )}
    </div>
  );
}
