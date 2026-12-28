// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  rankMirrorsByBandwidth,
  resolveBestMirror,
  selectManifestFileName,
} from '../src/main/update/mirrors';

const MAC_MERGED_MANIFEST = `version: 2.8.11
path: weQ-2.8.11-mac-x64.zip
sha512: dummy
releaseDate: '2026-12-26T17:23:19.045Z'
files:
  - url: weQ-2.8.11-mac-x64.zip
    sha512: dummy
    size: 214498939
  - url: weQ-2.8.11-mac-x64.dmg
    sha512: dummy
    size: 221637946
  - url: weQ-2.8.11-mac-arm64.zip
    sha512: dummy
    size: 207254203
  - url: weQ-2.8.11-mac-arm64.dmg
    sha512: dummy
    size: 214336062
`;

const WIN_MANIFEST = `version: 2.8.11
files:
  - url: weQ-2.8.11-setup.exe
    sha512: dummy
    size: 177657457
path: weQ-2.8.11-setup.exe
sha512: dummy
releaseDate: '2026-12-26T17:09:32.720Z'
`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('selectManifestFileName', () => {
  it('macOS 按架构从 files 选择 zip，不误用顶层 x64 path', () => {
    expect(selectManifestFileName(MAC_MERGED_MANIFEST, 'darwin', 'arm64')).toBe(
      'weQ-2.8.11-mac-arm64.zip',
    );
    expect(selectManifestFileName(MAC_MERGED_MANIFEST, 'darwin', 'x64')).toBe(
      'weQ-2.8.11-mac-x64.zip',
    );
  });

  it('macOS arm64 遇到仅含 x64 条目的清单时回退到 x64 zip', () => {
    const x64Only = `version: 1.0.0
path: weQ-1.0.0-mac-x64.dmg
files:
  - url: weQ-1.0.0-mac-x64.dmg
    size: 10
  - url: weQ-1.0.0-mac-x64.zip
    size: 10
`;
    expect(selectManifestFileName(x64Only, 'darwin', 'arm64')).toBe('weQ-1.0.0-mac-x64.zip');
  });

  it('Windows 与 Linux 沿用顶层 path 并去除引号', () => {
    expect(selectManifestFileName(WIN_MANIFEST, 'win32', 'x64')).toBe('weQ-2.8.11-setup.exe');
    const quoted = "version: 2.8.11\npath: 'weQ-2.8.11-linux-arm64.AppImage'\n";
    expect(selectManifestFileName(quoted, 'linux', 'arm64')).toBe(
      'weQ-2.8.11-linux-arm64.AppImage',
    );
  });
});

describe('更新测速时机与排序', () => {
  it('resolveBestMirror(sample=false) 只读清单不发起 Range 测速', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        if (init?.headers && new Headers(init.headers).has('range')) {
          throw new Error(`不应发起 Range 测速: ${url}`);
        }
        if (url.includes('update-index.json')) return new Response('miss', { status: 404 });
        if (url.includes('api.github.com')) {
          return Response.json([
            {
              tag_name: 'v2.8.11',
              draft: false,
              prerelease: false,
              published_at: '2026-12-26T17:29:42Z',
              assets: [
                { name: 'latest.yml' },
                { name: 'latest-mac.yml' },
                { name: 'latest-linux.yml' },
                { name: 'latest-linux-arm64.yml' },
              ],
            },
          ]);
        }
        if (url.endsWith('.yml')) {
          const body = url.endsWith('latest-mac.yml') ? MAC_MERGED_MANIFEST : WIN_MANIFEST;
          return new Response(body, { status: 200 });
        }
        return new Response('unexpected', { status: 404 });
      }),
    );

    const best = await resolveBestMirror(2000, false, false, true);
    expect(best.version).toBe('2.8.11');
    expect(best.fileName).toBe(
      process.platform === 'darwin'
        ? process.arch === 'arm64'
          ? 'weQ-2.8.11-mac-arm64.zip'
          : 'weQ-2.8.11-mac-x64.zip'
        : 'weQ-2.8.11-setup.exe',
    );
    expect(requestedUrls.some((url) => url.endsWith('.yml'))).toBe(true);
    expect(requestedUrls.some((url) => url.endsWith('.zip') || url.endsWith('.exe'))).toBe(false);
  });

  it('rankMirrorsByBandwidth 按实测带宽重排并把失败节点沉底', async () => {
    const chunk = new Uint8Array(1_000_000);
    const nowSpy = vi.spyOn(performance, 'now');
    let ticks = 0;
    nowSpy.mockImplementation(() => {
      ticks += 100;
      return ticks;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.startsWith('https://broken.invalid/')) return new Response('err', { status: 500 });
        if (url.startsWith('https://slow.invalid/')) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return new Response(chunk, { status: 206 });
        }
        return new Response(chunk, { status: 206 });
      }),
    );

    const ranked = await rankMirrorsByBandwidth(
      [
        'https://broken.invalid',
        'https://slow.invalid',
        'https://fast.invalid',
        'https://tail.invalid',
      ],
      'weQ-2.8.11-mac-arm64.zip',
    );
    expect(ranked[0]).toBe('https://fast.invalid');
    expect(ranked[ranked.length - 1]).toBe('https://broken.invalid');
    expect(ranked).toContain('https://tail.invalid');
  });
});
