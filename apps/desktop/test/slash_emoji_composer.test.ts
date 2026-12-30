import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';
import { ChatPane } from '../src/renderer/src/im-template/template/chatPane';
import { createTemplateDemoData } from './support/templateDemoData';
import { acceptPreferences } from '../src/renderer/src/lib/clientPreferences';
import { SlashEmojiSettings } from '../src/renderer/src/components/settings/SlashEmojiSettings';
import { preferenceDefaults, validatePreferencePatch } from '@weq/service/client-preferences';

vi.mock('../src/renderer/src/trpc/client', () => {
  const catalog = {
    faces: [
      { id: '297', desc: '/拜谢', shortcuts: ['bx'] },
      { id: '182', desc: '/笑哭', shortcuts: ['xk'] },
      { id: '76', desc: '/赞', shortcuts: ['qiang', 'strong'] },
    ],
    recent: [
      { id: '297', usedAt: 10 },
      { id: '182', usedAt: 20 },
    ],
  };
  const proxy = (path = ''): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) =>
        key === 'useQuery'
          ? () => ({ data: path.endsWith('shortcuts') ? catalog : undefined, isLoading: false })
          : key === 'useMutation'
            ? () => ({ mutate() {}, mutateAsync: async () => undefined, isLoading: false })
            : proxy(`${path}.${String(key)}`),
    });
  return { trpc: proxy(), client: proxy() };
});
let revision = 0;
function preferences(slashEmojiEnabled = true, slashEmojiAutoReplace = false) {
  act(() =>
    acceptPreferences(
      {
        revision: ++revision,
        values: { slashEmojiEnabled, slashEmojiAutoReplace },
        records: {},
      },
      false,
    ),
  );
}
afterEach(() => {
  acceptPreferences({ revision: ++revision, values: {}, records: {} }, false);
  vi.unstubAllGlobals();
});

function composer() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  const demo = createTemplateDemoData();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onDraftChange = vi.fn();
  const onSend = vi.fn(async () => {});
  act(() =>
    root.render(
      h(ChatPane, {
        user: demo.user,
        conversation: demo.conversations[0]!,
        messages: [],
        loading: false,
        draft: '',
        onDraftChange,
        onDraftClear: vi.fn(),
        onSend,
        onBack: vi.fn(),
      }),
    ),
  );
  const editor = host.querySelector<HTMLElement>('.composer-editor')!;
  const input = (text: string, offset = text.length, inputType = 'insertText') =>
    act(() => {
      editor.textContent = text;
      editor.focus();
      const range = document.createRange();
      range.setStart(editor.firstChild!, offset);
      range.collapse(true);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
    });
  const press = (key: string) =>
    act(() =>
      editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    );
  return {
    editor,
    input,
    press,
    onDraftChange,
    onSend,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it('只替换光标前的斜杠片段，选择不发送，取消后不会原地重弹', () => {
  preferences(true, false);
  const { editor, input, press, onDraftChange, onSend, close } = composer();
  try {
    input('前文/bx后文', 5);
    expect(document.querySelector('[aria-label="表情候选"]')).not.toBeNull();
    press('Enter');
    expect(editor.querySelector('img')?.dataset.chatToken).toBe('[[chat:face:297]]');
    expect(editor.textContent).toBe('前文后文');
    expect(onDraftChange.mock.calls.at(-1)?.[1]).toBe('前文[[chat:face:297]]后文');
    input('/xk');
    press('Tab');
    expect(editor.querySelector('img')?.dataset.chatToken).toBe('[[chat:face:182]]');
    expect(onSend).not.toHaveBeenCalled();
    input('/');
    press('Escape');
    act(() =>
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })),
    );
    expect(document.querySelector('[aria-label="表情候选"]')).toBeNull();
    expect(editor.textContent).toBe('/');
    input('https://example.com/笑');
    expect(document.querySelector('[aria-label="表情候选"]')).toBeNull();
    input('/strong');
    expect(document.querySelector('[role="option"] code')?.textContent).toBe('/strong');
  } finally {
    close();
  }
});

it('自动替换默认关闭，设置仅接受布尔值', () => {
  expect(preferenceDefaults.slashEmojiAutoReplace).toBe(false);
  expect(() => validatePreferencePatch({ slashEmojiAutoReplace: true })).not.toThrow();
  expect(() => validatePreferencePatch({ slashEmojiAutoReplace: 'true' })).toThrow();
});

