import { act, createElement as h, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ContentErrorBoundary } from '../src/renderer/src/components/ContentErrorBoundary';
import { ConversationRenderBoundary } from '../src/renderer/src/components/ConversationRenderBoundary';
import { RendererErrorBoundary } from '../src/renderer/src/components/RendererErrorBoundary';

vi.mock('../src/renderer/src/lib/target', () => ({ IS_WEB: true }));
vi.mock('../src/renderer/src/lib/target.shared', () => ({ IS_WEB: true }));

afterEach(() => {
  delete window.weqRemoteStartup;
  delete window.weqRemoteStartupRetrying;
  vi.unstubAllGlobals();
});

it('Remote 启动渲染异常立即上报，不把原始错误暴露给手机壳', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  window.weqRemoteStartup = { state: 'loading', message: '正在加载界面模块' };
  function Broken(): null {
    throw Error('private-message-and-token');
  }
  try {
    act(() => root.render(h(RendererErrorBoundary, null, h(Broken))));
    expect(window.weqRemoteStartup?.state).toBe('error');
    expect(window.weqRemoteStartup?.message).not.toContain('private-message-and-token');
    expect(window.weqRemoteStartup?.message).toContain('Error');
    expect(window.weqRemoteStartup?.message).toContain('组件：Broken');
  } finally {
    act(() => root.unmount());
  }
});

it('标准 JS 运行时异常上报脱敏摘要、组件名与脚本位置', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  window.weqRemoteStartup = { state: 'loading', message: '正在加载界面模块' };
  function BrokenToast(): null {
    throw new TypeError('toasts.toReversed is not a function token=secret-value');
  }
  try {
    act(() => root.render(h(RendererErrorBoundary, null, h(BrokenToast))));
    expect(window.weqRemoteStartup?.state).toBe('error');
    expect(window.weqRemoteStartup?.message).toContain(
      'TypeError: toasts.toReversed is not a function',
    );
    expect(window.weqRemoteStartup?.message).toContain('组件：BrokenToast');
    expect(window.weqRemoteStartup?.message).toMatch(/位置：[^；]+:\d+:\d+/);
    expect(window.weqRemoteStartup?.message).not.toContain('secret-value');
    expect(host.textContent).toContain('TypeError: toasts.toReversed is not a function');
    expect(host.textContent).not.toContain('secret-value');
  } finally {
    act(() => root.unmount());
  }
});

it('超长运行时异常消息仍保留位置与组件，并收敛异常 name', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  window.weqRemoteStartup = { state: 'loading', message: '正在加载界面模块' };
  const longError = new TypeError(`${'x'.repeat(400)} 123456789`);
  function LongBroken(): null {
    throw longError;
  }
  try {
    act(() => root.render(h(RendererErrorBoundary, null, h(LongBroken))));
    expect(window.weqRemoteStartup?.message).toContain('组件：LongBroken');
    expect(window.weqRemoteStartup?.message).toMatch(/位置：[^；]+:\d+:\d+/);
    expect(window.weqRemoteStartup?.message).not.toContain('123456789');
  } finally {
    act(() => root.unmount());
  }

  const host2 = document.createElement('div');
  const root2 = createRoot(host2, { onCaughtError: () => {} });
  window.weqRemoteStartup = { state: 'loading', message: '正在加载界面模块' };
  const custom = new Error('private-custom-message');
  custom.name = 'private name with spaces';
  function CustomBroken(): null {
    throw custom;
  }
  try {
    act(() => root2.render(h(RendererErrorBoundary, null, h(CustomBroken))));
    expect(window.weqRemoteStartup?.message).toContain('（Error；');
    expect(window.weqRemoteStartup?.message).not.toContain('private');
  } finally {
    act(() => root2.unmount());
  }
});

it.each([true, false])('资源正在重试或已经就绪时不误报启动失败：retrying=%s', (retrying) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  const state = { state: retrying ? ('loading' as const) : ('ready' as const) };
  window.weqRemoteStartup = state;
  window.weqRemoteStartupRetrying = retrying;
  function Broken(): null {
    throw Error('fixture');
  }
  try {
    act(() => root.render(h(RendererErrorBoundary, null, h(Broken))));
    expect(window.weqRemoteStartup).toBe(state);
  } finally {
    act(() => root.unmount());
  }
});

