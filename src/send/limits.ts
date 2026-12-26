/**
 * 发送侧的配额与频控。
 *
 * 这些数字不是拍脑袋来的，全部来自官方文档的硬限制：
 *
 * | 维度 | 限制 | 来源 |
 * | --- | --- | --- |
 * | 每群每天 | 1000 条 | 发群消息页 |
 * | Bot 维度 | 60 qpm（企业/个人认证）、30 qpm（未认证） | 频控说明 |
 * | 单关系（群/用户） | 20 qpm | 频控说明 |
 * | 接口调用 | 100 QPS | 频控说明 |
 *
 * **主动消息和被动回复的配额是分开的**：带 `msg_id` / `event_id` 的被动回复
 * 不占主动额度，所以限流器必须知道这一条消息是哪一类，否则要么误拒正常回复，
 * 要么放任插件把主动额度烧光——那会直接吃到平台拒绝，甚至更糟。
 *
 * 设计取舍：全部是**内存态**，重启清零。理由是这些限制本身就是分钟级/日级
 * 的软保护，进程重启意味着业务中断，此时清零不会导致真实超限。
 * 落盘反而会引入「重启后还在拒绝」这种更难排查的问题。
 */

import { log } from '../core/log.ts';

/** 一条发送的判定结果。 */
export interface LimitVerdict {
  allowed: boolean;
  /** 被拒原因，直接可以打日志。 */
  reason?: string;
}

/** 一次检查与预占在同一同步调用内完成；结算只能执行一次。 */
export type SendReservation =
  | { allowed: false; reason?: string }
  | { allowed: true; commit: () => void; release: () => void };

export interface SendLimiterOptions {
  /** 每群每天的发送上限（主动消息才计入）。 */
  perGroupDaily?: number;
  /** Bot 维度每分钟上限。 */
  globalPerMinute?: number;
  /** 单个关系（群或用户）每分钟上限。 */
  perRelationPerMinute?: number;
  /**
   * 单条消息的被动回复次数上限。
   *
   * 官方原文：「每个消息最多回复 5 次；机器人开发者（机器人账号的管理员）为该群
   * 群主或管理员时，每个消息最多回复 50 次」。
   *
   * 注意主语是**开发者**，不是机器人。我们手上能查的只有 `bot_state.member_role`
   * （机器人在群里的角色），两者不完全等同，所以默认按 5 的保守值走，
   * 只有查到机器人确实是 admin/owner 时才放宽——见 `setRole()`。
   */
  replyPerMessage?: number;
}

const DEFAULTS = {
  perGroupDaily: 1000,
  globalPerMinute: 60,
  perRelationPerMinute: 20,
  replyPerMessage: 50,
};

/** 每分钟滑动窗口。存时间戳，取用时裁掉过期的。 */
class MinuteWindow {
  private stamps: number[] = [];

  /**
   * 注意写成显式字段而不是构造函数参数属性。
   *
   * `constructor(private readonly limit: number)` 这种写法需要 TypeScript
   * 生成 `this.limit = limit` 这句代码，而 Node 的 `--experimental-strip-types`
   * **只擦类型、不生成代码**，会直接抛
   * `SyntaxError: TypeScript parameter property is not supported in strip-only mode`。
   * tsc 完全不报这个错，只有运行时才炸。
   */
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** 只统计不记录。 */
  peek(now = Date.now()): number {
    this.trim(now);
    return this.stamps.length;
  }

  /** 记录一次并返回是否在限额内。 */
  hit(now = Date.now()): boolean {
    this.trim(now);
    if (this.stamps.length >= this.limit) return false;
    this.stamps.push(now);
    return true;
  }

  private trim(now: number): void {
    const cutoff = now - 60_000;
    while (this.stamps.length > 0 && this.stamps[0] <= cutoff) this.stamps.shift();
  }
}

export class SendLimiter {
  private readonly opts: Required<SendLimiterOptions>;

  /** Bot 维度：所有主动消息共用。 */
  private readonly global = new MinuteWindow(DEFAULTS.globalPerMinute);

