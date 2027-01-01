import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLabPersona, TtsProviderConfig, TtsSynthesizeOptions } from '@weq/agentlab';
import type {
  GroupEvent,
  GroupEventMessage,
  GroupEventsStateView,
  GroupQuote,
} from '../src/account/group_events';
import {
  GroupEventsMediaService,
  buildLocalNewspaper,
  buildLocalRadioScript,
  extractGroupEventPhotos,
  formatLrc,
  formatSrt,
  measureAudioDurationMs,
  tryConcatAudioBuffers,
} from '../src/account/group_events_media';

/** 构造合法最小 PCM WAV 缓冲（24kHz, 16-bit, mono）。 */
function makeWav(durationMs: number, sampleRate = 24_000): Buffer {
  const numSamples = Math.max(120, Math.round((sampleRate * durationMs) / 1000));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byteRate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  // 填入低幅样本避免全零
  for (let i = 0; i < numSamples; i += 1) {
    buf.writeInt16LE(i % 2 === 0 ? 120 : -120, 44 + i * 2);
  }
  return buf;
}

const SAMPLE_EVENTS: GroupEvent[] = [
  {
    id: 'ev_1',
    title: '周末深夜冲刺把测试全绿了',
    startTime: 1_767_225_600, // 2026-01-01 08:00 UTC+8
    endTime: 1_767_229_200,
    progress: '阿杰发现缓存锁竞态导致偶发失败。小琳火速补了并发单测并复现问题，最后两人联调修通。',
    conclusion: '缓存锁改为按群粒度隔离，CI 全绿通过。',
    participants: [
      { uid: 'u_ajie', name: '阿杰' },
      { uid: 'u_lin', name: '小琳' },
      { uid: 'u_chen', name: '老陈' },
    ],
    evidence: [
      { id: 'm_101', seq: '1001', msgId: 'm_101', time: 1_767_225_800, senderUid: 'u_ajie' },
      { id: 'm_102', seq: '1002', msgId: 'm_102', time: 1_767_226_400, senderUid: 'u_lin' },
      { id: 'm_103', seq: '1003', msgId: 'm_103', time: 1_767_228_900, senderUid: 'u_chen' },
    ],
    segments: [
      { startTime: 1_767_225_800, endTime: 1_767_228_900, messageIds: ['m_101', 'm_102', 'm_103'] },
    ],
    createdAt: 1_767_230_000_000,
    updatedAt: 1_767_230_000_000,
  },
  {
    id: 'ev_2',
    title: '群内团购手冲咖啡豆翻车又真香',
    startTime: 1_767_240_000,
    endTime: 1_767_243_600,
    progress: '老陈下单错选了深烘豆，本来全群都在吐槽，结果冲出来香气爆棚。',
    conclusion: '决定下周继续拼两斤。',
    participants: [
      { uid: 'u_chen', name: '老陈' },
      { uid: 'u_lin', name: '小琳' },
    ],
    evidence: [
      { id: 'm_201', seq: '1020', msgId: 'm_201', time: 1_767_240_600, senderUid: 'u_chen' },
    ],
    segments: [{ startTime: 1_767_240_600, endTime: 1_767_240_600, messageIds: ['m_201'] }],
    createdAt: 1_767_244_000_000,
    updatedAt: 1_767_244_000_000,
  },
];

const SAMPLE_QUOTES: GroupQuote[] = [
  {
    id: 'q_1',
    content: '这行锁写完我今晚终于能睡个好觉了',
    reason: '程序员深夜破防又瞬间治愈的真实写照',
    senderUid: 'u_ajie',
    senderName: '阿杰',
    time: 1_767_226_100,
    evidence: {
      id: 'm_101',
      seq: '1001',
      msgId: 'm_101',
      time: 1_767_225_800,
      senderUid: 'u_ajie',
    },
    createdAt: 1_767_230_000_000,
    updatedAt: 1_767_230_000_000,
  },
];

