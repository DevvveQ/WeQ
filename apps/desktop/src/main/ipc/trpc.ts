/**
 * tRPC server setup for the Electron main process.
 *
 * Uses superjson transformer to handle bigint, Date, and other non-JSON types.
 * electron-trpc 0.7 + tRPC v11 requires an explicit transformer on both sides.
 */

import type { StartupBackupProbe } from '../static_account_identity_migration';
import { initTRPC, TRPCError } from '@trpc/server';
import { isObservable, observable } from '@trpc/server/observable';
import superjson from 'superjson';
import { WebAccessError } from '@weqbot/protocol/web';
import { networkScope } from '@weq/service/network-scope';
import { transferRestricted } from '@weq/service/transfer-policy';
import { withHost, logRequest, type HostBridge } from '@weq/service';
import { maintenanceProcedures, runtimeMaintenance } from '../runtime_maintenance';
import { pickedBrowserFiles } from '../browser_files';
import { type AccountRuntime, currentAccountRuntime } from '../context/account_runtime';
import { currentSendOrigin, withSendOrigin } from '../send_origin';
import type { MessageSendOrigin } from '../../shared/message_device_source';
import {
  LOCKOUT_UNSUPPORTED_MESSAGE,
  REMOTE_UNSUPPORTED_MESSAGE,
  remoteProcedureUnavailable,
  webProcedureUnavailable,
} from '../../shared/remote_capabilities';

export interface RpcContext {
  startupProbe?: StartupBackupProbe;
  networkClientId?: string;
  authorize?: () => void;
  host?: HostBridge;
  accountRuntime?: AccountRuntime;
  sendOrigin?: MessageSendOrigin;
}

const t = initTRPC.context<RpcContext>().create({
  transformer: superjson,
});

export const router = t.router;
const accountWindowOnly = new Set([
  'bootstrap.openAccount',
  'bootstrap.openStaticAccount',
  'bootstrap.closeAccount',
  'bootstrap.deleteAccountConfig',
  'bootstrap.desktopStartup',
  'bootstrap.setAutoEnter',
  'bootstrap.clearAutoEnter',
  'bootstrap.applyBackupLive',
]);
export const procedure = t.procedure.use(({ ctx, next, path, type, rawInput }) => {
  const runtime = ctx.accountRuntime ?? currentAccountRuntime();
  return runtime.run(async () => {
    const result = await logRequest(
      'trpc',
      path,
      type,
      async () => {
        ctx.authorize?.();
        if (ctx.host?.accountScoped && accountWindowOnly.has(path))
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: '请通过账号选择页切换或关闭网页会话。',
          });
        if (ctx.host?.remoteClient) {
          if (remoteProcedureUnavailable(path, rawInput, Boolean(ctx.host.accountScoped)))
            throw new TRPCError({ code: 'FORBIDDEN', message: REMOTE_UNSUPPORTED_MESSAGE });
        } else if (ctx.authorize && webProcedureUnavailable(path, rawInput)) {
          throw new TRPCError({ code: 'FORBIDDEN', message: LOCKOUT_UNSUPPORTED_MESSAGE });
        }
        const invoke = async () => {
          const outcome = await withSendOrigin(ctx.sendOrigin ?? currentSendOrigin(), () =>
            networkScope.run(
              {
                clientId: ctx.networkClientId,
                restricted: transferRestricted(ctx.networkClientId),
                intent: type === 'mutation' ? 'interactive' : 'prefetch',
              },
              () => (ctx.host ? withHost(ctx.host, () => next()) : next()),
            ),
          );
          if (
            !outcome.ok &&
            outcome.error.code === 'INTERNAL_SERVER_ERROR' &&
            outcome.error.cause instanceof WebAccessError
          ) {
            return {
              ...outcome,
              error: new TRPCError({
                code: 'FORBIDDEN',
                message: outcome.error.cause.message,
                cause: outcome.error.cause,
              }),
            };
          }
          return outcome;
        };
        const run = () =>
          type === 'subscription' ? invoke() : pickedBrowserFiles.withPaths(rawInput, invoke);
        return type === 'subscription' ||
          maintenanceProcedures.has(path) ||
          maintenanceProcedures.has(path.split('.').at(-1) ?? path)
          ? run()
          : runtimeMaintenance.operation(run, path);
      },
      (result) => (result.ok ? undefined : result.error),
    );
    if (type !== 'subscription' || !result.ok || !isObservable(result.data)) return result;
    const source = result.data;
    // electron-trpc 在中间件返回后才订阅，也可能从窗口销毁事件中取消订阅。
    const data = observable((observer) => {
      const subscription = runtime.run(() => source.subscribe(observer));
      return runtime.bind(() => subscription.unsubscribe());
    });
    return { ...result, data };
  });
});
