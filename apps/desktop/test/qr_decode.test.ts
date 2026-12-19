import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import QRCode from 'qrcode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareZXingModule as prepareWriter, writeBarcode } from 'zxing-wasm/writer';
import { decodeQrFromRgba } from '../src/main/qr_decode_engine';
import {
  classifyQrContent,
  parseAppSchemeQr,
  parseGeoQr,
  parseSmsQr,
  parseVCardOrMeCard,
  parseWifiQr,
  qrFormatLabel,
} from '../src/shared/qr_decode';
import { MediaPreview, type PreviewMedia } from '../src/renderer/src/components/MediaPreview';
import { QrResultModalHost } from '../src/renderer/src/components/QrResultModalHost';
import { MessageContextMenu } from '../src/renderer/src/im-template/template/messageContextMenu';
import { clearQrScanCache } from '../src/renderer/src/lib/qrImageScan';
import { messageMediaKey, messageMediaTarget } from '../src/renderer/src/lib/messageMediaTarget';
import { useToast } from '../src/renderer/src/components/Toast.shared';

const mocks = vi.hoisted(() => ({
  scanImage: vi.fn(),
  openExternal: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/renderer/src/hooks/useExportSavePolicy', () => ({
  useExportSavePolicy: () => ({
    binding: null,
    settings: { isLoading: false },
    isCurrent: () => true,
    policy: { mode: 'before' },
  }),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  client: {
    backgroundTasks: {
      onTaskPage: {
        subscribe: (_: unknown, handler: { onData(id: string): void }) => {
          handler.onData('qr-test-page');
          return { unsubscribe() {} };
        },
      },
    },
    qrScan: {
      scanImage: { mutate: mocks.scanImage },
    },
    help: {
      openExternal: { mutate: mocks.openExternal },
    },
  },
  trpc: {
    useUtils: () => ({}),
    account: {
      getGroupAlbumAccessState: { useQuery: () => ({ data: undefined }) },
      ocrCacheLookup: { useQuery: () => ({ data: undefined }) },
      ocrChatImage: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
  },
}));

let writerReady: Promise<void> | null = null;
async function ensureWriter() {
  if (!writerReady) {
    writerReady = (async () => {
      const require = createRequire(import.meta.url);
      const bytes = await readFile(require.resolve('zxing-wasm/writer/zxing_writer.wasm'));
      await prepareWriter({
        overrides: {
          wasmBinary: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        },
        fireImmediately: true,
      });
    })();
  }
  return writerReady;
}

/** 用 qrcode 模块直接生成无依赖的合成 RGBA 二维码位图，用于真实解码回路验证。 */
function renderQrRgba(
  text: string,
  options: {
    scale?: number;
    margin?: number;
    transparentBg?: boolean;
    invertedWhiteOnTransparent?: boolean;
    dotMatrix?: boolean;
    fg?: [number, number, number];
    bg?: [number, number, number];
  } = {},
) {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const scale = options.scale ?? 6;
  const margin = options.margin ?? 4;
  const modules = qr.modules.size;
  const size = (modules + margin * 2) * scale;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const fg = options.fg ?? (options.invertedWhiteOnTransparent ? [255, 255, 255] : [0, 0, 0]);
  const bg = options.bg ?? [255, 255, 255];
  const bgAlpha = options.transparentBg || options.invertedWhiteOnTransparent ? 0 : 255;

  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bg[0];
    rgba[i + 1] = bg[1];
    rgba[i + 2] = bg[2];
    rgba[i + 3] = bgAlpha;
  }

  for (let my = 0; my < modules; my += 1) {
    for (let mx = 0; mx < modules; mx += 1) {
      if (qr.modules.get(my, mx) !== 1) continue;
      if (options.dotMatrix) {
        const cx = (mx + margin + 0.5) * scale;
        const cy = (my + margin + 0.5) * scale;
        const radius = scale * 0.36;
        for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y += 1) {
          for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x += 1) {
            if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) {
              const offset = (y * size + x) * 4;
              rgba[offset] = fg[0];
              rgba[offset + 1] = fg[1];
              rgba[offset + 2] = fg[2];
              rgba[offset + 3] = 255;
            }
          }
        }
      } else {
        for (let y = (my + margin) * scale; y < (my + margin + 1) * scale; y += 1) {
          for (let x = (mx + margin) * scale; x < (mx + margin + 1) * scale; x += 1) {
            const offset = (y * size + x) * 4;
            rgba[offset] = fg[0];
            rgba[offset + 1] = fg[1];
            rgba[offset + 2] = fg[2];
            rgba[offset + 3] = 255;
          }
        }
      }
    }
  }
  return { rgba, width: size, height: size };
}

