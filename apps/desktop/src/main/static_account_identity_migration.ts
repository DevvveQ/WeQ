/**
 * 一次性迁移：纠正旧版安卓备份账号记录里可能被猜错的 uin。
 *
 * 旧版从 `profile_info.db` 的 `profile_info_vN` 表按 `1002` 列查本人 uin，没有
 * 身份提示时还靠 `ORDER BY "20003" DESC` 猜那一行 —— 资料库是缓存表，本人行可能
 * 缺失、陈旧，也可能被更新时间更晚的联系人抢占。猜错的 uin 会被写进账号记录，
 * 而 `configId = ${uin}_${hash(dataDir)}`，于是该账号所有按 id 隔离的数据都
 * 挂在了错误的键上。
 *
 * 现在密钥推导链（`gpro` 文件名 / `login.db` 行）与消息库自证能给出权威身份，
 * 这里在启动时逐个复核静态记录：发现不一致就改写记录 + 搬迁派生目录。
 *
 * 只在能**确定新身份**时才动：拿不到密钥（明文库除外）、探测失败、推导不出 uin
 * 一律跳过，绝不在证据不足时改写用户数据。
 */

import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { UserConfigService, AccountConfig } from '@weq/service';
import { accountConfigId, loginDbPaths } from '@weq/service';
import type { Platform } from '@weq/platform';
import { runBackupProbe } from './backup_probe';
import type { BackupProbeResult } from './backup_probe_protocol';

type ReadyProbe = Extract<BackupProbeResult, { status: 'ready' }>;

/** 启动复核只交接给本进程的自动进入调用，普通打开仍需独立探测。 */
export type StartupBackupProbe = (
  dir: string,
  uin: string,
  dbKey?: string,
) => Promise<ReadyProbe | undefined>;

const STAMP_VERSION = 'v1';

