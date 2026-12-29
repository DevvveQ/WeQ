/**
 * `group_info` — group-related database accessors.
 */

export { GroupEssenceDb } from './essence';
export type { GroupEssenceDbOptions, GroupEssence } from './essence';

export { GroupMemberLevelInfoDb } from './member_level';
export type {
  GroupMemberLevelInfoDbOptions,
  GroupMemberLevelInfo,
  GroupLevelConfigItem,
} from './member_level';

export { GroupDetailDb } from './detail';
export type { GroupDetailDbOptions, GroupDetail, GroupAddress, GroupCustomLabel } from './detail';

export { GroupBulletinDb } from './bulletin';
export type { GroupBulletinDbOptions, GroupBulletin } from './bulletin';

export {
  GroupMemberDb,
  GROUP_HONOR_NAMES,
  GROUP_HONOR_ICON_URLS,
  decodeMemberHonorIds,
} from './member';
export type {
  GroupMemberDbOptions,
  GroupMember,
  GroupMemberBotSignal,
  GlobalGroupCharmRecord,
} from './member';

export { GroupNotifyDb } from './notify';
export type {
  GroupNotifyDbOptions,
  GroupNotify,
  GroupNotifyTable,
  GroupNotifyPageCursor,
  GroupNotifyApprovedJoinsPageOptions,
  GroupNotifyApprovedJoinRow,
  GroupNotifyApprovedJoinsPage,
  GroupNotifyUserInfo,
  GroupNotifyGroupInfo,
} from './notify';
export { GroupNotifyStatus, GroupNotifyVerifyStatus } from './notify';

export { GroupExtDb } from './ext';
export type { GroupExtDbOptions, GroupExt, GroupOwnerInfo } from './ext';

export { GroupTodoDb, TODO_BIZ_TYPE_GROUP, TODO_JUMP_TYPE_MESSAGE } from './todo';
export type { GroupTodoDbOptions, GroupTodo } from './todo';
