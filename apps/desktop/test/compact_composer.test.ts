import { act, createElement as h, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { Sparkles } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import {
  composerLayoutPreference,
  DEFAULT_COMPOSER_LAYOUT,
  normalizeComposerLayout,
  useComposerLayoutPreference,
} from '../src/renderer/src/lib/composerLayoutPreference';
import {
  compactDesktopChromePaddingY,
  compactDesktopEditorMaxHeight,
  compactDesktopEditorMaxLines,
  compactDesktopEditorMinHeight,
  compactDesktopMediaTrayHeight,
  compactDesktopQuoteSpace,
  composerPanelHeightMin,
  computeCompactEditorMetrics,
  resolveCompactDesktopComposerHeight,
  resolveCompactPrimaryAction,
} from '../src/renderer/src/im-template/template/composerLayout';
import { ComposerSendButton } from '../src/renderer/src/im-template/template/composerSendButton';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { stubNarrowViewport } from './support/narrowViewport';
import { createTemplateDemoData } from './support/templateDemoData';

const rpc = vi.hoisted(() => ({
  permissions: { role: 'member' as 'owner' | 'admin' | 'member', muteAll: false, muteUntil: 0 },
  uin: '',
}));

vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) => {
        const name = String(key);
        if (name === 'useQuery') {
          if (path.join('.') === 'account.groupPermissions') {
            return () => ({ data: rpc.permissions, isLoading: false, isFetching: false });
          }
          if (path.join('.') === 'account.getAccountConfig') {
            return () => ({
              data: { uin: rpc.uin, configId: 'fixture' },
              isLoading: false,
              isFetching: false,
            });
          }
          return () => ({ data: undefined, isLoading: false, isFetching: false });
        }
        if (name === 'useMutation') return () => ({ mutate: vi.fn(), mutateAsync: vi.fn() });
        return proxy([...path, name]);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

const cleanups: (() => void)[] = [];
let epochSeq = 0;

function setComposerLayoutPref(layout?: string) {
  epochSeq += 1;
  acceptPreferences(
    {
      epoch: `compact-composer-${epochSeq}`,
      revision: 1,
      values: (layout === undefined ? {} : { composerLayout: layout }) as never,
      records: {},
    },
    false,
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  rpc.permissions = { role: 'member', muteAll: false, muteUntil: 0 };
  rpc.uin = '';
  setComposerLayoutPref('classic');
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  setComposerLayoutPref('classic');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createHost() {
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  cleanups.push(() => {
    act(() => root.unmount());
    element.remove();
  });
  return { element, root };
}

describe('composerLayout 偏好读取与归一化', () => {
  it('非法值或缺失值回退 classic，仅 compact 生效', () => {
    expect(DEFAULT_COMPOSER_LAYOUT).toBe('classic');
    expect(normalizeComposerLayout(undefined)).toBe('classic');
    expect(normalizeComposerLayout(null)).toBe('classic');
    expect(normalizeComposerLayout('classic')).toBe('classic');
    expect(normalizeComposerLayout('unknown')).toBe('classic');
    expect(normalizeComposerLayout('compact')).toBe('compact');
  });

  it('composerLayoutPreference 与 useComposerLayoutPreference 响应式读取共享偏好', () => {
    const f = createHost();
    function Probe() {
      const value = useComposerLayoutPreference();
      return h('span', { 'data-testid': 'probe' }, value);
    }

    setComposerLayoutPref(undefined);
    expect(composerLayoutPreference()).toBe('classic');
    act(() => f.root.render(h(Probe)));
    expect(f.element.textContent).toBe('classic');

    act(() => setComposerLayoutPref('compact'));
    expect(composerLayoutPreference()).toBe('compact');
    expect(f.element.textContent).toBe('compact');

    act(() => setComposerLayoutPref('classic'));
    expect(composerLayoutPreference()).toBe('classic');
    expect(f.element.textContent).toBe('classic');
  });
});

describe('紧凑输入框高度与语音/发送切换纯函数', () => {
  it('computeCompactEditorMetrics 在桌面端单行静息 40px、多行平滑增高并限制在 6 行 / 148px 内', () => {
    const single = computeCompactEditorMetrics({
      contentHeight: 32,
      lineHeight: 22,
      paddingY: 18,
      maxLines: compactDesktopEditorMaxLines,
      minHeightFloor: compactDesktopEditorMinHeight,
      maxHeightCeiling: compactDesktopEditorMaxHeight,
    });
    expect(single).toEqual({ height: 40, long: false });

    const threeLines = computeCompactEditorMetrics({
      contentHeight: 84,
      lineHeight: 22,
      paddingY: 18,
      maxLines: compactDesktopEditorMaxLines,
      minHeightFloor: compactDesktopEditorMinHeight,
      maxHeightCeiling: compactDesktopEditorMaxHeight,
    });
    expect(threeLines).toEqual({ height: 84, long: false });

    const overflow = computeCompactEditorMetrics({
      contentHeight: 240,
      lineHeight: 22,
      paddingY: 18,
      maxLines: compactDesktopEditorMaxLines,
      minHeightFloor: compactDesktopEditorMinHeight,
      maxHeightCeiling: compactDesktopEditorMaxHeight,
    });
    expect(overflow).toEqual({ height: compactDesktopEditorMaxHeight, long: true });
  });

  it('computeCompactEditorMetrics 在移动端 4 行达到上限并触发 long 展开标记', () => {
    const short = computeCompactEditorMetrics({
      contentHeight: 64,
      lineHeight: 22.4,
      paddingY: 18,
      maxLines: 4,
      minHeightFloor: 42,
    });
    expect(short).toEqual({ height: 64, long: false });

    const long = computeCompactEditorMetrics({
      contentHeight: 112,
      lineHeight: 22.4,
      paddingY: 18,
      maxLines: 4,
      minHeightFloor: 42,
    });
    expect(long.height).toBe(108);
    expect(long.long).toBe(true);
  });

  it('computeCompactEditorMetrics 对非有限数值安全回退', () => {
    expect(
      computeCompactEditorMetrics({
        contentHeight: Number.NaN,
        lineHeight: 0,
        paddingY: -4,
        maxLines: 0,
        minHeightFloor: 40,
      }),
    ).toEqual({ height: 40, long: true });
  });

  it('resolveCompactDesktopComposerHeight 覆盖静息、多行、引用、附件、超级表情、语音、元素编辑与多选', () => {
    const base = {
      composerVisible: true,
      selectionMode: false,
      editorHeight: compactDesktopEditorMinHeight,
      paneHeight: 800,
      extensionsHeight: 0,
      hasQuote: false,
      hasMediaAttachments: false,
      hasSuperEmoji: false,
      voicePanelActive: false,
      elementModeActive: false,
    };

    expect(resolveCompactDesktopComposerHeight(base)).toBe(
      compactDesktopEditorMinHeight + compactDesktopChromePaddingY,
    );
    expect(resolveCompactDesktopComposerHeight({ ...base, editorHeight: 110 })).toBe(
      110 + compactDesktopChromePaddingY,
    );
    expect(resolveCompactDesktopComposerHeight({ ...base, editorHeight: 300 })).toBe(
      compactDesktopEditorMaxHeight + compactDesktopChromePaddingY,
    );
    expect(resolveCompactDesktopComposerHeight({ ...base, hasQuote: true })).toBe(
      compactDesktopEditorMinHeight + compactDesktopChromePaddingY + compactDesktopQuoteSpace,
    );
    expect(resolveCompactDesktopComposerHeight({ ...base, hasMediaAttachments: true })).toBe(
      compactDesktopEditorMinHeight + compactDesktopChromePaddingY + compactDesktopMediaTrayHeight,
    );
    expect(
      resolveCompactDesktopComposerHeight({
        ...base,
        hasMediaAttachments: true,
        hasQuote: true,
      }),
    ).toBe(
      compactDesktopEditorMinHeight +
        compactDesktopChromePaddingY +
        compactDesktopMediaTrayHeight +
        compactDesktopQuoteSpace,
    );
    expect(resolveCompactDesktopComposerHeight({ ...base, hasSuperEmoji: true })).toBe(
      composerPanelHeightMin,
    );
    expect(
      resolveCompactDesktopComposerHeight({ ...base, hasSuperEmoji: true, hasQuote: true }),
    ).toBe(composerPanelHeightMin + compactDesktopQuoteSpace);
    expect(resolveCompactDesktopComposerHeight({ ...base, voicePanelActive: true })).toBe(236);
    expect(
      resolveCompactDesktopComposerHeight({ ...base, voicePanelActive: true, hasQuote: true }),
    ).toBe(236 + compactDesktopQuoteSpace);
    expect(resolveCompactDesktopComposerHeight({ ...base, elementModeActive: true })).toBe(380);
    expect(resolveCompactDesktopComposerHeight({ ...base, extensionsHeight: 44 })).toBe(
      compactDesktopEditorMinHeight + compactDesktopChromePaddingY + 44,
    );
    expect(resolveCompactDesktopComposerHeight({ ...base, selectionMode: true })).toBe(64);
    expect(resolveCompactDesktopComposerHeight({ ...base, composerVisible: false })).toBe(0);
    // 窗口很矮时不超过窗高的 60%，但保留至少单行高度。
    expect(
      resolveCompactDesktopComposerHeight({ ...base, editorHeight: 148, paneHeight: 200 }),
    ).toBe(120);
  });

  it('resolveCompactPrimaryAction 精确区分空态语音与可发送/受限/禁言/发送中态', () => {
    expect(resolveCompactPrimaryAction({ hasSendableContent: false, voiceAllowed: true })).toBe(
      'voice',
    );
    expect(resolveCompactPrimaryAction({ hasSendableContent: true, voiceAllowed: true })).toBe(
      'send',
    );
    expect(resolveCompactPrimaryAction({ hasSendableContent: false, voiceAllowed: false })).toBe(
      'send',
    );
    expect(
      resolveCompactPrimaryAction({
        hasSendableContent: false,
        voiceAllowed: true,
        sending: true,
      }),
    ).toBe('send');
    expect(
      resolveCompactPrimaryAction({
        hasSendableContent: false,
        voiceAllowed: true,
        muted: true,
      }),
    ).toBe('send');
    expect(
      resolveCompactPrimaryAction({
        hasSendableContent: false,
        voiceAllowed: true,
        preparingMedia: true,
      }),
    ).toBe('send');
    expect(
      resolveCompactPrimaryAction({
        hasSendableContent: false,
        voiceAllowed: true,
        restoringDraftMedia: true,
      }),
    ).toBe('send');
  });
});

describe('ComposerSendButton compact 图标态', () => {
  it('正常态与发送中态只渲染图标，禁言态展示禁言文案并禁用', () => {
    const f = createHost();
    const onSend = vi.fn();
    const onContextMenu = vi.fn();
    act(() =>
      f.root.render(
        h(ComposerSendButton, {
          variant: 'compact',
          disabled: false,
          title: '发送',
          restriction: null,
          active: true,
          onSend,
          hasMenu: true,
          onContextMenu,
        }),
      ),
    );
    const button = f.element.querySelector<HTMLButtonElement>('button.composer-compact-send')!;
    expect(button).not.toBeNull();
    expect(button.textContent).toBe('');
    expect(button.querySelector('.lucide-send-horizontal')).not.toBeNull();
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    act(() => button.click());
    expect(onSend).toHaveBeenCalledOnce();
    act(() => button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    expect(onContextMenu).toHaveBeenCalledOnce();

    act(() =>
      f.root.render(
        h(ComposerSendButton, {
          variant: 'compact',
          disabled: false,
          title: '发送',
          restriction: null,
          active: true,
          sending: true,
          onSend,
        }),
      ),
    );
    expect(button.disabled).toBe(true);
    expect(button.querySelector('.composer-send-spin')).not.toBeNull();

    act(() =>
      f.root.render(
        h(ComposerSendButton, {
          variant: 'compact',
          disabled: false,
          title: '发送',
          restriction: { kind: 'all' },
          active: true,
          onSend,
        }),
      ),
    );
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('全员禁言');
    expect(button.getAttribute('data-muted')).toBe('all');
  });
});

async function mountChat(
  overrides: Partial<ComponentProps<typeof ChatPane>> = {},
  options: { group?: boolean; layout?: 'classic' | 'compact' } = {},
) {
  setComposerLayoutPref(options.layout ?? 'compact');
  const f = createHost();
  const demo = createTemplateDemoData();
  rpc.uin = demo.user.identityValue;
  const conversation =
    overrides.conversation ??
    demo.conversations.find((row) => row.type === (options.group ? 'group' : 'direct'))!;
  const props: ComponentProps<typeof ChatPane> = {
    user: demo.user,
    conversation,
    messages: [],
    draft: '',
    loading: false,
    onDraftChange: vi.fn(),
    onDraftClear: vi.fn(),
    onBack: vi.fn(),
    onSend: vi.fn(async () => {}),
    onStartCall: vi.fn(async () => {}),
    ...overrides,
  };
  const render = async (next: Partial<ComponentProps<typeof ChatPane>> = {}) => {
    Object.assign(props, next);
    await act(async () => f.root.render(h(ChatPane, props)));
  };
  await render();
  return { ...f, props, render };
}

describe('ChatPane 单行紧凑输入框集成验证', () => {
  it('classic 模式下保持现有桌面工具栏、拖拽条和完整发送按钮不变', async () => {
    const f = await mountChat({ draft: '' }, { layout: 'classic' });
    const pane = f.element.querySelector<HTMLElement>('.chat-pane')!;
    expect(pane.getAttribute('data-composer-layout')).toBe('classic');
    expect(f.element.querySelector('.composer-resize')).not.toBeNull();
    expect(f.element.querySelector('.composer-tools')).not.toBeNull();
    expect(f.element.querySelector('.compact-composer-attach')).toBeNull();
    expect(f.element.querySelector('.composer-send')?.textContent).toBe('发送');
  });

  it('桌面宽屏紧凑态隐藏拖拽条与顶栏，空输入显语音，输入后切发送图标并可还原', async () => {
    const f = await mountChat({ draft: '' }, { layout: 'compact' });
    const pane = f.element.querySelector<HTMLElement>('.chat-pane')!;
    expect(pane.getAttribute('data-composer-layout')).toBe('compact');
    expect(pane.style.getPropertyValue('--composer-height')).toBe('56px');
    expect(f.element.querySelector('.composer-resize')).toBeNull();
    expect(f.element.querySelector('.composer-tools')).toBeNull();

    // 左回形针、中编辑器、右表情 + 语音按钮
    expect(f.element.querySelector('.compact-composer-attach')).not.toBeNull();
    expect(f.element.querySelector('.composer-editor')).not.toBeNull();
    expect(f.element.querySelector('.compact-composer-emoji')).not.toBeNull();
    expect(f.element.querySelector('.compact-composer-voice')).not.toBeNull();
    expect(f.element.querySelector('.composer-compact-send')).toBeNull();

    // 输入文字 -> 自动切为紧凑发送图标
    const editor = f.element.querySelector<HTMLElement>('.composer-editor')!;
    await act(async () => {
      editor.textContent = '你好紧凑模式';
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    });
    expect(f.element.querySelector('.compact-composer-voice')).toBeNull();
    const sendBtn = f.element.querySelector<HTMLButtonElement>('.composer-compact-send')!;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn.disabled).toBe(false);
    expect(sendBtn.textContent).toBe('');

    // 清空文字 -> 切回语音图标
    await act(async () => {
      editor.textContent = '';
      editor.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }),
      );
    });
    expect(f.element.querySelector('.compact-composer-voice')).not.toBeNull();
    expect(f.element.querySelector('.composer-compact-send')).toBeNull();
  });

  it('受限源在紧凑态空输入时维持发送图标置灰，不展示语音入口', async () => {
    const demo = createTemplateDemoData();
    const direct = demo.conversations.find((row) => row.type === 'direct')!;
    const f = await mountChat(
      {
        conversation: { ...direct, generated: true },
        draft: '',
      },
      { layout: 'compact' },
    );
    expect(f.element.querySelector('.compact-composer-voice')).toBeNull();
    const sendBtn = f.element.querySelector<HTMLButtonElement>('.composer-compact-send')!;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn.disabled).toBe(true);
  });

  it('桌面宽屏点击回形针弹出整合菜单，包含内置工具与扩展注册工具，并支持元素编辑与语音返回', async () => {
    const customDesktopClick = vi.fn();
    const customPlusClick = vi.fn();
    const f = await mountChat(
      {
        draft: '',
        composerActions: {
          desktopToolbar: [
            {
              id: 'ext-desktop',
              label: '自定义桌面工具',
              icon: Sparkles,
              onClick: customDesktopClick,
            },
          ],
          plusPanel: [
            { id: 'ext-plus', label: '自定义扩展面板项', icon: Sparkles, onClick: customPlusClick },
          ],
        },
      },
      { layout: 'compact', group: true },
    );

    const attachBtn = f.element.querySelector<HTMLButtonElement>('.compact-composer-attach')!;
    act(() => attachBtn.click());
    const menu = document.querySelector('[role="menu"][aria-label="附件与工具"]')!;
    expect(menu).not.toBeNull();
    const labels = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map((btn) =>
      btn.textContent?.trim(),
    );
    expect(labels).toEqual(
      expect.arrayContaining([
        '发送图片',
        '发送视频',
        '发送文件',
        '闪照',
        '泡泡消息',
        'QQ闪传',
        '闪传文件夹',
        '红包 / 礼物',
        '通话',
        '推荐好友或群',
        '位置',
        '元素编辑模式',
        '自定义桌面工具',
        '自定义扩展面板项',
      ]),
    );

    // 点击扩展动作正常触发
    const customItem = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (btn) => btn.textContent?.trim() === '自定义桌面工具',
    )!;
    act(() => customItem.click());
    expect(customDesktopClick).toHaveBeenCalledOnce();

    // 点击语音图标进入语音面板，再点击返回按钮回到紧凑输入框
    act(() => f.element.querySelector<HTMLButtonElement>('.compact-composer-voice')!.click());
    expect(f.element.querySelector('.voice-panel')).not.toBeNull();
    const closeVoiceBtn = f.element.querySelector<HTMLButtonElement>(
      '.compact-composer-mode-close',
    )!;
    expect(closeVoiceBtn.textContent).toContain('返回输入');
    act(() => closeVoiceBtn.click());
    expect(f.element.querySelector('.voice-panel')).toBeNull();
    expect(f.element.querySelector('.compact-composer-voice')).not.toBeNull();

    // 点击表情图标弹出 EmojiPanel
    act(() => f.element.querySelector<HTMLButtonElement>('.compact-composer-emoji')!.click());
    expect(f.element.querySelector('[aria-label="表情面板"]')).not.toBeNull();
  });

  it('移动端窄屏紧凑态复用底部工具抽屉并保留长文全屏展开与语音/发送切换', async () => {
    stubNarrowViewport();
    const mobileCustomClick = vi.fn();
    const f = await mountChat(
      {
        draft: '',
        composerActions: {
          mobileToolbar: [
            { id: 'ext-mobile', label: '移动扩展项', icon: Sparkles, onClick: mobileCustomClick },
          ],
        },
      },
      { layout: 'compact', group: true },
    );
    const pane = f.element.querySelector<HTMLElement>('.chat-pane')!;
    expect(pane.getAttribute('data-composer-layout')).toBe('compact');
    expect(f.element.querySelector('.composer-tools')).toBeNull();
    expect(f.element.querySelector('.compact-composer-voice')).not.toBeNull();

    // 点击回形针展开底部工具抽屉（不弹桌面下拉菜单）
    act(() => f.element.querySelector<HTMLButtonElement>('.compact-composer-attach')!.click());
    expect(document.querySelector('[role="menu"][aria-label="附件与工具"]')).toBeNull();
    const drawer = f.element.querySelector('.composer-plus-panel')!;
    expect(drawer).not.toBeNull();
    expect(pane.classList.contains('has-composer-plus-panel')).toBe(true);
    const drawerLabels = [...drawer.querySelectorAll<HTMLButtonElement>('button')].map((btn) =>
      btn.textContent?.trim(),
    );
    expect(drawerLabels).toEqual(
      expect.arrayContaining([
        '发送图片',
        '发送视频',
        '发送文件',
        '红包',
        '礼物',
        '语音通话',
        '视频通话',
        '推荐名片',
        '发送位置',
        '共享位置',
        '元素编辑',
        '移动扩展项',
      ]),
    );

    // 触发自定义移动扩展项
    const extBtn = [...drawer.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === '移动扩展项',
    )!;
    act(() => extBtn.click());
    expect(mobileCustomClick).toHaveBeenCalledOnce();

    // 切换表情面板
    act(() => f.element.querySelector<HTMLButtonElement>('.compact-composer-emoji')!.click());
    expect(f.element.querySelector('.emoji-panel')).not.toBeNull();
    expect(f.element.querySelector('.composer-plus-panel')).toBeNull();

    // 长文展开按钮仍可打开全屏输入弹层
    act(() =>
      f.element.querySelector<HTMLButtonElement>('.mobile-composer-expand-button')!.click(),
    );
    expect(f.element.querySelector('.mobile-composer-expanded')).not.toBeNull();
  });
});
