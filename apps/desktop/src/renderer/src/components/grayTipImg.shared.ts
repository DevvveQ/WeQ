export interface GrayTipImgInfo {
  src: string;
  localKey?: string;
}

const KNOWN_LOCAL_TIP_ICON_KEYS = new Set<string>(['qqwallet_custom_tips_icon.png']);

/**
 * 归一化灰条 `<img>` 的来源地址：
 * - 将旧版 HTTP 拍一拍道具图升级为 HTTPS（兼容 Remote）；
 * - 识别已知的 QQ 内置小图标文件名（交由渲染层映射到打包资源）；
 * - 未知相对文件名返回 `null`，避免出现破图或吞掉关键图标语义。
 */
export function resolveTipImgRef(
  rawSrc: string,
  localIcons?: Readonly<Record<string, string>>,
): GrayTipImgInfo | null {
  const src = rawSrc.trim();
  if (!src) return null;
  if (
    /^http:\/\/tianquan\.gtimg\.cn\/nudgeaction\/item\/\d+\/expression\.jpg(?:[?#]|$)/i.test(src)
  ) {
    return { src: `https:${src.slice('http:'.length)}` };
  }
  if (/^(https?:|data:|file:|asset:)/i.test(src)) return { src };
  if (KNOWN_LOCAL_TIP_ICON_KEYS.has(src)) {
    return { src: localIcons?.[src] ?? src, localKey: src };
  }
  return null;
}

/** 校验十进制正整数消息序号（兼容超过 Number.MAX_SAFE_INTEGER 的大序号）。 */
export function normalizePositiveSeq(value: unknown): string {
  const raw =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'bigint'
        ? value > 0n
          ? value.toString()
          : ''
        : typeof value === 'number' && Number.isSafeInteger(value) && value > 0
          ? String(value)
          : '';
  if (!/^[1-9]\d*$/.test(raw)) return '';
  try {
    return BigInt(raw) > 0n ? raw : '';
  } catch {
    return '';
  }
}
