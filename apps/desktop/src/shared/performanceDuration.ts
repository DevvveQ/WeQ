// 完整记录的截止时间使用单次 setTimeout 调度，延迟不得溢出有符号 32 位毫秒。
export const MAX_FULL_DURATION_MINUTES = Math.floor(2_147_483_647 / 60_000);
