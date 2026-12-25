// @ts-nocheck
import type { User } from './types';

export function displayUserName(user: Pick<User, 'displayName' | 'username'>) {
  return user.displayName || user.username;
}

export { displayGroupName } from '@weq/service/display-name';

export { displayGroupMemberName } from '../../../../shared/group_member_order';
