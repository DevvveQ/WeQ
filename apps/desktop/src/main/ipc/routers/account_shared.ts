/**
 * 账号领域路由共用的上下文守卫、输入校验与发送/位置中间件。
 *
 * 供 `account.ts` 及其拆出的领域子路由（`account_send` / `account_location` /
 * `account_collection` / `account_conversations`）复用，保持对外 tRPC 路径 100% 兼容。
 */

import { isTemporaryChatRoute } from '@weq/codec';
import { databaseRequestSignal, withDatabasePriority } from '@weq/db';
import { OperationError } from '@weq/service';
import { directoryUnreadKey, newerReadPosition } from '@weq/service/client-preferences';
import { z } from 'zod/v3';
import { requireQqOnlineSession as assertQqOnlineSession } from '../../account_resource_exports';
import { accountUploadPersistence } from '../../browser_files';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { BROWSER_FILE_MAX_BYTES } from '../../../shared/browser_file_upload';
import { outgoingGuard, outgoingProcedure } from '../outgoing_receipts';
import { procedure } from '../trpc';
import { FileUploadStaging, StagedUploadUnavailable } from './album_video_staging';
import { boundClientState } from './client_state';
import { exportAccountBindingInput } from './export_save';

export { exportAccountBindingInput };

export function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

export function requireQqOnlineSession(services = requireServices()): void {
  assertQqOnlineSession(services);
}

export function currentDraftState() {
  const context = getAppContext();
  const uin = context.account?.context.uin;
  const configId = context.services?.accountConfig.getRecord()?.configId;
  if (!uin || !configId) throw new Error('账号尚未就绪');
  return boundClientState({ expectedAccountUin: uin, expectedAccountConfigId: configId });
}

export function requireExpectedAccount(
  expected?: string,
  expectedConfigId?: string,
): AccountServices {
  const ctx = getAppContext();
  if (expected && String(ctx.account?.context.uin ?? '') !== expected)
    throw new DOMException('账号已切换，已停止操作', 'AbortError');
  if (expectedConfigId && ctx.services?.accountConfig.getRecord()?.configId !== expectedConfigId)
    throw new DOMException('账号数据源已切换，已停止操作', 'AbortError');
  return requireServices();
}

export const directoryProcedure = procedure.use(({ next }) =>
  withDatabasePriority('background', () => next()),
);

/** 账号切换防串读守卫；msg.db 读前屏障已下沉至 AccountSession（并在窗口/目录入口协同检查）。 */
export async function withAccountRead<T>(
  input: { expectedAccountUin?: string; expectedAccountConfigId?: string } | undefined,
  read: (services: AccountServices) => Promise<T>,
  schedule?: (services: AccountServices, run: () => Promise<T>) => Promise<T>,
): Promise<T> {
  const services = requireExpectedAccount(
    input?.expectedAccountUin,
    input?.expectedAccountConfigId,
  );
  const account = getAppContext().account;
  const configId = services.accountConfig?.getRecord()?.configId;
  const assertCurrent = () => {
    if (
      requireExpectedAccount(input?.expectedAccountUin, input?.expectedAccountConfigId) !==
        services ||
      services.accountConfig?.getRecord()?.configId !== configId
    )
      throw new Error('账号数据源已切换，已丢弃旧消息结果');
  };
  const guardedRead = () => {
    const ready = account?.beforeMessageWindowRead?.();
    if (ready === undefined || ready === true) return read(services);
    return Promise.resolve(ready).then((available) => {
      databaseRequestSignal()?.throwIfAborted();
      assertCurrent();
      if (!available) throw new OperationError('消息库正在更新，请稍后重试。', 'unavailable');
      return read(services);
    });
  };
  const result = await (schedule ? schedule(services, guardedRead) : guardedRead());
  assertCurrent();
  return result;
}

/** 群临时会话的来源群号（会话行 60001）；与 `MessageSendService` 的 `GroupTempSource` 一致。 */
export const tempGroupCodeInput = z
  .union([z.string().min(1), z.number()])
  .refine(
    (value) =>
      /^\d+$/.test(String(value).trim()) &&
      Number.isSafeInteger(Number(value)) &&
      Number(value) > 0,
    '临时会话来源群号无效。',
  )
  .optional();

// 在具体接口的对象解析器丢弃未知字段之前单独检查路由。旧窗口也不能把临时会话发成私聊。
export const chatRouteHints = z.object({
  chatType: z.union([z.number(), z.string()]).optional(),
  tempSourceGroupCode: z.union([z.number(), z.string()]).nullish(),
  tempGroupCode: tempGroupCodeInput,
});

export const sendRouteInput = chatRouteHints.refine(
  (input) => input.tempGroupCode !== undefined || !isTemporaryChatRoute(input),
  '临时会话缺少有效来源群，请从群成员资料重新发起会话。',
);

export const locationRouteInput = chatRouteHints
  .extend({
    expectedAccountConfigId: z.string().min(1).optional(),
  })
  .refine((input) => !isTemporaryChatRoute(input), '临时会话暂不支持发送位置或共享位置。');

export const browserFileBinding = z.object({
  expectedAccountUin: z.string().min(1),
  expectedAccountConfigId: z.string().min(1),
});

export const browserFiles = new FileUploadStaging(30 * 60000, {
  label: '附件',
  minBytes: 1,
  maxBytes: BROWSER_FILE_MAX_BYTES,
  prefix: 'weq-browser-file-',
  fileName: 'attachment',
  persistence: accountUploadPersistence('outgoing-file-transfer'),
});

export const resumeBrowserFileInput = browserFileBinding.extend({ uploadId: z.string().uuid() });

