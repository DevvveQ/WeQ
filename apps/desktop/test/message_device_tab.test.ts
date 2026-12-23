import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineClientClusterHint } from '@weq/codec';
import type { Message } from '../src/renderer/src/im-template/template/types';

const trpcState = vi.hoisted(() => ({
  details: {
    data: undefined as unknown,
    isInitialLoading: false,
    isError: false,
  },
  dir: {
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
        deviceSourceDetails: { invalidate: vi.fn() },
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

describe('MessageDeviceTab 固定三栏展示', () => {
  beforeEach(() => {
    trpcState.details = { data: undefined, isInitialLoading: false, isError: false };
    trpcState.dir = { data: undefined };
  });

  it('无构建号且无本地特征参考时仍保留两栏并说明原因，不重复渲染旧兜底句', () => {
    trpcState.details = {
      data: { live: null, override: null, autoMatch: null, offlineCluster: null },
      isInitialLoading: false,
      isError: false,
    };
    const html = renderToStaticMarkup(
      createElement(MessageDeviceTab, { message: baseMessage, target }),
    );
    expect(html).toContain('<h3>实时来源记录</h3>');
    expect(html).toContain('<h3>标注与纠错</h3>');
    expect(html).toContain('<h3>本地特征参考</h3>');
    expect(html).toContain('当前消息未记录客户端构建号，暂不支持手动标注');
    expect(html).toContain('当前消息不满足本地特征参考条件，未据此推断发送端。');
    expect(html).not.toContain('当前消息没有可用的实时来源记录，也不满足本地消息特征参考条件。');
    expect(html).not.toContain('手动标注</button>');
  });

  it('转发快照无 target 时仍展示两栏，有构建号时提示回到原会话修改', () => {
    const htmlNoHint = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromInstId: 537266450 } },
        isForwardSnapshot: true,
        offlineClusterHint: null,
      }),
    );
    expect(htmlNoHint).toContain('<h3>标注与纠错</h3>');
    expect(htmlNoHint).toContain('当前视图不支持修改构建号（537266450）的手动标注');
    expect(htmlNoHint).toContain('<h3>本地特征参考</h3>');
    expect(htmlNoHint).toContain('此转发快照没有可用的本地特征参考。');

    const htmlWithHint = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: baseMessage,
        isForwardSnapshot: true,
        offlineClusterHint: offlineHint,
      }),
    );
    expect(htmlWithHint).toContain('<h3>标注与纠错</h3>');
    expect(htmlWithHint).toContain('当前消息未记录客户端构建号，暂不支持手动标注');
    expect(htmlWithHint).toContain('桌面端特征');
    expect(htmlWithHint).toContain('私聊收到纯文本');
  });

  it('本地发送缓存与查询失败／加载中状态区分提示', () => {
    const localSentHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, localSent: true },
      }),
    );
    expect(localSentHtml).toContain('此本地发送缓存消息没有可用的本地特征参考。');

    trpcState.details = { data: undefined, isInitialLoading: true, isError: false };
    const loadingHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { liveCluster: 'desktop' } },
        target,
      }),
    );
    expect(loadingHtml).toContain('正在读取构建号信息…');
    expect(loadingHtml).toContain('正在读取本地特征参考…');
    expect(loadingHtml).not.toContain('当前消息不满足本地特征参考条件');

    trpcState.details = { data: undefined, isInitialLoading: false, isError: true };
    const errorHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, { message: baseMessage, target }),
    );
    expect(errorHtml).toContain('读取构建号信息失败，请稍后重新打开详情查看。');
    expect(errorHtml).toContain('读取本地特征参考失败，请稍后重新打开详情查看。');
  });

  it('实时索引未返回但消息携带构建号时也能读取共享标注并显示修改入口', () => {
    trpcState.details = {
      data: { live: null, override: null, autoMatch: null, offlineCluster: offlineHint },
      isInitialLoading: false,
      isError: false,
    };
    trpcState.dir = {
      data: {
        overrides: {
          '537266450': {
            subAppId: '537266450',
            platform: 'ios',
            form: 'pad',
            label: 'iPad QQ 测试',
            updatedAt: 1,
          },
        },
      },
    };
    const html = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromInstId: 537266450 } },
        target,
      }),
    );
    expect(html).toContain('修改标注');
    expect(html).toContain('恢复自动识别');
    expect(html).toContain('前往 GitHub 反馈给开发者');
    expect(html).toContain('<h3>本地特征参考</h3>');
    expect(html).toContain('桌面端特征');
  });

  it('详情页分发渠道统一将 official 与 AppStore 格式化为直白名称，手动标注覆盖时仍保留原渠道', () => {
    const officialHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromAppId: 1001, fromInstId: 537403722 } },
      }),
    );
    expect(officialHtml).toContain('Windows QQ 9.9.37-54395 · 官方');
    expect(officialHtml).toContain('<th scope="row">分发渠道</th><td>官方</td>');

    const appStoreHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromAppId: 1001, fromInstId: 537401671 } },
      }),
    );
    expect(appStoreHtml).toContain('<th scope="row">分发渠道</th><td>App Store</td>');

    trpcState.dir = {
      data: {
        overrides: {
          '537397777': {
            subAppId: '537397777',
            platform: 'android',
            label: '自定名称',
            updatedAt: 1,
          },
        },
      },
    };
    const multiChannelOverrideHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromAppId: 1001, fromInstId: 537397777 } },
        target,
      }),
    );
    expect(multiChannelOverrideHtml).toContain('<span>自定名称</span>');
    expect(multiChannelOverrideHtml).toContain(
      '<th scope="row">分发渠道</th><td>三星、应用宝、应用汇</td>',
    );
  });

  it('三栏信息不足时均展示具体原因与可能客户端（含重启空窗、40801 缺字段、未收录构建号与粗略端簇）', () => {
    trpcState.details = {
      data: {
        live: null,
        override: null,
        autoMatch: null,
        offlineCluster: null,
        offlineDiagnostic: {
          reason:
            '群聊引用回复的 40801 仅保留基础会员/铭牌信息，6 个端簇判断字段全部缺失，证据不足。',
          possibleClients:
            '默认装扮下常见于桌面端 QQ（Windows NTQQ / macOS QQ / Linux QQ）、经典 PCQQ 或手表 QQ；若为图片、回复等非纯文本，iOS / iPad / iOS TIM 也会省略这些字段',
          presentTags: [],
          missingTags: [41511, 41512, 41521, 41528, 41531, 41532],
        },
        offlineReadError: false,
        liveCapture: {
          enabled: true,
          coverage: {
            hasRecords: true,
            earliestAt: 1798000000_000,
            latestAt: 1798039162_000,
            prevAt: 1798038959_000,
            nextAt: 1798039080_000,
          },
        },
        msgTimeMs: 1798039002_000,
      },
      isInitialLoading: false,
      isError: false,
    };
    const gapHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, { message: baseMessage, target }),
    );
    const gapText = gapHtml.replace(/<[^>]+>/g, '');
    expect(gapText).toContain('WeQ 未运行、重启或断线期间');
    expect(gapText).toContain('原因见上方「实时来源记录」');
    expect(gapText).toContain('6 个端簇判断字段全部缺失');
    expect(gapText).toContain('41511, 41512, 41521, 41528, 41531, 41532');
    expect(gapText).toContain('可能客户端：');
    expect(gapText).toContain('经典 PCQQ');
    expect(gapText).not.toContain('。。');

    trpcState.details = {
      data: {
        live: { fromAppId: 1001, fromInstId: 537499999, liveCluster: 'desktop' },
        override: null,
        autoMatch: null,
        offlineCluster: null,
        liveCapture: {
          enabled: true,
          coverage: {
            hasRecords: true,
            earliestAt: 1798000000_000,
            latestAt: 1798039162_000,
            prevAt: 1798038959_000,
            nextAt: 1798039080_000,
          },
        },
      },
      isInitialLoading: false,
      isError: false,
    };
    const unknownBuildHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: {
          ...baseMessage,
          deviceSource: { fromAppId: 1001, fromInstId: 537499999, liveCluster: 'desktop' },
        },
        target,
      }),
    );
    expect(unknownBuildHtml).toContain('537499999 暂未收录');
    expect(unknownBuildHtml).toContain('手表 QQ');

    trpcState.details = {
      data: {
        live: { fromAppId: 1001, liveCluster: 'ios-ipad' },
        override: null,
        autoMatch: null,
        offlineCluster: offlineHint,
      },
      isInitialLoading: false,
      isError: false,
    };
    const noBuildLiveHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromAppId: 1001, liveCluster: 'ios-ipad' } },
        target,
      }),
    );
    expect(noBuildLiveHtml).toContain('未携带构建号（from_instid');
    expect(noBuildLiveHtml).toContain('服务端未在该实时消息中下发构建号');
    expect(noBuildLiveHtml).toContain('iPhone QQ、iPad QQ 或 iOS TIM');
    expect(noBuildLiveHtml).toContain('Windows NTQQ、macOS QQ、Linux QQ');

    // 1) local-client (sendType='1', live=null) 不应走「未收到实时推送」分支
    trpcState.details = {
      data: { live: null, override: null, autoMatch: null, offlineCluster: null },
      isInitialLoading: false,
      isError: false,
    };
    const localClientHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, sendType: '1' },
        target,
      }),
    );
    expect(localClientHtml).toContain('仅确认由本机 QQ');
    expect(localClientHtml).not.toContain('未捕获到此消息的实时发送端记录');

    // 2) sequenceHint-only 不应跳过相邻消息说明
    const seqHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { sequenceHint: { platform: 'ios-ipad' } } },
        target,
      }),
    );
    expect(seqHtml).toContain('仅根据相邻私聊消息的平台推测');
    expect(seqHtml).toContain('iPhone QQ、iPad QQ 或 iOS TIM');

    // 3) WeQ 本机 macOS 发送即使带 android-main liveCluster，也不得在标注栏回显 Android
    trpcState.details = {
      data: {
        live: {
          fromAppId: 1001,
          hostPlatform: 'macos',
          sentFromWeq: true,
          liveCluster: 'android-main',
        },
        override: null,
        autoMatch: null,
        offlineCluster: null,
      },
      isInitialLoading: false,
      isError: false,
    };
    const weqMacHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: {
          ...baseMessage,
          sentFromWeq: true,
          deviceSource: {
            fromAppId: 1001,
            hostPlatform: 'macos',
            sentFromWeq: true,
            liveCluster: 'android-main',
          },
        },
        target,
      }),
    );
    expect(weqMacHtml).toContain('macOS QQ（本机 WeQ 发送）');
    expect(weqMacHtml).not.toContain('Android 手机 QQ');

    // 4) 已核验完整构建号的转发快照：标注栏与本地特征参考均不再误贴全平台「可能客户端」
    trpcState.details = { data: undefined, isInitialLoading: false, isError: false };
    const verifiedForwardHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromAppId: 1001, fromInstId: 537403722 } },
        isForwardSnapshot: true,
      }),
    );
    expect(verifiedForwardHtml).toContain('当前视图不支持修改构建号（537403722）的手动标注');
    expect(verifiedForwardHtml).not.toContain('可能客户端：Windows NTQQ');

    // 5) 未收录构建号回退 offline-40801 时保留构建号说明
    trpcState.details = {
      data: {
        live: { fromAppId: 1001, fromInstId: 537499999 },
        override: null,
        autoMatch: null,
        offlineCluster: offlineHint,
      },
      isInitialLoading: false,
      isError: false,
    };
    const offlineWithUnknownBuildHtml = renderToStaticMarkup(
      createElement(MessageDeviceTab, {
        message: { ...baseMessage, deviceSource: { fromAppId: 1001, fromInstId: 537499999 } },
        target,
      }),
    );
    expect(offlineWithUnknownBuildHtml).toContain('构建号 537499999 暂未收录');
    expect(offlineWithUnknownBuildHtml).not.toContain('实时侧未提供可用构建号');
  });
});
