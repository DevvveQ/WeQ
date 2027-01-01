/**
 * 主页「那年今日」回忆胶囊候选挑选与摘要编排。
 *
 * 铁律：
 * 1. 输入切片与 `getDay` 走完全同一条采样与多源组装管线，保证每条候选锚点 100% 落在详情页内。
 * 2. 严禁跨会话混拼缩略图：高光语录只配同一会话的本地可见照片，绝不拿 A 群的图配 B 好友的话。
 * 3. 严禁将防撤回记录（`anti_recall`）纳入主页胶囊候选池或顶层摘要字段。
 */

import { formatBeijingDateKey, formatCapsuleEraLabel } from './time';
import type {
  OnThisDayCapsuleItem,
  OnThisDayCapsuleSource,
  OnThisDayConvKind,
  OnThisDayFriendBirthday,
  OnThisDayPhoto,
  OnThisDaySummary,
  OnThisDayYearSlice,
} from './types';

const MAX_CAPSULE_CANDIDATES = 12;

function groupAvatarFallback(groupCode: string): string | null {
  return /^\d+$/.test(groupCode) ? `https://p.qlogo.cn/gh/${groupCode}/${groupCode}/100` : null;
}

function userAvatarFallback(uin: string): string | null {
  return uin && /^\d+$/.test(uin) && uin !== '0'
    ? `https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=${uin}`
    : null;
}

function findSameConvPhoto(
  slice: OnThisDayYearSlice,
  kind: OnThisDayConvKind,
  conv: string,
  preferredMsgId?: string,
  preferredTime?: number,
): OnThisDayPhoto | undefined {
  const sameConv = slice.photos.filter(
    (photo) => photo.source !== 'qzone' && photo.kind === kind && photo.conv === conv,
  );
  if (sameConv.length === 0) return undefined;
  if (preferredMsgId) {
    const exact = sameConv.find((photo) => photo.msgId === preferredMsgId);
    if (exact) return exact;
  }
  if (preferredTime !== undefined) {
    let best = sameConv[0]!;
    let bestDiff = Math.abs(best.sendTime - preferredTime);
    for (let i = 1; i < sameConv.length; i++) {
      const candidate = sameConv[i]!;
      const diff = Math.abs(candidate.sendTime - preferredTime);
      if (diff < bestDiff) {
        best = candidate;
        bestDiff = diff;
      }
    }
    return best;
  }
  return sameConv[0];
}

/**
 * 从已完成切片的历史往年数据（+ 今日好友生日）中提炼 6–12 条高信噪比、跨年份、跨来源的候选胶囊项。
 * 防撤回（`recalledMessages`）被彻底隔离，绝不进入此池。
 */
