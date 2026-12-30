const LEGACY_SHARE_LOCATION_TEXT_RE = /^\[位置共享\]\s*请在新版手机\s*QQ\s*查看[。.]?$/i;

/** 识别 QQ 旧版/多端同步落库的位置共享兼容提示文本。 */
export function isLegacyShareLocationText(text: string): boolean {
  return LEGACY_SHARE_LOCATION_TEXT_RE.test(text.trim());
}
