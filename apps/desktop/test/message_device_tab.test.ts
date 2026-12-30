import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyBotAccount, classifyBotMessage, type OfflineClientClusterHint } from '@weq/codec';
import type { Message } from '../src/renderer/src/im-template/template/types';

const trpcState = vi.hoisted(() => ({
  fetch: vi.fn(),
  setData: vi.fn(),
  details: {
    data: undefined as unknown,
    isInitialLoading: false,
    isError: false,
  },
  dir: {
    isError: false,
    data: undefined as unknown,
  },
}));

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      account: {
        deviceSourceDetails: { fetch: trpcState.fetch, setData: trpcState.setData },
        deviceBuildDirectory: { invalidate: vi.fn() },
        personHistory: { invalidate: vi.fn() },
      },
    }),
    account: {
      deviceSourceDetails: {
        useQuery: () => trpcState.details,
      },
      deviceBuildDirectory: {
        useQuery: () => trpcState.dir,
      },
      setDeviceBuildOverride: {
        useMutation: () => ({ mutateAsync: vi.fn(), isLoading: false }),
      },
      deleteDeviceBuildOverride: {
        useMutation: () => ({ mutateAsync: vi.fn(), isLoading: false }),
      },
    },
  },
}));

vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToastApi: () => ({ push: vi.fn() }),
}));

import { MessageDeviceTab } from '../src/renderer/src/components/MessageDeviceTab';
import {
  defaultMessageDeviceDirectory,
  MessageDeviceDirectoryContext,
  resolveMessageDeviceView,
} from '../src/renderer/src/components/MessageProvenance.shared';

const target = {
  kind: 'c2c' as const,
  conv: 'u_demo',
  msgId: '10001',
  expectedAccountUin: '10000',
  expectedAccountConfigId: 'cfg-demo',
};

const baseMessage: Message = {
  id: '10001',
  msgSeq: '42',
  senderId: 'u_demo',
  body: '你好',
  createdAt: '2026-12-22T08:00:00.000Z',
};

const offlineHint: OfflineClientClusterHint = {
  kind: 'desktop',
  shortLabel: '桌面端',
  label: '桌面端特征',
  originLabel: '根据本地消息特征推断',
  basis: '仅含 41511，缺 41512 与会员、铭牌字段',
  note: '根据本地私聊消息的特征字段推断。',
  scope: 'c2c',
  sampleLabel: '私聊收到纯文本',
};

const build = { fromAppId: 1001, fromInstId: 537403723 };
const group = { ...target, kind: 'group' as const };
const noMatch = {
  messageType: '纯文本',
  contentKind: 'plain-text',
  hint: null,
  diagnostic: {
    status: 'unmatched',
    reason: '用于判断平台的 6 个字段均未出现。不能据此确认发送平台或装扮设置。',
    missingTags: [41511, 41512, 41521, 41528, 41531, 41532],
  },
};

function render(
  message: Partial<Message> = {},
  binding: typeof target | typeof group | undefined = target,
  snapshot = false,
) {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(
    createElement(MessageDeviceTab, {
      message: { ...baseMessage, ...message },
      target: binding,
      isForwardSnapshot: snapshot,
    }),
  );
  const text = root.textContent ?? '';
  const hasCollapsibleDetails = root.querySelector('details') !== null;
  const core = root.querySelector('.weq-device-core')?.textContent ?? '';
  const cardEls = [...root.querySelectorAll<HTMLElement>('.weq-device-evidence')];
  const cards = Object.fromEntries(
    cardEls.map((el) => [el.dataset.evidenceCard ?? '', el.textContent ?? '']),
  );
  const cardOrder = cardEls.map((el) => el.dataset.evidenceCard ?? '');
  return {
    text,
    core,
    cards,
    cardOrder,
    hasCollapsibleDetails,
    buttons: [...root.querySelectorAll('button')].map((b) => b.textContent),
  };
}

