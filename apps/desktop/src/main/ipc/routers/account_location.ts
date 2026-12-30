/**
 * 账号位置子路由：位置卡片、腾讯位置服务搜索/逆地理与位置共享房间（QQLBSShareSvc）。
 *
 * 通过 `locationProcedure` / `locationSendProcedure` 统一收敛临时会话守卫、
 * 账号绑定、在线会话断言与 `outgoingProcedure`（补齐 `sendLocationShareCard` 的发送取消守卫）。
 */

import { observable } from '@trpc/server/observable';
import type { LocationShareEvent } from '@weqbot/protocol';
import { z } from 'zod/v3';
import { procedure } from '../trpc';
import { locationProcedure, locationSendProcedure, requireServices } from './account_shared';

const target = z.object({
  scene: z.enum(['c2c', 'group']),
  peer: z.number().int().safe().positive(),
  selfUin: z.number().int().safe().positive(),
});
const operation = target.extend({
  longitude: z.number(),
  latitude: z.number(),
  interval: z.number().int().min(1).max(60).optional(),
});

export const accountLocationProcedures = {
  /** 发一张位置卡片（trpc `LocationArk.SsoSendMessage`）。 */
  sendLocationArkCard: locationSendProcedure
    .input(
      z.object({
        peerType: z.enum(['c2c', 'group']),
        targetId: z.string().min(1),
        address: z.string().min(1),
        region: z.string().min(1),
        latitude: z.string().min(1),
        longitude: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkSession } = ctx.accountSend;
      return services.messageSend.sendLocationCard({
        ...input,
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送卡片。'),
      });
    }),

  /** 位置卡片面板的地点搜索（腾讯位置服务关键词输入提示，纯公网只读，不要求 QQ 在线）。 */
  lbsSuggestPlaces: procedure
    .input(
      z.object({
        keyword: z.string().min(1),
        /** 当前地图中心，用于按距离排序（latitude 在前，别写反）。 */
        latitude: z.number().optional(),
        longitude: z.number().optional(),
        region: z.string().optional(),
        limit: z.number().int().min(1).max(20).optional(),
      }),
    )
    .query(({ input }) =>
      requireServices().lbs.suggestPlaces({
        keyword: input.keyword,
        ...(input.latitude !== undefined ? { latitude: input.latitude } : {}),
        ...(input.longitude !== undefined ? { longitude: input.longitude } : {}),
        ...(input.region ? { region: input.region } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }),
    ),

  /** 位置卡片面板的逆地址解析（不要求 QQ 在线）。 */
  lbsReverseGeocode: procedure
    .input(z.object({ latitude: z.number(), longitude: z.number() }))
    .query(({ input }) =>
      requireServices().lbs.reverseGeocode({
        latitude: input.latitude,
        longitude: input.longitude,
      }),
    ),

  // ---- 位置共享（QQLBSShareSvc） ----

  locationShareEvents: locationProcedure
    .input(target)
    .subscription(({ ctx, input }) =>
      observable<LocationShareEvent>((emit) =>
        ctx.accountLocation.services.qqClientSync?.subscribeLocation(
          input.scene,
          input.peer,
          (event) => emit.next(event),
        ),
      ),
    ),

  locationShareStart: locationProcedure
    .input(operation.extend({ join: z.boolean().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { locationShare } = ctx.accountLocation.services;
      const result = await locationShare.start(input);
      // WeQ 经 nt_helper 借用桌面端凭据走未注册旁路连接建房，服务端不会自动投递通知卡
      // （本机 QQ 代理实时推送仅监听下行，不改变建房链路），因此发起时始终需补发卡片。
      return { ...result, sendCard: !input.join };
    }),

  locationShareStop: locationProcedure
    .input(operation)
    .mutation(({ input, ctx }) => ctx.accountLocation.services.locationShare.stop(input)),

  /** 上报一次自己的坐标；响应里的 `interval` 是服务端要求的下次间隔（秒）。 */
  locationShareReport: locationProcedure
    .input(
      z.object({
        scene: z.enum(['c2c', 'group']),
        peer: z.number().int().safe().positive(),
        selfUin: z.number().int().safe().positive(),
        longitude: z.number(),
        latitude: z.number(),
        extra: z.number().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) =>
      ctx.accountLocation.services.locationShare.report({
        scene: input.scene,
        peer: input.peer,
        selfUin: input.selfUin,
        longitude: input.longitude,
        latitude: input.latitude,
        ...(input.extra !== undefined ? { extra: input.extra } : {}),
      }),
    ),

  /** 查询房间里所有成员的坐标。 */
  locationShareQuery: locationProcedure
    .input(
      z.object({
        scene: z.enum(['c2c', 'group']),
        peer: z.number().int().safe().positive(),
        selfUin: z.number().int().safe().positive(),
        mode: z.union([z.literal(0), z.literal(1)]).optional(),
      }),
    )
    .query(async ({ input, ctx }) =>
      ctx.accountLocation.services.locationShare.query({
        scene: input.scene,
        peer: input.peer,
        selfUin: input.selfUin,
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
      }),
    ),

  /** 发「发起了位置共享」消息卡片；经 `locationSendProcedure` 补齐 `outgoingProcedure` 取消守卫。 */
  sendLocationShareCard: locationSendProcedure
    .input(
      z.object({
        scene: z.enum(['c2c', 'group']),
        /** 私聊：对端 QQ 号。群聊：群号。 */
        targetId: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { services, checkSession } = ctx.accountSend;
      checkSession(undefined, '账号已切换，未继续发送卡片。');
      return services.messageSend.sendElements({
        peerType: input.scene === 'group' ? 'group' : 'c2c',
        targetId: input.targetId,
        elements: services.locationShare.buildShareCardElements(input.scene, input) as never,
        beforeSend: (command?: string) => checkSession(command, '账号已切换，未继续发送卡片。'),
      });
    }),
};
