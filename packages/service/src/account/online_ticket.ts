/**
 * Online ticket / key fetchers.
 *
 * clientKey / skey / p_skey / 邮箱会话的换取都收进了 nt_helper；这里只保留
 * 仍由 TS 维护 OIDB schema 的 rkey / dbkey 请求，以及给调用方做轻量封装的
 * `fetchClientKey`（内部直接调用 native）。
 */

import { openSync, readSync, closeSync } from 'node:fs';
import type { NtHelperBinding } from '@weq/native';
import { createNativeSingleFlight } from '../common/native_single_flight';
import {
  FetchDownloadRkeys,
  RequestDecryptKey,
  type ClientKeyInfo,
  type DownloadRkey,
} from '@weqbot/protocol';

/** OIDB 请求只需要通用发包能力。 */
export type OnlineTicketOidbNt = Pick<NtHelperBinding, 'sendOidbPacket'>;

/** 旧版 msgbackup 0x12c 取密钥需要的 native 导出（可选能力）。 */
export type OnlineTicketLegacyNt = Pick<NtHelperBinding, 'requestDecryptKey12C'>;

/** clientKey 已整体收进 native，调用方不需要再自己发 OIDB。 */
export type OnlineTicketClientKeyNt = Pick<NtHelperBinding, 'ptFetchClientKey'>;

/** 兼容旧的组合类型：同时具备 OIDB 与 clientKey 能力的 native 绑定。 */
export type OnlineTicketNt = OnlineTicketOidbNt & OnlineTicketClientKeyNt;

const clientKeyReads = createNativeSingleFlight<ClientKeyInfo>();
const rkeyReads = createNativeSingleFlight<DownloadRkey[]>();

/** 经 native 取 clientKey；同账号进程的并发调用共享本轮读取。 */
export function fetchClientKey(
  nt: OnlineTicketClientKeyNt,
  pid: number,
  uin: string,
): Promise<ClientKeyInfo> {
  return clientKeyReads.run(nt, JSON.stringify([pid, uin]), () => readClientKey(nt, pid, uin));
}

async function readClientKey(
  nt: OnlineTicketClientKeyNt,
  pid: number,
  uin: string,
): Promise<ClientKeyInfo> {
  const result = await nt.ptFetchClientKey(pid, uin);
  if (!result.success || !result.clientKey) {
    throw new Error(result.msg || 'clientKey 获取失败');
  }
  return {
    clientKey: result.clientKey,
    keyIndex: result.keyIndex,
    ttlSeconds: result.ttlSeconds,
  };
}

/**
 * Fetch rich-media download rkeys via OIDB 0x9067_202 (mirrors nt_helper).
 *
 * `types` 缺省只取图片那三档（10/20/2）；要语音 / 视频的 rkey 得显式传
 * 14/24、12/22 —— 它们各自绑场景，服务端不会顺带下发。
 */
export function fetchDownloadRkeys(
  nt: OnlineTicketOidbNt,
  pid: number,
  types?: number[],
  uin?: string,
): Promise<DownloadRkey[]> {
  const requested = types ? [...types] : undefined;
  const read = () => FetchDownloadRkeys.invoke(nt, pid, requested ? { types: requested } : {});
  // 无账号归属的兼容调用不共享，避免同进程换账号时混用在途票据。
  return uin ? rkeyReads.run(nt, JSON.stringify([pid, uin, requested]), read) : read();
}

/**
 * Ask the hooked QQ process for a database decryption key. Mirrors nt_helper's
 * `request_decrypt_key`: reads the 128-char hex salt from the file header at
 * offset 0x2f..0xaf, validates it, sends OIDB 0xCDE_2 and maps the well-known
 * "account mismatch" error to a human-readable message.
 */
