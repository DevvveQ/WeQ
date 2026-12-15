import { useEffect, useState } from 'react';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import { client } from '../../trpc/client';

type Page = Awaited<ReturnType<typeof client.account.regexMessages.query>>;
type Hit = Page['hits'][number];
type Kind = Hit['kind'];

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
  label: (id: string) => string;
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
            if (!result.cursor || result.hits.length) break;
            if (result.cursor === cursor) throw new Error('搜索进度未推进');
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
  return (
    <section>
      <div className="weq-regex-caption" role="status">
        {kind === 'group' ? '群聊' : '私聊'} ·{' '}
        {error || (loading ? '正在搜索…' : page?.cursor ? `已查 ${page.scanned} 条` : '搜索完成')}
        {page && ` · ${page.hits.length} 条匹配`}
      </div>
      {page?.hits.map((hit) => (
        <button
          key={JSON.stringify([hit.conv, hit.msgId])}
          type="button"
          data-search-hit-key={kind + hit.msgId}
          className="weq-regex-row"
          onClick={() => open(hit)}
        >
          <strong>
            {label(hit.conv)} · {new Date(hit.sendTime * 1000).toLocaleString()}
          </strong>
          <span>
            {hit.before}
            <mark>{hit.matched}</mark>
            {hit.after}
          </span>
        </button>
      ))}
      {!loading && !error && page?.cursor && (
        <button
          type="button"
          className="weq-set-btn weq-set-btn-sm"
          onClick={() => setBefore(page.cursor!)}
        >
          继续搜索{kind === 'group' ? '群聊' : '私聊'}
        </button>
      )}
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
  label: (id: string) => string;
  open: (hit: Hit) => void;
}) {
  let hint = !binding
    ? '请先打开账号'
    : !pattern
      ? '输入正则表达式，例如 订单\\d+。搜索本机 QQ 私聊和群聊的文字索引，忽略大小写。'
      : '';
  if (pattern.length > 256) hint = '正则表达式最多 256 个字符';
  else if (pattern)
    try {
      new RegExp(pattern, 'iu');
    } catch {
      hint = '正则表达式无效，请检查括号、转义和量词';
    }
  return (
    <div className="weq-search-dropdown weq-regex-results">
      {hint || !binding ? (
        <div role="status" className="weq-regex-caption">
          {hint}
        </div>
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
            label={label}
            open={open}
            binding={binding}
          />
        ))
      )}
    </div>
  );
}
