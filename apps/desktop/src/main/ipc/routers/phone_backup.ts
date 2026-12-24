/**
 * 手机备份（msgbackup）管理：扫描本账号备份目录、选择其他目录，自动识别新版 NT /
 * 旧版 PCQQ TD 备份，逐个用 `0xcde_2` / `0x12c` 取密钥并解密到 WeQ 缓存、历史记录、
 * 删除记录（只删 WeQ 缓存）与读取备份会话消息。
 */

import { z } from 'zod/v3';
import { getHost } from '@weq/service';
import { observable } from '@trpc/server/observable';
import { getAppContext } from '../../context/app_context';
import { procedure, router } from '../trpc';
import { messageExportFormatInput } from '../../../shared/message_export_format';
import { exportAccountBindingInput, exportSavePolicyInput } from './export_save';
import {
  addPhoneBackup,
  inspectPhoneBackupDir,
  phoneBackupMessagesToWire,
  phoneBackupOverview,
  readPhoneBackupMessages,
  removePhoneBackup,
  setActivePhoneBackup,
  startPhoneBackupExport,
  subscribePhoneBackupProgress,
  type PhoneBackupProgress,
} from '../../phone_backup';

function assertBinding(input?: { expectedAccountUin?: string; expectedAccountConfigId?: string }) {
  if (!input) return;
  const ctx = getAppContext();
  if (
    input.expectedAccountUin &&
    String(ctx.account?.context.uin ?? '') !== input.expectedAccountUin
  ) {
    throw new Error('账号已切换，请重试。');
  }
  if (
    input.expectedAccountConfigId &&
    ctx.services?.accountConfig.getRecord()?.configId !== input.expectedAccountConfigId
  ) {
    throw new Error('账号数据源已切换，请重试。');
  }
}

export const phoneBackupRouter = router({
  overview: procedure.input(exportAccountBindingInput.optional()).query(async ({ input }) => {
    assertBinding(input);
    return phoneBackupOverview();
  }),

  pickDirectory: procedure.mutation(async () => {
    return getHost().pickDirectory({
      title: '选择手机备份文件夹（32 位大写字母/数字）',
    });
  }),

  inspectDirectory: procedure
    .input(z.object({ dirPath: z.string().min(1) }))
    .query(async ({ input }) => {
      const info = await inspectPhoneBackupDir(input.dirPath);
      return {
        dirPath: info.dirPath,
        dirName: info.dirName,
        mtimeMs: info.mtimeMs,
        sizeBytes: info.sizeBytes,
        databaseCount: info.databaseCount,
      };
    }),

  add: procedure
    .input(
      exportAccountBindingInput.extend({
        dirPath: z.string().min(1),
        operationId: z.string().min(1),
      }),
    )
    .mutation(async ({ input }) => {
      assertBinding(input);
      return addPhoneBackup(input.dirPath, input.operationId);
    }),

  addProgress: procedure
    .input(z.object({ operationId: z.string().min(1) }))
    .subscription(({ input }) =>
      observable<PhoneBackupProgress>((emit) => {
        const unsubscribe = subscribePhoneBackupProgress(input.operationId, (event) => {
          emit.next(event);
        });
        return () => unsubscribe();
      }),
    ),

  setActive: procedure
    .input(exportAccountBindingInput.extend({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      assertBinding(input);
      return setActivePhoneBackup(input.id);
    }),

  remove: procedure
    .input(exportAccountBindingInput.extend({ id: z.string().min(1) }))
    .mutation(async ({ input }) => {
      assertBinding(input);
      await removePhoneBackup(input.id);
      return true;
    }),

  messages: procedure
    .input(
      exportAccountBindingInput.extend({
        backupId: z.string().min(1),
        chatUin: z.string().min(1).max(64),
      }),
    )
    .query(async ({ input }) => {
      assertBinding(input);
      return phoneBackupMessagesToWire(
        await readPhoneBackupMessages(input.backupId, input.chatUin),
      );
    }),

  startExport: procedure
    .input(
      exportAccountBindingInput.extend({
        backupId: z.string().min(1),
        formats: z.array(messageExportFormatInput).min(1).max(16),
        exportMedia: z.boolean(),
        savePolicy: exportSavePolicyInput.optional(),
      }),
    )
    .mutation(async ({ input }) => {
      assertBinding(input);
      return startPhoneBackupExport({
        backupId: input.backupId,
        formats: input.formats,
        exportMedia: input.exportMedia,
        savePolicy: input.savePolicy,
      });
    }),
});
