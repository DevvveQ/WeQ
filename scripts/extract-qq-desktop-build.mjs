#!/usr/bin/env node
/**
 * 从 QQ 桌面端安装包解包后的 `resources/app/major.node` 提取 `subAppId` 与 `QUA`。
 *
 * 用法：
 *   node scripts/extract-qq-desktop-build.mjs <app-dir-or-major.node> [--platform <id>] [--version <ver>] [--url <url>]
 *
 * stdout 输出 JSON（供 CI 写入 compat report），失败退出码非 0。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  inferQqClientArchitectureFromUrl,
  normalizeQqClientId,
} from '../packages/codec/src/qq_client_builds_parser.mjs';

const QUA_PLATFORM = { WIN: 'windows', MAC: 'macos', LNX: 'linux' };
const SUB_ID_RE = /QQAppId\/(537\d{6})/g;
const QUA_RE = /V1_(WIN|MAC|LNX)_NQ_(\d+\.\d+\.\d+)_(\d+)_GW_[A-Z]/g;

export function extractDesktopBuildFromBuffer(buffer, meta = {}) {
  const text = buffer.toString('latin1');
  const ids = [
    ...new Set([...text.matchAll(SUB_ID_RE)].map((m) => normalizeQqClientId(m[1]))),
  ].filter(Boolean);
  const quas = [...new Set([...text.matchAll(QUA_RE)].map((m) => m[0]))];
  if (ids.length !== 1)
    throw new Error(`major.node 提取到的 QQAppId 数量异常：${JSON.stringify(ids)}`);
  const qua = quas[0] ?? null;
  const quaMatch = qua?.match(/^V1_(WIN|MAC|LNX)_NQ_(\d+\.\d+\.\d+)_(\d+)_GW_[A-Z]$/);
  const platformFromQua = quaMatch ? QUA_PLATFORM[quaMatch[1]] : null;
  const platformFromMeta = typeof meta.platform === 'string' ? meta.platform.split('-')[0] : null;
  const platform = platformFromQua ?? platformFromMeta;
  if (!platform || !['windows', 'macos', 'linux'].includes(platform))
    throw new Error(`无法识别桌面端平台：qua=${qua ?? '-'} platform=${meta.platform ?? '-'}`);
  const version = quaMatch ? `${quaMatch[2]}-${quaMatch[3]}` : (meta.version ?? null);
  if (!version) throw new Error('major.node 缺少 QUA 且未提供版本号');
  const archFromUrl = inferQqClientArchitectureFromUrl(meta.url, platform);
  const archFromMeta =
    platform === 'macos'
      ? 'universal'
      : typeof meta.platform === 'string'
        ? (meta.platform.split('-')[1] ?? null)
        : null;
  const architecture = archFromUrl ?? archFromMeta;
  return {
    platform,
    version,
    subAppId: ids[0],
    qua,
    ...(architecture ? { architecture } : {}),
  };
}

export function resolveMajorNodePath(inputPath) {
  const full = resolve(inputPath);
  if (!existsSync(full)) throw new Error(`路径不存在：${full}`);
  if (statSync(full).isDirectory()) {
    const candidate = join(full, 'major.node');
    if (existsSync(candidate)) return candidate;
    throw new Error(`目录中未找到 major.node：${full}`);
  }
  const sibling = join(dirname(full), 'major.node');
  if (full.endsWith('major.node')) return full;
  if (existsSync(sibling)) return sibling;
  throw new Error(`未找到 major.node（输入：${full}）`);
}

function main() {
  const args = process.argv.slice(2);
  const target = args[0];
  if (!target) {
    process.stderr.write(
      '用法: node scripts/extract-qq-desktop-build.mjs <app-dir-or-wrapper.node> [--platform <id>] [--version <ver>] [--url <url>]\n',
    );
    process.exit(2);
  }
  const arg = (name) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args[i + 1];
  };
  const majorPath = resolveMajorNodePath(target);
  const result = extractDesktopBuildFromBuffer(readFileSync(majorPath), {
    platform: arg('--platform'),
    version: arg('--version'),
    url: arg('--url'),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
