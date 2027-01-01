/**
 * 出版级报纸版面渲染组件：支持「经典复古油墨报」与「现代杂志特刊」两套截然不同的视觉版式。
 * 同时用于 GroupEventsDialog「报纸」页签实时阅读与 export.html 隐藏窗口高清长图导出。
 */
import { Clock, MapPin, MessageSquareQuote, Sparkles, Users } from 'lucide-react';
import type { GroupNewspaperDraft, NewspaperEditionStyle, NewspaperPhotoItem } from '@weq/service';
import { cn } from '../../im-template/template/classNames';
import { GroupEventPhotoImg } from './photoUrl';

export interface GroupNewspaperViewProps {
  draft: GroupNewspaperDraft;
  editionStyle: NewspaperEditionStyle;
  showPhotos?: boolean;
  selectedPhotoIds?: readonly string[];
  exportMode?: boolean;
  onLocateSource?: (messageKey: string) => void;
}

function keyedParagraphs(
  prefix: string,
  paragraphs: readonly string[],
): Array<{ key: string; text: string; isFirst: boolean }> {
  const seen = new Map<string, number>();
  return paragraphs.map((text, pos) => {
    const count = (seen.get(text) ?? 0) + 1;
    seen.set(text, count);
    return { key: `${prefix}:${text.slice(0, 24)}:${count}`, text, isFirst: pos === 0 };
  });
}

function filterPhotos(
  draft: GroupNewspaperDraft,
  showPhotos: boolean,
  selectedPhotoIds?: readonly string[],
): NewspaperPhotoItem[] {
  if (!showPhotos) return [];
  if (!selectedPhotoIds) return draft.photos;
  const captionById = new Map(draft.photos.map((item) => [item.photo.id, item]));
  const picked: NewspaperPhotoItem[] = [];
  for (const id of selectedPhotoIds) {
    const existing = captionById.get(id);
    if (existing) {
      picked.push({ ...existing, featured: picked.length === 0 });
      continue;
    }
    const raw = draft.allPhotos.find((p) => p.id === id);
    if (raw) {
      picked.push({
        photo: raw,
        caption: raw.captionHint || `${raw.senderName} 分享的群内画面`,
        credit: `供图：${raw.senderName}`,
        featured: picked.length === 0,
      });
    }
  }
  return picked;
}

