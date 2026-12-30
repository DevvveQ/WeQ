/**
 * `account.redpack.catalog` —— 个性装扮里「红包封面」展柜的离线目录。
 *
 * 数据源只有仓库里的 `resources/redpack/skins.json`（抓取脚本见
 * `scripts/fetch_red_pack_skins.ts`）：**不联网、不经账号会话、不要求 QQ 在线**。
 * 这样它和「聊天背景 / 浮屏挂件」一样属于纯本地一栏，任何账号状态下都能看。
 *
 * 图片本身仍走 `weq-media://redbag?id=<skinId>&v=<preview|popup|background|image>`：
 * 由主进程取字节并落盘缓存（`redpack` 子目录），渲染进程不直连 CDN，也就不必为它
 * 再放开一段 CSP。
 */

import { OperationError } from '@weq/service';
import { z } from 'zod/v3';
import { listRedPackSkins, type RedPackSkinVariant } from '../../redpack_catalog';
import { requireQqOnlineSession, requireServices } from './account_shared';
import { procedure, router } from '../trpc';

/** 展柜卡片只需要这几个字段；图字段给的是**字段名**，渲染层自己去拼 media URL。 */
export interface RedPackSkinCard {
  id: number;
  name: string;
  /** 可用的图字段（可能为空数组 —— 目录里这一只没有任何图）。 */
  variants: RedPackSkinVariant[];
  jumpText: string;
  jumpUrl: string;
  /** 我的封面：服务端下发的有效期文案（f20）。 */
  validity?: string;
  /** 我的封面：有效期截止 Unix 秒（f22）。 */
  expiresAt?: number;
  /** 我的封面：状态标记（f23，样本中 1=可用、0=已失效）。 */
  active?: number;
}

const VARIANTS: RedPackSkinVariant[] = ['preview', 'popup', 'background', 'image'];

export const redpackRouter = router({
  /**
   * 本地红包封面目录。`keyword` 为空时返回全部（按 id 升序）。
   *
   * 只做纯内存过滤 —— skins.json 首次访问解析一次，之后都走缓存。
   */
  catalog: procedure
    .input(z.object({ keyword: z.string().max(64).default('') }).default({ keyword: '' }))
    .query(({ input }) => {
      const result = listRedPackSkins(input.keyword);
      const skins: RedPackSkinCard[] = result.skins.map((skin) => ({
        id: skin.id,
        name: skin.name,
        variants: VARIANTS.filter((variant) => Boolean(skin[variant])),
        jumpText: skin.jumpText,
        jumpUrl: skin.jumpUrl,
      }));
      return {
        skins,
        /** 目录里的总条目数（不受 keyword 影响）。 */
        total: result.total,
        /** skins.json 的抓取时间（unix 秒），0 表示文件里没写。 */
        generatedAt: result.generatedAt,
      };
    }),

  /**
   * 把目录里的红包封面添加到当前账号（`SsoAddSkin`）。
   *
   * 需要在线且已注入的 QQ（走 hook 上的 `sendPacket`）。业务拒绝不抛异常，
   * 原样返回 `{ ok, code, message }`，让前端 toast 展示服务端原因。
   */
  add: procedure
    .input(z.object({ skinId: z.number().int().min(1).max(0xffffffff) }))
    .mutation(async ({ input }) => {
      const services = requireServices();
      requireQqOnlineSession(services);
      const pid = services.accountConfig.getRecord()?.qqPid;
      if (!pid) throw new OperationError('需要先登录该账号的 QQ 客户端。', 'expected');
      return services.redbag.addSkin(input.skinId, pid);
    }),

  /**
   * 查询当前账号已拥有的红包封面（`SsoGetUserSkin`）。
   *
   * 同样需要在线且已注入的 QQ。返回结构与展柜卡片对齐，名称/图字段/跳转之外
   * 附带有效期与状态，渲染层无需了解协议字段编号。
   */
  owned: procedure.query(async () => {
    const services = requireServices();
    requireQqOnlineSession(services);
    const pid = services.accountConfig.getRecord()?.qqPid;
    if (!pid) throw new OperationError('需要先登录该账号的 QQ 客户端。', 'expected');
    const result = await services.redbag.ownedSkins(pid);
    const skins: RedPackSkinCard[] = [...result.skins]
      .sort((left, right) => right.id - left.id)
      .map((skin) => ({
        id: skin.id,
        name: skin.name,
        variants: VARIANTS.filter((variant) => Boolean(skin[variant])),
        jumpText: skin.jump.label,
        jumpUrl: skin.jump.url,
        validity: skin.validity,
        expiresAt: skin.expiresAt,
        active: skin.active,
      }));
    return {
      code: result.code,
      currentSkinId: result.currentSkinId,
      skins,
    };
  }),
});
