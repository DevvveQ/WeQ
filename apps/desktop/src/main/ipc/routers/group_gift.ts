/**
 * `account.groupGift.*` —— 群礼物面板（只读）。
 *
 * 走裸 SSO `GiftMidgroundPanel.SsoGetSceneItem`（见 `@weqbot/protocol` 的
 * `group-gift-panel`），需要在线 QQ 实例；完全离线模式下直接报错，由渲染层回落到
 * 内置抓包示例并弹错误提示。这里**没有任何写操作**：不下单、不付款。
 */
import { OperationError } from '@weq/service';

import { z } from 'zod/v3';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { fullModeAllowed } from '../../context/full_mode';
import { procedure, router } from '../trpc';

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

/** SSO 发包需要在线 QQ + 未开启完全离线模式。 */
function requireOnline(services = requireServices()): void {
  const record = services.accountConfig.getRecord();
  if (!(record?.qqOnline && record.qqPid)) {
    throw new OperationError('群礼物需要先登录该账号的 QQ 客户端。', 'expected');
  }
  if (!fullModeAllowed(getAppContext())) {
    throw new OperationError(
      '当前未启用 QQ 在线能力，群礼物请在「QQ 能力档位」选择在线模式或完整模式后重试。',
      'expected',
    );
  }
}

export const groupGiftRouter = router({
  /** 拉取某个群的礼物面板：页签 + 每件礼物的价格 / 魅力值 / 预览图。 */
  scene: procedure
    .input(z.object({ groupUin: z.number().int().safe().positive() }))
    .query(async ({ input }) => {
      const services = requireServices();
      requireOnline(services);
      return services.groupGift.getPanel(input.groupUin);
    }),
});
