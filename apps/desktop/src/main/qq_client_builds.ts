import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  createQqClientBuildResolver,
  type QqClientBuildCatalog,
  type QqClientBuildResolution,
} from '@weq/codec/qq-client-builds';

let cachedPath = '';
let resolver: ReturnType<typeof createQqClientBuildResolver> | null = null;

function ensureResolver(appDataRoot: string) {
  const path = join(appDataRoot, 'cache', 'qq-client-builds.json');
  if (resolver && cachedPath === path) return resolver;
  cachedPath = path;
  resolver = createQqClientBuildResolver({
    storage: {
      read: async () => {
        try {
          return await readFile(path, 'utf8');
        } catch {
          return null;
        }
      },
      write: async (value: string) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, value, 'utf8');
      },
    },
  });
  return resolver;
}

/** 按需读取当前已缓存构建目录，并触发最多 24 小时一次的后台更新（不在启动时联网）。 */
export function resolveQqClientBuildCached(
  appDataRoot: string,
  subAppId: string | number | bigint | null | undefined,
): QqClientBuildResolution {
  return ensureResolver(appDataRoot).resolve(subAppId);
}

export function getQqClientBuildCatalogCached(
  appDataRoot: string,
  triggerRefresh = false,
): QqClientBuildCatalog {
  const instance = ensureResolver(appDataRoot);
  if (triggerRefresh) void instance.refresh();
  return instance.catalog();
}
