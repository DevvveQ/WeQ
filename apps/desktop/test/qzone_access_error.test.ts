// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { getLogger } from '@weq/service';
import { WebAccessError } from '@weqbot/protocol/web';
import { procedure, router } from '../src/main/ipc/trpc';

afterEach(() => vi.restoreAllMocks());

it('tRPC 边界将 WebAccessError 归类为 FORBIDDEN 且仅记 debug，不按内部错误刷屏', async () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  vi.spyOn(getLogger(), 'child').mockReturnValue(logger);

  const app = router({
    qzoneSpaceProfile: procedure.query(() => {
      throw new WebAccessError('空间资料失败：code=-4009 subcode=-4009 您无权访问', -4009, -4009);
    }),
    unexpected: procedure.query(() => {
      throw new Error('upstream boom');
    }),
  });

  const caller = app.createCaller({});
  await expect(caller.qzoneSpaceProfile()).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: '空间资料失败：code=-4009 subcode=-4009 您无权访问',
  });
  expect(logger.debug).toHaveBeenCalledWith(
    '请求未完成',
    expect.objectContaining({
      event: 'request-failed',
      path: 'qzoneSpaceProfile',
      code: 'FORBIDDEN',
      outcome: 'failed',
    }),
  );
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();

  await expect(caller.unexpected()).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'upstream boom',
  });
  expect(logger.error).toHaveBeenCalledTimes(1);
});
