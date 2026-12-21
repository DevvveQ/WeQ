import { requireDevelopmentPacketTools } from '@weq/service';
import { executeDebugPacket } from '../debug_packet';
import { debugPacketInputSchema } from '../ipc/routers/debug_packet';
import { assertAccountToolScope, toolExecutionOptions } from './account_scope';
import type { AiTool } from './tools';

export const DEV_DEBUG_PACKET_TOOL = 'debug_send_packet';

/**
 * 仅在未打包开发版且令牌具备明确写授权（`mcpCapabilityWrites === true`）时暴露给外部 MCP。
 *
 * 刻意不加入 `READ_ONLY_TOOLS`、`MCP_WRITE_TOOLS` 或内置助手沙箱。
 */
export const debugPacketMcpTool: AiTool = {
  name: DEV_DEBUG_PACKET_TOOL,
  description:
    '【仅开发版·需写授权】借当前已打开并在线的 QQ 会话发送任意 OIDB 或 Raw SSO 请求，返回回包 hex/base64、签名规则来源与耗时。' +
    '支持自动剥离匹配的 OIDB 信封（及紧贴其前的 4 字节大端长度前缀），并可覆盖签名策略（auto / sign / unsigned）与 VM mode（2 / 3）。' +
    '仅用于协议研究与联调：可能修改线上状态或触发账号异常；不会返回任何会话凭据。' +
    '注意：此工具走自建 SSO 连接，无法观测官方 QQ 本体是否给命令签名（那类探测仍需 probe-sign）。',
  input: debugPacketInputSchema,
  run: async (args) => {
    assertAccountToolScope();
    requireDevelopmentPacketTools();
    if (toolExecutionOptions().mcpCapabilityWrites !== true) {
      throw new Error('当前 MCP 令牌仅授予只读权限，未授权调用 debug_send_packet。');
    }
    const input = debugPacketInputSchema.parse(args);
    return executeDebugPacket(input, 'mcp');
  },
};
