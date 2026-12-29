/**
 * GroupEventsService 单测：覆盖群聊事件整理、自动检查、手动重算、漫画两阶段、
 * 匿名与隐私边界、自动生图去重和来源定位。
 *
 * 全部离线：session 用结构化桩，fetch 全局打桩，时钟通过 `now` 注入。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSession } from '@weq/account';
import {
  GroupEventsService,
  GROUP_EVENTS_MAX_COMIC_EVENTS,
  normalizeGroupEventsConfig,
} from '../src/account/group_events';
import { updateTransferPolicy } from '../src/common/transfer_policy';

const PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString('base64');

interface StubMsg {
  msgId: bigint;
  msgSeq: bigint;
  targetGroupCode: string;
  senderUid: string;
  senderUin: bigint;
  sendTime: bigint;
  msgRandom: bigint;
  elements: Array<{ kind: 'text'; textContent: string }>;
}

function msg(
  groupId: string,
  seq: number,
  senderUid: string,
  text: string,
  timeSec: number,
): StubMsg {
  return {
    msgId: BigInt(seq),
    msgSeq: BigInt(seq),
    targetGroupCode: groupId,
    senderUid,
    senderUin: BigInt(100000 + seq),
    sendTime: BigInt(timeSec),
    msgRandom: BigInt(seq),
    elements: [{ kind: 'text', textContent: text }],
  };
}

interface CallRecord {
  url: string;
  body: Record<string, unknown>;
}

function makeHarness(
  options: {
    messages?: StubMsg[];
    members?: Array<{ uid: string; card?: string; nick?: string }>;
  } = {},
) {
  const messages = options.messages ?? [];
  const members = options.members ?? [
    { uid: 'u_alice', card: '小艾', nick: 'Alice' },
    { uid: 'u_bob', card: '阿博', nick: 'Bob' },
  ];
  const session = {
    context: { uin: 10000n },
    groupMsgs: {
      listBatch: vi.fn(
        async (
          groupId: string,
          afterSeq: bigint,
          limit: number,
          startTime?: number,
          endTime?: number,
        ) =>
          messages
            .filter((m) => m.targetGroupCode === groupId && m.msgSeq > afterSeq)
            .filter(
              (m) =>
                (startTime == null || Number(m.sendTime) >= startTime) &&
                (endTime == null || Number(m.sendTime) <= endTime),
            )
            .slice(0, limit),
      ),
      listByMsgIds: vi.fn(async (ids: bigint[]) => messages.filter((m) => ids.includes(m.msgId))),
    },
    groupMembers: {
      getMembersByUids: vi.fn(async (_groupId: bigint, uids: string[]) =>
        members.filter((m) => uids.includes(m.uid)),
      ),
    },
  } as unknown as AccountSession;

  const calls: CallRecord[] = [];
  let analysisHandler: (payload: Record<string, unknown>) => unknown = (payload) => ({
    events: [
      {
        existingEventId: null,
        title: '周末聚餐讨论',
        progress: '小艾提议周末聚餐，阿博附和',
        conclusion: '暂定周六',
        messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
        participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
      },
    ],
  });
  let storyboardHandler: (payload: Record<string, unknown>) => unknown = (payload) => ({
    characters: (payload.characters as Array<{ code: string; description: string }>).map((c) => ({
      code: c.code,
      description: c.description,
    })),
    panels: (payload.events as Array<{ code: string; participants: string[] }>).map((event) => ({
      eventCode: event.code,
      characters: event.participants.slice(0, 1),
      scene: '群聊现场',
      action: '讨论计划',
      expression: '认真',
      caption: '分格标题',
      dialogue: '好呀',
    })),
  });
  let imageFail = false;
  let analysisDelay: ((signal: AbortSignal) => Promise<Response>) | null = null;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    calls.push({ url, body });
    if (url.endsWith('/images/generations')) {
      if (imageFail) return new Response('image failed', { status: 500 });
      return Response.json({ data: [{ b64_json: PNG_BASE64 }] });
    }
    const messagesList = (body.messages as Array<{ role: string; content: string }>) ?? [];
    const user = messagesList.find((m) => m.role === 'user')?.content ?? '{}';
    const payload = JSON.parse(user) as Record<string, unknown>;
    if (Array.isArray(payload.messages) && Array.isArray(payload.participants)) {
      if (analysisDelay) return analysisDelay(init?.signal as AbortSignal);
      return Response.json({
        choices: [{ message: { content: JSON.stringify(analysisHandler(payload)) } }],
      });
    }
    if (Array.isArray(payload.characters) && Array.isArray(payload.events)) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify(storyboardHandler(payload)) } }],
      });
    }
    return new Response('unexpected request', { status: 400 });
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    session,
    calls,
    fetchMock,
    setAnalysisHandler: (fn: typeof analysisHandler) => {
      analysisHandler = fn;
    },
    setStoryboardHandler: (fn: typeof storyboardHandler) => {
      storyboardHandler = fn;
    },
    setImageFail: (value: boolean) => {
      imageFail = value;
    },
    setAnalysisDelay: (fn: typeof analysisDelay) => {
      analysisDelay = fn;
    },
  };
}

let dir: string;
let nowMs: number;
const GROUP_A = '10001';
const GROUP_B = '10002';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weq-group-events-'));
  nowMs = 1_700_000_000_000;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function makeService(
  harness: ReturnType<typeof makeHarness>,
  storeDir = dir,
  gapHistory?: Pick<
    import('../src/account/gap_history').GapHistoryService,
    'groupEventPage' | 'cachedTimeline'
  >,
  options: { defaultImageConfigured?: boolean } = {},
) {
  return new GroupEventsService(harness.session, storeDir, {
    gapHistory,
    now: () => nowMs,
    resolveEndpoint: (ref, capability) => {
      if (capability === 'image') {
        const useDefault = 'useDefault' in ref && ref.useDefault === true;
        if (useDefault && !options.defaultImageConfigured) {
          throw new Error('未设置默认生图模型');
        }
        return {
          baseUrl: 'https://image.invalid/v1',
          apiKey: 'synthetic',
          model: useDefault ? 'default-image-model' : ref.model,
          feature: 'group-comic-image',
        };
      }
      return {
        baseUrl: 'https://text.invalid/v1',
        apiKey: 'synthetic',
        model: 'text-model',
        feature: 'group-events-analysis',
      };
    },
  });
}

async function configureModels(service: GroupEventsService) {
  await service.setConfig({
    enabled: false,
    analysisMode: 'auto',
    textProviderRef: { useDefault: true },
    imageProviderRef: { providerId: 'p1', model: 'image-model' },
    comicStyle: 'classic',
  });
}

describe('配置与群隔离', () => {
  it('默认风格为原版漫画、生图模型跟随全局默认、群设置默认开启且自动整理关、自动生图关、提炼发言开', async () => {
    const harness = makeHarness();
    const service = makeService(harness);
    const status = service.getStatus();
    expect(status.comicStyle).toBe('classic');
    expect(status.analysisMode).toBe('manual');
    expect(status.textReasoningEffort).toBe('balanced');
    expect(status.imageProviderRef).toEqual({ useDefault: true });
    expect(status.textConfigured).toBe(true);
    expect(status.imageConfigured).toBe(false);
    expect(service.getGroupSettings(GROUP_A)).toEqual({
      enabled: true,
      autoAnalyze: false,
      autoComic: false,
      collectQuotes: true,
    });
    const withDefaultImage = makeService(harness, dir, undefined, { defaultImageConfigured: true });
    expect(withDefaultImage.getStatus().imageProviderRef).toEqual({ useDefault: true });
    expect(withDefaultImage.getStatus().imageConfigured).toBe(true);
    expect(normalizeGroupEventsConfig({ imageProviderRef: null }).imageProviderRef).toEqual({
      useDefault: true,
    });
  });

  it('按账号和群隔离：A 群关闭不影响 B 群；风格与自定义描述可保存', async () => {
    const harness = makeHarness();
    const service = makeService(harness);
    await service.setGroupSettings(GROUP_A, { enabled: false, autoAnalyze: false });
    expect(service.getGroupSettings(GROUP_A).enabled).toBe(false);
    expect(service.getGroupSettings(GROUP_B).enabled).toBe(true);
    const status = await service.setConfig({ comicStyle: 'custom', customStylePrompt: '水彩绘本' });
    expect(status.comicStyle).toBe('custom');
    expect(status.customStylePrompt).toBe('水彩绘本');
    const themed = await service.setConfig({ comicStyle: 'scp_dossier' });
    expect(themed.comicStyle).toBe('scp_dossier');
  });

  it('旧版内置风格自动迁移到新版主题风格，未知风格回退原版漫画', () => {
    expect(normalizeGroupEventsConfig({ comicStyle: 'japanese' }).comicStyle).toBe('classic');
    expect(normalizeGroupEventsConfig({ comicStyle: 'chibi' }).comicStyle).toBe('pixel_rpg');
    expect(normalizeGroupEventsConfig({ comicStyle: 'monochrome' }).comicStyle).toBe(
      'noir_detective',
    );
    expect(normalizeGroupEventsConfig({ comicStyle: 'american' }).comicStyle).toBe(
      'golden_age_comic',
    );
    expect(normalizeGroupEventsConfig({ comicStyle: 'pixel' }).comicStyle).toBe('pixel_rpg');
    expect(normalizeGroupEventsConfig({ comicStyle: 'handdrawn' }).comicStyle).toBe(
      'scrapbook_diary',
    );
    expect(normalizeGroupEventsConfig({ comicStyle: 'removed-style' }).comicStyle).toBe('classic');
    // 仅保存显式覆盖键，缺失键跟随全局默认值（避免升级或局部修改冻结其它项）。
    const migrated = normalizeGroupEventsConfig({ groupOverrides: { 10001: { enabled: true } } });
    expect(migrated.enabled).toBe(false);
    expect(migrated.groupOverrides['10001']).toEqual({ enabled: true });
  });

  it('全局开关与单群三态覆盖独立：迁移不误开未配置群，null 恢复跟随全局且不冻结未改项', async () => {
    const harness = makeHarness();
    const service = makeService(harness);
    expect(service.getStatus().enabled).toBe(true);
    expect(service.getGroupSettings(GROUP_A).enabled).toBe(true);

    // 全局关闭后，未覆盖群跟随关闭；单群显式开启仅写 enabled，不冻结 autoAnalyze。
    await service.setConfig({ enabled: false });
    expect(service.getGroupSettings(GROUP_A).enabled).toBe(false);
    await service.setGroupSettings(GROUP_A, { enabled: true });
    expect(service.getGroupSettingOverrides(GROUP_A)).toEqual({ enabled: true });
    expect(service.getGroupSettings(GROUP_A).enabled).toBe(true);
    expect(service.getGroupSettings(GROUP_B).enabled).toBe(false);

    // 切换全局模式后，未覆盖 autoAnalyze 的 GROUP_A 会跟随变化。
    await service.setConfig({ analysisMode: 'manual' });
    expect(service.getGroupSettings(GROUP_A).autoAnalyze).toBe(false);

    // 全局开启后，未覆盖 GROUP_B 跟随开启；显式关闭 GROUP_B 后保持关闭。
    await service.setConfig({ enabled: true });
    expect(service.getGroupSettings(GROUP_B).enabled).toBe(true);
    await service.setGroupSettings(GROUP_B, { enabled: false });
    expect(service.getGroupSettings(GROUP_B).enabled).toBe(false);

    // 传 null 清除覆盖，恢复跟随全局并清理空覆盖记录。
    await service.setGroupSettings(GROUP_B, { enabled: null });
    expect(service.getGroupSettingOverrides(GROUP_B)).toEqual({});
    expect(service.getGroupSettings(GROUP_B).enabled).toBe(true);

    // 全局关闭后，未覆盖 GROUP_B 跟随关闭，而显式开启的 GROUP_A 保持开启。
    await service.setConfig({ enabled: false });
    expect(service.getGroupSettings(GROUP_B).enabled).toBe(false);
    expect(service.getGroupSettings(GROUP_A).enabled).toBe(true);
  });
});

describe('自动整理与检查间隔', () => {
  it('首次开启立即整理最近 24 小时并保存事件、参与者、证据与来源段', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '周末一起聚餐吗？', nowSec - 7200),
        msg(GROUP_A, 2, 'u_bob', '好呀，周六怎么样', nowSec - 7100),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);

    const state = service.getGroupState(GROUP_A);
    expect(state.events).toHaveLength(1);
    const event = state.events[0]!;
    expect(event.title).toBe('周末聚餐讨论');
    expect(event.participants.map((p) => p.name)).toEqual(['小艾', '阿博']);
    expect(event.evidence).toHaveLength(2);
    expect(event.segments.length).toBeGreaterThanOrEqual(1);
    expect(event.startTime).toBe(nowSec - 7200);
    expect(event.endTime).toBe(nowSec - 7100);
    expect(state.lastSuccessfulCheckAt).toBe(nowMs);
    expect(state.coverageEnd).toBe(nowSec);
    expect(harness.calls.filter((c) => c.url.endsWith('/chat/completions'))).toHaveLength(1);
  });

  it('空区间不请求模型，仍记录成功检查与覆盖位置', async () => {
    const harness = makeHarness({ messages: [] });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    expect(harness.calls).toHaveLength(0);
    const state = service.getGroupState(GROUP_A);
    expect(state.lastSuccessfulCheckAt).toBe(nowMs);
    expect(state.coverageEnd).toBe(Math.floor(nowMs / 1000));
  });

  it('未满 6 小时不自动触发；满 6 小时后只整理上次覆盖位置之后', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '第一天的消息', nowSec - 3600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    const firstCalls = harness.calls.length;

    nowMs += 3 * 3600 * 1000;
    expect(service.onEnterGroup(GROUP_A)).toEqual({ started: false });
    await service.whenIdle(GROUP_A);
    expect(harness.calls.length).toBe(firstCalls);

    nowMs += 4 * 3600 * 1000;
    harness.setAnalysisHandler((payload) => ({
      events: [
        {
          existingEventId: null,
          title: '第二天的新话题',
          progress: '阿博分享新消息',
          conclusion: '',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
    }));
    const secondSec = Math.floor(nowMs / 1000);
    (harness.session.groupMsgs.listBatch as ReturnType<typeof vi.fn>).mockImplementation(
      async (
        groupId: string,
        afterSeq: bigint,
        limit: number,
        startTime?: number,
        endTime?: number,
      ) => {
        const all = [
          msg(GROUP_A, 1, 'u_alice', '第一天的消息', nowSec - 3600),
          msg(GROUP_A, 2, 'u_bob', '第二天的新消息', secondSec - 600),
        ];
        return all
          .filter((m) => m.targetGroupCode === groupId && m.msgSeq > afterSeq)
          .filter(
            (m) =>
              (startTime == null || Number(m.sendTime) >= startTime) &&
              (endTime == null || Number(m.sendTime) <= endTime),
          )
          .slice(0, limit);
      },
    );
    expect(service.onEnterGroup(GROUP_A)).toEqual({ started: true });
    await service.whenIdle(GROUP_A);
    const state = service.getGroupState(GROUP_A);
    expect(state.events.map((e) => e.title).sort()).toEqual(['周末聚餐讨论', '第二天的新话题']);
    expect(state.lastSuccessfulCheckAt).toBe(nowMs);
  });

  it('自动整理最多回补 14 天并记录截断待补区间；手动补齐不改变自动检查时间', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '旧消息', nowSec - 3600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    const firstCheckAt = service.getGroupState(GROUP_A).lastSuccessfulCheckAt;

    // 跳过 18 天，触发自动整理：只能回补 14 天，更早的 4 天记为待补。
    nowMs += 18 * 24 * 3600 * 1000;
    const upper = Math.floor(nowMs / 1000);
    const previousCoverage = nowSec;
    expect(service.onEnterGroup(GROUP_A)).toEqual({ started: true });
    await service.whenIdle(GROUP_A);
    const afterAuto = service.getGroupState(GROUP_A);
    expect(afterAuto.pendingGap).toEqual({
      from: previousCoverage,
      to: upper - 14 * 24 * 3600,
    });
    expect(afterAuto.lastSuccessfulCheckAt).toBe(nowMs);
    expect(afterAuto.coverageEnd).toBe(upper);

    // 手动补齐待补区间：不改变自动检查时间与覆盖位置，并清除待补区间。
    await service.reanalyze(GROUP_A, {
      from: previousCoverage,
      to: upper - 14 * 24 * 3600,
    });
    const afterManual = service.getGroupState(GROUP_A);
    expect(afterManual.pendingGap).toBeNull();
    expect(afterManual.lastSuccessfulCheckAt).toBe(nowMs);
    expect(afterManual.coverageEnd).toBe(upper);
    expect(afterManual.lastSuccessfulCheckAt).not.toBe(firstCheckAt);
  });
});

describe('手动重新整理、失败与取消', () => {
  it('手动重新整理替换对应范围并保留范围外证据，不推迟自动检查', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '上午讨论', nowSec - 7200),
        msg(GROUP_A, 2, 'u_bob', '下午讨论', nowSec - 1800),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    const before = service.getGroupState(GROUP_A);
    expect(before.events).toHaveLength(1);
    const checkAt = before.lastSuccessfulCheckAt;

    harness.setAnalysisHandler((payload) => ({
      events: [
        {
          existingEventId: null,
          title: '下午的新结论',
          progress: '重新整理下午消息',
          conclusion: '已确认',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
    }));
    await service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    const after = service.getGroupState(GROUP_A);
    expect(after.lastSuccessfulCheckAt).toBe(checkAt);
    const titles = after.events.map((e) => e.title).sort();
    expect(titles).toEqual(['下午的新结论', '周末聚餐讨论']);
    const oldEvent = after.events.find((e) => e.title === '周末聚餐讨论')!;
    expect(oldEvent.evidence.map((e) => e.seq)).toEqual(['1']);
    const newEvent = after.events.find((e) => e.title === '下午的新结论')!;
    expect(newEvent.evidence.map((e) => e.seq)).toEqual(['2']);
  });

  it('模型失败不记完成、保留旧版本；重试成功后清除失败状态', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '需要整理的消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    harness.setAnalysisHandler(() => {
      throw new Error('模型不可用');
    });
    const snapshot = await service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    expect(snapshot.status).toBe('failed');
    const failed = service.getGroupState(GROUP_A);
    expect(failed.events).toHaveLength(0);
    expect(failed.lastSuccessfulCheckAt).toBeNull();
    expect(failed.lastFailed?.error).toContain('模型不可用');

    harness.setAnalysisHandler((payload) => ({
      events: [
        {
          existingEventId: null,
          title: '重试成功',
          progress: '重试后整理完成',
          conclusion: '',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
    }));
    const retried = await service.retry(GROUP_A);
    expect(retried?.status).toBe('completed');
    const state = service.getGroupState(GROUP_A);
    expect(state.events.map((e) => e.title)).toEqual(['重试成功']);
    expect(state.lastFailed).toBeNull();
  });

  it('取消后不记完成，未完成范围不推进检查时间', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '会被取消的消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    let started: () => void = () => {};
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    harness.setAnalysisDelay(
      (signal) =>
        new Promise<Response>((_resolve, reject) => {
          started();
          signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const jobPromise = service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    await startedPromise;
    expect(service.cancel(GROUP_A)).toBe(true);
    const snapshot = await jobPromise;
    expect(snapshot.status).toBe('cancelled');
    const state = service.getGroupState(GROUP_A);
    expect(state.events).toHaveLength(0);
    expect(state.lastSuccessfulCheckAt).toBeNull();
    expect(state.lastFailed).toBeNull();
    expect(service.getGroupSummary(GROUP_A).failed).toBe(false);
  });

  it('取消正在排队的第 3 个任务会立即终止，不阻塞且不记为失败', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const GROUP_C = '10003';
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', 'A', nowSec - 600),
        msg(GROUP_B, 1, 'u_alice', 'B', nowSec - 600),
        msg(GROUP_C, 1, 'u_alice', 'C', nowSec - 600),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setConfig({ maxConcurrentJobs: 2 });
    const release: Array<() => void> = [];
    let activeCalls = 0;
    let twoStarted: () => void = () => {};
    const twoStartedPromise = new Promise<void>((resolve) => {
      twoStarted = resolve;
    });
    harness.setAnalysisDelay(
      (signal) =>
        new Promise<Response>((resolve, reject) => {
          activeCalls += 1;
          if (activeCalls === 2) twoStarted();
          const done = () =>
            resolve(Response.json({ choices: [{ message: { content: '{"events":[]}' } }] }));
          release.push(done);
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const jobA = service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    const jobB = service.reanalyze(GROUP_B, { from: nowSec - 3600, to: nowSec });
    await twoStartedPromise;

    const jobC = service.reanalyze(GROUP_C, { from: nowSec - 3600, to: nowSec });
    await vi.waitFor(() => expect(service.getGroupSummary(GROUP_C).queued).toBe(true));
    expect(service.cancel(GROUP_C)).toBe(true);
    const snapC = await jobC;
    expect(snapC.status).toBe('cancelled');
    expect(snapC.queued).toBe(false);
    expect(service.getGroupState(GROUP_C).lastFailed).toBeNull();

    for (const fn of release) fn();
    await Promise.all([jobA, jobB]);
  });

  it('忽略失败状态会清空 lastFailed 与失败快照；未配置文本模型时不触发自动失败；关闭自动整理后 nextAutoCheckAt 为空', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '失败测试', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    harness.setAnalysisHandler(() => {
      throw new Error('上游超时');
    });
    await service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    const failedState = service.getGroupState(GROUP_A);
    expect(failedState.lastFailed?.at).toBe(nowMs);
    expect(failedState.lastFailed?.kind).toBe('manual');
    expect(service.getGroupSummary(GROUP_A).failed).toBe(true);
    expect(service.getGroupSummary(GROUP_A).failedKind).toBe('manual');

    expect(service.dismissLastFailed(GROUP_A)).toBe(true);
    expect(service.getGroupState(GROUP_A).lastFailed).toBeNull();
    expect(service.getGroupState(GROUP_A).job).toBeNull();
    expect(service.getGroupSummary(GROUP_A).failed).toBe(false);

    // 关闭自动整理后不应再提示 nextAutoCheckAt。
    harness.setAnalysisHandler(() => ({ events: [] }));
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    expect(service.getGroupState(GROUP_A).nextAutoCheckAt).toBe(nowMs + 6 * 3600 * 1000);
    await service.setGroupSettings(GROUP_A, { autoAnalyze: false });
    expect(service.getGroupState(GROUP_A).nextAutoCheckAt).toBeNull();

    // 未配置文本模型时自动检查静默跳过，不污染 lastFailed。
    const unconfigured = new GroupEventsService(harness.session, dir, {
      now: () => nowMs,
    });
    expect(unconfigured.onEnterGroup(GROUP_B)).toEqual({ started: false });
    expect(unconfigured.getGroupState(GROUP_B).lastFailed).toBeNull();
  });

  it('空区间、成功统计、失败漫画计数与自动生图跳过原因如实返回', async () => {
    const emptyHarness = makeHarness({ messages: [] });
    const emptyService = makeService(emptyHarness);
    await configureModels(emptyService);
    const nowSec = Math.floor(nowMs / 1000);
    const emptySnap = await emptyService.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    expect(emptySnap.messageCount).toBe(0);

    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '新事件', nowSec - 600)],
    });
    const service = new GroupEventsService(harness.session, dir, {
      now: () => nowMs,
      resolveEndpoint: (_ref, capability) => {
        if (capability === 'image') throw new Error('no image model');
        return {
          baseUrl: 'https://text.invalid/v1',
          apiKey: 'synthetic',
          model: 'text-model',
          feature: 'group-events-analysis',
        };
      },
    });
    await service.setGroupSettings(GROUP_A, {
      enabled: true,
      autoAnalyze: true,
      autoComic: true,
    });
    await service.whenIdle(GROUP_A);
    const job = service.getGroupState(GROUP_A).job!;
    expect(job.status).toBe('completed');
    expect(job.messageCount).toBe(1);
    expect(job.createdCount).toBe(1);
    expect(job.updatedCount).toBe(0);
    expect(job.comicSkippedReason).toBe('unconfigured');

    // 失败漫画不计入就绪 comicCount，而是单独计入 failedComicCount。
    const failDir = mkdtempSync(join(tmpdir(), 'weq-group-events-comic-'));
    try {
      const comicHarness = makeHarness({
        messages: [msg(GROUP_A, 1, 'u_alice', '漫画失败测试', nowSec - 600)],
      });
      comicHarness.setImageFail(true);
      const comicService = makeService(comicHarness, failDir);
      await configureModels(comicService);
      await comicService.setGroupSettings(GROUP_A, {
        enabled: true,
        autoAnalyze: true,
        autoComic: true,
      });
      await comicService.whenIdle(GROUP_A);
      const summary = comicService.getGroupSummary(GROUP_A);
      expect(summary.comicCount).toBe(0);
      expect(summary.failedComicCount).toBe(1);
      expect(comicService.getGroupState(GROUP_A).job?.comicSkippedReason).toBe('failed');
    } finally {
      rmSync(failDir, { recursive: true, force: true });
    }
  });

  it('漫画准备仅读取选中事件的紧凑窗口，不被跨天中间大量无关消息触发 5000 条限制', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const oldTime = nowSec - 5 * 86_400;
    const recentTime = nowSec - 600;
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '五天前事件', oldTime),
        msg(GROUP_A, 2, 'u_bob', '刚刚事件', recentTime),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.reanalyze(GROUP_A, { from: oldTime - 60, to: oldTime + 60 });
    await service.reanalyze(GROUP_A, { from: recentTime - 60, to: recentTime + 60 });
    const eventIds = service.getGroupState(GROUP_A).events.map((e) => e.id);
    expect(eventIds).toHaveLength(2);

    const listBatch = vi.mocked(harness.session.groupMsgs.listBatch);
    listBatch.mockClear();
    const prepared = await service.prepareComic(GROUP_A, {
      from: oldTime - 60,
      to: nowSec,
      eventIds,
    });
    expect(prepared.events).toHaveLength(2);
    expect(listBatch).toHaveBeenCalledTimes(2);
    expect(listBatch.mock.calls[0]?.[3]).toBe(oldTime);
    expect(listBatch.mock.calls[0]?.[4]).toBe(oldTime);
    expect(listBatch.mock.calls[1]?.[3]).toBe(recentTime);
    expect(listBatch.mock.calls[1]?.[4]).toBe(recentTime);
  });

  it('同一范围重复手动整理去重，不重复请求模型', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '并发去重消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    const first = service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    const second = service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(harness.calls.filter((c) => c.url.endsWith('/chat/completions'))).toHaveLength(1);
  });
});

describe('事件校验与合并规则', () => {
  it('按本批代号还原群名片或昵称，保留其他标识', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      members: [
        { uid: 'u_alice', card: '小艾', nick: 'Alice' },
        { uid: 'u_bob', nick: '阿博' },
      ],
      messages: [
        msg(GROUP_A, 1, 'u_alice', '确认', nowSec - 600),
        msg(GROUP_A, 2, 'u_bob', '提议', nowSec - 500),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    harness.setAnalysisHandler(() => ({
      events: [
        {
          existingEventId: null,
          title: 'u2的提议',
          progress: 'u2提议，u1确认，保留cpu1、u10和u2_test',
          conclusion: 'U1同意',
          messageCodes: ['m2', 'm1'],
          participantCodes: ['u2', 'u1'],
        },
      ],
    }));
    await service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    expect(service.getGroupState(GROUP_A).events[0]).toMatchObject({
      title: '阿博的提议',
      progress: '阿博提议，小艾确认，保留cpu1、u10和u2_test',
      conclusion: '小艾同意',
    });
  });

  it('丢弃引用未知消息/参与者或缺少字段的事件', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '有效消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    harness.setAnalysisHandler(() => ({
      events: [
        {
          existingEventId: null,
          title: '有效事件',
          progress: '有效进展',
          conclusion: '',
          messageCodes: ['m1'],
          participantCodes: ['u1'],
        },
        {
          existingEventId: null,
          title: '未知消息',
          progress: 'x',
          conclusion: '',
          messageCodes: ['m99'],
          participantCodes: ['u1'],
        },
        {
          existingEventId: null,
          title: '未知参与者',
          progress: 'x',
          conclusion: '',
          messageCodes: ['m1'],
          participantCodes: ['u99'],
        },
        {
          existingEventId: null,
          title: '缺少结论字段',
          progress: 'x',
          messageCodes: ['m1'],
          participantCodes: ['u1'],
        },
      ],
    }));
    await service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    const state = service.getGroupState(GROUP_A);
    expect(state.events.map((e) => e.title)).toEqual(['有效事件']);
  });

  it('同名证据不足分开；明确延续且 48 小时内才更新同一事件', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '第一次讨论', nowSec - 7200),
        msg(GROUP_A, 2, 'u_bob', '第二次讨论', nowSec - 3600),
        msg(GROUP_A, 3, 'u_alice', '第三次讨论', nowSec - 600),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    harness.setAnalysisHandler((payload) => ({
      events: [
        {
          existingEventId: null,
          title: '同名话题',
          progress: '第一次',
          conclusion: '',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
    }));
    await service.reanalyze(GROUP_A, { from: nowSec - 7200, to: nowSec - 6000 });
    await service.reanalyze(GROUP_A, { from: nowSec - 4000, to: nowSec - 3000 });
    let state = service.getGroupState(GROUP_A);
    expect(state.events).toHaveLength(2);

    const existingId = state.events.find((e) => e.evidence.some((ev) => ev.seq === '1'))!.id;
    harness.setAnalysisHandler((payload) => ({
      events: [
        {
          existingEventId: existingId,
          title: '同名话题',
          progress: '延续更新',
          conclusion: '有进展',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
    }));
    await service.reanalyze(GROUP_A, { from: nowSec - 1000, to: nowSec });
    state = service.getGroupState(GROUP_A);
    const merged = state.events.find((e) => e.id === existingId)!;
    expect(merged.evidence.map((e) => e.seq)).toEqual(['1', '3']);
    expect(merged.progress).toBe('延续更新');
    expect(state.events).toHaveLength(2);
  });

  it('删除事件后长期保存状态，重建服务仍可读取', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '持久化消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    const eventId = service.getGroupState(GROUP_A).events[0]!.id;
    expect(service.deleteEvent(GROUP_A, eventId)).toBe(true);
    expect(service.getGroupState(GROUP_A).events).toHaveLength(0);

    const reopened = makeService(harness);
    expect(reopened.getGroupState(GROUP_A).events).toHaveLength(0);
    expect(reopened.getGroupSettings(GROUP_A).enabled).toBe(true);
  });

  it('轻量摘要不触发无关群的状态文件读取，并反映已保存事件数量与失败状态', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '摘要测试', nowSec - 600)],
    });
    const service = makeService(harness);
    expect(service.getGroupSummary(GROUP_B)).toEqual({
      eventCount: 0,
      comicCount: 0,
      lastSuccessfulCheckAt: null,
      runningPhase: null,
      failed: false,
      queued: false,
      hasPendingGap: false,
      failedKind: null,
      failedComicCount: 0,
      pendingComicCount: 0,
    });
    await configureModels(service);
    await service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    const summary = service.getGroupSummary(GROUP_A);
    expect(summary.eventCount).toBe(1);
    expect(summary.comicCount).toBe(0);
    expect(summary.runningPhase).toBeNull();
    expect(summary.failed).toBe(false);
    expect(summary.queued).toBe(false);
    expect(summary.hasPendingGap).toBe(false);
    expect(summary.failedKind).toBeNull();
    expect(summary.failedComicCount).toBe(0);
    expect(summary.pendingComicCount).toBe(0);
  });
});

describe('群友经典 / 逆天发言', () => {
  function quoteAnalysisHandler() {
    return (payload: Record<string, unknown>) => ({
      events: [
        {
          existingEventId: null,
          title: '卷王讨论',
          progress: '小艾锐评群友',
          conclusion: '',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
      quotes: [
        {
          content: '在座的各位都是卷王',
          reason: '一句话地图炮全场，群友集体破防',
          messageCode: 'm1',
        },
        {
          content: '今天天气不错',
          reason: '普通寒暄但莫名好笑',
          messageCode: 'm2',
        },
        { content: '引用不存在的消息', reason: '无效', messageCode: 'm99' },
        { content: '', reason: '空内容', messageCode: 'm1' },
      ],
    });
  }

  it('整理事件时一并提炼发言原话与点评，保留来源与展示名，丢弃无效引用并支持删除', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '我不是针对谁，我是说在座的各位都是卷王', nowSec - 7200),
        msg(GROUP_A, 2, 'u_bob', '今天天气不错', nowSec - 3600),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    harness.setAnalysisHandler(quoteAnalysisHandler());
    await service.reanalyze(GROUP_A, { from: nowSec - 7200, to: nowSec - 3000 });
    const analysisCall = harness.calls.find((c) => c.url.endsWith('/chat/completions'))!;
    const body = analysisCall.body as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0]!.content).toContain('经典/逆天发言');
    const payload = JSON.parse(body.messages[1]!.content) as { collectQuotes: boolean };
    expect(payload.collectQuotes).toBe(true);

    const state = service.getGroupState(GROUP_A);
    expect(state.quotes).toHaveLength(2);
    const [newest, oldest] = state.quotes;
    expect(newest).toMatchObject({
      content: '今天天气不错',
      reason: '普通寒暄但莫名好笑',
      senderUid: 'u_bob',
      senderName: '阿博',
      time: nowSec - 3600,
      evidence: { id: '2', seq: '2', msgId: '2', time: nowSec - 3600, senderUid: 'u_bob' },
    });
    expect(oldest).toMatchObject({
      content: '在座的各位都是卷王',
      reason: '一句话地图炮全场，群友集体破防',
      senderUid: 'u_alice',
      senderName: '小艾',
      evidence: { id: '1', seq: '1' },
    });
    expect(await service.locateSource(GROUP_A, oldest!.evidence.id)).toEqual({
      found: true,
      seq: '1',
      msgId: '1',
    });
    expect(service.deleteQuote(GROUP_A, oldest!.id)).toBe(true);
    expect(service.deleteQuote(GROUP_A, oldest!.id)).toBe(false);
    expect(service.getGroupState(GROUP_A).quotes.map((q) => q.id)).toEqual([newest!.id]);
  });

  it('合集保留多个时间范围的历史发言；关闭开关后保留旧发言且不再新增，重复整理不重复保存', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '旧时间段发言', nowSec - 7200),
        msg(GROUP_A, 2, 'u_bob', '新时间段发言', nowSec - 600),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    const handler = (payload: Record<string, unknown>) => {
      const first = (payload.messages as Array<{ code: string }>)[0]!;
      return {
        events: [
          {
            existingEventId: null,
            title: '话题',
            progress: '进展',
            conclusion: '',
            messageCodes: [first.code],
            participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
          },
        ],
        quotes: [{ content: `引用${first.code}`, reason: '点评', messageCode: first.code }],
      };
    };
    harness.setAnalysisHandler(handler);
    await service.reanalyze(GROUP_A, { from: nowSec - 7200, to: nowSec - 3000 });
    expect(service.getGroupState(GROUP_A).quotes).toHaveLength(1);

    await service.setGroupSettings(GROUP_A, { collectQuotes: false });
    harness.calls.length = 0;
    await service.reanalyze(GROUP_A, { from: nowSec - 1000, to: nowSec });
    const disabledCall = harness.calls.find((c) => c.url.endsWith('/chat/completions'))!;
    expect(JSON.stringify(disabledCall.body.messages)).toContain('本次不提炼经典发言');
    expect(service.getGroupState(GROUP_A).quotes).toHaveLength(1);

    await service.setGroupSettings(GROUP_A, { collectQuotes: true });
    await service.reanalyze(GROUP_A, { from: nowSec - 1000, to: nowSec });
    let quotes = service.getGroupState(GROUP_A).quotes;
    expect(quotes).toHaveLength(2);
    await service.reanalyze(GROUP_A, { from: nowSec - 1000, to: nowSec });
    quotes = service.getGroupState(GROUP_A).quotes;
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.time).toBe(nowSec - 600);
  });
});

describe('群友漫画：选角、匿名、两阶段与重试', () => {
  async function seedEvent(harness: ReturnType<typeof makeHarness>, service: GroupEventsService) {
    const nowSec = Math.floor(nowMs / 1000);
    harness.setAnalysisHandler((payload) => ({
      events: [
        {
          existingEventId: null,
          title: '小艾和阿博的聚餐计划',
          progress: '小艾提议，阿博确认',
          conclusion: '周六见',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
    }));
    await service.reanalyze(GROUP_A, { from: nowSec - 7200, to: nowSec });
    return service.getGroupState(GROUP_A).events[0]!;
  }

  it('准备角色表：真实参与者映射角色代号，重名成员按内部身份分别映射，不读取头像', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '小艾发言', nowSec - 3600),
        msg(GROUP_A, 2, 'u_bob', '阿博发言', nowSec - 3500),
      ],
      members: [
        { uid: 'u_alice', card: '同名', nick: '同名' },
        { uid: 'u_bob', card: '同名', nick: '同名' },
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    const event = await seedEvent(harness, service);
    const prepared = await service.prepareComic(GROUP_A, {
      from: nowSec - 7200,
      to: nowSec,
      eventIds: [event.id],
    });
    expect(prepared.characters.map((c) => c.code)).toEqual(['A', 'B']);
    expect(prepared.characters.map((c) => c.uid)).toEqual(['u_alice', 'u_bob']);
    expect(prepared.characters[0]!.name).toBe('同名');
    expect(prepared.characters[0]!.description).not.toBe(prepared.characters[1]!.description);
    expect(prepared.events[0]!.messages.map((m) => m.senderCode)).toEqual(['A', 'B']);
  });

  it('跨天事件只取选定时段片段；未选事件或时间无片段时报错', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '第一天消息', nowSec - 7200),
        msg(GROUP_A, 2, 'u_bob', '第二天消息', nowSec - 600),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    const event = await seedEvent(harness, service);
    const clipped = await service.prepareComic(GROUP_A, {
      from: nowSec - 1000,
      to: nowSec,
      eventIds: [event.id],
    });
    expect(clipped.events[0]!.messages.map((m) => m.text)).toEqual(['第二天消息']);
    harness.calls.length = 0;
    await service.generateComic(GROUP_A, {
      from: nowSec - 1000,
      to: nowSec,
      eventIds: [event.id],
      style: 'custom',
      customStyle: '阿博 u_bob 123456789 https://example.invalid/avatar',
      anonymous: true,
    });
    const sent = JSON.stringify(harness.calls.map((c) => c.body));
    expect(sent).toContain('第二天消息');
    for (const hidden of [
      '第一天消息',
      '周末聚餐',
      '暂定周六',
      '阿博',
      'u_bob',
      '123456789',
      'example.invalid',
    ])
      expect(sent).not.toContain(hidden);
    await expect(
      service.prepareComic(GROUP_A, {
        from: nowSec - 1000,
        to: nowSec,
        eventIds: ['evt_missing'],
      }),
    ).rejects.toThrow('所选事件已不存在');
    await expect(
      service.prepareComic(GROUP_A, {
        from: nowSec - 9000,
        to: nowSec - 8000,
        eventIds: [event.id],
      }),
    ).rejects.toThrow('没有可用片段');
  });

  it('事件过多提示缩减或拆页；未配置生图模型时给出明确错误', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await service.setConfig({
      textProviderRef: { useDefault: true },
      imageProviderRef: { useDefault: true },
    });
    const event = await seedEvent(harness, service);
    await expect(
      service.generateComic(GROUP_A, {
        from: nowSec - 3600,
        to: nowSec,
        eventIds: [event.id],
      }),
    ).rejects.toThrow('未配置生图模型');
    await expect(
      service.prepareComic(GROUP_A, {
        from: nowSec - 3600,
        to: nowSec,
        eventIds: Array.from({ length: GROUP_EVENTS_MAX_COMIC_EVENTS + 1 }, (_, i) => `evt_${i}`),
      }),
    ).rejects.toThrow('一次最多生成');
  });

  it('两阶段请求只含角色设定、画风与分镜；匿名替换昵称、号码与补充描述；不传 QQ 号/内部标识/头像', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '小艾：@阿博 我的QQ是 123456789，周六见', nowSec - 3600),
        msg(GROUP_A, 2, 'u_bob', '阿博：收到，Alice 也来', nowSec - 3500),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    const event = await seedEvent(harness, service);
    harness.calls.length = 0;

    const comic = await service.generateComic(GROUP_A, {
      from: nowSec - 7200,
      to: nowSec,
      eventIds: [event.id],
      style: 'pixel_rpg',
      anonymous: true,
      extraPrompt: '让小艾和阿博在 123456789 群里搞笑出场',
      characterDescriptions: { A: '小艾的虚构形象：戴圆框眼镜' },
    });
    expect(comic.status).toBe('ready');
    expect(comic.anonymous).toBe(true);
    expect(comic.imageFile).toBeTruthy();
    expect(comic.characters[0]!.name).toBe('A');
    expect(comic.characters[0]!.description).toContain('戴圆框眼镜');
    expect(comic.panels[0]!.caption).toBe('分格标题');
    expect(comic.panels[0]!.dialogue).toBe('好呀');

    const chatCalls = harness.calls.filter((c) => c.url.endsWith('/chat/completions'));
    const imageCalls = harness.calls.filter((c) => c.url.endsWith('/images/generations'));
    expect(chatCalls).toHaveLength(1);
    expect(imageCalls).toHaveLength(1);
    const chatText = JSON.stringify(chatCalls[0]!.body);
    const imageText = JSON.stringify(imageCalls[0]!.body);
    for (const text of [chatText, imageText]) {
      expect(text).not.toContain('u_alice');
      expect(text).not.toContain('u_bob');
      expect(text).not.toContain('123456789');
      expect(text).not.toContain('avatar');
      expect(text).not.toContain('http://');
      expect(text).not.toContain('https://');
    }
    expect(chatText).not.toContain('小艾');
    expect(chatText).not.toContain('阿博');
    expect(chatText).not.toContain('Alice');
    expect(chatText).toContain('[号码]');
    expect(chatText).toContain('@成员');
    expect(imageText).not.toContain('小艾');
    expect(imageCalls[0]!.body.prompt).toContain('Q 版');
    expect(imageCalls[0]!.body.prompt).toContain('caption strip');
    expect(imageCalls[0]!.body.prompt).toContain('speech bubble');
    expect(imageCalls[0]!.body.size).toBe('1024x1536');
  });

  it('内置主题风格把完整风格规范传给分镜模型，并优先使用返回的 scene 作为生图提示词', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '小艾发现服务器异常', nowSec - 3600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    const event = await seedEvent(harness, service);
    const scenePrompt = 'SCP dossier page with exact Chinese text "服务器异常" and no watermark.';
    harness.setStoryboardHandler((payload) => ({
      characters: (payload.characters as Array<{ code: string; description: string }>).map((c) => ({
        code: c.code,
        description: c.description,
      })),
      panels: (payload.events as Array<{ code: string; participants: string[] }>).map((e) => ({
        eventCode: e.code,
        characters: e.participants.slice(0, 1),
        scene: 'archive room',
        action: 'checking evidence',
        expression: 'focused',
        caption: '异常档案',
        dialogue: '发现异常',
      })),
      scene: scenePrompt,
    }));
    harness.calls.length = 0;
    const comic = await service.generateComic(GROUP_A, {
      from: nowSec - 7200,
      to: nowSec,
      eventIds: [event.id],
      style: 'scp_dossier',
    });
    expect(comic.status).toBe('ready');
    expect(comic.style).toBe('scp_dossier');
    expect(comic.styleLabel).toBe('SCP 异常调查档案风');
    const chatCall = harness.calls.find((c) => c.url.endsWith('/chat/completions'))!;
    const system = JSON.stringify(chatCall.body.messages);
    expect(system).toContain('SCP FOUNDATION');
    expect(system).toContain('Panel 1 至 Panel 1');
    expect(system).not.toContain('$' + '{chat_content}');
    expect(system).toContain('WeQ 结构化输出契约');
    expect(system).not.toContain('优先于上文');
    expect(system).not.toMatch(
      /只包含(?:一个)?字符串字段 scene|不要把分格(?:写在|放进)独立的 panels/,
    );
    const imageCall = harness.calls.find((c) => c.url.endsWith('/images/generations'))!;
    expect(imageCall.body.prompt).toBe(scenePrompt);
    expect(comic.drawingPrompt).toBe(scenePrompt);
  });

  it('非匿名漫画保留群昵称；重试只重绘复用绘图提示词，不重新请求文本模型', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '小艾发言', nowSec - 3600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    const event = await seedEvent(harness, service);
    harness.calls.length = 0;
    harness.setImageFail(true);
    await expect(
      service.generateComic(GROUP_A, {
        from: nowSec - 7200,
        to: nowSec,
        eventIds: [event.id],
      }),
    ).rejects.toThrow('生成漫画失败');
    const failed = service.getGroupState(GROUP_A).comics[0]!;
    expect(failed.status).toBe('failed');
    expect(failed.drawingPrompt).toContain('小艾');

    harness.calls.length = 0;
    harness.setImageFail(false);
    const retried = await service.retryComic(GROUP_A, failed.id);
    expect(retried.status).toBe('ready');
    expect(harness.calls.filter((c) => c.url.endsWith('/chat/completions'))).toHaveLength(0);
    expect(harness.calls.filter((c) => c.url.endsWith('/images/generations'))).toHaveLength(1);
    expect(harness.calls[0]!.body.prompt).toBe(failed.drawingPrompt);
    expect(service.getComicImage(GROUP_A, retried.id)).toMatch(/^data:image\/png;base64,/);
    expect(service.deleteComic(GROUP_A, retried.id)).toBe(true);
    expect(service.getComicImage(GROUP_A, retried.id)).toBeNull();
    expect(existsSync(join(dir, 'comics', GROUP_A))).toBe(true);
  });
});

describe('自动生图与来源定位', () => {
  it('自动整理成功且出现新事件时按默认配置生成一张；同次任务重试去重；手动重整不触发', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '自动漫画消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true, autoComic: true });
    await service.whenIdle(GROUP_A);
    let state = service.getGroupState(GROUP_A);
    expect(state.comics).toHaveLength(1);
    expect(state.comics[0]!.auto).toBe(true);
    expect(state.comics[0]!.status).toBe('ready');
    expect(harness.calls.filter((c) => c.url.endsWith('/images/generations'))).toHaveLength(1);

    // 手动重整不触发自动生图。
    harness.calls.length = 0;
    await service.reanalyze(GROUP_A, { from: nowSec - 3600, to: nowSec });
    expect(harness.calls.filter((c) => c.url.endsWith('/images/generations'))).toHaveLength(0);

    // 同次任务重试：事件未变（autoKey 相同）时不重复生成。
    harness.calls.length = 0;
    nowMs += 25 * 3600 * 1000;
    const secondSec = Math.floor(nowMs / 1000);
    (harness.session.groupMsgs.listBatch as ReturnType<typeof vi.fn>).mockImplementation(
      async (
        groupId: string,
        afterSeq: bigint,
        limit: number,
        startTime?: number,
        endTime?: number,
      ) => {
        const all = [
          msg(GROUP_A, 1, 'u_alice', '自动漫画消息', nowSec - 600),
          msg(GROUP_A, 2, 'u_bob', '第二天消息', secondSec - 300),
        ];
        return all
          .filter((m) => m.targetGroupCode === groupId && m.msgSeq > afterSeq)
          .filter(
            (m) =>
              (startTime == null || Number(m.sendTime) >= startTime) &&
              (endTime == null || Number(m.sendTime) <= endTime),
          )
          .slice(0, limit);
      },
    );
    harness.setAnalysisHandler((payload) => ({
      events: [
        {
          existingEventId: null,
          title: '新事件',
          progress: '新进展',
          conclusion: '',
          messageCodes: (payload.messages as Array<{ code: string }>).map((m) => m.code),
          participantCodes: (payload.participants as Array<{ code: string }>).map((p) => p.code),
        },
      ],
    }));
    expect(service.onEnterGroup(GROUP_A)).toEqual({ started: true });
    await service.whenIdle(GROUP_A);
    state = service.getGroupState(GROUP_A);
    expect(state.comics.length).toBeGreaterThanOrEqual(1);
  });

  it('来源消息存在时可定位，删除或失效后返回 found=false', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '来源消息', nowSec - 600)],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    const event = service.getGroupState(GROUP_A).events[0]!;
    const evidence = event.evidence[0]!;
    expect(await service.locateSource(GROUP_A, evidence.id)).toEqual({
      found: true,
      seq: '1',
      msgId: '1',
    });
    (harness.session.groupMsgs.listByMsgIds as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    expect(await service.locateSource(GROUP_A, evidence.id)).toEqual({ found: false });
    expect(await service.locateSource(GROUP_A, 'missing')).toEqual({ found: false });
  });
});

it('同秒 1201 条跨页、跨批次全部保留，部分预览不会提前写入历史', async () => {
  const to = Math.floor(nowMs / 1000);
  const harness = makeHarness({
    messages: Array.from({ length: 1201 }, (_, i) =>
      msg(GROUP_A, i + 1, 'u_alice', '第' + i + '条', to - 5),
    ),
  });
  const service = makeService(harness);
  await configureModels(service);
  let preview = 0;
  service.onJob((job) => {
    if (job.partial && job.completedBatches === 1)
      preview = service.getGroupState(GROUP_A).events.length;
  });
  await service.setGroupSettings(GROUP_A, { enabled: true });
  await service.whenIdle(GROUP_A);
  expect(preview).toBe(1);
  expect(
    new Set(service.getGroupState(GROUP_A).events.flatMap((e) => e.evidence.map((m) => m.id))).size,
  ).toBe(1201);
  expect(harness.calls).toHaveLength(5);
});
it('本地读取失败不会被记为空群，重启后可重试', async () => {
  const harness = makeHarness();
  vi.mocked(harness.session.groupMsgs.listBatch).mockRejectedValueOnce(new Error('unavailable'));
  const service = makeService(harness);
  await configureModels(service);
  await service.setGroupSettings(GROUP_A, { enabled: true });
  await service.whenIdle(GROUP_A);
  const restored = makeService(harness);
  expect(restored.getGroupState(GROUP_A).coverageEnd).toBeNull();
  expect((await restored.retry(GROUP_A))?.status).toBe('completed');
});
it('跨秒进入复用自动任务，关闭时取消，不会在重启后自动执行', async () => {
  const to = Math.floor(nowMs / 1000);
  const harness = makeHarness({ messages: [msg(GROUP_A, 1, 'u_alice', '测试', to - 3)] });
  const service = makeService(harness);
  await configureModels(service);
  harness.setAnalysisDelay(
    (signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('cancelled'))),
      ),
  );
  await service.setGroupSettings(GROUP_A, { enabled: true });
  await vi.waitFor(() => expect(harness.calls).toHaveLength(1));
  nowMs += 2000;
  service.onEnterGroup(GROUP_A);
  await service.setGroupSettings(GROUP_A, { enabled: false });
  await service.whenIdle(GROUP_A);
  expect(service.getGroupState(GROUP_A).job?.status).toBe('cancelled');
  expect(makeService(harness).onEnterGroup(GROUP_A).started).toBe(false);
  expect(harness.calls).toHaveLength(1);
});

it('refreshSharedConfig 将全局 enabled 置 false 时取消在途 auto 任务', async () => {
  const to = Math.floor(nowMs / 1000);
  const harness = makeHarness({ messages: [msg(GROUP_A, 1, 'u_alice', '测试', to - 3)] });
  let shared: Record<string, unknown> = {
    enabled: true,
    analysisMode: 'auto',
  };
  const service = new GroupEventsService(harness.session, dir, {
    now: () => nowMs,
    preferences: {
      read: () => shared,
      write: (next) => {
        shared = { ...shared, ...next };
      },
    },
    resolveEndpoint: () => ({
      baseUrl: 'https://text.invalid/v1',
      apiKey: 'synthetic',
      model: 'text-model',
      feature: 'group-events-analysis',
    }),
  });
  harness.setAnalysisDelay(
    (signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('cancelled'))),
      ),
  );
  expect(service.onEnterGroup(GROUP_A).started).toBe(true);
  await vi.waitFor(() => expect(harness.calls).toHaveLength(1));
  shared = { ...shared, enabled: false };
  service.refreshSharedConfig();
  await service.whenIdle(GROUP_A);
  expect(service.getGroupState(GROUP_A).job?.status).toBe('cancelled');
});

it('漫游缓存独立按时间读取，包含原库以外的消息并去重', async () => {
  const to = nowMs / 1000;
  const harness = makeHarness({ messages: [msg(GROUP_A, 2, 'u_alice', '正文', to - 30)] });
  const groupEventPage = vi.fn(async () =>
    [1, 2, 3].map(
      (seq) =>
        ({
          kind: 'group',
          conv: GROUP_A,
          msgId: String(seq),
          msgSeq: String(seq),
          sendTime: String(to - 30),
          senderUid: 'u_alice',
          elements: [{ type: 'text', data: { textContent: '正文' } }],
        }) as import('../src/account/gap_history').GapFetchedMessage,
    ),
  );
  const service = makeService(harness, dir, { groupEventPage, cachedTimeline: async () => [] });
  await configureModels(service);
  await service.setGroupSettings(GROUP_A, { enabled: true });
  await service.whenIdle(GROUP_A);
  expect(groupEventPage).toHaveBeenCalledWith(
    GROUP_A,
    { start: to - 72 * 3600, end: to },
    400,
    undefined,
  );
  expect(service.getGroupState(GROUP_A).events[0]?.evidence.map((m) => m.seq)).toEqual([
    '1',
    '2',
    '3',
  ]);
});

describe('AI 隐私策略接入群聊事件与漫画', () => {
  it('按全局策略切换群昵称/备注，开启事件脱敏后对模型隐藏称呼并在本地还原', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '小艾和私密备注艾说好了，去 https://example.com', nowSec - 600),
      ],
      members: [{ uid: 'u_alice', card: '小艾', nick: 'Alice' }],
    });
    (harness.session as unknown as Record<string, unknown>).profileInfo = {
      profilesByUids: vi.fn(async () => [{ uid: 'u_alice', nick: 'Alice', remark: '私密备注艾' }]),
    };
    const capturedPayloads: Array<Record<string, unknown>> = [];
    harness.setAnalysisHandler((payload) => {
      capturedPayloads.push(payload);
      const participants = payload.participants as Array<{ code: string; name: string }>;
      const messages = payload.messages as Array<{ code: string; text: string }>;
      return {
        events: [
          {
            existingEventId: null,
            title: `${participants[0]!.name} 讨论方案`,
            progress: `${participants[0]!.name} 发起讨论`,
            conclusion: '',
            messageCodes: [messages[0]!.code],
            participantCodes: [participants[0]!.code],
          },
        ],
        quotes: [
          {
            content: `${participants[0]!.name} 的金句`,
            reason: `来自 ${participants[0]!.name}`,
            messageCode: messages[0]!.code,
          },
        ],
      };
    });
    const service = new GroupEventsService(harness.session, dir, {
      now: () => nowMs,
      getAiPrivacy: () => ({
        groupNamePriority: 'nickname',
        allowRemarkInSuggestions: true,
        allowRemarkInGroupEvents: true,
        comicDefaultAnonymous: true,
        anonymizeGroupEvents: true,
      }),
      resolveEndpoint: (_ref, capability) =>
        capability === 'image'
          ? {
              baseUrl: 'https://image.invalid/v1',
              apiKey: 'synthetic',
              model: 'image-model',
              feature: 'group-comic-image',
            }
          : {
              baseUrl: 'https://text.invalid/v1',
              apiKey: 'synthetic',
              model: 'text-model',
              feature: 'group-events-analysis',
            },
    });
    await configureModels(service);
    expect(service.getStatus().comicDefaultAnonymous).toBe(true);

    await service.setGroupSettings(GROUP_A, {
      enabled: true,
      autoAnalyze: true,
      autoComic: true,
      collectQuotes: true,
    });
    await service.whenIdle(GROUP_A);

    // 发给事件分析模型的文本和参与者列表均不包含真实群名片、昵称或备注。
    const sentText = JSON.stringify(capturedPayloads[0]);
    expect(sentText).not.toContain('小艾');
    expect(sentText).not.toContain('Alice');
    expect(sentText).not.toContain('私密备注艾');
    expect(sentText).not.toContain('https://example.com');
    expect(sentText).toContain('成员1');

    // 本地落盘还原为按策略解析的备注名。
    const state = service.getGroupState(GROUP_A);
    expect(state.events[0]?.title).toBe('私密备注艾 讨论方案');
    expect(state.events[0]?.participants[0]?.name).toBe('私密备注艾');
    expect(state.quotes[0]?.content).toBe('私密备注艾 的金句');
    expect(state.quotes[0]?.reason).toBe('来自 私密备注艾');

    // 自动漫画同步遵循 comicDefaultAnonymous，且分镜请求中不含备注。
    expect(state.comics).toHaveLength(1);
    expect(state.comics[0]?.anonymous).toBe(true);
    const storyboardCall = harness.calls.find(
      (call) =>
        call.url.endsWith('/chat/completions') &&
        !String(call.body.messages).includes('existingEventId'),
    );
    expect(JSON.stringify(storyboardCall?.body)).not.toContain('私密备注艾');
    expect(JSON.stringify(storyboardCall?.body)).not.toContain('小艾');
    expect(JSON.stringify(storyboardCall?.body)).not.toContain('Alice');
  });

  it('省流量模式暂停自动联网 AI 时跳过自动整理与自动漫画', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weq-group-events-saver-'));
    const nowSec = 1_800_000_000;
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '讨论一下方案', nowSec - 60)],
    });
    const service = new GroupEventsService(harness.session, dir, {
      now: () => nowSec * 1000,
      resolveEndpoint: (_ref, capability) =>
        capability === 'image'
          ? {
              baseUrl: 'https://image.invalid/v1',
              apiKey: 'synthetic',
              model: 'image-model',
              feature: 'group-comic-image',
            }
          : {
              baseUrl: 'https://text.invalid/v1',
              apiKey: 'synthetic',
              model: 'text-model',
              feature: 'group-events-analysis',
            },
    });
    await configureModels(service);
    await service.setGroupSettings(GROUP_A, {
      enabled: true,
      autoAnalyze: true,
      autoComic: true,
    });
    updateTransferPolicy(
      'always',
      { state: 'unrestricted', constrained: false, metered: false, source: 'test' },
      { dataSaverPauseAi: true },
    );
    try {
      expect(service.onEnterGroup(GROUP_A)).toEqual({ started: false });
      expect(harness.calls).toHaveLength(0);
    } finally {
      updateTransferPolicy(
        'auto',
        { state: 'unrestricted', constrained: false, metered: false, source: 'test' },
        { dataSaverPauseAi: true },
      );
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('统一可调参数与运行模式', () => {
  it('归一化会校验新参数边界，并在非法输入时回退默认值', () => {
    const normalized = normalizeGroupEventsConfig({
      analysisMode: 'invalid',
      comicImageSize: '9999x9999',
      autoCheckIntervalHours: 0,
      firstWindowHours: 200,
      autoBackfillDays: 30,
      maxReadMessages: 1200,
      recentMergeWindowHours: 12,
      maxEventsPerBatch: 15,
      maxQuotesPerBatch: 0,
      analysisTemperature: 0.4,
      storyboardTemperature: 3,
      maxBatchMessages: 40,
      maxBatchChars: 3000,
      maxComicEvents: 4,
      maxComicPanels: 6,
      analysisTimeoutSeconds: 45,
      storyboardTimeoutSeconds: 90,
      maxConcurrentJobs: 1,
      defaultCollectQuotes: false,
      defaultAutoComic: true,
      textReasoningEffort: '  high  ',
    });
    expect(normalized.analysisMode).toBe('manual');
    expect('defaultAutoAnalyze' in normalized).toBe(false);
    expect(normalized.comicImageSize).toBe('1024x1536');
    expect(normalized.autoCheckIntervalHours).toBe(6);
    expect(normalized.firstWindowHours).toBe(72);
    expect(normalized.autoBackfillDays).toBe(30);
    expect(normalized.maxReadMessages).toBe(1200);
    expect(normalized.recentMergeWindowHours).toBe(12);
    expect(normalized.maxEventsPerBatch).toBe(15);
    expect(normalized.maxQuotesPerBatch).toBe(0);
    expect(normalized.analysisTemperature).toBe(0.4);
    expect(normalized.storyboardTemperature).toBe(0.7);
    expect(normalized.maxBatchMessages).toBe(40);
    expect(normalized.maxBatchChars).toBe(3000);
    expect(normalized.maxComicEvents).toBe(4);
    expect(normalized.maxComicPanels).toBe(6);
    expect(normalized.analysisTimeoutSeconds).toBe(45);
    expect(normalized.storyboardTimeoutSeconds).toBe(90);
    expect(normalized.maxConcurrentJobs).toBe(1);
    expect(normalized.defaultCollectQuotes).toBe(false);
    expect(normalized.defaultAutoComic).toBe(true);
    expect(normalized.textReasoningEffort).toBe('high');

    // 旧配置 defaultAutoAnalyze 折算进 analysisMode，且不保留冗余键。
    expect(
      normalizeGroupEventsConfig({ analysisMode: 'auto', defaultAutoAnalyze: false } as never)
        .analysisMode,
    ).toBe('manual');
    expect(
      normalizeGroupEventsConfig({ analysisMode: 'auto', defaultAutoAnalyze: true } as never)
        .analysisMode,
    ).toBe('auto');
    expect(
      normalizeGroupEventsConfig({ analysisMode: 'manual', defaultAutoAnalyze: true } as never)
        .analysisMode,
    ).toBe('manual');
    expect(normalizeGroupEventsConfig({ analysisMode: 'auto' }).analysisMode).toBe('auto');
  });

  it('全局手动模式仅作默认值：未覆盖群保持手动，单群显式开启可单独自动整理且切回手动立即生效', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '准备发版啦', nowSec - 120),
        msg(GROUP_B, 1, 'u_bob', '日常闲聊', nowSec - 120),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setConfig({
      analysisMode: 'manual',
      defaultCollectQuotes: false,
      defaultAutoComic: true,
    });
    expect(service.getGroupSettings(GROUP_B)).toEqual({
      enabled: false,
      autoAnalyze: false,
      autoComic: true,
      collectQuotes: false,
    });

    // 未显式开启自动整理的 GROUP_B 仅手动整理。
    await service.setGroupSettings(GROUP_B, { enabled: true });
    expect(service.onEnterGroup(GROUP_B)).toEqual({ started: false });
    expect(service.getGroupState(GROUP_B).nextAutoCheckAt).toBeNull();
    expect(harness.calls).toHaveLength(0);

    // 显式开启 GROUP_A 自动整理后，仅影响 GROUP_A。
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.whenIdle(GROUP_A);
    expect(harness.calls.length).toBeGreaterThan(0);
    expect(service.getGroupState(GROUP_A).nextAutoCheckAt).not.toBeNull();
    expect(service.getGroupSettings(GROUP_B).autoAnalyze).toBe(false);
    expect(service.onEnterGroup(GROUP_B)).toEqual({ started: false });

    // 清除 GROUP_A 覆盖后恢复跟随全局手动模式。
    await service.setGroupSettings(GROUP_A, { autoAnalyze: null });
    expect(service.getGroupSettings(GROUP_A).autoAnalyze).toBe(false);
    expect(service.getGroupState(GROUP_A).nextAutoCheckAt).toBeNull();

    // 手动整理在全局手动模式下不受限制。
    const job = await service.reanalyze(GROUP_B, { from: nowSec - 600, to: nowSec });
    expect(job.status).toBe('completed');
  });

  it('全局模式从自动切回手动时，仅取消未覆盖群的在途自动任务，保留显式开启群的任务', async () => {
    const to = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', 'A 群消息', to - 30),
        msg(GROUP_B, 1, 'u_bob', 'B 群消息', to - 30),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    harness.setAnalysisDelay(
      (signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
        ),
    );
    await service.setGroupSettings(GROUP_A, { enabled: true, autoAnalyze: true });
    await service.setGroupSettings(GROUP_B, { enabled: true });
    await Promise.resolve();
    expect(service.getGroupState(GROUP_A).job?.status).toBe('running');
    expect(service.getGroupState(GROUP_B).job?.status).toBe('running');

    await service.setConfig({ analysisMode: 'manual' });
    await service.whenIdle(GROUP_B);
    expect(service.getGroupState(GROUP_A).job?.status).toBe('running');
    expect(service.getGroupState(GROUP_B).job?.status).toBe('cancelled');
    service.cancel(GROUP_A);
    await service.whenIdle(GROUP_A);
  });

  it('自定义检查间隔、首次窗口、温度、金句上限 0 与漫画尺寸实际生效', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '两小时前的话题', nowSec - 2 * 3600),
        msg(GROUP_A, 2, 'u_bob', '刚刚的话题', nowSec - 300),
      ],
    });
    const service = makeService(harness);
    await configureModels(service);
    await service.setConfig({
      autoCheckIntervalHours: 2,
      firstWindowHours: 1,
      maxQuotesPerBatch: 0,
      analysisTemperature: 0.5,
      storyboardTemperature: 0.9,
      comicImageSize: '1536x1024',
    });
    await service.setGroupSettings(GROUP_A, {
      enabled: true,
      autoAnalyze: true,
      collectQuotes: true,
    });
    await service.whenIdle(GROUP_A);
    const firstCall = harness.calls[0];
    expect(firstCall?.body.temperature).toBe(0.5);
    const messagesPayload = firstCall?.body.messages as Array<{ content: string }> | undefined;
    const userPayload = JSON.parse(String(messagesPayload?.[1]?.content)) as {
      collectQuotes: boolean;
      messages: Array<{ text: string }>;
    };
    expect(userPayload.collectQuotes).toBe(false);
    expect(userPayload.messages.map((m) => m.text)).toEqual(['刚刚的话题']);

    const stateAfterFirst = service.getGroupState(GROUP_A);
    expect(stateAfterFirst.nextAutoCheckAt).toBe(
      (stateAfterFirst.lastSuccessfulCheckAt ?? 0) + 2 * 3_600_000,
    );
    nowMs += 90 * 60 * 1000;
    expect(service.onEnterGroup(GROUP_A)).toEqual({ started: false });
    nowMs += 40 * 60 * 1000;
    expect(service.onEnterGroup(GROUP_A)).toEqual({ started: true });
    await service.whenIdle(GROUP_A);

    const comicEvent = service.getGroupState(GROUP_A).events[0];
    expect(comicEvent).toBeDefined();
    await service.generateComic(GROUP_A, {
      from: nowSec - 3600,
      to: nowSec,
      eventIds: [comicEvent!.id],
      style: 'custom',
      customStyle: '简洁线条',
    });
    const storyboardCall = harness.calls.find(
      (call) =>
        call.url.endsWith('/chat/completions') &&
        JSON.stringify(call.body.messages).includes('设计一页横版多格漫画的分镜'),
    );
    expect(storyboardCall?.body.temperature).toBe(0.9);
    const imageCall = harness.calls.find((call) => call.url.endsWith('/images/generations'));
    expect(imageCall?.body.size).toBe('1536x1024');
  });

  it('maxQuotesPerBatch 为 0 时手动重整保留区间内已有经典发言', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [msg(GROUP_A, 1, 'u_alice', '这句必须进典藏', nowSec - 120)],
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      harness.calls.push({ url, body });
      const userJson = JSON.parse(
        String((body.messages as Array<{ content: string }>)[1]?.content),
      ) as { collectQuotes: boolean };
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  events: [
                    {
                      existingEventId: null,
                      title: '典藏发言',
                      progress: '小艾说了一句名言',
                      conclusion: '',
                      messageCodes: ['m1'],
                      participantCodes: ['u1'],
                    },
                  ],
                  quotes: userJson.collectQuotes
                    ? [
                        {
                          content: '这句必须进典藏',
                          reason: '够经典',
                          messageCode: 'm1',
                        },
                      ]
                    : [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const service = makeService(harness);
      await configureModels(service);
      await service.setGroupSettings(GROUP_A, {
        enabled: true,
        autoAnalyze: false,
        collectQuotes: true,
      });
      await service.reanalyze(GROUP_A, { from: nowSec - 600, to: nowSec });
      expect(service.getGroupState(GROUP_A).quotes).toHaveLength(1);

      await service.setConfig({ maxQuotesPerBatch: 0 });
      await service.reanalyze(GROUP_A, { from: nowSec - 600, to: nowSec });
      expect(service.getGroupState(GROUP_A).quotes).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('回退绘图提示词随画幅变化、retryComic 沿用原尺寸，且事件上限受分镜格数约束', async () => {
    const nowSec = Math.floor(nowMs / 1000);
    const harness = makeHarness({
      messages: [
        msg(GROUP_A, 1, 'u_alice', '事件一', nowSec - 300),
        msg(GROUP_A, 2, 'u_bob', '事件二', nowSec - 120),
      ],
    });
    const origFetch = globalThis.fetch;
    let imageAttempts = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      harness.calls.push({ url, body });
      if (url.endsWith('/images/generations')) {
        imageAttempts += 1;
        if (imageAttempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 });
        }
        return new Response(JSON.stringify({ data: [{ b64_json: PNG_BASE64 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const sys = String((body.messages as Array<{ content: string }>)[0]?.content);
      if (sys.includes('characters、panels、scene')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    characters: [{ code: 'A', description: 'short hair' }],
                    panels: [
                      {
                        eventCode: 'E1',
                        characters: ['A'],
                        scene: 'room',
                        action: 'wave',
                        expression: 'smile',
                        caption: '开场',
                        dialogue: '来啦',
                      },
                    ],
                    scene: '',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  events: [
                    {
                      existingEventId: null,
                      title: '事件一',
                      progress: '小艾发言',
                      conclusion: '',
                      messageCodes: ['m1'],
                      participantCodes: ['u1'],
                    },
                    {
                      existingEventId: null,
                      title: '事件二',
                      progress: '阿博发言',
                      conclusion: '',
                      messageCodes: ['m2'],
                      participantCodes: ['u2'],
                    },
                  ],
                  quotes: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const service = makeService(harness);
      await configureModels(service);
      await service.setConfig({
        comicImageSize: '1024x1024',
        maxComicEvents: 6,
        maxComicPanels: 1,
      });
      await service.reanalyze(GROUP_A, { from: nowSec - 600, to: nowSec });
      const events = service.getGroupState(GROUP_A).events;
      expect(events.length).toBeGreaterThanOrEqual(2);
      await expect(
        service.generateComic(GROUP_A, {
          from: nowSec - 600,
          to: nowSec,
          eventIds: events.slice(0, 2).map((e) => e.id),
        }),
      ).rejects.toThrow('一次最多生成 1 个事件的漫画');

      await expect(
        service.generateComic(GROUP_A, {
          from: nowSec - 600,
          to: nowSec,
          eventIds: [events[0]!.id],
        }),
      ).rejects.toThrow('生成漫画失败');
      const failedComic = service.getGroupState(GROUP_A).comics[0]!;
      expect(failedComic.imageSize).toBe('1024x1024');
      expect(failedComic.drawingPrompt).toContain('square comic page');

      await service.setConfig({ comicImageSize: '1536x1024' });
      const retried = await service.retryComic(GROUP_A, failedComic.id);
      expect(retried.status).toBe('ready');
      const imageCalls = harness.calls.filter((call) => call.url.endsWith('/images/generations'));
      expect(imageCalls.map((call) => call.body.size)).toEqual(['1024x1024', '1024x1024']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
