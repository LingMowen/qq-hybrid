/**
 * 统一发送入口：先走官方机器人，额度不够或权限不允许时回退到 QQ 号（OneBot）。
 *
 * 为什么需要这个层：
 * - 官方侧有硬配额（Bot 维度 60 qpm、单关系 20 qpm、每群每天 1000 条），撞上就发不出去。
 * - 官方侧还可能被群管理员单独关掉主动消息（40034105），这是权限问题，配额再足也没用。
 * - OneBot 走 QQ 客户端协议，不受这两条限制，所以能兜住。
 *
 * 两条通道是**两个不同的 QQ 号**，回退后群里看到的发送者会变。这是既定的取舍，
 * 但必须在返回值（`via`）和日志里写清楚，否则以后没人查得出来。
 *
 * 回退边界（很重要，别扩大）：
 * - 该回退：配额不足、无主动消息权限、被动回复超限 —— 换条路真能解决。
 * - 不该回退：内容不合法、消息被安全策略拒、映射缺失之外的逻辑错误 ——
 *   换条路一样失败，白白消耗另一条通道的额度，还掩盖了真正的问题。
 */

import { log } from '../core/log.ts';
import type { MappingStore } from '../route/mapping.ts';
import type { OneBotReceiver } from '../recv/onebot.ts';
import type { OfficialSender } from './official.ts';
import type { ReplyContext } from './official.ts';
import type { SendResult } from '../types/index.ts';

/** 触发回退的错误码：都是「换条通道就能过」的那一类。 */
const FALLBACK_CODES = new Set([
  40034100, // 主动消息超频控
  40034105, // 主动消息无权限（群管理员关掉了）
  40034128, // 被动回复时间或次数超限
  40034103, // 消息发送超频（同 40034100 的近义码）
]);

export interface DispatchOptions {
  sender: OfficialSender;
  onebot: OneBotReceiver;
  mapping: MappingStore;
  /**
   * 官方额度剩余低于这个数就提前回退，而不是等撞墙。
   *
   * 取 1 是为了「还能发最后一条」；调大可以在快见底时更早切到 QQ 号，
   * 让群里看到的消息发送者更连续。
   */
  fallbackThreshold?: number;
  /** 关掉就永远只用官方通道。 */
  fallbackEnabled?: boolean;
}

/** 判断一次失败是否值得换通道重试。 */
export function shouldFallback(res: SendResult): boolean {
  if (res.ok) return false;
  // 映射缺失是「我们不知道该发给谁」的官方侧问题，OneBot 只要群号就能发，所以能兜
  if (res.rejectedByMapping) return true;

  const text = res.error ?? '';
  // 错误文本里可能带多个码，任意一个命中就回退
  for (const m of text.matchAll(/\d{5,8}/g)) {
    if (FALLBACK_CODES.has(Number(m[0]))) return true;
  }
  // 配额不足是我们自己拦下的（没走到网络），文案固定
  if (text.includes('配额不足')) return true;
  // 官方通道抛了异常：请求根本没能完成，消息肯定没发出去，
  // 这是比「超时」更确定的失败，必须换条腿把话送出去。
  if (text.startsWith('官方通道异常')) return true;
  return false;
}

export class MessageDispatcher {
  private readonly opts: DispatchOptions;
  private readonly threshold: number;
  private readonly fallbackEnabled: boolean;

  constructor(opts: DispatchOptions) {
    this.opts = opts;
    this.threshold = opts.fallbackThreshold ?? 1;
    this.fallbackEnabled = opts.fallbackEnabled ?? true;
  }

