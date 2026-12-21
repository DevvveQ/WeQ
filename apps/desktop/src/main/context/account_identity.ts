import { getLogger } from '@weq/service';
import { rememberAccountUid, type requireBootstrap } from './app_context';

const logger = getLogger().child({ scope: 'bootstrap-router' });

/**
 * Ensure the uin→uid mapping is registered so linux path resolution
 * (`platform.ntMsgDbPath(uin)` etc., which hashes uid into the account dir)
 * works during the login flow — before the account is saved to config. Reads
 * the decrypted login.db account list and seeds the in-memory registry. No-op
 * on win32 (paths key off uin there) and when the uid is already known.
 */
export async function ensureUidForUin(
  boot: ReturnType<typeof requireBootstrap>,
  uin: string,
): Promise<string | null> {
  try {
    const accounts = await boot.detect.listAccounts();
    const match = accounts.find((a) => a.uin === uin && a.uid);
    if (match?.uid) {
      rememberAccountUid(uin, match.uid);
      // 解析出来的 uid 顺手落盘：它只在这里能拿到（login.db），而账号记录一旦
      // 有了 uid，重启后 / 下次开账号都不用再解析一遍 login.db。
      boot.userConfig.setAccountUid(uin, match.uid);
      return match.uid;
    }
  } catch (e) {
    logger.warn('ensureUidForUin failed to resolve uid', {
      event: 'ensure-uid-failed',
      uin,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return null;
}
