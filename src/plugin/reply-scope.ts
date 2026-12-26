/**
 * 「这条消息正在被处理」的作用域。
 *
 * 插件回消息有两条路：`ctx.reply(msg, ...)` 知道自己在回哪条，`ctx.sendToGroup(群号, ...)`
 * 只知道群。后者的签名里没有 msg，于是它永远按**主动消息**发——群主一旦关掉
 * 「机器人主动在群聊内发言」，所有走 `sendToGroup*` 的地方（设置中心面板、版本菜单、
 * 审核卡片……）就全线撞 40034105，群里一个字都收不到。
 *
 * 这里在分发入口记下当前正在处理的消息，发送时顺手捞出来当被动回复的锚点。
 * 插件一行都不用改，也不该改：它本来就没有「我在回哪条」这个信息可传。
 *
 * 用 AsyncLocalStorage 而不是模块级变量：同一插件的多条消息可能并发处理，
 * 共享一个变量会把 A 的 msg_id 挂到 B 的回复上。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { UnifiedMessage } from '../types/index.ts';

const scope = new AsyncLocalStorage<UnifiedMessage>();

/** 在「正在处理 msg」的作用域里执行 fn。分发入口调用。 */
export function runInReplyScope<T>(msg: UnifiedMessage, fn: () => T): T {
  return scope.run(msg, fn);
}

/**
 * 取当前正在处理的消息。
 *
 * 给了 `groupId` 就只认这个群的：版本监控在处理 A 群消息时顺手给 B 群发通知，
 * 那条通知不该套上 A 群的 msg_id——平台会直接拒（msg_id 与群不匹配）。
 */
export function currentReplyMessage(groupId?: string): UnifiedMessage | undefined {
  const msg = scope.getStore();
  if (!msg) return undefined;
  if (groupId !== undefined && String(msg.groupId ?? '') !== String(groupId)) return undefined;
  return msg;
}
