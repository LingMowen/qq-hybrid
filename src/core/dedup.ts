/**
 * 双路消息去重。
 *
 * 问题：群里一个人说一句话，接收端的真实账号看到一次，官方机器人也看到一次，
 * 于是 onMessage 被调用两次、插件被触发两次、用户收到两条回复。
 *
 * EchoSuppressor 解决不了这个：它只管「我们自己发出去的消息又绕回来」，
 * 而这里是一条别人发的消息同时出现在两条通道上。
 *
 * 去重规则刻意保守——只在不同来源之间判重：
 *   同一来源、同一内容连发两条（刷屏「666」）必须都保留，
 *   所以只有 origin 不同时才认为可能是同一条物理消息。
 */

export interface DedupKey {
  /** 真实群号（官方侧应在调用前反查补全）。 */
  groupId?: string;
  /** 发送者标识：优先真实 QQ 号，官方侧没有时用 openid。 */
  senderId?: string;
  /** 已归一化的正文。 */
  text: string;
}

interface Entry {
  origin: string;
  /** 这一路上的发送者标识：真实账号是 QQ 号，官方是 openid。 */
  senderId: string;
  at: number;
}

/** 正文归一化：只抹掉对「是否同一条消息」无影响的差异。 */
function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 真实群里能当身份用的只有 QQ 号：5–12 位纯数字。 */
function isQQId(id: string): boolean {
  return /^\d{5,12}$/.test(id);
}

/**
 * 两个标识是不是「同一个人在两套体系里的两个名字」。
 *
 * 这是跨通道判重的核心：OneBot 侧拿到的永远是 QQ 号，官方侧大多数时候只有
 * openid（成员没配对过时反查不出 QQ 号）。两者形状必然不同——一个纯数字，
 * 一个带字母的串。形状相同则只能是两个不同的人，比如同群两人同一秒都在说「在吗」。
 */
function crossIdOf(a: string, b: string): boolean {
  return isQQId(a) !== isQQId(b);
}

export class DualPathDedup {
  private readonly windowMs: number;
  private readonly limit: number;
  private readonly items = new Map<string, Entry>();

  constructor(opts: { windowMs?: number; limit?: number } = {}) {
    // 默认 1200ms：实测两路延迟 69–197ms，给足余量；
    // 再宽就容易把「同一人隔一秒连发两条相同内容」误判成同一条。
    this.windowMs = opts.windowMs ?? 1200;
    this.limit = opts.limit ?? 500;
  }

  /**
   * key 里刻意**不含**发送者。
   *
   * 含了就等于永远判不了重：同一条消息在 OneBot 侧的 senderId 是 QQ 号、
   * 官方侧是 openid，两个 key 天然不相等（线上实测 100ms 内同一条违规被处置
   * 两遍、发出两条回执就是这么来的）。所以把发送者挪进条目，命中之后再用
   * `crossIdOf` 比对是谁——相同的人跨两套体系，或干脆是同一个人。
   */
  private key(k: DedupKey): string | undefined {
    if (!k.text) return undefined;
    if (!k.groupId) return undefined;
    // 没有发送者就无法判断是不是同一个人说的，宁可不去重也不要误杀
    if (!k.senderId) return undefined;
    return `${k.groupId}\u0000${normalize(k.text)}`;
  }

  /**
   * 判断这条消息是不是另一条通道已经放行过的那条。
   *
   * @param origin 'onebot' | 'official'
   * @returns true 表示「重复，应丢弃」
   */
  isDuplicate(origin: string, k: DedupKey): boolean {
    const key = this.key(k);
    if (!key) return false;

    const now = Date.now();
    const hit = this.items.get(key);

    const senderId = k.senderId as string;
    const fresh = hit ? now - hit.at <= this.windowMs : false;

    if (hit && fresh && hit.origin !== origin) {
      // 不同来源且仍在窗口内：同一个人的两套标识，或者同一个 QQ 号补全后的同一个人
      if (hit.senderId === senderId || crossIdOf(hit.senderId, senderId)) {
        // 消费掉，避免第三方重复（只有两条通道，理论上不会再有）
        this.items.delete(key);
        return true;
      }
      // 两个真实 QQ 号各说了一次相同的话：这是两条消息，后者接管这条记录
      this.items.set(key, { origin, senderId, at: now });
      return false;
    }

    if (hit && hit.origin === origin) {
      // 同来源：不是跨通道重复，放行，并把时间戳更新成最新一条
      hit.senderId = senderId;
      if (fresh) hit.at = now;
      else this.items.set(key, { origin, senderId, at: now });
      return false;
    }

    this.items.set(key, { origin, senderId, at: now });
    this.trim();
    return false;
  }

  private trim(): void {
    if (this.items.size <= this.limit) return;
    const cutoff = Date.now() - this.windowMs;
    for (const [k, v] of this.items) {
      if (v.at < cutoff) this.items.delete(k);
    }
    // 仍然超限就从最旧的开始丢
    while (this.items.size > this.limit) {
      const first = this.items.keys().next();
      if (first.done) break;
      this.items.delete(first.value);
    }
  }

  stat(): { count: number } {
    return { count: this.items.size };
  }
}