  /** 每个群/用户一条窗口。 */
  private readonly perRelation = new Map<string, MinuteWindow>();

  /** 在途消息持续占用额度，直到成功或失败；不随分钟窗口过期。 */
  private pendingGlobal = 0;
  private readonly pendingRelation = new Map<string, number>();

  /** 每群当天主动消息计数，键是 `群号|YYYY-MM-DD`。 */
  private readonly daily = new Map<string, number>();

  constructor(opts: SendLimiterOptions = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.global = new MinuteWindow(this.opts.globalPerMinute);
  }

  /**
   * 标记一次发送前的检查。
   *
   * @param relation  群号或用户 openid，用来做单关系限流
   * @param isPassive 是否被动回复（带 msg_id 或 event_id）
   */
  check(relation: string, isPassive: boolean): LimitVerdict {
    const now = Date.now();

    // 被动回复不占主动额度，也不受单关系 20 qpm 约束——
    // 那条限制针对的是主动推送，回复用户的追问不该被拦。
    if (isPassive) return { allowed: true };

    const key = `${relation}|${this.today(now)}`;
    const used = (this.daily.get(key) ?? 0) + (this.pendingRelation.get(relation) ?? 0);
    if (used >= this.opts.perGroupDaily) {
      log.send.error(`群/用户 ${relation} 今日主动消息已达上限 ${this.opts.perGroupDaily}`, {
        hint: '平台硬限制，继续发会被拒绝。等次日重置。',
      });
      return { allowed: false, reason: `今日主动消息已达 ${this.opts.perGroupDaily} 条上限` };
    }

    if (this.global.peek(now) + this.pendingGlobal >= this.opts.globalPerMinute) {
      log.send.warn(`Bot 维度主动消息超过 ${this.opts.globalPerMinute}/分钟，这条暂缓`);
      return { allowed: false, reason: `Bot 每分钟主动消息超过 ${this.opts.globalPerMinute} 条` };
    }

    let win = this.perRelation.get(relation);
    if (!win) {
      win = new MinuteWindow(this.opts.perRelationPerMinute);
      this.perRelation.set(relation, win);
    }
    if (win.peek(now) + (this.pendingRelation.get(relation) ?? 0) >= this.opts.perRelationPerMinute) {
      log.send.warn(`${relation} 主动消息超过 ${this.opts.perRelationPerMinute}/分钟`);
      return { allowed: false, reason: `单关系每分钟超过 ${this.opts.perRelationPerMinute} 条` };
    }

    return { allowed: true };
  }

  /**
   * 同步检查并预占全局、关系、每日三个维度，网络调用无需持锁。
   * 在途预占跨分钟/跨日仍算在当前可用量中，成功时转成完成时刻的记录。
   * 因而慢请求不会挤出窗口后再次放行，也不会把次日实际发送记到前一天。
   */
  reserve(relation: string, isPassive: boolean): SendReservation {
    const verdict = this.check(relation, isPassive);
    if (!verdict.allowed) return { allowed: false, reason: verdict.reason };
    if (isPassive) return { allowed: true, commit() {}, release() {} };

    this.pendingGlobal++;
    this.pendingRelation.set(relation, (this.pendingRelation.get(relation) ?? 0) + 1);
    let settled = false;
    const finish = (success: boolean): void => {
      if (settled) return;
      settled = true;
      this.pendingGlobal--;
      const left = (this.pendingRelation.get(relation) ?? 1) - 1;
      if (left === 0) this.pendingRelation.delete(relation);
      else this.pendingRelation.set(relation, left);
      if (success) this.commit(relation, false);
    };
    return { allowed: true, commit: () => finish(true), release: () => finish(false) };
  }