export async function resumeBrowserUpload(
  staging: FileUploadStaging,
  input: z.infer<typeof resumeBrowserFileInput>,
) {
  const current = () =>
    requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  const services = current();
  try {
    const resumed = await staging.resume(services, input.uploadId);
    if (current() !== services) throw new Error('账号已切换，请重新选择附件。');
    return resumed;
  } catch (error) {
    if (error instanceof StagedUploadUnavailable) return null;
    throw error;
  }
}

export interface AccountSendContext {
  services: AccountServices;
  configId: string | undefined;
  qqPid: number | null | undefined;
  /** 发包前复核：outgoing 取消 + 账号/数据源绑定 + 在线会话。 */
  checkCurrent: (command?: string, message?: string) => void;
  /** 发包前复核（含 QQ 进程 PID 不变，用于文件转发与大文件上传）。 */
  checkCurrentWithPid: (command?: string, message?: string) => void;
  /** 发包前复核：outgoing 取消 + 同一账号服务实例。 */
  checkSession: (command?: string, message?: string) => void;
}

const optionalAccountBinding = z.object({
  expectedAccountUin: z.string().min(1).optional(),
  expectedAccountConfigId: z.string().min(1).optional(),
});

const locationAccountBinding = optionalAccountBinding.extend({
  selfUin: z.number().int().safe().positive().optional(),
});

function createSendContext(input: {
  outgoingId?: string;
  expectedAccountUin?: string;
  expectedAccountConfigId?: string;
}): AccountSendContext {
  const services = requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId);
  requireQqOnlineSession(services);
  const configId = services.accountConfig.getRecord()?.configId;
  const qqPid = services.accountConfig.getRecord()?.qqPid;
  return {
    services,
    configId,
    qqPid,
    checkCurrent: (command?: string, message = '账号数据源已切换，已停止发送') => {
      outgoingGuard(input.outgoingId)(command);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services ||
        services.accountConfig.getRecord()?.configId !== configId
      )
        throw new Error(message);
      requireQqOnlineSession(services);
    },
    checkCurrentWithPid: (command?: string, message = '账号数据源已切换，已停止发送文件') => {
      outgoingGuard(input.outgoingId)(command);
      if (
        requireExpectedAccount(input.expectedAccountUin, input.expectedAccountConfigId) !==
          services ||
        services.accountConfig.getRecord()?.configId !== configId ||
        services.accountConfig.getRecord()?.qqPid !== qqPid
      )
        throw new Error(message);
      requireQqOnlineSession(services);
    },
    checkSession: (command?: string, message = '账号已切换，未继续发送。') => {
      outgoingGuard(input.outgoingId)(command);
      if (requireServices() !== services) throw new Error(message);
    },
  };
}

/**
 * 统一发送中间件：收敛 `outgoingProcedure` + 临时会话路由校验 + 账号绑定 + 在线会话断言。
 */
export const sendProcedure = outgoingProcedure
  .input(sendRouteInput)
  .input(optionalAccountBinding)
  .use(({ input, ctx, next }) =>
    next({
      ctx: {
        ...ctx,
        accountSend: createSendContext(input),
      },
    }),
  );

/**
 * 群专属发送中间件（无临时会话场景，如 AI 声聊、群报名）：收敛 `outgoingProcedure` + 账号绑定 + 在线断言。
 */
export const onlineOutgoingProcedure = outgoingProcedure
  .input(optionalAccountBinding)
  .use(({ input, ctx, next }) =>
    next({
      ctx: {
        ...ctx,
        accountSend: createSendContext(input),
      },
    }),
  );

/**
 * 统一位置共享中间件：拒绝临时会话 + 收敛账号绑定（`expectedAccountUin` 或 `selfUin`）+ 在线断言。
 */
export const locationProcedure = procedure
  .input(locationRouteInput)
  .input(locationAccountBinding)
  .use(({ input, ctx, next }) => {
    const expectedUin =
      input.expectedAccountUin ?? (input.selfUin !== undefined ? String(input.selfUin) : undefined);
    const services = requireExpectedAccount(expectedUin, input.expectedAccountConfigId);
    requireQqOnlineSession(services);
    return next({
      ctx: {
        ...ctx,
        accountLocation: { services },
      },
    });
  });

/**
 * 统一位置卡片发送中间件：收敛 `outgoingProcedure` + 拒绝临时会话 + 账号绑定 + 在线断言。
 */
export const locationSendProcedure = outgoingProcedure
  .input(locationRouteInput)
  .input(optionalAccountBinding)
  .use(({ input, ctx, next }) =>
    next({
      ctx: {
        ...ctx,
        accountSend: createSendContext(input),
      },
    }),
  );

export function directoryReadPositions(
  state: ReturnType<typeof currentDraftState>,
  kind: string,
  latest: Record<string, string>,
): Record<string, string> {
  const reads = state.snapshot().records.reads ?? {};
  // 首次启用只建立当前历史基线；以后新增的消息按独立阅读水位计数。
  if (!reads[`initialized:${kind}`]) {
    state.records('reads', { ...latest, [`initialized:${kind}`]: '1' }, true);
    return state.snapshot().records.reads as Record<string, string>;
  }
  return reads as Record<string, string>;
}

export async function directoryUnread(
  reads: Record<string, string>,
  key: string,
  position: string,
  countAfter: (after: string) => number | Promise<number>,
) {
  const after = reads[key] ?? '0';
  const count = newerReadPosition(position, after) ? await countAfter(after) : 0;
  return {
    directoryRead: { key, position },
    unreadCount: Math.max(count, reads[directoryUnreadKey(key)] ? 1 : 0),
  };
}