describe('设备来源的结果和依据', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trpcState.details = { data: undefined, isInitialLoading: false, isError: false };
    trpcState.dir = { data: undefined, isError: false };
  });

  it('按证据维度复用卡片分块，采纳卡片置顶，无实时记录时合并为单张提示卡', () => {
    for (const [id, offline, title, firstCard] of [
      [537403723, noMatch, 'Windows QQ', 'client-id'],
      [undefined, { hint: offlineHint }, '可能来自桌面端', 'offline-db'],
      [537499999, noMatch, '发送客户端未知', 'client-id'],
      [undefined, noMatch, '发送客户端未知', 'live-capture'],
    ] as const) {
      trpcState.details.data = {
        sourceStatus: id ? 'found' : 'missing',
        live: id ? { fromInstId: id } : null,
        offline,
        localStatus: 'found',
        coverage: id ? null : { hasRecords: true, prevAt: 1798038959000, nextAt: 1798039080000 },
      };
      const view = render({}, group);
      expect(view.hasCollapsibleDetails).toBe(false);
      expect(view.text).not.toContain('判断详情');
      expect(view.core).toContain(title);
      expect(view.cardOrder[0]).toBe(firstCard);
      expect(view.buttons.includes('手动标注')).toBe(Boolean(id));
      expect(view.text).not.toMatch(
        /未收到任何实时推送|可能客户端|默认装扮|无法据此判断|无法确认是否为同一台设备|可沿用发送时间|可沿用消息时间|需要构建号才能标注|现有记录不足以判断/,
      );
      if (!id) {
        expect(view.cards['live-capture']).toContain('北京时间');
        expect(view.cards['client-id']).toBeUndefined();
        expect(view.cards['live-features']).toBeUndefined();
      } else {
        expect(view.cards['client-id']).toContain('推断规则');
        expect(view.cards['client-id']).toContain('推断结果');
      }
      if (!id && offline === noMatch) {
        expect(view.cards['offline-db']).toContain('6 个字段均未出现');
        expect(view.cards['offline-db']).toContain('41511（气泡自定义文字）');
        expect(view.cards['offline-db']).toContain('41521（会员大标识）');
      }
    }
  });

  it('实时消息特征展示带中文含义的元素顺序与精确规则，并保留与本地特征的分歧', () => {
    trpcState.details.data = {
      sourceStatus: 'found',
      localStatus: 'found',
      live: {
        fromAppId: 1001,
        liveCluster: 'ios-ipad',
        liveRule: 'c2c-gf-16-96',
        elemTags: [37, 9, 1],
      },
      offline: {
        hint: offlineHint,
        diagnostic: {
          status: 'matched',
          reason: offlineHint.basis,
          presentTags: [41511],
          missingTags: [41512, 41519, 41520, 41521, 41522, 41523, 41524, 41525, 41532],
        },
      },
    };
    const view = render();
    // 实时特征被采纳，排在第一位
    expect(view.cardOrder[0]).toBe('live-features');
    expect(view.cards['live-features']).toContain('37（通用标记） → 9（气泡） → 1（文本）');
    expect(view.cards['live-features']).toContain('generalFlags 含 16（子气泡）与 19.96');
    expect(view.cards['live-features']).toContain('已采纳');
    expect(view.cards['client-id']).toContain('1001（现代 QQ 客户端通道）');
    expect(view.cards['client-id']).toContain('未携带');
    expect(view.cards['offline-db']).toContain('与实时特征不一致');
    expect(view.cards['offline-db']).toContain('41511（气泡自定义文字）');
    expect(view.cards['offline-db']).toContain('41519（会员类型）');
    expect(view.buttons).not.toContain('手动标注');

    // 旧记录缺少 liveRule 时也能按场景与端簇给出合理规则说明
    trpcState.details.data = {
      sourceStatus: 'found',
      localStatus: 'missing',
      live: { fromAppId: 1001, liveCluster: 'desktop', elemTags: [1, 9, 37] },
    };
    const legacyLive = render();
    expect(legacyLive.cards['live-features']).toContain('旧索引未保存具体命中的子字段');
    expect(legacyLive.cards['live-features']).toContain('文本先于通用标记（37）');

    trpcState.details.data = { sourceStatus: 'unavailable', localStatus: 'unavailable' };
    expect(render().cards['live-capture']).toContain('缺少有效消息序号');

    trpcState.details.data = {
      sourceStatus: 'found',
      live: { fromInstId: 537499999 },
      offline: { hint: offlineHint },
    };
    const unlistedWithOffline = render();
    expect(unlistedWithOffline.core).toContain('可能来自桌面端');
    expect(unlistedWithOffline.cardOrder[0]).toBe('offline-db');
    expect(unlistedWithOffline.cards['client-id']).toMatch(/537499999.*未收录/);

    trpcState.dir.isError = true;
    const dirErr = render();
    expect(dirErr.cards['client-id']).toContain('内置表未收录');
    expect(dirErr.cards['client-id']).toContain('构建目录读取失败');
    expect(dirErr.buttons).not.toContain('手动标注');
    expect(dirErr.buttons).toContain('重新读取目录');
  });

  it('单个构建号有多个版本时保留全部候选，新编号推测不冒称匹配', () => {
    const versions = render({ deviceSource: { fromInstId: 537337428 } });
    expect(versions.core).toContain('版本未确定');
    expect(versions.core).not.toContain('44563');
    expect(versions.cards['client-id']).toContain('9.9.26-44498');
    expect(versions.cards['client-id']).toContain('9.9.26-44563');
    expect(render({ deviceSource: { fromInstId: 537406179 } }).core).toContain('同批次推测');
    const harmony = render({ deviceSource: { fromInstId: 537405211 } });
    expect(harmony.core).toContain('9.2.90.7735');
    expect(harmony.cards['client-id']).toContain('已知版本');
    expect(render({ deviceSource: { fromInstId: 537405563 } }).core).toContain('多项证据推测');
    const macVerified = render({ deviceSource: { fromInstId: 537410833 } });
    expect(macVerified.core).toContain('macOS');
    expect(macVerified.core).toContain('7.0.6-55723');
    expect(macVerified.cards['client-id']).toContain('App Store');
    expect(macVerified.cards['client-id']).toContain('WeQ 核验锚点');
    const mac = render({ deviceSource: { fromInstId: 537404831 } });
    expect(mac.core).toContain('同批次推测');
    expect(mac.core).toContain('macOS');
    expect(mac.cards['client-id']).toContain('App Store');
    expect(mac.cards['client-id']).toContain('7.0.5-55173');
    expect(render({ deviceSource: { fromInstId: 537401671 } }).cards['client-id']).toContain(
      'App Store',
    );
    expect(render({ deviceSource: build }).cards['client-id']).toContain('官方');
  });

  it('手动标注独立保留自动记录和渠道，转发快照只读', () => {
    trpcState.dir.data = {
      overrides: {
        537397777: { subAppId: '537397777', platform: 'android', label: '自定名称', updatedAt: 1 },
      },
    };
    const message = { deviceSource: { fromInstId: 537397777 } };
    const v = render(message);
    expect(v.core).toContain('自定名称');
    expect(v.buttons).toContain('恢复自动识别');
    expect(v.buttons).toContain('修改标注');
    expect(v.cards['client-id']).toContain('三星、应用宝、应用汇');
    expect(v.cards['client-id']).toContain('自动识别原值');
    expect(v.cards['client-id']).toContain('GitHub');

    const snap = render(message, target, true);
    expect(snap.cards['client-id']).toContain('快照只读');
    expect(snap.buttons).not.toContain('修改标注');
    expect(snap.cards['client-id']).toContain('原会话');
  });

  it('区分本机入口、QQ 本地发送、相邻推测、特殊来源和私聊手表重合范围', () => {
    const weq = render({
      sentFromWeq: true,
      deviceSource: { sendOrigin: 'remote', hostPlatform: 'macos', liveCluster: 'android-main' },
    });
    expect(weq.core).toContain('本机 WeQ 发送');
    expect(weq.cardOrder[0]).toBe('local-weq-send');
    expect(weq.cards['local-weq-send']).toMatch(/Remote.*macOS/);
    expect(weq.cards['live-features']).toContain('已抑制');

    const localSend = render({ sendType: '1' });
    expect(localSend.core).toContain('本机 QQ 发送');
    expect(localSend.cardOrder[0]).toBe('offline-db');
    expect(localSend.cards['offline-db']).toContain('40013 = 1（本机 QQ 客户端写入）');
    expect(localSend.cards['offline-db']).toContain('命中本机发送标记');
    expect(localSend.cards['live-capture']).toBeUndefined();

    // 静态备份 / 手机备份中的裸 40013 = 1 不误判为本机 QQ 发送，且在本地数据库卡给出说明
    trpcState.details.data = {
      sourceStatus: 'missing',
      localStatus: 'found',
      offline: noMatch,
      allowLocalSendType: false,
      sendType: '1',
    };
    const staticBackup = render({ sendType: '1' });
    expect(staticBackup.core).toContain('发送客户端未知');
    expect(staticBackup.core).not.toContain('本机 QQ 发送');
    expect(staticBackup.cards['offline-db']).toContain(
      '40013 = 1（静态/手机备份来源，不推定为本机桌面 QQ）',
    );

    // 通过 Context（如手机备份只读视图）关闭 allowLocalSendType 时同样抑制误判
    trpcState.details.data = undefined;
    const phoneBackupRoot = document.createElement('div');
    phoneBackupRoot.innerHTML = renderToStaticMarkup(
      createElement(
        MessageDeviceDirectoryContext.Provider,
        { value: { ...defaultMessageDeviceDirectory, allowLocalSendType: false } },
        createElement(MessageDeviceTab, {
          message: { ...baseMessage, sendType: '1' },
          target: undefined,
        }),
      ),
    );
    expect(phoneBackupRoot.textContent).toContain('发送客户端未知');
    expect(phoneBackupRoot.textContent).not.toContain('本机 QQ 发送');
    expect(
      resolveMessageDeviceView(
        { sendType: '1' },
        { ...defaultMessageDeviceDirectory, allowLocalSendType: false },
      ).presentation,
    ).toBeNull();

    trpcState.details.data = undefined;
    for (const fromAppId of [3091, 1016]) {
      const v = render({ deviceSource: { fromAppId, fromInstId: 537499999 } });
      expect(v.buttons).not.toContain('手动标注');
      expect(v.cards['client-id']).toContain('537499999');
    }

    const seq = render({
      deviceSource: { sequenceHint: { platform: 'desktop', side: 'previous' } },
    });
    expect(seq.cardOrder[0]).toBe('sequence-hint');
    expect(seq.cards['sequence-hint']).toContain('上一条');
    expect(seq.core).not.toContain('手表');

    trpcState.details.data = {
      offline: { hint: offlineHint, contentKind: 'other', messageType: '语音' },
    };
    expect(render().core).not.toContain('手表');
    trpcState.details.data = { offline: { hint: offlineHint, contentKind: 'plain-text' } };
    expect(render().core).toContain('手表 QQ');
    trpcState.details.data = {
      offline: { hint: { ...offlineHint, kind: 'ios-ipad', forwardedImageRisk: true } },
    };
    const imgRiskView = render();
    expect(imgRiskView.text).toContain('转发原图');
    expect(imgRiskView.cards['offline-db']).toContain('40800.45424');
  });

  it('服务端融合结果也不能把仅有 3091 的候选或冲突标成明确机器人', () => {
    const live = { fromAppId: 3091, fromInstId: 537499999 };
    trpcState.details.data = {
      sourceStatus: 'found',
      live,
      localStatus: 'missing',
      botClassification: classifyBotMessage({ message: { ...live, scope: 'group' } }),
    };
    const weak = render({}, group);
    expect(weak.core).toContain('机器人候选');
    expect(weak.core).toContain('依据不足');
    expect(weak.cardOrder[0]).toBe('bot-classification');
    expect(weak.cards['bot-classification']).toContain('未知来源机器人');

    const senderClassification = classifyBotAccount({
      profile: { botMarkPresent: true, rawBotType: 2 },
    });
    trpcState.details.data = {
      sourceStatus: 'found',
      live,
      localStatus: 'found',
      offline: { hint: { ...offlineHint, kind: 'bot', botType: 1, scope: 'group' } },
      botClassification: classifyBotMessage({
        message: { ...live, scope: 'group', offlineBotExt: { present: true, rawBotType: 1 } },
        senderClassification,
      }),
    };
    const conflict = render({}, group);
    expect(conflict.core).toContain('冲突');
    expect(conflict.core).not.toContain('第三方机器人');
    expect(conflict.cards['bot-classification']).toContain('存在冲突');
  });

  it('3091 只有候选依据，同时有本地机器人标记时显示确切来源', () => {
    for (const [botType, label] of [
      [1, '第三方机器人'],
      [2, 'AI 智能体'],
    ] as const) {
      trpcState.details.data = {
        sourceStatus: 'found',
        live: { fromAppId: 3091, fromInstId: 537499999 },
        localStatus: 'found',
        offline: { hint: { ...offlineHint, kind: 'bot', botType, scope: 'group' } },
      };
      const view = render({}, group);
      expect(view.core).toContain(label);
      expect(view.core).toContain('本条消息的机器人标记');
      expect(view.core).toContain('实时来源标识 3091');
      expect(view.core).not.toMatch(/机器人候选|依据不足/);
      expect(view.buttons).not.toContain('手动标注');
    }
  });

  it('3233 与 3130 系统代发通道显示直白说明，压制本地桌面特征冲突且禁用手动标注', () => {
    for (const [appId, title, method, sourceText] of [
      [3233, '系统代发消息', '系统代发', '好友关系系统代发（3233）'],
      [3130, '系统兼容提示', '兼容提示', '位置共享兼容提示（3130）'],
    ] as const) {
      trpcState.details.data = {
        sourceStatus: 'found',
        live: { fromAppId: appId, elemTags: [1, 37, 9], clientSeq: 10 },
        localStatus: 'found',
        offline: { hint: offlineHint },
      };
      const view = render({
        deviceSource: { fromAppId: appId, elemTags: [1, 37, 9], clientSeq: 10 },
        offlineDeviceCluster: 'desktop',
      });
      expect(view.core).toContain(title);
      expect(view.core).toContain(method);
      expect(view.cardOrder[0]).toBe('client-id');
      expect(view.cards['client-id']).toContain(sourceText);
      expect(view.cards['client-id']).toContain('不适用');
      expect(view.cards['offline-db']).toContain('系统代发消息，不用于判断发送端');
      expect(view.cards['offline-db']).not.toContain('符合桌面端特征');
      expect(view.cards['live-features']).toContain('不适用');
      expect(view.buttons).not.toContain('手动标注');
    }
  });

  it('读取中不提前显示未知，读取失败可重试且保留消息带来的已有依据', () => {
    trpcState.details.isInitialLoading = true;
    expect(render().core).not.toContain('未知');
    trpcState.details = { data: undefined, isInitialLoading: false, isError: true };
    expect(render().core).toContain('无法读取设备来源');
    expect(render().buttons).toContain('重新读取');
    const known = render({ deviceSource: build });
    expect(known.core).toContain('Windows QQ');
    expect(known.buttons).toContain('重新读取');
    expect(known.cards['offline-db']).toContain('读取失败');
    expect(known.cards['offline-db']).toContain('本地数据库读取失败');
    expect(known.cards['offline-db']).not.toContain('无可用本地特征');
  });

  it('覆盖真实运行时 capturedAt、手动标注一致态、快照特征与加载态徽标边界', () => {
    // 仅有 fromAppId/fromInstId + capturedAt 时不误出空的实时消息特征卡，捕获时间归入客户端标识卡
    trpcState.details.data = {
      sourceStatus: 'found',
      localStatus: 'found',
      live: { fromAppId: 1001, fromInstId: 537403723, capturedAt: 1798039000000 },
      offline: noMatch,
    };
    const buildOnly = render({}, group);
    expect(buildOnly.cards['live-features']).toBeUndefined();
    expect(buildOnly.cards['client-id']).toContain('捕获时间');
    expect(buildOnly.cards['client-id']).toContain('北京时间');

    // 仅含 WeQ 本机发送登记 + capturedAt 时不误出客户端标识或实时消息特征卡
    trpcState.details.data = {
      sourceStatus: 'found',
      localStatus: 'found',
      live: {
        sentFromWeq: true,
        hostPlatform: 'macos',
        sendOrigin: 'desktop',
        capturedAt: 1798039000000,
      },
      offline: noMatch,
    };
    const weqOnly = render({ sentFromWeq: true }, target);
    expect(weqOnly.cardOrder[0]).toBe('local-weq-send');
    expect(weqOnly.cards['client-id']).toBeUndefined();
    expect(weqOnly.cards['live-features']).toBeUndefined();
    expect(weqOnly.cards['local-weq-send']).toContain('记录时间');

    // 手动标注覆盖平台后，本地/实时特征的一致与不一致徽标以标注平台为准
    trpcState.dir.data = {
      overrides: {
        537403723: { subAppId: '537403723', platform: 'ios', label: '改标 iOS', updatedAt: 1 },
      },
    };
    trpcState.details.data = {
      sourceStatus: 'found',
      localStatus: 'found',
      live: {
        fromAppId: 1001,
        fromInstId: 537403723,
        liveCluster: 'ios-ipad',
        liveRule: 'c2c-gf-16-96',
      },
      offline: { hint: offlineHint },
    };
    const overridden = render({}, target);
    expect(overridden.cards['live-features']).toContain('一致');
    expect(overridden.cards['live-features']).not.toContain('不一致');
    expect(overridden.cards['offline-db']).toContain('不一致');

    // 带 offlineClusterHint 的转发快照不输出自相矛盾的“不参与本地特征推断”
    trpcState.dir.data = undefined;
    trpcState.details.data = undefined;
    const snapRoot = document.createElement('div');
    snapRoot.innerHTML = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: baseMessage,
        target,
        offlineClusterHint: offlineHint,
        isForwardSnapshot: true,
      }),
    );
    expect(snapRoot.textContent).toContain('转发快照保留了原消息本地特征');
    expect(snapRoot.textContent).not.toContain('不参与本地特征推断');

    // 有前置 deviceSource 但详情仍在加载时，本地卡徽标为“读取中”而非“未命中”
    trpcState.details = { data: undefined, isInitialLoading: true, isError: false };
    const loadingWithKnown = render({ deviceSource: build }, group);
    expect(loadingWithKnown.cards['offline-db']).toContain('读取中');
    expect(loadingWithKnown.cards['offline-db']).not.toContain('未命中');
  });

  it.each(['source', 'local'])('只重试 %s 失败的查询，不覆盖另一路或手动标注', async (part) => {
    const source = part === 'source';
    const old = {
      live: source ? null : build,
      sourceStatus: source ? 'error' : 'found',
      localStatus: source ? 'found' : 'error',
      offline: source ? noMatch : null,
    };
    trpcState.details.data = old;
    trpcState.fetch.mockResolvedValue({
      live: source ? build : null,
      sourceStatus: source ? 'found' : 'unavailable',
      localStatus: source ? 'unavailable' : 'found',
      offline: source ? null : noMatch,
    });
    const host = document.createElement('div');
    const root = createRoot(host);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await act(async () =>
        root.render(createElement(MessageDeviceTab, { message: baseMessage, target: group })),
      );
      const retry = [...host.querySelectorAll('button')].find((b) => b.textContent === '重新读取');
      expect(retry).toBeDefined();
      await act(async () => retry?.click());
      expect(trpcState.fetch.mock.calls[0]?.[0]).toMatchObject({
        msgSeq: source ? '42' : undefined,
        msgId: source ? undefined : '10001',
      });
      const update = trpcState.setData.mock.calls[0]?.[1];
      expect(update(old)).toMatchObject({
        live: build,
        offline: noMatch,
        sourceStatus: 'found',
        localStatus: 'found',
      });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('标题容器不整块挂 role=status；手动标注表单仅在有未保存改动时通过 onDirtyChange 报告脏状态', async () => {
    const onDirtyChange = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await act(async () =>
        root.render(
          createElement(MessageDeviceTab, {
            message: { ...baseMessage, deviceSource: build },
            target: group,
            onDirtyChange,
          }),
        ),
      );
      expect(host.querySelector('.weq-device-heading')?.getAttribute('role')).toBeNull();
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);

      const editBtn = [...host.querySelectorAll('button')].find(
        (b) => b.textContent === '手动标注',
      );
      expect(editBtn).toBeDefined();
      await act(async () => editBtn?.click());
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);

      const input = host.querySelector<HTMLInputElement>('form.weq-message-device-form input');
      expect(input).not.toBeNull();
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      await act(async () => {
        setNativeValue?.call(input, '测试设备');
        input?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);

      await act(async () => {
        setNativeValue?.call(input, '');
        input?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);

      await act(async () => {
        setNativeValue?.call(input, '待放弃编辑');
        input?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);
      const cancelBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '取消');
      await act(async () => cancelBtn?.click());
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