export function buildCapsuleCandidates(
  slices: readonly OnThisDayYearSlice[],
  birthdays: readonly OnThisDayFriendBirthday[],
  today: { year: number; month: number; day: number },
  maxCandidates = MAX_CAPSULE_CANDIDATES,
): OnThisDayCapsuleItem[] {
  const pool: OnThisDayCapsuleItem[] = [];
  const todayDateKey = formatBeijingDateKey(today.year, today.month, today.day);

  // 1. 今日好友生日（最高温度提示，仅取最多 2 位避免挤占往年回忆）
  for (let i = 0; i < Math.min(2, birthdays.length); i++) {
    const b = birthdays[i]!;
    const ageText =
      b.turningAge && b.turningAge > 0 && b.turningAge < 120 ? `（${b.turningAge} 岁）` : '';
    pool.push({
      id: `capsule:${b.id}`,
      source: 'friend_birthday',
      year: today.year,
      month: today.month,
      day: today.day,
      dateKey: todayDateKey,
      yearsAgo: 0,
      eraLabel: '今天生日',
      anchorId: b.id,
      convKind: 'c2c',
      conv: b.uid,
      convUin: b.uin,
      convName: b.name,
      convAvatarUrl: b.avatarUrl ?? userAvatarFallback(b.uin),
      title: b.name,
      excerpt: `今天是 ${b.name} 的生日${ageText}，记得送上一句祝福`,
      badge: '好友生日',
      score: 94 - i * 4,
    });
  }

  for (const slice of slices) {
    const eraLabel = formatCapsuleEraLabel(slice.year, today.year);
    const yearRecencyBonus = Math.max(0, 8 - Math.min(slice.yearsAgo, 8));

    // 2. 缓存中的 QQ 空间官方那年今日（极高信噪比）
    for (const qz of slice.qzoneMemories ?? []) {
      if (!qz.text && qz.imageUrls.length === 0) continue;
      pool.push({
        id: `capsule:${slice.year}:${qz.id}`,
        source: 'qzone_memory',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: qz.id,
        convName: qz.nickname || 'QQ 空间',
        convUin: qz.uin,
        convAvatarUrl: userAvatarFallback(qz.uin),
        title: qz.nickname || 'QQ 空间动态',
        excerpt: qz.text || `分享了 ${qz.imageUrls.length} 张空间照片`,
        badge: 'QQ 空间',
        ...(qz.imageUrls[0] ? { thumbnailUrl: qz.imageUrls[0] } : {}),
        sendTime: qz.timestamp,
        timeText: qz.timeText,
        score: 92 + (qz.imageUrls.length > 0 ? 5 : 0) + yearRecencyBonus * 0.5,
      });
    }

    // 3. 聊天精选高光语录（私聊高权，严格同会话配图）
    for (let i = 0; i < slice.highlights.length; i++) {
      const h = slice.highlights[i]!;
      const sameConvPhoto =
        h.matchedPhoto && h.matchedPhoto.kind === h.kind && h.matchedPhoto.conv === h.conv
          ? h.matchedPhoto
          : findSameConvPhoto(slice, h.kind, h.conv, h.msgId, h.sendTime);
      pool.push({
        id: `capsule:${slice.year}:${h.id}`,
        source: 'chat_highlight',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: h.id,
        convKind: h.kind,
        conv: h.conv,
        convUin: h.convUin,
        convName: h.convName,
        convAvatarUrl: h.convAvatarUrl,
        msgId: h.msgId,
        msgSeq: h.msgSeq,
        title: h.convName,
        excerpt: h.text,
        badge: h.kind === 'c2c' ? '私聊语录' : '群聊语录',
        ...(sameConvPhoto ? { thumbnailPhoto: sameConvPhoto } : {}),
        sendTime: h.sendTime,
        timeText: h.timeText,
        score:
          86 +
          (h.kind === 'c2c' ? 8 : 0) +
          (sameConvPhoto ? 4 : 0) +
          (h.contextBefore?.length || h.contextAfter?.length ? 3 : 0) -
          i * 3 +
          yearRecencyBonus * 0.4,
      });
    }

    // 4. 群精华消息
    for (let i = 0; i < Math.min(3, slice.groupEssences.length); i++) {
      const e = slice.groupEssences[i]!;
      pool.push({
        id: `capsule:${slice.year}:${e.id}`,
        source: 'group_essence',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: e.id,
        convKind: 'group',
        conv: e.groupCode,
        convUin: e.groupCode,
        convName: e.groupName,
        convAvatarUrl: e.groupAvatarUrl ?? groupAvatarFallback(e.groupCode),
        ...(e.msgId ? { msgId: e.msgId } : {}),
        msgSeq: e.msgSeq,
        title: e.groupName,
        excerpt: e.messagePreview || `${e.senderName} 的消息被设为群精华`,
        badge: '群精华',
        sendTime: e.timestamp,
        timeText: e.timeText,
        score: 84 + (e.messagePreview ? 5 : 0) - i * 3 + yearRecencyBonus * 0.3,
      });
    }

    // 5. QQ 收藏
    for (let i = 0; i < Math.min(3, slice.collections.length); i++) {
      const col = slice.collections[i]!;
      const convKind = col.groupCode ? 'group' : col.authorUid ? 'c2c' : undefined;
      pool.push({
        id: `capsule:${slice.year}:${col.id}`,
        source: 'collection',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: col.id,
        ...(convKind ? { convKind } : {}),
        ...(col.groupCode ? { conv: col.groupCode, convUin: col.groupCode } : {}),
        convName: col.groupName || col.authorName || 'QQ 收藏',
        convAvatarUrl: col.groupCode
          ? groupAvatarFallback(col.groupCode)
          : col.authorUin
            ? userAvatarFallback(col.authorUin)
            : null,
        title: col.title || 'QQ 收藏',
        excerpt: col.excerpt || col.title || '收藏了一条内容',
        badge: 'QQ 收藏',
        ...(col.thumbnailUrl ? { thumbnailUrl: col.thumbnailUrl } : {}),
        sendTime: col.timestamp,
        timeText: col.timeText,
        score: 83 - i * 3 + yearRecencyBonus * 0.3,
      });
    }

    // 6. 纪念日（入群 / 建群 / 加好友）
    for (let i = 0; i < Math.min(3, slice.anniversaries.length); i++) {
      const ann = slice.anniversaries[i]!;
      const isFriend = ann.kind === 'friend_added';
      const excerpt =
        ann.kind === 'group_join'
          ? `加入了群聊「${ann.targetName}」`
          : ann.kind === 'group_create'
            ? `群聊「${ann.targetName}」在这一天创建`
            : ann.verifyMsg
              ? `与 ${ann.targetName} 相识：「${ann.verifyMsg}」`
              : `与 ${ann.targetName} 成为好友`;
      pool.push({
        id: `capsule:${slice.year}:${ann.id}`,
        source: isFriend ? 'friend_anniversary' : 'group_anniversary',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: ann.id,
        convKind: isFriend ? 'c2c' : 'group',
        conv: ann.targetId,
        convUin: ann.targetUin,
        convName: ann.targetName,
        convAvatarUrl: ann.avatarUrl,
        title: ann.targetName,
        excerpt,
        badge:
          ann.kind === 'group_join'
            ? '入群纪念'
            : ann.kind === 'group_create'
              ? '建群纪念'
              : '好友纪念',
        sendTime: ann.timestamp,
        timeText: ann.timeText,
        score: 82 - i * 3 + yearRecencyBonus * 0.3,
      });
    }

    // 7. 缓存中的历史个性签名
    for (const sig of slice.signatures ?? []) {
      if (!sig.text) continue;
      pool.push({
        id: `capsule:${slice.year}:${sig.id}`,
        source: 'signature_history',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: sig.id,
        convName: '个性签名',
        convUin: sig.targetUin,
        convAvatarUrl: userAvatarFallback(sig.targetUin),
        title: '历史签名',
        excerpt: sig.text,
        badge: '历史签名',
        sendTime: sig.timestamp,
        timeText: sig.timeText,
        score: 81 + yearRecencyBonus * 0.3,
      });
    }

    // 8. 本地可展示实拍照片（严格自配该照片）
    for (let i = 0; i < Math.min(2, slice.photos.length); i++) {
      const photo = slice.photos[i]!;
      if (photo.source === 'qzone') continue;
      pool.push({
        id: `capsule:${slice.year}:photo:${photo.id}`,
        source: 'chat_photo',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: photo.id,
        convKind: photo.kind,
        conv: photo.conv,
        convUin: photo.kind === 'group' ? photo.conv : photo.senderUin,
        convName: photo.convName,
        convAvatarUrl:
          photo.kind === 'group'
            ? groupAvatarFallback(photo.conv)
            : userAvatarFallback(photo.senderUin),
        msgId: photo.msgId,
        msgSeq: photo.msgSeq,
        title: photo.convName,
        excerpt: `${photo.senderName} 分享了一张照片`,
        badge: '实拍照片',
        thumbnailPhoto: photo,
        sendTime: photo.sendTime,
        timeText: photo.timeText,
        score: 76 - i * 3 + yearRecencyBonus * 0.3,
      });
    }

    // 9. 群公告
    for (let i = 0; i < Math.min(2, slice.groupBulletins.length); i++) {
      const b = slice.groupBulletins[i]!;
      if (!b.text) continue;
      pool.push({
        id: `capsule:${slice.year}:${b.id}`,
        source: 'group_bulletin',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: b.id,
        convKind: 'group',
        conv: b.groupCode,
        convUin: b.groupCode,
        convName: b.groupName,
        convAvatarUrl: b.groupAvatarUrl ?? groupAvatarFallback(b.groupCode),
        title: b.groupName,
        excerpt: b.text,
        badge: '群公告',
        sendTime: b.timestamp,
        timeText: b.timeText,
        score: 74 - i * 3 + yearRecencyBonus * 0.2,
      });
    }

    // 10. 表情包首次出现彩蛋（不含防撤回）
    for (let i = 0; i < Math.min(1, slice.firstSeenMemes.length); i++) {
      const m = slice.firstSeenMemes[i]!;
      pool.push({
        id: `capsule:${slice.year}:${m.id}`,
        source: 'meme_first_seen',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: m.id,
        convKind: m.firstConvType,
        conv: m.firstConvId,
        convName: m.firstConvName,
        msgId: m.firstMsgId,
        msgSeq: m.firstMsgSeq,
        title: m.firstConvName,
        excerpt: `表情「${m.label || m.archiveCode}」首次出现，累计流传 ${m.msgCount} 次`,
        badge: '表情起源',
        sendTime: m.firstTime,
        timeText: m.timeText,
        score: 70 + yearRecencyBonus * 0.2,
      });
    }

    // 11. 若当年仅有聊天数量而无高光/图/其他高价值项，也保留一条保底锚点指向最活跃会话
    if (
      slice.totalMessages > 0 &&
      slice.highlights.length === 0 &&
      slice.photos.length === 0 &&
      slice.conversations.length > 0
    ) {
      const topConv = slice.conversations[0]!;
      pool.push({
        id: `capsule:${slice.year}:conv:${topConv.kind}:${topConv.conv}`,
        source: 'chat_highlight',
        year: slice.year,
        month: today.month,
        day: today.day,
        dateKey: slice.dateKey,
        yearsAgo: slice.yearsAgo,
        eraLabel,
        anchorId: `${topConv.kind}:${topConv.conv}:${topConv.firstMsgId || topConv.sampleMsgId}`,
        convKind: topConv.kind,
        conv: topConv.conv,
        convUin: topConv.uin,
        convName: topConv.name,
        convAvatarUrl: topConv.avatarUrl,
        ...(topConv.firstMsgId ? { msgId: topConv.firstMsgId } : {}),
        ...(topConv.firstMsgSeq ? { msgSeq: topConv.firstMsgSeq } : {}),
        title: topConv.name,
        excerpt: `这一天一共聊了 ${slice.totalMessages} 条消息`,
        badge: topConv.kind === 'c2c' ? '私聊回忆' : '群聊回忆',
        sendTime: topConv.firstSendTime,
        score: 55 + Math.min(slice.totalMessages, 100) * 0.1,
      });
    }
  }

  // 防御性过滤：确保绝无 anti_recall 混入
  const safePool = pool.filter(
    (item) => (item.source as string) !== 'anti_recall' && Boolean(item.excerpt.trim()),
  );

  // 跨年份、跨来源多样性挑选（6–12 条）：
  // 先按分数排序，第一轮限制每年最多 3 条、每来源最多 4 条、同会话最多 2 条；不足时第二轮放宽补足。
  safePool.sort((a, b) => b.score - a.score || b.year - a.year || a.id.localeCompare(b.id));

  const picked: OnThisDayCapsuleItem[] = [];
  const seenAnchor = new Set<string>();
  const perYear = new Map<number, number>();
  const perSource = new Map<OnThisDayCapsuleSource, number>();
  const perConv = new Map<string, number>();

  for (const item of safePool) {
    if (picked.length >= maxCandidates) break;
    const key = `${item.year}:${item.anchorId}`;
    if (seenAnchor.has(key)) continue;
    const yCount = perYear.get(item.year) ?? 0;
    const sCount = perSource.get(item.source) ?? 0;
    const convKey = item.conv ? `${item.convKind ?? ''}:${item.conv}` : '';
    const cCount = convKey ? (perConv.get(convKey) ?? 0) : 0;
    if (yCount >= 3 || sCount >= 4 || (convKey && cCount >= 2)) continue;
    seenAnchor.add(key);
    perYear.set(item.year, yCount + 1);
    perSource.set(item.source, sCount + 1);
    if (convKey) perConv.set(convKey, cCount + 1);
    picked.push(item);
  }

  if (picked.length < maxCandidates) {
    for (const item of safePool) {
      if (picked.length >= maxCandidates) break;
      const key = `${item.year}:${item.anchorId}`;
      if (seenAnchor.has(key)) continue;
      seenAnchor.add(key);
      picked.push(item);
    }
  }

  return picked;
}

