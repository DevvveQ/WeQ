/**
 * 聊天实况剧场 UI 修复回归单测：
 * 1. `.message-content` 装扮链路与对方消息 `.theirs` 类名（保留多行不裁切）；
 * 2. 深色模式下 WebM/PNG 导出我方气泡文字色改读 `--weq-chat-mine-ink` / `--weq-fg-primary`；
 * 3. `ChatTheaterEntry` 走 `<OverlayLayer>` 浮层栈，不再使用捕获期全局 Esc；
 * 4. 播完时不出现两个相邻「重播」按钮，每操作区至多 1 个主按钮，工具栏不重复展示标题；
 * 5. 时间展示统一北京时间（UTC+8）。
 */

import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TheaterPacket } from '@weq/service';
import { createTemplateDemoData } from './support/templateDemoData';
import { ChatTheaterEntry } from '../src/renderer/src/components/chatTheater/ChatTheaterEntry';
import { ChatTheaterStage } from '../src/renderer/src/components/chatTheater/ChatTheaterStage';
import { formatTheaterClock } from '../src/renderer/src/components/chatTheater/ChatTheaterStage.shared';
import { formatClipTimeRange } from '../src/renderer/src/components/chatTheater/ChatTheaterHighlightsView.shared';
import { readStagePalette } from '../src/renderer/src/components/chatTheater/exportWebm';
import { buildOfflineTheaterHtml } from '../src/renderer/src/components/chatTheater/exportOfflineHtml';
import type { ChatTheaterController } from '../src/renderer/src/components/chatTheater/useChatTheater';

const overlayLayerSpy = vi.fn();

vi.mock('../src/renderer/src/components/OverlayLayer', () => ({
  OverlayLayer: (props: { open?: boolean; className?: string; children: ReactNode }) => {
    overlayLayerSpy(props);
    if (props.open === false) return null;
    return h(
      'div',
      { 'data-testid': 'mock-overlay-layer', className: props.className },
      props.children,
    );
  },
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: { account: {} },
}));

vi.mock('../src/renderer/src/hooks/useMessageRowDress', () => ({
  useMessageRowDress: () => ({
    bubbleId: 0,
    fontId: 0,
    fontSize: 0,
    dressed: false,
    widget: null,
    fallbackPendant: undefined,
    attributes: { 'data-record-bubble': 3021 },
  }),
}));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  overlayLayerSpy.mockClear();
  Element.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.style.cssText = '';
});

function makeStagePacket(): TheaterPacket {
  return {
    kind: 'group',
    conv: '10001',
    title: '剧场回归测试群',
    sourceMode: 'highlight',
    // 2026-06-15T16:30:45Z -> 北京时间 2026-06-16 00:30:45
    startTime: Math.floor(Date.parse('2026-06-15T16:30:45Z') / 1000),
    endTime: Math.floor(Date.parse('2026-06-15T16:35:05Z') / 1000),
    selfUid: 'u_self',
    selfUin: '100001',
    participants: [
      { uid: 'u_other', uin: '200002', name: '对方群友', isSelf: false, messageCount: 1 },
      { uid: 'u_self', uin: '100001', name: '我方账号', isSelf: true, messageCount: 1 },
    ],
    messages: [
      {
        id: 'm1',
        msgSeq: '1',
        sendTime: Math.floor(Date.parse('2026-06-15T16:30:45Z') / 1000),
        senderUid: 'u_other',
        senderUin: '200002',
        senderName: '对方群友',
        isSelf: false,
        isGrayTip: false,
        plainText: '第一行内容\n第二行内容',
        elements: [{ type: 'text', data: { textContent: '第一行内容\n第二行内容' } }],
        reactions: [],
        decoration: { bubbleId: 3021, fontId: 405, widgetId: 0 },
      },
      {
        id: 'm2',
        msgSeq: '2',
        sendTime: Math.floor(Date.parse('2026-06-15T16:35:05Z') / 1000),
        senderUid: 'u_self',
        senderUin: '100001',
        senderName: '我方账号',
        isSelf: true,
        isGrayTip: false,
        plainText: '收到收到',
        elements: [{ type: 'text', data: { textContent: '收到收到' } }],
        reactions: [],
      },
    ],
    stats: {
      totalMessages: 2,
      participantCount: 2,
      reactionCount: 0,
      recallCount: 0,
      durationSec: 260,
    },
  };
}

