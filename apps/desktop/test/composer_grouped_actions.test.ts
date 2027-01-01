import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { ConversationActionsMenu } from '../src/renderer/src/components/ConversationActionsMenu';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { createTemplateDemoData } from './support/templateDemoData';
import {
  attachmentToElement,
  createAttachment,
} from '../src/renderer/src/im-template/template/composerMedia';
import { composerTextToElements } from '../src/renderer/src/im-template/template/draftElements';

const dressState = vi.hoisted(() => ({ dressTools: false }));

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) => {
        const name = String(key);
        if (name === 'useQuery') {
          if (path.join('.') === 'bootstrap.getDevelopmentFeatures')
            return () => ({
              data: { dressTools: dressState.dressTools, dressToolsCanEnable: false },
              isLoading: false,
            });
          if (path.join('.') === 'account.sysEmoji.randomFaces')
            return () => ({
              data: {
                items: [
                  {
                    faceId: 358,
                    desc: '/骰子',
                    packId: 'pack',
                    stickerId: 'sticker',
                    stickerType: 1,
                    innerIds: ['1', '2', '3'],
                  },
                ],
              },
              isLoading: false,
            });
          return () => ({ data: undefined, isLoading: false });
        }
        if (name === 'useMutation') return () => ({ mutate: vi.fn() });
        if (name === 'catalog') {
          return {
            useQuery: () => ({
              data: {
                faces: [
                  {
                    key: 'synthetic',
                    label: '合成表情',
                    unicode: false,
                    items: [{ id: '14', desc: '合成微笑', unicode: false, glyph: '' }],
                  },
                ],
              },
            }),
          };
        }
        return proxy([...path, name]);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  dressState.dressTools = false;
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(
  group = false,
  draft = '',
  conversationOverride?: Parameters<typeof ChatPane>[0]['conversation'],
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const demo = createTemplateDemoData();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onBack = vi.fn();
  const send = vi.fn(async (_body: string) => {});
  const sendFlashPhoto = vi.fn(async () => {});
  const sendBubbleVideo = vi.fn(async () => {});
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  await act(async () =>
    root.render(
      h(ChatPane, {
        user: demo.user,
        conversation:
          conversationOverride ??
          demo.conversations.find((row) => row.type === (group ? 'group' : 'direct'))!,
        messages: [],
        draft,
        loading: false,
        onDraftChange: vi.fn(),
        onDraftClear: vi.fn(),
        onBack,
        onSend: send,
        onSendFlashPhoto: sendFlashPhoto,
        onSendBubbleVideo: sendBubbleVideo,
        onStartCall: vi.fn(),
        ...{ onSendWindowShake: vi.fn(async () => {}) },
      }),
    ),
  );
  return { host, onBack, send, sendFlashPhoto, sendBubbleVideo };
}

function clickTitle(host: ParentNode, title: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (row) => row.title === title,
  );
  expect(button, title).toBeDefined();
  act(() => button!.click());
}

function voiceModes(host: ParentNode) {
  return [...host.querySelectorAll<HTMLButtonElement>('[aria-label="语音方式"] button')];
}

function choose(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (row) => row.textContent === label,
  );
  expect(button, label).toBeDefined();
  act(() => button!.click());
}

