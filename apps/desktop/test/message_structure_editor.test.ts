import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageStructurePanel } from '../src/renderer/src/components/MessageStructurePanel';
import { MsgElementEditor } from '../src/renderer/src/components/MsgElementEditor';
import LocalMessageEditor from '../src/renderer/src/components/LocalMessageEditor';
import { BlobHexModal } from '../src/renderer/src/views/cache/BlobHexModal';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { createTemplateDemoData } from './support/templateDemoData';

function mountNode(node: ReturnType<typeof h>): { host: HTMLDivElement; unmount: () => void } {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root: Root = createRoot(host);
  act(() => root.render(node));
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function setControlValue(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = field instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement;
  act(() => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function findButton(label: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === label,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useToast.setState({ toasts: [], leaving: [], seq: 0 });
});

describe('MessageStructurePanel', () => {
  it('渲染可折叠语法高亮 JSON 树、支持搜索高亮、原始文本切换与单节点路径/值复制', async () => {
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const elements = [
      {
        kind: 'text',
        elementId: 9007199254740993n,
        data: { textContent: '**hello**', flag: true, count: 42, extra: null },
        rawBuf: { type: 'Buffer', data: [0xde, 0xad] },
      },
    ];
    const cards = [{ type: 'ark', data: { arkData: '{"app":"com.test.card","ver":"1.0"}' } }];
    const mounted = mountNode(
      h(MessageStructurePanel, {
        elements,
        cards,
        cacheData: [{ sub: 1 }],
        rowData: { table: 'c2c_msg_table', rowId: 9 },
        rowLabel: '转发快照',
      }),
    );
    try {
      const pre = mounted.host.querySelector<HTMLPreElement>('pre.weq-json-tree')!;
      expect(pre).not.toBeNull();
      expect(pre.textContent).toContain('**hello**');
      expect(pre.textContent).toContain('dead');
      expect(pre.textContent).toContain('9007199254740993');

      // Nav visibility and custom row label
      expect(findButton('消息元素', mounted.host)?.getAttribute('aria-current')).toBe('true');
      expect(findButton('卡片载荷', mounted.host)).toBeDefined();
      expect(findButton('引用与转发快照', mounted.host)).toBeDefined();
      expect(findButton('转发快照', mounted.host)).toBeDefined();

      // Search filters & highlights matches
      const search = mounted.host.querySelector<HTMLInputElement>(
        'input[aria-label="搜索结构化数据"]',
      )!;
      setControlValue(search, 'hello');
      expect(mounted.host.querySelectorAll('mark.weq-json-mark').length).toBeGreaterThan(0);
      expect(mounted.host.textContent).toContain('1 项');

      // Clear search and test node path/value copy
      act(() =>
        mounted.host.querySelector<HTMLButtonElement>('button[aria-label="清空搜索"]')!.click(),
      );
      const copyPathBtn = mounted.host.querySelector<HTMLButtonElement>(
        'button[aria-label="复制路径 $[0].data.textContent"]',
      )!;
      await act(async () => copyPathBtn.click());
      expect(write).toHaveBeenLastCalledWith('$[0].data.textContent');

      const copyValBtn = mounted.host.querySelector<HTMLButtonElement>(
        'button[aria-label="复制值 $[0].data.textContent"]',
      )!;
      await act(async () => copyValBtn.click());
      expect(write).toHaveBeenLastCalledWith('**hello**');

      // Collapse all & expand all
      act(() =>
        mounted.host.querySelector<HTMLButtonElement>('button[aria-label="折叠全部"]')!.click(),
      );
      expect(pre.textContent).not.toContain('**hello**');
      act(() =>
        mounted.host.querySelector<HTMLButtonElement>('button[aria-label="展开全部"]')!.click(),
      );
      expect(pre.textContent).toContain('**hello**');

      // Toggle raw view
      act(() => findButton('原始文本', mounted.host)!.click());
      const rawPre = mounted.host.querySelector<HTMLPreElement>('pre.weq-structure-raw')!;
      expect(rawPre).not.toBeNull();
      expect(rawPre.textContent).toContain('"textContent": "**hello**"');

      // Switch to card section and copy full card JSON
      act(() => findButton('卡片载荷', mounted.host)!.click());
      await act(async () => findButton('复制卡片 JSON', mounted.host)!.click());
      expect(JSON.parse(write.mock.calls.at(-1)![0])).toEqual({
        app: 'com.test.card',
        ver: '1.0',
      });
    } finally {
      mounted.unmount();
    }
  });

  it('进入底层字段编辑时隐藏冗余外层工具栏且不出现重复复制按钮，并支持切换到分段编辑', () => {
    const onSwitchToVisualEdit = vi.fn();
    const onDirtyChange = vi.fn();
    const mounted = mountNode(
      h(MessageStructurePanel, {
        elements: [{ kind: 'text', textContent: '原文' }],
        cards: [],
        canEdit: true,
        msgId: '100',
        onSave: async () => {},
        onSwitchToVisualEdit,
        onDirtyChange,
      }),
    );
    try {
      act(() => findButton('底层字段编辑', mounted.host)!.click());
      // No modal header, no duplicate Copy JSON buttons
      expect(mounted.host.querySelector('.weq-editor-header')).toBeNull();
      expect(
        [...mounted.host.querySelectorAll('button')].filter((b) =>
          b.textContent?.includes('复制 JSON'),
        ).length,
      ).toBe(0);
      expect(mounted.host.textContent).toContain('仅修改本机 QQ 数据库，不会同步到服务器。');

      // Visual edit switcher works
      act(() => findButton('分段编辑', mounted.host)!.click());
      expect(onSwitchToVisualEdit).toHaveBeenCalledOnce();
    } finally {
      mounted.unmount();
    }
  });
});

describe('MsgElementEditor bug fixes', () => {
  it('切换元件 tab 时 Buffer Hex 文本区不残留旧值，且奇数半字节按丢弃末尾半字节解析并提示', async () => {
    const onSave = vi.fn(async () => {});
    const onDirtyChange = vi.fn();
    const mounted = mountNode(
      h(MsgElementEditor, {
        embedded: true,
        msgId: '42',
        elements: [
          { kind: 'pic', buf: { type: 'Buffer', data: [0x0a, 0x0b] } },
          { kind: 'ptt', buf: { type: 'Buffer', data: [0xff, 0x10] } },
        ],
        onClose: vi.fn(),
        onSave,
        onDirtyChange,
      }),
    );
    try {
      const firstTextarea =
        mounted.host.querySelector<HTMLTextAreaElement>('textarea.weq-input-hex')!;
      expect(firstTextarea.value).toBe('0a 0b');

      // Switch to second element tab — must show ff 10, NOT stale 0a 0b!
      const tabs = mounted.host.querySelectorAll<HTMLButtonElement>('.weq-editor-tab');
      act(() => tabs[1]!.click());
      const secondTextarea =
        mounted.host.querySelector<HTMLTextAreaElement>('textarea.weq-input-hex')!;
      expect(secondTextarea.value).toBe('ff 10');

      // Type odd-nibble hex "ab c": should warn and drop dangling 'c' -> [0xab]
      setControlValue(secondTextarea, 'ab c');
      expect(mounted.host.textContent).toContain('十六进制字符数为奇数');
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);

      await act(async () => findButton('确认修改', mounted.host)!.click());
      expect(onSave).toHaveBeenCalledTimes(1);
      const saved = onSave.mock.calls[0]![0] as Array<{ buf: { data: number[] } }>;
      expect(saved[1]!.buf.data).toEqual([0xab]);
    } finally {
      mounted.unmount();
    }
  });

  it('默认隐藏空字段但提供「显示空字段」开关，开启后可填写 null 字段并保存', async () => {
    const onSave = vi.fn(async () => {});
    const mounted = mountNode(
      h(MsgElementEditor, {
        embedded: true,
        msgId: '43',
        elements: [{ kind: 'text', textContent: 'hello', optionalNote: null, emptyList: [] }],
        onClose: vi.fn(),
        onSave,
      }),
    );
    try {
      expect(mounted.host.textContent).not.toContain('optionalNote');
      const toggle = findButton('显示空字段 (2)', mounted.host)!;
      expect(toggle).toBeDefined();
      act(() => toggle.click());
      expect(mounted.host.textContent).toContain('optionalNote');
      expect(mounted.host.textContent).toContain('emptyList');

      const emptyInput = mounted.host.querySelector<HTMLInputElement>(
        'input[placeholder="(空，输入后写入)"]',
      )!;
      setControlValue(emptyInput, '补写的值');
      await act(async () => findButton('确认修改', mounted.host)!.click());
      expect(onSave).toHaveBeenCalledWith([
        { kind: 'text', textContent: 'hello', optionalNote: '补写的值', emptyList: [] },
      ]);
    } finally {
      mounted.unmount();
    }
  });

  it('数字输入清空时不变成 0 且拦截无效保存；超出安全整数范围时保留精确字符串', async () => {
    const onSave = vi.fn(async () => {});
    const mounted = mountNode(
      h(MsgElementEditor, {
        embedded: true,
        msgId: '44',
        elements: [{ kind: 'text', faceId: 14 }],
        onClose: vi.fn(),
        onSave,
      }),
    );
    try {
      const numInput = mounted.host.querySelector<HTMLInputElement>('input.weq-input-num')!;
      expect(numInput.value).toBe('14');

      // Clearing numeric input must NOT snap to "0"
      setControlValue(numInput, '');
      expect(numInput.value).toBe('');
      expect(numInput.getAttribute('aria-invalid')).toBe('true');

      // Saving while invalid is blocked
      await act(async () => findButton('确认修改', mounted.host)!.click());
      expect(onSave).not.toHaveBeenCalled();

      // Typing a large integer beyond Number.MAX_SAFE_INTEGER preserves exact precision
      const huge = '9007199254740993123';
      setControlValue(numInput, huge);
      expect(numInput.getAttribute('aria-invalid')).toBe('false');
      expect(mounted.host.textContent).toContain('超出安全整数范围');

      await act(async () => findButton('确认修改', mounted.host)!.click());
      expect(onSave).toHaveBeenCalledWith([{ kind: 'text', faceId: huge }]);
    } finally {
      mounted.unmount();
    }
  });
});

describe('LocalMessageEditor polish', () => {
  it('展示本地修改提示、支持切换到底层字段编辑并准确上报脏状态', () => {
    const { user } = createTemplateDemoData();
    const onDirtyChange = vi.fn();
    const onSwitchToRawEdit = vi.fn();
    const mounted = mountNode(
      h(LocalMessageEditor, {
        elements: [{ kind: 'text', textContent: '原始文本' }],
        group: false,
        user,
        saving: false,
        onSave: async () => {},
        onCancel: vi.fn(),
        onDirtyChange,
        onSwitchToRawEdit,
      }),
    );
    try {
      expect(mounted.host.textContent).toContain('仅修改本机 QQ 数据库，不会同步到服务器。');
      const switchBtn = findButton('切换到底层字段编辑', mounted.host)!;
      expect(switchBtn).toBeDefined();
      act(() => switchBtn.click());
      expect(onSwitchToRawEdit).toHaveBeenCalledOnce();

      expect(onDirtyChange).toHaveBeenLastCalledWith(false);
      const textarea = mounted.host.querySelector<HTMLTextAreaElement>(
        'textarea[placeholder="文本内容"]',
      )!;
      setControlValue(textarea, '改过的文本');
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);

      setControlValue(textarea, '原始文本');
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    } finally {
      mounted.unmount();
    }
  });
});

