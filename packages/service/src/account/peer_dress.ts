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
import { OperationError } from '../common/operation_error';
import { toPeerDress, toPeerDressFromUsing, type PeerDressSnapshot } from './home_dress';
import type { WebQueryService } from './web';
import type { FriendDress } from './web/friend_dress';

import {
  OptionalOnlineRead,
  OptionalReadCooldown,
  optionalReadFailure,
  optionalReadTarget,
  stopOptionalOnlineRead,
} from './optional_online_read';

const PEER_HOME_HINT =
  '获取失败 —— 个性主页要拿该账号的 QQ 会员票据去查，请确认这个账号的 QQ 客户端正在运行。';

export interface ResolveFriendDressOptions {
  /** 提供时允许在 SSO 临时失败后回退好友装扮 SSR 页。 */
  webQuery?: Pick<WebQueryService, 'getFriendDress'>;
  /** 是否允许回退 SSR（离线或未启用 Web 能力时传 false）。默认 true。 */
  allowSsr?: boolean;
  /** 异步边界校验（账号或数据源切换时抛错中止）。 */
  checkCurrent?: () => void;
  /** 是否一并构建展示用 PeerDressSnapshot（含 HEAD 预览升级 / 名片视频探测）。默认 false。 */
  includeSnapshot?: boolean;
  /** 强制跳过短期内存缓存（仍遵守冷却与切号校验）。 */
  force?: boolean;
}

export type ResolvedFriendDress =
  | {
      source: 'sso';
      using: UserDressUsingResult;
      dress: null;
      snapshot?: PeerDressSnapshot;
    }
  | {
      source: 'ssr';
      using: null;
      dress: FriendDress | null;
      snapshot?: PeerDressSnapshot | null;
    };

export class PeerDressService {
  private readonly dresses: OptionalOnlineRead<UserDressUsingResult>;
  constructor(
    private readonly nt: Pick<NtHelperBinding, 'sendPacket'>,
    private readonly resolvePid: () => number,
    private readonly generation?: () => number,
    accountUin?: string,
  ) {
    const safePid = () => {
      try {
        return this.resolvePid();
      } catch {
        return 0;
      }
    };
    this.dresses = new OptionalOnlineRead(
      60_000,
      new OptionalReadCooldown(accountUin, 'peer-dress', safePid),
    );
  }

  /** 查目标 QQ 号正在使用的装扮（已剔除气泡 / 字体 / 头像）。 */
  async getUsingDress(uin: string, options?: { force?: boolean }): Promise<UserDressUsingResult> {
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
      options?.force ? { force: true } : undefined,
    );
  }

  /**
   * 统一的好友装扮解析入口：毫秒级 SSO 优先、临时故障回退 SSR，并收口冷却与错误语义。
   *
   * - SSO 成功（含空列表）直接返回，不回退慢速 SSR；
   * - 切号 / 明确拒绝（限流、风控、换票仍拒）立刻停止，绝不切通道重试；
   * - 仅 SSO 临时故障且允许回退时才调 `webQuery.getFriendDress`。
   */
  async resolveFriendDress(
    uin: string,
    options: ResolveFriendDressOptions = {},
  ): Promise<ResolvedFriendDress> {
    const target = optionalReadTarget(uin);
    options.checkCurrent?.();

    let ssoError: unknown;
    try {
      const using = await this.getUsingDress(target, { force: options.force });
      options.checkCurrent?.();
      if (options.includeSnapshot) {
        const snapshot = await toPeerDressFromUsing(using);
        options.checkCurrent?.();
        return { source: 'sso', using, dress: null, snapshot };
      }
      return { source: 'sso', using, dress: null };
    } catch (error) {
      ssoError = error;
    }

    options.checkCurrent?.();
    if (ssoError instanceof Error && /QQ 进程已切换|安全模式/.test(ssoError.message)) {
      throw ssoError;
    }
    if (stopOptionalOnlineRead(ssoError)) {
      throw optionalReadFailure('个性主页', ssoError);
    }
    if (options.allowSsr === false || !options.webQuery) {
      throw new OperationError(PEER_HOME_HINT, 'unavailable', { cause: ssoError });
    }

    let dress: FriendDress | null;
    try {
      dress = await options.webQuery.getFriendDress(target);
    } catch (error) {
      options.checkCurrent?.();
      throw optionalReadFailure('个性主页', error);
    }
    options.checkCurrent?.();
    if (options.includeSnapshot) {
      const snapshot = dress ? await toPeerDress(dress) : null;
      options.checkCurrent?.();
      return { source: 'ssr', using: null, dress, snapshot };
    }
    return { source: 'ssr', using: null, dress };
  }
}
