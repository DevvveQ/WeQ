import { AsyncLocalStorage } from 'node:async_hooks';
import type { MessageSendOrigin } from '../shared/message_device_source';

const sendOriginScope = new AsyncLocalStorage<MessageSendOrigin | undefined>();

/** 绑定当前异步调用链的消息发送入口来源（仅影响本机 WeQ 发送记录）。 */
export function withSendOrigin<T>(origin: MessageSendOrigin | undefined, fn: () => T): T {
  return sendOriginScope.run(origin, fn);
}

/** 读取当前异步调用链的消息发送入口来源。 */
export function currentSendOrigin(): MessageSendOrigin | undefined {
  return sendOriginScope.getStore();
}