it('输入框工具栏共用桌面端按钮列表，普通模式隐藏个性字体，开启后显示字号特效并可再次收起位置', async () => {
  const normal = await mount(true);
  const normalToolbar = normal.host.querySelector('.composer-tools')!;
  expect([...normalToolbar.querySelectorAll('button')].map((button) => button.title)).toEqual([
    '表情',
    '红包 / 礼物',
    '通话',
    '语音',
    '发送图片或文件',
    '推荐好友或群',
    '位置',
    '元素编辑模式',
  ]);

  dressState.dressTools = true;
  const { host } = await mount(true);
  const toolbar = host.querySelector('.composer-tools')!;
  expect([...toolbar.querySelectorAll('button')].map((button) => button.title)).toEqual([
    '表情',
    '个性字体',
    '红包 / 礼物',
    '通话',
    '语音',
    '发送图片或文件',
    '推荐好友或群',
    '位置',
    '元素编辑模式',
  ]);
  expect(toolbar.querySelector('.composer-mobile-tool')).toBeNull();
  clickTitle(toolbar, '个性字体');
  expect(host.querySelector('[role="group"][aria-label="个性字体"]')).not.toBeNull();
  expect(
    [...host.querySelectorAll('[aria-label="字号特效"] button')].map((button) =>
      button.textContent?.trim(),
    ),
  ).toEqual(['大小字']);
  clickTitle(toolbar, '位置');
  expect(document.querySelector('[role="menu"][aria-label="位置"]')).not.toBeNull();
  clickTitle(toolbar, '位置');
  expect(document.querySelector('[role="menu"][aria-label="位置"]')).toBeNull();
});

it.each([
  [100, '70001', true],
  ['KCHATTYPETEMPC2CFROMGROUP', null, true],
  [99, null, true],
  [101, null, true],
  [undefined, '70001', true],
  ['KCHATTYPEC2C', '70001', false],
  [1, null, false],
] as const)(
  '私聊位置入口识别会话类型 %s 和来源群号 %s',
  async (chatType, tempSourceGroupCode, blocked) => {
    const direct = createTemplateDemoData().conversations.find((row) => row.type === 'direct')!;
    const { host } = await mount(false, '', { ...direct, chatType, tempSourceGroupCode });
    clickTitle(host, '位置');
    const menu = document.querySelector('[role="menu"][aria-label="位置"]')!;
    const [send, share] = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect(send!.disabled).toBe(blocked);
    expect(share!.disabled).toBe(blocked);
    if (blocked) {
      expect(share!.textContent).toContain('临时会话暂不支持');
      expect(share!.title).toContain('临时会话暂不支持共享位置');
      act(() => share!.click());
      expect(host.querySelector('.lbs-panel')).toBeNull();
      expect(send!.textContent).toContain('临时会话暂不支持');
      expect(send!.title).toContain('临时会话暂不支持发送位置卡片');
      act(() => send!.click());
      expect(host.querySelector('.location-card-panel')).toBeNull();
    } else expect(send!.textContent).toBe('发送位置');
  },
);

it('表情选择器上方的右键菜单点击及 Escape 不会穿透关闭选择器', async () => {
  const { host } = await mount();
  clickTitle(host, '表情');
  const menuHost = document.createElement('div');
  document.body.append(menuHost);
  const menuRoot = createRoot(menuHost);
  cleanups.push(() => {
    act(() => menuRoot.unmount());
    menuHost.remove();
  });
  const action = vi.fn();
  const open = () =>
    act(() =>
      menuRoot.render(
        h(ConversationActionsMenu, {
          x: 20,
          y: 20,
          label: '收藏表情操作',
          onClose: () => menuRoot.render(null),
          actions: [{ label: '保存', icon: h('span'), action }],
        }),
      ),
    );
  open();
  const button = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  act(() => {
    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    button.click();
  });
  expect(action).toHaveBeenCalledOnce();
  expect(host.querySelector('[aria-label="表情面板"]')).not.toBeNull();
  open();
  act(() =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }),
    ),
  );
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(host.querySelector('[aria-label="表情面板"]')).not.toBeNull();
});

