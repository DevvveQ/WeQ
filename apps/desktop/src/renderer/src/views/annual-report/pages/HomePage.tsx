import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type { HomeGroupCard, HomePageData } from '@weq/service';
import { reportEraLabel, reportNarrativeEra } from '@weq/service/report-time';
import { PageFrame, type ReportPageProps } from '../pageFrame';
import { Odometer } from '../Odometer';
import { useReportView } from '../reportContext';
import { AvatarPicture } from '../../../components/AvatarPicture';
import { avatarFromGroupCode } from '../../../lib/avatarResolver';
import { topSurface } from '../../../lib/surfaceEscape';

function fmt(n: number): string {
  return new Intl.NumberFormat('zh-CN').format(n);
}

/** 数字越长字号越小：卡宽固定，不能靠换行，也不让数字盖到群名上。 */
function countSizeClass(value: number): string {
  if (value >= 1_000_000) return 'is-xl';
  if (value >= 100_000) return 'is-long';
  return '';
}

/** 滚轮累计超过这个值转动一格；同一手势只转一格，停 260ms 后才解锁。 */
const WHEEL_STEP = 56;
const WHEEL_IDLE_MS = 260;
/** 横向拖动超过这个像素才切换卡片。 */
const DRAG_STEP = 36;

/**
 * 我的主场 —— 这一页回答「你把话留给了哪些群」：前 8 个群做成一条无边界轮盘，
 * 卡片从画面左右边缘进出。垂直滚轮与上下方向键直接正常翻页；轮盘切换通过点击卡片、
 * 底部圆点、水平拖动、横向滚轮或左右方向键完成。
 *
 * 冠军群仍然保留「主场的仪式感」：第一张卡片带群等级 / 头衔这些签名信息，
 * 其余卡片只讲数字与一年内的周曲线。
 */
