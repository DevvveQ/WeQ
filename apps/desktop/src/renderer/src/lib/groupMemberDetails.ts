import {
  formatGlobalGroupLevel,
  formatGlobalGroupPoint,
  memberRemarkSnapshot,
  resolveGroupHonors,
  resolveFiniteSpecialTitleExpireTime,
} from '../../../shared/group_member_profile';
import { formatDateTime } from '@weq/time';
import type { GroupMember } from '../im-template/template/types';

export { memberRemarkSnapshot };

export type MemberMetadata = Pick<
  GroupMember,
  | 'memberRealLevel'
  | 'globalGroupLevel'
  | 'globalGroupPoint'
  | 'honorIds'
  | 'autoRemark'
  | 'specialTitleExpireTime'
  | 'specialConcerned'
  | 'specialShield'
>;

/** 成员分页、侧栏搜索、名片预览与完整资料页共用。旧库缺列时保持未知。 */
export function groupMemberMetadata(row: MemberMetadata): MemberMetadata {
  return {
    memberRealLevel: row.memberRealLevel,
    globalGroupLevel: row.globalGroupLevel,
    globalGroupPoint: row.globalGroupPoint,
    honorIds: row.honorIds,
    autoRemark: row.autoRemark,
    specialTitleExpireTime: row.specialTitleExpireTime,
    specialConcerned: row.specialConcerned,
    specialShield: row.specialShield,
  };
}

type MemberIdentity = MemberMetadata &
  Pick<GroupMember, 'card' | 'customTitle' | 'memberLevel'> & {
    uin?: string;
    nick?: string | null;
    remark?: string | null;
  };

export function memberDetailTooltip(member: MemberIdentity) {
  const honor = resolveGroupHonors(member.honorIds)
    .map((item) => item.name)
    .join('、');
  const level = formatGlobalGroupLevel(member.globalGroupLevel, member.globalGroupPoint);
  const points = formatGlobalGroupPoint(member.globalGroupPoint, member.globalGroupLevel);
  const expiry = resolveFiniteSpecialTitleExpireTime(
    member.specialTitleExpireTime,
    member.customTitle,
  );
  const remark = member.remark?.trim();
  const snapshot = memberRemarkSnapshot(member);
  return [
    member.card?.trim() && `群昵称：${member.card.trim()}`,
    member.nick?.trim() &&
      member.nick.trim() !== member.card?.trim() &&
      `昵称：${member.nick.trim()}`,
    remark && remark !== member.card?.trim() && `备注：${remark}`,
    snapshot && `名称快照：${snapshot}（当时的昵称或备注）`,
    member.memberLevel ? `群等级：Lv.${member.memberLevel}` : '',
    level && `原群魅力：${level}`,
    points && `原群魅力积分：${points}`,
    honor && `群荣誉：${honor}`,
    expiry && `头衔到期：${formatDateTime(new Date(expiry * 1000).toISOString())}`,
  ]
    .filter(Boolean)
    .join('\n');
}
