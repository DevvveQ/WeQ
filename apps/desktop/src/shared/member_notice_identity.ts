import { groupMemberNoticeKey } from '@weq/service/notification-settings';

interface NoticeIdentity {
  groupCode?: string | bigint;
  uid: string;
  uin?: string | bigint;
  memberFlag?: number;
}

export function validNoticeMember(groupCode: string, row: NoticeIdentity) {
  return (
    (row.groupCode === undefined || String(row.groupCode) === groupCode) &&
    (row.memberFlag === undefined || row.memberFlag === 0) &&
    /^[1-9]\d*$/.test(String(row.uin ?? '')) &&
    Boolean(groupMemberNoticeKey(groupCode, row.uid))
  );
}

/** 历史行不能覆盖现成员。同一 UID 有多条现成员时无法确定该给谁设置。 */
export function currentNoticeMembers<T extends NoticeIdentity>(
  groupCode: string,
  rows: readonly T[],
) {
  const current = new Map<string, T>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (
      row.memberFlag === 1 ||
      (row.groupCode !== undefined && String(row.groupCode) !== groupCode)
    )
      continue;
    if (seen.has(row.uid)) current.delete(row.uid);
    else if (validNoticeMember(groupCode, row)) current.set(row.uid, row);
    seen.add(row.uid);
  }
  return current;
}
