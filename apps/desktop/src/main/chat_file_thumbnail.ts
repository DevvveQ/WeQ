import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { managedMediaDownload, mediaElementFromRenderElement } from '@weq/service';
import { chatImageFileLocalPath } from '@weq/service/message-filter';
import type { RenderElement } from '@weq/service';
import type { AccountServices } from './context/app_context';

/** 聊天界面、定位菜单、MCP 与 AI 共用同一文件缩略图缓存键；非转发消息统一 4 元数组。 */
export function chatFileThumbnailCacheIdentity(input: {
  accountUin?: unknown;
  msgId: string;
  fileToken: string;
  fileName: string;
  fwdMsgId?: string;
  fwdKind?: string;
  fwdResId?: string;
}): readonly string[] {
  const base = [String(input.accountUin ?? ''), input.msgId, input.fileToken, input.fileName];
  const fwdMsgId = input.fwdMsgId?.trim() ?? '';
  const fwdKind = input.fwdKind?.trim() ?? '';
  const fwdResId = input.fwdResId?.trim() ?? '';
  return fwdMsgId || fwdKind || fwdResId ? [...base, fwdMsgId, fwdKind, fwdResId] : base;
}

/** 只缓存验证过的图片缩略图；不写回 QQ 的 `fileThumbLocalPath`。 */
export async function cachedChatFileThumbnail(input: {
  cacheDir: string;
  identity: readonly unknown[];
  resolveUrl: () => Promise<string>;
  signal: AbortSignal;
  check: () => void;
  offlineOnly?: boolean;
}): Promise<string | null> {
  const key = createHash('sha256').update(JSON.stringify(input.identity)).digest('hex');
  const path = join(input.cacheDir, 'file-thumb', `${key}.jpg`);
  input.check();
  try {
    const stat = await lstat(path);
    if (stat.isFile() && !stat.isSymbolicLink()) return path;
  } catch {
    /* cache miss */
  }
  if (input.offlineOnly) return null;
  const url = await input.resolveUrl().catch(() => '');
  input.check();
  if (!url) return null;
  const result = await managedMediaDownload(url, path, {
    signal: input.signal,
    expectedKind: 'image',
    maxBytes: 8 * 1024 * 1024,
    attempts: 1,
    reportActivity: false,
  });
  input.check();
  return result.ok ? path : null;
}

/** 定向取图：优先 QQ 明确给出的本机路径，再复用或补取同一文件缩略图。 */
export async function resolveChatFileThumbnail(input: {
  services: Pick<AccountServices, 'fileResource' | 'mediaUrl'>;
  cacheDir?: string;
  accountUin?: unknown;
  kind: 'c2c' | 'group';
  conv: string;
  msgId: string;
  element: Extract<RenderElement, { type: 'file' }>;
  signal?: AbortSignal;
  check?: () => void;
  offlineOnly?: boolean;
}): Promise<string | null> {
  const { services, element, kind, conv, msgId } = input;
  const declared = chatImageFileLocalPath(element);
  if (declared) {
    const local = await services.fileResource?.resolveLocalFile(declared).catch(() => null);
    input.check?.();
    if (local) return local;
  }
  const { fileToken, fileName } = element.data;
  if (!fileToken || !input.cacheDir) return null;
  return cachedChatFileThumbnail({
    cacheDir: input.cacheDir,
    identity: chatFileThumbnailCacheIdentity({
      accountUin: input.accountUin,
      msgId,
      fileToken,
      fileName,
    }),
    signal: input.signal ?? AbortSignal.timeout(12_000),
    check: input.check ?? (() => {}),
    offlineOnly: input.offlineOnly,
    resolveUrl: () =>
      services.mediaUrl?.resolveFileThumbnailUrl(
        kind,
        Number(conv) || 0,
        mediaElementFromRenderElement(element),
        fileName,
      ) ?? Promise.resolve(''),
  });
}
