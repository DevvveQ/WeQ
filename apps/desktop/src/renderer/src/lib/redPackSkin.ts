/** 红包封面统一按 id 降序（新封面在前、旧封面在后）。 */
export function sortRedPackSkinsNewestFirst<T extends { id: number }>(skins: readonly T[]): T[] {
  return [...skins].sort((left, right) => right.id - left.id);
}