it.each([false, true])('私聊互动表情保留发送，不再提供窗口抖动；展开=%s', async (expanded) => {
  if (expanded) {
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), { matches: query === '(max-width: 760px)' }),
    );
  }
  const { host, send } = await mount(false, '未发送的文字');
  if (expanded)
    act(() => host.querySelector<HTMLButtonElement>('.mobile-composer-expand-button')!.click());
  const toolbar = host.querySelector(
    expanded ? '.mobile-composer-expanded-tools' : '.composer-tools',
  )!;
  expect(
    toolbar.querySelector('[title="弹射表情"], [title="互动表情"], [title="窗口抖动"]'),
  ).toBeNull();
  clickTitle(toolbar, '表情');
  expect(document.querySelector('[role="menuitem"]')).toBeNull();
  clickTitle(host.querySelector('[aria-label="表情面板"]')!, '表情');
  act(() =>
    host
      .querySelector('button[title="合成微笑"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  );
  expect(host.querySelector('.emoji-panel [aria-label="弹射表情"]')).not.toBeNull();
  expect(send).not.toHaveBeenCalled();
  clickTitle(host, '互动表情');
  expect(host.querySelector('[aria-label="互动表情"]')).not.toBeNull();
  expect(host.querySelector('[title="窗口抖动"]')).toBeNull();
  const panel = host.querySelector('[aria-label="互动表情"]')!;
  const submit = panel.querySelector<HTMLButtonElement>('button[title="发送戳一戳"]')!;
  expect(submit.disabled).toBe(false);
  await act(async () => submit.click());
  expect(send).toHaveBeenCalledOnce();
  expect(host.querySelector('[aria-label="表情面板"]')).toBeNull();
  expect(host.querySelector('.composer-editor')?.textContent).toBe('未发送的文字');
  expect(composerTextToElements(send.mock.calls[0]![0])).toEqual([
    expect.objectContaining({ kind: 'pokeEmoji' }),
  ]);
});

it('互动表情发送带结果的随机表情后提示随机结果可能无效', async () => {
  useToast.setState({ toasts: [], leaving: [] });
  const { host, send } = await mount();
  clickTitle(host, '表情');
  clickTitle(host, '互动表情');
  const panel = host.querySelector('[aria-label="互动表情"]')!;
  clickTitle(panel, '骰子');
  const submit = panel.querySelector<HTMLButtonElement>('button[title="发送随机表情"]')!;
  expect(submit.disabled).toBe(false);
  await act(async () => submit.click());
  expect(send).toHaveBeenCalledOnce();
  expect(composerTextToElements(send.mock.calls[0]![0])).toEqual([
    expect.objectContaining({
      kind: 'face',
      superSticker: expect.objectContaining({ resultId: '1' }),
    }),
  ]);
  expect(useToast.getState().toasts).toEqual([
    expect.objectContaining({
      tone: 'warning',
      title: '随机可能无效',
      summary: '新版本协议服务器端不再接受指定随机结果',
    }),
  ]);
  useToast.setState({ toasts: [], leaving: [] });
});

it('群聊语音按钮直接打开录音面板，文字转语音内联并保留 AI 声聊', async () => {
  const { host } = await mount(true);
  clickTitle(host, '表情');
  clickTitle(host, '互动表情');
  expect(host.querySelector('[title="窗口抖动"]')).toBeNull();
  clickTitle(host, '语音');
  expect(document.querySelector('[role="menuitem"]')).toBeNull();
  expect(host.querySelector('.composer > .voice-panel')).not.toBeNull();
  const [record, tts, ai] = voiceModes(host);
  expect(record?.getAttribute('aria-pressed')).toBe('true');
  act(() => tts.click());
  expect(tts.getAttribute('aria-pressed')).toBe('true');
  expect(host.querySelector('.voice-panel [aria-label="合成文字"]')).not.toBeNull();
  expect(host.querySelector('.ai-voice-controls')).toBeNull();
  act(() => ai.click());
  expect(ai.getAttribute('aria-pressed')).toBe('true');
  expect(host.querySelector('.ai-voice-controls')).not.toBeNull();
});

it('私聊的录音和文字转语音直接共用输入框，不提供群 AI 声聊', async () => {
  const { host } = await mount();
  clickTitle(host, '语音');
  expect(host.querySelector('[aria-label="点击录音"]')).not.toBeNull();
  const modes = voiceModes(host);
  expect(modes.map((button) => button.textContent?.trim())).toEqual(['录音', 'TTS']);
  act(() => modes[1]!.click());
  expect(host.querySelector('.voice-panel [aria-label="合成文字"]')).not.toBeNull();
  act(() => modes[0]!.click());
  expect(host.querySelector('[aria-label="点击录音"]')).not.toBeNull();
});

