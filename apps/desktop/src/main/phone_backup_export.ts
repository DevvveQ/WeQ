/**
 * 手机备份导出源（桌面 main 侧实现）。
 *
 * 只读取 WeQ 缓存中的解密备份库与已提取的备份附件；不访问当前账号的
 * nt_msg.db、媒体缓存、已保存文件，也不发起 QQ 在线媒体补全。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  PhoneBackupExportDeps,
  PhoneBackupExportMessage,
  PhoneBackupExportTaskMeta,
} from '@weq/service';
import type { NtHelperBinding } from '@weq/native';
import {
  asBytes,
  decodeExtension,
  mediaKindForRenderedElement,
  selectBackupMediaForKind,
  toRenderElementsSafe,
  type PhoneBackupResourceRow,
} from './phone_backup_decode';

export interface PhoneBackupExportRuntime {
  nt: NtHelperBinding;
  /** `<WeQ cache>/phone-backup/<accountConfigId>` */
  cacheRoot: string;
}

interface PhoneBackupStateRecord {
  id: string;
  metaDbFile: string;
  media?: Record<string, string>;
}

interface PhoneBackupStateFile {
  records?: PhoneBackupStateRecord[];
}

export function createPhoneBackupExportDeps(
  getRuntime: () => PhoneBackupExportRuntime | null,
): PhoneBackupExportDeps {
  return {
    async loadConversation(meta: PhoneBackupExportTaskMeta): Promise<PhoneBackupExportMessage[]> {
      const runtime = getRuntime();
      if (!runtime) throw new Error('当前账号数据源不可用，无法读取手机备份导出数据。');
      const { nt, cacheRoot } = runtime;

      let state: PhoneBackupStateFile;
      try {
        state = JSON.parse(
          readFileSync(join(cacheRoot, 'state.json'), 'utf8'),
        ) as PhoneBackupStateFile;
      } catch {
        throw new Error('手机备份记录不存在，或添加历史已损坏。');
      }
      const record = Array.isArray(state.records)
        ? state.records.find((item) => item.id === meta.backupId)
        : undefined;
      if (!record) throw new Error('这条手机备份记录不存在。');
      const recordDir = join(cacheRoot, record.id);
      const metaDbPath = join(recordDir, 'decrypted', record.metaDbFile);
      if (!existsSync(metaDbPath)) {
        throw new Error('这条手机备份的解密缓存已不存在，请重新添加。');
      }

      const safeChat = meta.chatUin.replaceAll('"', '""');
      const msgTable =
        meta.msgTable && /^msg_\d+_\d+$/.test(meta.msgTable)
          ? meta.msgTable
          : `${meta.kind === 'c2c' ? 'msg_3' : 'msg_1'}_${safeChat}`;
      const resTable = msgTable.startsWith('msg_')
        ? `res_${msgTable.slice(4)}`
        : `res_1_${safeChat}`;
      const quotedMsg = `"${msgTable.replaceAll('"', '""')}"`;
      const quotedRes = `"${resTable.replaceAll('"', '""')}"`;
      const resRows = await nt
        .executeSql(
          metaDbPath,
          `SELECT CAST(msgSeq AS TEXT), CAST(msgRandom AS TEXT), CAST(resinfoId AS TEXT), msgType, msgSubType, fileSize FROM ${quotedRes} ORDER BY rowid ASC`,
          null,
        )
        .catch(() => []);
      const resourcesByMessage = new Map<string, PhoneBackupResourceRow[]>();
      for (const row of resRows) {
        const key = `${String(row[0] ?? '')}:${String(row[1] ?? '')}`;
        const resId = String(row[2] ?? '');
        if (!resId) continue;
        const resource: PhoneBackupResourceRow = {
          resId,
          msgType: Number(row[3] ?? 0),
          msgSubType: Number(row[4] ?? 0),
          fileSize: Number(row[5] ?? 0),
        };
        const list = resourcesByMessage.get(key);
        if (list) list.push(resource);
        else resourcesByMessage.set(key, [resource]);
      }

      const mediaPathByResId = new Map<string, string>();
      for (const [resId, relative] of Object.entries(record.media ?? {})) {
        if (typeof relative !== 'string' || !relative) continue;
        const abs = join(recordDir, relative);
        if (existsSync(abs)) mediaPathByResId.set(resId, abs);
      }

      const rows = await nt.executeSql(
        metaDbPath,
        `SELECT _id, CAST(msgTime AS TEXT), CAST(msgSeq AS TEXT), CAST(msgRandom AS TEXT), extensionData FROM ${quotedMsg} ORDER BY msgTime ASC, msgSeq ASC, _id ASC`,
        null,
      );
      const messages: PhoneBackupExportMessage[] = [];
      for (const row of rows) {
        const sqlTime = String(row[1] ?? '0');
        const sqlSeq = String(row[2] ?? '0');
        const sqlRandom = String(row[3] ?? '0');
        const blob = asBytes(row[4]);
        const { row: decoded, elements } = decodeExtension(blob);
        const rendered = toRenderElementsSafe(elements);

        const resourceRows = resourcesByMessage.get(`${sqlSeq}:${sqlRandom}`) ?? [];
        const candidates = resourceRows.flatMap((resource) => {
          const path = mediaPathByResId.get(resource.resId);
          return path ? [{ ...resource, path }] : [];
        });
        const attachments: NonNullable<PhoneBackupExportMessage['attachments']> = [];
        if (candidates.length > 0) {
          const usedResIds = new Set<string>();
          for (const [index, element] of rendered.entries()) {
            const kind = mediaKindForRenderedElement(element);
            if (!kind) continue;
            const selected = selectBackupMediaForKind(kind, candidates, usedResIds);
            const path =
              kind === 'pic' || kind === 'emoji'
                ? (selected.source?.path ?? selected.thumb?.path)
                : selected.source?.path;
            if (path) attachments.push({ index, path });
          }
        }

        const msgId =
          decoded?.msgId !== undefined && decoded?.msgId !== null
            ? String(decoded.msgId)
            : String(row[0] ?? '');
        const sendTime = Number(decoded?.sendTime ?? sqlTime) || Number(sqlTime) || 0;
        const senderUid = typeof decoded?.senderUid === 'string' ? decoded.senderUid : '';
        const senderUin =
          decoded?.senderUin !== undefined && decoded?.senderUin !== null
            ? String(decoded.senderUin)
            : '';
        const senderName =
          typeof decoded?.sendNick === 'string' && decoded.sendNick.trim()
            ? decoded.sendNick.trim()
            : '';
        messages.push({
          msgId,
          msgSeq: decoded?.msgSeq !== undefined ? String(decoded.msgSeq) : sqlSeq,
          msgRandom: decoded?.msgRandom !== undefined ? String(decoded.msgRandom) : sqlRandom,
          sendTime: String(sendTime),
          senderUid,
          senderUin,
          senderName,
          elements: rendered,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      }
      return messages;
    },
  };
}
