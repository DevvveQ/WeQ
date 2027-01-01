import { act, createElement as h, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QqVoice } from '../src/renderer/src/components/QqMedia';
import {
  MessageSideVoiceActionContext,
  type MessageSideVoiceAction,
} from '../src/renderer/src/components/MessageProvenance.shared';
import { MessageBubble } from '../src/renderer/src/im-template/template/messageBubble';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import { useDataSaver } from '../src/renderer/src/lib/dataSaver';
import { networkCost, UNKNOWN_NETWORK } from '@weq/service/data-saver';
import { MessageContextMenu } from '../src/renderer/src/im-template/template/messageContextMenu';
import type { Conversation, Message } from '../src/renderer/src/im-template/template/types';
import { useViewState } from '../src/renderer/src/state/view';
import { queueVoiceTranscription } from '../src/renderer/src/hooks/useVoiceTranscription';
import { VoiceAutoTranscribeSetting } from '../src/renderer/src/components/settings/VoiceAutoTranscribeSetting';
import {
  resolveSettingsTarget,
  settingsGroupFor,
} from '../src/renderer/src/components/settings/navigation';
import { preferenceDefaults, validatePreferencePatch } from '@weq/service/client-preferences';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const state = vi.hoisted(() => ({
  automatic: false,
  model: 'synthetic-model',
  voiceOnlineAvailable: false,
  transcribe: vi.fn(
    async (_input: unknown): Promise<{ success: boolean; text?: string; error?: string }> => ({
      success: true,
      text: '合成语音文字',
    }),
  ),
  cancelTranscribe: vi.fn(async (_input: { requestId: string }) => ({ cancelled: true })),
  intersection: null as null | ((entries: { isIntersecting: boolean }[]) => void),
  setAutomatic: vi.fn(async (_input: { enabled: boolean }) => true),
  invalidate: vi.fn(async () => {}),
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const fallbackProxy = (): unknown =>
    new Proxy(() => fallbackProxy(), {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: undefined, isLoading: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isLoading: false });
        return fallbackProxy();
      },
    });
  const accountBase = {
    _def: () => ({ path: ['account'] }),
    getGroupAlbumAccessState: {
      useQuery: () => ({
        data: {
          voiceOnlineAvailable: state.voiceOnlineAvailable,
          source: { expectedAccountUin: '10001', expectedAccountConfigId: 'fixture' },
        },
      }),
    },
    getAccountConfig: { useQuery: () => ({ data: { uin: '10001', configId: 'fixture' } }) },
  };
  return {
    client: {
      account: {
        transcribeVoice: { mutate: state.transcribe },
        cancelTranscribe: { mutate: state.cancelTranscribe },
      },
    },
    trpc: {
      useUtils: () => ({ bootstrap: { getSettings: { invalidate: state.invalidate } } }),
      bootstrap: {
        getSettings: {
          useQuery: () => ({
            data: { voiceTranscribe: { modelId: state.model, autoTranscribe: state.automatic } },
          }),
        },
        setAutoTranscribeVoice: { useMutation: () => ({ mutateAsync: state.setAutomatic }) },
      },
      account: new Proxy(accountBase, {
        get: (target, key) =>
          key in target ? target[key as keyof typeof target] : fallbackProxy(),
      }),
    },
  };
});
vi.mock('../src/renderer/src/components/MediaSaveControls', () => ({
  MediaSourceSave: () => null,
  MediaSaveControls: () => null,
  useMediaSave: () => ({}),
}));
vi.mock('../src/renderer/src/components/MediaSaveControls.shared', () => ({
  MediaSourceSave: () => null,
  MediaSaveControls: () => null,
  useMediaSave: () => ({}),
}));

