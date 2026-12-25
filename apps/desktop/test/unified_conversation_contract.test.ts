import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficialConversationPane } from '../src/renderer/src/components/OfficialConversationPane';
import { ReadonlyConversationPane } from '../src/renderer/src/components/ReadonlyConversationPane';
import { AssistantPanel } from '../src/renderer/src/views/agentlab/AssistantPanel';
import { applyAssistantStep } from '../src/renderer/src/views/agentlab/assistantTranscript';
import { ContentSelectionProvider } from '../src/renderer/src/state/contentSelection';
import { PageSnapshots } from '../src/renderer/src/components/PageSnapshots';
import { DialogHost } from '../src/renderer/src/components/Dialog';
import { requests } from './browser/unified-conversation.stub';
import { conversationExportSelection } from '../src/renderer/src/lib/conversationActions';
import { conversationBatchTargets } from '../src/shared/content_selection';
import { feedConversationRow } from '../src/renderer/src/lib/conversationDirectoryRows';
import { ConversationDirectoryContext } from '../src/renderer/src/lib/conversationDirectory';
import { createTemplateDemoData } from './support/templateDemoData';
import { acceptAccountState, bindAccountState } from '../src/renderer/src/lib/clientPreferences';

vi.mock('../src/renderer/src/trpc/client', () => import('./browser/unified-conversation.stub'));
afterEach(() => vi.unstubAllGlobals());

it('公众号目录仍有未读时，打开会话会提交零序号消息的阅读位置', async () => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { user } = createTemplateDemoData();
  const binding = {
    expectedAccountUin: user.identityValue,
    expectedAccountConfigId: 'fixture',
  };
  const peerUid = 'u_mail_fixture';
  const key = `official:${peerUid}`;
  const position = '0:1794528006:6';
  const conversation = feedConversationRow(
    {
      id: peerUid,
      name: 'QQ邮箱提醒',
      sendTime: '1794528006',
      prompt: null,
      unreadCount: 1,
      directoryRead: { key, position },
    },
    'official',
  );
  if (conversation.type !== 'direct') throw new Error('需要公众号会话');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  requests.length = 0;
  bindAccountState(binding);
  acceptAccountState({ revision: 1, values: {}, records: { reads: { [key]: position } } }, binding);
  try {
    await act(async () =>
      root.render(
        h(
          ContentSelectionProvider,
          null,
          h(ReadonlyConversationPane, {
            user,
            conversation,
            target: { kind: 'official', peerUid },
            onBack() {},
          }),
        ),
      ),
    );
    expect(requests.find((request) => request.name === 'accountPatch')?.input).toMatchObject({
      ...binding,
      namespace: 'reads',
      values: { [key]: { position } },
    });
  } finally {
    await act(async () => root.unmount());
    bindAccountState(null);
    host.remove();
  }
});

