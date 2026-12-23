import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Plugin } from 'vite';

export const QQ_SYNC_BUILD_ID_PLACEHOLDER = '__WEQ_QQ_SYNC_BUILD_ID_PLACEHOLDER__';

export interface QqSyncModuleInfo {
  isExternal?: boolean;
  importedIds?: readonly string[];
  dynamicImportedIds?: readonly string[];
  code?: string | null;
}

function normalizeModuleKey(repoRoot: string, id: string): string {
  if (id.startsWith('\0')) return id;
  const queryIndex = id.indexOf('?');
  const filePath = queryIndex >= 0 ? id.slice(0, queryIndex) : id;
  const suffix = queryIndex >= 0 ? id.slice(queryIndex) : '';
  return `${relative(repoRoot, filePath).replaceAll('\\', '/')}${suffix}`;
}

function readModuleBytes(id: string, info: QqSyncModuleInfo): Buffer {
  if (!id.startsWith('\0')) {
    const queryIndex = id.indexOf('?');
    const filePath = queryIndex >= 0 ? id.slice(0, queryIndex) : id;
    try {
      return readFileSync(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EISDIR' && code !== 'ENOTDIR') throw error;
    }
  }
  return Buffer.from(info.code ?? '', 'utf8');
}

/** 仅根据 qqSyncWorker 自身可达依赖图与源码内容生成确定性摘要，避免无关重编或分块改名触发重启。 */
export function computeQqSyncBuildId(
  repoRoot: string,
  entryId: string,
  getModuleInfo: (id: string) => QqSyncModuleInfo | null,
): string {
  const modules = new Map<string, Buffer>();
  const visited = new Set<string>();
  const stack = [entryId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const info = getModuleInfo(id);
    if (!info || info.isExternal) continue;
    modules.set(normalizeModuleKey(repoRoot, id), readModuleBytes(id, info));
    for (const dep of info.importedIds ?? []) stack.push(dep);
    for (const dep of info.dynamicImportedIds ?? []) stack.push(dep);
  }
  if (modules.size === 0) {
    throw new Error('无法读取 qqSyncWorker 模块依赖图，无法生成确定性 buildId');
  }
  const digest = createHash('sha256');
  const keys = [...modules.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    const bytes = modules.get(key)!;
    digest.update(key).update('\0').update(String(bytes.byteLength)).update('\0');
    digest.update(bytes).update('\0');
  }
  return digest.digest('hex');
}

/** 在主进程产物写出前将同一个确定性 buildId 写入 qqSyncWorker 和 index 入口。 */
export function qqSyncBuildIdPlugin(repoRoot: string): Plugin {
  return {
    name: 'weq-qq-sync-build-id',
    apply: 'build',
    generateBundle(_options, bundle) {
      const workerChunk = Object.values(bundle).find(
        (item) => item.type === 'chunk' && item.isEntry && item.name === 'qqSyncWorker',
      );
      if (workerChunk?.type !== 'chunk') return;
      if (!workerChunk.facadeModuleId) {
        throw new Error('qqSyncWorker 缺少入口模块路径，无法生成确定性 buildId');
      }
      const buildId = computeQqSyncBuildId(repoRoot, workerChunk.facadeModuleId, (id) =>
        this.getModuleInfo(id),
      );
      const indexChunk = Object.values(bundle).find(
        (item) => item.type === 'chunk' && item.isEntry && item.name === 'index',
      );
      const targets =
        indexChunk && indexChunk.type === 'chunk' ? [workerChunk, indexChunk] : [workerChunk];
      for (const chunk of targets) {
        if (!chunk.code.includes(QQ_SYNC_BUILD_ID_PLACEHOLDER)) {
          throw new Error(`${chunk.fileName} 缺少 qqSync buildId 占位符`);
        }
        chunk.code = chunk.code.replaceAll(QQ_SYNC_BUILD_ID_PLACEHOLDER, buildId);
      }
    },
  };
}
