import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { HoverTooltip } from '../src/renderer/src/components/HoverTooltip';
import { Window as HappyWindow } from 'happy-dom';
import { RenderDocumentContext } from '../src/renderer/src/lib/renderDocument';
import { CompositionButton } from '../src/renderer/src/components/mergeForward/CompositionButton';
import { useRestrictedMode } from '../src/renderer/src/state/restrictedMode';
import { usePrivacyStore } from '../src/renderer/src/state/privacy';

afterEach(() => {
  useRestrictedMode.setState({ reasons: [], requests: [], open: false });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['pointer', 'escape'])(
  '鼠标打开分析后通过 %s 返回不弹头像提示，键盘导航和重新悬停仍显示提示',
  async (dismiss) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const host = document.createElement('div');
    const avatar = document.createElement('button');
    const close = document.createElement('button');
    avatar.title = '查看资料';
    document.body.append(host, avatar, close);
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(HoverTooltip)));
      await act(async () => {
        avatar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2 }));
        avatar.focus();
        close.focus();
        close.dispatchEvent(
          dismiss === 'pointer'
            ? new PointerEvent('pointerdown', { bubbles: true })
            : new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
        );
        avatar.focus();
        vi.advanceTimersByTime(500);
      });
      expect(document.activeElement).toBe(avatar);
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(avatar.title).toBe('');
      expect(avatar.hasAttribute('aria-describedby')).toBe(false);

      await act(async () => {
        avatar.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(500);
      });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('查看资料');

      await act(async () => {
        avatar.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
        close.focus();
        close.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab' }));
        avatar.focus();
        vi.advanceTimersByTime(500);
      });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('查看资料');
    } finally {
      act(() => root.unmount());
      host.remove();
      avatar.remove();
      close.remove();
    }
  },
);

it('临时截图覆盖也隐藏已打开的敏感悬浮提示，释放后按永久偏好恢复', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div'),
    button = document.createElement('button');
  button.title = '合成敏感资料';
  button.setAttribute('data-privacy-title', '');
  document.body.append(host, button);
  const root = createRoot(host);
  let release = () => {};
  try {
    act(() => root.render(createElement(HoverTooltip)));
    await act(async () => {
      button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('合成敏感资料');
    act(() => {
      release = usePrivacyStore.getState().beginTemporary();
    });
    expect(usePrivacyStore.getState().enabled).toBe(false);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('内容已隐藏');
    act(() => release());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('合成敏感资料');
  } finally {
    act(() => {
      release();
      root.unmount();
    });
    host.remove();
    button.remove();
  }
});

it.each(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'])(
  '单按 %s 不取消提示，组合键关闭后也不重新启用原生提示',
  async (key) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const host = document.createElement('div');
    const button = document.createElement('button');
    button.title = '保存备注';
    document.body.append(host, button);
    const root = createRoot(host);
    const press = (key: string, init: KeyboardEventInit = {}) =>
      act(() =>
        button.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, ...init })),
      );
    try {
      act(() => root.render(createElement(HoverTooltip)));
      act(() => button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })));
      press(key);
      await act(async () => vi.advanceTimersByTime(500));
      const tooltip = document.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toBe('保存备注');
      press(key);
      expect(document.querySelector('[role="tooltip"]')).toBe(tooltip);
      expect(button.getAttribute('aria-describedby')).toContain('weq-hover-tooltip');
      press('c', { ctrlKey: true });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(button.title).toBe('');
      expect(button.hasAttribute('aria-describedby')).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
      button.remove();
    }
  },
);