it('请求麦克风时锁定语音方式，收起再打开仍保留同一次录音请求', async () => {
  const { host } = await mount();
  const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  clickTitle(host, '语音');
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="点击录音"]')!.click());
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(voiceModes(host).map((button) => button.disabled)).toEqual([true, true]);
  clickTitle(host, '语音');
  expect(host.querySelector('.voice-panel')).toBeNull();
  clickTitle(host, '语音');
  expect(host.querySelector('.voice-panel [aria-label="结束录音"]')).not.toBeNull();
  expect(getUserMedia).toHaveBeenCalledOnce();
});

it('发送图片或文件提供七个选项，图片选择发送文件后仍生成文件消息', async () => {
  const { host, send } = await mount();
  clickTitle(host, '发送图片或文件');
  expect([...document.querySelectorAll('[role="menuitem"]')].map((row) => row.textContent)).toEqual(
    ['发送图片', '发送视频', '发送文件', '闪照', '泡泡消息', 'QQ闪传', '闪传文件夹'],
  );
  const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]:not([accept])')!;
  const picker = vi.spyOn(fileInput, 'click');
  choose('发送文件');
  expect(picker).toHaveBeenCalledOnce();
  const image = new File(['fixture'], 'fixture.png', { type: 'image/png' });
  Object.defineProperty(fileInput, 'files', { configurable: true, value: [image] });
  await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })));
  expect(host.querySelector('.composer-token-image')).toBeNull();
  await sendWithEnter(host);
  expect(send).toHaveBeenCalledOnce();
  expect(composerTextToElements(send.mock.calls[0]![0])).toEqual([
    expect.objectContaining({ kind: 'file', fileName: 'fixture.png' }),
  ]);
});

it('设备会话隐藏不支持的媒体模式，选择或粘贴视频统一生成文件消息', async () => {
  const demo = createTemplateDemoData();
  const direct = demo.conversations.find((row) => row.type === 'direct')!;
  const deviceConversation = {
    ...direct,
    id: 'u_Wcc5rknRRqRO8y5gxMD6sA',
    chatType: 8,
    otherUser: { ...direct.otherUser, id: 'u_Wcc5rknRRqRO8y5gxMD6sA', displayName: '我的手机' },
  };
  const { host, send } = await mount(false, '', deviceConversation);
  clickTitle(host, '发送图片或文件');
  expect([...document.querySelectorAll('[role="menuitem"]')].map((row) => row.textContent)).toEqual(
    ['发送视频', '发送图片', '发送文件'],
  );
  const videoInput = host.querySelector<HTMLInputElement>(
    'input[type="file"][accept="video/*"][multiple]',
  )!;
  const picker = vi.spyOn(videoInput, 'click');
  choose('发送视频');
  expect(picker).toHaveBeenCalledOnce();
  const clip = new File(['fake-video'], 'clip.mp4', { type: 'video/mp4' });
  Object.defineProperty(videoInput, 'files', { configurable: true, value: [clip] });
  await act(async () => videoInput.dispatchEvent(new Event('change', { bubbles: true })));
  await sendWithEnter(host);
  expect(send).toHaveBeenCalledOnce();
  expect(composerTextToElements(send.mock.calls[0]![0])).toEqual([
    expect.objectContaining({ kind: 'file', fileName: 'clip.mp4' }),
  ]);
});

