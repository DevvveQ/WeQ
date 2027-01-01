import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnThisDaySummary } from '@weq/service/on-this-day';
import { MessageCalendar } from '../src/renderer/src/components/MessageCalendar';
import { OnThisDayView } from '../src/renderer/src/views/on-this-day/OnThisDayView';
import { ChatHomeOnThisDayCapsule } from '../src/renderer/src/views/on-this-day/ChatHomeOnThisDayCapsule';
import { OnThisDayPhotoWall } from '../src/renderer/src/views/on-this-day/OnThisDayPhotoWall';
import { OnThisDayDatePicker } from '../src/renderer/src/views/on-this-day/OnThisDayDatePicker';
import {
  buildPhotoCandidates,
  type OnThisDayResponseExt,
} from '../src/renderer/src/views/on-this-day/types';
import type { ChatThumbnailReply } from '../src/renderer/src/lib/chatThumbnail';

const state = vi.hoisted(() => ({
  dayData: null as OnThisDayResponseExt | null,
  summaryData: null as OnThisDaySummary | null,
  randomResult: null as OnThisDayResponseExt | null,
  randomCalls: [] as unknown[],
  thumbnailMock: vi.fn<() => Promise<ChatThumbnailReply>>(),
}));

vi.mock('../src/renderer/src/lib/chatThumbnail', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/src/lib/chatThumbnail')>();
  return {
    ...actual,
    fetchChatThumbnailWithMeta: (...args: unknown[]) => state.thumbnailMock(...(args as [])),
  };
});

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    account: {
      onThisDay: {
        getDay: {
          useQuery: () => ({
            data: state.dayData,
            isLoading: false,
            error: null,
            refetch: vi.fn(),
          }),
        },
        summary: {
          useQuery: () => ({
            data: state.summaryData,
            isLoading: false,
          }),
        },
        randomDay: {
          useMutation: () => ({
            isLoading: false,
            mutateAsync: async (input: unknown) => {
              state.randomCalls.push(input);
              return state.randomResult!;
            },
          }),
        },
      },
    },
  },
}));

