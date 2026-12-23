export const FLASH_TRANSFER_MAX_FILES = 200;

/** 闪传有效期可选天数（天）；QQ 抓包 90 天对应请求字段 7776000 秒。 */
export const FLASH_TRANSFER_VALIDITY_DAYS = [14, 90, 180] as const;
export type FlashTransferValidityDays = (typeof FLASH_TRANSFER_VALIDITY_DAYS)[number];
export const FLASH_TRANSFER_DEFAULT_VALIDITY_DAYS: FlashTransferValidityDays = 14;

export function flashTransferValiditySeconds(days: FlashTransferValidityDays): number {
  return days * 24 * 60 * 60;
}

// 仅缺少封面的小型单图允许按需生成卡片缩略图，主进程还会核对文件列表和真实字节。
export const FLASH_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
export const isFlashPreviewImage = (name: string) => /\.(?:jpe?g|png|webp|gif|avif)$/i.test(name);
