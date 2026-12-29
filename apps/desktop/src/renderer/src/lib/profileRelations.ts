import { Beer, BookOpen, Dumbbell, Flame, Flower2, Gamepad2, Heart, Utensils } from 'lucide-react';
import type { Contact } from '../im-template/template/types';

/** 与资料卡共用关系名称和图标；只有前四类属于亲密关系。 */
const RELATION_META: Record<number, { label: string; Icon: typeof Heart; intimate: boolean }> = {
  1: { label: '情侣', Icon: Heart, intimate: true },
  26: { label: '死党', Icon: Flame, intimate: true },
  2: { label: '闺蜜', Icon: Flower2, intimate: true },
  3: { label: '基友', Icon: Beer, intimate: true },
  82: { label: '运动搭子', Icon: Dumbbell, intimate: false },
  81: { label: '学习搭子', Icon: BookOpen, intimate: false },
  101: { label: '饭搭子', Icon: Utensils, intimate: false },
};

const DEFAULT_RELATION = { label: '游戏搭子', Icon: Gamepad2, intimate: false };

/** 互动标识的 markId 与关系 displayId 共用同一套值；预设顺序把亲密关系放前。 */
const RELATION_MARK_PRIORITY = [1, 26, 2, 3, 82, 81, 101] as const;

/** 个别资料只带 type 不带 markId 时按已知类型兜底（拍一拍不是关系）。 */
const RELATION_MARK_TYPES: Record<string, number> = {
  intimate: 1,
  lover: 1,
  partner_dining: 101,
  partner_sport: 82,
  partner_study: 81,
};

type RelationProfile = Pick<Contact, 'extRelation' | 'extInfo'>;

export function relationMeta(id: number) {
  return RELATION_META[id] ?? DEFAULT_RELATION;
}

/** 预设关系不是已建立的关系，分组与标志只认当前展示的已知亲密关系。 */
export function intimateRelationOf(contact: Pick<Contact, 'extRelation'>) {
  const id = contact.extRelation?.displayId;
  const relation = id == null ? undefined : RELATION_META[id];
  return relation?.intimate ? relation : null;
}

/**
 * 私聊顶栏使用的已知特殊关系：优先取 20072 displayId，缺失时从 21000
 * 互动标识里按已知关系 markId 推断；不返回默认的「游戏搭子」，也不把 pat 当关系。
 */
export function relationOf(profile?: RelationProfile | null) {
  if (!profile) return null;
  const displayId = profile.extRelation?.displayId;
  if (displayId != null) return RELATION_META[displayId] ?? null;
  const marks = profile.extInfo?.interactMarks ?? [];
  for (const id of RELATION_MARK_PRIORITY) {
    const match = marks.find((mark) => {
      const type = mark.type?.trim().toLowerCase() ?? '';
      if (type === 'pat') return false;
      if (mark.markId === id) return true;
      return mark.markId == null && RELATION_MARK_TYPES[type] === id;
    });
    if (match) return RELATION_META[id] ?? null;
  }
  return null;
}

/** 解析私聊幸运字符（mysteriousCharacter 的 31012 皮肤）；无图标时不展示。 */
export function luckyWordOf(profile?: RelationProfile | null) {
  const marks = profile?.extInfo?.interactMarks ?? [];
  for (const mark of marks) {
    if (mark.type?.trim().toLowerCase() !== 'mysteriouscharacter' && !mark.luckyWord) continue;
    const iconUrl = mark.luckyWord?.iconUrl || mark.iconUrl;
    if (!iconUrl) continue;
    return { name: mark.luckyWord?.name || undefined, iconUrl };
  }
  return null;
}
