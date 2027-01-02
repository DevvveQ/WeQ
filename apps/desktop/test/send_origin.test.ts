// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { procedure, router } from '../src/main/ipc/trpc';
import { currentSendOrigin, withSendOrigin } from '../src/main/send_origin';

const probeRouter = router({
  readOrigin: procedure.query(async () => {
    await Promise.resolve();
    return currentSendOrigin() ?? null;
  }),
});

describe('sendOrigin 上下文透传', () => {
  it('显式区分 desktop / web / remote', async () => {
    expect(await probeRouter.createCaller({ sendOrigin: 'desktop' }).readOrigin()).toBe('desktop');
    expect(await probeRouter.createCaller({ sendOrigin: 'web' }).readOrigin()).toBe('web');
    expect(await probeRouter.createCaller({ sendOrigin: 'remote' }).readOrigin()).toBe('remote');
  });

  it('外层为 mcp 且内层带 authorize 的 createCaller 仍保留 mcp', async () => {
    const result = await withSendOrigin('mcp', () =>
      probeRouter.createCaller({ authorize: () => {} }).readOrigin(),
    );
    expect(result).toBe('mcp');
  });

  it('未设置入口来源时返回 null', async () => {
    expect(await probeRouter.createCaller({}).readOrigin()).toBeNull();
  });
});
