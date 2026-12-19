import { z } from 'zod/v3';
import { observable } from '@trpc/server/observable';
import { procedure, router } from './trpc';

const receiptInput = z.object({ channel: z.string().uuid(), token: z.string().uuid() });
type Receipt = z.infer<typeof receiptInput>;
const KEEP_MS = 5 * 60_000;
const LIMIT = 512;

/** 仅保存随机回执，不保存正文；有界重放覆盖订阅迟到和短暂断线。 */
export class OutgoingReceipts {
  private received = new Map<string, Receipt & { at: number }>();
  private listeners = new Set<{ channel: string; notify: (token: string) => void }>();

  private prune() {
    const cutoff = Date.now() - KEEP_MS;
    for (const [key, receipt] of this.received) {
      if (receipt.at > cutoff) break;
      this.received.delete(key);
    }
  }

  accept(receipt: Receipt) {
    this.prune();
    const key = `${receipt.channel}:${receipt.token}`;
    if (this.received.has(key)) return;
    while (this.received.size >= LIMIT) this.received.delete(this.received.keys().next().value!);
    this.received.set(key, { ...receipt, at: Date.now() });
    for (const listener of this.listeners)
      if (listener.channel === receipt.channel) listener.notify(receipt.token);
  }

  subscribe(channel: string, notify: (token: string) => void): () => void {
    this.prune();
    const listener = { channel, notify };
    this.listeners.add(listener);
    for (const receipt of this.received.values())
      if (receipt.channel === channel) notify(receipt.token);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

const receipts = new OutgoingReceipts();

export class OutgoingCancelledError extends Error {
  readonly code = 'WEQ_OUTGOING_CANCELLED';
  constructor() {
    super('已取消发送');
  }
}

export type OutgoingCancelResult = 'cancelled' | 'upload-stopped' | 'submitted' | 'missing';
type Operation = {
  scope: string;
  controller: AbortController;
  submitted: boolean;
  upload: boolean;
  finished: boolean;
  at: number;
};

/** 每次发送尝试独立登记。取消早于 RPC 到达也有效；已提交的请求不会因为取消被重试。 */
export class OutgoingControls {
  private readonly operations = new Map<string, Operation>();
  constructor(private readonly now = Date.now) {}

  private prune() {
    const cutoff = this.now() - KEEP_MS;
    for (const [id, item] of this.operations) {
      if (item.at <= cutoff) this.operations.delete(id);
    }
  }

  begin(id: string, scope: string): AbortSignal {
    this.prune();
    const existing = this.operations.get(id);
    if (existing && existing.scope !== scope) throw new Error('发送请求不属于当前账号。');
    if (existing) return existing.controller.signal;
    while (this.operations.size >= LIMIT)
      this.operations.delete(this.operations.keys().next().value!);
    const controller = new AbortController();
    this.operations.set(id, {
      scope,
      controller,
      submitted: false,
      upload: false,
      finished: false,
      at: this.now(),
    });
    return controller.signal;
  }

  cancel(id: string, scope: string): OutgoingCancelResult {
    this.prune();
    const existing = this.operations.get(id);
    if (existing && existing.scope !== scope) return 'missing';
    if (existing?.controller.signal.aborted)
      return existing.submitted ? 'upload-stopped' : 'cancelled';
    if (existing?.finished && !existing.upload) return existing.submitted ? 'submitted' : 'missing';
    if (existing?.submitted && !existing.upload) return 'submitted';
    if (!existing) this.begin(id, scope);
    const item = this.operations.get(id)!;
    item.controller.abort(new OutgoingCancelledError());
    return item.submitted ? 'upload-stopped' : 'cancelled';
  }

  check(id: string) {
    const item = this.operations.get(id);
    if (item?.controller.signal.aborted)
      throw item.controller.signal.reason ?? new OutgoingCancelledError();
  }

  submitted(id: string) {
    const item = this.operations.get(id);
    if (item) {
      item.submitted = true;
      item.at = this.now();
    }
  }

  upload(id: string, active: boolean) {
    const item = this.operations.get(id);
    if (item) {
      item.upload = active;
      item.at = this.now();
    }
  }

  signal(id: string): AbortSignal | undefined {
    return this.operations.get(id)?.controller.signal;
  }

  finish(id: string) {
    const item = this.operations.get(id);
    if (item) {
      item.finished = true;
      item.at = this.now();
    }
  }
}

export const outgoingControls = new OutgoingControls();

/** 只识别真正投递消息的命令；上传申请、长消息上传与 finalize 不算提交。 */
export function outgoingSubmission(command: string): boolean {
  return (
    command === 'MessageSvc.PbSendMsg' ||
    command === 'trpc.qq_lbs.qq_lbs_ark.LocationArk.SsoSendMessage' ||
    /^OidbSvcTrpcTcp\.0x(?:6d9_4|93d7_1|929b_0|dc2_34|921b_0)$/i.test(command)
  );
}

export function outgoingGuard(id?: string) {
  const check = (command?: string) => {
    if (!id) return;
    outgoingControls.check(id);
    if (command && outgoingSubmission(command)) outgoingControls.submitted(id);
  };
  return check;
}

// 回执只表示完整发送请求已到宿主，不代表 QQ 已接收或消息已发送成功。
export const outgoingProcedure = procedure
  .input(
    z.object({
      outgoingReceipt: receiptInput.optional(),
      outgoingId: z.string().uuid().optional(),
      outgoingScope: z.string().min(1).optional(),
    }),
  )
  .use(async ({ input, next }) => {
    if (input.outgoingReceipt) receipts.accept(input.outgoingReceipt);
    if (!input.outgoingId) return next();
    if (!input.outgoingScope) throw new Error('发送请求缺少账号范围。');
    outgoingControls.begin(input.outgoingId, input.outgoingScope);
    try {
      return await next();
    } finally {
      outgoingControls.finish(input.outgoingId);
    }
  });

export const outgoingRouter = router({
  onReceived: procedure
    .input(z.object({ channel: z.string().uuid() }))
    .subscription(({ input }) =>
      observable<string>((emit) => receipts.subscribe(input.channel, (token) => emit.next(token))),
    ),
});