  /**
   * 发群消息。先官方，必要时回退到 QQ 号。
   *
   * @param groupId QQ 群号（两条通道都用它做键，官方侧内部会换成 openid）
   */
  async sendGroup(groupId: string, text: string, reply?: ReplyContext): Promise<SendResult> {
    const attempts: Array<'official' | 'onebot'> = [];

    // ---- 第一步：官方通道 ----
    attempts.push('official');
    // 官方腿抛异常（网络中断、URL 非法、底层库异常）不能冒到插件：
    // 这里统一归一成一次失败，后面照常判断能不能降级。
    // 不包的话插件只会收到一个裸异常，降级逻辑等于白写。
    let officialRes: SendResult;
    try {
      officialRes = await this.opts.sender.sendGroup(groupId, text, reply);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.send.error('官方通道抛异常', { groupId, error: msg, hint: '按失败处理，接下来判断能否降级' });
      officialRes = { ok: false, error: `官方通道异常: ${msg}` };
    }

    if (officialRes.ok) {
      return { ...officialRes, via: 'official', attempts };
    }

    // 额度见底时不必再拿一次失败来确认，直接切
    const remaining = this.opts.sender.remainingQuota(groupId);
    const lowQuota = remaining.effective <= this.threshold;

    if (!this.fallbackEnabled) {
      log.send.warn('官方发送失败，但回退已关闭', { groupId, error: officialRes.error });
      return { ...officialRes, via: 'official', attempts };
    }

    if (!lowQuota && !shouldFallback(officialRes)) {
      // 典型的「内容问题」，换通道一样过不了，别再浪费另一条额度
      log.send.error('官方发送失败且不该回退', {
        groupId,
        error: officialRes.error,
        hint: '这是内容或参数问题，换 OneBot 也一样失败，所以没回退',
      });
      return { ...officialRes, via: 'official', attempts };
    }

    // ---- 第二步：回退到 QQ 号 ----
    log.send.warn('官方通道发不出去，回退 QQ 号发送', {
      groupId,
      reason: lowQuota ? `剩余额度 ${remaining.effective} 条` : officialRes.error,
    });

    attempts.push('onebot');
    try {
      const r = await this.opts.onebot.sendGroup(groupId, text);
      if (r.messageId) {
        log.send.info('已用 QQ 号发出', { groupId, messageId: r.messageId });
        return { ok: true, messageId: r.messageId, via: 'onebot', attempts };
      }
      // call() 成功但没返回 message_id：不当作失败，消息大概率已经发出去了
      log.send.info('已用 QQ 号发出（无 message_id）', { groupId });
      return { ok: true, via: 'onebot', attempts };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.send.error('回退 QQ 号也失败了', { groupId, error: msg });
      return {
        ok: false,
        error: `官方: ${officialRes.error ?? '失败'} / QQ号: ${msg}`,
        via: 'onebot',
        attempts,
      };
    }
  }

  /**
   * 发私聊消息。
   *
   * 回退规则与群消息一致，但 OneBot 侧需要一个 QQ 号；只有能从映射里
   * 反查到对方 QQ 时才能回退，否则直接返回官方侧的错误。
   */
  async sendPrivate(userOpenid: string, text: string, reply?: ReplyContext): Promise<SendResult> {
    const attempts: Array<'official' | 'onebot'> = [];
    attempts.push('official');

    // 与群消息同理：官方腿抛异常归一成失败，别让它冒到插件
    let officialRes: SendResult;
    try {
      officialRes = await this.opts.sender.sendPrivate(userOpenid, text, reply);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.send.error('官方私聊通道抛异常', { userOpenid, error: msg });
      officialRes = { ok: false, error: `官方通道异常: ${msg}` };
    }
    if (officialRes.ok) return { ...officialRes, via: 'official', attempts };

    if (!this.fallbackEnabled || !shouldFallback(officialRes)) {
      return { ...officialRes, via: 'official', attempts };
    }

    const userLink = this.opts.mapping.userByOpenid(userOpenid);
    if (!userLink) {
      log.send.warn('私聊无法回退：没有 openid → QQ 号的映射', { userOpenid });
      return {
        ...officialRes,
        error: `${officialRes.error ?? '失败'}（且无映射，无法回退到 QQ 号）`,
        via: 'official',
        attempts,
      };
    }

    log.send.warn('官方私聊失败，回退 QQ 号', { userOpenid, userId: userLink.user_id });
    attempts.push('onebot');
    try {
      const r = await this.opts.onebot.sendPrivate(userLink.user_id, text);
      return { ok: true, messageId: r.messageId, via: 'onebot', attempts };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `官方: ${officialRes.error ?? '失败'} / QQ号: ${msg}`,
        via: 'onebot',
        attempts,
      };
    }
  }
}
