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
import {
  CollectionCloudError,
  OperationError,
  stopOptionalOnlineRead,
  withHost,
  logRequest,
  type CollectionCloudErrorCode,
  type HostBridge,
} from '@weq/service';
import {
  formatZodIssuesForUser,
  isZodErrorLike,
  sanitizeRawErrorMessage,
  type UserErrorTechnicalDetails,
} from '../../shared/user_error';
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

export interface CollectionCloudErrorWire {
  code: CollectionCloudErrorCode;
  cloudUnavailable: boolean;
  retryAfterMs?: number;
  upstreamCode?: number;
}

export interface RpcContext {
  startupProbe?: StartupBackupProbe;
  networkClientId?: string;
  authorize?: () => void;
  host?: HostBridge;
  accountRuntime?: AccountRuntime;
  sendOrigin?: MessageSendOrigin;
  /** 请求级取消信号（HTTP 连接关闭或 Electron WebContents 销毁/导航时中止）。 */
  signal?: AbortSignal;
}

const t = initTRPC.context<RpcContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error, type }) {
    const cloudCause = error.cause instanceof CollectionCloudError ? error.cause : null;
    const operationCause = error.cause instanceof OperationError ? error.cause : null;
    let formattedMessage = shape.message;
    let technicalDetails: UserErrorTechnicalDetails | undefined;

    if (isZodErrorLike(error.cause)) {
      const formatted = formatZodIssuesForUser(error.cause.issues, {
        path: shape.data.path ?? undefined,
      });
      formattedMessage = formatted.message;
      technicalDetails = formatted.technicalDetails;
    } else if (!operationCause) {
      const cause = error.cause;
      const causeObj =
        cause && typeof cause === 'object' ? (cause as unknown as Record<string, unknown>) : null;
      const causeName = typeof causeObj?.name === 'string' ? causeObj.name : '';
      const causeCode = typeof causeObj?.code === 'string' ? causeObj.code : '';
      const isNativeEngineCause =
        /^(TypeError|ReferenceError|RangeError|SyntaxError)$/.test(causeName) ||
        /^SQLITE_[A-Z_]+$/.test(causeCode);
      const diagnosticSource = isNativeEngineCause
        ? typeof causeObj?.stack === 'string' && causeObj.stack.trim()
          ? causeObj.stack
          : `${causeCode || causeName}: ${typeof causeObj?.message === 'string' ? causeObj.message : shape.message}`
        : shape.message;
      const sanitized = sanitizeRawErrorMessage(diagnosticSource);
      if (sanitized.technicalDetails) {
        formattedMessage = sanitized.message;
        technicalDetails = {
          ...sanitized.technicalDetails,
          code: sanitized.technicalDetails.code ?? (causeCode || error.code),
          ...(shape.data.path ? { path: shape.data.path } : {}),
        };
      }
    }

    return {
      ...shape,
      message: formattedMessage,
      data: {
        ...shape.data,
        ...(technicalDetails ? { technicalDetails } : {}),
        ...(type === 'query' && stopOptionalOnlineRead(error.cause) ? { skipAutoRetry: true } : {}),
        ...(cloudCause
          ? {
              collectionCloudError: {
                code: cloudCause.code,
                cloudUnavailable: cloudCause.cloudUnavailable,
                ...(cloudCause.retryAfterMs !== undefined
                  ? { retryAfterMs: cloudCause.retryAfterMs }
                  : {}),
                ...(cloudCause.upstreamCode !== undefined
                  ? { upstreamCode: cloudCause.upstreamCode }
                  : {}),
              } satisfies CollectionCloudErrorWire,
            }
          : {}),
      },
    };
  },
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

function isMaintenanceExempt(path: string): boolean {
  return (
    maintenanceProcedures.has(path) || maintenanceProcedures.has(path.split('.').at(-1) ?? path)
  );
}

export const procedure = t.procedure.use(({ ctx, next, path, type, rawInput }) => {
  const runtime = ctx.accountRuntime ?? currentAccountRuntime();
  const sendOrigin = ctx.sendOrigin ?? currentSendOrigin();
  const scopeConfig = () => ({
    clientId: ctx.networkClientId,
    restricted: transferRestricted(ctx.networkClientId),
    intent: (type === 'mutation' ? 'interactive' : 'prefetch') as 'interactive' | 'prefetch',
  });
  const runInScope = <T>(fn: () => T): T =>
    withSendOrigin(sendOrigin, () =>
      networkScope.run(scopeConfig(), () => (ctx.host ? withHost(ctx.host, fn) : fn())),
    );
  const requestSignal = ctx.signal ?? new AbortController().signal;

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
          const outcome = await runInScope(() => next({ ctx: { ...ctx, signal: requestSignal } }));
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
        return type === 'subscription' || isMaintenanceExempt(path)
          ? run()
          : runtimeMaintenance.operation(run, path);
      },
      (result) => (result.ok ? undefined : result.error),
    );
    if (type !== 'subscription' || !result.ok || !isObservable(result.data)) return result;
    const source = result.data;
    // electron-trpc 与 WS 适配器在中间件返回后才真正触发 subscribe；
    // 在 subscribe 阶段完整绑定 runtime / sendOrigin / networkScope / withHost / logRequest / maintenance。
    const data = observable((observer) => {
      let subscription: { unsubscribe(): void } | undefined;
      let cancelled = false;
      const start = () =>
        runtime.run(() =>
          runInScope(() => {
            if (cancelled) return;
            subscription = source.subscribe(observer);
          }),
        );
      const execute = () =>
        logRequest('trpc', path, 'subscription', async () => {
          if (isMaintenanceExempt(path)) {
            start();
            return;
          }
          await runtimeMaintenance.operation(async () => {
            start();
          }, path);
        });
      void execute().catch((error: unknown) => {
        if (!cancelled) observer.error(error);
      });
      return runtime.bind(() => {
        cancelled = true;
        subscription?.unsubscribe();
      });
    });
    return { ...result, data };
  });
});