const SAMPLE_MESSAGES: GroupEventMessage[] = [
  {
    key: 'm_101',
    seq: '1001',
    msgId: 'm_101',
    senderUid: 'u_ajie',
    senderName: '阿杰',
    time: 1_767_225_800,
    text: '这行锁写完我今晚终于能睡个好觉了 [图片]',
    elements: [
      { kind: 'text', textContent: '这行锁写完我今晚终于能睡个好觉了' },
      {
        kind: 'pic',
        fileName: 'green_ci.png',
        fileToken: 'tok_green_1',
        md5: '0123456789abcdef0123456789abcdef',
        imgWidth: 1280,
        imgHeight: 720,
        originalUrl: 'https://example.invalid/green_ci.png',
      },
      // 闪照应被跳过
      {
        kind: 'pic',
        fileName: 'flash.jpg',
        fileToken: 'tok_flash',
        md5: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        imgWidth: 800,
        imgHeight: 800,
        isFlash: true,
      },
      // 动图表情包 (subType=1) 应被跳过
      {
        kind: 'pic',
        fileName: 'meme.gif',
        fileToken: 'tok_meme',
        md5: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        imgWidth: 240,
        imgHeight: 240,
        subType: 1,
      },
      // 极小占位图 (16x16) 应被跳过
      {
        kind: 'pic',
        fileName: 'placeholder.png',
        imgWidth: 16,
        imgHeight: 16,
      },
    ],
  },
  {
    key: 'm_102',
    seq: '1002',
    msgId: 'm_102',
    senderUid: 'u_lin',
    senderName: '小琳',
    time: 1_767_226_400,
    text: '复发一张一样的截图 [图片]',
    elements: [
      // 与 m_101 相同 MD5（大小写不同），应去重并累加 occurrenceCount
      {
        type: 'pic',
        data: {
          fileName: 'green_ci_dup.png',
          md5: '0123456789ABCDEF0123456789ABCDEF',
          localPath: '/tmp/green_ci.png',
          imgWidth: 1280,
          imgHeight: 720,
        },
      },
    ],
  },
  {
    key: 'm_201',
    seq: '1020',
    msgId: 'm_201',
    senderUid: 'u_chen',
    senderName: '老陈',
    time: 1_767_240_600,
    text: '这杯深烘居然这么香 [图片]',
    elements: [
      {
        kind: 'pic',
        fileName: 'coffee.jpg',
        fileToken: 'tok_coffee',
        md5: 'fedcba9876543210fedcba9876543210',
        imgWidth: 1080,
        imgHeight: 1440,
      },
      // 无任何寻址字段的坏占位元素
      { kind: 'pic' },
    ],
  },
];

let tempDir: string | null = null;
afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('extractGroupEventPhotos', () => {
  it('从原始 elements 抽取真实群图，自动去重、关联事件与发送者并跳过闪照/表情/占位图', () => {
    const photos = extractGroupEventPhotos(SAMPLE_MESSAGES, SAMPLE_EVENTS);
    expect(photos).toHaveLength(2);

    const ciPhoto = photos.find((p) => p.md5 === '0123456789abcdef0123456789abcdef');
    expect(ciPhoto).toBeDefined();
    expect(ciPhoto!.senderName).toBe('阿杰');
    expect(ciPhoto!.msgId).toBe('m_101');
    expect(ciPhoto!.seq).toBe('1001');
    expect(ciPhoto!.occurrenceCount).toBe(2);
    expect(ciPhoto!.localPath).toBe('/tmp/green_ci.png');
    expect(ciPhoto!.eventIds).toContain('ev_1');
    expect(ciPhoto!.captionHint).toContain('睡个好觉');

    const coffeePhoto = photos.find((p) => p.fileToken === 'tok_coffee');
    expect(coffeePhoto).toBeDefined();
    expect(coffeePhoto!.senderName).toBe('老陈');
    expect(coffeePhoto!.eventIds).toContain('ev_2');
  });
});