const message: Message = {
  id: 'voice',
  msgId: '42',
  conversationId: 'test',
  senderId: 'sender',
  body: '[语音]',
  createdAt: '2026-10-28T10:00:00+08:00',
  qqElements: [{ type: 'ptt', data: { fileName: 'fixture.silk', pttDuration: 5 } }],
};
const testConversation: Conversation = {
  id: 'u_sender',
  type: 'direct',
  otherUser: {
    id: 'sender',
    username: 'sender',
    displayName: '发送者',
    identityLabel: 'QQ号',
    identityValue: '20002',
    avatarUrl: null,
  },
  unreadCount: 0,
  lastActivityAt: '2026-10-28T10:00:00+08:00',
};
function Chat({ stored, identity = 'fixture.silk' }: { stored?: string; identity?: string }) {
  const [menu, setMenu] = useState(false);
  const [voiceAction, setVoiceAction] = useState<MessageSideVoiceAction | null>(null);
  const data = { ...message.qqElements![0]!.data, fileName: identity, pttTranscript: stored };
  return h(
    'div',
    {
      onContextMenu: (event) => {
        event.preventDefault();
        setMenu(true);
      },
    },
    h(
      MessageSideVoiceActionContext.Provider,
      { value: setVoiceAction },
      h(QqVoice, {
        data,
        sendTimeMs: Date.parse(message.createdAt),
        msgId: message.msgId,
        useMessageSideSlot: true,
      }),
    ),
    voiceAction
      ? h(
          'div',
          { className: 'weq-msg-hover-bar', role: 'toolbar' },
          h('button', {
            type: 'button',
            className: 'weq-msg-hover-btn',
            title: voiceAction.title,
            'aria-label': voiceAction.title,
            onClick: () => voiceAction.onActivate(),
          }),
        )
      : null,
    menu
      ? h(MessageContextMenu, {
          state: { x: 10, y: 10, message: { ...message, qqElements: [{ type: 'ptt', data }] } },
          onCopy: () => {},
          onClose: () => setMenu(false),
        })
      : null,
  );
}
let root: Root;
let host: HTMLDivElement;
let cache: QueryClient;
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}
function render(props: { stored?: string; identity?: string } = {}) {
  act(() => root.render(h(QueryClientProvider, { client: cache }, h(Chat, props))));
}
function rightClick() {
  act(() =>
    host
      .querySelector('.qq-media-voice')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  );
}
function transcript() {
  return host.querySelector<HTMLElement>('[aria-label="转文字结果"]');
}
function click(title: string) {
  const button = document.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
  expect(button).not.toBeNull();
  act(() => button.click());
}
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  state.automatic = false;
  state.model = 'synthetic-model';
  state.voiceOnlineAvailable = false;
  state.setAutomatic.mockClear();
  state.invalidate.mockClear();
  state.transcribe.mockReset().mockResolvedValue({ success: true, text: '合成语音文字' });
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof state.intersection) {
        state.intersection = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  useViewState.setState({ openedUin: '10001' });
  useDataSaver.setState({ host: UNKNOWN_NETWORK, status: null, enabled: false });
  acceptPreferences({ revision: 1, values: { showMessageHoverActions: true }, records: {} }, false);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  cache.clear();
  host.remove();
  vi.unstubAllGlobals();
});

