/**
 * 贴表情（表情回应）的「谁贴了这个表情」面板。
 *
 * 悬停在消息气泡下方的一个表情 chip 上时，在鼠标附近弹出：头部是这枚表情 + 回应人数，
 * 正文是**回应人名单**（头像 + 昵称 + QQ 号），滚到底自动续传下一页（0x9083_1 的 cookie）。
 * 自己那一行高亮（强调色底 + 左侧色条 + 「我」标）。
 *
 * 数据来源是**在线的 QQ**：本地 40062 列只有「被贴了几次」，没有名单。所以离线 / 风控
 * 失败时这里显示错误原因（而不是空列表），失败带重试。
 *
 * 定位：跟着**鼠标**（`anchor`），钳在视口内，下方放不下就翻到鼠标上方。渲染在 body 的
 * portal 里 —— 消息列表有自己的滚动容器 / 变换，`position: fixed` 留在里面会跟错坐标系。
 */

import { NumericText } from './NumericText';
import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, Users } from 'lucide-react';
import { formatDateTime } from '@weq/time';
import { trpc } from '../trpc/client';
import { cn } from '../lib/utils';
import { QqAvatar } from './QqAvatar';
import { ProfileAvatar } from './ProfileAvatar';
import { displayGroupMemberName } from '../im-template/template/user';
import { useSurfaceRemovalFade } from '../hooks/useSurfaceRemovalFade';
import { OverlayLayerContext, useOverlayLayerScope } from '../lib/overlayStack';
import { useSurfaceOutside } from '../lib/surfaceOutside';
import { useSurfaceEscape } from '../lib/surfaceEscape';

/** 每页条数（IPC 侧上限 200）。 */
const PAGE_SIZE = 30;

/** 鼠标到面板的偏移；下方空间不够时翻到上方用同样的间距。 */
const CURSOR_OFFSET = 14;

/** 视口边缘留白。 */
const VIEWPORT_MARGIN = 8;