describe('ChatTheater UI & contrast fixes', () => {
  it('时间格式化统一采用北京时间（UTC+8）', () => {
    const startSec = Math.floor(Date.parse('2026-06-15T16:30:45Z') / 1000);
    const endSec = Math.floor(Date.parse('2026-06-15T16:45:00Z') / 1000);
    expect(formatTheaterClock(startSec)).toBe('00:30:45');
    expect(formatClipTimeRange(startSec, endSec)).toBe('2026-06-16 00:30–00:45');

    const html = buildOfflineTheaterHtml(makeStagePacket(), {
      privacyMode: 'original',
      antiRecallEasterEgg: true,
      compressColdGaps: true,
    });
    expect(html).toContain('8 * 3600 * 1000');
    expect(html).toContain('getUTCHours');
    expect(html).toContain('btnRestart.hidden = finished');
  });

  it('深色模式下 WebM/PNG 导出我方气泡文字色读取 --weq-chat-mine-ink / --weq-fg-primary，不再误用 --weq-accent-on', () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.documentElement.style.setProperty('--weq-chat-bubble-mine', '#505257');
    document.documentElement.style.setProperty('--weq-accent-on', '#000000');
    document.documentElement.style.setProperty('--weq-fg-primary', '#f4f6f8');

    const fallbackPalette = readStagePalette();
    expect(fallbackPalette.bubbleMine).toBe('#505257');
    expect(fallbackPalette.bubbleMineFg).toBe('#f4f6f8');

    document.documentElement.style.setProperty('--weq-chat-mine-ink', '#ffffff');
    const explicitPalette = readStagePalette();
    expect(explicitPalette.bubbleMineFg).toBe('#ffffff');
  });

  it('舞台恢复 .message-content 与 .theirs，不重复渲染标题，播完仅保留单个重播按钮且主按钮唯一', () => {
    const demo = createTemplateDemoData();
    const group = demo.conversations.find((c) => c.type === 'group')!;
    const packet = makeStagePacket();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      act(() => {
        root.render(
          h(ChatTheaterStage, {
            packet,
            conversation: group,
            user: demo.user,
            privacyMode: 'original',
            onChangePrivacyMode: vi.fn(),
            antiRecallEasterEgg: true,
            onChangeAntiRecallEasterEgg: vi.fn(),
            canBackToHighlights: true,
            onBackToHighlights: vi.fn(),
          }),
        );
      });

      // 恢复 .message-content 与 .theirs（不再是 .other）
      const incomingRow = host.querySelector('.message-line.theirs');
      expect(incomingRow).not.toBeNull();
      expect(host.querySelector('.message-line.other')).toBeNull();
      const bubbleContent = incomingRow?.querySelector('.message-content.weq-ct-bubble-box');
      expect(bubbleContent).not.toBeNull();
      expect(bubbleContent?.querySelector('div.weq-ct-text')?.textContent).toBe(
        '第一行内容\n第二行内容',
      );

      // 工具栏不再重复渲染会话标题
      expect(host.querySelector('.weq-ct-stage-title')).toBeNull();
      expect(host.querySelector('.weq-ct-stage-toolbar')?.textContent).not.toContain(
        '剧场回归测试群',
      );

      // 整个舞台默认仅 1 个主按钮（底部播放/暂停/重播）
      expect(host.querySelectorAll('.weq-set-btn-primary')).toHaveLength(1);

      // 推进到播放完成，验证不会出现两个相邻「重播」按钮
      const stepBtn = [...host.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('下一条'),
      )!;
      act(() => {
        stepBtn.click();
      });

      const replayBtns = [...host.querySelectorAll('button')].filter(
        (b) => b.textContent?.trim() === '重播',
      );
      expect(replayBtns).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('ChatTheaterEntry 通过 OverlayLayer 挂载弹窗', () => {
    const demo = createTemplateDemoData();
    const group = demo.conversations.find((c) => c.type === 'group')!;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    const controller: ChatTheaterController = {
      open: true,
      viewMode: 'stage',
      target: { kind: 'group', conv: '10001', title: '剧场回归测试群' },
      rangePresetId: '30d',
      setRangePresetId: vi.fn(),
      privacyMode: 'original',
      setPrivacyMode: vi.fn(),
      antiRecallEasterEgg: true,
      setAntiRecallEasterEgg: vi.fn(),
      playbackRequest: { mode: 'highlight', startTime: 1, endTime: 2 },
      highlightsQuery: {
        data: undefined,
        isLoading: false,
        isFetching: false,
        error: null,
        refetch: vi.fn(),
      },
      packetQuery: {
        data: makeStagePacket(),
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      },
      openForConversation: vi.fn(),
      openSelection: vi.fn(),
      openClip: vi.fn(),
      backToHighlights: vi.fn(),
      close: vi.fn(),
    };

    try {
      act(() => {
        root.render(
          h(ChatTheaterEntry, {
            controller,
            conversation: group,
            user: demo.user,
          }),
        );
      });

      expect(overlayLayerSpy).toHaveBeenCalled();
      expect(
        host.querySelector('[data-testid="mock-overlay-layer"].weq-ct-backdrop'),
      ).not.toBeNull();
      expect(host.querySelector('.weq-ct-header-icon .lucide-theater')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
