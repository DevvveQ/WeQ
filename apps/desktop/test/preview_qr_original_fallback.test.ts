import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QrDecodeResult } from '../src/shared/qr_decode';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import { PreviewQr } from '../src/renderer/src/components/usePreviewQr';
import { useToast } from '../src/renderer/src/components/Toast.shared';
import { RenderDocumentContext } from '../src/renderer/src/lib/renderDocument';

const mocks = vi.hoisted(() => ({
  scanImageQrCodes: vi.fn(),
}));

vi.mock('../src/renderer/src/lib/qrImageScan', () => ({
  getCachedQrResult: () => null,
  scanImageQrCodes: mocks.scanImageQrCodes,
}));

const EMPTY_RESULT: QrDecodeResult = { imageWidth: 320, imageHeight: 240, codes: [] };
const FOUND_RESULT: QrDecodeResult = {
  imageWidth: 1200,
  imageHeight: 900,
  codes: [
    {
      data: 'https://example.invalid/qr',
      kind: 'url',
      url: 'https://example.invalid/qr',
      bounds: { x: 100, y: 100, width: 200, height: 200 },
    },
  ],
};

let root: Root;
let host: HTMLDivElement;
let frame: HTMLDivElement;
let actions: HTMLSpanElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.scanImageQrCodes.mockReset();
  useDialog.getState().close();
  useToast.setState({ toasts: [], leaving: [] });
  host = document.createElement('div');
  frame = document.createElement('div');
  actions = document.createElement('span');
  host.append(frame, actions);
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useDialog.getState().close();
  useToast.setState({ toasts: [], leaving: [] });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('图片预览二维码识别原图回退', () => {
  it('非省流量模式下缩略图未识别到二维码时自动下载原图并重新识别', async () => {
    mocks.scanImageQrCodes.mockResolvedValueOnce(EMPTY_RESULT).mockResolvedValueOnce(FOUND_RESULT);
    const loadOriginal = vi.fn(async () => '/_media/pic?v=original');

    act(() => {
      root.render(
        createElement(
          RenderDocumentContext.Provider,
          { value: document },
          createElement(PreviewQr, {
            src: '/_media/pic?v=thumb',
            itemKey: 'pic:1',
            originalFallback: {
              sizeLabel: '（1.25 MiB）',
              dataSaver: false,
              downloading: false,
              loadOriginal,
            },
            getImage: () => null,
            ownerDocument: document,
            frame,
            actions,
            size: { width: 320, height: 240 },
            ready: true,
          }),
        ),
      );
    });

    await flushMicrotasks();
    await act(async () => {
      actions.querySelector('button')!.click();
    });
    await flushMicrotasks();

    expect(useDialog.getState().current).toBeNull();
    expect(loadOriginal).toHaveBeenCalledOnce();
    expect(mocks.scanImageQrCodes).toHaveBeenCalledTimes(2);
    expect(mocks.scanImageQrCodes.mock.calls[0]?.[0]).toMatchObject({
      src: '/_media/pic?v=thumb',
      localOnly: true,
    });
    expect(mocks.scanImageQrCodes.mock.calls[1]?.[0]).toMatchObject({
      src: '/_media/pic?v=original',
    });
    expect(host.textContent).toContain('https://example.invalid/qr');
  });

  it('省流量模式下缩略图未识别到二维码时先弹窗询问，取消时不下载原图', async () => {
    mocks.scanImageQrCodes.mockResolvedValueOnce(EMPTY_RESULT);
    const loadOriginal = vi.fn(async () => '/_media/pic?v=original');

    act(() => {
      root.render(
        createElement(
          RenderDocumentContext.Provider,
          { value: document },
          createElement(PreviewQr, {
            src: '/_media/pic?v=thumb',
            itemKey: 'pic:2',
            originalFallback: {
              sizeLabel: '（2.50 MiB）',
              dataSaver: true,
              downloading: false,
              loadOriginal,
            },
            getImage: () => null,
            ownerDocument: document,
            frame,
            actions,
            size: { width: 320, height: 240 },
            ready: true,
          }),
        ),
      );
    });

    await flushMicrotasks();
    await act(async () => {
      actions.querySelector('button')!.click();
    });
    await flushMicrotasks();

    const dialog = useDialog.getState().current;
    expect(dialog?.title).toBe('下载原图以识别二维码？');
    expect(String(dialog?.message)).toContain('省流量模式');
    expect(String(dialog?.message)).toContain('2.50 MiB');
    expect(loadOriginal).not.toHaveBeenCalled();

    act(() => useDialog.getState().close());
    await flushMicrotasks();

    expect(loadOriginal).not.toHaveBeenCalled();
    expect(mocks.scanImageQrCodes).toHaveBeenCalledTimes(1);
  });

  it('省流量模式下用户确认后下载原图并继续识别', async () => {
    mocks.scanImageQrCodes.mockResolvedValueOnce(EMPTY_RESULT).mockResolvedValueOnce(FOUND_RESULT);
    const loadOriginal = vi.fn(async () => '/_media/pic?v=original');

    act(() => {
      root.render(
        createElement(
          RenderDocumentContext.Provider,
          { value: document },
          createElement(PreviewQr, {
            src: '/_media/pic?v=thumb',
            itemKey: 'pic:3',
            originalFallback: {
              sizeLabel: '（1.00 MiB）',
              dataSaver: true,
              downloading: false,
              loadOriginal,
            },
            getImage: () => null,
            ownerDocument: document,
            frame,
            actions,
            size: { width: 320, height: 240 },
            ready: true,
          }),
        ),
      );
    });

    await flushMicrotasks();
    await act(async () => {
      actions.querySelector('button')!.click();
    });
    await flushMicrotasks();

    const dialog = useDialog.getState().current;
    expect(dialog?.confirm).toBeDefined();
    await act(async () => {
      dialog!.confirm!.resolve(true);
    });
    await flushMicrotasks();

    expect(loadOriginal).toHaveBeenCalledOnce();
    expect(mocks.scanImageQrCodes).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('https://example.invalid/qr');
  });
});
