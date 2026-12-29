/**
 * PeerDressService — 他人的个性装扮（毫秒级 SSO 查询）。
 *
 * 只有一条链路：`GetUserDressUsing`
 * （`trpc.qqva.qc_userinfo_server.QcUserinfoServer.SsoGetUserOrFriendUsing`），
 * 按目标 uin 找服务端解析过的真实装扮。与好友装扮 SSR 页相比：
 *  - 快得多（毫秒级 vs 数秒），且不需要 vip.qq.com 的 p_skey；
 *  - 只回名片 / 浮屏 / 来电 / 戳一戳等服务端会解析的类别；
 *    **气泡 / 字体 / 头像恒为默认款**，协议层已经剔除（见 `GetUserDressUsing`）；
 *  - 不回名片沉浸视频、头像、SVIP 标记 —— 视频由渲染侧按 itemId 猜测。
 *
 * 与 {@link PeerStatsService} 同构：attach 发生在账号 bootstrap，这里只负责在已 attach
 * 的在线 pid 上发包，失败原样上抛。明确拒绝时停止，不能切换查询途径重试。
 */
import type { NtHelperBinding } from '@weq/native';
import { GetUserDressUsing, type UserDressUsingResult } from '@weqbot/protocol';

import {
  OptionalOnlineRead,
  OptionalReadCooldown,
  optionalReadTarget,
} from './optional_online_read';

export class PeerDressService {
  private readonly dresses: OptionalOnlineRead<UserDressUsingResult>;
  constructor(
    private readonly nt: Pick<NtHelperBinding, 'sendPacket'>,
    private readonly resolvePid: () => number,
    private readonly generation?: () => number,
    accountUin?: string,
  ) {
    this.dresses = new OptionalOnlineRead(
      60_000,
      new OptionalReadCooldown(accountUin, 'peer-dress'),
    );
  }

  /** 查目标 QQ 号正在使用的装扮（已剔除气泡 / 字体 / 头像）。 */
  async getUsingDress(uin: string): Promise<UserDressUsingResult> {
    const target = optionalReadTarget(uin);
    const pid = this.resolvePid();
    const generation = this.generation?.();
    return this.dresses.read(
      `${generation}:${pid}:${target}`,
      () => GetUserDressUsing.invoke(this.nt, pid, { targetUin: Number(target) }),
      () => {
        try {
          return this.generation?.() === generation && this.resolvePid() === pid;
        } catch {
          return false;
        }
      },
    );
  }
}
