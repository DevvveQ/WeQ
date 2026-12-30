// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getLogger, logRequest, OperationError } from '@weq/service';

const state = vi.hoisted(() => ({
  record: {
    configId: 'cfg-offline',
    uin: '10001',
    qqOnline: false,
    qqPid: null as number | null,
  },
  autoAttachQq: true,
  capabilityMode: 'online' as 'read-only' | 'local' | 'online' | 'full',
  ptLoginEnabled: false,
}));

const bootstrapMock = vi.hoisted(() => ({
  userConfig: {
    getSettings: () => ({
      autoAttachQq: state.autoAttachQq,
      qqCapabilityMode: state.capabilityMode,
      ptLoginCredentialsEnabled: state.ptLoginEnabled,
      ocr: { prefilterEnabled: false },
    }),
    getSetting: (key: string) => {
      if (key === 'qqCapabilityMode') return state.capabilityMode;
      if (key === 'ptLoginCredentialsEnabled') return state.ptLoginEnabled;
      return undefined;
    },
    getLocalModelId: () => null,
  },
  ocrModels: {
    listByKind: () => [],
  },
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    account: { context: { uin: state.record.uin } },
    accountIsStatic: false,
    services: {
      accountConfig: {
        getRecord: () => state.record,
      },
      groupFile: {
        listPage: vi.fn(),
      },
    },
    bootstrap: bootstrapMock,
  }),
  requireBootstrap: () => bootstrapMock,
}));

import { AI_TOOLS } from '../src/main/mcp/tools';
import {
  requireFreshClientKeyForAlbum,
  requireOnlineQqForWeb,
  requireQqOnlineSession,
} from '../src/main/account_resource_exports';

function tool(name: string) {
  const found = AI_TOOLS.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool: ${name}`);
  return found;
}

beforeEach(() => {
  state.record = {
    configId: 'cfg-offline',
    uin: '10001',
    qqOnline: false,
    qqPid: null,
  };
  state.autoAttachQq = true;
  state.capabilityMode = 'online';
  state.ptLoginEnabled = false;
});

afterEach(() => vi.restoreAllMocks());

it('离线或未启用在线能力时，list_group_files 等 MCP 工具按 expected 降级为 debug，不记 ERROR', async () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  vi.spyOn(getLogger(), 'child').mockReturnValue(logger);

  const listGroupFiles = tool('list_group_files');
  await expect(
    logRequest('mcp-server', 'list_group_files', 'tool', () =>
      listGroupFiles.run(listGroupFiles.input.parse({ groupCode: '123456' })),
    ),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof OperationError &&
      err.diagnostic === 'expected' &&
      err.message === '需要先登录该账号的 QQ 客户端（本工具要走在线实例）。',
  );

  state.record = { configId: 'cfg-online', uin: '10001', qqOnline: true, qqPid: 4321 };
  state.autoAttachQq = false;
  state.capabilityMode = 'local';
  await expect(
    logRequest('mcp-server', 'list_group_files', 'tool', () =>
      listGroupFiles.run(listGroupFiles.input.parse({ groupCode: '123456' })),
    ),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof OperationError &&
      err.diagnostic === 'expected' &&
      err.message.includes('当前未启用 QQ 在线能力'),
  );

  state.record = { configId: 'cfg-offline', uin: '10001', qqOnline: false, qqPid: null };
  state.autoAttachQq = true;
  state.capabilityMode = 'online';
  const webTokens = tool('get_web_tokens');
  await expect(
    logRequest('mcp-server', 'get_web_tokens', 'tool', () =>
      webTokens.run(webTokens.input.parse({ domain: 'qzone.qq.com' })),
    ),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof OperationError &&
      err.diagnostic === 'expected' &&
      err.message === '需要先登录该账号的 QQ 客户端。',
  );

  expect(logger.debug).toHaveBeenCalledTimes(3);
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

it('共享在线前置检查（requireQqOnlineSession / Album / Web）离线时抛出 expected OperationError', () => {
  const services = {
    accountConfig: { getRecord: () => state.record },
  } as never;

  for (const guard of [
    requireQqOnlineSession,
    requireFreshClientKeyForAlbum,
    requireOnlineQqForWeb,
  ]) {
    expect(() => guard(services)).toThrow(OperationError);
    try {
      guard(services);
    } catch (error) {
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).diagnostic).toBe('expected');
      expect((error as OperationError).message).toBe('需要先登录该账号的 QQ 客户端。');
    }
  }
});
