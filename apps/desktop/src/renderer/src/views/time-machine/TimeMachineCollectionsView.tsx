import { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  FileText,
  Film,
  Image as ImageIcon,
  Link2,
  Loader2,
  MapPin,
  Music,
  Search,
} from 'lucide-react';
import { formatDateTime, unixDate } from '@weq/time';
import { EmptyState } from '../../components/EmptyState';
import { asOfSecToClock, useTimeMachineStore } from '../../state/timeMachine';
import { fetchTimeMachineCollectionsAsOf } from './timeMachineApi';
import { useDebouncedAsOfSec } from './useDebouncedAsOfSec';
import type {
  TimeMachineAccountBinding,
  TimeMachineCollectionItem,
  TimeMachineCollectionsResult,
} from './types';

const KIND_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'text', label: '文本' },
  { id: 'link', label: '链接' },
  { id: 'gallery', label: '图片' },
  { id: 'file', label: '文件' },
  { id: 'media', label: '音视频' },
  { id: 'location', label: '位置' },
] as const;

type KindFilterId = (typeof KIND_FILTERS)[number]['id'];

function matchesKindFilter(item: TimeMachineCollectionItem, filter: KindFilterId): boolean {
  if (filter === 'all') return true;
  if (filter === 'media') return item.kind === 'audio' || item.kind === 'video';
  if (filter === 'link') return item.kind === 'link' || item.kind === 'richMedia';
  return item.kind === filter;
}

function collectionKindMeta(kind: string): { label: string; icon: typeof Bookmark } {
  switch (kind) {
    case 'link':
    case 'richMedia':
      return { label: '链接', icon: Link2 };
    case 'gallery':
      return { label: '图片', icon: ImageIcon };
    case 'file':
      return { label: '文件', icon: FileText };
    case 'video':
      return { label: '视频', icon: Film };
    case 'audio':
      return { label: '语音', icon: Music };
    case 'location':
      return { label: '位置', icon: MapPin };
    default:
      return { label: '笔记', icon: Bookmark };
  }
}

export interface TimeMachineCollectionsViewProps {
  binding?: TimeMachineAccountBinding | null;
}

/**
 * 时光机「收藏」视图：
 * 严格展示 `collectTime / createTime <= asOfSec` 的本地收藏快照（只读，无增删改操作）。
 */
export function TimeMachineCollectionsView({ binding }: TimeMachineCollectionsViewProps) {
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const asOfSec = useTimeMachineStore((s) => s.asOfSec);
  const playing = useTimeMachineStore((s) => s.playing);
  const debouncedAsOfSec = useDebouncedAsOfSec(targetDateKey, asOfSec, playing);

  const [result, setResult] = useState<TimeMachineCollectionsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilterId>('all');

  const clock = useMemo(() => asOfSecToClock(targetDateKey, asOfSec), [targetDateKey, asOfSec]);
  const expectedAccountUin = binding?.expectedAccountUin;
  const expectedAccountConfigId = binding?.expectedAccountConfigId;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchTimeMachineCollectionsAsOf({
      asOfSec: debouncedAsOfSec,
      limit: 120,
      expectedAccountUin,
      expectedAccountConfigId,
    })
      .then((res) => {
        if (!cancelled) setResult(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '读取历史收藏失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedAsOfSec, expectedAccountUin, expectedAccountConfigId]);

  const filteredItems = useMemo(() => {
    const items = result?.items ?? [];
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (!matchesKindFilter(item, kindFilter)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.previewText.toLowerCase().includes(q) ||
        item.text.toLowerCase().includes(q) ||
        item.authorName.toLowerCase().includes(q) ||
        item.groupName.toLowerCase().includes(q)
      );
    });
  }, [result, query, kindFilter]);

  return (
    <section className="weq-tm-page" aria-label="时光机收藏快照">
      <div className="weq-tm-page-inner">
        <header className="weq-tm-page-header">
          <div>
            <h1 className="weq-tm-page-title">当时的收藏</h1>
            <p className="weq-tm-page-sub">
              截至 {targetDateKey} {clock.hhmm} 存在于本地的收藏条目（共 {result?.total ?? 0} 条 ·
              只读）
            </p>
          </div>
          <div className="weq-tm-search-box weq-tm-page-search">
            <Search size={14} aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索收藏正文、标题或来源…"
              aria-label="搜索收藏"
            />
          </div>
        </header>

        <div className="weq-tm-filter-bar" role="tablist" aria-label="收藏类型筛选">
          {KIND_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={kindFilter === f.id}
              className={`weq-tm-filter-chip${kindFilter === f.id ? ' is-active' : ''}`}
              onClick={() => setKindFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>

        {loading && !result ? (
          <div className="weq-tm-loading-block">
            <Loader2 size={18} className="weq-tm-spin" aria-hidden />
            <span>正在读取截至 {targetDateKey} 的本地收藏…</span>
          </div>
        ) : error ? (
          <EmptyState
            icon={<Bookmark size={28} aria-hidden />}
            title="收藏快照读取失败"
            body={error}
          />
        ) : result && !result.available ? (
          <EmptyState
            icon={<Bookmark size={28} aria-hidden />}
            title="本地未检测到收藏数据库"
            body="当前账号尚未在本地同步 QQ 收藏记录（collection.db）。"
          />
        ) : filteredItems.length === 0 ? (
          <EmptyState
            icon={<Bookmark size={28} aria-hidden />}
            title={query || kindFilter !== 'all' ? '没有符合条件的收藏' : '该时刻之前暂无收藏'}
            body={
              query || kindFilter !== 'all'
                ? '试试放宽筛选条件或清空搜索关键词。'
                : `截至 ${targetDateKey} ${clock.hhmm}，本地收藏库中还没有记录。`
            }
          />
        ) : (
          <div className="weq-tm-card-grid">
            {filteredItems.map((item) => {
              const meta = collectionKindMeta(item.kind);
              const Icon = meta.icon;
              const timeStr =
                item.effectiveTimeSec > 0
                  ? formatDateTime(unixDate(item.effectiveTimeSec), 'minute')
                  : '';
              const displayTitle =
                item.title ||
                item.link?.title ||
                item.richMedia?.title ||
                item.file?.name ||
                item.video?.title ||
                item.location?.name ||
                '';
              const displayBody =
                item.previewText ||
                item.text ||
                item.link?.brief ||
                item.richMedia?.brief ||
                item.location?.address ||
                item.audio?.stt ||
                '';
              return (
                <article key={item.cid} className="weq-tm-collection-card">
                  <div className="weq-tm-collection-head">
                    <span className="weq-tm-kind-chip">
                      <Icon size={12} aria-hidden />
                      <span>{meta.label}</span>
                    </span>
                    <time className="weq-tm-card-time">{timeStr}</time>
                  </div>
                  {displayTitle ? (
                    <h3 className="weq-tm-collection-title">{displayTitle}</h3>
                  ) : null}
                  {displayBody ? <p className="weq-tm-collection-body">{displayBody}</p> : null}
                  {item.link?.url ? (
                    <span className="weq-tm-collection-url" title={item.link.url}>
                      {item.link.publisher || item.link.url}
                    </span>
                  ) : null}
                  <footer className="weq-tm-collection-foot">
                    <span>
                      {[item.authorName, item.groupName].filter(Boolean).join(' · ') || '个人收藏'}
                    </span>
                  </footer>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
