// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { VOICE_MODELS, type RenderGroupMsg } from '@weq/service';

const mocks = vi.hoisted(() => ({
  qqSyncReady: false,
  armed: false,
  armedUin: null as string | null,
  captureAvailable: false,
  captureElevated: false,
  probeCaptureBackend: vi.fn(),
  resolveVoiceSilk: vi.fn(),
  transcribeOne: vi.fn(),
  transcribeSilk: vi.fn(),
  priority: 'local' as 'local' | 'qq',
  downloaded: true,
}));

vi.mock('../src/main/capture_session', () => ({
  probeCaptureBackend: mocks.probeCaptureBackend,
}));
vi.mock('../src/main/online_transcribe', () => ({
  onlineTranscriber: {
    canUseQqSync: vi.fn(async () => mocks.qqSyncReady),
    isArmed: () => mocks.armed,
    armedUin: () => mocks.armedUin,
    transcribeOne: mocks.transcribeOne,
  },
}));
vi.mock('../src/main/media_protocol', () => ({
  resolveVoiceSilk: mocks.resolveVoiceSilk,
}));

import { mediaForElements } from '../src/main/mcp/msg_rich';
import { runVoiceTranscription } from '../src/main/voice_transcribe';
import type { AccountServices, AppContext } from '../src/main/context/app_context';

function makeFixture() {
  const services = {
    accountConfig: {
      getRecord: () => ({
        configId: 'cfg',
        uin: '10001',
        qqOnline: true,
        qqPid: 99,
      }),
    },
  } as unknown as AccountServices;
  const ctx = {
    account: { context: { uin: '10001' } },
    services,
    bootstrap: {
      userConfig: {
        getLocalModelId: () => VOICE_MODELS[0]!.id,
        getSetting: () => ({ priority: mocks.priority }),
        getSettings: () => ({ autoAttachQq: true }),
      },
      voiceTranscribe: {
        getModelStatus: () => ({ downloaded: mocks.downloaded }),
      },
    },
  } as unknown as AppContext;
  const msg = {
    msgId: 42n,
    msgSeq: 7n,
    sendTime: 1_797_642_422n,
    senderUin: 10002n,
    targetGroupCode: '12345',
    elements: [
      {
        type: 'ptt',
        data: { fileName: 'sample.amr', fileToken: 'tok-1', md5: 'a'.repeat(32) },
      },
    ],
  } as unknown as RenderGroupMsg;
  return { ctx, services, msg };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.qqSyncReady = false;
  mocks.armed = false;
  mocks.armedUin = null;
  mocks.captureAvailable = false;
  mocks.captureElevated = false;
  mocks.probeCaptureBackend.mockImplementation(() => ({
    available: mocks.captureAvailable,
    elevated: mocks.captureElevated,
  }));
  mocks.priority = 'local';
  mocks.downloaded = true;
  mocks.resolveVoiceSilk.mockResolvedValue('/synthetic/sample.amr');
  mocks.transcribeSilk.mockResolvedValue({ ok: true, text: '本地转写结果' });
  mocks.transcribeOne.mockResolvedValue('在线转写结果');
});

it('免提权模式下拒绝未提权抓包，但在 QQ 同步代理或已提权抓包就绪时正常走在线转写', async () => {
  const { ctx, services, msg } = makeFixture();
  mocks.captureAvailable = true;
  mocks.captureElevated = false;
  await expect(
    runVoiceTranscription({
      ctx,
      services,
      t: Number(msg.sendTime) * 1000,
      name: 'sample.amr',
      token: 'tok-1',
      msgId: 42n,
      msgIdStr: '42',
      conv: '12345',
      engine: 'online',
      allowCaptureElevation: false,
      loadOnlineMessage: async () => msg,
      transcribeLocalFile: mocks.transcribeSilk,
      checkSource: () => {},
    }),
  ).resolves.toMatchObject({ success: false, error: expect.stringContaining('免提权') });
  expect(mocks.transcribeOne).not.toHaveBeenCalled();
  expect(mocks.probeCaptureBackend).toHaveBeenCalledOnce();

  mocks.qqSyncReady = true;
  await expect(
    runVoiceTranscription({
      ctx,
      services,
      t: Number(msg.sendTime) * 1000,
      name: 'sample.amr',
      token: 'tok-1',
      msgId: 42n,
      msgIdStr: '42',
      conv: '12345',
      engine: 'online',
      allowCaptureElevation: false,
      loadOnlineMessage: async () => msg,
      transcribeLocalFile: mocks.transcribeSilk,
      checkSource: () => {},
    }),
  ).resolves.toMatchObject({ success: true, source: 'qq', text: '在线转写结果' });
  expect(mocks.probeCaptureBackend).toHaveBeenCalledOnce();
  expect(mocks.transcribeOne).toHaveBeenCalledOnce();
  expect(mocks.transcribeOne).toHaveBeenCalledWith(
    '10001',
    expect.objectContaining({ msgId: '42', peerUin: '12345', fileName: 'sample.amr' }),
    expect.any(Function),
    { allowCaptureElevation: false },
  );
});