async function sendWithEnter(host: HTMLElement) {
  await act(async () => new Promise(requestAnimationFrame));
  const editor = host.querySelector('[aria-label="消息"]')!;
  expect(document.activeElement).toBe(editor);
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

it.each([
  ['闪照', 'image/png', 'fixture.png', 'sendFlashPhoto'],
  ['泡泡消息', 'video/mp4', 'fixture.mp4', 'sendBubbleVideo'],
] as const)('选择%s后按回车才发送，保留文字草稿', async (label, type, name, callback) => {
  const chat = await mount(false, '保留草稿');
  const { host, send } = chat;
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click');
  clickTitle(host, '发送图片或文件');
  choose(label);
  const input = picker.mock.contexts[0] as HTMLInputElement;
  const file = new File(['fixture'], name, { type });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
  expect(host.querySelector('[aria-label="待发送附件 1 项"]')?.textContent).toContain(label);
  expect(chat[callback]).not.toHaveBeenCalled();
  await sendWithEnter(host);
  expect(chat[callback]).toHaveBeenCalledWith(expect.anything(), { file, name });
  expect(send).not.toHaveBeenCalled();
  expect(host.querySelector('[aria-label="消息"]')?.textContent).toBe('保留草稿');
});

it.each(['image/png', 'video/mp4'])('强制文件发送不读取媒体预览：%s', async (type) => {
  const createUrl = vi.spyOn(URL, 'createObjectURL');
  const file = new File(['fixture'], 'fixture.bin', { type });
  const attachment = await createAttachment(file, 'file');
  expect(attachment.kind).toBe('file');
  expect(attachment.url).toBeNull();
  expect(attachmentToElement(attachment)).toMatchObject({ kind: 'file', fileName: file.name });
  expect(createUrl).not.toHaveBeenCalled();
});

it('打开位置共享、位置卡片、推荐好友或红包浮层时隐藏收起输入框按钮并抬升输入区层级', async () => {
  const { host } = await mount(true);
  const composer = () => host.querySelector('.composer');
  const toggle = () => host.querySelector('.composer-toggle');

  expect(toggle()).not.toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(false);

  const pressEscape = () =>
    act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

  // 1. 位置共享面板
  clickTitle(host, '位置');
  choose('共享位置');
  await act(async () => {});
  expect(toggle()).toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(true);
  await pressEscape();
  expect(toggle()).not.toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(false);

  // 2. 位置卡片面板
  clickTitle(host, '位置');
  choose('发送位置');
  await act(async () => {});
  expect(toggle()).toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(true);
  await pressEscape();
  expect(toggle()).not.toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(false);

  // 3. 推荐好友或群面板
  clickTitle(host, '推荐好友或群');
  await act(async () => {});
  expect(toggle()).toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(true);
  await pressEscape();
  expect(toggle()).not.toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(false);

  // 4. 红包面板
  clickTitle(host, '红包 / 礼物');
  choose('红包');
  await act(async () => {});
  expect(toggle()).toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(true);
  await pressEscape();
  expect(toggle()).not.toBeNull();
  expect(composer()?.classList.contains('has-overlay')).toBe(false);
});

it('会话内按 Esc 先收起工具面板，无子面板时输入框聚焦或失焦均直接关闭当前会话，外部输入框不误关', async () => {
  const { host, onBack } = await mount(true, '保留草稿');
  const dispatchEscape = async (target: EventTarget) => {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
  };

  // 打开红包面板后按 Esc：只关面板，不关会话。
  clickTitle(host, '红包 / 礼物');
  choose('红包');
  await act(async () => {});
  await dispatchEscape(document);
  expect(onBack).not.toHaveBeenCalled();

  // 外部搜索框聚焦时按 Esc：不关会话。
  const externalInput = document.createElement('input');
  document.body.append(externalInput);
  cleanups.push(() => externalInput.remove());
  act(() => externalInput.focus());
  await dispatchEscape(externalInput);
  expect(onBack).not.toHaveBeenCalled();

  // 聊天输入框聚焦时按 Esc：直接关闭当前会话。
  const editor = host.querySelector<HTMLElement>('.composer-editor')!;
  expect(editor).not.toBeNull();
  act(() => editor.focus());
  await dispatchEscape(editor);
  expect(onBack).toHaveBeenCalledTimes(1);

  // 失焦到空白处按 Esc：同样直接关闭当前会话。
  act(() => editor.blur());
  await dispatchEscape(document.body);
  expect(onBack).toHaveBeenCalledTimes(2);
});
