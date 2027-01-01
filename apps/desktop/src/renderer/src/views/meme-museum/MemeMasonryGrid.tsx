/**
 * 镇店之宝自适应高密度瀑布流：
 * - ResizeObserver 动态计算列数（移动端 2 列 → 平板 3~4 列 → 桌面宽屏 5~6 列），
 *   按估高均衡分配至各列，分页追加时保持布局稳定不抖动；
 * - 懒加载缩略图 + 优雅缺图占位 + 复用次数 / 跨群数徽章 + 快捷收藏与批量选择；
 * - IntersectionObserver 触底自动分页加载 + 显式「加载更多」按钮，避免一次塞爆 DOM。
 */

import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import { Check, Compass, Flame, Loader2, Star } from 'lucide-react';
import type { MemeItemSummary } from '@weq/service';
import { FaceEmoji } from '../../components/FaceEmoji';
import { MediaPlaceholderBody } from '../../components/MediaPlaceholder';
import { buildMemeImageUrls } from './memeMedia';
import { MEME_SUBTYPE_LABELS, formatBeijingDateShort, memeDisplayTitle } from './types';

export interface MemeMasonryGridProps {
  items: readonly MemeItemSummary[];
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  selectionMode: boolean;
  selectedKeys: ReadonlySet<string>;
  favoritingKey: string | null;
  favoritedKeys: ReadonlySet<string>;
  onSelectCard: (item: MemeItemSummary) => void;
  onToggleSelectKey: (memeKey: string) => void;
  onQuickFavorite: (item: MemeItemSummary) => void;
  onLoadMore: () => void;
}

function columnCountForWidth(width: number): number {
  if (width >= 1420) return 6;
  if (width >= 1120) return 5;
  if (width >= 860) return 4;
  if (width >= 600) return 3;
  return 2;
}

function estimatedCardHeight(item: MemeItemSummary): number {
  const ratio =
    item.width > 0 && item.height > 0 ? Math.max(0.6, Math.min(1.65, item.height / item.width)) : 1;
  return Math.round(180 * ratio) + 64;
}

function MemeCard({
  item,
  selectionMode,
  selected,
  favoriting,
  favorited,
  onOpen,
  onToggleSelect,
  onFavorite,
}: {
  item: MemeItemSummary;
  selectionMode: boolean;
  selected: boolean;
  favoriting: boolean;
  favorited: boolean;
  onOpen: () => void;
  onToggleSelect: () => void;
  onFavorite: () => void;
}): ReactElement {
  const urls = useMemo(() => buildMemeImageUrls(item, 'thumb'), [item]);
  const [urlIndex, setUrlIndex] = useState(0);
  const currentUrl = urls[urlIndex];
  const broken = item.kind !== 'superface' && !currentUrl;

  const title = memeDisplayTitle(item);
  const subtypeLabel = MEME_SUBTYPE_LABELS[item.subtype] ?? '表情';
  const ratioStyle =
    item.width > 0 && item.height > 0
      ? { aspectRatio: `${item.width} / ${Math.min(item.height, Math.round(item.width * 1.6))}` }
      : undefined;

  const handleCardClick = () => {
    if (selectionMode) {
      onToggleSelect();
    } else {
      onOpen();
    }
  };

  const handleFavClick = (e: MouseEvent) => {
    e.stopPropagation();
    onFavorite();
  };

  const handleCheckClick = (e: MouseEvent) => {
    e.stopPropagation();
    onToggleSelect();
  };

  return (
    <article
      className={`mm-card${selected ? ' is-selected' : ''}${item.spreadConvCount >= 2 ? ' is-viral' : ''}`}
      onClick={handleCardClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleCardClick();
        }
      }}
      aria-label={`${title}，出场 ${item.msgCount} 次，跨 ${item.spreadConvCount} 个会话`}
    >
      <div className="mm-card-media" style={ratioStyle}>
        {item.kind === 'superface' ? (
          <div className="mm-card-superface">
            <FaceEmoji
              element={{ faceId: item.faceId, faceText: item.label }}
              size={76}
              animated={false}
            />
          </div>
        ) : broken ? (
          <div
            className="weq-image-placeholder mm-card-placeholder"
            data-placeholder-state="offline"
          >
            <MediaPlaceholderBody
              state="offline"
              reason="static"
              label="表情"
              interactive={false}
              hint={item.archiveCode}
            />
          </div>
        ) : (
          <img
            className="mm-card-img"
            src={currentUrl}
            alt={title}
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={() => setUrlIndex((i) => i + 1)}
          />
        )}

        {/* 左上类型与动图徽章 */}
        <div className="mm-card-badges-top">
          <span className={`mm-badge${!item.isExplicit ? ' is-reused' : ''}`}>{subtypeLabel}</span>
          {item.isAnimated && <span className="mm-badge is-gif">GIF</span>}
        </div>

        {/* 右上快捷操作：选择框 & 一键收藏 */}
        <div className={`mm-card-actions-overlay${selectionMode || selected ? ' is-visible' : ''}`}>
          {selectionMode && (
            <button
              type="button"
              className={`mm-icon-btn mm-select-check${selected ? ' is-checked' : ''}`}
              onClick={handleCheckClick}
              aria-label={selected ? '取消选中' : '选中此表情'}
            >
              <Check size={13} />
            </button>
          )}
          {item.kind !== 'superface' && (
            <button
              type="button"
              className={`mm-icon-btn${favorited ? ' is-favorited' : ''}`}
              onClick={handleFavClick}
              disabled={favoriting}
              aria-label={favorited ? '已在收藏列表' : '收藏到 QQ'}
            >
              {favoriting ? <Loader2 size={13} className="weq-spin" /> : <Star size={13} />}
            </button>
          )}
        </div>
      </div>

      <div className="mm-card-body">
        <div className="mm-card-title">{title}</div>
        <div className="mm-card-meta weq-number">
          <span className="mm-meta-pill is-hot">
            <Flame size={12} />
            <span>×{item.msgCount}</span>
          </span>
          {item.spreadConvCount >= 2 && (
            <span className="mm-meta-pill is-spread">
              <Compass size={12} />
              <span>{item.spreadConvCount} 个会话</span>
            </span>
          )}
          <span className="mm-meta-date">{formatBeijingDateShort(item.firstTime)}</span>
        </div>
      </div>
    </article>
  );
}

