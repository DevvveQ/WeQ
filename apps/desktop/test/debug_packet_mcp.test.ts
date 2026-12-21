// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setHost, type HostBridge } from '@weq/service';
import { externalMcpTools, isCompactMcpTool, runDesktopMcpTool } from '../src/main/mcp/server';
import { DEV_DEBUG_PACKET_TOOL } from '../src/main/mcp/debug_packet_tool';
import {
  isExternalReadTool,
  isMcpTool,
  isReadOnlyTool,
  isSandboxTool,
  MCP_WRITE_TOOLS,
} from '../src/main/mcp/tool_permissions';
import { getDebugPacketStatus } from '../src/main/debug_packet';

const state = vi.hoisted(() => ({
  account: { context: { uin: '10001' } } as object | null,
  accountIsStatic: false,
  autoAttachQq: true,
  qqOnline: true,
  qqPid: 1234 as number | null,
  hasSso: true,
  onHasSso: undefined as (() => void) | undefined,
  sendOidbPacket: vi.fn(async () => Buffer.from([0x08, 0x07])),
  sendPacket: vi.fn(async () => Buffer.from([0x01, 0x02])),
}));

vi.mock('../src/main/context/app_context', () => ({
  getAppContext: () => ({
    account: state.account,
    accountIsStatic: state.accountIsStatic,
    bootstrap: { userConfig: { getSettings: () => ({ autoAttachQq: state.autoAttachQq }) } },
    platform: {
      native: {
        ntHelper: {
          hasSsoSession: async () => {
            state.onHasSso?.();
            return state.hasSso;
          },
          sendOidbPacket: state.sendOidbPacket,
          sendPacket: state.sendPacket,
        },
      },
    },
    services: state.account
      ? {
          accountConfig: {
            getRecord: () => ({
              configId: 'cfg-1',
              static: state.accountIsStatic,
              qqOnline: state.qqOnline,
              qqPid: state.qqPid,
            }),
          },
        }
      : null,
  }),
}));

beforeEach(() => {
  state.account = { context: { uin: '10001' } };
  state.accountIsStatic = false;
  state.autoAttachQq = true;
  state.qqOnline = true;
  state.qqPid = 1234;
  state.hasSso = true;
  state.onHasSso = undefined;
  vi.clearAllMocks();
});

afterEach(() => {
  setHost(null as unknown as HostBridge);
});

describe('dev-only debug_send_packet MCP & session guard', () => {
  it('stays completely outside normal read/write/sandbox permission sets', () => {
    expect(isReadOnlyTool(DEV_DEBUG_PACKET_TOOL)).toBe(false);
    expect(isExternalReadTool(DEV_DEBUG_PACKET_TOOL)).toBe(false);
    expect(isMcpTool(DEV_DEBUG_PACKET_TOOL)).toBe(false);
    expect(isSandboxTool(DEV_DEBUG_PACKET_TOOL)).toBe(false);
    expect(MCP_WRITE_TOOLS.has(DEV_DEBUG_PACKET_TOOL)).toBe(false);
  });

  it('is hidden and rejected in packaged or remote contexts', async () => {
    setHost({ isPackaged: () => true } as HostBridge);
    expect(
      externalMcpTools({ allowDebugPacket: true }).some(
        (tool) => tool.name === DEV_DEBUG_PACKET_TOOL,
      ),
    ).toBe(false);
    expect(isCompactMcpTool(DEV_DEBUG_PACKET_TOOL, { allowDebugPacket: true })).toBe(false);
    expect(await getDebugPacketStatus()).toMatchObject({ enabled: false, ready: false });
    await expect(
      runDesktopMcpTool(
        DEV_DEBUG_PACKET_TOOL,
        { cmd: '0x91c0_0' },
        state.account!,
        () => state.account,
        new AbortController().signal,
        true,
      ),
    ).rejects.toThrow();
    expect(state.sendOidbPacket).not.toHaveBeenCalled();

    setHost({ isPackaged: () => false, remoteClient: true } as HostBridge);
    expect(await getDebugPacketStatus()).toMatchObject({ enabled: false, ready: false });
    expect(
      externalMcpTools({ allowDebugPacket: true }).some(
        (tool) => tool.name === DEV_DEBUG_PACKET_TOOL,
      ),
    ).toBe(false);
  });

  it('requires explicit write grant even in dev builds and forwards valid packets when granted', async () => {
    setHost({ isPackaged: () => false } as HostBridge);
    expect(externalMcpTools().some((tool) => tool.name === DEV_DEBUG_PACKET_TOOL)).toBe(false);
    expect(isCompactMcpTool(DEV_DEBUG_PACKET_TOOL)).toBe(false);
    await expect(
      runDesktopMcpTool(
        DEV_DEBUG_PACKET_TOOL,
        { cmd: '0x91c0_0' },
        state.account!,
        () => state.account,
        new AbortController().signal,
        false,
        true,
      ),
    ).rejects.toThrow();
    expect(state.sendOidbPacket).not.toHaveBeenCalled();

    expect(
      externalMcpTools({ allowDebugPacket: true }).some(
        (tool) => tool.name === DEV_DEBUG_PACKET_TOOL,
      ),
    ).toBe(true);
    expect(isCompactMcpTool(DEV_DEBUG_PACKET_TOOL, { allowDebugPacket: true })).toBe(true);
    expect(await getDebugPacketStatus()).toMatchObject({
      enabled: true,
      ready: true,
      uin: '10001',
      pid: 1234,
      ssoRegistered: true,
    });

    const res = (await runDesktopMcpTool(
      DEV_DEBUG_PACKET_TOOL,
      { cmd: '0x91c0_0', body: '08 01', isUid: true, signMode: 'unsigned' },
      state.account!,
      () => state.account,
      new AbortController().signal,
      true,
      true,
    )) as { ok: boolean; replyHex: string; wireCommand: string };
    expect(res).toMatchObject({
      ok: true,
      wireCommand: 'OidbSvcTrpcTcp.0x91c0_0',
      replyHex: '0807',
    });
    expect(state.sendOidbPacket).toHaveBeenCalledOnce();
  });

  it('refuses static, offline, unregistered SSO, or mid-check account switches in dev builds', async () => {
    setHost({ isPackaged: () => false } as HostBridge);

    state.accountIsStatic = true;
    expect((await getDebugPacketStatus()).ready).toBe(false);

    state.accountIsStatic = false;
    state.autoAttachQq = false;
    expect((await getDebugPacketStatus()).ready).toBe(false);

    state.autoAttachQq = true;
    state.hasSso = false;
    expect((await getDebugPacketStatus()).ready).toBe(false);
    await expect(
      runDesktopMcpTool(
        DEV_DEBUG_PACKET_TOOL,
        { cmd: '0x91c0_0' },
        state.account!,
        () => state.account,
        new AbortController().signal,
        true,
      ),
    ).rejects.toThrow('SSO');

    state.hasSso = true;
    state.onHasSso = () => {
      state.account = { context: { uin: '20002' } };
    };
    const switched = await getDebugPacketStatus();
    expect(switched.ready).toBe(false);
    expect(switched.reason).toContain('切换');
  });
});
