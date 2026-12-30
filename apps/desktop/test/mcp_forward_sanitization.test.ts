// @vitest-environment node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN,
  PLACEHOLDER_FORWARD_GROUP_PEER,
  PLACEHOLDER_FORWARD_NICK,
  PLACEHOLDER_FORWARD_SENDER_UID,
  PLACEHOLDER_FORWARD_SENDER_UIN,
  sanitizeForwardRecords,
  type MsgCacheRecord,
} from '@weq/codec';
import { forwardCacheIdentity } from '@weq/service';
import { afterEach, expect, it, vi } from 'vitest';
import { forwardRecordToWire } from '../src/main/ipc/serde';
import { startMcpServer, stopMcpServer } from '../src/main/mcp/server';

const fake = vi.hoisted(() => ({
  services: null as object | null,
  account: { context: { uin: '10001' } },
  bootstrap: { userConfig: { getSettings: () => ({ autoAttachQq: true }) } },
}));
vi.mock('../src/main/context/app_context', () => ({ getAppContext: () => fake }));

afterEach(async () => {
  fake.services = null;
  vi.clearAllMocks();
  await stopMcpServer();
});

it('forwardRecordToWire 透传 sendMemberName / senderSanitization / senderAvatarKey / targetUin / peerName 且 recordIdentity 与导出一致', () => {
  const raw: MsgCacheRecord = {
    msgId: 9001n,
    msgSeq: 42,
    chatType: 2,
    senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
    senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
    peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
    targetUin: Number(PLACEHOLDER_FORWARD_GROUP_PEER),
    sendNick: '',
    sendMemberName: '群名片甲',
    peerName: '来源群',
    sendTime: 1700000000,
    senderInfo: { avatar: { encryptedUin: 'enc-real-a' } },
    elements: [{ elementType: 1, textContent: '你好' }],
  } as unknown as MsgCacheRecord;
  const [sanitized] = sanitizeForwardRecords([raw]);
  const wire = forwardRecordToWire(sanitized!, 'group') as Record<string, unknown>;
  expect(wire).toMatchObject({
    sendMemberName: '群名片甲',
    senderSanitization: 'identity',
    senderAvatarKey: 'enc-real-a',
    targetUin: PLACEHOLDER_FORWARD_GROUP_PEER,
    peerUid: PLACEHOLDER_FORWARD_GROUP_PEER,
    peerName: '来源群',
    recordIdentity: forwardCacheIdentity(raw),
  });
  expect(wire).not.toHaveProperty('senderUid');
  expect(wire).not.toHaveProperty('senderUin');
});

it('MCP get_forward_messages 使用 recordDisplayName、按需附带 senderSanitized 并在 full 时提示勿合并多条 QQ用户', async () => {
  const normalRecords = sanitizeForwardRecords([
    {
      msgId: 1n,
      senderUid: 'u_friend',
      senderUin: 10002,
      sendNick: '好友甲',
      sendTime: 1700000000,
      elements: [{ elementType: 1, textContent: '普通转发' }],
    },
  ] as unknown as MsgCacheRecord[]);
  const l1Records = sanitizeForwardRecords([
    {
      msgId: 2n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
      sendNick: '',
      sendMemberName: '名片乙',
      sendTime: 1700000001,
      senderInfo: { avatar: { encryptedUin: 'enc-b' } },
      elements: [{ elementType: 1, textContent: '一级脱敏正文' }],
    },
  ] as unknown as MsgCacheRecord[]);
  const l2Records = sanitizeForwardRecords([
    {
      msgId: 3n,
      senderUid: PLACEHOLDER_FORWARD_SENDER_UID,
      senderUin: Number(PLACEHOLDER_FORWARD_SENDER_UIN),
      sendNick: PLACEHOLDER_FORWARD_NICK,
      sendTime: 1700000002,
      senderInfo: { avatar: { encryptedUin: PLACEHOLDER_FORWARD_AVATAR_ENCRYPTED_UIN } },
      elements: [{ elementType: 1, textContent: '二级脱敏正文' }],
    },
  ] as unknown as MsgCacheRecord[]);

  fake.services = {
    accountConfig: { getRecord: () => ({ configId: 'test-config' }) },
    forwardMsgs: {
      getGroupForward: async (id: bigint) =>
        id === 1n ? normalRecords : id === 2n ? l1Records : l2Records,
    },
  };

  const port = await startMcpServer({ port: 0, token: 'synthetic-only' });
  const client = new Client({ name: 'mcp-forward-sanitization', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}`), {
        requestInit: { headers: { Authorization: 'Bearer synthetic-only' } },
      }),
    );
    const call = async (msgId: string) => {
      const result = await client.callTool({
        name: 'get_forward_messages',
        arguments: { kind: 'group', msgId },
      });
      expect(result.isError).toBeFalsy();
      return JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, unknown>;
    };

    const normal = await call('1');
    expect(normal).not.toHaveProperty('senderSanitized');
    expect((normal.messages as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'senderSanitized',
    );
    expect(normal.hint).toBe('');

    const l1 = await call('2');
    expect(l1.senderSanitized).toBe('identity');
    expect(l1.messages).toMatchObject([
      { sender: '名片乙', senderSanitized: 'identity', text: '一级脱敏正文', mine: false },
    ]);
    expect(String(l1.hint)).not.toContain('QQ用户');

    const l2 = await call('3');
    expect(l2.senderSanitized).toBe('full');
    expect(l2.messages).toMatchObject([
      { sender: 'QQ用户', senderSanitized: 'full', text: '二级脱敏正文', mine: false },
    ]);
    expect(String(l2.hint)).toContain('QQ用户');
    expect(String(l2.hint)).toContain('切勿归为同一人');
  } finally {
    await client.close();
  }
});
