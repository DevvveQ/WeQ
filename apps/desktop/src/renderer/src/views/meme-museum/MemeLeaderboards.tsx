/**
 * 表情包博物馆双榜视图：
 * - 「首发榜」（最早发出新表情最多的人）
 * - 「二传榜」（高频复用与跨群转发最多的人）
 * 含头像、战绩统计与可点击直达考古卡的代表作缩略图预览。
 */

import { useMemo, useState, type ReactElement } from 'react';
import { Award, Crown, ImageOff, Repeat2, Trophy } from 'lucide-react';
import type { MemeItemSummary, MemeLeaderboardsResult, MemeRankEntry } from '@weq/service';
import { EmptyState } from '../../components/EmptyState';
import { FaceEmoji } from '../../components/FaceEmoji';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { QqAvatar } from '../../components/QqAvatar';
import { buildMemeImageUrls } from './memeMedia';
import { memeDisplayTitle } from './types';

export interface MemeLeaderboardsProps {
  data: MemeLeaderboardsResult | null;
  loading: boolean;
  onInspectMeme: (item: MemeItemSummary) => void;
}

type BoardKind = 'suppliers' | 'porters';

function RepMemeThumb({
  item,
  onClick,
}: {
  item: MemeItemSummary;
  onClick: () => void;
}): ReactElement {
  const urls = useMemo(() => buildMemeImageUrls(item, 'thumb'), [item]);
  const [idx, setIdx] = useState(0);
  const src = urls[idx];
  const title = memeDisplayTitle(item);

  return (
    <button
      type="button"
      className="mm-rep-thumb"
      onClick={onClick}
      aria-label={`查看 ${title} 详情`}
    >
      {item.kind === 'superface' ? (
        <FaceEmoji
          element={{ faceId: item.faceId, faceText: item.label }}
          size={38}
          animated={false}
        />
      ) : src ? (
        <img
          src={src}
          alt={title}
          loading="lazy"
          decoding="async"
          onError={() => setIdx((n) => n + 1)}
        />
      ) : (
        <span className="mm-rep-missing">
          <ImageOff size={14} />
        </span>
      )}
      <span className="mm-rep-count weq-number">×{item.msgCount}</span>
    </button>
  );
}

function RankCard({
  entry,
  kind,
  onInspectMeme,
}: {
  entry: MemeRankEntry;
  kind: BoardKind;
  onInspectMeme: (item: MemeItemSummary) => void;
}): ReactElement {
  const isTop3 = entry.rank <= 3;

  return (
    <article className={`mm-rank-card${isTop3 ? ` is-top is-rank-${entry.rank}` : ''}`}>
      <div className="mm-rank-left">
        <div className="mm-rank-medal weq-number" aria-label={`第 ${entry.rank} 名`}>
          {entry.rank === 1 ? <Crown size={16} /> : `#${entry.rank}`}
        </div>
        <QqAvatar uin={entry.senderUin || null} size={isTop3 ? 44 : 38} />
        <div className="mm-rank-identity">
          <h3 className="mm-rank-name">{entry.senderName}</h3>
          <div className="mm-rank-stats weq-number">
            {kind === 'suppliers' ? (
              <>
                <span className="mm-rank-stat is-primary">首发 {entry.originCount} 张</span>
                <span className="mm-rank-stat">跨群热门 {entry.viralOriginCount} 张</span>
                <span className="mm-rank-stat">总传播 {entry.totalDownstreamUses} 次</span>
              </>
            ) : (
              <>
                <span className="mm-rank-stat is-primary">跨群搬运 {entry.carryCount} 次</span>
                <span className="mm-rank-stat">高频复用 {entry.reuseCount} 次</span>
                <span className="mm-rank-stat">涉及 {entry.distinctMemesUsed} 张</span>
              </>
            )}
          </div>
        </div>
      </div>

      {entry.representativeMemes.length > 0 && (
        <div className="mm-rank-reps" aria-label="代表作缩略图">
          {entry.representativeMemes.map((meme) => (
            <RepMemeThumb key={meme.memeKey} item={meme} onClick={() => onInspectMeme(meme)} />
          ))}
        </div>
      )}
    </article>
  );
}

export function MemeLeaderboards({
  data,
  loading,
  onInspectMeme,
}: MemeLeaderboardsProps): ReactElement {
  const [board, setBoard] = useState<BoardKind>('suppliers');
  const entries = board === 'suppliers' ? (data?.suppliers ?? []) : (data?.porters ?? []);

  return (
    <section className="mm-boards">
      <div className="mm-boards-switch" role="tablist" aria-label="榜单切换">
        <button
          type="button"
          role="tab"
          aria-selected={board === 'suppliers'}
          className={`mm-board-tab${board === 'suppliers' ? ' is-active' : ''}`}
          onClick={() => setBoard('suppliers')}
        >
          <Award size={15} />
          <span>首发榜</span>
          <small>最早发出新表情最多</small>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={board === 'porters'}
          className={`mm-board-tab${board === 'porters' ? ' is-active' : ''}`}
          onClick={() => setBoard('porters')}
        >
          <Repeat2 size={15} />
          <span>二传榜</span>
          <small>高频复用与跨群转发最多</small>
        </button>
      </div>

      {loading && !data ? (
        <div className="mm-empty-state" role="status">
          <LoadingIndicator>正在统计榜单…</LoadingIndicator>
        </div>
      ) : entries.length === 0 ? (
        <div className="mm-empty-state">
          <EmptyState
            icon={<Trophy />}
            title={board === 'suppliers' ? '暂无首发上榜记录' : '暂无复用与转发记录'}
            body={
              board === 'suppliers'
                ? '请先在顶部开始扫描，系统会统计每张表情的首发人。'
                : '当有表情或梗图被多人复用、或被转发至其他群聊后，二传记录就会显示在这里。'
            }
          />
        </div>
      ) : (
        <div className="mm-rank-list">
          {entries.map((entry) => (
            <RankCard
              key={entry.senderKey}
              entry={entry}
              kind={board}
              onInspectMeme={onInspectMeme}
            />
          ))}
        </div>
      )}
    </section>
  );
}
