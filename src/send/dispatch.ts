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

import { createHash } from 'node:crypto';
import type { MediaFileType } from './official.ts';
import { log } from '../core/log.ts';
import { GROUP_INACTIVE } from '../route/group-access.ts';
import type { MappingStore } from '../route/mapping.ts';
import type { OneBotReceiver } from '../recv/onebot.ts';
import type { OfficialSender } from './official.ts';
import type { ReplyContext } from './official.ts';
import type { SendResult } from '../types/index.ts';
import type { Keyboard } from '../types/index.ts';

/** 触发回退的错误码：都是「换条通道就能过」的那一类。 */
const FALLBACK_CODES = new Set([
  40034100, // 主动消息超频控
  40034105, // 主动消息无权限（群管理员关掉了）
  40034128, // 被动回复时间或次数超限
  40034103, // 消息发送超频（同 40034100 的近义码）
]);

export interface DispatchOptions {
  /** 本群官方机器人确实在群时才允许业务，包括 QQ 号回退。 */
  groupAllowed?: (groupId: string) => Promise<boolean>;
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
  /**
   * 每个群每分钟最多发几条（管理员触发的不计入）。默认 5，0 或负数表示不限。
   *
   * 为什么在 dispatcher 而不是 official 腿：两条腿共用一个群，回退到 QQ 号
   * 也是往同一个群里说话，只在官方腿挡等于开了个后门——官方额度用完那一刻
   * 正好是插件最可能在疯狂重试的时候。
   */
  groupPerMinute?: number;
  /**
   * 同一段内容在多少秒内重复出现就不再发。默认 60，0 或负数表示关闭。
   *
   * 判重按「群 + 内容」算，两条通道共用：换通道也不能把同一句话再说一遍。
   */
  dedupeSeconds?: number;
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
  /** 每群每分钟最多几条（管理员触发的不计入）。 */
  private readonly groupPerMinute: number;
  /** 同群同内容在这个秒数内只发一次（0 表示关闭）。 */
  private readonly dedupeSeconds: number;
  /** 每个群最近一分钟的发送时间戳。内存态，重启清零。 */
  private readonly rateStamps = new Map<string, number[]>();
  /** 每个群最近发过的内容指纹。内存态，重启清零。 */
  private readonly recentTexts = new Map<string, Array<{ hash: number; at: number }>>();

  private readonly pendingCounts = new Map<string, number>();
  private readonly pendingTexts = new Map<string, Promise<SendResult>>();

  constructor(opts: DispatchOptions) {
    this.opts = opts;
    this.threshold = opts.fallbackThreshold ?? 1;
    this.fallbackEnabled = opts.fallbackEnabled ?? false;
    this.groupPerMinute = opts.groupPerMinute ?? 10;
    this.dedupeSeconds = opts.dedupeSeconds ?? 60;
  }

  /**
   * 群级每分钟条数上限。
   *
   * 和 `limits.ts` 里那套不是一回事：那套照着官方文档算平台配额（20 qpm、
   * 1000 条/天），这套是**产品选择**——群里的机器人不该连着刷屏。所以它更小、
   * 更硬，而且两条通道共用同一个计数。
   *
   * 管理员触发的不计入也不受限：他让机器人说话，那就该说话。
   */
  private rateCheck(
    groupId: string,
    exempt: boolean,
    now = Date.now()
  ): { ok: true; count: number } | { ok: false; retryInSec: number } {
    if (exempt || this.groupPerMinute <= 0) return { ok: true, count: 0 };
    const live = (this.rateStamps.get(groupId) ?? []).filter((t) => now - t < 60_000);
    this.rateStamps.set(groupId, live);
    if (live.length + (this.pendingCounts.get(groupId) ?? 0) < this.groupPerMinute) return { ok: true, count: live.length };
    const oldest = live[0] ?? now;
    return { ok: false, retryInSec: Math.max(1, Math.ceil((60_000 - (now - oldest)) / 1000)) };
  }

  /** 只在**真的发出去**之后才计数：失败的尝试不该占名额。 */
  private rateCommit(groupId: string, exempt: boolean, now = Date.now(), text?: string): void {
    // 指纹跟着「真的发出去了」一起记：失败的不算发过，下次还得发。
    if (text) this.rememberText(groupId, text, now);
    if (exempt || this.groupPerMinute <= 0) return;
    const list = this.rateStamps.get(groupId) ?? [];
    list.push(now);
    this.rateStamps.set(groupId, list);
  }