describe('buildLocalNewspaper', () => {
  it('纯本地 0 AI 秒出报纸结构完整（报头、头条、多栏、真图图注、引用拉框、花絮角）', () => {
    const photos = extractGroupEventPhotos(SAMPLE_MESSAGES, SAMPLE_EVENTS);
    const draft = buildLocalNewspaper({
      groupId: '123456',
      groupName: '研发冲刺群',
      from: 1_767_220_000,
      to: 1_767_250_000,
      events: SAMPLE_EVENTS,
      quotes: SAMPLE_QUOTES,
      photos,
      editionStyle: 'vintage',
      nowMs: 1_767_260_000_000,
    });

    expect(draft.modeUsed).toBe('local');
    expect(draft.mastheadTitle).toBe('研发冲刺群日报');
    expect(draft.headline).toBe('周末深夜冲刺把测试全绿了');
    expect(draft.leadArticle.paragraphs.length).toBeGreaterThan(0);
    expect(draft.leadArticle.source?.msgId).toBe('m_101');
    expect(draft.columns).toHaveLength(1);
    expect(draft.columns[0]!.title).toBe('群内团购手冲咖啡豆翻车又真香');
    expect(draft.photos).toHaveLength(2);
    expect(draft.photos[0]!.featured).toBe(true);
    expect(draft.featuredQuotes[0]!.text).toBe('这行锁写完我今晚终于能睡个好觉了');
    expect(draft.triviaCorner.eventCount).toBe(2);
    expect(draft.triviaCorner.photoCount).toBe(2);
    expect(draft.triviaCorner.topSpeakers.length).toBeGreaterThan(0);
  });
});

describe('buildLocalRadioScript & LRC/SRT', () => {
  it('生成双人交替串词，保留原消息锚点并输出标准 LRC 与 SRT 时间轴', () => {
    const script = buildLocalRadioScript({
      groupId: '123456',
      groupName: '研发冲刺群',
      from: 1_767_220_000,
      to: 1_767_250_000,
      events: SAMPLE_EVENTS,
      quotes: SAMPLE_QUOTES,
      messages: SAMPLE_MESSAGES,
      hostAName: '阿南',
      hostBName: '小北',
      nowMs: 1_767_260_000_000,
    });

    expect(script.modeUsed).toBe('local');
    expect(script.lines.length).toBeGreaterThanOrEqual(6);
    expect(script.lines.some((l) => l.speaker === 'A')).toBe(true);
    expect(script.lines.some((l) => l.speaker === 'B')).toBe(true);

    // 确认引用了阿杰原话且携带原消息锚点
    const quoteLine = script.lines.find((l) => l.text.includes('这行锁写完我今晚终于能睡个好觉了'));
    expect(quoteLine).toBeDefined();
    expect(quoteLine!.source?.msgId).toBe('m_101');
    expect(quoteLine!.source?.seq).toBe('1001');

    // 时间轴单调递增
    for (let i = 1; i < script.lines.length; i += 1) {
      expect(script.lines[i]!.startMs).toBeGreaterThanOrEqual(script.lines[i - 1]!.endMs);
    }

    // LRC & SRT 格式校验
    const lrc = formatLrc(script.lines, { title: script.title });
    expect(lrc).toContain('[ti:研发冲刺群 · 双人电台]');
    expect(lrc).toMatch(/\[\d{2}:\d{2}\.\d{2}\]阿南：/);

    const srt = formatSrt(script.lines);
    expect(srt).toContain('1\n00:00:00,000 --> ');
    expect(srt).toMatch(/\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/);
  });
});

