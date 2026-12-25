/**
 * 群显示名称的唯一口径：
 * - 除名片/完整群资料页标题等需要编辑真实群名的位置（及 AI 隐私默认关闭时）外，
 *   所有群名展示位统一优先显示群备注，未设置时回落到真实群名。
 */
export interface GroupDisplayNameInput {
  name?: string | null;
  groupName?: string | null;
  remark?: string | null;
}

export function displayGroupName(group: GroupDisplayNameInput, fallback = ''): string {
  return group.remark?.trim() || group.name?.trim() || group.groupName?.trim() || fallback;
}
