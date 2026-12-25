import { observable } from '@trpc/server/observable';
import { z } from 'zod/v3';
import { getHost } from '@weq/service';
import { remoteRuntime } from '../../remote/runtime';
import { getAppContext } from '../../context/app_context';
import { procedure, router } from '../trpc';
import {
  remoteAccountAccessDecisionInput,
  remoteInviteInput,
  remoteLanPortSchema,
  remoteConnectionMode,
  remotePairingDecisionInput,
  remoteTailscaleOptionsInput,
} from '../../../shared/remote_bootstrap';
import {
  desktopServiceCommand,
  desktopWebStatus,
  desktopWebToken,
  setDesktopWebAutoStart,
  setDesktopWebEnabled,
} from '../../desktop_services/host';

// 权限与防失联拦截统一在 shared/remote_capabilities.ts 与 trpc.ts 中间件执行。

const dismissedPairingBanners = new Set<string>();
const pairingBannerListeners = new Set<(ids: string[]) => void>();

function savedRemoteAccounts() {
  return desktopServiceCommand<
    { configId: string; uin: string; displayName: string; static: boolean }[]
  >('remote.accounts', undefined, () => []);
}

export const remoteRouter = router({
  webStatus: procedure.query(() => desktopWebStatus()),
  setWebEnabled: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => setDesktopWebEnabled(input.enabled)),
  setWebAutoStart: procedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ input }) => setDesktopWebAutoStart(input.enabled)),
  webToken: procedure.mutation(() => desktopWebToken()),
  status: procedure.query(() =>
    desktopServiceCommand('remote.status', undefined, () => remoteRuntime.status()),
  ),
  pairingBannersChanged: procedure.subscription(() =>
    observable<string[]>((emit) => {
      const receive = (ids: string[]) => emit.next(ids);
      pairingBannerListeners.add(receive);
      receive([...dismissedPairingBanners]);
      return () => pairingBannerListeners.delete(receive);
    }),
  ),
  dismissPairingBanner: procedure.input(z.string().uuid()).mutation(({ input }) => {
    if (dismissedPairingBanners.has(input)) return;
    dismissedPairingBanners.add(input);
    if (dismissedPairingBanners.size > 256)
      dismissedPairingBanners.delete(dismissedPairingBanners.values().next().value!);
    const ids = [...dismissedPairingBanners];
    for (const receive of pairingBannerListeners) receive(ids);
  }),
  setEnabled: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) =>
    desktopServiceCommand(
      'remote.enabled',
      {
        enabled: input.enabled,
        configId: getAppContext().services?.accountConfig.getConfigId() ?? null,
      },
      async () => {
        if (input.enabled) await remoteRuntime.start();
        else remoteRuntime.stop(true);
        return remoteRuntime.status();
      },
    ),
  ),
  setMode: procedure
    .input(z.object({ mode: remoteConnectionMode }))
    .mutation(({ input }) =>
      desktopServiceCommand('remote.mode', input.mode, () => remoteRuntime.setMode(input.mode)),
    ),
  setLanPort: procedure.input(z.object({ port: remoteLanPortSchema })).mutation(({ input }) =>
    desktopServiceCommand('remote.lanPort', input.port, async () => {
      await remoteRuntime.setLanPort(input.port);
      return remoteRuntime.status();
    }),
  ),
  setTailscaleEnabled: procedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) =>
    desktopServiceCommand('remote.tailscale', input.enabled, async () => {
      await remoteRuntime.setTailscaleEnabled(input.enabled);
      return remoteRuntime.status();
    }),
  ),
  setTailscaleOptions: procedure.input(remoteTailscaleOptionsInput).mutation(({ input }) =>
    desktopServiceCommand('remote.tailscaleOptions', input, async () => {
      await remoteRuntime.setTailscaleOptions(input);
      return remoteRuntime.status();
    }),
  ),
  changeNetwork: procedure.mutation(() =>
    desktopServiceCommand('remote.changeNetwork', undefined, () => remoteRuntime.changeNetwork()),
  ),
  refreshNetwork: procedure.mutation(() =>
    desktopServiceCommand('remote.refreshNetwork', undefined, () => remoteRuntime.refreshNetwork()),
  ),
  openLogin: procedure.mutation(async () => {
    const status = await desktopServiceCommand('remote.status', undefined, () =>
      remoteRuntime.status(),
    );
    const url = status.network.authUrl;
    if (!url || new URL(url).protocol !== 'https:')
      throw new Error('尚未获取到登录链接：电脑暂时无法访问 Tailscale 控制面，请稍后重试。');
    await getHost().openExternal(url);
  }),
  invite: procedure
    .input(remoteInviteInput)
    .mutation(({ input }) =>
      desktopServiceCommand('remote.invite', input, () => remoteRuntime.invite(input)),
    ),
  decide: procedure
    .input(remotePairingDecisionInput)
    .mutation(({ input }) =>
      desktopServiceCommand('remote.decide', input, () =>
        remoteRuntime.pairing.decide(input.id, input.approve, input.configIds),
      ),
    ),
  revoke: procedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(({ input }) =>
      desktopServiceCommand('remote.revoke', input.id, () =>
        remoteRuntime.pairing.revoke(input.id),
      ),
    ),
  decideAccountAccess: procedure.input(remoteAccountAccessDecisionInput).mutation(({ input }) =>
    desktopServiceCommand('remote.decideAccountAccess', input, () => {
      throw new Error('账号访问申请已失效。');
    }),
  ),
  accounts: procedure.query(() => savedRemoteAccounts()),
  pairingAccounts: procedure.query(async () => {
    const accounts = await savedRemoteAccounts();
    const currentConfigId = getAppContext().services?.accountConfig.getConfigId() ?? null;
    return { accounts, currentConfigId };
  }),
  setAccountConfigIds: procedure
    .input(z.object({ id: z.string().uuid(), configIds: z.array(z.string()).max(256) }))
    .mutation(({ input }) =>
      desktopServiceCommand('remote.accountConfigIds', input, () =>
        remoteRuntime.pairing.setAccountConfigIds(input.id, input.configIds),
      ),
    ),
});