it('抓包探测失败不阻断 QQ 在线就绪判断或本地回退', async () => {
  const { ctx, services, msg } = makeFixture();
  mocks.probeCaptureBackend.mockImplementationOnce(() => {
    throw new Error('抓包探测失败');
  });
  mocks.priority = 'qq';
  const res = await runVoiceTranscription({
    ctx,
    services,
    t: Number(msg.sendTime) * 1000,
    name: 'sample.amr',
    token: 'tok-1',
    msgId: 42n,
    msgIdStr: '42',
    conv: '12345',
    loadOnlineMessage: async () => msg,
    transcribeLocalFile: mocks.transcribeSilk,
    checkSource: () => {},
  });
  expect(res).toMatchObject({ success: true, source: 'local', text: '本地转写结果' });
  expect(mocks.probeCaptureBackend).toHaveBeenCalledOnce();
  expect(mocks.transcribeOne).not.toHaveBeenCalled();
  expect(mocks.transcribeSilk).toHaveBeenCalledWith('/synthetic/sample.amr');
});

it('本地转写复用 resolveVoiceSilk 并透传毫秒时间戳与会话定位参数', async () => {
  const { ctx, services, msg } = makeFixture();
  const res = await runVoiceTranscription({
    ctx,
    services,
    t: 1_797_642_422_000,
    name: 'sample.amr',
    token: 'tok-1',
    msgId: 42n,
    msgIdStr: '42',
    conv: '12345',
    engine: 'local',
    allowCaptureElevation: false,
    loadOnlineMessage: async () => msg,
    transcribeLocalFile: mocks.transcribeSilk,
    checkSource: () => {},
  });
  expect(res).toMatchObject({ success: true, source: 'local', text: '本地转写结果' });
  expect(mocks.resolveVoiceSilk).toHaveBeenCalledWith(
    services,
    expect.objectContaining({
      t: 1_797_642_422_000,
      name: 'sample.amr',
      token: 'tok-1',
      msgId: '42',
      conv: '12345',
    }),
    expect.any(Function),
    false,
  );
  expect(mocks.transcribeSilk).toHaveBeenCalledWith('/synthetic/sample.amr');
});

it('mediaForElements 把秒级 sendTime 转成毫秒后再查本地缓存', async () => {
  const findFile = vi.fn(async () => ({ source: '/synthetic/hit', thumb: null }));
  const media = await mediaForElements({ findFile }, 1_797_642_422, [
    { type: 'pic', data: { fileName: 'a.png', subType: 0 } },
    { type: 'ptt', data: { fileName: 'b.amr' } },
    { type: 'video', data: { fileName: 'c.mp4' } },
    { type: 'file', data: { fileName: 'd.pdf' } },
  ] as never);
  expect(media.every((item) => item.foundLocally)).toBe(true);
  expect(findFile.mock.calls).toEqual([
    [1_797_642_422_000, 'a.png', 'pic'],
    [1_797_642_422_000, 'b.amr', 'ptt'],
    [1_797_642_422_000, 'c.mp4', 'video'],
    [1_797_642_422_000, 'd.pdf', 'file'],
  ]);
});
