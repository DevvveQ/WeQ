import * as timeFormat from '@weq/time';
/**
 * 顶栏昵称后的会员徽标（VIP / SVIP / 大会员）。
 *
 * 素材直接取 QQ 官方徽标 `resources/qqvip/<档位>/<等级>.png`，年费档位目录
 * 名前加 `y_`（如 `y_svip/4.png`）。等级 0 表示不带等级数字。大会员素材只有
 * 0–9 级（QQ 本身没有大会员 10）。
 *
 * 数据来自 `account.getSelfVip`：在线时是 club.vip 接口的权威快照，离线时退回
 * 落盘缓存或本地 21000 特权清单。
 *
 * 刷新时机由主进程的 `VipBadgeService` 决定（登录 seed 票据、QQ 上线、
 * 低频校正），这里只订阅 `onVipChanged` 做一次 invalidate。
 */

import { resourceUrl } from '../lib/resourceUrl';
import { trpc } from '../trpc/client';
import { useViewState } from '../state/view';

type VipTier = 'vip' | 'svip' | 'bvip';

const TIER_NAME: Record<VipTier, string> = {
  vip: 'QQ 会员',
  svip: '超级会员',
  bvip: '大会员',
};

/** 各档位素材的最高等级；大会员的官方素材只到 9 级。 */
const MAX_LEVEL: Record<VipTier, number> = {
  vip: 10,
  svip: 10,
  bvip: 9,
};

/** 把接口里的等级收敛到该档位实际存在的素材编号（0 为无等级）。 */
function assetLevel(tier: VipTier, level: number): number {
  return Math.min(Math.max(Math.floor(level), 0), MAX_LEVEL[tier]);
}

/** `YYYY-MM-DD`（按用户本地时区）。 */
function expireText(seconds: number | undefined): string | null {
  return seconds ? timeFormat.formatUnixTime(seconds) || null : null;
}

export function VipBadge({ className }: { className?: string }) {
  const openedUin = useViewState((s) => s.openedUin);
  const utils = trpc.useUtils();
  const { data } = trpc.account.getSelfVip.useQuery(undefined, { refetchOnMount: 'always' });

  // 后台刷新完成 → 重新读一次。订阅本身会补发一次，所以晚于首屏挂载的写入也能收到。
  trpc.account.onVipChanged.useSubscription(undefined, {
    onData: () => {
      void utils.account.getSelfVip.invalidate();
    },
  });

  // 切号瞬间 react-query 可能还拿着上一个账号的快照：uin 对不上就先不渲染。
  const stale = Boolean(data?.uin && openedUin && data.uin !== openedUin);
  if (!data || stale) return null;

  const tier = data.tier;
  const level = assetLevel(tier, data.level);
  const detail = [
    TIER_NAME[tier] + (data.year ? '（年费）' : ''),
    data.source === 'local' ? '来自本地资料库' : null,
    level > 0 ? `${level} 级` : null,
    expireText(data.expireAt) ? `到期 ${expireText(data.expireAt)}` : null,
  ]
    .filter(Boolean)
    .join('，');
  const alt = `${data.year ? '年费' : ''}${TIER_NAME[tier]}${level > 0 ? ` ${level} 级` : ''}`;

  return (
    <img
      className={`app-title-bar-vip-badge is-${tier}${className ? ` ${className}` : ''}`}
      src={resourceUrl('qqvip', `${data.year ? 'y_' : ''}${tier}`, `${level}.png`)}
      alt={alt}
      title={detail}
      draggable={false}
    />
  );
}