describe('BlobHexModal read-only & toast polish', () => {
  it('只读大 BLOB 截短提示引导使用「复制 Hex」而非不存在的「原始 Hex」，复制改用 toast', async () => {
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const bigHex = 'ab'.repeat(16390);
    const mounted = mountNode(
      h(BlobHexModal, {
        hex: bigHex,
        columnName: '消息正文',
        editable: false,
        onClose: vi.fn(),
      }),
    );
    try {
      const dialog = document.querySelector('.weq-blob-dialog')!;
      expect(dialog.textContent).toContain('可点击下方「复制 Hex」获取完整内容');
      expect(dialog.textContent).not.toContain('原始 Hex');
      expect(dialog.querySelector('input, textarea')).toBeNull();

      await act(async () => findButton('复制 Hex', dialog)!.click());
      expect(write).toHaveBeenCalledWith(bigHex);
      expect(useToast.getState().toasts.at(-1)).toMatchObject({
        tone: 'success',
        title: '已复制',
      });
    } finally {
      mounted.unmount();
    }
  }, 20_000);

  it('可编辑大 BLOB 仍保留「原始 Hex」整体替换提示与输入框', () => {
    const bigHex = 'cd'.repeat(16390);
    const mounted = mountNode(
      h(BlobHexModal, {
        hex: bigHex,
        columnName: '原始列',
        editable: true,
        onClose: vi.fn(),
        onSave: async () => {},
      }),
    );
    try {
      const dialog = document.querySelector('.weq-blob-dialog')!;
      expect(dialog.textContent).toContain('可在下方「原始 Hex」中查看 / 编辑完整内容');
      expect(dialog.querySelector('textarea.weq-blob-bulk-input')).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  }, 20_000);
});