describe('语音消息转换入口', () => {
  it('QQ 已保存空结果时直接显示未识别到内容，不触发自动转写', async () => {
    state.automatic = true;
    render({ stored: '' });
    act(() => state.intersection?.([{ isIntersecting: true }]));
    await settle();
    expect(transcript()?.textContent).toBe('（未识别到内容）');
    expect(state.transcribe).not.toHaveBeenCalled();
  });

  it('右键收起已有结果，消息重新挂载后仍可展开原文字', async () => {
    state.model = '';
    render({ stored: '已有文字' });
    expect(transcript()?.textContent).toBe('已有文字');
    act(() =>
      transcript()!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      ),
    );
    expect(document.querySelector('[aria-label="转文字结果操作"]')).not.toBeNull();
    expect(document.querySelector('.message-context-menu')).toBeNull();
    click('收起');
    await settle();
    expect(transcript()).toBeNull();
    act(() => root.render(null));
    render({ stored: '已有文字' });
    expect(transcript()).toBeNull();
    click('展开转文字结果');
    await settle();
    expect(transcript()?.textContent).toBe('已有文字');
    expect(state.transcribe).not.toHaveBeenCalled();
  });

  it('设置页使用独立自动开关保存偏好，并沿用设置和菜单样式', async () => {
    expect(
      resolveSettingsTarget({ section: 'chat-messages', settingId: 'auto-transcribe-voice' }),
    ).toMatchObject({ section: 'message-content', item: '语音消息自动转文字' });
    expect(settingsGroupFor('message-content').label).toBe('外观');
    act(() =>
      root.render(
        h(
          QueryClientProvider,
          { client: cache },
          h('main', null, h('h2', null, '消息显示'), h(VoiceAutoTranscribeSetting), h(Chat)),
        ),
      ),
    );
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => toggle.click());
    expect(state.setAutomatic).toHaveBeenCalledWith({ enabled: true });
    expect(state.invalidate).toHaveBeenCalledOnce();
    rightClick();
    const output = process.env.WEQ_VOICE_UI_ARTIFACTS;
    if (output) {
      mkdirSync(output, { recursive: true });
      const styles = [
        'styles/index.css',
        'styles/settings-resources.css',
        'styles/settings-controls.css',
        'styles/workspace-surfaces.css',
        'im-template/styles/emoji.css',
        'im-template/styles/chat.css',
      ]
        .map((file) => `<link rel="stylesheet" href="/@fs${resolve('src/renderer/src', file)}">`)
        .join('');
      writeFileSync(
        resolve(output, 'voice-settings.html'),
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${styles}<style>body{margin:0;padding:16px;background:var(--weq-chat-bg);color:var(--foreground)}main{max-width:620px}.message-context-menu{left:32px!important;top:380px!important}.qq-voice-wrap{margin-top:24px}</style><body>${document.body.innerHTML}</body></html>`,
      );
    }
  });
  it('右键转换后原气泡显示结果，手动入口共用正在处理的状态', async () => {
    let finish!: (value: { success: boolean; text: string }) => void;
    state.transcribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render();
    rightClick();
    click('转换为文字');
    await settle();
    expect(state.transcribe).toHaveBeenCalledOnce();
    expect(
      document.querySelector<HTMLButtonElement>('button[title="取消语音转写"]')!.disabled,
    ).toBe(false);
    rightClick();
    expect(
      document
        .querySelector<HTMLButtonElement>('.message-context-menu button[title="取消语音转写"]')!
        .getAttribute('aria-disabled'),
    ).not.toBe('true');
    await act(async () => finish({ success: true, text: '识别完成' }));
    await settle();
    expect(transcript()?.textContent).toBe('识别完成');
    expect(document.querySelector('button[title="转换为文字"]')).toBeNull();
    expect(state.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        msgId: '42',
        expectedAccountUin: '10001',
        expectedAccountConfigId: 'fixture',
      }),
    );
  });

  it('点击取消语音转写会调用 cancelTranscribe 并回到可重试态', async () => {
    state.cancelTranscribe.mockClear();
    let finish!: (value: { success: boolean; text: string }) => void;
    state.transcribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render();
    rightClick();
    click('转换为文字');
    await settle();
    const cancelBtn = document.querySelector<HTMLButtonElement>('button[title="取消语音转写"]');
    expect(cancelBtn).not.toBeNull();
    await act(async () => cancelBtn!.click());
    await settle();
    expect(state.cancelTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: expect.any(String) }),
    );
    expect(document.querySelector('button[title="转文字"]')).not.toBeNull();
    expect(transcript()).toBeNull();
    await act(async () => finish({ success: true, text: '迟到结果' }));
    await settle();
    expect(transcript()).toBeNull();
  });

  it('未安装模型时仍可通过已就绪的 QQ 手动与自动转写语音', async () => {
    state.model = '';
    state.voiceOnlineAvailable = true;
    await render();
    expect(host.querySelector('.qq-voice-transcribe-btn')).toBeNull();
    const button = host.querySelector<HTMLButtonElement>(
      '.weq-msg-hover-bar button[title="转文字"]',
    );
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    await settle();
    expect(state.transcribe).toHaveBeenCalledWith(expect.objectContaining({ automatic: false }));

    state.transcribe.mockClear();
    state.automatic = true;
    render({ identity: 'auto-online.silk' });
    act(() => state.intersection?.([{ isIntersecting: true }]));
    await settle();
    expect(state.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'auto-online.silk', automatic: true }),
    );
  });

  it('省流量模式下无本地模型时不空跑在线自动转写，手动触发与退出省流量后恢复自动转写均正常', async () => {
    state.model = '';
    state.voiceOnlineAvailable = true;
    state.automatic = true;
    useDataSaver.setState({ host: networkCost(true, true, 'system'), status: null, enabled: true });

    render({ identity: 'saver-online.silk' });
    act(() => state.intersection?.([{ isIntersecting: true }]));
    await settle();
    expect(state.transcribe).not.toHaveBeenCalled();
    expect(transcript()).toBeNull();

    // 手动触发不受省流量限制
    const button = host.querySelector<HTMLButtonElement>(
      '.weq-msg-hover-bar button[title="转文字"]',
    );
    expect(button).not.toBeNull();
    await act(async () => button?.click());
    await settle();
    expect(state.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'saver-online.silk', automatic: false }),
    );
    expect(transcript()?.textContent).toBe('合成语音文字');

    // 新语音在省流量期间不发请求，退出省流量后自动补转
    state.transcribe.mockClear();
    render({ identity: 'saver-resume.silk' });
    act(() => state.intersection?.([{ isIntersecting: true }]));
    await settle();
    expect(state.transcribe).not.toHaveBeenCalled();
    expect(transcript()).toBeNull();

    act(() => {
      useDataSaver.setState({
        host: networkCost(false, false, 'system'),
        status: null,
        enabled: false,
      });
    });
    await settle();
    expect(state.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'saver-resume.silk', automatic: true }),
    );
    expect(transcript()?.textContent).toBe('合成语音文字');

    // 有本地模型时省流量仍允许尝试离线自动识别
    state.transcribe.mockClear();
    state.model = 'synthetic-model';
    act(() => {
      useDataSaver.setState({
        host: networkCost(true, true, 'system'),
        status: null,
        enabled: true,
      });
    });
    render({ identity: 'saver-local.silk' });
    act(() => state.intersection?.([{ isIntersecting: true }]));
    await settle();
    expect(state.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'saver-local.silk', automatic: true }),
    );
  });

  it('默认不自动转换，开启后只转换进入视野且没有文字的语音', async () => {
    render();
    act(() => state.intersection?.([{ isIntersecting: true }]));
    await settle();
    expect(state.transcribe).not.toHaveBeenCalled();
    state.automatic = true;
    render();
    await settle();
    expect(state.transcribe).toHaveBeenCalledOnce();
    render({ identity: 'another.silk', stored: '已有文字' });
    await settle();
    expect(transcript()?.textContent).toBe('已有文字');
    expect(state.transcribe).toHaveBeenCalledOnce();
  });

  it('视野外不自动转换，没有模型的右键入口明确禁用', async () => {
    state.automatic = true;
    render();
    await settle();
    expect(state.transcribe).not.toHaveBeenCalled();
    state.model = '';
    render();
    rightClick();
    expect(
      document
        .querySelector<HTMLButtonElement>('button[title="需要 QQ 在线或可用的本地语音模型"]')!
        .getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('迟到的自动转写让位给合成原文，用户可从菜单重新转写', async () => {
    state.automatic = true;
    state.transcribe.mockResolvedValueOnce({ success: true, text: '自动结果' });
    render();
    act(() => state.intersection?.([{ isIntersecting: true }]));
    await settle();
    render({ stored: '合成原文' });
    expect(transcript()?.textContent).toBe('合成原文');
    rightClick();
    click('重新转文字');
    await settle();
    expect(state.transcribe).toHaveBeenLastCalledWith(
      expect.objectContaining({ automatic: false }),
    );
    expect(transcript()?.textContent).toBe('合成语音文字');
  });

  it.each(['response', 'exception'])(
    '%s 失败不自动循环重试，气泡允许手动重试，空成功结果也不重复转换',
    async (failure) => {
      state.automatic = true;
      if (failure === 'exception') state.transcribe.mockRejectedValueOnce(new Error('合成失败'));
      else state.transcribe.mockResolvedValueOnce({ success: false, error: '合成失败' });
      state.transcribe.mockResolvedValue({ success: true, text: '' });
      render();
      act(() => state.intersection?.([{ isIntersecting: true }]));
      await settle();
      expect(transcript()?.textContent).toContain('合成失败');
      expect(document.querySelector('button[title="重试转文字"]')).not.toBeNull();
      act(() => state.intersection?.([{ isIntersecting: false }]));
      act(() => state.intersection?.([{ isIntersecting: true }]));
      await settle();
      expect(state.transcribe).toHaveBeenCalledOnce();
      click('重试转文字');
      await settle();
      expect(state.transcribe).toHaveBeenCalledTimes(2);
      expect(transcript()?.textContent).toBe('（未识别到内容）');
      render();
      await settle();
      expect(state.transcribe).toHaveBeenCalledTimes(2);
    },
  );

  it('自动转文字过程中在下方结果气泡显示进度与取消，旁侧不渲染按钮', async () => {
    let finish: ((value: { success: boolean; text: string }) => void) | undefined;
    state.automatic = true;
    state.transcribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    try {
      render({ identity: 'auto-busy.silk' });
      act(() => state.intersection?.([{ isIntersecting: true }]));
      await settle();
      expect(transcript()?.textContent).toContain('正在转文字…');
      expect(host.querySelector('.weq-msg-hover-bar button[title="转文字"]')).toBeNull();
      expect(document.querySelector('button[title="取消语音转写"]')).not.toBeNull();
      await act(async () => finish?.({ success: true, text: '自动完成' }));
      finish = undefined;
      await settle();
      expect(transcript()?.textContent).toBe('自动完成');
      expect(host.querySelector('.weq-msg-hover-bar button[title="转文字"]')).toBeNull();
    } finally {
      finish?.({ success: true, text: '清理队列' });
    }
  });

  it('语音转文字以纯图标并入消息悬停工具栏，不再渲染独立按钮，且支持工具栏开关与旧偏好兼容', async () => {
    expect(preferenceDefaults.showMessageHoverActions).toBe(true);
    expect(() => validatePreferencePatch({ showMessageHoverActions: false })).not.toThrow();
    expect(() => validatePreferencePatch({ showMessageHoverActions: 'yes' })).toThrow();
    expect(() => validatePreferencePatch({ voiceTranscribeButtonMode: 'hover' })).not.toThrow();
    expect(
      resolveSettingsTarget({ section: 'chat-messages', settingId: 'message-hover-actions' }),
    ).toMatchObject({ section: 'message-content', item: '消息悬停工具栏' });
    expect(
      resolveSettingsTarget({ section: 'message-content', settingId: 'voice-transcribe-button' }),
    ).toMatchObject({
      section: 'message-content',
      settingId: 'message-hover-actions',
      item: '消息悬停工具栏',
    });

    const voiceMessage: Message = {
      ...message,
      qqElements: [{ type: 'ptt', data: { fileName: 'toolbar-voice.silk', pttDuration: 5 } }],
    };
    const renderBubble = (
      withToolbar: boolean,
      overrides?: { optimistic?: Message['optimistic']; selectionMode?: boolean },
    ) =>
      act(() =>
        root.render(
          h(
            QueryClientProvider,
            { client: cache },
            h(MessageBubble, {
              conversation: testConversation,
              message: overrides?.optimistic
                ? { ...voiceMessage, optimistic: overrides.optimistic }
                : voiceMessage,
              sender: testConversation.otherUser,
              senderName: testConversation.otherUser.displayName,
              senderSeed: testConversation.otherUser.id,
              mine: false,
              active: false,
              selectionMode: overrides?.selectionMode ?? false,
              onContextMenu: () => {},
              onQuickReply: withToolbar ? () => {} : undefined,
              onQuickCopy: withToolbar ? () => {} : undefined,
              onQuickMore: withToolbar ? () => {} : undefined,
              renderers: [
                {
                  id: 'qq-elements',
                  match: () => true,
                  render: () =>
                    h(
                      'div',
                      { className: 'message-content qq-message-inline qq-voice-only' },
                      h(QqVoice, {
                        data: { fileName: 'toolbar-voice.silk', pttDuration: 5 },
                        sendTimeMs: Date.parse(message.createdAt),
                        msgId: message.msgId,
                        useMessageSideSlot: true,
                      }),
                    ),
                },
              ],
            }),
          ),
        ),
      );

    renderBubble(true);
    expect(host.querySelector('.qq-voice-transcribe-btn')).toBeNull();
    const toolbar = host.querySelector<HTMLElement>('.weq-msg-hover-bar');
    expect(toolbar).not.toBeNull();
    const transcribeBtn = toolbar!.querySelector<HTMLButtonElement>(
      'button.weq-msg-hover-btn[title="转文字"]',
    );
    expect(transcribeBtn).not.toBeNull();
    // 纯图标按钮，不渲染文字文案，并排在「更多」按钮前
    expect(transcribeBtn!.textContent).toBe('');
    expect(transcribeBtn!.querySelector('svg')).not.toBeNull();
    const buttons = Array.from(
      toolbar!.querySelectorAll<HTMLButtonElement>('button.weq-msg-hover-btn'),
    );
    expect(buttons.map((btn) => btn.title)).toEqual(['引用', '复制', '转文字', '更多']);

    await act(async () => transcribeBtn!.click());
    await settle();
    expect(state.transcribe).toHaveBeenCalledOnce();
    expect(transcript()?.textContent).toBe('合成语音文字');
    expect(toolbar!.querySelector('button[title="转文字"]')).toBeNull();

    // 收起结果后工具栏纯图标按钮切换为「展开转文字结果」
    act(() =>
      transcript()!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      ),
    );
    click('收起');
    await settle();
    expect(transcript()).toBeNull();
    const expandBtn = host.querySelector<HTMLButtonElement>(
      '.weq-msg-hover-bar button.weq-msg-hover-btn[title="展开转文字结果"]',
    );
    expect(expandBtn).not.toBeNull();
    expect(expandBtn!.textContent).toBe('');

    // 关闭消息悬停工具栏后再重新打开，能正确隐藏且重新注册回工具栏，不渲染独立按钮
    renderBubble(false);
    expect(host.querySelector('.weq-msg-hover-bar')).toBeNull();
    expect(host.querySelector('.qq-voice-transcribe-btn')).toBeNull();

    // 发送中隐藏语音转文字按钮、多选态隐藏整个工具栏
    renderBubble(true, { optimistic: 'sending' });
    expect(host.querySelector('.weq-msg-hover-bar button[title="展开转文字结果"]')).toBeNull();
    renderBubble(true, { selectionMode: true });
    expect(host.querySelector('.weq-msg-hover-bar')).toBeNull();

    renderBubble(true);
    const expandBtnAgain = host.querySelector<HTMLButtonElement>(
      '.weq-msg-hover-bar button.weq-msg-hover-btn[title="展开转文字结果"]',
    );
    expect(expandBtnAgain).not.toBeNull();
    await act(async () => expandBtnAgain!.click());
    await settle();
    expect(transcript()?.textContent).toBe('合成语音文字');
    expect(state.transcribe).toHaveBeenCalledOnce();
  });

  it('识别队列串行执行，取消排队项目不妨碍后续转换', async () => {
    const signal = new AbortController();
    let finish!: () => void;
    const first = queueVoiceTranscription(
      signal.signal,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await Promise.resolve();
    const cancelled = new AbortController();
    const run = vi.fn(async () => 'second');
    const second = queueVoiceTranscription(cancelled.signal, run);
    const rejected = expect(second).rejects.toThrow();
    cancelled.abort();
    expect(run).not.toHaveBeenCalled();
    finish();
    await first;
    await rejected;
    expect(run).not.toHaveBeenCalled();
    await expect(queueVoiceTranscription(signal.signal, run)).resolves.toBe('second');
  });
});
