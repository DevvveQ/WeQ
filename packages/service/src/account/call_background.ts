/**
 * 通话背景（个性装扮里 appId 17「来电」）的取用策略。
 *
 * 通话窗口要一张底图。优先从账号快照读取；若快照尚未查过该项，直接走原生 SSO
 * `GetUserDressUsing`（`trpc.qqva.qc_userinfo_server.QcUserinfoServer.SsoGetUserOrFriendUsing`，
 * 毫秒级、三端不签、无需 `vip.qq.com` 的 `p_skey`）查询本账号的 `appId = 17` 装扮，
 * 不再为了通话背景触发 `fetchHomeDress` → `self-dress` Android Dalvik CGI。
 *
 * 「能省就省、不能省才查」规则：
 *
 *   1. 账号配置里的装扮快照已经有 `callBgUrl` / `callBgVideoUrl` 且 `callBgCheckedAt` 有值 → 直接用，不联网；
 *   2. 快照里**查过**这一项（`callBgCheckedAt` 有值）但 URL 是空的 → 用户确实没设
 *      通话背景，也不联网；
 *   3. 其余情况（老快照，这一项从没查过）→ 走原生 SSO 查一次，结果写回快照。
 *
 * 第 2 条是「跳过」的关键：光看 URL 是否为空分不清「没设」和「没查过」，会
 * 每次通话都白查一遍。`callBgCheckedAt` 就是这个判据。
 *
 * 查失败**不影响通话**：背景是装饰，通话能不能打通不取决于它。失败只记日志并返回空值。
 */

import type { AccountSession } from '@weq/account';
import type { NtHelperBinding } from '@weq/native';
import { getLogger, logErrorContext } from '../common/logger';
import type { HomeDressSnapshot } from './home_dress';
import { PeerDressService } from './peer_dress';
import type { AccountConfigService } from './user_config';

const logger = getLogger().child({ scope: 'call-background' });

/** 来电（通话背景 + 铃声）业务 appId。 */
const CALL_BG_APP_ID = 17;

export interface CallBackground {
  /** 静态图（视频的首帧 / 视频不可用时的兜底）。 */
  imageUrl: string;
  /** 动态背景。非空时优先播它。 */
  videoUrl: string;
  itemId: number;
  name: string;
}

const EMPTY: CallBackground = { imageUrl: '', videoUrl: '', itemId: 0, name: '' };

/**
 * 从来电（appId 17）预览图推导同目录动态视频地址（`media.mp4`）。
 *
 * 目录段不一定是 itemId，因此仅在命中 `.../funCall/item/<seg>/<file>` 形状时做同目录换名，
 * 绝不按 itemId 猜测拼接。
 */
function deriveCallBgVideoUrl(previewUrl: string): string {
  if (!previewUrl) return '';
  if (/\.mp4(\?|$)/i.test(previewUrl)) return previewUrl;
  const match = previewUrl.match(/^(https:\/\/[^/]+\/funCall\/item\/[^/]+\/)[^/?]+/);
  return match ? `${match[1]}media.mp4` : '';
}

/**
 * 确保拿到当前账号的通话背景。
 *
 * @param config 账号配置服务（快照的读写口）。
 * @param refresh 显式要求重新查一次（装扮页改完之后用）。
 */
export async function ensureCallBackground(
  nt: Pick<NtHelperBinding, 'sendPacket'>,
  session: AccountSession,
  config: AccountConfigService,
  pid: number,
  options: { refresh?: boolean; peerDress?: Pick<PeerDressService, 'getUsingDress'> } = {},
): Promise<CallBackground> {
  const generation = config.onlineGeneration;
  const record = config.getRecord();
  const cached = record?.homeDress;

  // 1 / 2：已经查过这一项就不联网。
  if (!options.refresh && cached?.callBgCheckedAt) {
    return {
      imageUrl: cached.callBgUrl ?? '',
      videoUrl: cached.callBgVideoUrl ?? '',
      itemId: cached.callBgId ?? 0,
      name: cached.callBgName ?? '',
    };
  }

  try {
    const peerDress =
      options.peerDress ??
      new PeerDressService(
        nt,
        () => pid,
        () => config.onlineGeneration,
        session.context.uin,
      );
    const result = await peerDress.getUsingDress(session.context.uin, {
      force: options.refresh === true,
    });
    if (generation !== config.onlineGeneration) return EMPTY;
    const item = result.items.find((entry) => entry.appId === CALL_BG_APP_ID && entry.itemId !== 0);
    const rawPreview = item?.previewUrl ?? '';
    const isDirectVideo = /\.mp4(\?|$)/i.test(rawPreview);
    const imageUrl = isDirectVideo ? '' : rawPreview;
    const videoUrl = deriveCallBgVideoUrl(rawPreview);
    const itemId = item?.itemId ?? 0;
    const name = item?.name ?? '';

    // 背景读取期间首页也可能已刷新，只合并来电相关字段。
    const current = config.getRecord();
    const base: HomeDressSnapshot = current?.homeDress ?? {
      widgetUrl: '',
      cardUrl: '',
      cardVideoUrl: '',
      screenUrl: '',
      tags: [],
    };
    const nextSnapshot: HomeDressSnapshot = {
      ...base,
      callBgCheckedAt: Date.now(),
    };
    if (itemId) {
      nextSnapshot.callBgId = itemId;
      if (name) nextSnapshot.callBgName = name;
      else delete nextSnapshot.callBgName;
      if (imageUrl) nextSnapshot.callBgUrl = imageUrl;
      else delete nextSnapshot.callBgUrl;
      if (videoUrl) nextSnapshot.callBgVideoUrl = videoUrl;
      else delete nextSnapshot.callBgVideoUrl;
    } else {
      delete nextSnapshot.callBgId;
      delete nextSnapshot.callBgName;
      delete nextSnapshot.callBgUrl;
      delete nextSnapshot.callBgVideoUrl;
    }

    // 保留原有的 homeDressCheckedAt（未查过整份首页装扮时传 null，不误标为整份已刷新）。
    config.setHomeDress(nextSnapshot, current?.homeDressCheckedAt ?? null);
    logger.info('resolved call background', {
      event: 'call-background-resolved',
      hasImage: Boolean(imageUrl),
      hasVideo: Boolean(videoUrl),
      itemId,
    });
    return { imageUrl, videoUrl, itemId, name };
  } catch (error) {
    // 卖点：失败不抛出。宁可这通电话用默认底图，也不要因为装饰资源打不开而拨不出去。
    logger.warn('failed to resolve call background; falling back to default', {
      event: 'call-background-failed',
      ...logErrorContext(error),
    });
    return EMPTY;
  }
}
