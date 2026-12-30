import { createContext } from 'react';
import type { Conversation, Message, User } from '../im-template/template/types';
import { directPokePeerId } from './chatNavigation';
import { profileTargetUser, type ProfileTarget } from './profileNavigation';
import { selfIdentityValues } from './selfIdentity';

export { createGrayTipPersonKey, grayTipJsonPersonParam } from '@weq/service/gray-tip-link';

/** 复用会话已批量读取的本地昵称与备注。 */
export const GrayTipNamesContext = createContext<ReadonlyMap<string, string> | null>(null);

/** 人名按全部身份别名精确匹配；UID、QQ 号占位不能挡住后面的可读昵称。 */
export function createGrayTipNameResolver(
  conversation?: Conversation,
  message?: Message,
  user?: User,
  fallbackNames?: ReadonlyMap<string, string> | null,
) {
  const people = [
    ...(conversation?.type === 'group'
      ? conversation.members
      : conversation?.type === 'direct'
        ? [conversation.otherUser]
        : []),
    ...(message?.sender ? [message.sender] : []),
  ];
  const byIdentity = new Map<string, User>();
  for (const person of people) {
    for (const identity of selfIdentityValues(person)) {
      if (!byIdentity.has(identity)) byIdentity.set(identity, person);
    }
  }
  const self = new Set(selfIdentityValues(user));
  return (identities: readonly string[], labels: readonly string[]): string => {
    const names = identities.flatMap((identity) => {
      const person = byIdentity.get(identity);
      return person ? [person.displayName, person.username] : [];
    });
    const selfName = identities.some((identity) => self.has(identity)) ? user?.displayName : '';
    const profiles = fallbackNames ? identities.map((identity) => fallbackNames.get(identity)) : [];
    const candidates = [...names, ...profiles, ...labels, selfName]
      .map((value) => value?.trim() || '')
      .filter(Boolean);
    return (
      candidates.find(
        (value) => !value.startsWith('u_') && !/^\d+$/.test(value) && !identities.includes(value),
      ) ||
      candidates.find((value) => /^\d+$/.test(value)) ||
      candidates[0] ||
      identities.find(Boolean) ||
      ''
    );
  };
}

/** 只合并节点的明确身份与精确命中的成员资料，不拿昵称或行发送者补空身份。 */
export function grayTipProfileTarget(
  identities: readonly unknown[],
  name: string,
  conversation?: Conversation,
  message?: Message,
  user?: User,
): ProfileTarget | undefined {
  const keys = identities
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(
      (identity) =>
        Boolean(profileTargetUser({ identity, name })) ||
        (identity.startsWith('self:') &&
          selfIdentityValues(user).includes(identity) &&
          Boolean(profileTargetUser({ identity: identity.slice(5), name }))),
    );
  if (!keys.length) return;
  const people = [
    ...(conversation?.type === 'group'
      ? conversation.members
      : conversation?.type === 'direct'
        ? [conversation.otherUser]
        : []),
    ...(user ? [user] : []),
    ...(message?.sender ? [message.sender] : []),
  ];
  const values = (person: User) => [
    ...selfIdentityValues(person),
    ...('uin' in person && typeof person.uin === 'string' ? [person.uin] : []),
  ];
  const matches = people.filter((person) => values(person).some((value) => keys.includes(value)));
  const users = [...keys, ...matches.flatMap(values)]
    .map((identity) => profileTargetUser({ identity, name }))
    .filter((person) => person !== null);
  const uids = new Set(users.map((person) => person.id).filter(Boolean));
  const uins = new Set(
    users.filter((person) => person.identityLabel === 'QQ').map((person) => person.identityValue),
  );
  if (uids.size > 1 || uins.size > 1) return;
  const identity = [...uids][0] || [...uins][0];
  if (!identity) return;
  const code =
    conversation?.type === 'group' ? conversation.group.identityValue || conversation.id : '';
  const directPeerId = directPokePeerId(conversation);
  return {
    identity,
    uin: [...uins][0],
    name,
    avatarUrl: matches[0]?.avatarUrl,
    ...(directPeerId ? { pokePeerId: directPeerId } : {}),
    ...(conversation?.type === 'group' && /^[1-9]\d*$/.test(code)
      ? {
          group: { code, name: conversation.group.name },
          member: conversation.members.find((person) =>
            values(person).some((value) => keys.includes(value)),
          ),
        }
      : {}),
  };
}
