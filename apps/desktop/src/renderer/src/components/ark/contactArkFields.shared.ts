import { checkArkJson, type ArkContactEntry } from '../../im-template/template/arkCards';

const ARK_CONTACT_NAME_COLLATOR = new Intl.Collator('zh-CN', { numeric: true });

/** 按最近会话顺序优先，其余按中文名称（含数字自然序）和号码稳定排序。 */
export function sortArkContacts(
  entries: readonly ArkContactEntry[],
  recentOrder?: ReadonlyMap<string, number>,
): ArkContactEntry[] {
  return entries.slice().sort((a, b) => {
    const rankA = recentOrder?.get(a.id);
    const rankB = recentOrder?.get(b.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return ARK_CONTACT_NAME_COLLATOR.compare(a.name, b.name) || a.id.localeCompare(b.id);
  });
}

/** 纯数字 QQ 号 / 群号校验（正整数）。 */
export function parsePositiveInt(value: string): number | null {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const num = Number(text);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/** 预览能不能画：`QqArk` 只认「合法 JSON 且带 meta」的卡片，其余返回 null。 */
export function previewableArk(arkData: string | null): string | null {
  if (!arkData) return null;
  const check = checkArkJson(arkData);
  if (!check.ok) return null;
  try {
    const parsed = JSON.parse(check.pretty) as { meta?: unknown };
    const meta = parsed?.meta;
    return meta && typeof meta === 'object' && Object.keys(meta).length > 0 ? check.pretty : null;
  } catch {
    return null;
  }
}