  /**
   * 内容指纹。
   *
   * 判重不需要抗碰撞，两个 FNV 混合足够；用 crypto 反而把一个同步判断
   * 变成异步，还得在每个发送口 await 一次。
   */
  private fingerprint(text: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  /**
   * 这段内容是不是刚发过。
   *
   * 只按群算，不按插件算：两个插件同时吐出同一句话，群里看到的就是刷屏。
   * 判重不看是谁触发的——管理员连点两下「停用」，面板内容一样，第二份也没有
   * 发的必要。
   */
  private isDuplicate(groupId: string, text: string, now = Date.now()): boolean {
    if (this.dedupeSeconds <= 0) return false;
    const win = this.dedupeSeconds * 1000;
    const live = (this.recentTexts.get(groupId) ?? []).filter((t) => now - t.at < win);
    this.recentTexts.set(groupId, live);
    const hash = this.fingerprint(text);
    return live.some((t) => t.hash === hash);
  }

  private rememberText(groupId: string, text: string, now = Date.now()): void {
    if (this.dedupeSeconds <= 0) return;
    const list = this.recentTexts.get(groupId) ?? [];
    list.push({ hash: this.fingerprint(text), at: now });
    // 窗口内不会有这么多条，留个硬上限防内存无界（异常放大时也不吃满）
    if (list.length > 64) list.splice(0, list.length - 64);
    this.recentTexts.set(groupId, list);
  }

  /**
   * 重复内容的统一出口：算成功，但不发、不重试、不触发回执。
   *
   * 返回 ok:true 是刻意的——如果回 ok:false，插件会去补发一句「发送失败」，
   * 那正好制造出一条新消息，比重复更烦人。
   */
  private dedupeReject(groupId: string, text: string): SendResult {
    log.send.info('内容与刚发过的重复，丢弃', {
      groupId,
      dedupeSeconds: this.dedupeSeconds,
      preview: text.slice(0, 40),
    });
    return { ok: true, deduped: true };
  }

  private rateReject(retryInSec: number): SendResult {
    return {
      ok: false,
      rateLimited: true,
      error: `本群每分钟最多 ${this.groupPerMinute} 条机器人消息（管理员触发的不计入），请 ${retryInSec} 秒后再试`,
      attempts: [],
    };
  }

  /**
   * 发群消息。先官方，必要时回退到 QQ 号。
   *
   * @param groupId QQ 群号（两条通道都用它做键，官方侧内部会换成 openid）
   */
  async sendGroup(groupId: string, text: string, reply?: ReplyContext): Promise<SendResult> {
    return this.withGroupPolicy(groupId, text, reply, () => this.sendGroupRaw(groupId, text, reply));
  }

  private async sendGroupRaw(groupId: string, text: string, reply?: ReplyContext): Promise<SendResult> {
    const attempts: Array<'official' | 'onebot'> = [];
    const gid = String(groupId);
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

    if (this.opts.groupAllowed && !(await this.opts.groupAllowed(gid))) {
      return { ok: false, error: GROUP_INACTIVE, attempts };
    }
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
  /**
   * 发带按钮的群消息。
   *
   * 按钮是官方侧独有的能力，QQ 号发出去是一段纯文本，所以这里**不回退**；
   * 但群级闸门照样要过——插件连着点十下按钮，群里就是十条消息。
   */
  async sendGroupWithKeyboard(
    groupId: string,
    text: string,
    keyboard: Keyboard,
    reply?: ReplyContext
  ): Promise<SendResult> {
    return this.withGroupPolicy(groupId, text, reply, async () => {
      const r = await this.opts.sender.sendGroup(String(groupId), text, reply, keyboard);
      return { ...r, via: 'official', attempts: ['official'] };
    });
  }

  /**
   * 发 markdown（可带键盘）。只在官方那条腿有效，没有回退。
   *
   * 走的也是群级每分钟闸门：这条路径曾被直接绕过 dispatcher，结果是
   * 「回执被限流拦下、面板照样发出去」——一半成功一半失败，看着像抽风。
   */
  async sendGroupMarkdown(
    groupId: string,
    markdown: string,
    keyboard?: Keyboard,
    reply?: ReplyContext
  ): Promise<SendResult> {
    return this.withGroupPolicy(groupId, markdown, reply, async () => {
      const r = await this.opts.sender.sendGroupMarkdown(String(groupId), markdown, reply, keyboard);
      return { ...r, via: 'official', attempts: ['official'] };
    });
  }

  /**
   * 用 `event_id` 做被动回复（按钮点击的回执）。
   *
   * 和带按钮那条同一个道理：只有官方腿认 event_id，不回退，但要过闸门。
   * 点按钮的可能是任何人，所以**不**按管理员豁免。
   */
  async sendGroupByEvent(groupId: string, eventId: string, text: string): Promise<SendResult> {
    return this.withGroupPolicy(groupId, text, { allowRepeat: true }, async () => {
      const r = await this.opts.sender.sendGroup(String(groupId), text, { eventId });
      return { ...r, via: 'official', attempts: ['official'] };
    });
  }

  async sendGroupImage(groupId: string, data: Uint8Array, fileName: string,
    keyboard?: Keyboard, reply?: ReplyContext): Promise<SendResult> {
    const key = `image:${createHash('sha256').update(data).digest('hex')}:${JSON.stringify(keyboard ?? null)}`;
    return this.withGroupPolicy(groupId, key, reply, async () => {
      const r = await this.opts.sender.sendGroupMediaLocal(String(groupId), data, fileName, 1, reply, keyboard);
      return { ...r, via: 'official', attempts: ['official'] };
    });
  }

  async sendGroupMedia(groupId: string, url: string, fileType: MediaFileType = 1): Promise<SendResult> {
    return this.withGroupPolicy(groupId, `media:${fileType}:${url}`, undefined, async () => {
      const r = await this.opts.sender.sendGroupMedia(String(groupId), url, fileType);
      return { ...r, via: 'official', attempts: ['official'] };
    });
  }

  /** 消息段保留账号通道，但与文字、图片共用业务额度。 */
  async sendGroupSegments(groupId: string, message: string | unknown[], reply?: ReplyContext): Promise<SendResult> {
    return this.withGroupPolicy(groupId, typeof message === 'string' ? message : JSON.stringify(message), reply, async () => {
      const r = await this.opts.onebot.callAction<{ message_id?: string | number }>('send_group_msg',
        { group_id: Number(groupId), message });
      return { ok: r.ok, error: r.error, messageId: r.data?.message_id === undefined ? undefined : String(r.data.message_id),
        via: 'onebot', attempts: ['onebot'] };
    });
  }

  /** 检查与预占无异步间隙，成功记账、失败释放；同文共享真实结果。 */
  private async withGroupPolicy(groupId: string, text: string, reply: ReplyContext | undefined,
    send: () => Promise<SendResult>): Promise<SendResult> {
    const gid = String(groupId);
    if (this.opts.groupAllowed && !(await this.opts.groupAllowed(gid))) {
      return { ok: false, error: GROUP_INACTIVE, attempts: [] };
    }
    const key = JSON.stringify([gid, text]);
    const dedupe = this.dedupeSeconds > 0 && !reply?.allowRepeat;
    if (dedupe) {
      const pending = this.pendingTexts.get(key);
      if (pending) {
        const result = await pending;
        return result.ok ? this.dedupeReject(gid, text) : result;
      }
      if (this.isDuplicate(gid, text)) return this.dedupeReject(gid, text);
    }
    const exempt = Boolean(reply?.fromAdmin);
    const gate = this.rateCheck(gid, exempt);
    if (!gate.ok) return this.rateReject(gate.retryInSec);
    if (!exempt && this.groupPerMinute > 0) this.pendingCounts.set(gid, (this.pendingCounts.get(gid) ?? 0) + 1);
    const task = Promise.resolve().then(send).catch((err: unknown): SendResult => ({
      ok: false, error: err instanceof Error ? err.message : String(err),
    }));
    if (dedupe) this.pendingTexts.set(key, task);
    try {
      const result = await task;
      if (result.ok) this.rateCommit(gid, exempt, Date.now(), text);
      return result;
    } finally {
      if (!exempt && this.groupPerMinute > 0) {
        const left = (this.pendingCounts.get(gid) ?? 1) - 1;
        if (left > 0) this.pendingCounts.set(gid, left); else this.pendingCounts.delete(gid);
      }
      if (this.pendingTexts.get(key) === task) this.pendingTexts.delete(key);
    }
  }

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
