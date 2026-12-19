export const ANTI_RECALL_INTERCEPT_TIP_TEXTS: ReadonlySet<string> = new Set([
  '你尝试撤回以上消息，已拦截。',
  '对方尝试撤回以上消息，已拦截。',
]);

export interface AntiRecallInterceptTipPayload {
  tipJson?: unknown;
  tipType?: unknown;
}

/** 判断单个灰条元素是否命中防撤回触发器补写的「已拦截」灰条指纹。 */
export function isAntiRecallInterceptTipData(
  kind: unknown,
  data: AntiRecallInterceptTipPayload | undefined,
): boolean {
  if (kind !== 'grayTipPoke' || data?.tipType !== 14 || typeof data.tipJson !== 'string')
    return false;
  try {
    const payload = JSON.parse(data.tipJson) as {
      align?: unknown;
      items?: Array<{ txt?: unknown; type?: unknown }>;
    };
    if (payload.align !== 'center' || payload.items?.length !== 1) return false;
    const item = payload.items[0];
    return (
      item?.type === 'nor' &&
      typeof item.txt === 'string' &&
      ANTI_RECALL_INTERCEPT_TIP_TEXTS.has(item.txt)
    );
  } catch {
    return false;
  }
}

/** 判断会话预览对象是否只含一条防撤回「已拦截」灰条。 */
export function isAntiRecallInterceptTipPreview(preview: unknown): boolean {
  if (!preview || typeof preview !== 'object') return false;
  const rec = preview as AntiRecallInterceptTipPayload & {
    kind?: unknown;
    previewElements?: unknown;
  };
  if (Array.isArray(rec.previewElements)) {
    const elements = rec.previewElements.filter(
      (item): item is AntiRecallInterceptTipPayload & { kind?: unknown } =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    );
    return elements.length === 1 && isAntiRecallInterceptTipData(elements[0]!.kind, elements[0]);
  }
  return isAntiRecallInterceptTipData(rec.kind, rec);
}
