/**
 * 年度报告各页共用的联系人与群聊展示名兜底工具。
 *
 * 纯字符串逻辑、零平台依赖（可在 Worker 线程中直接复用）。
 */

export type ContactFallbackRole = 'friend' | 'group-member';

const CONTACT_FALLBACK_LABEL: Readonly<Record<ContactFallbackRole, string>> = {
  friend: '某位好友',
  'group-member': '某位群友',
};

/**
 * 仅认可真实纯数字 QQ 号（排除空串、`'0'` 与 NT Base64 UID `u_...`）。
 */
export function normalizeNumericUin(uin: string | null | undefined): string {
  const trimmed = String(uin ?? '').trim();
  return /^[1-9]\d*$/.test(trimmed) ? trimmed : '';
}

/**
 * 统一的联系人展示名解析：
 *  1. 依次取第一个非空候选名（如备注 > 昵称，或群名片 > 昵称 > 消息自带名）；
 *  2. 候选全空时，仅在存在真实纯数字 QQ 号时显示 `QQ ${uin.slice(-4)}`；
 *  3. 严禁对 NT Base64 UID（`u_...`）截尾冒充 QQ 号，缺少真实 uin 时兜底
 *     `某位好友` / `某位群友`。
 */
export function resolveContactDisplayName(options: {
  names: ReadonlyArray<string | null | undefined>;
  uin?: string | null;
  role: ContactFallbackRole;
}): string {
  for (const raw of options.names) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed) return trimmed;
  }
  const realUin = normalizeNumericUin(options.uin);
  if (realUin) return `QQ ${realUin.slice(-4)}`;
  return CONTACT_FALLBACK_LABEL[options.role];
}

/**
 * 统一的群名兜底：已退/解散群缺少群资料（名称为空或仅剩裸群号）时显示 `群 ${groupCode}`。
 */
export function resolveGroupDisplayName(
  groupName: string | null | undefined,
  groupCode: string | null | undefined,
): string {
  const trimmed = String(groupName ?? '').trim();
  const code = String(groupCode ?? '').trim();
  if (trimmed && trimmed !== code) return trimmed;
  return code ? `群 ${code}` : '未知群聊';
}
