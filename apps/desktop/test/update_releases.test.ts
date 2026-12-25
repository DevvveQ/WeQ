// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveUpdateRelease, selectUpdateRelease } from '../src/main/update/releases';

const release = (tag_name: string, prerelease = false, draft = false) => ({
  tag_name,
  prerelease,
  draft,
  published_at: '2026-11-11T00:00:00Z',
  assets: [{ name: 'latest-mac.yml' }],
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('正式版与测试版更新选择', () => {
  it('纯数字测试发布也受开关控制，不依赖 API 返回顺序', () => {
    const data = [
      release('v2.6.1'),
      release('v2.7.0', true),
      release('v3.0.0', false, true),
      release('v2.8.0-beta.1'),
    ];
    expect(selectUpdateRelease(data, false, 'latest-mac.yml').version).toBe('2.6.1');
    expect(selectUpdateRelease(data, true, 'latest-mac.yml').version).toBe('2.8.0-beta.1');
    expect(() => selectUpdateRelease([release('v2.7.0', true)], false, 'latest-mac.yml')).toThrow();
  });
  it('排除无发布时间或缺少本平台清单的发布', () => {
    expect(() =>
      selectUpdateRelease([{ ...release('v3.0.0'), published_at: null }], true, 'latest-mac.yml'),
    ).toThrow();
    expect(() => selectUpdateRelease([release('v3.0.0')], true, 'latest.yml')).toThrow();
  });
  it('支持 beta 清单，选择后固定到具体标签', () => {
    expect(
      selectUpdateRelease(
        [{ ...release('v3.0.0-beta.2', true), assets: [{ name: 'beta-mac.yml' }] }],
        true,
        'latest-mac.yml',
      ),
    ).toMatchObject({ tag: 'v3.0.0-beta.2', manifest: 'beta-mac.yml', channel: 'beta' });
  });
});

describe('直连 GitHub API 回退错误包装', () => {
  function stubFeedMissThenApi(apiHandler: () => Promise<Response>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('api.github.com')) return apiHandler();
        return new Response('Not Found', { status: 404 });
      }),
    );
  }

  it('直连网络失败时翻译为可读中文并提示手动下载', async () => {
    stubFeedMissThenApi(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(resolveUpdateRelease(false, 'latest-mac.yml', true)).rejects.toThrow(
      /无法连接 GitHub 读取发布版本.*手动下载/,
    );
  });

  it('直连超时时翻译为超时中文提示并附手动下载', async () => {
    stubFeedMissThenApi(async () => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    });
    await expect(resolveUpdateRelease(false, 'latest-mac.yml', true)).rejects.toThrow(
      /连接 GitHub 读取发布版本超时.*手动下载/,
    );
  });

  it('直连返回 403/502 或非法 JSON 时输出可读中文错误', async () => {
    stubFeedMissThenApi(async () => new Response('rate limited', { status: 403 }));
    await expect(resolveUpdateRelease(false, 'latest-mac.yml', true)).rejects.toThrow(
      /GitHub API 请求受限（HTTP 403）.*手动下载/,
    );

    stubFeedMissThenApi(async () => new Response('<html>blocked</html>', { status: 200 }));
    await expect(resolveUpdateRelease(false, 'latest-mac.yml', true)).rejects.toThrow(
      /无法解析 GitHub 读取发布版本结果.*手动下载/,
    );
  });
});