// 两个库必须从核验前到打开时都未变化。存在 SQLite 旁路日志时无法单凭主文件
// 判断读快照，遇到文件缺失、权限异常或文件系统没有稳定标识也重新探测。
export async function computeStaticBackupStamp(dir: string): Promise<string | undefined> {
  try {
    const stamps = await Promise.all(
      ['nt_msg.db', 'profile_info.db'].map(async (name) => {
        const file = join(dir, name);
        const info = await stat(file, { bigint: true });
        if (!info.isFile() || !info.ino) return;
        for (const suffix of ['-wal', '-journal', '-shm']) {
          try {
            await stat(file + suffix);
            return;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
      }),
    );
    if (stamps.every(Boolean)) return `${STAMP_VERSION}:${stamps.join('/')}`;
  } catch {
    // 仅放弃复用，不影响正常的隔离探测。
  }
  return undefined;
}

function startupProbe(dir: string, stamp: string, probe: ReadyProbe): StartupBackupProbe {
  let used = false;
  return async (path, uin, dbKey) => {
    if (used) return;
    used = true;
    const expectedKey = probe.dbKey ?? '';
    const requestedKey = dbKey ?? '';
    if (
      dir === path &&
      probe.preview.uin === uin &&
      expectedKey === requestedKey &&
      (await computeStaticBackupStamp(path)) === stamp
    )
      return probe;
  };
}

export interface IdentityMigrationResult {
  startupProbe?: StartupBackupProbe;
  /** 若本次纠正了启动目标的 configId，返回更正后的新 id。 */
  resolvedStartupConfigId?: string;
  /** 复核过的静态记录数（实际触发探测）。 */
  checked: number;
  /** 命中持久化文件印记、跳过重复探测的静态记录数。 */
  skippedVerified: number;
  /** 实际纠正并搬迁的账号。 */
  corrected: Array<{ from: string; to: string; oldUin: string; newUin: string }>;
}

export interface IdentityMigrationOptions {
  /** 仅核验指定的 configId（用于建窗前只阻塞当前自动进入目标）。 */
  onlyConfigId?: string;
  /** 跳过已核验的 configId（用于建窗后后台复核其余静态账号）。 */
  excludeConfigId?: string;
  /** 动态跳过正在打开或已激活的账号配置，避免后台迁移与用户点击竞争。 */
  shouldSkipConfigId?: (configId: string) => boolean;
}

/** 只有静态账号的 uin 来自资料库猜测，在线账号不受影响。 */
function isStaticRecord(record: AccountConfig): boolean {
  return record.static === true && !!record.dataDir;
}

function canTrustVerifiedStamp(record: AccountConfig): boolean {
  // 移动端加密备份若未持久化推导密钥，打开仍需 probe 重新推导密钥。
  return !record.mobile || Boolean(record.dbKey);
}

/**
 * 复核并纠正静态账号记录的 uin。best-effort：单条失败只跳过，绝不抛出。
 *
 * 核验通过后写入 `identityVerifiedStamp`，后续冷启动只要目标库文件未变且无
 * SQLite 旁路日志，直接跳过重复子进程探测；同路径替换或改动备份时印记失配，
 * 自动重新复核。
 */
export async function migrateStaticAccountIdentity(
  platform: Platform,
  userConfig: UserConfigService,
  startupConfigId?: string,
  options?: IdentityMigrationOptions,
): Promise<IdentityMigrationResult> {
  const result: IdentityMigrationResult = { checked: 0, skippedVerified: 0, corrected: [] };
  let loginDb: string[] | undefined;
  const getLoginDb = () => {
    if (loginDb !== undefined) return loginDb;
    try {
      loginDb = loginDbPaths(platform);
    } catch {
      loginDb = [];
    }
    return loginDb;
  };

  for (const record of userConfig.listAccountConfigs()) {
    if (!isStaticRecord(record)) continue;
    if (options?.onlyConfigId && record.configId !== options.onlyConfigId) continue;
    if (options?.excludeConfigId && record.configId === options.excludeConfigId) continue;
    if (options?.shouldSkipConfigId?.(record.configId)) continue;
    const dirPath = record.dataDir!;
    // 目录已经不在（用户删了备份 / 换了位置）就没有可复核的对象。
    if (!existsSync(dirPath)) continue;

    const currentStamp = await computeStaticBackupStamp(dirPath);
    if (
      currentStamp &&
      record.identityVerifiedStamp === currentStamp &&
      canTrustVerifiedStamp(record)
    ) {
      result.skippedVerified++;
      if (record.configId === startupConfigId) {
        result.startupProbe = startupProbe(dirPath, currentStamp, {
          status: 'ready',
          ...(record.dbKey ? { dbKey: record.dbKey } : {}),
          mobile: Boolean(record.mobile),
          preview: {
            uin: record.uin,
            uid: record.uid ?? '',
            displayName: record.displayName ?? '',
            avatarUrl: record.avatarUrl ?? '',
          },
        });
      }
      continue;
    }

    result.checked++;
    try {
      const loginDbList = getLoginDb();
      const probe = await runBackupProbe({
        dirPath,
        ...(record.dbKey ? { dbKey: record.dbKey } : {}),
        ...(loginDbList.length ? { loginDbPaths: loginDbList } : {}),
      });
      // 需要密钥 / 探测失败：证据不足，保持记录原样。
      if (probe.status !== 'ready') continue;
      if (record.configId === startupConfigId && currentStamp) {
        result.startupProbe = startupProbe(dirPath, currentStamp, probe);
      }
      // 仅当磁盘记录已保存了与本次探测一致的 mobile/dbKey 状态时才持久化印记，
      // 防止旧记录尚未持久化推导密钥就被标记为“已验证”，下次启动跳过密钥推导。
      const persistStamp =
        currentStamp &&
        Boolean(probe.dbKey) === Boolean(record.dbKey) &&
        Boolean(probe.mobile) === Boolean(record.mobile) &&
        (!probe.mobile || Boolean(record.dbKey))
          ? currentStamp
          : undefined;
      const uin = probe.preview.uin;
      if (!uin || uin === record.uin) {
        if (uin && persistStamp)
          userConfig.markAccountIdentityVerified?.(record.configId, persistStamp);
        continue;
      }
      // 异步探测返回期间若该账号已被打开，跳过原地搬迁避免与会话打开竞争。
      if (options?.shouldSkipConfigId?.(record.configId)) continue;

      const configId = accountConfigId(uin, dirPath);
      const renamed = userConfig.renameAccountConfigId(record.configId, {
        uin,
        configId,
        ...(probe.preview.uid ? { uid: probe.preview.uid } : {}),
        ...(persistStamp ? { identityVerifiedStamp: persistStamp } : {}),
      });
      if (!renamed) continue;
      if (record.configId === startupConfigId) result.resolvedStartupConfigId = renamed;
      result.corrected.push({
        from: record.configId,
        to: renamed,
        oldUin: record.uin,
        newUin: uin,
      });
    } catch {
      // 单条失败（目录只读、原生异常…）不影响其它账号。
    }
  }
  return result;
}