it.each(['render', 'effect'])('%s 异常保留恢复界面，不自动重载或重新执行子树', (phase) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  const reload = vi.fn();
  const error = new Error('private-message-and-token');
  function Broken(): null {
    useEffect(() => {
      if (phase === 'effect') throw error;
    }, []);
    if (phase === 'render') throw error;
    return null;
  }
  try {
    act(() => root.render(h(RendererErrorBoundary, { reload }, h(Broken))));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('界面遇到异常');
    expect(host.textContent).not.toContain(error.message);
    expect(reload).not.toHaveBeenCalled();
    act(() => root.render(h(RendererErrorBoundary, { reload }, h('div', null, 'retry-child'))));
    expect(host.textContent).not.toContain('retry-child');
    act(() => host.querySelector('button')!.click());
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});

it('渲染异常兜底页支持复制脱敏诊断摘要与 Agent 指南链接', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  function BrokenView(): null {
    throw new TypeError('boom token=secret-abc');
  }
  try {
    act(() => root.render(h(RendererErrorBoundary, null, h(BrokenView))));
    const copyButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('复制诊断信息'),
    )!;
    expect(copyButton).toBeTruthy();
    await act(async () => copyButton.click());
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]?.[0] ?? '';
    expect(copied).toContain('https://raw.githubusercontent.com/DevvveQ/WeQ/dev/AGENT_GUIDE.md');
    expect(copied).toContain('TypeError: boom');
    expect(copied).toContain('组件：BrokenView');
    expect(copied).not.toContain('secret-abc');
    expect(copyButton.textContent).toContain('已复制诊断信息');
  } finally {
    act(() => root.unmount());
  }
});

it('正常界面和事件处理不受影响', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const clicked = vi.fn();
  try {
    act(() =>
      root.render(h(RendererErrorBoundary, null, h('button', { onClick: clicked }, '正常'))),
    );
    expect(host.querySelector('[role="alert"]')).toBeNull();
    act(() => host.querySelector('button')!.click());
    expect(clicked).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});

it('单个会话抛错时保留导航，重试或切换会话可以恢复会话内容', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  let fails = true;
  function Conversation() {
    if (fails) throw Error('fixture');
    return h('p', null, '消息正文');
  }
  const render = (resetKey: string) =>
    act(() =>
      root.render(
        h(
          RendererErrorBoundary,
          null,
          h('nav', null, '会话列表'),
          h(
            ContentErrorBoundary,
            {
              resetKey,
              fallback: (retry: () => void) => h('button', { onClick: retry }, '重试'),
            },
            h(Conversation),
          ),
        ),
      ),
    );
  try {
    render('first');
    expect(host.querySelector('nav')?.textContent).toBe('会话列表');
    expect(host.querySelector('p')).toBeNull();
    fails = false;
    act(() => host.querySelector('button')!.click());
    expect(host.querySelector('p')?.textContent).toBe('消息正文');
    fails = true;
    render('first');
    fails = false;
    render('second');
    expect(host.querySelector('p')?.textContent).toBe('消息正文');
  } finally {
    act(() => root.unmount());
  }
});

it('Remote 会话渲染异常展示脱敏诊断摘要并在重试或切换会话后清空', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.weqRemoteShell = { openMenu: () => {} };
  const host = document.createElement('div');
  const root = createRoot(host, { onCaughtError: () => {} });
  let fails = true;
  function BrokenConversation(): null {
    if (fails) {
      throw new TypeError("Cannot read properties of undefined (reading 'foo') token=secret123");
    }
    return null;
  }
  const render = (resetKey: string) =>
    act(() =>
      root.render(
        h(ConversationRenderBoundary, { resetKey, onBack: () => {} }, h(BrokenConversation)),
      ),
    );
  try {
    render('conv-1');
    expect(host.textContent).toContain('暂时无法显示这段会话');
    expect(host.textContent).toContain(
      "诊断摘要：TypeError: Cannot read properties of undefined (reading 'foo')",
    );
    expect(host.textContent).toContain('组件：BrokenConversation');
    expect(host.textContent).not.toContain('secret123');
    fails = false;
    act(() => {
      const retryBtn = Array.from(host.querySelectorAll('button')).find(
        (btn) => btn.textContent === '重试',
      );
      retryBtn?.click();
    });
    expect(host.textContent).not.toContain('暂时无法显示这段会话');
  } finally {
    delete window.weqRemoteShell;
    act(() => root.unmount());
  }
});