export function ReactionLikersPanel({
  anchor,
  anchorElement,
  groupId,
  sequence,
  emojiId,
  emojiType,
  icon,
  emojiLabel,
  setNum,
  onPointerEnter,
  onPointerLeave,
  onClose,
}: {
  /** 鼠标位置（client 坐标）。 */
  anchor: { x: number; y: number };
  /** 触发表情所在的一行；点击跟贴或撤回时不能被浮层的外部点击拦截。 */
  anchorElement?: HTMLElement | null;
  /** 群号。 */
  groupId: string;
  /** 被回应消息的 msgSeq。 */
  sequence: number;
  /** 表情 id。 */
  emojiId: string;
  /** 贴表情类型（40062 列 tag 48302）：1 = 系统表情，2 = Unicode 码点。 */
  emojiType?: number;
  /** 头部的表情本体（由 SetEmojiReactions 复用同一套 chip 渲染）。 */
  icon: ReactNode;
  /** 表情的无障碍名称 / title。 */
  emojiLabel: string;
  /** 本地记录的贴表情次数（服务端名单拉回来之前的头部兜底数字）。 */
  setNum: number;
  /** 指针移进面板：宿主据此取消「离开就关」的定时器。 */
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  // 切换表情时新面板同步挂载，不保留旧面板退场残影，避免两块浮层重叠跳闪。
  useSurfaceRemovalFade(panelRef, {
    canShow: () => !document.querySelector('.reaction-likers:not(.weq-surface-exiting)'),
  });
  useLayoutEffect(() => {
    for (const ghost of document.querySelectorAll('.reaction-likers.weq-surface-exiting')) {
      ghost.remove();
    }
  }, []);
  const { layer, scope } = useOverlayLayerScope(true, { elementRef: panelRef });
  useSurfaceOutside(panelRef, onClose, true, {
    anchor: anchorElement,
    // 从名单头像打开的菜单叠在面板之上；菜单里的指针按下不能作用于本面板。
    ignorePress: (_event, target) =>
      target instanceof Element && Boolean(target.closest('.avatar-context-menu')),
  });
  useSurfaceEscape(panelRef, onClose, true, false);
  const selfProfile = trpc.account.getSelfProfile.useQuery();
  const selfUin = selfProfile.data?.uin ? String(selfProfile.data.uin) : '';

  const query = trpc.account.messageReactionUsers.useInfiniteQuery(
    {
      groupId,
      sequence,
      emojiId,
      ...(emojiType !== undefined ? { emojiType } : {}),
      count: PAGE_SIZE,
    },
    {
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      // 同一枚表情反复悬停不必每次重拉；换表情 / 换消息是新 key，自然重查。
      staleTime: 30_000,
      // 全局关闭了挂载刷新；名单过期或上次刷新失败后，再次悬停应正常重读。
      refetchOnMount: true,
      enabled: Boolean(groupId) && sequence > 0 && Boolean(emojiId),
    },
  );

  // 分页拍平 + 按 uin 去重，已知实时时间的按时间从新到旧排在前面，无时间的保持原顺序跟在后面。
  const users = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<
      NonNullable<typeof query.data>['pages'][number]['items'][number] & { _order: number }
    > = [];
    for (const page of query.data?.pages ?? []) {
      for (const user of page.items) {
        if (seen.has(user.uin)) continue;
        seen.add(user.uin);
        out.push({ ...user, _order: out.length });
      }
    }
    out.sort((a, b) => {
      const ta = a.reactedAt ?? 0;
      const tb = b.reactedAt ?? 0;
      if (ta > 0 && tb > 0 && ta !== tb) return tb - ta;
      if (ta > 0 && tb <= 0) return -1;
      if (tb > 0 && ta <= 0) return 1;
      return a._order - b._order;
    });
    return out;
  }, [query.data]);

  const hasMore = Boolean(query.hasNextPage);
  const total = users.length > 0 ? (hasMore ? `${users.length}+` : String(users.length)) : null;

  // 跟着鼠标定位，并钳进视口；下方不够就翻到鼠标上方。
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const below = anchor.y + CURSOR_OFFSET;
    const fitsBelow = below + rect.height + VIEWPORT_MARGIN <= window.innerHeight;
    const top = fitsBelow
      ? below
      : Math.max(VIEWPORT_MARGIN, anchor.y - rect.height - CURSOR_OFFSET);
    const left = Math.min(
      Math.max(anchor.x, VIEWPORT_MARGIN),
      Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN),
    );
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [anchor.x, anchor.y, users.length, query.isLoading, query.isError]);

  /** 滚到底续传下一页（cookie 分页）。 */
  function onScroll(event: React.UIEvent<HTMLDivElement>) {
    if (!hasMore || query.isFetchingNextPage) return;
    const el = event.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 32) {
      void query.fetchNextPage();
    }
  }

  const error = query.isError ? normalizeError(query.error) : null;

  return createPortal(
    <div
      ref={panelRef}
      data-weq-surface
      className={cn('reaction-likers')}
      style={{ zIndex: layer }}
      role="dialog"
      aria-label={`${emojiLabel} 的回应人`}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      // Portal 的 React 事件仍会冒泡到原消息，不能再次打开消息菜单。
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <OverlayLayerContext.Provider value={scope}>
        <div className={cn('reaction-likers-head')}>
          <span className={cn('reaction-likers-emoji')} title={emojiLabel}>
            {icon}
          </span>
          <span className={cn('reaction-likers-title')}>
            {error ? (
              '回应人'
            ) : total ? (
              <NumericText>{`${total} 人贴了`}</NumericText>
            ) : (
              <NumericText>{`${setNum} 人贴了`}</NumericText>
            )}
          </span>
          <Users
            size={13}
            strokeWidth={2}
            className={cn('reaction-likers-head-icon')}
            aria-hidden
          />
        </div>

        {error ? (
          <div className={cn('reaction-likers-state', 'is-error')}>
            <span className={cn('reaction-likers-state-text')}>{error}</span>
            <button
              type="button"
              className={cn('reaction-likers-retry')}
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              <RefreshCw size={12} strokeWidth={2.2} aria-hidden />
              {query.isFetching ? '重试中…' : '重试'}
            </button>
          </div>
        ) : query.isLoading ? (
          <div className={cn('reaction-likers-body')}>
            <SkeletonRows />
          </div>
        ) : users.length === 0 ? (
          <div className={cn('reaction-likers-state')}>
            <span className={cn('reaction-likers-state-text')}>还没有人贴这个表情</span>
          </div>
        ) : (
          <>
            <div className={cn('reaction-likers-body')} onScroll={onScroll}>
              {users.map((user) => {
                const isSelf = selfUin !== '' && user.uin === selfUin;
                const name = displayGroupMemberName(user.card, user.remark, user.nick, user.uin);
                return (
                  <div
                    key={user.uin}
                    className={cn('reaction-likers-row', isSelf && 'is-self')}
                    title={name !== user.uin ? `${name}（${user.uin}）` : user.uin}
                  >
                    <ProfileAvatar
                      className="weq-identity-link reaction-likers-identity"
                      contextMenuAnchor={anchorElement ?? undefined}
                      target={{
                        identity: user.uid || user.uin,
                        uin: user.uin,
                        name,
                        avatarUrl: user.avatarUrl,
                        group: { code: groupId, name: '' },
                      }}
                    >
                      <QqAvatar
                        uin={user.uin}
                        url={user.avatarUrl || null}
                        size={30}
                        className={cn('reaction-likers-avatar')}
                      />
                      <span className={cn('reaction-likers-meta')}>
                        <span className={cn('reaction-likers-name')}>{name}</span>
                        {name !== user.uin ? (
                          <span className={cn('reaction-likers-uin')}>
                            <span className="weq-number weq-number-inherit">{user.uin}</span>
                          </span>
                        ) : null}
                      </span>
                    </ProfileAvatar>
                    <span className={cn('reaction-likers-right')}>
                      {user.reactedAt ? (
                        <span
                          className={cn('reaction-likers-time')}
                          title={formatDateTime(new Date(user.reactedAt * 1000), 'second')}
                        >
                          <NumericText>{formatReactionTime(user.reactedAt)}</NumericText>
                        </span>
                      ) : null}
                      {isSelf ? <span className={cn('reaction-likers-tag')}>我</span> : null}
                    </span>
                  </div>
                );
              })}
              {query.isFetchingNextPage ? <SkeletonRows rows={2} /> : null}
            </div>
            {hasMore ? <div className={cn('reaction-likers-foot')}>滚动查看更多</div> : null}
          </>
        )}
      </OverlayLayerContext.Provider>
    </div>,
    document.body,
  );
}