function stitchHorizontal(
  left: { rgba: Uint8ClampedArray; width: number; height: number },
  right: { rgba: Uint8ClampedArray; width: number; height: number },
  gap = 32,
) {
  const width = left.width + gap + right.width;
  const height = Math.max(left.height, right.height);
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(255);
  const blit = (
    src: { rgba: Uint8ClampedArray; width: number; height: number },
    offsetX: number,
  ) => {
    for (let y = 0; y < src.height; y += 1) {
      for (let x = 0; x < src.width; x += 1) {
        const si = (y * src.width + x) * 4;
        const di = (y * width + (offsetX + x)) * 4;
        rgba[di] = src.rgba[si]!;
        rgba[di + 1] = src.rgba[si + 1]!;
        rgba[di + 2] = src.rgba[si + 2]!;
        rgba[di + 3] = src.rgba[si + 3]!;
      }
    }
  };
  blit(left, 0);
  blit(right, left.width + gap);
  return { rgba, width, height };
}

function blitAt(
  canvas: Uint8ClampedArray,
  canvasWidth: number,
  src: { rgba: Uint8ClampedArray; width: number; height: number },
  ox: number,
  oy: number,
) {
  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      const si = (y * src.width + x) * 4;
      const di = ((oy + y) * canvasWidth + (ox + x)) * 4;
      canvas[di] = src.rgba[si]!;
      canvas[di + 1] = src.rgba[si + 1]!;
      canvas[di + 2] = src.rgba[si + 2]!;
      canvas[di + 3] = src.rgba[si + 3]!;
    }
  }
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('qr_decode 核心解码与分类', () => {
  it('能准确识别单码链接、透明背景码与同一张图里的多个二维码', async () => {
    const single = renderQrRgba('https://example.invalid/weq?from=qr');
    const singleResult = await decodeQrFromRgba(single.rgba, single.width, single.height);
    expect(singleResult.codes).toHaveLength(1);
    expect(singleResult.codes[0]).toMatchObject({
      data: 'https://example.invalid/weq?from=qr',
      format: 'QRCode',
      kind: 'url',
      url: 'https://example.invalid/weq?from=qr',
    });

    const transparent = renderQrRgba('WIFI:T:WPA;S:WeQ\\;Lab;P:pass\\:123;H:true;;', {
      transparentBg: true,
    });
    const wifiResult = await decodeQrFromRgba(
      transparent.rgba,
      transparent.width,
      transparent.height,
    );
    expect(wifiResult.codes).toHaveLength(1);
    expect(wifiResult.codes[0]?.wifi).toEqual({
      ssid: 'WeQ;Lab',
      password: 'pass:123',
      security: 'WPA',
      hidden: true,
    });

    const combined = stitchHorizontal(
      renderQrRgba('https://example.invalid/one'),
      renderQrRgba('plain-qr-payload-two'),
    );
    const multi = await decodeQrFromRgba(combined.rgba, combined.width, combined.height);
    expect(multi.codes.map((item) => item.data).sort()).toEqual([
      'https://example.invalid/one',
      'plain-qr-payload-two',
    ]);
  });

  it('能救回贴边低对比度、透明底白码、圆点艺术码与海报一大一小双码', async () => {
    const tightLowContrast = renderQrRgba('https://example.invalid/tight', {
      margin: 0,
      scale: 6,
      fg: [145, 150, 160],
      bg: [225, 230, 235],
    });
    const rTight = await decodeQrFromRgba(
      tightLowContrast.rgba,
      tightLowContrast.width,
      tightLowContrast.height,
    );
    expect(rTight.codes.map((c) => c.data)).toEqual(['https://example.invalid/tight']);

    const invertedWhite = renderQrRgba('https://example.invalid/white-alpha', {
      invertedWhiteOnTransparent: true,
      margin: 2,
      scale: 6,
    });
    const rInv = await decodeQrFromRgba(
      invertedWhite.rgba,
      invertedWhite.width,
      invertedWhite.height,
    );
    expect(rInv.codes.map((c) => c.data)).toEqual(['https://example.invalid/white-alpha']);

    const dots = renderQrRgba('https://example.invalid/dot-qr', {
      dotMatrix: true,
      margin: 1,
      scale: 12,
      fg: [30, 30, 30],
    });
    const rDots = await decodeQrFromRgba(dots.rgba, dots.width, dots.height);
    expect(rDots.codes.map((c) => c.data)).toEqual(['https://example.invalid/dot-qr']);

    const width = 1080;
    const height = 1920;
    const poster = new Uint8ClampedArray(width * height * 4);
    poster.fill(245);
    blitAt(
      poster,
      width,
      renderQrRgba('https://example.invalid/poster-big', { scale: 12, margin: 0 }),
      180,
      180,
    );
    blitAt(
      poster,
      width,
      renderQrRgba('https://example.invalid/poster-small', { scale: 4, margin: 0 }),
      860,
      1720,
    );
    const rPoster = await decodeQrFromRgba(poster, width, height);
    expect(rPoster.codes.map((c) => c.data).sort()).toEqual([
      'https://example.invalid/poster-big',
      'https://example.invalid/poster-small',
    ]);
  });

  it('支持非 QR 码制（DataMatrix / Aztec / PDF417 / Code128 / EAN-13）', async () => {
    await ensureWriter();
    const cases: Array<{
      format: 'DataMatrix' | 'Aztec' | 'PDF417' | 'Code128' | 'EAN13';
      text: string;
      expected: string;
    }> = [
      { format: 'DataMatrix', text: 'DM-WEQ-2026', expected: 'DM-WEQ-2026' },
      { format: 'Aztec', text: 'AZTEC-WEQ', expected: 'AZTEC-WEQ' },
      { format: 'PDF417', text: 'PDF417-WEQ-TEST', expected: 'PDF417-WEQ-TEST' },
      { format: 'Code128', text: 'SF1234567890', expected: 'SF1234567890' },
      { format: 'EAN13', text: '690123456789', expected: '6901234567892' },
    ];
    for (const item of cases) {
      const encoded = await writeBarcode(item.text, {
        format: item.format,
        scale: 4,
        withQuietZones: true,
        withHRT: false,
      });
      expect(encoded.error).toBe('');
      const bytes = Buffer.from(await encoded.image!.arrayBuffer());
      // writeBarcode 默认输出 PNG Blob，转为 Buffer 再由 sharp 解为 RGBA 验证完整解码。
      const { default: sharp } = await import('sharp');
      const { data, info } = await sharp(bytes)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const result = await decodeQrFromRgba(
        new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
        info.width,
        info.height,
      );
      expect(result.codes.length, item.format).toBeGreaterThanOrEqual(1);
      expect(result.codes[0]?.data, item.format).toBe(item.expected);
      expect(qrFormatLabel(result.codes[0]?.format)).not.toBe('');
    }
  });

  it('只将 http(s) 识别为可打开链接，并解析名片/短信/位置/应用 scheme', () => {
    expect(classifyQrContent('javascript:alert(1)')).toEqual({ kind: 'text' });
    expect(classifyQrContent('file:///etc/passwd')).toEqual({ kind: 'text' });
    expect(classifyQrContent('mailto:test@example.invalid')).toEqual({ kind: 'mailto' });
    expect(parseWifiQr('WIFI:T:nopass;S:Guest;;')).toEqual({
      ssid: 'Guest',
      password: '',
      security: 'nopass',
      hidden: false,
    });
    expect(
      parseVCardOrMeCard('BEGIN:VCARD\nVERSION:3.0\nFN:张三\nORG:WeQ\nTEL:13800138000\nEND:VCARD'),
    ).toEqual({ name: '张三', org: 'WeQ', phone: '13800138000' });
    expect(parseVCardOrMeCard('MECARD:N:李,四;TEL:13900139000;EMAIL:a@b.cn;;')).toEqual({
      name: '李 四',
      phone: '13900139000',
      email: 'a@b.cn',
    });
    expect(parseSmsQr('SMSTO:10086:CXLL')).toEqual({ phone: '10086', body: 'CXLL' });
    expect(parseSmsQr('sms:10010?body=Hello')).toEqual({ phone: '10010', body: 'Hello' });
    expect(parseGeoQr('geo:31.2304,121.4737')).toEqual({ lat: 31.2304, lng: 121.4737 });
    expect(parseGeoQr('geo:999,121')).toBeNull();
    expect(parseAppSchemeQr('weixin://dl/business/?t=abc')).toEqual({
      scheme: 'weixin',
      appName: '微信',
    });
    expect(classifyQrContent('mqqapi://card/show_pslcard')).toMatchObject({
      kind: 'app',
      app: { scheme: 'mqqapi', appName: 'QQ' },
    });
  });
});

