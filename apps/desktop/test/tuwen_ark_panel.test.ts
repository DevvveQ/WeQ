import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TuwenArkPanel } from '../src/renderer/src/im-template/template/tuwenArkPanel';
import { isQqActionSupportedOn, qqActionUnavailableOn } from '../src/shared/qq_action_availability';
import {
  isTencentPreviewImageHost,
  linkCardDraftProblem,
  prefillEmptyLinkCard,
  previewImageDomainWarning,
  PREVIEW_WHITELIST_WARNING,
} from '../src/renderer/src/im-template/template/tuwenArkPanel.shared';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function inputByPlaceholder(placeholder: string): HTMLInputElement {
  return host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
}

function buttonByText(text: string): HTMLButtonElement {
  return [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
    button.textContent?.includes(text),
  )!;
}

describe('tuwenArkPanel helpers', () => {
  it('图文 Ark 仅对 Windows 开放，其它停用项保持原样', () => {
    expect(isQqActionSupportedOn('sendTuwenArk', 'win32')).toBe(true);
    expect(isQqActionSupportedOn('sendTuwenArk', 'linux')).toBe(false);
    expect(qqActionUnavailableOn('sendTuwenArk', 'darwin')).toContain('仅支持 Windows');
    expect(qqActionUnavailableOn('sendTuwenArk', undefined)).toContain('仅支持 Windows');
    expect(isQqActionSupportedOn('sendGroupSignup', 'win32')).toBe(false);
  });

  it('区分腾讯白名单域名与第三方预览图域名', () => {
    expect(isTencentPreviewImageHost('qq.ugcimg.cn')).toBe(true);
    expect(isTencentPreviewImageHost('mat1.gtimg.com')).toBe(true);
    expect(isTencentPreviewImageHost('tangram-1251316161.file.myqcloud.com')).toBe(true);
    expect(isTencentPreviewImageHost('evilqq.com')).toBe(false);
    expect(isTencentPreviewImageHost('example.com')).toBe(false);
    expect(previewImageDomainWarning('https://qq.ugcimg.cn/v1/a')).toBeNull();
    expect(previewImageDomainWarning('https://example.com/a.png')).toBe(PREVIEW_WHITELIST_WARNING);
    expect(previewImageDomainWarning('')).toBeNull();
  });

  it('预填充只填空字段，不覆盖用户已有内容', () => {
    const draft = { jumpUrl: 'https://a.test', title: '自己写的', desc: '', previewUrl: '' };
    expect(
      prefillEmptyLinkCard(draft, {
        title: '网页标题',
        desc: '网页简介',
        previewUrl: 'https://qq.ugcimg.cn/v1/a',
      }),
    ).toEqual({
      jumpUrl: 'https://a.test',
      title: '自己写的',
      desc: '网页简介',
      previewUrl: 'https://qq.ugcimg.cn/v1/a',
    });
    expect(
      linkCardDraftProblem({ jumpUrl: 'https://a.test', title: '标题', desc: '', previewUrl: '' }),
    ).toBeNull();
  });
});

