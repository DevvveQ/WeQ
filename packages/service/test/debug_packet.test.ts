// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  debugBytesToBase64,
  debugBytesToHex,
  decodeDebugPacketBody,
  MAX_DEBUG_PACKET_BODY_BYTES,
  MAX_DEBUG_PACKET_REPLY_BYTES,
  parseDebugPacketCommand,
  planDebugPacketBody,
} from '../src/common/debug_packet';
import {
  describeDebugPacketSign,
  developmentPacketToolsEnabled,
  sendDebugPacket,
} from '../src/common/debug_packet_gate';
import { setHost, type HostBridge } from '../src/common/host';

const origHost = () => setHost(null as unknown as HostBridge);

afterEach(() => {
  origHost();
  vi.useRealTimers();
});

describe('debug_packet pure helpers', () => {
  it('parses OIDB and raw commands with expected normalization and warnings', () => {
    expect(parseDebugPacketCommand('0x91c0_0')).toMatchObject({
      kind: 'oidb',
      command: 0x91c0,
      subCommand: 0,
      wireCommand: 'OidbSvcTrpcTcp.0x91c0_0',
      warnings: [],
    });
    expect(parseDebugPacketCommand('OidbSvc.0xfd4_1')).toMatchObject({
      kind: 'oidb',
      command: 0xfd4,
      subCommand: 1,
      wireCommand: 'OidbSvcTrpcTcp.0xfd4_1',
      warnings: [],
    });
    const bare = parseDebugPacketCommand('9067_202');
    expect(bare).toMatchObject({
      kind: 'oidb',
      command: 0x9067,
      subCommand: 202,
    });
    expect(bare.warnings).toHaveLength(1);
    expect(parseDebugPacketCommand('SummaryCard.ReqSummaryCard')).toMatchObject({
      kind: 'raw',
      cmd: 'SummaryCard.ReqSummaryCard',
      wireCommand: 'SummaryCard.ReqSummaryCard',
      warnings: [],
    });
    expect(() => parseDebugPacketCommand('SummaryCard.ReqSummaryCard', 'oidb')).toThrow();
    expect(() => parseDebugPacketCommand('   ')).toThrow();
  });

  it('decodes hex, base64, and auto mode strictly with size limits', () => {
    expect(debugBytesToHex(decodeDebugPacketBody('0x08 01:02,0a-ff', 'hex'))).toBe('0801020aff');
    expect(debugBytesToHex(decodeDebugPacketBody('080102', 'auto'))).toBe('080102');
    expect(debugBytesToHex(decodeDebugPacketBody('0xCAEC', 'auto'))).toBe('caec');
    expect(debugBytesToBase64(decodeDebugPacketBody('CAEC', 'base64'))).toBe('CAEC');
    expect(() => decodeDebugPacketBody('CAEC', 'auto')).toThrow('HEX 或 BASE64');
    expect(debugBytesToHex(decodeDebugPacketBody('aGk=', 'auto'))).toBe('6869');
    expect(decodeDebugPacketBody('   ')).toHaveLength(0);
    expect(() => decodeDebugPacketBody('080', 'hex')).toThrow('长度为奇数');
    expect(() => decodeDebugPacketBody('zz', 'hex')).toThrow('非法字符');
    expect(() => decodeDebugPacketBody('***', 'base64')).toThrow('base64');
    expect(() =>
      decodeDebugPacketBody('00'.repeat(MAX_DEBUG_PACKET_BODY_BYTES + 1), 'hex'),
    ).toThrow('上限');
  });

  it('strips 4-byte length prefix and matching OIDB envelope while reporting mismatches', () => {
    // 08 c0 a3 02 (0x91c0) 10 00 18 01 (reserved=1) 22 02 08 01 (body=0801)
    const innerEnvelope = decodeDebugPacketBody('08 c0 a3 02 10 00 18 01 22 02 08 01', 'hex');
    const framed = new Uint8Array(4 + innerEnvelope.length);
    framed[3] = innerEnvelope.length;
    framed.set(innerEnvelope, 4);

    const cmd = parseDebugPacketCommand('0x91c0_0');
    const okPlan = planDebugPacketBody(framed, cmd, { isUid: true });
    expect(debugBytesToHex(okPlan.body)).toBe('0801');
    expect(okPlan.warnings).toEqual([]);
    expect(okPlan.notes.length).toBeGreaterThanOrEqual(2);

    const mismatchUid = planDebugPacketBody(framed, cmd, { isUid: false });
    expect(debugBytesToHex(mismatchUid.body)).toBe('0801');
    expect(mismatchUid.warnings.some((w) => w.includes('isUid'))).toBe(true);

    const withExtra = decodeDebugPacketBody('08 c0 a3 02 10 00 22 02 08 01 32 02 68 69', 'hex');
    const extraPlan = planDebugPacketBody(withExtra, cmd);
    expect(debugBytesToHex(extraPlan.body)).toBe('0801');
    expect(extraPlan.warnings.some((w) => w.includes('字段 6'))).toBe(true);

    const otherCmd = parseDebugPacketCommand('0xfd4_1');
    const mismatchCmd = planDebugPacketBody(innerEnvelope, otherCmd);
    expect(debugBytesToHex(mismatchCmd.body)).toBe(debugBytesToHex(innerEnvelope));
    expect(mismatchCmd.warnings.some((w) => w.includes('不一致'))).toBe(true);

    const rawNoStrip = planDebugPacketBody(framed, cmd, { stripEnvelope: false });
    expect(debugBytesToHex(rawNoStrip.body)).toBe(debugBytesToHex(framed));

    // Raw 命令或后方不是匹配 OIDB 信封时，绝不能误剥碰巧等于长度的前 4 字节。
    const trickyRaw = decodeDebugPacketBody('00 00 00 04 aa bb cc dd', 'hex');
    expect(
      debugBytesToHex(planDebugPacketBody(trickyRaw, parseDebugPacketCommand('Custom.Raw')).body),
    ).toBe('00000004aabbccdd');
    expect(debugBytesToHex(planDebugPacketBody(trickyRaw, cmd).body)).toBe('00000004aabbccdd');
  });
});