/** 骨架行的固定 id 序列（行数是常量，只是不想用 index 当 key）。 */
const SKELETON_KEYS = ['s1', 's2', 's3', 's4'] as const;

/** 加载占位：头像 + 名字条，避免面板高度跳动。 */
function SkeletonRows({ rows = SKELETON_KEYS.length }: { rows?: number }) {
  return (
    <>
      {SKELETON_KEYS.slice(0, rows).map((id) => (
        <div key={id} className={cn('reaction-likers-row', 'is-skeleton')} aria-hidden>
          <span className={cn('reaction-likers-skel', 'is-avatar')} />
          <span className={cn('reaction-likers-skel', 'is-name')} />
        </div>
      ))}
    </>
  );
}

function formatReactionTime(sec: number): string {
  const date = new Date(sec * 1000);
  const full = formatDateTime(date, 'second');
  const today = formatDateTime(new Date(), 'second');
  if (full.slice(0, 10) === today.slice(0, 10)) return full.slice(11, 19);
  if (full.slice(0, 4) === today.slice(0, 4)) return full.slice(5, 16);
  return full.slice(0, 16);
}

/** tRPC 的错误形状不稳定，统一抠出一句能读的话。 */
function normalizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (!raw.trim()) return '加载回应人失败。';
  if (/安全模式/.test(raw)) {
    return '当前处于安全模式，已暂停在线能力，请正常重启 WeQ 后查看回应人名单。';
  }
  if (/只读模式/.test(raw)) {
    return '当前为只读模式，请在「QQ 能力档位」切换为在线模式或完整模式后查看回应人名单。';
  }
  if (/本地模式/.test(raw)) {
    return '当前为本地模式，请在「QQ 能力档位」切换为在线模式或完整模式后查看回应人名单。';
  }
  if (/QQ 能力档位|未启用 QQ 在线能力|在线能力已关闭|完全离线模式/.test(raw)) {
    return '当前未启用 QQ 在线能力，请在「QQ 能力档位」切换为在线模式或完整模式后查看回应人名单。';
  }
  if (/需要先登录|未登录 QQ|QQ 未在线/.test(raw)) {
    return '需要当前账号在本机 QQ 在线才能查看回应人名单。';
  }
  if (/凭据|SSO|会话.*未就绪|物料不全|a2|d2key|guid/i.test(raw)) {
    return '在线会话凭据尚未就绪，请保持 QQ 登录并稍后重试。';
  }
  if (
    /failed to fetch|fetch failed|network|timeout|timed out|econn|enotfound|网络|超时/i.test(raw)
  ) {
    return '网络连接异常，暂时无法加载回应人名单，请检查网络后重试。';
  }
  return raw;
}
