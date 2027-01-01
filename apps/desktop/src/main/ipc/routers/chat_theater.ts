/**
 * `account.chatTheater.*` — 高能刷屏探测与聊天实况剧场回放路由。
 *
 * 桌面端通过 Electron IPC、Web/Remote 通过 `/trpc` HTTP 适配器复用同一路由。
 */
import { writeFile } from 'node:fs/promises';
import { z } from 'zod/v3';
import { assertQqFileWriteAllowed } from '@weq/db';
import { OperationError, sanitizeSegment } from '@weq/service';
import { getAppContext, type AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

const convKindSchema = z.enum(['group', 'c2c']);
const convIdSchema = z.string().min(1).max(128);

const detectHighlightsInputSchema = z.object({
  kind: convKindSchema,
  conv: convIdSchema,
  startTime: z.number().int().nonnegative().optional(),
  endTime: z.number().int().positive().optional(),
  windowDays: z.number().int().min(0).max(3650).optional(),
  maxClips: z.number().int().min(1).max(30).optional(),
  minBurstMessages: z.number().int().min(2).max(100).optional(),
});

const playbackPacketInputSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('highlight'),
    kind: convKindSchema,
    conv: convIdSchema,
    startTime: z.number().int().nonnegative(),
    endTime: z.number().int().positive(),
    maxMessages: z.number().int().min(1).max(600).optional(),
  }),
  z.object({
    mode: z.literal('selection'),
    kind: convKindSchema,
    conv: convIdSchema,
    msgIds: z.array(z.string().min(1).max(64)).min(1).max(600),
  }),
]);

const saveExportInputSchema = z.object({
  suggestedName: z.string().min(1).max(120),
  extension: z.enum(['html', 'webm', 'png']),
  /** UTF-8 文本（HTML）或 base64 编码二进制（WebM / PNG）。 */
  encoding: z.enum(['utf8', 'base64']),
  content: z.string().min(1),
});

export const chatTheaterRouter = router({
  detectHighlights: procedure.input(detectHighlightsInputSchema).query(({ input }) => {
    return requireServices().chatTheater.detectHighlights(input);
  }),

  getPlaybackPacket: procedure.input(playbackPacketInputSchema).query(({ input }) => {
    return requireServices().chatTheater.buildPlaybackPacket(input);
  }),

  /**
   * 桌面端原生另存为导出文件（HTML / WebM / PNG）；
   * Web / Remote 宿主返回 `fallbackDownload: true`，由浏览器直接触发下载。
   */
  saveExport: procedure.input(saveExportInputSchema).mutation(async ({ input, ctx }) => {
    const host = ctx.host;
    if (!host || host.remoteClient || host.exportRoot) {
      return { saved: false as const, fallbackDownload: true as const };
    }
    const safeBase = sanitizeSegment(input.suggestedName, 'chat-theater', { maxLen: 96 });
    const defaultName = safeBase.endsWith(`.${input.extension}`)
      ? safeBase
      : `${safeBase}.${input.extension}`;
    const selected = await host.pickSaveTarget({
      locationKey: `chat-theater:${input.extension}`,
      defaultName,
      extension: input.extension,
    });
    if (!selected) {
      return { saved: false as const, cancelled: true as const };
    }
    assertQqFileWriteAllowed(selected.path);
    const data =
      input.encoding === 'base64'
        ? Buffer.from(input.content, 'base64')
        : Buffer.from(input.content, 'utf8');
    await writeFile(selected.path, data);
    return { saved: true as const, filePath: selected.path };
  }),
});