it('助手控制器复用会话页，默认模型设置及会话覆盖独立保存', async () => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        h(
          PageSnapshots,
          { scope: 'assistant-unified-test' },
          h(
            ContentSelectionProvider,
            null,
            h(DialogHost),
            h(AssistantPanel, {
              sessionId: 'session',
              chatModels: [],
              onBack() {},
              onSessionCreated() {},
              workspaceTitle: '独立助手会话',
            }),
          ),
        ),
      ),
    );
    expect(host.querySelector('.chat-pane .chat-header')?.textContent).toContain('独立助手会话');
    const selfAvatar = host.querySelector<HTMLImageElement>('[data-message-id="user-1"] img');
    expect(selfAvatar).not.toBeNull();
    expect(new URL(selfAvatar!.src).searchParams.get('uin')).toBe('10000');
    expect(
      host.querySelector('[data-message-id="answer-1"] .message-avatar-wrap svg.lucide-sparkles'),
    ).not.toBeNull();
    expect(
      host.querySelector('.chat-pane .composer-editor[contenteditable="true"]'),
    ).not.toBeNull();
    expect(host.querySelector('.weq-agentlab-transcript')).toBeNull();
    expect(host.querySelector('.weq-asst-composer')).toBeNull();
    expect(host.querySelector('[aria-label="运行中发送方式"]')).toBeNull();
    const slider = host.querySelector<HTMLInputElement>('input[aria-label="本会话思考强度"]')!;
    const saves = () => requests.filter((call) => call.name === 'setAssistantSessionGeneration');
    const before = saves().length;
    slider.setPointerCapture = vi.fn();
    act(() => {
      slider.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0 }),
      );
    });
    const move = (level: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        slider,
        level,
      );
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    };
    act(() => move('0'));
    expect(slider.getAttribute('aria-valuetext')).toBe('跟随模型');
    act(() => move('1'));
    expect(slider.getAttribute('aria-valuetext')).toBe('minimal');
    act(() => move('2'));
    expect(saves()).toHaveLength(before);
    await act(async () => {
      slider.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    expect(saves()).toHaveLength(before + 1);
    expect(
      requests.findLast((call) => call.name === 'setAssistantSessionGeneration')?.input,
    ).toEqual({
      expectedAccountUin: '10000',
      expectedAccountConfigId: 'synthetic',
      sessionId: 'session',
      generation: { reasoningEffort: 'high' },
    });
    expect(requests.some((call) => call.name === 'setAssistantConfig')).toBe(false);
    expect(slider.getAttribute('aria-valuetext')).toBe('high');
    // 拖回首格「跟随模型」时清空单会话覆盖
    act(() => {
      slider.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0 }),
      );
      move('0');
    });
    await act(async () => {
      slider.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    expect(
      requests.findLast((call) => call.name === 'setAssistantSessionGeneration')?.input,
    ).toEqual({
      expectedAccountUin: '10000',
      expectedAccountConfigId: 'synthetic',
      sessionId: 'session',
      generation: { reasoningEffort: null },
    });
    expect(slider.getAttribute('aria-valuetext')).toBe('跟随模型');
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="助手设置"]')!.click(),
    );
    expect(document.querySelector('.weq-cvs-nav-item[aria-current="true"]')?.textContent).toBe(
      '模型设置',
    );
    const sending = document.querySelector<HTMLElement>(
      '[role="radiogroup"][aria-label="运行中默认发送方式"]',
    )!;
    expect(sending.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe(
      '下一步补充',
    );
    await act(async () => {
      [...sending.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
        .find((button) => button.textContent === '排队发送')!
        .click();
    });
    expect(
      requests.some(
        (call) =>
          call.name === 'setAssistantConfig' &&
          (call.input as { sendMode?: string }).sendMode === 'queue',
      ),
    ).toBe(true);
    await act(async () => document.querySelector<HTMLButtonElement>('.weq-cvs-close')!.click());
    const editor = host.querySelector<HTMLDivElement>('.composer-editor')!;
    await act(async () => {
      editor.textContent = '使用默认发送行为';
      editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.composer-send')!.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const sent = requests.findLast((call) => call.name === 'submitAssistantMessage');
    expect(sent).toBeDefined();
    expect(sent!.input).not.toHaveProperty('mode');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
it('已有助手会话缺少 API 时可以编辑草稿，尝试发送提示原因并保留内容', async () => {
  vi.stubGlobal('localStorage', new Storage());
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (apiBlockedReason?: string) =>
    act(async () =>
      root.render(
        h(
          ContentSelectionProvider,
          null,
          h(AssistantPanel, {
            sessionId: 'session',
            chatModels: [],
            apiBlockedReason,
            onBack() {},
            onSessionCreated() {},
          }),
        ),
      ),
    );
  try {
    const reason = '尚未配置 API';
    await render(reason);
    requests.length = 0;
    const editor = host.querySelector<HTMLDivElement>('.composer-editor')!;
    const send = host.querySelector<HTMLButtonElement>('.composer-send')!;
    expect(editor.getAttribute('contenteditable')).toBe('true');
    expect(send.disabled).toBe(true);
    await act(async () => {
      editor.textContent = '保留草稿';
      editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(host.querySelector('.composer-send-notice')?.textContent).toBe(reason);
    expect(editor.textContent).toBe('保留草稿');
    expect(requests.some((call) => call.name === 'submitAssistantMessage')).toBe(false);
    await render();
    expect(send.disabled).toBe(false);
    expect(editor.textContent).toBe('保留草稿');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('流式正文不复制历史步骤数组，也不修改原回合对象', () => {
  const turn = {
    id: 'm',
    role: 'assistant' as const,
    text: '',
    ts: 1,
    running: true,
    steps: [{ kind: 'thinking' as const, text: '已有步骤' }],
  };
  const next = applyAssistantStep(turn, { kind: 'text_delta', text: '第一段' });
  expect(next.steps).toBe(turn.steps);
  expect(turn).not.toHaveProperty('streamingText');
  const result = applyAssistantStep(next, {
    kind: 'tool_call',
    id: 'tool',
    name: 'read',
    args: {},
  });
  expect(result.steps).not.toBe(turn.steps);
  expect(turn.steps).toHaveLength(1);
});
it.each(['official', 'service'] as const)(
  '切回常规视图后仍显示 %s 会话的消息头像',
  async (kind) => {
    vi.stubGlobal('localStorage', new Storage());
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { user } = createTemplateDemoData();
    const avatarUrl = '/fixture/mail-avatar.png';
    const row = feedConversationRow(
      {
        id: kind === 'service' ? '77' : 'u_official',
        name: '邮件提醒',
        avatarUrl,
        sendTime: '1',
        prompt: null,
      },
      kind,
    );
    const views = {
      regular: [],
      groupAssistant: [],
      official: [],
      service: [],
      guild: [],
      hidden: [],
      deleted: [],
      clone: [],
      assistant: [],
      [kind]: [row],
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const noop = () => {};
    const render = (view: 'regular' | typeof kind) =>
      act(async () =>
        root.render(
          h(
            PageSnapshots,
            { scope: 'feed-avatar-test' },
            h(
              ContentSelectionProvider,
              null,
              h(
                ConversationDirectoryContext.Provider,
                {
                  value: {
                    view,
                    views,
                    rows: views[view],
                    virtual: [],
                    onVirtual: noop,
                    onCreate: noop,
                  },
                },
                h(OfficialConversationPane, {
                  user,
                  conversationId: row.id,
                  title: '邮件提醒',
                  onBack: noop,
                }),
              ),
            ),
          ),
        ),
      );
    try {
      await render(kind);
      expect(host.querySelector(`img[src="${avatarUrl}"]`)).not.toBeNull();
      await render('regular');
      expect(host.querySelector(`img[src="${avatarUrl}"]`)).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);
it.each(['official', 'service'] as const)('特殊来源 %s 的精确导出不退化为普通私聊目标', (kind) => {
  const conversation = feedConversationRow(
    { id: kind === 'service' ? '77' : 'u_official', name: '合成来源', sendTime: '1', prompt: null },
    kind,
  );
  const selection = conversationExportSelection(conversation)!;
  const targets = conversationBatchTargets({
    ...selection,
    scope: { type: 'items', ids: ['-2', '1'] },
  });
  expect(targets).toEqual([
    {
      id: conversation.id,
      name: '合成来源',
      kind,
      ownerId: kind === 'service' ? '77' : 'u_official',
      messageIds: ['-2', '1'],
    },
  ]);
});