it('只输入斜杠时优先选择最近使用的表情', () => {
  const { editor, input, press, onSend, close } = composer();
  try {
    input('/');
    expect(
      [...document.querySelectorAll('[role="option"] code')].map((node) => node.textContent),
    ).toEqual(['/xk', '/bx', '/qiang']);
    press('Enter');
    expect(editor.querySelector('img')?.dataset.chatToken).toBe('[[chat:face:182]]');
    expect(onSend).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it('开启后完整代码自动替换，前缀、撤销、输入法组合和关闭功能时不替换', () => {
  preferences(true, true);
  const { editor, input, onSend, onDraftChange, close } = composer();
  try {
    input('/str');
    expect(editor.querySelector('img')).toBeNull();
    input('前文/STRONG后文', 9);
    expect(editor.querySelector('img')?.dataset.chatToken).toBe('[[chat:face:76]]');
    expect(onDraftChange.mock.calls.at(-1)?.[1]).toBe('前文[[chat:face:76]]后文');
    input('/strong', 7, 'historyUndo');
    expect(editor.querySelector('img')).toBeNull();
    act(() =>
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true })),
    );
    expect(editor.querySelector('img')).toBeNull();
    act(() => editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    input('/笑哭');
    expect(editor.querySelector('img')).toBeNull();
    act(() => editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    expect(editor.querySelector('img')?.dataset.chatToken).toBe('[[chat:face:182]]');
    preferences(false, true);
    input('/bx');
    expect(editor.querySelector('img')).toBeNull();
    expect(document.querySelector('[aria-label="表情候选"]')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it('设置主开关关闭时隐藏自动替换项，开启后重新显示原值', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  preferences(false, true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(h(SlashEmojiSettings)));
    expect(host.querySelector('[data-setting-id="slash-emoji-input"]')).not.toBeNull();
    expect(host.querySelector('[data-setting-id="slash-emoji-auto-replace"]')).toBeNull();
    preferences(true, true);
    expect(
      host.querySelector('[aria-label="无需回车即自动替换"]')?.getAttribute('aria-checked'),
    ).toBe('true');
  } finally {
    act(() => root.unmount());
  }
});

it('常规输入区锚定在 .composer 顶边上方不遮工具栏，且随视口与软键盘事件更新', () => {
  preferences(true, false);
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 900);
  const { editor, input, close } = composer();
  try {
    const comp = editor.closest<HTMLElement>('.composer')!;
    let composerTop = 710;
    vi.spyOn(comp, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(280, composerTop, 960, 900 - composerTop),
    );
    vi.spyOn(editor, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(302, composerTop + 54, 922, 900 - composerTop - 70),
    );

    input('/bx');
    const menu = document.querySelector<HTMLElement>('[aria-label="表情候选"]')!;
    expect(menu).not.toBeNull();
    // 单条候选按估算高 40px，锚定在 .composer.top (710) 上方 8px，绝不落入工具栏区域 [710, 764]
    expect(Number.parseFloat(menu.style.top) + 40).toBeLessThanOrEqual(702);
    expect(Number.parseFloat(menu.style.left)).toBe(302);
    expect(document.querySelector('.composer-toggle')).toBeNull();

    // 拖动调整输入区高度或视口变化时实时同步浮窗纵坐标
    composerTop = 620;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(Number.parseFloat(menu.style.top) + 40).toBeLessThanOrEqual(612);
  } finally {
    close();
  }
});

it('可视视口偏移、展开态避让翻转与触控行高下斜杠候选菜单定位正确', () => {
  preferences(true, false);
  vi.stubGlobal(
    'visualViewport',
    Object.assign(new EventTarget(), {
      width: 390,
      height: 320,
      offsetTop: 120,
      offsetLeft: 0,
      scale: 1,
    }),
  );
  const { editor, input, close } = composer();
  try {
    editor.classList.add('mobile-composer-expanded-editor');
    vi.spyOn(editor, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 400, 320, 120));
    input('/bx');
    const menu = document.querySelector<HTMLElement>('[aria-label="表情候选"]')!;
    expect(menu).not.toBeNull();
    const top = Number.parseFloat(menu.style.top);
    const maxHeight = Number.parseFloat(menu.style.maxHeight);
    // 下方空间不足时自动翻转到编辑区上方，且留在可视视口 [offsetTop+8, offsetTop+height-8] 内
    expect(top).toBeGreaterThanOrEqual(128);
    expect(top + 40).toBeLessThanOrEqual(400 - 6 + 0.5);
    expect(top + 40).toBeLessThanOrEqual(120 + 320 - 8);
    expect(maxHeight).toBeGreaterThanOrEqual(40);

    // 当上方与下方都逼近视口边缘时，下界按 offsetTop + height 钳位，不被截到未加 offsetTop 的高位
    vi.spyOn(editor, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 130, 320, 300));
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    const belowTop = Number.parseFloat(menu.style.top);
    expect(belowTop).toBeGreaterThanOrEqual(128);
    expect(belowTop + 40).toBeLessThanOrEqual(120 + 320 - 8);

    // 触控输入模式下 maxHeight 至少完整容纳 40px 候选行与内边距，避免单条候选被裁切
    document.documentElement.dataset.weqInput = 'touch';
    input('/bx');
    const touchMenu = document.querySelector<HTMLElement>('[aria-label="表情候选"]')!;
    expect(Number.parseFloat(touchMenu.style.maxHeight)).toBeGreaterThanOrEqual(50);
  } finally {
    delete document.documentElement.dataset.weqInput;
    close();
  }
});
