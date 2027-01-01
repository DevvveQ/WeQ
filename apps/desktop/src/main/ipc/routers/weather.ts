import { z } from 'zod/v3';
import { fetchStatusWeatherByLocation } from '@weq/service';
import { procedure, router } from '../trpc';

/**
 * 天气实况：按前端显式授权取得的坐标查询，不依赖 QQ 账号会话。
 * 只返回地区名称与天气，不在主进程保存坐标。
 */
export const weatherRouter = router({
  currentByLocation: procedure
    .input(
      z.object({
        latitude: z.number().finite().min(-90).max(90),
        longitude: z.number().finite().min(-180).max(180),
      }),
    )
    .query(({ input }) => fetchStatusWeatherByLocation(input.latitude, input.longitude)),
});