it('新增及动态更新的按钮始终只用应用提示，移除标题后不会残留旧提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = document.createElement('button');
  const bubble = () => document.querySelector('[role="tooltip"]');
  try {
    act(() => root.render(createElement(HoverTooltip)));
    await act(async () => {
      button.title = '保存文件';
      document.body.append(button);
    });
    expect(button.title).toBe('');
    expect(button.getAttribute('aria-label')).toBe('保存文件');
    await act(async () => {
      button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('保存文件');
    await act(async () => {
      button.title = '正在保存';
    });
    expect(button.title).toBe('');
    expect(bubble()?.textContent).toBe('正在保存');
    await act(async () => button.removeAttribute('title'));
    expect(bubble()).toBeNull();
    expect(button.hasAttribute('aria-label')).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
    button.remove();
  }
});

it('受限 QQ 控件显示操作限制，不改写可用操作与其它禁用控件的提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  useRestrictedMode.setState({
    reasons: [{ code: 'offline', title: 'QQ 不在线', guidance: '登录 QQ' }],
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(HoverTooltip)));
    for (const [qq, disabled, expected] of [
      [true, true, '在线能力受限，无法保存备注'],
      [true, false, '保存备注'],
      [false, true, '保存备注'],
    ] as const) {
      const button = document.createElement('button');
      button.title = '保存备注';
      button.disabled = disabled;
      if (qq) button.setAttribute('data-qq-action', '');
      host.append(button);
      await act(async () => {
        button.dispatchEvent(
          new PointerEvent('pointerover', { bubbles: true, clientX: 20, clientY: 30 }),
        );
        vi.advanceTimersByTime(500);
      });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(expected);
      act(() => button.dispatchEvent(new PointerEvent('pointerout', { bubbles: true })));
      button.remove();
    }
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('独立合成文档中禁用按钮显示具体原因，提示不落在主窗口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const child = new HappyWindow();
  const owner = child.document as unknown as Document;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        createElement(
          RenderDocumentContext.Provider,
          { value: owner },
          createElement(HoverTooltip),
        ),
      ),
    );
    const button = owner.createElement('button');
    button.disabled = true;
    button.title = '合并转发：QQ 未在线';
    owner.body.append(button);
    await act(async () => {
      button.dispatchEvent(
        new child.PointerEvent('pointerover', {
          bubbles: true,
          clientX: 20,
          clientY: 30,
        }) as unknown as Event,
      );
      vi.advanceTimersByTime(500);
    });
    expect(owner.querySelector('[role="tooltip"]')?.textContent).toBe('合并转发：QQ 未在线');
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    act(() => root.unmount());
    expect(button.title).toBe('合并转发：QQ 未在线');
  } finally {
    act(() => root.unmount());
    host.remove();
    await child.happyDOM.close();
  }
});

it('合成按钮保留原生禁用和 ref，文字按钮自动具备动作提示', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const ref = { current: null as HTMLButtonElement | null };
  try {
    act(() =>
      root.render(
        createElement(
          CompositionButton,
          { ref, disabled: true, disabledReason: '已经是第一项' },
          '上移',
        ),
      ),
    );
    expect(ref.current?.disabled).toBe(true);
    expect(ref.current?.title).toBe('上移：已经是第一项');
    expect(ref.current?.dataset.disabledReason).toBe('已经是第一项');
    act(() => root.render(createElement(CompositionButton, { ref }, '保存')));
    expect(ref.current?.title).toBe('保存');
    expect(ref.current?.dataset.disabledReason).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('提示框按内容确定宽度，边框和内边距计入窗口宽度上限', () => {
  const style = document.createElement('style');
  style.textContent = readFileSync(
    resolve(__dirname, '../src/renderer/src/styles/hover-tooltip.css'),
    'utf8',
  );
  const bubble = document.createElement('div');
  bubble.className = 'weq-hover-tooltip';
  document.head.append(style);
  document.body.append(bubble);
  try {
    const computed = getComputedStyle(bubble);
    expect(computed.width).toBe('max-content');
    expect(computed.boxSizing).toBe('border-box');
  } finally {
    bubble.remove();
    style.remove();
  }
});

it('靠近右下角时按完整提示尺寸向左、向上避让', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 240, 46),
  );
  const host = document.createElement('div');
  const button = document.createElement('button');
  button.title = '发送正在输入状态（已开启）';
  document.body.append(host, button);
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(HoverTooltip)));
    await act(async () => {
      button.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          clientX: window.innerWidth - 10,
          clientY: window.innerHeight - 20,
        }),
      );
      vi.advanceTimersByTime(500);
    });
    const bubble = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(bubble.textContent).toBe(button.getAttribute('aria-label'));
    expect(bubble.style.left).toBe(`${window.innerWidth - 240 - 8}px`);
    expect(Number.parseFloat(bubble.style.top) + 46).toBeLessThan(window.innerHeight);
  } finally {
    act(() => root.unmount());
    host.remove();
    button.remove();
  }
});

