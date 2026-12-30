/**
 * 频道帖子 / 评论图片上传：优先经二进制分段暂存（Electron 原生 IPC / Web HTTP PUT）
 * 交给主进程走频道富媒体接口，避免 10 MiB 图片经 base64 + superjson 膨胀；
 * 仅在不支持二进制暂存的环境中回退 base64。
 */

import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';
import { client } from '../trpc/client';
import { hasElectronBinaryUpload, stageAccountFile } from './accountFilePicker';
import { IS_WEB } from './target.shared';

type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
export type GuildUploadedImage = GuildOutput['uploadImage'];

export const GUILD_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

function readBase64(file: File, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      reader.abort();
      reject(signal?.reason ?? new DOMException('已取消上传', 'AbortError'));
    };
    reader.addEventListener('load', () => {
      cleanup();
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (!result.startsWith('data:') || comma < 0) {
        reject(new Error('图片读取失败。'));
        return;
      }
      resolve(result.slice(comma + 1));
    });
    reader.addEventListener('error', () => {
      cleanup();
      reject(reader.error ?? new Error('图片读取失败。'));
    });
    signal?.addEventListener('abort', abort, { once: true });
    reader.readAsDataURL(file);
  });
}

export async function uploadGuildImages({
  binding,
  guildId,
  files,
  signal,
  onProgress,
}: {
  binding: { expectedAccountUin: string; expectedAccountConfigId: string };
  guildId: string;
  files: readonly File[];
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}): Promise<GuildUploadedImage[]> {
  const uploaded: GuildUploadedImage[] = [];
  const preferBinaryStaging = IS_WEB || hasElectronBinaryUpload();
  for (const [index, file] of files.entries()) {
    signal?.throwIfAborted();
    if (!file.type.startsWith('image/') || !file.size || file.size > GUILD_IMAGE_MAX_BYTES) {
      throw new Error('请选择不超过 10 MB 的图片。');
    }
    if (preferBinaryStaging) {
      const staged = await stageAccountFile(file, binding, signal);
      try {
        signal?.throwIfAborted();
        uploaded.push(
          await client.account.guild.uploadImage.mutate({
            ...binding,
            guild: guildId,
            uploadId: staged.uploadId,
          }),
        );
      } finally {
        void client.account.pickedFileDiscard
          .mutate({ ...binding, uploadId: staged.uploadId })
          .catch(() => {});
      }
    } else {
      const base64 = await readBase64(file, signal);
      signal?.throwIfAborted();
      uploaded.push(
        await client.account.guild.uploadImage.mutate({ ...binding, guild: guildId, base64 }),
      );
    }
    onProgress?.(index + 1, files.length);
  }
  return uploaded;
}