export async function requestDecryptKeyFromInstance(
  nt: OnlineTicketOidbNt,
  pid: number,
  dbPath: string,
): Promise<string> {
  const SALT_START = 0x2f;
  const SALT_LEN = 128;
  const HEADER_LEN = SALT_START + SALT_LEN; // 0xaf
  const buf = Buffer.alloc(HEADER_LEN);

  const fd = openSync(dbPath, 'r');
  let bytesRead = 0;
  try {
    while (bytesRead < HEADER_LEN) {
      const n = readSync(fd, buf, bytesRead, HEADER_LEN - bytesRead, bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }
  if (bytesRead < HEADER_LEN) throw new Error(`Failed to read db: ${dbPath}`);

  const dbSalt = buf.toString('latin1', SALT_START, HEADER_LEN);
  if (!/^[0-9a-fA-F]{128}$/.test(dbSalt)) {
    throw new Error('Invalid db_salt: not a valid 128-character hex string');
  }

  try {
    return await RequestDecryptKey.invoke(nt, pid, dbSalt);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('OIDB error 1006')) {
      throw new Error('数据库不匹配！检查数据库是否属于当前帐号');
    }
    throw error;
  }
}

/**
 * 用显式提供的旧版 `bufSvrSealEnc`（TD 头按长度 XOR 解码后的 61 字节）
 * 经 native 发 `sso_cryptsvr.0x12c` 取数据库密钥。
 *
 * 与 {@link requestDecryptKeyForSalt} 的 `0xcde_2` 对称：`pid` 必须已在原生侧
 * 登记 SSO 会话。0x12c 不签名为裸 SSO 命令；备份不属于当前账号时服务端通常
 * 静默不回包并等待超时，这里映射成可直接展示给用户的归属提示。
 */
export async function requestDecryptKeyForLegacySeal(
  nt: OnlineTicketLegacyNt,
  pid: number,
  seal: Buffer,
): Promise<string> {
  const request = nt.requestDecryptKey12C;
  if (typeof request !== 'function') {
    throw new Error(
      '当前 nt_helper 构建过旧，不支持旧版手机备份取密钥；请更新 native 模块后重试。',
    );
  }
  if (seal.length !== 61) {
    throw new Error(`旧版备份的 bufSvrSealEnc 长度无效：${seal.length}（预期 61 字节）`);
  }
  try {
    const key = await request.call(nt, pid, seal);
    if (!/^[0-9a-f]{32}$/i.test(key)) {
      throw new Error('0x12c 返回的数据库密钥格式无效（预期 32 位 hex）。');
    }
    return key.toLowerCase();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/sso_request_outcome_unknown|sso_request_not_sent|timeout/i.test(message)) {
      throw new Error(
        '该备份不属于当前登录的 QQ 账号（0x12c 取密钥无响应：账号不匹配或备份已失效），请登录备份所属账号后再添加。',
      );
    }
    throw error;
  }
}

/**
 * 用显式提供的 `dbSalt`（128 位十六进制 key_meta）向在线 QQ 请求数据库密钥。
 *
 * 与 {@link requestDecryptKeyFromInstance} 的区别：不读文件头 —— 手机 msgbackup
 * 备份库的 `key_meta` 位于包装头 `0x2b..0xaa`（而非 `nt_msg.db` 的 `0x2f..0xaf`），
 * 调用方已经从包装头解析出来。服务端按当前 SSO 会话账号校验备份归属，账号不匹配
 * 时返回 OIDB 1006；这里把它转换成可直接展示给用户的完整错误。
 */
export async function requestDecryptKeyForSalt(
  nt: OnlineTicketOidbNt,
  pid: number,
  dbSalt: string,
): Promise<string> {
  const salt = dbSalt.trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(salt)) {
    throw new Error('数据库备份的 key_meta 无效：需要 128 位十六进制字符串');
  }
  try {
    return await RequestDecryptKey.invoke(nt, pid, salt);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/OIDB error 1006\b/.test(message)) {
      throw new Error(
        '该备份不属于当前登录的 QQ 账号（OIDB 1006：数据库不匹配），请登录备份所属账号后再添加。',
      );
    }
    throw error;
  }
}
