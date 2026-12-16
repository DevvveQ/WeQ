export const FLASH_TRANSFER_MAX_FILES = 200;

// 仅缺少封面的小型单图允许按需生成卡片缩略图，主进程还会核对文件列表和真实字节。
export const FLASH_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
export const isFlashPreviewImage = (name: string) => /\.(?:jpe?g|png|webp|gif|avif)$/i.test(name);
