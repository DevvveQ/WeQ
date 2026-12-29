export const CONTACT_CARD_FIELDS = [
  ['avatar', '头像', true],
  ['pendant', '头像挂件', false],
  ['nickname', '昵称', true],
  ['status', '在线状态', true],
  ['friendRelationship', '好友关系', false],
  ['category', '好友分组', false],
  ['accountIdentity', '账号身份（机器人、企业用户）', true],
  ['signatureUpdated', '签名更新时间', false],
  ['remark', '备注', true],
  ['qqNumber', 'QQ 号', true],
  ['qid', 'QID', false],
  ['uid', 'UID', false],
  ['signature', '当前签名', true],
  ['qqShow', '当前 QQ 秀', false],
  ['gender', '性别', true],
  ['age', '年龄', true],
  ['birthday', '生日', true],
  ['constellation', '星座', true],
  ['region', '所在地', true],
  ['zodiac', '生肖', false],
  ['bloodType', '血型', false],
  ['relationshipStatus', '感情状况', false],
  ['school', '学校', false],
  ['occupation', '职业', false],
  ['labels', '标签', false],
  ['photos', '精选图片', false],
  ['sports', '今日步数', false],
  ['common', '共同关系', false],
  ['intimacy', '密友值', false],
  ['intimacyScore', '亲密度', false],
  ['relations', '关系标签', false],
  ['marks', '互动标识摘要', false],
  ['privileges', '已开通特权', true],
  ['level', 'QQ 等级', true],
  ['energy', 'QQ 能量值', false],
  ['likes', '累计获赞', false],
  ['company', '公司', false],
  ['companyRegion', '公司所在地', false],
  ['companyAddress', '公司详细地址', false],
  ['email', '邮箱', false],
  ['description', '个人说明', false],
  ['friendClue', '好友添加信息', false],
  ['botDescription', '机器人简介', true],
  ['botFeatures', '机器人功能', true],
  ['qzoneName', '空间名称', false],
  ['qzoneDescription', '空间说明', false],
  ['senderNameHistory', '历史称呼', false],
  ['clientHistory', '使用过的客户端', false],
] as const;
export const CONTACT_GROUP_FIELDS = [
  ['groupNickname', '群昵称', true],
  ['groupTitle', '专属头衔', false],
  ['groupRole', '群角色', false],
  ['leftGroup', '退群状态', false],
  ['groupLevel', '群内等级', false],
  ['groupHonors', '群荣誉', false],
  ['globalGroupLevel', '原群魅力', false],
  ['globalGroupPoint', '原群魅力积分', false],
  ['joinedAt', '入群时间', false],
  ['groupInvitations', '邀请关系', false],
  ['lastSpeakAt', '最后群发言时间', false],
  ['muteUntil', '禁言截止', false],
] as const;
export type ContactCardField = (typeof CONTACT_CARD_FIELDS)[number][0];
export const CONTACT_IDENTITY_BODY_FIELDS = [
  'remark',
  'qqNumber',
  'qid',
  'uid',
  'signature',
] as const;
export function isContactIdentityBodyField(
  key: ContactCardField,
): key is (typeof CONTACT_IDENTITY_BODY_FIELDS)[number] {
  return CONTACT_IDENTITY_BODY_FIELDS.some((field) => field === key);
}
export type ContactGroupField = (typeof CONTACT_GROUP_FIELDS)[number][0];
export type ContactCardContent = ContactCardField | ContactGroupField;

/**
 * 资料卡与名片设置共用的字段说明（仅覆盖易歧义、历史遗留或有统计边界的字段）。
 */
export const CONTACT_CARD_FIELD_HINTS: Readonly<Partial<Record<ContactCardContent, string>>> = {
  qid: '用户自行设置的专属 QQ ID（类似微信号），并非所有账号都已开通。',
  uid: 'QQ NT 内部使用的唯一账号标识（u_ 开头），用于本地库与接口定位。',
  intimacy: '手机 QQ 资料中的密友值（20070），与好友亲密关系及互动标识相关。',
  intimacyScore: 'QQ 内部记录的亲密度分值（20083），官方主要用于搜索排序权重，与密友值不同。',
  energy: 'QQ 互动活跃能量值，与 QQ 等级、运动步数和密友值均不同。',
  senderNameHistory: '仅统计本机已有聊天记录中观测到过的昵称与群名片变化。',
  clientHistory: '仅统计本机已有消息里观测到过的客户端与设备来源。',
  globalGroupLevel:
    'QQ 早期跨群等级（0–11 级，由多群活跃与群魅力值折算），约 2022 年后已停更冻结，新号多为 0。',
  globalGroupPoint: '对应原群魅力的历史积分，停更后多停留在各档位门槛附近，不反映当前活跃度。',
  groupInvitations: '仅基于本机可查到的入群灰条与系统通知，缺少历史记录时会显示未知。',
};