it('时间详情浮层支持轻点立即弹出与再点关闭，不吞右键且在多选模式下放行点击', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const row = document.createElement('div');
  const label = document.createElement('span');
  label.textContent = '对方曾输入（约 12 秒）';
  label.title = '2026-12-20 09:00:00 – 2026-12-20 09:00:12（北京时间）';
  label.setAttribute('data-time-detail', '');
  label.tabIndex = 0;
  row.append(label);
  document.body.append(host, row);
  const root = createRoot(host);
  const bubble = () => document.querySelector('[role="tooltip"]');
  try {
    act(() => root.render(createElement(HoverTooltip)));

    await act(async () => {
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      label.click();
    });
    expect(bubble()?.textContent).toBe('2026-12-20 09:00:00 – 2026-12-20 09:00:12（北京时间）');

    await act(async () => {
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      label.click();
    });
    expect(bubble()).toBeNull();

    await act(async () => {
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      label.click();
    });
    expect(bubble()?.textContent).toBe('2026-12-20 09:00:00 – 2026-12-20 09:00:12（北京时间）');

    const menuEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      label.dispatchEvent(menuEvent);
    });
    expect(menuEvent.defaultPrevented).toBe(false);
    expect(bubble()).toBeNull();

    row.classList.add('selection-mode');
    const selectClick = vi.fn();
    row.addEventListener('click', selectClick);
    await act(async () => {
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      label.click();
    });
    expect(selectClick).toHaveBeenCalledOnce();
    expect(bubble()).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    row.remove();
  }
});

function setBoxMetrics(
  element: HTMLElement,
  metrics: {
    clientWidth?: number;
    scrollWidth?: number;
    clientHeight?: number;
    scrollHeight?: number;
  },
) {
  for (const [key, value] of Object.entries(metrics)) {
    Object.defineProperty(element, key, { value, configurable: true });
  }
}

it('外层挂 title 而内层文本子节点被省略截断时显示完整提示，未截断则抑制重复提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const button = document.createElement('button');
  button.className = 'weq-online-status weq-online-status-button';
  button.title = '在线 - 今日天气 多云 成都金牛区 12°C';
  const icon = document.createElement('span');
  icon.className = 'weq-online-status-icon';
  const text = document.createElement('span');
  text.className = 'weq-online-status-text';
  text.style.overflow = 'hidden';
  text.style.textOverflow = 'ellipsis';
  text.style.whiteSpace = 'nowrap';
  text.textContent = '在线 - 今日天气 多云 成都金牛区 12°C';
  const sameScreen = document.createElement('span');
  sameScreen.className = 'weq-online-status-same-screen';
  sameScreen.title = '同时在线\n状态更新时间：刚刚';
  button.append(icon, text, sameScreen);
  document.body.append(host, button);
  setBoxMetrics(button, { clientWidth: 160, scrollWidth: 160, clientHeight: 20, scrollHeight: 20 });
  setBoxMetrics(text, { clientWidth: 120, scrollWidth: 260, clientHeight: 16, scrollHeight: 16 });
  const root = createRoot(host);
  const bubble = () => document.querySelector('[role="tooltip"]');
  try {
    act(() => root.render(createElement(HoverTooltip)));

    // 悬停被截断的文本子节点，显示完整在线状态
    await act(async () => {
      text.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('在线 - 今日天气 多云 成都金牛区 12°C');

    // 在同一胶囊内从文本滑到图标，owner 保持为外层 button，提示不断裂
    await act(async () => {
      text.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: icon }));
      icon.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: text }));
    });
    expect(bubble()?.textContent).toBe('在线 - 今日天气 多云 成都金牛区 12°C');

    // 滑到同时在线手机徽标，切换为徽标自己的提示
    await act(async () => {
      icon.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true, relatedTarget: sameScreen }),
      );
      sameScreen.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, relatedTarget: icon }),
      );
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('同时在线\n状态更新时间：刚刚');

    // 文本未截断时不再弹出与正文完全重复的提示
    await act(async () => {
      sameScreen.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    });
    setBoxMetrics(text, { clientWidth: 260, scrollWidth: 260, clientHeight: 16, scrollHeight: 16 });
    await act(async () => {
      text.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    button.remove();
  }
});

