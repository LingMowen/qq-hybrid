/**
 * 回声抑制。
 *
 * 要解决的问题：官方机器人（发送端）在群里发一条消息，OneBot 侧（接收端）
 * 也会看到这条消息——因为它就是群里真实存在的一句话。如果直接把它当成新
 * 指令喂给插件，插件再回一次，就形成「发→收→发」的自激循环。
 *
 * 识别办法不需要知道发送端机器人的 QQ 号：
 * 每次官方发送成功，就在这里记一笔（群号 + 归一化文本 + 时间）。
 * 之后 OneBot 侧收到同群、同内容、且落在时间窗内的消息，就是那条回声。
 *
 * 为什么不能反过来「屏蔽自己发的」：
 * 接收端机器人（墨小晓）发的消息是我们要的信息来源，一律要保留；
 * 真正该挡的只有发送端绕回来的那一份。
 */

interface Echo {
  groupId: string;
  text: string;
  at: number;
}

export class EchoSuppressor {
  private readonly windowMs: number;
  private readonly limit: number;
  private items: Echo[] = [];

  constructor(opts: { windowMs?: number; limit?: number } = {}) {
    this.windowMs = opts.windowMs ?? 10_000;
    this.limit = opts.limit ?? 200;
  }

  /** 官方发送成功后调用。 */
  remember(groupId: string, text: string): void {
    this.items.push({ groupId: String(groupId), text: normalize(text), at: Date.now() });
    this.trim();
  }

  /**
   * 判断一条消息是不是我们自己刚发出去的回声。
   * 命中即消耗掉那条记录——同一条回声不该被匹配两次。
   */
  consume(groupId: string | undefined, text: string): boolean {
    if (!groupId) return false;
    const now = Date.now();
    const key = normalize(text);

    const idx = this.items.findIndex(
      (e) => e.groupId === String(groupId) && e.text === key && now - e.at <= this.windowMs
    );
    if (idx === -1) return false;

    this.items.splice(idx, 1);
    return true;
  }

  private trim(): void {
    const cutoff = Date.now() - this.windowMs;
    this.items = this.items.filter((e) => e.at >= cutoff);
    if (this.items.length > this.limit) {
      this.items = this.items.slice(-this.limit);
    }
  }

  stat(): { count: number; windowMs: number } {
    this.trim();
    return { count: this.items.length, windowMs: this.windowMs };
  }
}

/** 抹平空白差异，避免「同样的内容」因为空格对不上。 */
function normalize(text: string): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}