export function GroupNewspaperView({
  draft,
  editionStyle,
  showPhotos = true,
  selectedPhotoIds,
  exportMode = false,
  onLocateSource,
}: GroupNewspaperViewProps) {
  const photos = filterPhotos(draft, showPhotos, selectedPhotoIds);
  const heroPhoto = photos[0];
  const galleryPhotos = photos.slice(1, 7);
  const canLocate = Boolean(onLocateSource && !exportMode);

  if (editionStyle === 'magazine') {
    return (
      <article
        className={cn('weq-ge-paper weq-ge-paper-magazine', exportMode && 'is-export-mode')}
        aria-label={`${draft.groupName} 现代杂志特刊`}
      >
        <header className="weq-ge-mag-topbar">
          <span className="weq-ge-mag-brand">WEQ EDITORIAL</span>
          <span className="weq-ge-mag-meta">
            {draft.issueNumber} · {draft.dateLabel}
          </span>
          <span className="weq-ge-mag-tag">
            {draft.modeUsed === 'ai' ? 'AI 编辑精修版' : '本地瞬时特刊'}
          </span>
        </header>

        <section className="weq-ge-mag-cover">
          <div className="weq-ge-mag-cover-copy">
            <span className="weq-ge-mag-kicker">
              <Sparkles size={12} aria-hidden />
              {draft.groupName} · SPECIAL ISSUE
            </span>
            <h1 className="weq-ge-mag-headline">{draft.headline}</h1>
            <p className="weq-ge-mag-subhead">{draft.subheadline}</p>
            <div className="weq-ge-mag-accent-rule" aria-hidden />
            <div className="weq-ge-mag-range">
              <span>{draft.rangeLabel}</span>
              <span>{draft.weatherTag}</span>
            </div>
          </div>

          {heroPhoto ? (
            <figure className="weq-ge-mag-hero-figure">
              <div className="weq-ge-mag-hero-frame">
                <GroupEventPhotoImg
                  photo={heroPhoto.photo}
                  alt={heroPhoto.caption}
                  className="weq-ge-mag-hero-img"
                />
                <span className="weq-ge-mag-photo-pill">{heroPhoto.credit}</span>
              </div>
              <figcaption className="weq-ge-mag-caption">
                <span>{heroPhoto.caption}</span>
                {canLocate ? (
                  <button
                    type="button"
                    className="weq-ge-paper-source-btn"
                    onClick={() => onLocateSource?.(heroPhoto.photo.messageKey)}
                  >
                    <MapPin size={11} aria-hidden />
                    原消息
                  </button>
                ) : null}
              </figcaption>
            </figure>
          ) : null}
        </section>

        <section className="weq-ge-mag-kpi-strip" aria-label="本期数据速览">
          <div className="weq-ge-mag-kpi">
            <strong>{draft.triviaCorner.eventCount}</strong>
            <span>聚焦事件</span>
          </div>
          <div className="weq-ge-mag-kpi">
            <strong>{draft.triviaCorner.participantCount}</strong>
            <span>活跃群友</span>
          </div>
          <div className="weq-ge-mag-kpi">
            <strong>{photos.length}</strong>
            <span>精选群图</span>
          </div>
          <div className="weq-ge-mag-kpi">
            <strong>{draft.triviaCorner.peakPeriodLabel}</strong>
            <span>讨论高峰</span>
          </div>
        </section>

        <section className="weq-ge-mag-lead-section">
          <div className="weq-ge-mag-section-eyebrow">
            <span>01 / COVER STORY · 封面专题</span>
            <time>{draft.leadArticle.timeLabel}</time>
          </div>
          <div className="weq-ge-mag-lead-body">
            <div className="weq-ge-mag-lead-prose">
              {keyedParagraphs(draft.leadArticle.id, draft.leadArticle.paragraphs).map((para) => (
                <p key={para.key} className={para.isFirst ? 'weq-ge-mag-first-para' : undefined}>
                  {para.text}
                </p>
              ))}
              {draft.leadArticle.conclusion ? (
                <div className="weq-ge-mag-takeaway">
                  <strong>核心结论</strong>
                  <p>{draft.leadArticle.conclusion}</p>
                </div>
              ) : null}
            </div>
            <aside className="weq-ge-mag-lead-aside">
              {draft.leadArticle.participants.length > 0 ? (
                <div className="weq-ge-mag-aside-card">
                  <span className="weq-ge-mag-aside-label">
                    <Users size={12} aria-hidden />
                    专题人物
                  </span>
                  <div className="weq-ge-paper-chips">
                    {draft.leadArticle.participants.map((name) => (
                      <span key={name} className="weq-ge-paper-chip">
                        {name}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {draft.featuredQuotes[0] ? (
                <blockquote className="weq-ge-mag-pullquote">
                  <MessageSquareQuote size={16} aria-hidden />
                  <p>“{draft.featuredQuotes[0].text}”</p>
                  <footer>
                    <span>—— {draft.featuredQuotes[0].speaker}</span>
                    {canLocate && draft.featuredQuotes[0].source ? (
                      <button
                        type="button"
                        className="weq-ge-paper-source-btn"
                        onClick={() =>
                          onLocateSource?.(draft.featuredQuotes[0]!.source!.messageKey)
                        }
                      >
                        <MapPin size={11} aria-hidden />
                        定位
                      </button>
                    ) : null}
                  </footer>
                </blockquote>
              ) : null}
            </aside>
          </div>
        </section>

        {galleryPhotos.length > 0 ? (
          <section className="weq-ge-mag-gallery-section" aria-label="群内实拍画廊">
            <div className="weq-ge-mag-section-eyebrow">
              <span>02 / VISUAL ARCHIVE · 群内现场画廊</span>
              <span>{galleryPhotos.length} FRAMES</span>
            </div>
            <div
              className={cn(
                'weq-ge-mag-gallery-grid',
                galleryPhotos.length === 1 && 'is-single',
                galleryPhotos.length === 2 && 'is-double',
              )}
            >
              {galleryPhotos.map((item) => (
                <figure key={item.photo.id} className="weq-ge-mag-gallery-card">
                  <div className="weq-ge-mag-gallery-frame">
                    <GroupEventPhotoImg
                      photo={item.photo}
                      alt={item.caption}
                      className="weq-ge-mag-gallery-img"
                    />
                  </div>
                  <figcaption>
                    <p>{item.caption}</p>
                    <div className="weq-ge-mag-gallery-meta">
                      <span>{item.credit}</span>
                      {canLocate ? (
                        <button
                          type="button"
                          className="weq-ge-paper-source-btn"
                          onClick={() => onLocateSource?.(item.photo.messageKey)}
                        >
                          <MapPin size={11} aria-hidden />
                          原消息
                        </button>
                      ) : null}
                    </div>
                  </figcaption>
                </figure>
              ))}
            </div>
          </section>
        ) : null}

        {draft.columns.length > 0 ? (
          <section className="weq-ge-mag-columns-section" aria-label="专题简讯">
            <div className="weq-ge-mag-section-eyebrow">
              <span>{galleryPhotos.length > 0 ? '03' : '02'} / DISPATCH · 群内专题速递</span>
              <span>{draft.columns.length} STORIES</span>
            </div>
            <div className="weq-ge-mag-articles-grid">
              {draft.columns.map((col, idx) => (
                <article key={col.id} className="weq-ge-mag-article-card">
                  <div className="weq-ge-mag-article-head">
                    <span className="weq-ge-mag-article-num">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="weq-ge-mag-article-kicker">{col.kicker}</span>
                    <time>{col.timeLabel}</time>
                  </div>
                  <h3>{col.title}</h3>
                  {col.lead ? <p className="weq-ge-mag-article-lead">{col.lead}</p> : null}
                  {keyedParagraphs(col.id, col.paragraphs).map((para) => (
                    <p key={para.key} className="weq-ge-mag-article-text">
                      {para.text}
                    </p>
                  ))}
                  <div className="weq-ge-mag-article-foot">
                    <span>{col.participants.slice(0, 4).join(' · ') || '群内讨论'}</span>
                    {canLocate && col.source ? (
                      <button
                        type="button"
                        className="weq-ge-paper-source-btn"
                        onClick={() => onLocateSource?.(col.source!.messageKey)}
                      >
                        <MapPin size={11} aria-hidden />#{col.source.seq || col.source.msgId}
                      </button>
                    ) : null}
                  </div>
                </article>
              ))}
            </div>
          </section>
        ) : null}

        <footer className="weq-ge-mag-footer">
          <div className="weq-ge-mag-editor-note">
            <strong>编者按 · EDITOR&apos;S NOTE</strong>
            <p>{draft.triviaCorner.editorNote}</p>
          </div>
          {draft.triviaCorner.topSpeakers.length > 0 ? (
            <div className="weq-ge-mag-speakers">
              <span>本期热议人物</span>
              <div className="weq-ge-paper-chips">
                {draft.triviaCorner.topSpeakers.map((s) => (
                  <span key={s.name} className="weq-ge-paper-chip">
                    {s.name} ×{s.count}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          <div className="weq-ge-mag-colophon">
            <span>{draft.mastheadTitle}</span>
            <span>{draft.issueNumber} · PAGE 01</span>
          </div>
        </footer>
      </article>
    );
  }

  // 版式 1：经典复古油墨报
  return (
    <article
      className={cn('weq-ge-paper weq-ge-paper-vintage', exportMode && 'is-export-mode')}
      aria-label={`${draft.groupName} 经典复古油墨报`}
    >
      <header className="weq-ge-vin-masthead">
        <div className="weq-ge-vin-ears">
          <span className="weq-ge-vin-ear-box">
            <strong>{draft.issueNumber}</strong>
            <small>{draft.modeUsed === 'ai' ? '编辑部精编版' : '本地瞬时版'}</small>
          </span>
          <div className="weq-ge-vin-title-wrap">
            <h1 className="weq-ge-vin-title">{draft.mastheadTitle}</h1>
            <p className="weq-ge-vin-subtitle">{draft.mastheadSubtitle}</p>
          </div>
          <span className="weq-ge-vin-ear-box is-right">
            <strong>{draft.weatherTag.split(' · ')[0]}</strong>
            <small>{draft.weatherTag.split(' · ')[1] ?? '群内快报'}</small>
          </span>
        </div>
        <div className="weq-ge-vin-dateline">
          <span>{draft.dateLabel}</span>
          <span>覆盖时段：{draft.rangeLabel}</span>
          <span>本期收录 {draft.triviaCorner.eventCount} 桩事件</span>
        </div>
      </header>

      <section className="weq-ge-vin-headline-banner">
        <span className="weq-ge-vin-kicker">{draft.leadArticle.kicker}</span>
        <h2 className="weq-ge-vin-headline">{draft.headline}</h2>
        <p className="weq-ge-vin-deck">{draft.subheadline}</p>
      </section>

      <div className={cn('weq-ge-vin-main-grid', !heroPhoto && 'is-no-photo')}>
        <section className="weq-ge-vin-lead-col">
          <div className="weq-ge-vin-byline">
            <span>
              <Clock size={11} aria-hidden />
              {draft.leadArticle.timeLabel}
            </span>
            {draft.leadArticle.participants.length > 0 ? (
              <span>出镜：{draft.leadArticle.participants.slice(0, 4).join('、')}</span>
            ) : null}
            {canLocate && draft.leadArticle.source ? (
              <button
                type="button"
                className="weq-ge-paper-source-btn"
                onClick={() => onLocateSource?.(draft.leadArticle.source!.messageKey)}
              >
                <MapPin size={11} aria-hidden />
                溯源 #{draft.leadArticle.source.seq || draft.leadArticle.source.msgId}
              </button>
            ) : null}
          </div>

          <div className="weq-ge-vin-lead-copy">
            {keyedParagraphs(`${draft.leadArticle.id}-v`, draft.leadArticle.paragraphs).map(
              (para) => (
                <p key={para.key} className={para.isFirst ? 'weq-ge-vin-dropcap' : undefined}>
                  {para.text}
                </p>
              ),
            )}
          </div>

          {draft.leadArticle.conclusion ? (
            <div className="weq-ge-vin-conclusion">
              <strong>【本报结语】</strong>
              <span>{draft.leadArticle.conclusion}</span>
            </div>
          ) : null}
        </section>

        {heroPhoto ? (
          <figure className="weq-ge-vin-hero-photo">
            <div className="weq-ge-vin-photo-frame">
              <GroupEventPhotoImg
                photo={heroPhoto.photo}
                alt={heroPhoto.caption}
                className="weq-ge-vin-photo-img"
              />
            </div>
            <figcaption>
              <p className="weq-ge-vin-caption">{heroPhoto.caption}</p>
              <div className="weq-ge-vin-photo-credit">
                <span>{heroPhoto.credit}</span>
                {canLocate ? (
                  <button
                    type="button"
                    className="weq-ge-paper-source-btn"
                    onClick={() => onLocateSource?.(heroPhoto.photo.messageKey)}
                  >
                    <MapPin size={11} aria-hidden />
                    跳原消息
                  </button>
                ) : null}
              </div>
            </figcaption>
          </figure>
        ) : null}
      </div>

      {draft.featuredQuotes.length > 0 ? (
        <section className="weq-ge-vin-quotes" aria-label="群友语录拉框">
          {draft.featuredQuotes.slice(0, 2).map((q) => (
            <blockquote key={q.id} className="weq-ge-vin-pullquote">
              <span className="weq-ge-vin-quote-mark" aria-hidden>
                “
              </span>
              <p>{q.text}</p>
              <footer>
                <span>
                  —— {q.speaker} · {q.note}
                </span>
                {canLocate && q.source ? (
                  <button
                    type="button"
                    className="weq-ge-paper-source-btn"
                    onClick={() => onLocateSource?.(q.source!.messageKey)}
                  >
                    <MapPin size={11} aria-hidden />
                    原话
                  </button>
                ) : null}
              </footer>
            </blockquote>
          ))}
        </section>
      ) : null}

      {draft.columns.length > 0 ? (
        <section className="weq-ge-vin-columns" aria-label="多栏快讯">
          {draft.columns.map((col) => (
            <article key={col.id} className="weq-ge-vin-col-item">
              <div className="weq-ge-vin-col-kicker">
                <span>{col.kicker}</span>
                <time>{col.timeLabel}</time>
              </div>
              <h3>{col.title}</h3>
              {keyedParagraphs(`${col.id}-v`, col.paragraphs).map((para) => (
                <p key={para.key}>{para.text}</p>
              ))}
              {col.conclusion ? <p className="weq-ge-vin-col-note">注：{col.conclusion}</p> : null}
              <div className="weq-ge-vin-col-foot">
                <span>{col.participants.slice(0, 3).join('、') || '本群讯'}</span>
                {canLocate && col.source ? (
                  <button
                    type="button"
                    className="weq-ge-paper-source-btn"
                    onClick={() => onLocateSource?.(col.source!.messageKey)}
                  >
                    <MapPin size={11} aria-hidden />
                    原消息
                  </button>
                ) : null}
              </div>
            </article>
          ))}
        </section>
      ) : null}

      {galleryPhotos.length > 0 ? (
        <section className="weq-ge-vin-strip" aria-label="现场图辑">
          <div className="weq-ge-vin-strip-head">
            <span>【群内实拍图辑】</span>
            <span>共附图 {photos.length} 帧</span>
          </div>
          <div className="weq-ge-vin-strip-grid">
            {galleryPhotos.slice(0, 4).map((item) => (
              <figure key={item.photo.id} className="weq-ge-vin-strip-item">
                <div className="weq-ge-vin-photo-frame is-compact">
                  <GroupEventPhotoImg
                    photo={item.photo}
                    alt={item.caption}
                    className="weq-ge-vin-photo-img"
                  />
                </div>
                <figcaption>
                  <span>{item.caption}</span>
                  <small>{item.credit}</small>
                </figcaption>
              </figure>
            ))}
          </div>
        </section>
      ) : null}

      <footer className="weq-ge-vin-trivia">
        <div className="weq-ge-vin-trivia-box">
          <h4>✦ 群聊花絮角</h4>
          <p>{draft.triviaCorner.editorNote}</p>
          <div className="weq-ge-vin-trivia-stats">
            <span>热议时段：{draft.triviaCorner.peakPeriodLabel}</span>
            <span>参与群友：{draft.triviaCorner.participantCount} 位</span>
            {draft.triviaCorner.topSpeakers.length > 0 ? (
              <span>
                活跃之星：
                {draft.triviaCorner.topSpeakers
                  .slice(0, 3)
                  .map((s) => `${s.name}(${s.count})`)
                  .join(' · ')}
              </span>
            ) : null}
          </div>
        </div>
        <div className="weq-ge-vin-colophon">
          <span>{draft.mastheadTitle} · WeQ 群聊事件馆</span>
          <span>本地归档 · 绝不自动外发</span>
        </div>
      </footer>
    </article>
  );
}