const sampleResponse: OnThisDayResponseExt = {
  month: 5,
  day: 1,
  todayYear: 2026,
  todayMonth: 5,
  todayDay: 1,
  isToday: true,
  isBlindBox: false,
  totalYears: 1,
  earliestYear: 2024,
  totalMessagesAcrossYears: 18,
  hasAnyHistory: true,
  years: [
    {
      year: 2024,
      dateKey: '2024-05-01',
      yearsAgo: 2,
      eraLabel: '2 年前',
      totalMessages: 18,
      c2cMessages: 12,
      groupMessages: 6,
      activeConversations: 2,
      conversations: [
        {
          kind: 'c2c',
          conv: 'u_alice',
          uin: '20002',
          name: '阿狸',
          avatarUrl: null,
          messageCount: 12,
          sentCount: 6,
          firstMsgId: '100',
          firstMsgSeq: '10',
          firstSendTime: 1714521600,
          sampleMsgId: '105',
          sampleMsgSeq: '15',
          sampleSendTime: 1714540000,
        },
      ],
      photos: [
        {
          id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
          md5: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
          fileName: 'sea.jpg',
          fileToken: 'tok-sea',
          imgWidth: 1600,
          imgHeight: 1200,
          fileSize: 204800,
          kind: 'c2c',
          conv: 'u_alice',
          convName: '阿狸',
          senderName: '阿狸',
          senderUid: 'u_alice',
          senderUin: '20002',
          msgId: '102',
          msgSeq: '12',
          sendTime: 1714536000,
          timeText: '12:00',
        },
      ],
      highlights: [
        {
          id: 'c2c:u_alice:105',
          kind: 'c2c',
          conv: 'u_alice',
          convName: '阿狸',
          convUin: '20002',
          convAvatarUrl: null,
          senderName: '阿狸',
          senderUid: 'u_alice',
          senderUin: '20002',
          isSelf: false,
          text: '今天在海边吹风太舒服啦，真希望夏天永远不要结束！',
          msgId: '105',
          msgSeq: '15',
          sendTime: 1714540000,
          timeText: '13:06',
        },
      ],
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  try {
    localStorage.clear();
  } catch {
    // ignore
  }
  state.dayData = sampleResponse;
  state.summaryData = {
    hasData: true,
    month: 5,
    day: 1,
    todayDateKey: '2026-05-01',
    yearCount: 2,
    featuredYear: 2024,
    yearsAgo: 2,
    eraLabel: '2 年前的今天',
    totalMessages: 18,
    convKind: 'c2c',
    conv: 'u_alice',
    convName: '阿狸',
    convUin: '20002',
    convAvatarUrl: null,
    excerpt: '今天在海边吹风太舒服啦',
    computedAt: Date.now(),
  };
  state.randomResult = {
    ...sampleResponse,
    month: 10,
    day: 3,
    isToday: false,
    isBlindBox: true,
    blindBoxYear: 2023,
    years: [
      {
        ...sampleResponse.years[0]!,
        year: 2023,
        dateKey: '2023-10-03',
        yearsAgo: 3,
        eraLabel: '3 年前',
      },
    ],
  };
  state.randomCalls = [];
  state.thumbnailMock.mockReset();
  state.thumbnailMock.mockResolvedValue({
    blob: new Blob(['fake-image'], { type: 'image/jpeg' }),
  });
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OnThisDayView & ChatHomeOnThisDayCapsule', () => {
  it('杂志时间轴渲染年份、会话、高光与盲盒穿越，并触发前后文预览与原消息定位', async () => {
    const onOpenGapPreview = vi.fn();
    const onLocateMessage = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(OnThisDayView, {
          onOpenGapPreview,
          onLocateMessage,
        }),
      );
    });

    expect(host.textContent).toContain('2024');
    expect(host.textContent).toContain('2 年前');
    expect(host.textContent).toContain('阿狸');
    expect(host.textContent).toContain('今天在海边吹风太舒服啦');

    // 点击高光卡「前后文」与「定位」
    const previewBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('前后文'),
    );
    const locateBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '定位',
    );
    expect(previewBtn).toBeTruthy();
    expect(locateBtn).toBeTruthy();

    await act(async () => {
      previewBtn!.click();
      locateBtn!.click();
    });
    expect(onOpenGapPreview).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'c2c', conv: 'u_alice', msgId: '105', msgSeq: '15' }),
    );
    expect(onLocateMessage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'c2c', conv: 'u_alice', msgId: '105', msgSeq: '15' }),
    );

    // 点击「随机看一天」抽签按钮
    const blindBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('随机看一天'),
    );
    expect(blindBtn).toBeTruthy();
    await act(async () => {
      blindBtn!.click();
      await Promise.resolve();
    });
    expect(state.randomCalls).toHaveLength(1);
    expect(host.textContent).toContain('抽中年份');
    expect(host.textContent).toContain('2023');

    await act(async () => root.unmount());
    host.remove();
  });

  it('ChatHome 回忆胶囊遵循偏好开关与 hasData，点击派发 weq:navigate-view 跳转', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    // 关闭开关时不渲染
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: false }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(host.querySelector('.weq-otd-capsule')).toBeNull();

    // 开启且无数据时不渲染
    state.summaryData = { ...state.summaryData!, hasData: false };
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(host.querySelector('.weq-otd-capsule')).toBeNull();

    // 开启且有数据时渲染并触发导航事件
    state.summaryData = { ...state.summaryData!, hasData: true };
    const dispatched: string[] = [];
    const listener = (event: Event) => {
      dispatched.push((event as CustomEvent<{ view: string }>).detail.view);
    };
    window.addEventListener('weq:navigate-view', listener);

    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: false }));
    });
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    const capsule =
      host.querySelector<HTMLButtonElement>('.weq-otd-capsule-main') ??
      host.querySelector<HTMLButtonElement>('.weq-otd-capsule');
    expect(capsule).toBeTruthy();
    expect(capsule!.textContent).toContain('2 年前的今天');
    expect(capsule!.textContent).toContain('阿狸');

    await act(async () => {
      capsule!.click();
    });
    expect(['on-this-day', 'calendar']).toContain(dispatched[0]);

    window.removeEventListener('weq:navigate-view', listener);
    await act(async () => root.unmount());
    host.remove();
  });

  it('buildPhotoCandidates 对 thumb 与 original 均携带 intent=interactive', () => {
    const photo = sampleResponse.years[0]!.photos[0]!;
    const thumbCandidates = buildPhotoCandidates(photo, 'thumb');
    const origCandidates = buildPhotoCandidates(photo, 'original');
    expect(thumbCandidates.length).toBeGreaterThan(0);
    expect(thumbCandidates.every((u) => u.includes('intent=interactive'))).toBe(true);
    expect(origCandidates.every((u) => u.includes('intent=interactive'))).toBe(true);
  });

  it('OnThisDayPhotoWall 识别 deferred/offline 占位并支持点按重试，灯箱经 OverlayLayer 挂载且支持 Esc 关闭', async () => {
    const photo = sampleResponse.years[0]!.photos[0]!;
    const deferredCalls = { count: 0 };
    state.thumbnailMock.mockImplementation(async () => {
      deferredCalls.count += 1;
      if (deferredCalls.count <= 2) return { state: 'deferred' };
      return { blob: new Blob(['ok'], { type: 'image/jpeg' }) };
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(OnThisDayPhotoWall, {
          year: 2024,
          dateKey: '2024-05-01',
          photos: [photo],
          onLocateMessage: vi.fn(),
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 首轮返回 deferred → 渲染 MediaPlaceholder（data-placeholder-state="deferred"），且 .is-failed 不再铺黑渐变压图
    const failedTile = host.querySelector<HTMLButtonElement>('.weq-otd-photo-tile.is-failed');
    expect(failedTile).toBeTruthy();
    expect(
      failedTile!.querySelector('.weq-image-placeholder[data-placeholder-state="deferred"]'),
    ).toBeTruthy();

    // 点击 deferred 占位触发重试 → 第二轮成功加载图片
    await act(async () => {
      failedTile!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const loadedTile = host.querySelector<HTMLButtonElement>('.weq-otd-photo-tile.is-loaded');
    expect(loadedTile).toBeTruthy();

    // 点击真图打开灯箱 → 挂载到 document.body 的 OverlayLayer（.weq-overlay-layer.weq-otd-lightbox-scrim）
    await act(async () => {
      loadedTile!.click();
      await Promise.resolve();
    });
    const overlay = document.body.querySelector('.weq-overlay-layer.weq-otd-lightbox-scrim');
    expect(overlay).toBeTruthy();
    expect(overlay!.querySelector('.weq-otd-lightbox')).toBeTruthy();

    // 按 Esc 关闭灯箱
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await Promise.resolve();
    });
    expect(document.body.querySelector('.weq-otd-lightbox')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('OnThisDayDatePicker 通过 OverlayLayer 挂载弹层避免被父容器裁切，且支持选日关闭', async () => {
    const onSelect = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(OnThisDayDatePicker, {
          month: 5,
          day: 1,
          todayMonth: 5,
          todayDay: 1,
          onSelect,
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('.weq-otd-picker-trigger');
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });

    // 弹层通过 OverlayLayer Portal 挂在 body 下而非 host 内
    const pop = document.body.querySelector(
      '.weq-overlay-layer.weq-otd-picker-layer .weq-otd-picker-pop',
    );
    expect(pop).toBeTruthy();
    expect(host.querySelector('.weq-otd-picker-pop')).toBeNull();

    const day15 = [...pop!.querySelectorAll<HTMLButtonElement>('.weq-otd-picker-day')].find(
      (b) => b.textContent === '15',
    );
    expect(day15).toBeTruthy();
    await act(async () => {
      day15!.click();
      await Promise.resolve();
    });
    expect(onSelect).toHaveBeenCalledWith(5, 15);
    expect(document.body.querySelector('.weq-otd-picker-pop')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('活跃会话定位按钮带 title 与分隔线，空态文案区分含今年与仅往年', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(createElement(OnThisDayView, { onLocateMessage: vi.fn() }));
    });
    const locateBtn = host.querySelector<HTMLButtonElement>('.weq-otd-conv-locate');
    expect(locateBtn?.getAttribute('title')).toBe('定位会话');
    expect(host.querySelector('.weq-otd-conv-sep')).toBeTruthy();

    // 空态且含今年时不应错误写「往年 5 月 1 日 没有聊天记录」
    state.dayData = {
      ...sampleResponse,
      totalYears: 0,
      totalMessagesAcrossYears: 0,
      years: [],
    };
    await act(async () => {
      root.render(createElement(OnThisDayView, { onLocateMessage: vi.fn() }));
    });
    expect(host.textContent).toContain('5 月 1 日 没有聊天记录');
    expect(host.textContent).not.toContain('往年 5 月 1 日 没有聊天记录');

    // 切换为「仅往年」后文案才出现「往年」
    const toggleBtn = host.querySelector<HTMLButtonElement>('.weq-otd-chip-toggle');
    expect(toggleBtn).toBeTruthy();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(host.textContent).toContain('往年 5 月 1 日 没有聊天记录');

    await act(async () => root.unmount());
    host.remove();
  });

  it('主页「那年今日」胶囊等待 revealReady 就绪后再柔和入场，并统一主页轻透视觉与 reduced-motion 降级', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    // 一言尚未就绪时（revealReady=false），即便胶囊数据已拉取完成也不提前闪出
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: true, revealReady: false }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(host.querySelector('.weq-otd-capsule')).toBeNull();

    // 一言就绪后经过轻衔接延迟再柔和显示
    await act(async () => {
      root.render(createElement(ChatHomeOnThisDayCapsule, { enabled: true, revealReady: true }));
    });
    expect(host.querySelector('.weq-otd-capsule')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(host.querySelector('.weq-otd-capsule')).not.toBeNull();

    await act(async () => root.unmount());
    host.remove();

    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/views/on-this-day/on-this-day-capsule.css'),
      'utf8',
    );
    expect(css).toContain('@keyframes weq-otd-capsule-in');
    expect(css).toContain('300ms var(--weq-motion-ease');
    expect(css).toContain("html[data-component-style='yunli'] .weq-otd-capsule");
    expect(css).toContain('.weq-chathome.is-onphoto .weq-otd-capsule');
    expect(css).toContain('.weq-otd-capsule:hover');
    expect(css).toContain('.weq-otd-capsule:active');
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*animation:\s*none/);
  });

  it('DayMemorySlice 完整消费 @memory-engine 全部五层规范字段、会话胶囊兜底锚点、折叠彩蛋与默认关闭 QQ 邮箱', async () => {
    state.dayData = {
      ...sampleResponse,
      birthdays: [
        {
          id: 'b1',
          uid: 'u_alice',
          uin: '20002',
          name: '阿狸',
          turningAge: 23,
          birthMonth: 5,
          birthDay: 1,
        },
      ],
      years: [
        {
          ...sampleResponse.years[0]!,
          expiredPhotoCount: 4,
          highlights: [
            {
              ...sampleResponse.years[0]!.highlights[0]!,
              contextBefore: [{ senderName: '我', isSelf: true, text: '海风大吗？' }],
              contextAfter: [{ senderName: '我', isSelf: true, text: '多拍几张照片！' }],
            },
          ],
          anniversaries: [
            {
              id: 'ann-1',
              kind: 'friend_added',
              targetId: 'u_alice',
              targetUin: '20002',
              targetName: '阿狸好友',
              subtitle: '相识 2 周年',
              verifyMsg: '你好呀，同学！',
              timestamp: 1714521600,
              timeText: '08:00',
            },
          ],
          qzoneMemories: [
            {
              id: 'qz-1',
              year: 2024,
              key: 'k1',
              uin: '10001',
              nickname: '空间昵称小王',
              appid: 311,
              text: '海边日落空间动态',
              imageUrls: ['https://example.test/qzone-1.jpg'],
              timestamp: 1714550000,
              timeText: '16:00',
            },
          ],
          sportsSteps: [
            {
              id: 'step-1',
              year: 2024,
              dateKey: '2024-05-01',
              targetUin: '10001',
              daySteps: 12840,
              praiseCount: 7,
              timestamp: 1714560000,
            },
          ],
          collections: [
            {
              id: 'col-1',
              cid: 'cid-1',
              title: '夏日歌单',
              excerpt: '海边电台精选摘录',
              authorName: '阿狸',
              timestamp: 1714540000,
              timeText: '13:00',
            },
          ],
          groupEssences: [
            {
              id: 'ess-1',
              groupCode: '777',
              groupName: '测试群',
              msgSeq: '88',
              msgId: '999',
              senderUin: '20002',
              senderName: '阿狸',
              operatorUin: '10001',
              operatorName: '群主',
              messagePreview: '置顶群精华消息正文',
              timestamp: 1714545000,
              timeText: '14:30',
            },
          ],
          groupBulletins: [
            {
              id: 'bul-1',
              groupCode: '777',
              groupName: '测试群',
              fid: 'f-1',
              publisherUid: 'u_admin',
              publisherName: '发布者小李',
              text: '五一出游群公告',
              timestamp: 1714530000,
              timeText: '10:20',
            },
          ],
          files: [
            {
              id: 'f-1',
              fileName: '行程表.pdf',
              fileHash: 'h1',
              fileSize: 20480,
              msgId: '301',
              peerUid: 'u_alice',
              peerName: '阿狸',
              senderUid: 'u_alice',
              senderName: '阿狸',
              localExists: true,
              timestamp: 1714531000,
              timeText: '10:36',
            },
          ],
          datalineItems: [
            {
              id: 'dl-1',
              conv: 'u_dataline',
              deviceName: '我的 Mac',
              msgId: '401',
              msgSeq: '41',
              text: '同步给电脑的备忘录',
              hasMedia: false,
              sendTime: 1714532000,
              timeText: '10:53',
            },
          ],
          guildDms: [
            {
              id: 'gd-1',
              nodeId: 'guild_node_9',
              guildName: '摄影频道',
              peerName: '频道好友',
              msgId: '501',
              msgSeq: '51',
              isSelf: false,
              text: '频道私聊约拍',
              sendTime: 1714533000,
              timeText: '11:10',
            },
          ],
          recalledMessages: [{ id: 'r-1', text: '被撤回的悄悄话', senderName: '阿狸' }],
          firstSeenMemes: [
            {
              id: 'meme-1',
              memeKey: 'mk-1',
              archiveCode: 'M001',
              label: '震惊猫咪',
              msgCount: 42,
              spreadConvCount: 3,
              firstConvType: 'group',
              firstConvId: '777',
              firstConvName: '测试群',
              firstSenderName: '阿狸',
              firstMsgId: '601',
              firstMsgSeq: '61',
              firstTime: 1714534000,
              timeText: '11:26',
            },
          ],
          contactChanges: [
            {
              id: 'chg-1',
              entity: 'u_alice',
              entityKind: 'person',
              targetId: 'u_alice',
              targetName: '阿狸',
              field: 'nick',
              fieldLabel: '昵称',
              previousValueText: '旧昵称',
              valueText: '新昵称',
              observedAt: 1714535000,
              timeText: '11:43',
            },
          ],
          mails: [
            {
              id: 'm-1',
              mailId: 'mail-1',
              folderId: 1,
              subject: 'QQ 邮箱同日来信',
              snippet: '机票确认单',
              senderName: '航旅通知',
              senderEmail: 'notice@airline.test',
              hasAttachments: false,
              timestamp: 1714536000,
              timeText: '12:00',
            },
          ],
        },
      ],
    };

    const onOpenDayPreview = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(OnThisDayView, {
          onOpenDayPreview,
          anchor: {
            year: 2024,
            month: 5,
            day: 1,
            source: 'chat_highlight',
            anchorId: 'c2c:u_alice:100',
          },
        }),
      );
    });

    // 会话胶囊兜底锚点与高亮脉冲命中
    const convAnchor = host.querySelector('[data-anchor-id="c2c:u_alice:100"]');
    expect(convAnchor).toBeTruthy();
    expect(convAnchor!.classList.contains('is-anchor-pulse')).toBe(true);

    // Tier 1/2/3 规范字段完整渲染
    expect(host.textContent).toContain('阿狸 的生日');
    expect(host.textContent).toContain('23 岁');
    expect(host.textContent).toContain('阿狸好友');
    expect(host.textContent).toContain('你好呀，同学！');
    expect(host.textContent).toContain('12,840 步');
    expect(host.textContent).toContain('获赞 7');
    expect(host.textContent).toContain('海边日落空间动态');
    expect(host.textContent).toContain('空间昵称小王');
    expect(host.querySelector('img[src="https://example.test/qzone-1.jpg"]')).toBeTruthy();
    expect(host.textContent).toContain('海风大吗？');
    expect(host.textContent).toContain('海边电台精选摘录');
    expect(host.textContent).toContain('置顶群精华消息正文');
    expect(host.textContent).toContain('发布者小李');
    expect(host.textContent).toContain('行程表.pdf');
    expect(host.textContent).toContain('同步给电脑的备忘录');
    expect(host.textContent).toContain('频道私聊约拍');
    expect(host.textContent).toContain('另有 4 张历史图片未在本地缓存');

    // Tier 4 彩蛋默认折叠、Tier 5 QQ 邮箱默认关闭
    expect(host.textContent).not.toContain('被撤回的悄悄话');
    expect(host.textContent).not.toContain('震惊猫咪');
    expect(host.textContent).not.toContain('旧昵称 → 新昵称');
    expect(host.textContent).not.toContain('QQ 邮箱同日来信');

    // 展开彩蛋后防撤回 / 首次表情 / 资料变更均清晰呈现
    const eggsBtn = host.querySelector<HTMLButtonElement>('.weq-otd-eggs-toggle')!;
    expect(eggsBtn).toBeTruthy();
    await act(async () => {
      eggsBtn.click();
    });
    expect(host.textContent).toContain('被撤回的悄悄话');
    expect(host.textContent).toContain('震惊猫咪');
    expect(host.textContent).toContain('累计流传 42 次');
    expect(host.textContent).toContain('旧昵称 → 新昵称');

    // 打开来源偏好弹层并勾选 QQ 邮箱，即时显示邮件与发件人
    const prefsBtn = host.querySelector<HTMLButtonElement>('[aria-label="记忆来源与偏好"]')!;
    await act(async () => {
      prefsBtn.click();
    });
    const mailCheckbox = [
      ...document.body.querySelectorAll<HTMLLabelElement>('.weq-otd-prefs-check'),
    ]
      .find((label) => label.textContent?.includes('QQ 邮箱'))
      ?.querySelector<HTMLInputElement>('input');
    expect(mailCheckbox).toBeTruthy();
    expect(mailCheckbox!.checked).toBe(false);
    await act(async () => {
      mailCheckbox!.click();
    });
    expect(host.textContent).toContain('QQ 邮箱同日来信');
    expect(host.textContent).toContain('航旅通知');

    // 点击精选对话「前后文」走统一右侧预览回调并带 msgId
    const previewBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('前后文'),
    );
    await act(async () => {
      previewBtn!.click();
    });
    expect(onOpenDayPreview).toHaveBeenCalledWith(
      expect.objectContaining({ day: '2024-05-01', conv: 'u_alice', msgId: '105' }),
    );

    // 验证 MessageCalendar 轻量化记忆圆点
    await act(async () => {
      root.render(
        createElement(MessageCalendar, {
          month: '2026-05',
          start: '2026-05-01',
          onPick: vi.fn(),
          allowEmpty: true,
          dayMarks: {
            '2026-05-01': { hasMilestone: true, hasPhoto: true, label: '好友生日' },
          },
        }),
      );
    });
    const markedBtn = host.querySelector<HTMLButtonElement>('button[data-has-memory="true"]');
    expect(markedBtn).toBeTruthy();
    expect(markedBtn!.querySelector('.weq-density-calendar-dots .is-milestone')).toBeTruthy();
    expect(markedBtn!.querySelector('.weq-density-calendar-dots .is-photo')).toBeTruthy();
    expect(markedBtn!.getAttribute('title')).toContain('好友生日');

    await act(async () => root.unmount());
    host.remove();
  });
});