export function HomePage({ page, data, active }: ReportPageProps<HomePageData>): ReactElement {
  const top = data.top;
  const rawCards: Array<Partial<HomeGroupCard>> = data.groups?.length
    ? data.groups
    : top
      ? [
          {
            groupCode: top.groupCode ?? '',
            groupName: top.groupName,
            sentCount: top.sentCount ?? 0,
            totalCount: top.groupTotal ?? 0,
            memberCount: top.memberCount ?? 0,
            weekly: [],
          },
        ]
      : [];
  const cards = rawCards
    .map((card) => ({
      ...card,
      groupCode: String(card.groupCode ?? ''),
      groupName: String(card.groupName || card.groupCode || '未命名群聊'),
      sentCount: Number(card.sentCount) || 0,
      totalCount: Number(card.totalCount) || 0,
      memberCount: Number(card.memberCount) || 0,
      weekly: Array.isArray(card.weekly) ? card.weekly.map((count) => Number(count) || 0) : [],
    }))
    .slice(0, 8);

  const { homeCardIndex } = useReportView();
  const [wheel, setWheel] = useState(() => homeCardIndex.current);
  /** 页面内切换过卡片后关闭 Odometer 重播，避免切卡时闪出无关大数。 */
  const [hasSwitched, setHasSwitched] = useState(false);
  const cardCount = cards.length;
  const activeIndex = Math.min(wheel, Math.max(0, cardCount - 1));
  const indexRef = useRef(activeIndex);
  indexRef.current = activeIndex;
  const wheelGesture = useRef({ acc: 0, lastAt: 0, fired: false });
  const dragRef = useRef<{
    x: number;
    y: number;
    horizontal: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const selectCard = useCallback(
    (next: number) => {
      const clamped = Math.max(0, Math.min(Math.max(0, cardCount - 1), next));
      if (clamped !== indexRef.current) {
        setHasSwitched(true);
        setWheel(clamped);
      }
    },
    [cardCount],
  );

  useEffect(() => {
    if (!active) {
      setHasSwitched(false);
      return;
    }
    homeCardIndex.current = activeIndex;
  }, [active, activeIndex, homeCardIndex]);

  useEffect(() => {
    setWheel((current) => Math.min(current, Math.max(0, cardCount - 1)));
  }, [cardCount]);

  // 左右方向键切换轮盘卡片；上下方向键与垂直滚轮留给舞台正常翻页。
  useEffect(() => {
    if (!active || cardCount <= 1) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (
        event.defaultPrevented ||
        topSurface(document) ||
        (event.target instanceof Element &&
          event.target.closest('input, textarea, select, [contenteditable="true"]'))
      ) {
        return;
      }
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const next = Math.max(0, Math.min(cardCount - 1, indexRef.current + delta));
      if (next === indexRef.current) return;
      event.preventDefault();
      selectCard(next);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, cardCount, selectCard]);

  /**
   * 仅响应横向滚轮（触控板左右滑）转动轮盘；纵向滚轮直接交给舞台翻页。
   */
  const onWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    if (cardCount <= 1) return;
    if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    const now = performance.now();
    const gesture = wheelGesture.current;
    if (now - gesture.lastAt > WHEEL_IDLE_MS) {
      gesture.acc = 0;
      gesture.fired = false;
    }
    gesture.lastAt = now;

    if (gesture.fired) {
      event.stopPropagation();
      return;
    }
    gesture.acc += event.deltaX;
    if (Math.abs(gesture.acc) < WHEEL_STEP) {
      event.stopPropagation();
      return;
    }

    const direction = gesture.acc > 0 ? 1 : -1;
    gesture.acc = 0;
    const current = indexRef.current;
    const next = Math.max(0, Math.min(cardCount - 1, current + direction));
    if (next === current) return;
    gesture.fired = true;
    event.stopPropagation();
    selectCard(next);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    dragRef.current = { x: event.clientX, y: event.clientY, horizontal: false };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.horizontal && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
      drag.horizontal = true;
    }
    // 横向手势：拦住报告舞台，别让它把这次拖动当成翻页。
    if (drag.horizontal) event.stopPropagation();
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag?.horizontal) return;
    event.stopPropagation();
    suppressClickRef.current = true;
    // 拖动结束可能不落在卡片上、也就没有 click 来消费这个标记；
    // 下一个任务里清掉，避免把下一次正常点击吞掉。
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    const dx = event.clientX - drag.x;
    if (Math.abs(dx) < DRAG_STEP) return;
    const current = indexRef.current;
    const next = dx < 0 ? current + 1 : current - 1;
    selectCard(next);
  };

  const trackStyle = {
    '--wheel-index': activeIndex,
  } as CSSProperties;

  return (
    <PageFrame page={page} active={active} ghost="群" tone="#a97b2e">
      <div className="weq-home is-wheel" data-has-top={top ? 'yes' : 'no'} onWheel={onWheel}>
        <header className="weq-home-kicker weq-report-line" style={{ '--i': 1 } as CSSProperties}>
          <span>{reportEraLabel(data.year)} / 我的主场</span>
          <span className="weq-home-kicker-meta">
            <b className="weq-number">{fmt(data.activeGroupCount)}</b> 个群说过话
            <i aria-hidden>/</i>
            <b className="weq-number">{fmt(data.groupSentTotal)}</b> 条群消息
          </span>
        </header>

        {cards.length > 0 ? (
          <>
            <p className="weq-home-lede weq-report-line" style={{ '--i': 2 } as CSSProperties}>
              {reportNarrativeEra(data.year)}，你把最多的话，留给了这些地方——
            </p>

            <div
              className="weq-home-wheel-viewport"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={() => {
                dragRef.current = null;
              }}
              role="list"
              aria-label="发言最多的群聊轮盘"
            >
              <div className="weq-home-wheel-track" style={trackStyle} data-count={cardCount}>
                {cards.map((card, index) => {
                  const isActive = index === activeIndex;
                  const distance = Math.abs(index - activeIndex);
                  const hidden = distance > 2;
                  const share =
                    data.groupSentTotal > 0
                      ? Math.round((card.sentCount / data.groupSentTotal) * 100)
                      : 0;
                  const isChampion = top?.groupCode === card.groupCode;
                  const sparkMax = Math.max(1, ...card.weekly);
                  return (
                    <article
                      // biome-ignore lint/suspicious/noArrayIndexKey: 轮盘顺序稳定，群号可能因缓存数据缺失而重复
                      key={`${card.groupCode}:${index}`}
                      className="weq-home-wheel-card"
                      data-active={isActive ? 'yes' : 'no'}
                      data-hidden={hidden ? 'yes' : 'no'}
                      data-champion={isChampion ? 'yes' : 'no'}
                      aria-current={isActive}
                      role="listitem"
                      onClick={() => {
                        if (suppressClickRef.current) {
                          suppressClickRef.current = false;
                          return;
                        }
                        selectCard(index);
                      }}
                    >
                      <div className="weq-home-wheel-top">
                        <AvatarPicture
                          className="weq-home-wheel-avatar"
                          src={avatarFromGroupCode(card.groupCode)}
                          group
                        />
                        <span className="weq-home-wheel-rank">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                      </div>

                      <strong
                        className="weq-home-wheel-name"
                        title={card.groupName}
                        data-privacy-sensitive
                      >
                        {card.groupName}
                      </strong>

                      <p className={`weq-home-wheel-count ${countSizeClass(card.sentCount)}`}>
                        <Odometer
                          value={card.sentCount}
                          active={active && isActive}
                          instant={!isActive || hasSwitched}
                          className="weq-home-wheel-number weq-number"
                          durationMs={1300}
                        />
                        <span className="weq-home-wheel-unit">
                          <b>条</b>
                          <i>发言</i>
                        </span>
                        <span className="weq-home-wheel-share">占群发言 {share}%</span>
                      </p>

                      <div className="weq-home-wheel-spark" aria-hidden>
                        {card.weekly.length > 0 ? (
                          card.weekly.map((count, weekIndex) => (
                            <span
                              // biome-ignore lint/suspicious/noArrayIndexKey: 周序列按位置对齐
                              key={weekIndex}
                              data-empty={count === 0 ? 'yes' : 'no'}
                              style={{
                                height: count === 0 ? '6%' : `${14 + (count / sparkMax) * 86}%`,
                              }}
                            />
                          ))
                        ) : (
                          <span className="weq-home-wheel-spark-empty">暂无周曲线</span>
                        )}
                      </div>

                      {(card.memberCount > 0 || (isChampion && top)) && (
                        <footer className="weq-home-wheel-foot">
                          {card.memberCount > 0 ? (
                            <span>
                              <b>{fmt(card.memberCount)}</b> 位成员
                            </span>
                          ) : (
                            <span aria-hidden />
                          )}
                          {isChampion && top ? <Signature top={top} /> : null}
                        </footer>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>

            <div
              className="weq-home-wheel-caption weq-report-line"
              style={{ '--i': 3 } as CSSProperties}
            >
              <span className="weq-home-wheel-dots" role="group" aria-label="切换群聊卡片">
                {cards.map((card, index) => (
                  <button
                    // biome-ignore lint/suspicious/noArrayIndexKey: 轮盘顺序稳定，群号可能因缓存数据缺失而重复
                    key={`${card.groupCode}:${index}`}
                    type="button"
                    className="weq-home-wheel-dot"
                    data-on={index === activeIndex ? 'yes' : 'no'}
                    aria-label={`查看第 ${index + 1} 个群：${card.groupName}`}
                    aria-pressed={index === activeIndex}
                    onClick={() => selectCard(index)}
                  />
                ))}
              </span>
              <span>
                {String(activeIndex + 1).padStart(2, '0')} / {String(cards.length).padStart(2, '0')}
              </span>
              <span className="weq-home-wheel-hint">点击卡片、圆点，或左右拖动 / 方向键切换</span>
            </div>
          </>
        ) : (
          <p className="weq-home-empty">群聊记录还在，但本地资料不够，讲不出这座主场。</p>
        )}
      </div>
    </PageFrame>
  );
}

/** 冠军卡的签名行：群等级 / 头衔 / 群规模里能拿到的部分。 */
function Signature({ top }: { top: NonNullable<HomePageData['top']> }): ReactElement | null {
  const items: string[] = [];
  if (top.memberLevel > 0) items.push(`LV.${top.memberLevel}`);
  if (top.customTitle) items.push(top.customTitle);
  else if (top.role === 'owner') items.push('群主');
  else if (top.role === 'admin') items.push('管理员');
  if (items.length === 0) return null;
  return (
    <span className="weq-home-wheel-sig">
      {items.map((item) => (
        <i key={item}>{item}</i>
      ))}
    </span>
  );
}