describe('预览与消息菜单二维码自动探测与交互', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearQrScanCache();
    mocks.scanImage.mockReset();
    mocks.openExternal.mockReset();
    mocks.openExternal.mockResolvedValue({ ok: true });
    useToast.setState({ toasts: [], leaving: [] });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    clearQrScanCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('图片预览打开时自动本地探测：命中突出显示并展示码制，无码原图隐藏按钮，迟到结果不串图', async () => {
    let finishFirst!: (value: unknown) => void;
    mocks.scanImage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        codes: [
          {
            data: 'https://example.invalid/next',
            format: 'DataMatrix',
            kind: 'url',
            url: 'https://example.invalid/next',
            bounds: { x: 2, y: 2, width: 20, height: 20 },
          },
        ],
        imageWidth: 40,
        imageHeight: 40,
      })
      .mockResolvedValueOnce({ codes: [], imageWidth: 80, imageHeight: 80 });

    const items: PreviewMedia[] = [
      { key: 'a', src: 'weq-media://pic?t=1&name=a.png', kind: 'image', title: '图A' },
      { key: 'b', src: 'weq-media://pic?t=2&name=b.png', kind: 'image', title: '图B' },
      { key: 'c', src: 'weq-media://pic?t=3&name=c.png', kind: 'image', title: '图C' },
    ];
    act(() => root.render(h(MediaPreview, { items, onClose: vi.fn() })));
    const img = () => document.querySelector<HTMLImageElement>('.weq-lightbox-image')!;
    act(() => img().dispatchEvent(new Event('load')));

    // 自动探测期间不闪烁占位按钮，且只发起 localOnly 探测。
    expect(mocks.scanImage).toHaveBeenCalledWith({
      src: 'weq-media://pic?t=1&name=a.png&intent=interactive',
      localOnly: true,
    });
    expect(document.querySelector('[aria-label="识别二维码"]')).toBeNull();

    // 切到图B后，图A的迟到结果不会覆盖图B。
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="下一项媒体"]')!.click());
    act(() => img().dispatchEvent(new Event('load')));
    await flushMicrotasks();

    await act(async () =>
      finishFirst({
        codes: [
          {
            data: 'stale-qr',
            kind: 'text',
            bounds: { x: 0, y: 0, width: 10, height: 10 },
          },
        ],
        imageWidth: 20,
        imageHeight: 20,
      }),
    );
    await flushMicrotasks();

    const detectedBtn = document.querySelector<HTMLButtonElement>('[aria-label="查看二维码结果"]');
    expect(detectedBtn).not.toBeNull();
    expect(detectedBtn!.classList.contains('is-detected')).toBe(true);
    await act(async () => detectedBtn!.click());
    const panel = document.querySelector('.weq-qr-panel');
    expect(panel?.textContent).toContain('https://example.invalid/next');
    expect(panel?.textContent).toContain('DataMatrix');
    await act(async () =>
      panel!.querySelector<HTMLButtonElement>('[title="在浏览器中打开链接"]')!.click(),
    );
    expect(mocks.openExternal).toHaveBeenCalledWith({ url: 'https://example.invalid/next' });

    // 切到图C：完整图片确认无码后隐藏入口。
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="下一项媒体"]')!.click());
    act(() => img().dispatchEvent(new Event('load')));
    await flushMicrotasks();
    expect(document.querySelector('[aria-label="识别二维码"]')).toBeNull();
    expect(document.querySelector('[aria-label="查看二维码结果"]')).toBeNull();
  });

  it('文件图片菜单本地探测无码时隐藏入口；未缓存时保留手动入口且普通文件无此入口', async () => {
    mocks.scanImage.mockResolvedValueOnce({ codes: [], imageWidth: 32, imageHeight: 32 });
    const file = {
      type: 'file',
      data: {
        fileName: 'qr.png',
        fileToken: 'file-token',
        fileThumbLocalPath: '::NTOSFull::/synthetic/thumb.jpg',
      },
    };
    const message = {
      id: 'm1',
      msgId: '101',
      conversationId: 'u_peer',
      senderId: 'u_peer',
      senderName: '好友',
      text: '[文件]',
      createdAt: '2026-12-03T00:00:00.000Z',
      qqElements: [file],
    };
    const target = messageMediaTarget(message)!;
    expect(target.kind).toBe('file');
    expect(new URL(target.url!).searchParams.get('path')).toBe('/synthetic/thumb.jpg');
    act(() =>
      root.render(
        h(MessageContextMenu, {
          state: { message, x: 10, y: 10, mediaTarget: target },
          onCopy: vi.fn(),
          onClose: vi.fn(),
        }),
      ),
    );
    // 探测完成前不闪烁占位按钮，避免普通图片右键菜单先出现再消失。
    expect(document.querySelector('[aria-label="识别二维码"]')).toBeNull();
    await flushMicrotasks();
    expect(mocks.scanImage).toHaveBeenCalledOnce();
    expect(mocks.scanImage).toHaveBeenCalledWith({ src: target.url, localOnly: true });
    expect(new URL(mocks.scanImage.mock.calls[0]![0].src).hostname).toBe('localfile');
    // 确认无码后隐藏右键菜单项
    expect(document.querySelector('[aria-label="识别二维码"]')).toBeNull();
    expect(
      messageMediaTarget({
        ...message,
        qqElements: [{ type: 'file', data: { fileName: 'sample.txt', fileToken: 'file-token' } }],
      })?.url,
    ).toBeUndefined();
  });

  it('无声明路径的文件图片只在实际加载后使用当前图片地址识别二维码', async () => {
    const file = { type: 'file', data: { fileName: 'qr.png', fileToken: 'file-token' } };
    const message = {
      id: 'm1',
      msgId: '101',
      conversationId: 'u_peer',
      senderId: 'u_peer',
      senderName: '好友',
      text: '[文件]',
      createdAt: '2026-12-03T00:00:00.000Z',
      qqElements: [file],
    };
    expect(messageMediaTarget(message)?.url).toBeUndefined();
    const wrapper = document.createElement('span');
    wrapper.dataset.messageMediaKey = messageMediaKey(file);
    wrapper.dataset.fileImageReady = 'true';
    const image = document.createElement('img');
    image.className = 'qq-media-image';
    image.src = 'weq-media://filethumb?msgId=101&token=file-token&name=qr.png';
    Object.defineProperty(image, 'currentSrc', { configurable: true, value: image.src });
    wrapper.append(image);
    host.append(wrapper);
    expect(messageMediaTarget(message, image)?.url).toBe(image.src);
    wrapper.removeAttribute('data-file-image-ready');
    expect(messageMediaTarget(message, image)?.url).toBeUndefined();
  });

  it('聊天图片右键菜单探测命中后直接复用缓存弹出结果面板，无重复扫描', async () => {
    mocks.scanImage.mockResolvedValue({
      codes: [
        {
          data: 'hello-from-menu',
          format: 'QRCode',
          kind: 'text',
          bounds: { x: 0, y: 0, width: 16, height: 16 },
        },
      ],
      imageWidth: 32,
      imageHeight: 32,
    });
    const message = {
      id: 'm1',
      msgId: '101',
      conversationId: 'u_peer',
      senderId: 'u_peer',
      senderName: '好友',
      text: '[图片]',
      createdAt: '2026-12-03T00:00:00.000Z',
      qqElements: [{ type: 'pic', data: { fileName: 'qr.png', fileToken: 'tok1' } }],
    };
    const target = messageMediaTarget(message)!;
    const onClose = vi.fn();

    act(() =>
      root.render(
        h(
          'div',
          null,
          h(MessageContextMenu, {
            state: { message, x: 10, y: 10, mediaTarget: target },
            onCopy: vi.fn(),
            onClose,
          }),
          h(QrResultModalHost),
        ),
      ),
    );

    await flushMicrotasks();
    const qrButton = document.querySelector<HTMLButtonElement>('[aria-label="识别二维码"]');
    expect(qrButton).not.toBeNull();
    // 异步探测命中的二维码按钮应位于「内容处理与保存」组末尾，不挤动前面的固定项。
    const groupButtons = [
      ...qrButton!.closest('[role="group"]')!.querySelectorAll<HTMLButtonElement>('button'),
    ];
    expect(groupButtons.at(-1)).toBe(qrButton);
    await act(async () => qrButton!.click());
    expect(mocks.scanImage).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.querySelector('.weq-qr-panel')?.textContent).toContain('hello-from-menu');
  });
});
