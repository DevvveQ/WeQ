import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';

export const PROFILE_QUERY_OPTIONS = {
  staleTime: 5 * 60_000,
  cacheTime: 5 * 60_000,
  retry: false as const,
  refetchOnWindowFocus: false,
};

/** 工作区、资料卡缓存可能以 UID 或号码的任一别名命中。已知双方身份矛盾时只展示本群资料。 */
export function groupProfileMismatch(
  uid: string,
  uin: string | undefined,
  profile?: { uid?: string; uin?: string } | null,
) {
  if (!profile) return false;
  if (uid && profile.uid && uid !== profile.uid) return true;
  return (
    /^[1-9]\d*$/.test(uin ?? '') && /^[1-9]\d*$/.test(profile.uin ?? '') && uin !== profile.uin
  );
}

export const contactCardSettingsKey = (binding: QQWriteBinding | null) =>
  ['contact-card-settings', binding] as const;

export const contactProfileKey = (binding: QQWriteBinding | null | undefined, id: string) =>
  ['contact-profile', binding?.expectedAccountUin, binding?.expectedAccountConfigId, id] as const;

/** 个人与群聊共用同一云端名片名称查询键，避免 group-profile-name 重复缓存与双倍失效。 */
export const cardDisplayNameKey = (
  binding: QQWriteBinding | null | undefined,
  kind: 'user' | 'group',
  target: string,
) => ['contact-cloud-name', binding ?? null, kind, target] as const;

export const groupProfileKey = (binding: QQWriteBinding | null | undefined, groupCode: string) =>
  ['group-profile', binding ?? null, groupCode] as const;

export const groupExtendedProfileKey = (
  binding: QQWriteBinding | null | undefined,
  groupCode: string,
) => ['group-profile-joined-at', binding ?? null, groupCode] as const;

export const contactDressKey = (binding: QQWriteBinding | null | undefined, uin: string) =>
  ['contact-dress', binding ?? null, uin] as const;

export const contactQqShowKey = (binding: QQWriteBinding | null | undefined, uin: string) =>
  ['contact-qqshow', binding ?? null, uin] as const;

export const contactBotKey = (binding: QQWriteBinding | null | undefined, uid: string) =>
  ['contact-bot', binding ?? null, uid] as const;

export const groupMemberJoinMethodKey = <T>(input: T) =>
  ['group-member-join-method', input] as const;

const profileKeys = new Set([
  'contact-profile',
  'contact-online-person',
  'contact-cloud-name',
  'contact-dress',
  'contact-qqshow',
  'contact-bot',
  'group-profile',
  'group-profile-joined-at',
  'group-member-join-method',
]);

const profileProcedures = new Set([
  'dressup.peerHome',
  'dressup.peerQqShow',
  'dressup.peerStats',
  'profileExtras.details',
  'profileExtras.region',
  'profileExtras.educationHistory',
  'profileExtras.energy',
  'profileExtras.personalityLabels',
  'profileExtras.sports',
  'profileExtras.yundongActivity',
  'profileExtras.yundongRecords',
  'profileExtras.yundongIndex',
  'profileExtras.similarity',
  'mutualMark.get',
  'qqWrite.commonRelationships',
  'qqWrite.friendClue',
  'qqWrite.memberDetails',
  'qqWrite.memberJoinMethod',
  'qqActions.onlinePerson',
  'qqActions.qzoneSpaceProfile',
  'qqActions.groupSelectedTags',
  'groupMemberPreview',
]);

export function configureProfileQueries(client: QueryClient) {
  for (const key of profileKeys) client.setQueryDefaults([key], { refetchOnMount: true });
  for (const path of profileProcedures)
    client.setQueryDefaults([['account', ...path.split('.')]], { refetchOnMount: true });
}

export function isProfileCacheQuery(key: QueryKey, binding: QQWriteBinding) {
  const [path, target, configId] = key;
  if (path === 'contact-profile' || path === 'contact-online-person')
    return target === binding.expectedAccountUin && configId === binding.expectedAccountConfigId;

  const wireKey = target as { type?: string; input?: QQWriteBinding } | undefined;
  const input =
    typeof path === 'string' && (profileKeys.has(path) || path === 'contact-card-settings')
      ? (target as QQWriteBinding | null)
      : Array.isArray(path) &&
          path[0] === 'account' &&
          profileProcedures.has(path.slice(1).join('.')) &&
          wireKey?.type === 'query'
        ? wireKey.input
        : undefined;
  return (
    input?.expectedAccountUin === binding.expectedAccountUin &&
    input?.expectedAccountConfigId === binding.expectedAccountConfigId
  );
}
