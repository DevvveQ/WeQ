// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import type { MfSeg } from '../src/renderer/src/components/mergeForward/model';
import { createEmptyElementStash } from '../src/renderer/src/im-template/template/composerElementConvert';
import { ComposerElementPanel } from '../src/renderer/src/im-template/template/composerElementPanel';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  useDialog.getState().close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountPanel(
  props: Partial<Parameters<typeof ComposerElementPanel>[0]> & { segs: MfSeg[] },
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onChange = props.onChange ?? vi.fn();
  const onClear = props.onClear ?? vi.fn();
  const onSend = props.onSend ?? vi.fn();
  const renderWith = (nextProps: Parameters<typeof ComposerElementPanel>[0]) => {
    act(() => root.render(h(ComposerElementPanel, nextProps)));
  };
  const baseProps: Parameters<typeof ComposerElementPanel>[0] = {
    segs: props.segs,
    stash: props.stash ?? createEmptyElementStash(),
    onChange,
    self: { uid: 'u_self', uin: '10001', name: '我' },
    senderMode: 'conversation',
    disabled: false,
    disabledHint: '',
    sending: false,
    error: null,
    exitWarning: null,
    onDismissExitWarning: vi.fn(),
    onForceExit: vi.fn(),
    onClear,
    onSend,
    ...props,
  };
  renderWith(baseProps);
  cleanups.push(() => {
    act(() => root.render(null));
    act(() => root.unmount());
    host.remove();
  });
  return {
    host,
    onClear,
    onSend,
    rerender: (patch: Partial<Parameters<typeof ComposerElementPanel>[0]>) =>
      renderWith({ ...baseProps, ...patch }),
  };
}

describe('ComposerElementPanel', () => {
  it('空态不渲染多余标题栏和快捷类型行，发送按钮复用 .composer-send 且禁用', () => {
    const { host } = mountPanel({ segs: [] });
    expect(host.querySelector('.composer-element-head')).toBeNull();
    expect(host.querySelector('.weq-mf-quick-kinds')).toBeNull();
    expect(host.textContent).not.toContain('普通输入');
    expect(host.querySelector('.composer-element-clear')).toBeNull();

    const sendBtn = host.querySelector<HTMLButtonElement>('.composer-element-foot .composer-send');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(true);
    expect(sendBtn?.textContent).toContain('发送');
  });

  it('有内容时发送按钮旁显示清空按钮，必须经二次确认才清空', async () => {
    const segs: MfSeg[] = [{ t: 'text', id: 's1', text: '测试内容' }];
    const onClear = vi.fn();
    const { host } = mountPanel({ segs, onClear });

    const sendBtn = host.querySelector<HTMLButtonElement>('.composer-element-foot .composer-send');
    expect(sendBtn?.disabled).toBe(false);

    const clearBtn = host.querySelector<HTMLButtonElement>('.composer-element-clear');
    expect(clearBtn).not.toBeNull();

    // 第一次点击 -> 取消确认，不应清空
    await act(async () => {
      clearBtn?.click();
    });
    expect(onClear).not.toHaveBeenCalled();
    const firstDialog = useDialog.getState().current;
    expect(firstDialog?.confirm).toBeDefined();
    await act(async () => {
      useDialog.getState().close();
    });
    expect(onClear).not.toHaveBeenCalled();

    // 第二次点击 -> 确认清空，触发 onClear
    await act(async () => {
      clearBtn?.click();
    });
    const secondDialog = useDialog.getState().current;
    expect(secondDialog?.confirm?.okLabel).toBe('清空');
    await act(async () => {
      secondDialog?.confirm?.resolve(true);
      useDialog.setState({ current: null });
    });
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('二次确认期间分段发生变化时，确认结果不再误清当前内容', async () => {
    const firstSegs: MfSeg[] = [{ t: 'text', id: 's1', text: '旧会话草稿' }];
    const nextSegs: MfSeg[] = [{ t: 'text', id: 's2', text: '新会话草稿' }];
    const onClear = vi.fn();
    const { host, rerender } = mountPanel({ segs: firstSegs, onClear });

    const clearBtn = host.querySelector<HTMLButtonElement>('.composer-element-clear');
    await act(async () => {
      clearBtn?.click();
    });
    const pendingDialog = useDialog.getState().current;
    expect(pendingDialog?.confirm).toBeDefined();

    rerender({ segs: nextSegs });
    await act(async () => {
      pendingDialog?.confirm?.resolve(true);
      useDialog.setState({ current: null });
    });
    expect(onClear).not.toHaveBeenCalled();
  });
});