describe('debug_packet_gate', () => {
  it('enables only when host is installed, unpackaged, and not remote', () => {
    origHost();
    expect(developmentPacketToolsEnabled()).toBe(false);
    setHost({ isPackaged: () => true } as HostBridge);
    expect(developmentPacketToolsEnabled()).toBe(false);
    setHost({ isPackaged: () => false, remoteClient: true } as HostBridge);
    expect(developmentPacketToolsEnabled()).toBe(false);
    setHost({ isPackaged: () => false } as HostBridge);
    expect(developmentPacketToolsEnabled()).toBe(true);
  });

  it('reports sign rule source and applies explicit sign / VM mode overrides', () => {
    const fd4 = parseDebugPacketCommand('0xfd4_1');
    expect(describeDebugPacketSign(fd4, { platform: 'darwin' })).toMatchObject({
      needSign: true,
      ruleSource: 'sign-rules',
      overridden: false,
    });
    expect(describeDebugPacketSign(fd4, { platform: 'linux' })).toMatchObject({
      needSign: false,
      ruleSource: 'sign-rules',
      overridden: false,
    });
    expect(
      describeDebugPacketSign(fd4, { platform: 'darwin', signMode: 'unsigned' }),
    ).toMatchObject({
      needSign: false,
      mode: 3,
      overridden: true,
    });
    expect(
      describeDebugPacketSign(fd4, { platform: 'darwin', signMode: 'sign', vmMode: 2 }),
    ).toMatchObject({
      needSign: true,
      mode: 2,
      overridden: true,
    });
    expect(
      describeDebugPacketSign(fd4, { platform: 'linux', signMode: 'sign', vmMode: 2 }),
    ).toMatchObject({
      needSign: true,
      mode: 3,
      overridden: true,
    });

    const illegal = parseDebugPacketCommand('0x91c0_0');
    expect(describeDebugPacketSign(illegal, { platform: 'darwin' })).toMatchObject({
      needSign: false,
      ruleSource: 'unconfirmed',
    });

    const unknown = parseDebugPacketCommand('Custom.TestCmd');
    expect(describeDebugPacketSign(unknown, { platform: 'darwin' })).toMatchObject({
      needSign: false,
      ruleSource: 'unregistered',
    });
  });

  it('sends OIDB and raw packets, warns on empty replies, truncates huge replies, and surfaces errors', async () => {
    const sendOidbPacket = vi.fn(async () => Buffer.from([0x08, 0x2a]));
    const sendPacket = vi.fn(async () => Buffer.alloc(0));
    const nt = { sendOidbPacket, sendPacket };

    const oidbResult = await sendDebugPacket({
      nt,
      pid: 42,
      cmd: '0x91c0_0',
      body: '08 01',
      isUid: true,
      signMode: 'sign',
      vmMode: 2,
    });
    expect(oidbResult).toMatchObject({
      ok: true,
      commandKind: 'oidb',
      wireCommand: 'OidbSvcTrpcTcp.0x91c0_0',
      requestBodyBytes: 2,
      replyBytes: 2,
      replyHex: '082a',
      truncated: false,
    });
    expect(sendOidbPacket).toHaveBeenCalledWith(
      42,
      0x91c0,
      0,
      Buffer.from([0x08, 0x01]),
      true,
      true,
      process.platform === 'linux' ? 3 : 2,
    );

    const rawResult = await sendDebugPacket({
      nt,
      pid: 42,
      cmd: 'SummaryCard.ReqSummaryCard',
      body: 'aa bb',
    });
    expect(rawResult.ok).toBe(true);
    expect(rawResult.replyBytes).toBe(0);
    expect(rawResult.warnings.some((w) => w.includes('空'))).toBe(true);

    sendPacket.mockResolvedValueOnce(Buffer.alloc(MAX_DEBUG_PACKET_REPLY_BYTES + 10, 0xab));
    const hugeResult = await sendDebugPacket({ nt, pid: 42, cmd: 'Custom.Big' });
    expect(hugeResult.truncated).toBe(true);
    expect(hugeResult.replyBytes).toBe(MAX_DEBUG_PACKET_REPLY_BYTES + 10);
    expect(hugeResult.replyHex.length).toBe(MAX_DEBUG_PACKET_REPLY_BYTES * 2);

    sendPacket.mockRejectedValueOnce(new Error('boom'));
    const failResult = await sendDebugPacket({ nt, pid: 42, cmd: 'Custom.Fail' });
    expect(failResult).toMatchObject({ ok: false, error: 'boom', replyBytes: 0 });
  });

  it('blocks overlapping sends on the same pid after timeout until the underlying promise settles', async () => {
    vi.useFakeTimers();
    let resolveLate!: (value: Buffer) => void;
    const sendPacket = vi.fn(
      () =>
        new Promise<Buffer>((resolve) => {
          resolveLate = resolve;
        }),
    );
    const nt = { sendOidbPacket: vi.fn(async () => Buffer.alloc(0)), sendPacket };

    const firstPromise = sendDebugPacket({
      nt,
      pid: 777,
      cmd: 'Custom.Slow',
      timeoutMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const first = await firstPromise;
    expect(first.ok).toBe(false);
    expect(first.error).toContain('未取消');

    const second = await sendDebugPacket({
      nt,
      pid: 777,
      cmd: 'Custom.Second',
    });
    expect(second.ok).toBe(false);
    expect(second.error).toContain('仍在等待底层返回');
    expect(sendPacket).toHaveBeenCalledTimes(1);

    resolveLate(Buffer.from([0xaa]));
    await Promise.resolve();
    await Promise.resolve();

    sendPacket.mockResolvedValueOnce(Buffer.from([0xbb]));
    const third = await sendDebugPacket({ nt, pid: 777, cmd: 'Custom.After' });
    expect(third).toMatchObject({ ok: true, replyHex: 'bb' });
  });
});