export function MemeMasonryGrid({
  items,
  total,
  hasMore,
  loadingMore,
  selectionMode,
  selectedKeys,
  favoritingKey,
  favoritedKeys,
  onSelectCard,
  onToggleSelectKey,
  onQuickFavorite,
  onLoadMore,
}: MemeMasonryGridProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [cols, setCols] = useState(4);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const next = columnCountForWidth(el.clientWidth);
      setCols((prev) => (prev === next ? prev : next));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!hasMore || loadingMore) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMore();
        }
      },
      { rootMargin: '320px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, onLoadMore]);

  const columns = useMemo(() => {
    const buckets: Array<{ id: string; items: MemeItemSummary[] }> = Array.from(
      { length: cols },
      (_, i) => ({ id: `col-${cols}-${i}`, items: [] }),
    );
    const heights = new Array<number>(cols).fill(0);
    for (const item of items) {
      let target = 0;
      for (let i = 1; i < cols; i++) {
        if (heights[i]! < heights[target]!) target = i;
      }
      buckets[target]!.items.push(item);
      heights[target]! += estimatedCardHeight(item);
    }
    return buckets;
  }, [items, cols]);

  return (
    <div className="mm-gallery-wrap" ref={containerRef}>
      <div
        className="mm-masonry"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
      >
        {columns.map((column) => (
          <div className="mm-masonry-col" key={column.id}>
            {column.items.map((item) => (
              <MemeCard
                key={item.memeKey}
                item={item}
                selectionMode={selectionMode}
                selected={selectedKeys.has(item.memeKey)}
                favoriting={favoritingKey === item.memeKey}
                favorited={favoritedKeys.has(item.memeKey)}
                onOpen={() => onSelectCard(item)}
                onToggleSelect={() => onToggleSelectKey(item.memeKey)}
                onFavorite={() => onQuickFavorite(item)}
              />
            ))}
          </div>
        ))}
      </div>

      <div className="mm-load-footer" ref={sentinelRef}>
        {hasMore ? (
          <button
            type="button"
            className="weq-set-btn mm-btn"
            onClick={onLoadMore}
            disabled={loadingMore}
          >
            {loadingMore ? (
              <>
                <Loader2 size={14} className="weq-spin" />
                <span>正在加载…</span>
              </>
            ) : (
              <span className="weq-number">
                加载更多（已展示 {items.length} / {total}）
              </span>
            )}
          </button>
        ) : items.length > 0 ? (
          <span className="mm-load-done weq-number">共 {total.toLocaleString()} 个表情</span>
        ) : null}
      </div>
    </div>
  );
}