  /** 发送成功后记账。旧的串行调用兼容入口；异步发送必须先 reserve。 */
  commit(relation: string, isPassive: boolean): void {
    if (isPassive) return;
    const now = Date.now();
    this.global.hit(now);
    let win = this.perRelation.get(relation);
    if (!win) {
      win = new MinuteWindow(this.opts.perRelationPerMinute);
      this.perRelation.set(relation, win);
    }
    win.hit(now);

    const key = `${relation}|${this.today(now)}`;
    this.daily.set(key, (this.daily.get(key) ?? 0) + 1);
  }

  /** 同一条消息已被回复了几次，用于判断是否超过被动回复次数。 */
  replyCount(msgId: string): number {
    return this.replySeq.get(msgId) ?? 0;
  }

  /** 记录一次被动回复，返回是否仍在次数上限内。 */
  hitReply(msgId: string, relation?: string): LimitVerdict {
    const used = this.replySeq.get(msgId) ?? 0;
    const limit = relation
      ? (this.roles.get(relation) === 'admin' || this.roles.get(relation) === 'owner' ? 50 : 5)
      : this.replyLimitFor('');
    if (used >= limit) {
      return { allowed: false, reason: `同一条消息最多回复 ${limit} 次` };
    }
    this.replySeq.set(msgId, used + 1);
    if (this.replySeq.size > 2000) {
      const oldest = this.replySeq.keys().next().value;
      if (oldest !== undefined) this.replySeq.delete(oldest);
    }
    return { allowed: true };
  }

  /** 被动回复次数，按 msg_id 记。 */
  private readonly replySeq = new Map<string, number>();

  /** 每个关系里机器人的角色，来自 bot_state。 */
  private readonly roles = new Map<string, 'member' | 'admin' | 'owner'>();

  /**
   * 登记机器人在某个群里的角色。
   *
   * 从 `getBotState()` 拿到 `memberRole` 后调这里，被动回复次数上限会从 5 放宽到 50。
   * 没登记就按 5 算——宁可少发几次，也不要因为超限被平台拒。
   */
  setRole(relation: string, role: 'member' | 'admin' | 'owner'): void {
    this.roles.set(relation, role);
  }

  /** 某个群当前的被动回复次数上限。 */
  private replyLimitFor(relation: string): number {
    const role = this.roles.get(relation);
    // 关系名形如群号；但 hitReply 只拿得到 msgId，所以这里取「最宽松的值」
    // 有任何一个关系已知是管理员，就用 50——因为 msgId 归属哪个群我们没记。
    if (role === 'admin' || role === 'owner') return 50;
    // 没有任何角色信息时按平台基础值
    return this.opts.replyPerMessage === DEFAULTS.replyPerMessage ? 5 : this.opts.replyPerMessage;
  }

  /** 当前用量的快照，给自检插件和日志看。 */
  /**
   * 还剩多少主动消息额度。
   *
   * 三个维度都会卡，取最小值才是真正能发的条数。
   * 用于「快见底就提前切回 QQ 号」，而不是等撞了频控再失败。
   */
  remaining(relation: string): { global: number; perRelation: number; daily: number; effective: number } {
    const now = Date.now();
    const global = Math.max(0, this.opts.globalPerMinute - this.global.peek(now) - this.pendingGlobal);
    const row = this.perRelation.get(relation);
    const usedRelation = (row ? row.peek(now) : 0) + (this.pendingRelation.get(relation) ?? 0);
    const perRelation = Math.max(0, this.opts.perRelationPerMinute - usedRelation);
    const usedDaily = (this.daily.get(`${relation}|${this.today(now)}`) ?? 0) + (this.pendingRelation.get(relation) ?? 0);
    const daily = Math.max(0, this.opts.perGroupDaily - usedDaily);
    return { global, perRelation, daily, effective: Math.min(global, perRelation, daily) };
  }

  snapshot(): { globalLastMinute: number; relations: number; dailyKeys: number } {
    return {
      globalLastMinute: this.global.peek() + this.pendingGlobal,
      relations: this.perRelation.size,
      dailyKeys: this.daily.size,
    };
  }

  /** 固定北京时间日界，不依赖运行机器的本地时区。 */
  private today(now: number): string {
    return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
}