describe('TuwenArkPanel', () => {
  it('获取预览期间显示 shimmer 骨架，返回后预填空字段并保留已有修改', async () => {
    let resolveFetch!: (value: { title: string; desc: string; previewUrl: string }) => void;
    const onFetchUrlInfo = vi.fn(
      () =>
        new Promise<{ title: string; desc: string; previewUrl: string }>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const onSend = vi.fn(async () => {});
    act(() => {
      root.render(
        h(TuwenArkPanel, {
          disabled: false,
          disabledHint: '',
          onFetchUrlInfo,
          onSend,
          onClose: vi.fn(),
        }),
      );
    });

    const urlInput = inputByPlaceholder('https://');
    act(() => setInputValue(urlInput, 'https://github.com/DevvveQ/WeQ'));
    act(() => setInputValue(inputByPlaceholder('标题'), '先写的标题'));
    act(() => buttonByText('获取预览').click());

    expect(onFetchUrlInfo).toHaveBeenCalledWith({ url: 'https://github.com/DevvveQ/WeQ' });
    expect(host.querySelector('.ark-preview-skeleton')).not.toBeNull();
    expect(host.querySelectorAll('.ark-preview-skeleton .skel-block').length).toBeGreaterThan(0);

    await act(async () => {
      resolveFetch({
        title: '网页标题',
        desc: '网页简介',
        previewUrl: 'https://qq.ugcimg.cn/v1/preview',
      });
      await Promise.resolve();
    });

    expect(host.querySelector('.ark-preview-skeleton')).toBeNull();
    expect(inputByPlaceholder('标题').value).toBe('先写的标题');
    expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('网页简介');
    expect(inputByPlaceholder('预览图 URL（留空用默认图）').value).toBe(
      'https://qq.ugcimg.cn/v1/preview',
    );
    expect(host.querySelector('.weq-ark-container')).not.toBeNull();
    expect(host.textContent).not.toContain(PREVIEW_WHITELIST_WARNING);
  });

  it('修改预览图到第三方域名时提示腾讯白名单，并发送当前字段', async () => {
    const onSend = vi.fn(async () => {});
    act(() => {
      root.render(
        h(TuwenArkPanel, {
          disabled: false,
          disabledHint: '',
          onFetchUrlInfo: vi.fn(async () => ({
            title: '网页标题',
            desc: '网页简介',
            previewUrl: 'https://qq.ugcimg.cn/v1/preview',
          })),
          onSend,
          onClose: vi.fn(),
        }),
      );
    });

    const urlInput = inputByPlaceholder('https://');
    act(() => setInputValue(urlInput, 'https://github.com/DevvveQ/WeQ'));
    await act(async () => {
      buttonByText('获取预览').click();
      await Promise.resolve();
    });
    const previewInput = inputByPlaceholder('预览图 URL（留空用默认图）');
    expect(previewInput.value).toBe('https://qq.ugcimg.cn/v1/preview');

    act(() => setInputValue(previewInput, 'https://example.com/a.png'));
    expect(host.querySelector('.tuwen-domain-warning')?.textContent).toContain(
      PREVIEW_WHITELIST_WARNING,
    );

    act(() => setInputValue(previewInput, 'https://qq.ugcimg.cn/v1/another.png'));
    expect(host.querySelector('.tuwen-domain-warning')).toBeNull();

    await act(async () => {
      buttonByText('发送').click();
      await Promise.resolve();
    });
    expect(onSend).toHaveBeenCalledWith({
      type: 'tuwen',
      jumpUrl: 'https://github.com/DevvveQ/WeQ',
      title: '网页标题',
      desc: '网页简介',
      previewUrl: 'https://qq.ugcimg.cn/v1/another.png',
    });
  });

  it('修改链接会忽略还在途的旧预览结果', async () => {
    let resolveFetch!: (value: { title: string; desc: string; previewUrl: string }) => void;
    const onFetchUrlInfo = vi.fn(
      () =>
        new Promise<{ title: string; desc: string; previewUrl: string }>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    act(() => {
      root.render(
        h(TuwenArkPanel, {
          disabled: false,
          disabledHint: '',
          onFetchUrlInfo,
          onSend: vi.fn(async () => {}),
          onClose: vi.fn(),
        }),
      );
    });
    const urlInput = inputByPlaceholder('https://');
    act(() => setInputValue(urlInput, 'https://first.test/'));
    act(() => buttonByText('获取预览').click());
    expect(host.querySelector('.ark-preview-skeleton')).not.toBeNull();

    act(() => setInputValue(urlInput, 'https://second.test/'));
    await act(async () => {
      resolveFetch({
        title: '旧结果',
        desc: '旧简介',
        previewUrl: 'https://qq.ugcimg.cn/v1/old',
      });
      await Promise.resolve();
    });

    expect(inputByPlaceholder('标题').value).toBe('');
    expect(host.querySelector('.ark-preview-skeleton')).toBeNull();
  });

  it('空字段不能发送并显示简短提示', async () => {
    const onSend = vi.fn(async () => {});
    act(() => {
      root.render(
        h(TuwenArkPanel, {
          disabled: false,
          disabledHint: '',
          onFetchUrlInfo: vi.fn(),
          onSend,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      buttonByText('发送').click();
      await Promise.resolve();
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(host.querySelector('.ark-foot-hint.is-error')?.textContent).toContain(
      '需要 http/https 链接',
    );
  });
});
