// @vitest-environment node
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TRPCError } from '@trpc/server';
import { observable } from '@trpc/server/observable';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import {
  optionalReadFailure,
  CollectionCloudError,
  GroupLuckyWordError,
  getHost,
  type HostBridge,
} from '@weq/service';
import { networkScope } from '@weq/service/network-scope';
import { procedure, router } from '../src/main/ipc/trpc';
import { attachWsHandler, createTrpcHandler } from '../src/main/web/trpc_adapter';
import { createQQActionsRouter, type QQActionServices } from '../src/main/ipc/routers/qq_actions';
import { runtimeMaintenance } from '../src/main/runtime_maintenance';

describe('tRPC 基础设施与协议契约（Theme D）', () => {
  it('errorFormatter 透传 CollectionCloudError 结构化字段', () => {
    const testRouter = router({
      failCloud: procedure.query(() => {
        throw new CollectionCloudError('rate-limited', '云端收藏限流', {
          retryAfterMs: 30_000,
          upstreamCode: 429,
        });
      }),
    });

    const cause = new CollectionCloudError('rate-limited', '云端收藏限流', {
      retryAfterMs: 30_000,
      upstreamCode: 429,
    });
    const shape = testRouter.getErrorShape({
      error: Object.assign(new Error(cause.message), {
        name: 'TRPCError',
        code: 'INTERNAL_SERVER_ERROR',
        cause,
      }) as never,
      type: 'query',
      path: 'failCloud',
      input: undefined,
      ctx: undefined,
    });

    expect(shape.data).toMatchObject({
      collectionCloudError: {
        code: 'rate-limited',
        cloudUnavailable: false,
        retryAfterMs: 30_000,
        upstreamCode: 429,
      },
    });
  });

  it('errorFormatter 把 ZodError 转为可读中文摘要并把技术详情放入 data.technicalDetails', () => {
    const { z } = require('zod/v3') as typeof import('zod/v3');
    const schema = z.union([
      z.object({ taskId: z.string().uuid() }),
      z.object({ targets: z.array(z.object({ avatar: z.string().max(8).nullable() })) }),
    ]);
    const parsed = schema.safeParse({
      targets: [{ avatar: 'data:image/svg+xml,too-long-avatar' }],
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const shape = router({}).getErrorShape({
      error: new TRPCError({ code: 'BAD_REQUEST', cause: parsed.error }),
      type: 'mutation',
      path: 'account.calendarOverview.start',
      input: undefined,
      ctx: undefined,
    });

    expect(shape.message).toContain('请求参数校验未通过');
    expect(shape.message).not.toContain('invalid_union');
    expect(shape.data.technicalDetails).toMatchObject({
      kind: 'validation',
      code: 'BAD_REQUEST',
      path: 'account.calendarOverview.start',
    });
    expect(shape.data.technicalDetails?.summary).toContain('targets.0.avatar');
  });

  it('errorFormatter 拦截未包装的原生 JS 引擎异常并收口为系统错误', () => {
    const cause = new TypeError("Cannot read properties of undefined (reading 'foo')");
    const shape = router({}).getErrorShape({
      error: new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause }),
      type: 'query',
      path: 'account.demo',
      input: undefined,
      ctx: undefined,
    });
    expect(shape.message).toBe('操作执行失败，请稍后重试。');
    expect(shape.data.technicalDetails?.kind).toBe('system');
    expect(shape.data.technicalDetails?.raw).toContain('TypeError');
  });

  it('在线查询被拒绝后告知界面停重试，不暴露原始错误', () => {
    const cause = optionalReadFailure('资料', { status: 429, message: 'raw-upstream' });
    const shape = router({}).getErrorShape({
      error: new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause }),
      type: 'query',
      path: 'profile',
      input: undefined,
      ctx: undefined,
    });
    expect(shape.data.skipAutoRetry).toBe(true);
    expect(shape.message).not.toContain('raw-upstream');
  });

  it('subscription 在 subscribe 阶段完整绑定 networkScope、withHost、signal 与 maintenance', async () => {
    const host = { isPackaged: () => true } as HostBridge;
    const seen: {
      clientId?: string;
      hasHost: boolean;
      hasSignal: boolean;
    } = { hasHost: false, hasSignal: false };

    const testRouter = router({
      stream: procedure.subscription(({ ctx }) =>
        observable<{ ok: boolean }>((emit) => {
          seen.clientId = networkScope.getStore()?.clientId;
          seen.hasHost = getHost() === host;
          seen.hasSignal = ctx.signal instanceof AbortSignal;
          emit.next({ ok: true });
          emit.complete();
          return () => {};
        }),
      ),
    });

    const opSpy = vi.spyOn(runtimeMaintenance, 'operation');
    try {
      const caller = testRouter.createCaller({
        host,
        networkClientId: 'ws-client-42',
      });
      const sub$ = await caller.stream();
      const values: Array<{ ok: boolean }> = [];
      await new Promise<void>((resolve, reject) => {
        sub$.subscribe({
          next: (v) => values.push(v),
          error: reject,
          complete: resolve,
        });
      });

      expect(values).toEqual([{ ok: true }]);
      expect(seen).toEqual({
        clientId: 'ws-client-42',
        hasHost: true,
        hasSignal: true,
      });
      expect(opSpy).toHaveBeenCalledWith(expect.any(Function), 'stream');
    } finally {
      opSpy.mockRestore();
    }
  });

  it('WebSocket tRPC 适配器从查询参数提取 networkClientId 并与 HTTP 对齐', async () => {
    let observedClientId: string | undefined;
    let observedSignal: AbortSignal | undefined;

    const testRouter = router({
      probeSub: procedure.subscription(({ ctx }) =>
        observable<{ clientId: string | undefined }>((emit) => {
          observedClientId = networkScope.getStore()?.clientId;
          observedSignal = ctx.signal;
          emit.next({ clientId: observedClientId });
          return () => {};
        }),
      ),
      probeQuery: procedure.query(() => ({ clientId: networkScope.getStore()?.clientId })),
    });

    const auth = {
      isAuthed: () => true,
      watchSession: () => () => {},
    };
    const httpHandler = createTrpcHandler(testRouter, auth);
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/trpc')) {
        httpHandler(req, res);
        return;
      }
      res.writeHead(404).end();
    });
    const closeWs = attachWsHandler(server, testRouter, auth);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      // HTTP header 提取
      const httpRes = await fetch(`http://127.0.0.1:${port}/trpc/probeQuery`, {
        headers: { 'x-weq-client-id': 'http-cid-1' },
      });
      const httpJson = (await httpRes.json()) as {
        result: { data: { json: { clientId?: string } } };
      };
      expect(httpJson.result.data.json.clientId).toBe('http-cid-1');

      // WS query cid 提取与关闭时 signal 中止
      const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc-ws?cid=ws-cid-99`);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const firstData = new Promise<Record<string, unknown>>((resolve, reject) => {
        ws.on('message', (raw) => {
          const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
          if (parsed.error) {
            reject(new Error(JSON.stringify(parsed.error)));
            return;
          }
          if ((parsed.result as { type?: string } | undefined)?.type === 'data') {
            resolve(parsed);
          }
        });
        ws.once('error', reject);
      });
      ws.send(
        JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'subscription',
          params: { path: 'probeSub', input: { json: null } },
        }),
      );
      await firstData;

      expect(observedClientId).toBe('ws-cid-99');
      expect(observedSignal?.aborted).toBe(false);

      const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
      ws.close();
      await closed;
      await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true));
    } finally {
      closeWs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('群幸运字符写接口遇权限错误统一抛 TRPCError(FORBIDDEN)，列表返回 canManage', async () => {
    let role: 'owner' | 'admin' | 'member' = 'member';
    const permErr = () => new GroupLuckyWordError('not admin', 10001, 'permission');
    const services = {
      accountConfig: { getRecord: () => ({ qqPid: 101 }) },
      groupInfo: {
        listGroupDirectory: vi.fn(async () => [{ groupCode: '123', role }]),
      },
      webQuery: {
        getGroupLuckyWordList: vi.fn(async () => ({
          closed: false,
          memberPrivilege: 0,
          equipped: null,
          entries: [],
          total: 0,
          hasMore: false,
        })),
        equipGroupLuckyWord: vi.fn(async () => {
          throw permErr();
        }),
        drawGroupLuckyWord: vi.fn(async () => {
          throw permErr();
        }),
        setGroupLuckyWordEnabled: vi.fn(async () => {
          throw permErr();
        }),
      },
    } as unknown as QQActionServices;

    const r = createQQActionsRouter(
      () => services,
      () => {},
    );
    const caller = r.createCaller({ host: { isPackaged: () => true } as HostBridge });
    const input = { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1', groupId: 123 };

    const memberList = await caller.luckyWordList(input);
    expect(memberList.canManage).toBe(false);

    role = 'admin';
    const adminList = await caller.luckyWordList(input);
    expect(adminList.canManage).toBe(true);

    for (const run of [
      () => caller.luckyWordEquip({ ...input, wordId: '42' }),
      () => caller.luckyWordDraw(input),
      () => caller.luckyWordSetting({ ...input, enabled: true }),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: '只有群主或管理员才能修改群幸运字符',
      });
    }
  });
});
