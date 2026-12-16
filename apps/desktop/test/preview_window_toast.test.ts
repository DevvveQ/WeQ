import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '../src/renderer/src/components/Toast';
import { useToast, useToastApi } from '../src/renderer/src/components/Toast.shared';
import { RenderDocumentContext } from '../src/renderer/src/lib/renderDocument';

let root: Root;
let host: HTMLDivElement;
let childDocument: Document;

function TriggerButton({ label, title }: { label: string; title: string }) {
  const toast = useToastApi();
  return createElement(
    'button',
    {
      type: 'button',
      onClick: () => toast.push({ tone: 'success', title }),
    },
    label,
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  useToast.setState({ toasts: [], leaving: [] });
  host = document.createElement('div');
  document.body.append(host);
  childDocument = document.implementation.createHTMLDocument('WeQ · 图片浏览');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useToast.setState({ toasts: [], leaving: [] });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('子窗口横幅路由', () => {
  it('预览子窗口内触发的横幅只显示在预览窗口，不发到主窗口', () => {
    act(() => {
      root.render(
        createElement(
          'div',
          null,
          createElement(ToastHost),
          createElement(TriggerButton, { label: '主窗口按钮', title: '主窗口提示' }),
          createElement(
            RenderDocumentContext.Provider,
            { value: childDocument },
            createElement(ToastHost, { ownerDocument: childDocument }),
            createElement(TriggerButton, { label: '预览窗口按钮', title: '已复制到剪贴板' }),
          ),
        ),
      );
    });

    const previewButton = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === '预览窗口按钮',
    )!;
    act(() => previewButton.click());

    expect(childDocument.body.querySelector('.weq-toast-host')?.textContent).toContain(
      '已复制到剪贴板',
    );
    expect(host.querySelector('.weq-toast-host')).toBeNull();

    const mainButton = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === '主窗口按钮',
    )!;
    act(() => mainButton.click());

    expect(host.querySelector('.weq-toast-host')?.textContent).toContain('主窗口提示');
    expect(host.querySelector('.weq-toast-host')?.textContent).not.toContain('已复制到剪贴板');
    expect(childDocument.body.querySelector('.weq-toast-host')?.textContent).not.toContain(
      '主窗口提示',
    );
  });

  it('预览子窗口卸载后清理该文档绑定的横幅记录', () => {
    act(() => {
      root.render(
        createElement(
          RenderDocumentContext.Provider,
          { value: childDocument },
          createElement(ToastHost, { ownerDocument: childDocument }),
          createElement(TriggerButton, { label: '触发', title: '未识别到二维码' }),
        ),
      );
    });

    act(() => host.querySelector('button')!.click());
    expect(useToast.getState().toasts).toHaveLength(1);
    expect(useToast.getState().toasts[0]?.ownerDocument).toBe(childDocument);

    act(() => root.render(createElement('div')));
    expect(useToast.getState().toasts).toHaveLength(0);
  });
});
