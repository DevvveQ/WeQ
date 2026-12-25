// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { NetworkFetch } from '@weq/network';
import {
  fetchQqUrlInfo,
  QQ_URL_INFO_ENDPOINT,
  QQ_URL_INFO_MAX_DESC_CHARS,
  QQ_URL_INFO_MAX_TITLE_CHARS,
} from '../src/common/qq_url_info';

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('fetchQqUrlInfo', () => {
  it('请求 QQ 的 get_urlinfoForQQV2 并解析标题 / 简介 / 预览图', async () => {
    const fetcher = vi.fn(
      async () =>
        await Promise.resolve(
          jsonResponse({
            ret: 0,
            msg: 'ok',
            title: '  GitHub - DevvveQ/WeQ  ',
            abstract: 'QQ 数据本地查看、导出与分析工具',
            thumbUrl: 'https://qq.ugcimg.cn/v1/preview',
          }),
        ),
    );
    const result = await fetchQqUrlInfo('https://github.com/DevvveQ/WeQ', {
      fetcher: fetcher as unknown as NetworkFetch,
    });
    expect(result).toEqual({
      title: 'GitHub - DevvveQ/WeQ',
      desc: 'QQ 数据本地查看、导出与分析工具',
      previewUrl: 'https://qq.ugcimg.cn/v1/preview',
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetcher.mock.calls[0]!;
    expect(calledUrl).toBe(
      `${QQ_URL_INFO_ENDPOINT}?url=${encodeURIComponent('https://github.com/DevvveQ/WeQ')}`,
    );
    expect(init?.method).toBe('GET');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('折叠空白并按卡片字段上限裁剪，丢弃无效预览图地址', async () => {
    const fetcher = vi.fn(
      async () =>
        await Promise.resolve(
          jsonResponse({
            ret: 0,
            title: `  ${'标'.repeat(QQ_URL_INFO_MAX_TITLE_CHARS + 10)}  `,
            abstract: `简介\n第二行 ${'述'.repeat(QQ_URL_INFO_MAX_DESC_CHARS)}`,
            thumbUrl: 'javascript:alert(1)',
          }),
        ),
    );
    const result = await fetchQqUrlInfo('https://example.com/page', {
      fetcher: fetcher as unknown as NetworkFetch,
    });
    expect(result.title).toBe('标'.repeat(QQ_URL_INFO_MAX_TITLE_CHARS));
    expect(result.desc).toHaveLength(QQ_URL_INFO_MAX_DESC_CHARS);
    expect(result.desc).toContain('简介 第二行');
    expect(result.previewUrl).toBe('');
  });

  it.each([
    ['非 http(s) 链接', 'ftp://example.com/file'],
    ['非法链接', 'not-a-url'],
    ['过长链接', `https://example.com/${'a'.repeat(520)}`],
    ['空链接', '   '],
  ])('%s 在请求前直接拒绝', async (_label, url) => {
    const fetcher = vi.fn();
    await expect(
      fetchQqUrlInfo(url, { fetcher: fetcher as unknown as NetworkFetch }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('腾讯未抓到网页预览（ret != 0）时抛错而不是返回空卡', async () => {
    const fetcher = vi.fn(
      async () =>
        await Promise.resolve(jsonResponse({ ret: 30007, errTypeCode: 1, msg: 'rich fail' })),
    );
    await expect(
      fetchQqUrlInfo('https://example.invalid/foo', {
        fetcher: fetcher as unknown as NetworkFetch,
      }),
    ).rejects.toThrow('未获取到网页预览');
  });

  it('HTTP 错误和非法响应体都给出简短错误', async () => {
    const httpError = vi.fn(
      async () => await Promise.resolve(new Response('busy', { status: 503 })),
    );
    await expect(
      fetchQqUrlInfo('https://example.com', { fetcher: httpError as unknown as NetworkFetch }),
    ).rejects.toThrow('获取失败（HTTP 503）');

    const invalid = vi.fn(
      async () => await Promise.resolve(new Response('not json', { status: 200 })),
    );
    await expect(
      fetchQqUrlInfo('https://example.com', { fetcher: invalid as unknown as NetworkFetch }),
    ).rejects.toThrow('预览数据无效');
  });
});
