import { z } from 'zod/v3';
import { procedure, router } from '../trpc';
import { bootstrapRouter } from './bootstrap';
import { accountRouter } from './account';
import { clientStateRouter } from './client_state';
import { runtimeMaintenance } from '../../runtime_maintenance';

/** 复用原有读取，恢复交接未完成时不触碰账号；非必要读取失败仍交给原查询处理。 */
export const startupRouter = router({
  connectionProbe: procedure.query(() => true),
  snapshot: procedure
    .input(z.object({ clientId: z.string().uuid().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const boot = bootstrapRouter.createCaller(ctx);
      const backup = await boot.backupStartup(input);
      if (
        !backup.ok ||
        backup.result?.clientPending ||
        runtimeMaintenance.status().state !== 'ready'
      )
        return { backup, snapshot: null };
      const [native, current, settings, preferences] = await Promise.all([
        boot.nativeStatus(),
        boot.currentAccount(),
        boot.getSettings(),
        Promise.resolve()
          .then(() => clientStateRouter.createCaller(ctx).snapshot())
          .catch(() => undefined),
      ]);
      const config =
        current && !native
          ? await accountRouter
              .createCaller(ctx)
              .getAccountConfig()
              .catch(() => undefined)
          : undefined;
      const home =
        !current && !native
          ? await Promise.all([
              boot.describeInstall().catch(() => undefined),
              boot.listAccountConfigs().catch(() => undefined),
              boot.getAutoEnter({ startup: false }).catch(() => undefined),
            ])
          : null;
      return { backup, snapshot: { native, current, settings, config, home, preferences } };
    }),
  /** 桌面启动单次握手：合并 nativeStatus、desktopStartup、currentAccount、账号配置与本人资料。 */
  desktopBootstrap: procedure.query(async ({ ctx }) => {
    const boot = bootstrapRouter.createCaller(ctx);
    const native = await boot.nativeStatus();
    if (native) {
      return {
        native,
        startup: null,
        current: null,
        config: undefined,
        selfProfile: undefined,
      };
    }
    const startup = await boot.desktopStartup();
    const current = await boot.currentAccount();
    if (!current) {
      return {
        native: null,
        startup,
        current: null,
        config: undefined,
        selfProfile: undefined,
      };
    }
    const account = accountRouter.createCaller(ctx);
    const [config, selfProfile] = await Promise.all([
      Promise.resolve()
        .then(() => account.getAccountConfig())
        .catch(() => undefined),
      account.getSelfProfile().catch(() => undefined),
    ]);
    return { native: null, startup, current, config, selfProfile };
  }),
});
