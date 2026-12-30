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
    reason: '字段不足',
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
  const text = root.textContent;
  const details = root.querySelector('details')?.textContent;
  root.querySelector('details')?.remove();
  return {
    text,
    details,
    summary: root.textContent,
    buttons: [...root.querySelectorAll('button')].map((b) => b.textContent),
    fields: [...root.querySelectorAll('dt')].map((dt) => dt.textContent),
  };
}

describe('设备来源的结果和依据', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trpcState.details = { data: undefined, isInitialLoading: false, isError: false };
    trpcState.dir = { data: undefined, isError: false };
  });
  it('四种组合共用事实行，能否标注取决于构建号，不能根据记录间隔声称断线或猜端', () => {
    const rows = ['来源记录', '构建号', '本地特征'];
    for (const [id, offline, title] of [
      [537403723, noMatch, 'Windows QQ'],
      [undefined, { hint: offlineHint }, '可能来自桌面端'],
      [537499999, noMatch, '发送客户端未知'],
      [undefined, noMatch, '发送客户端未知'],
    ] as const) {
      trpcState.details.data = {
        sourceStatus: id ? 'found' : 'missing',
        live: id ? { fromInstId: id } : null,
        offline,
        localStatus: 'found',
        coverage: id ? null : { hasRecords: true, prevAt: 1798038959000, nextAt: 1798039080000 },
      };
      const view = render({}, group);
      expect(view.fields).toEqual(rows);
      expect(view.summary).toContain(title);
      expect(view.buttons.includes('手动标注')).toBe(Boolean(id));
      expect(view.text).not.toMatch(/未收到任何实时推送|可能客户端|默认装扮/);
      if (!id) {
        expect(view.details).toContain('北京时间');
        expect(view.summary).not.toContain('北京时间');
      }
      if (!id && offline === noMatch) {
        expect(view.summary).toContain('6 个字段均未出现');
        expect(view.summary).not.toMatch(/41511|手表|Android|Windows/);
        expect(view.details).toContain('41511');
      }
    }
  });
  it('区分有记录无编号、缺少查询键和未收录编号。保留实时和本地证据分歧', () => {
    trpcState.details.data = {
      sourceStatus: 'found',
      live: { liveCluster: 'ios-ipad' },
      offline: { hint: offlineHint },
    };
    const view = render();
    expect(view.summary).toContain('未含构建号');
    expect(view.summary).toContain('与实时特征不一致');
    expect(view.buttons).not.toContain('手动标注');
    trpcState.details.data = { sourceStatus: 'unavailable', localStatus: 'unavailable' };
    expect(render().summary).toContain('缺少有效消息序号');
    trpcState.details.data = {
      sourceStatus: 'found',
      live: { fromInstId: 537499999 },
      offline: { hint: offlineHint },
    };
    expect(render().summary).toMatch(/可能来自桌面端.*537499999.*未收录/);
    trpcState.dir.isError = true;
    expect(render().summary).toContain('内置表未收录');
    expect(render().buttons).not.toContain('手动标注');
  });
  it('单个构建号有多个版本时保留全部候选，新编号推测不冒称匹配', () => {
    const versions = render({ deviceSource: { fromInstId: 537337428 } });
    expect(versions.summary).toContain('版本未确定');
    expect(versions.summary).not.toContain('44563');
    expect(versions.details).toContain('9.9.26-44498');
    expect(versions.details).toContain('9.9.26-44563');
    expect(render({ deviceSource: { fromInstId: 537406179 } }).summary).toContain('同批次推测');
    const harmony = render({ deviceSource: { fromInstId: 537405211 } });
    expect(harmony.summary).toContain('9.2.90.7735');
    expect(harmony.details).toContain('已知版本');
    expect(render({ deviceSource: { fromInstId: 537405563 } }).summary).toContain('多项证据推测');
    const macVerified = render({ deviceSource: { fromInstId: 537410833 } });
    expect(macVerified.summary).toContain('macOS');
    expect(macVerified.summary).toContain('7.0.6-55723');
    expect(macVerified.details).toContain('App Store');
    expect(macVerified.details).toContain('WeQ 核验锚点');
    const mac = render({ deviceSource: { fromInstId: 537404831 } });
    expect(mac.summary).toContain('同批次推测');
    expect(mac.summary).toContain('macOS');
    expect(mac.details).toContain('App Store');
    expect(mac.details).toContain('7.0.5-55173');
    expect(render({ deviceSource: { fromInstId: 537401671 } }).details).toContain('App Store');
    expect(render({ deviceSource: build }).summary).toContain('官方渠道');
  });
  it('手动标注独立保留自动记录和渠道，转发快照只读', () => {
    trpcState.dir.data = {
      overrides: {
        537397777: { subAppId: '537397777', platform: 'android', label: '自定名称', updatedAt: 1 },
      },
    };
    const message = { deviceSource: { fromInstId: 537397777 } };
    const v = render(message);
    expect(v.summary).toContain('自定名称');
    expect(v.buttons).toContain('恢复自动识别');
    expect(v.buttons).toContain('修改标注');
    expect(v.details).toContain('三星、应用宝、应用汇');
    expect(v.details).toContain('自动识别原值');
    expect(v.text).toContain('GitHub');
    const snap = render(message, target, true);
    expect(snap.summary).toContain('快照只读');
    expect(snap.buttons).not.toContain('修改标注');
    expect(snap.details).toContain('原会话');
  });
  it('区分本机入口、QQ 本地发送、相邻推测、特殊来源和私聊手表重合范围', () => {
    const weq = render({
      sentFromWeq: true,
      deviceSource: { sendOrigin: 'remote', hostPlatform: 'macos', liveCluster: 'android-main' },
    });
    expect(weq.summary).toMatch(/本机 WeQ 发送.*Remote.*macOS/);
    expect(weq.summary).not.toMatch(/macOS QQ|Android/);
    const localSend = render({ sendType: '1' });
    expect(localSend.summary).toContain('本机 QQ 发送');
    expect(localSend.summary).toContain('本地库标记为本机发送（40013 = 1）');
    expect(localSend.summary).toContain('本地发送无构建号');
    expect(localSend.summary).toContain('已命中本地发送字段 40013 = 1');
    expect(localSend.summary).not.toMatch(/未找到|未取得|无可用信息/);
    expect(localSend.details).toContain('40013 = 1（本机 QQ 客户端写入）');

    // 静态备份 / 手机备份中的裸 40013 = 1 不误判为本机 QQ 发送，且在详情给出说明
    trpcState.details.data = {
      sourceStatus: 'missing',
      localStatus: 'found',
      offline: noMatch,
      allowLocalSendType: false,
      sendType: '1',
    };
    const staticBackup = render({ sendType: '1' });
    expect(staticBackup.summary).toContain('发送客户端未知');
    expect(staticBackup.summary).not.toContain('本机 QQ 发送');
    expect(staticBackup.details).toContain('40013 = 1（静态/手机备份来源，不推定为本机桌面 QQ）');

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
      expect(v.text).toContain('537499999');
    }
    const seq = render({
      deviceSource: { sequenceHint: { platform: 'desktop', side: 'previous' } },
    });
    expect(seq.details).toContain('上一条');
    expect(seq.summary).not.toContain('手表');
    trpcState.details.data = {
      offline: { hint: offlineHint, contentKind: 'other', messageType: '语音' },
    };
    expect(render().summary).not.toContain('手表');
    trpcState.details.data = { offline: { hint: offlineHint, contentKind: 'plain-text' } };
    expect(render().summary).toContain('手表 QQ');
    trpcState.details.data = {
      offline: { hint: { ...offlineHint, kind: 'ios-ipad', forwardedImageRisk: true } },
    };
    expect(render().summary).toContain('转发原图');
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
    expect(weak.summary).toContain('机器人候选');
    expect(weak.summary).toContain('依据不足，保留消息');
    expect(weak.details).toContain('未知来源机器人');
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
    expect(conflict.summary).toContain('证据有冲突，保留消息');
    expect(conflict.summary).not.toContain('第三方机器人');
    expect(conflict.details).toContain('冲突');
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
      expect(view.summary).toContain(label);
      expect(view.summary).toContain('本条消息的机器人标记');
      expect(view.summary).toContain('实时来源标识 3091');
      expect(view.summary).not.toMatch(/机器人候选|依据不足/);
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
      expect(view.summary).toContain(title);
      expect(view.summary).toContain(method);
      expect(view.summary).toContain(sourceText);
      expect(view.summary).toContain('不适用');
      expect(view.summary).toContain('系统代发消息，不用于判断发送端');
      expect(view.summary).not.toContain('符合桌面端特征');
      expect(view.buttons).not.toContain('手动标注');
    }
  });
  it('读取中不提前显示未知，读取失败可重试且保留消息带来的已有依据', () => {
    trpcState.details.isInitialLoading = true;
    expect(render().summary).not.toContain('未知');
    trpcState.details = { data: undefined, isInitialLoading: false, isError: true };
    expect(render().summary).toContain('无法读取设备来源');
    expect(render().buttons).toContain('重新读取');
    const known = render({ deviceSource: build });
    expect(known.summary).toContain('Windows QQ');
    expect(known.buttons).toContain('重新读取');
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
});