export function contactCardFieldHint(key: ContactCardContent): string | undefined {
  return CONTACT_CARD_FIELD_HINTS[key];
}
export interface ContactCardSettings {
  visible: Record<ContactCardContent, boolean>;
  order: ContactCardField[];
  groupOrder: ContactGroupField[];
}
const fields = [...CONTACT_CARD_FIELDS, ...CONTACT_GROUP_FIELDS];
export const DEFAULT_CONTACT_CARD: ContactCardSettings = {
  visible: Object.fromEntries(fields.map(([key, , enabled]) => [key, enabled])) as Record<
    ContactCardContent,
    boolean
  >,
  order: order(
    [
      // 1. 身份区（同步 / 本地缓存优先）
      'avatar',
      'pendant',
      'nickname',
      'status',
      'friendRelationship',
      'category',
      'accountIdentity',
      'qqNumber',
      'remark',
      'signature',
      'signatureUpdated',
      'qid',
      'uid',
      // 2. 个人资料：本地缓存字段 → 快速 OIDB 详情 → 慢速空间扩展档
      'gender',
      'age',
      'birthday',
      'constellation',
      'zodiac',
      'bloodType',
      'region',
      'school',
      'occupation',
      'company',
      'email',
      'description',
      'relationshipStatus',
      'companyRegion',
      'companyAddress',
      // 3. QQ 账号：本地特权 / 快速 OIDB → 慢速 HTTP / 空间
      'privileges',
      'level',
      'likes',
      'energy',
      'sports',
      'qzoneName',
      'qzoneDescription',
      // 4. 与我的关系：本地关系 → 快速 OIDB 共同关系 / 标识
      'intimacy',
      'intimacyScore',
      'relations',
      'common',
      'marks',
      'friendClue',
      // 5. 个性展示（慢速媒体 / HTTP）
      'labels',
      'qqShow',
      'photos',
      // 6. 机器人信息
      'botDescription',
      'botFeatures',
      // 7. 历史记录（置于底部）
      'senderNameHistory',
      'clientHistory',
    ] satisfies ContactCardField[],
    CONTACT_CARD_FIELDS.map(([key]) => key),
  ),
  groupOrder: order(
    ['leftGroup', 'groupNickname', 'groupRole', 'groupTitle'] satisfies ContactGroupField[],
    CONTACT_GROUP_FIELDS.map(([key]) => key),
  ),
};
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function order<T extends string>(value: unknown, defaults: readonly T[]): T[] {
  const known = new Set<string>(defaults);
  const selected = Array.isArray(value)
    ? value.filter((key): key is T => typeof key === 'string' && known.has(key))
    : [];
  return [...new Set([...selected, ...defaults])];
}
function groupOrder(value: unknown): ContactGroupField[] {
  if (!Array.isArray(value) || value.length === 0) return [...DEFAULT_CONTACT_CARD.groupOrder];
  // 旧版只能为等级和时间排序，新开关沿用这些字段前后的原有位置。
  const leading = (['groupNickname', 'groupTitle', 'groupRole', 'leftGroup'] as const).filter(
    (key) => !value.includes(key),
  );
  return order([...leading, ...value], DEFAULT_CONTACT_CARD.groupOrder);
}
function cardOrder(value: unknown): ContactCardField[] {
  const normalized = order(value, DEFAULT_CONTACT_CARD.order);
  if (!Array.isArray(value) || value.length === 0) return normalized;
  // 已保存的字段仍按原顺序，新资料行首次出现时靠近相关字段。
  for (const [key, after] of [
    ['relationshipStatus', 'bloodType'],
    ['companyRegion', 'company'],
    ['companyAddress', 'companyRegion'],
  ] as const) {
    if (value.includes(key)) continue;
    normalized.splice(normalized.indexOf(key), 1);
    normalized.splice(normalized.indexOf(after) + 1, 0, key);
  }
  const withIntimacyOrder =
    value.includes('intimacy') && !value.includes('intimacyScore')
      ? normalized.flatMap((key) =>
          key === 'intimacy'
            ? (['intimacy', 'intimacyScore'] as const)
            : key === 'intimacyScore'
              ? []
              : [key],
        )
      : normalized;
  if (value.includes('remark') && value.includes('qqNumber')) return withIntimacyOrder;
  // 旧版身份正文使用固定顺序，保留其渲染顺序和其他分区已保存的排序。
  let index = 0;
  return withIntimacyOrder.map((key) =>
    isContactIdentityBodyField(key) ? CONTACT_IDENTITY_BODY_FIELDS[index++]! : key,
  );
}
/** 旧配置缺项补默认，未知及已移除字段不重新进入设置。 */
export function normalizeContactCard(value: unknown): ContactCardSettings {
  const source = record(value) ? value : {};
  const visible = record(source.visible) ? source.visible : {};
  return {
    visible: Object.fromEntries(
      fields.map(([key, , fallback]) => [
        key,
        typeof visible[key] === 'boolean' ? visible[key] : fallback,
      ]),
    ) as Record<ContactCardContent, boolean>,
    order: cardOrder(source.order),
    groupOrder: groupOrder(source.groupOrder),
  };
}
export function moveContactCardField<T extends string>(keys: T[], key: T, offset: number): T[] {
  const index = keys.indexOf(key);
  const next = index + offset;
  if (index < 0 || next < 0 || next >= keys.length) return keys;
  const result = [...keys];
  result.splice(index, 1);
  result.splice(next, 0, key);
  return result;
}