it('无 title 的单行省略与多行截断文本自动提示完整内容，并保留内联表情 alt 与隐私脱敏', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');

  const preview = document.createElement('span');
  preview.style.display = 'block';
  preview.style.overflow = 'hidden';
  preview.style.textOverflow = 'ellipsis';
  preview.style.whiteSpace = 'nowrap';
  preview.style.setProperty('--weq-privacy-sensitive', '1');
  const face = document.createElement('img');
  face.alt = '[微笑]';
  preview.append('张三：今天天气真不错 ', face, ' 晚上一起吃饭吗');
  setBoxMetrics(preview, {
    clientWidth: 120,
    scrollWidth: 280,
    clientHeight: 18,
    scrollHeight: 18,
  });

  const clamped = document.createElement('p');
  clamped.style.overflow = 'hidden';
  clamped.style.setProperty('line-clamp', '2');
  clamped.textContent = '第一行\n第二行\n第三行被截断的公告内容';
  setBoxMetrics(clamped, {
    clientWidth: 200,
    scrollWidth: 200,
    clientHeight: 36,
    scrollHeight: 60,
  });

  const plain = document.createElement('span');
  plain.style.display = 'block';
  plain.style.overflow = 'hidden';
  plain.style.textOverflow = 'ellipsis';
  plain.textContent = '短文本';
  setBoxMetrics(plain, { clientWidth: 120, scrollWidth: 40, clientHeight: 18, scrollHeight: 18 });

  const clippedBox = document.createElement('div');
  clippedBox.style.overflow = 'hidden';
  clippedBox.textContent = '无 ellipsis 与 line-clamp 的普通裁剪容器';
  setBoxMetrics(clippedBox, {
    clientWidth: 80,
    scrollWidth: 200,
    clientHeight: 20,
    scrollHeight: 20,
  });

  const input = document.createElement('input');
  input.style.overflow = 'hidden';
  input.style.textOverflow = 'ellipsis';
  input.value = '很长的输入值';
  setBoxMetrics(input, { clientWidth: 60, scrollWidth: 200, clientHeight: 24, scrollHeight: 24 });

  document.body.append(host, preview, clamped, plain, clippedBox, input);
  const root = createRoot(host);
  const bubble = () => document.querySelector('[role="tooltip"]');
  let release = () => {};
  try {
    act(() => root.render(createElement(HoverTooltip)));

    await act(async () => {
      preview.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('张三：今天天气真不错 [微笑] 晚上一起吃饭吗');

    act(() => {
      release = usePrivacyStore.getState().beginTemporary();
    });
    expect(bubble()?.textContent).toBe('内容已隐藏');
    act(() => release());
    expect(bubble()?.textContent).toBe('张三：今天天气真不错 [微笑] 晚上一起吃饭吗');

    await act(async () => {
      preview.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      clamped.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('第一行\n第二行\n第三行被截断的公告内容');

    for (const ignored of [plain, clippedBox, input]) {
      await act(async () => {
        clamped.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
        ignored.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(500);
      });
      expect(bubble()).toBeNull();
      act(() => ignored.dispatchEvent(new PointerEvent('pointerout', { bubbles: true })));
    }
  } finally {
    act(() => {
      release();
      root.unmount();
    });
    host.remove();
    preview.remove();
    clamped.remove();
    plain.remove();
    clippedBox.remove();
    input.remove();
  }
});

it('外层显式 title 覆盖截断文本时展示更完整外层提示，否则优先展示被截断子文本', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');

  // 外层 td 的 title 包含被截断子节点文本及额外信息（如同时在线）
  const td = document.createElement('div');
  td.title = '在线 - 今日天气 多云 成都金牛区 12°C · 同时在线';
  const statusLabel = document.createElement('span');
  statusLabel.style.display = 'block';
  statusLabel.style.overflow = 'hidden';
  statusLabel.style.textOverflow = 'ellipsis';
  statusLabel.textContent = '在线 - 今日天气 多云 成都金牛区 12°C';
  setBoxMetrics(statusLabel, {
    clientWidth: 100,
    scrollWidth: 240,
    clientHeight: 16,
    scrollHeight: 16,
  });
  td.append(statusLabel);

  // 外层按钮 title 只是通用动作名，不包含被截断昵称
  const profileBtn = document.createElement('button');
  profileBtn.title = '我的名片';
  const avatar = document.createElement('span');
  const nick = document.createElement('span');
  nick.style.display = 'block';
  nick.style.overflow = 'hidden';
  nick.style.textOverflow = 'ellipsis';
  nick.textContent = '超级无敌长到放不下的个人昵称';
  setBoxMetrics(nick, { clientWidth: 80, scrollWidth: 220, clientHeight: 18, scrollHeight: 18 });
  profileBtn.append(avatar, nick);

  document.body.append(host, td, profileBtn);
  const root = createRoot(host);
  const bubble = () => document.querySelector('[role="tooltip"]');
  try {
    act(() => root.render(createElement(HoverTooltip)));

    await act(async () => {
      statusLabel.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('在线 - 今日天气 多云 成都金牛区 12°C · 同时在线');

    await act(async () => {
      statusLabel.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      nick.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('超级无敌长到放不下的个人昵称');

    await act(async () => {
      nick.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: avatar }));
      avatar.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: nick }));
      vi.advanceTimersByTime(500);
    });
    expect(bubble()?.textContent).toBe('我的名片');
  } finally {
    act(() => root.unmount());
    host.remove();
    td.remove();
    profileBtn.remove();
  }
});