describe('GroupEventsMediaService 闭环（AI 降级、TTS 适配与 3 秒复刻 mock）', () => {
  function createMockStateView(): GroupEventsStateView {
    return {
      groupId: '123456',
      settings: { enabled: true, autoAnalyze: false, autoComic: false, collectQuotes: true },
      events: SAMPLE_EVENTS,
      quotes: SAMPLE_QUOTES,
      comics: [],
      lastSuccessfulCheckAt: null,
      coverageEnd: null,
      pendingGap: null,
      nextAutoCheckAt: null,
      job: null,
      lastFailed: null,
      textConfigured: false,
      imageConfigured: false,
    };
  }

  it('无文本模型时 AI 报纸与 AI 电台自动无缝降级到本地档并给出明确提示', async () => {
    const service = new GroupEventsMediaService({
      groupEvents: {
        getGroupState: () => createMockStateView(),
        readRawGroupMessages: async () => SAMPLE_MESSAGES,
        resolveTextEndpoint: () => null,
        getTextReasoningEffort: () => 'balanced',
        getAiPrivacySettings: () => ({
          namePriority: 'card_nick',
          allowRemark: false,
          remarkScopes: [],
          comicDefaultAnonymous: false,
          anonymizeGroupEvents: false,
          maskSensitiveNumbers: false,
        }),
      },
    });

    const paper = await service.generateNewspaper('123456', {
      groupName: '研发冲刺群',
      mode: 'ai',
      editionStyle: 'magazine',
    });
    expect(paper.modeRequested).toBe('ai');
    expect(paper.modeUsed).toBe('local');
    expect(paper.aiFallbackReason).toContain('未配置文本模型');
    expect(paper.photos).toHaveLength(2);

    const radio = await service.generateRadioScript('123456', {
      groupName: '研发冲刺群',
      mode: 'ai',
    });
    expect(radio.modeRequested).toBe('ai');
    expect(radio.modeUsed).toBe('local');
    expect(radio.aiFallbackReason).toContain('未配置文本模型');
    expect(radio.lines.length).toBeGreaterThan(4);
  });

  it('未配置 TTS 时返回 browser-fallback 降级标记与完整 LRC/SRT', async () => {
    const service = new GroupEventsMediaService({
      groupEvents: {
        getGroupState: () => createMockStateView(),
        readRawGroupMessages: async () => SAMPLE_MESSAGES,
        resolveTextEndpoint: () => null,
        getTextReasoningEffort: () => 'balanced',
        getAiPrivacySettings: () => ({
          namePriority: 'card_nick',
          allowRemark: false,
          remarkScopes: [],
          comicDefaultAnonymous: false,
          anonymizeGroupEvents: false,
          maskSensitiveNumbers: false,
        }),
      },
      getTtsProviders: () => [],
      listPersonas: () => [],
    });

    const options = service.listRadioTtsOptions();
    expect(options.hasCloudTts).toBe(false);
    expect(options.fallbackNotice).toContain('浏览器双声调朗读');

    const script = await service.generateRadioScript('123456', {
      groupName: '研发冲刺群',
      mode: 'local',
    });
    const res = await service.synthesizeRadio({
      groupName: '研发冲刺群',
      title: script.title,
      hostAName: script.hostAName,
      hostBName: script.hostBName,
      lines: script.lines,
    });
    expect(res.engine).toBe('browser-fallback');
    expect(res.fallbackReason).toContain('未配置云端 TTS');
    expect(res.lrc).toContain('[00:00.00]');
    expect(res.srt).toContain('00:00:00,000 --> ');
  });

  it('已配置 TTS + 3 秒音色复刻角色时，调用 TtsService 合成、拼接 WAV 并产出精确时间轴字幕', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'weq-radio-tts-'));
    const refWavPath = join(tempDir, 'ref_ajie.wav');
    writeFileSync(refWavPath, makeWav(3000));

    const providers: TtsProviderConfig[] = [
      {
        id: 'tts_mimo',
        name: '小米 MiMo',
        vendor: 'mimo',
        baseUrl: 'https://api.xiaomimimo.com/v1/chat/completions',
        apiKey: 'mock-key',
        voice: 'mimo_default',
        format: 'wav',
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const personas: AgentLabPersona[] = [
      {
        id: 'persona_ajie',
        name: '阿杰复刻声线',
        voiceProfile: {
          ratio: 0.3,
          refClips: [{ path: refWavPath, text: '这是一段三秒参考音频' }],
        },
        voice: { providerId: 'tts_mimo', mode: 'clone' },
      } as unknown as AgentLabPersona,
    ];

    const synthesizeSpy = vi.fn(
      async (_cfg: TtsProviderConfig, text: string, _opts: TtsSynthesizeOptions) => ({
        audio: makeWav(text.length > 20 ? 1500 : 1000),
        format: 'wav',
      }),
    );

    const service = new GroupEventsMediaService({
      groupEvents: {
        getGroupState: () => createMockStateView(),
        readRawGroupMessages: async () => SAMPLE_MESSAGES,
        resolveTextEndpoint: () => null,
        getTextReasoningEffort: () => 'balanced',
        getAiPrivacySettings: () => ({
          namePriority: 'card_nick',
          allowRemark: false,
          remarkScopes: [],
          comicDefaultAnonymous: false,
          anonymizeGroupEvents: false,
          maskSensitiveNumbers: false,
        }),
      },
      tts: { synthesize: synthesizeSpy },
      getTtsProviders: () => providers,
      listPersonas: () => personas,
    });

    const options = service.listRadioTtsOptions();
    expect(options.hasCloudTts).toBe(true);
    expect(options.cloneRoles).toHaveLength(1);
    expect(options.cloneRoles[0]!.personaId).toBe('persona_ajie');
    expect(options.cloneRoles[0]!.ready).toBe(true);

    const script = await service.generateRadioScript('123456', {
      groupName: '研发冲刺群',
      mode: 'local',
    });
    const slice = script.lines.slice(0, 3);
    const result = await service.synthesizeRadio({
      groupName: '研发冲刺群',
      title: script.title,
      hostAName: script.hostAName,
      hostBName: script.hostBName,
      lines: slice,
      hostAVoice: { providerId: 'tts_mimo', personaId: 'persona_ajie' },
      hostBVoice: { providerId: 'tts_mimo', voice: 'mimo_default' },
    });

    expect(result.engine).toBe('cloud-tts');
    expect(result.synthesizedCount).toBe(3);
    expect(result.format).toBe('wav');
    expect(result.audioBase64).toBeTruthy();

    // 主播 A 传入了 3 秒复刻 refClip
    const firstCallOpts = synthesizeSpy.mock.calls[0]![2];
    expect(firstCallOpts.refClip?.path).toBe(refWavPath);

    // 合并后的 WAV 真实时长应与 totalDurationMs 接近
    const mergedBuf = Buffer.from(result.audioBase64!, 'base64');
    const measuredMs = measureAudioDurationMs(mergedBuf, 'wav', '');
    expect(Math.abs(measuredMs - result.totalDurationMs)).toBeLessThan(80);
    expect(result.lrc).toContain('[00:00.00]');
    expect(result.srt).toContain('3\n');
  });

  it('tryConcatAudioBuffers 正确拼接同参数 WAV 并拒绝异构格式混拼', () => {
    const wav1 = makeWav(1000);
    const wav2 = makeWav(1200);
    const ok = tryConcatAudioBuffers(
      [
        { audio: wav1, format: 'wav' },
        { audio: wav2, format: 'wav' },
      ],
      200,
    );
    expect(ok).not.toBeNull();
    expect(ok!.format).toBe('wav');
    const total = measureAudioDurationMs(ok!.audio, 'wav', '');
    expect(total).toBeGreaterThanOrEqual(2350);
    expect(total).toBeLessThanOrEqual(2450);

    const mixed = tryConcatAudioBuffers([
      { audio: wav1, format: 'wav' },
      { audio: Buffer.from('fake-mp3-bytes'), format: 'mp3' },
    ]);
    expect(mixed).toBeNull();
  });

  it('已配置文本模型时，AI 报纸润色与 AI 双人电台脚本可正确替换文案并严格保留真实照片与原消息锚点', async () => {
    const requestJsonMock = vi.fn(async (_ep: unknown, _path: string, init: { body?: string }) => {
      const payload = JSON.parse(String(init.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sys = payload.messages?.[0]?.content ?? '';
      if (sys.includes('报刊与杂志编辑部主编')) {
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  mastheadSubtitle: 'AI 精编 · 周末特别增刊',
                  headline: '深夜一行锁，换来满屏绿灯与咖啡香',
                  subheadline: '阿杰与小琳联手击溃缓存竞态，老陈的深烘豆意外反转成全群爆款',
                  leadParagraphs: [
                    '昨夜群内上演了一场教科书级的技术救火。',
                    '最终全群在 CI 绿灯的欢呼中迎来安稳好梦。',
                  ],
                  columns: [
                    {
                      eventId: 'ev_2',
                      kicker: '生活风味',
                      title: '乌龙深烘豆的逆袭',
                      lead: '从全群群嘲到集体真香，只差一壶热水。',
                      paragraphs: ['老陈阴差阳错下单的深烘豆，冲泡后香气直接征服全群。'],
                    },
                  ],
                  photoCaptions: [],
                  editorNote: '编辑部按：技术与咖啡，皆不可辜负。',
                }),
              },
            },
          ],
        };
      }
      return {
        choices: [
          {
            message: {
              content: JSON.stringify({
                title: '研发冲刺群 · 深夜电台',
                subtitle: 'AI 捧逗双人互动版',
                lines: [
                  {
                    speaker: 'A',
                    text: '哈喽各位，今晚咱们群简直堪比大片现场！',
                    emotion: '开心',
                    anchorCode: 'e1',
                  },
                  {
                    speaker: 'B',
                    text: '可不是嘛，听说阿杰为了那行锁差点没睡着？',
                    emotion: '惊讶',
                    anchorCode: 'q1',
                  },
                  {
                    speaker: 'A',
                    text: '没错，还好小琳及时补了并发测试，全绿收官！',
                    emotion: '兴奋',
                    anchorCode: 'e1',
                  },
                  {
                    speaker: 'B',
                    text: '那老陈买错的深烘咖啡豆正好给大家庆功喝上！',
                    emotion: '开心',
                    anchorCode: 'e2',
                  },
                ],
              }),
            },
          },
        ],
      };
    });

    const service = new GroupEventsMediaService({
      groupEvents: {
        getGroupState: () => createMockStateView(),
        readRawGroupMessages: async () => SAMPLE_MESSAGES,
        resolveTextEndpoint: () => ({
          baseUrl: 'https://api.example.invalid/v1',
          apiKey: 'mock-key',
          model: 'mock-model',
          providerId: 'p1',
          providerName: 'MockAI',
          kind: 'chat',
        }),
        getTextReasoningEffort: () => 'balanced',
        getAiPrivacySettings: () => ({
          namePriority: 'card_nick',
          allowRemark: false,
          remarkScopes: [],
          comicDefaultAnonymous: false,
          anonymizeGroupEvents: false,
          maskSensitiveNumbers: false,
        }),
      },
      requestJson: requestJsonMock as never,
    });

    const aiPaper = await service.generateNewspaper('123456', {
      groupName: '研发冲刺群',
      mode: 'ai',
      editionStyle: 'vintage',
    });
    expect(aiPaper.modeUsed).toBe('ai');
    expect(aiPaper.headline).toBe('深夜一行锁，换来满屏绿灯与咖啡香');
    expect(aiPaper.photos).toHaveLength(2);
    expect(aiPaper.columns[0]!.kicker).toBe('生活风味');

    const aiRadio = await service.generateRadioScript('123456', {
      groupName: '研发冲刺群',
      mode: 'ai',
      hostAName: '阿南',
      hostBName: '小北',
    });
    expect(aiRadio.modeUsed).toBe('ai');
    expect(aiRadio.lines).toHaveLength(4);
    expect(aiRadio.lines[1]!.source?.msgId).toBe('m_101');
    expect(aiRadio.lines[1]!.source?.seq).toBe('1001');
    expect(aiRadio.lines[3]!.source?.msgId).toBe('m_201');
  });
});