export function composeSummaryFromSlices(
  slices: readonly OnThisDayYearSlice[],
  birthdays: readonly OnThisDayFriendBirthday[],
  today: { year: number; month: number; day: number },
  todayDateKey: string,
  computedAt: number,
): OnThisDaySummary {
  const candidates = buildCapsuleCandidates(slices, birthdays, today, MAX_CAPSULE_CANDIDATES);

  const sourceCounts: Partial<Record<OnThisDayCapsuleSource, number>> = {};
  if (birthdays.length > 0) sourceCounts.friend_birthday = birthdays.length;
  for (const slice of slices) {
    if (slice.highlights.length > 0) {
      sourceCounts.chat_highlight = (sourceCounts.chat_highlight ?? 0) + slice.highlights.length;
    }
    if (slice.photos.length > 0) {
      sourceCounts.chat_photo = (sourceCounts.chat_photo ?? 0) + slice.photos.length;
    }
    if (slice.collections.length > 0) {
      sourceCounts.collection = (sourceCounts.collection ?? 0) + slice.collections.length;
    }
    if (slice.groupEssences.length > 0) {
      sourceCounts.group_essence = (sourceCounts.group_essence ?? 0) + slice.groupEssences.length;
    }
    if (slice.groupBulletins.length > 0) {
      sourceCounts.group_bulletin =
        (sourceCounts.group_bulletin ?? 0) + slice.groupBulletins.length;
    }
    const groupAnnivs = slice.anniversaries.filter((a) => a.kind !== 'friend_added').length;
    const friendAnnivs = slice.anniversaries.filter((a) => a.kind === 'friend_added').length;
    if (groupAnnivs > 0) {
      sourceCounts.group_anniversary = (sourceCounts.group_anniversary ?? 0) + groupAnnivs;
    }
    if (friendAnnivs > 0) {
      sourceCounts.friend_anniversary = (sourceCounts.friend_anniversary ?? 0) + friendAnnivs;
    }
    if (slice.qzoneMemories?.length) {
      sourceCounts.qzone_memory = (sourceCounts.qzone_memory ?? 0) + slice.qzoneMemories.length;
    }
    if (slice.signatures?.length) {
      sourceCounts.signature_history =
        (sourceCounts.signature_history ?? 0) + slice.signatures.length;
    }
    if (slice.firstSeenMemes.length > 0) {
      sourceCounts.meme_first_seen =
        (sourceCounts.meme_first_seen ?? 0) + slice.firstSeenMemes.length;
    }
  }

  if (candidates.length === 0) {
    return {
      hasData: false,
      month: today.month,
      day: today.day,
      todayDateKey,
      yearCount: 0,
      featuredYear: 0,
      yearsAgo: 0,
      eraLabel: '',
      totalMessages: 0,
      convKind: 'c2c',
      conv: '',
      convName: '',
      convUin: '',
      convAvatarUrl: null,
      excerpt: '',
      computedAt,
      candidates: [],
      birthdayCount: birthdays.length,
      birthdays: [...birthdays],
      sourceCounts,
    };
  }

  const featured = candidates[0]!;
  const featuredSlice = slices.find((s) => s.year === featured.year);
  const legacyConvKind: OnThisDayConvKind = featured.convKind === 'group' ? 'group' : 'c2c';
  const legacyConv = featured.conv ?? '';
  const legacyConvName = featured.convName || featured.title || legacyConv;
  const legacyConvUin = featured.convUin ?? '';
  const legacyConvAvatarUrl =
    featured.convAvatarUrl ??
    (legacyConvKind === 'group'
      ? groupAvatarFallback(legacyConv)
      : userAvatarFallback(legacyConvUin));

  return {
    hasData: true,
    month: today.month,
    day: today.day,
    todayDateKey,
    yearCount: slices.length,
    featuredYear: featured.year,
    yearsAgo: featured.yearsAgo,
    eraLabel: featured.eraLabel,
    totalMessages: featuredSlice?.totalMessages ?? 0,
    convKind: legacyConvKind,
    conv: legacyConv,
    convName: legacyConvName,
    convUin: legacyConvUin,
    convAvatarUrl: legacyConvAvatarUrl,
    excerpt: featured.excerpt,
    ...(featured.thumbnailPhoto ? { thumbnailPhoto: featured.thumbnailPhoto } : {}),
    computedAt,
    candidates,
    featuredAnchor: featured,
    birthdayCount: birthdays.length,
    birthdays: [...birthdays],
    sourceCounts,
  };
}
