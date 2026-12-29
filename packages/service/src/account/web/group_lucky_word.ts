/**
 * 已收编进 `@weqbot/protocol/web`（kernel 侧文件名 `group-lucky-word.ts`）。
 *
 * WeQ 这边只保留转发，**不要在这里再加业务逻辑**。改逻辑请改 kernel。
 */
export * from '@weqbot/protocol';

/**
 * 切换群默认幸运字符的兼容返回形；协议层统一改为抛 `GroupLuckyWordError(kind: 'permission')` 后，
 * `WebQueryService.equipGroupLuckyWord` 负责兼容转换，避免下游桌面路由在过渡期破坏。
 */
export interface GroupLuckyWordEquipResult {
  permissionDenied: boolean;
}
