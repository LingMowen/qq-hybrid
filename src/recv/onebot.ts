/**
 * OneBot 接收端。
 *
 * 连 SnowLuma 的 WS 服务端（默认 ws://127.0.0.1:3001/），收群消息与私聊消息。
 *
 * 注意：SnowLuma 同时还在连 kakake 的 6700，我们连 3001 是**并行旁听**，
 * 不影响它，也不需要改它任何配置。
 */

import type { UnifiedMessage, UnifiedRequest, UnifiedNotice } from '../types/index.ts';
import { log } from '../core/log.ts';

/** 等待一会儿。重连重试用，不需要可取消。 */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 把一次连接失败翻译成一句能指导排查的话。
 *
 * close 只给一个 code，真正有用的原因（端口没监听 / 被拒 / 超时）在 error 事件的
 * message 里，而 Node 的 WebSocket 常常连 message 都不给——那样 detail 就是空串，
 * 日志上只剩一个「连接错误」，等于什么都没说。所以 detail 为空时要按 code 补判。
 */
function explainOneBotFailure(detail: string, code: number): string {
  const d = detail.toLowerCase();
  if (d.includes('econnrefused') || d.includes('connect failed')) {
    return '端口没有监听，协议端可能没启动';
  }
  if (d.includes('401') || d.includes('unauthorized')) {
    return 'token 不对，检查 OneBot 的 access token';
  }
  if (d.includes('enotfound')) return '地址解析不到，检查连接地址';
  if (d.includes('econnreset')) return '连接被重置，协议端可能在重启';
  if (d.includes('etimedout') || d.includes('timeout')) return '连接超时';
  if (d.trim()) return detail;
  // 走到这里说明 error 事件没带 message，只能按 close code 推断
  if (code === 1006) return '连接被异常中断（多半是端口没监听，协议端没启动）';
  if (code === 1000) return '连接被正常关闭';
  return `连接被关闭（code=${code}，未给出原因）`;
}

/** OneBot 事件的最小形状。不追求完整，只取用得上的。 */
interface OneBotEvent {
  post_type?: string;
  message_type?: string;
  sub_type?: string;
  time?: number;
  self_id?: number | string;
  group_id?: number | string;
  user_id?: number | string;
  message_id?: number | string;
  raw_message?: string;
  message?: unknown;
  sender?: { user_id?: number | string; nickname?: string; card?: string; role?: string };
  notice_type?: string;
  /** request 事件：加群/加好友。 */
  request_type?: string;
  /** request 事件：同意或拒绝时必须原样带回。 */
  flag?: string;
  /** 申请附言。 */
  comment?: string;
  /** notice 事件：操作者、被操作者、时长。 */
  operator_id?: number | string;
  target_id?: number | string;
  /** 禁言时长（秒）。 */
  duration?: number;
  /** meta_event 子类型：lifecycle / heartbeat。 */
  meta_event_type?: string;
  /** 心跳间隔（毫秒）。 */
  interval?: number;
  /** meta_event 里的账号状态。 */
  status?: { online?: boolean; good?: boolean };
  /**
   * 匿名身份。群主开了「匿名聊天」时才有。
   *
   * 匿名状态下 `user_id` 会是 80000000 这个占位值，不是真的 QQ 号——
   * 想按人处理（禁言、记录）必须用这里的 `flag`。
   */
  anonymous?: { id?: number | string; name?: string; flag?: string };
}

/**
 * 非文本消息段的占位符。
 *
 * 为什么要有一张表：这些段本身没有文本，抽文本时如果不占位，
 * 纯媒体消息就会抽成空串，被调用处的空判断整条丢掉——
 * 结果是「用户发了一张图，框架完全没反应」。
 *
 * 占位符同时也是配对用的归一化依据：两侧看到的是同一张表，
 * 同一条消息抽出来的文本才可能相等。
 */
const BIZ_LABELS: Record<string, string> = {
  image: '[image]',
  mface: '[mface]',
  record: '[record]',
  video: '[video]',
  file: '[file]',
  reply: '[reply]',
  forward: '[forward]',
  json: '[json]',
  xml: '[xml]',
  dice: '[dice]',
  rps: '[rps]',
  poke: '[poke]',
  shake: '[shake]',
  contact: '[contact]',
  location: '[location]',
  music: '[music]',
  node: '[node]',
};

/**
 * 从 OneBot 的 message 字段里抽纯文本。
 *
 * message 可能是 string（CQ 码）也可能是 array（消息段）。
 * SnowLuma 配的是 messageFormat: "array"，所以主路径是数组。
 */
export function extractText(message: unknown, rawMessage?: string): string {
  if (Array.isArray(message)) {
    const parts: string[] = [];
    for (const seg of message) {
      if (!seg || typeof seg !== 'object') continue;
      const s = seg as { type?: string; data?: Record<string, unknown> };
      if (s.type === 'text' && typeof s.data?.text === 'string') {
        parts.push(s.data.text);
      } else if (s.type === 'at' && typeof s.data?.qq === 'string') {
        // @ 保留标记，配对时会归一化掉
        parts.push(`@${s.data.qq}`);
      } else if (s.type === 'face') {
        // 表情没有文本，但占个位有助于区分纯表情消息
        parts.push('[face]');
      } else if (BIZ_LABELS[s.type ?? '']) {
        // 其余媒体段一律占位。
        //
        // 这不只是为了好看：不占位的话，一条纯图片/纯语音消息抽出来就是空串，
        // 会被下面的 `if (!text.trim()) return;` 整条丢掉，
        // 框架连「有人发了一张图」都不知道——踩过。
        parts.push(BIZ_LABELS[s.type ?? '']!);
      } else if (s.type) {
        // 白名单外的新段类型：兜底占一个位。
        //
        // 理由和上面完全一样——协议端升级时可能推来没见过的段（历史上有过
        // markdown、mini_app 这类）。静默跳过的话，一条纯新类型消息抽出来是
        // 空串，会被 `if (!text.trim()) return;` 整条丢掉，框架连「有消息来过」
        // 都不知道。用段名当占位，至少能查到是哪一类没被识别。
        parts.push(`[${s.type}]`);
      }
    }
    return parts.join('');
  }
  if (typeof message === 'string') return message;
  return rawMessage ?? '';
}

export interface OneBotRecvOptions {
  url: string;
  token: string;
  /** 机器人自身 QQ 号，用来过滤自己发的消息。 */
  selfId?: string;
  onMessage: (msg: UnifiedMessage) => void;
  /**
   * 加群邀请 / 入群申请 / 好友申请。
   *
   * 官方机器人做不了这些，只能靠这条真实账号线路，
   * 所以单独给一路回调，插件里才好写「自动审核」。
   */
  onRequest?: (req: UnifiedRequest) => void;
  /** 进群、退群、禁言、撤回等账号级通知。 */
  onNotice?: (notice: UnifiedNotice) => void;
  /** 连接状态变化，便于上层做告警。 */
  onStatus?: (state: 'open' | 'close' | 'error', detail?: string) => void;
  /**
   * 账号自身状态（meta_event）。
   *
   * 只有其中真正重要的才往上报：账号上线/下线/被顶号。
   * 心跳不报——它每 30 秒一次，报出去就是刷屏；
   * 想让上层判断「还活着没有」，用 getLastHeartbeat() 查时间戳。
   */
  onAccountState?: (state: OneBotAccountState) => void;
}

/**
 * 账号自身的连接状态。
 *
 * 为什么需要它：WebSocket 断开会走 onStatus，但「连接还在、账号被踢下线」
 * 这种情况只有 meta_event 能反映。没有它，账号被顶号后框架会一直以为在线，
 * 所有发送都静默失败。
 */
export interface OneBotAccountState {
  /** online 上线 / offline 下线 / unknown 状态不明。 */
  state: 'online' | 'offline' | 'unknown';
  /** 触发原因，如 connect / enable / disable。 */
  reason: string;
  /** 账号是否自认为良好（有心跳时带）。 */
  good?: boolean;
}

export class OneBotReceiver {
  private ws: WebSocket | null = null;
  private readonly opts: OneBotRecvOptions;
  private closedByUser = false;
  private generation = 0;
  /** 主动停止/重启取消待重试 action；后台断线恢复仍允许等待中的 action 重试。 */
  private actionGeneration = 0;
  private retry = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  /**
   * 上一次连接失败的原因。
   *
   * WebSocket 的 error 事件先于 close 触发，而真正有意义的信息（连不上 / 被拒 / 超时）
   * 只在 error 里出现；close 只给一个 code。所以 error 时先存下来，close 时一起报。
   */
  private lastError = '';
  /** 最近一次心跳时间，0 表示还没收到过。 */
  private lastHeartbeatAt = 0;
  /** 账号自报的在线状态。 */
  private accountOnline: boolean | undefined = undefined;

  /** 最近一次心跳距今多少毫秒；从没收到过返回 Infinity。 */
  getHeartbeatAgeMs(): number {
    return this.lastHeartbeatAt ? Date.now() - this.lastHeartbeatAt : Infinity;
  }

  /**
   * 账号是否真的在线。
   *
   * 注意这和「WebSocket 是否连接」不是一回事：连接可以活着而账号被顶下线。
   * undefined 表示协议端没推 meta_event，无从判断——不要把它当成离线。
   */
  isAccountOnline(): boolean | undefined {
    return this.accountOnline;
  }

  constructor(opts: OneBotRecvOptions) {
    this.opts = opts;
  }

  /** 拼带 token 的 URL（两种鉴权方式都支持，这里用 query 更省事）。 */
  /**
   * 连接地址。
   *
   * **不把 token 拼进 query**。曾经两边都带（query + Bearer 头），
   * 结果 token 会随任何一次打印 URL 的日志流出去，而注释还写着"避免 token
   * 出现在 URL 里"——注释和行为对不上。现在只走 Authorization 头。
   */
  private buildUrl(): string {
    return new URL(this.opts.url).toString();
  }

  connect(): void {
    this.actionGeneration++;
    this.openConnection();
  }

  private openConnection(): void {
    const generation = ++this.generation;
    this.closedByUser = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const previous = this.ws;
    this.ws = null;
    previous?.close();
    this.lastError = '';
    this.lastHeartbeatAt = 0;
    this.accountOnline = undefined;
    const url = this.buildUrl();

    // 用 Bearer 头更规范，避免 token 出现在 URL 里被日志记下来
    // 这里必须做类型断言，原因是类型定义和运行时不一致：
    //
    // - tsconfig 的 lib 含 "DOM"，所以 `WebSocket` 取的是 DOM 的定义，
    //   第二个参数只接受 `protocols?: string | string[]`；
    // - 但实际跑在 Node 24 上，用的是内置（undici）实现，
    //   它额外支持 `headers`（undici-types 里写作 WebSocketInit.headers）。
    //
    // 已实测确认 Node 24 会把这里给的头真的发出去（抓包看到
    // `authorization: Bearer ...` 原样出现在握手请求里），所以断言不是掩盖问题。
    const ws = new WebSocket(url, {
      headers: this.opts.token ? { Authorization: `Bearer ${this.opts.token}` } : {},
    } as unknown as string[]);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (!this.isCurrent(generation, ws)) return;
      // 先取旧值再清：retry 一旦归零，「曾经断过」这件事就再也查不到了
      const fails = this.retry;
      this.retry = 0;
      this.lastError = '';
      log.onebot.info(
        fails > 0
          ? `已连接 ${this.opts.url}（此前失败 ${fails} 次后恢复）`
          : `已连接 ${this.opts.url}`
      );
      this.opts.onStatus?.('open');
    });

    ws.addEventListener('message', (ev: MessageEvent) => {
      if (!this.isCurrent(generation, ws)) return;
      // 同 official：handle 是同步的，但里面会触发插件回调。
      // 插件抛错不该让整个接收器崩掉。
      try {
        this.handle(String(ev.data));
      } catch (e) {
        log.onebot.error('处理消息时抛出异常', { error: (e as Error).message });
      }
    });

    ws.addEventListener('close', (ev: CloseEvent) => {
      if (!this.isCurrent(generation, ws)) return;
      this.ws = null;
      this.reportFailure(ev.code);
      this.opts.onStatus?.('close', `code=${ev.code}`);
      this.scheduleReconnect(generation);
    });

    ws.addEventListener('error', (ev: Event) => {
      if (!this.isCurrent(generation, ws)) return;
      // 只存不报。error 与 close 是同一件事的两半，各报一次等于每轮失败输出两遍；
      // 真正的原因在这里（close 只给 code），所以留到 close 时统一说明。
      this.lastError = (ev as unknown as { message?: string }).message ?? '';
      this.opts.onStatus?.('error', this.lastError);
    });
  }

  private isCurrent(generation: number, ws?: WebSocket): boolean {
    return !this.closedByUser && generation === this.generation && (ws === undefined || this.ws === ws);
  }

  /**
   * 报一次连接失败。
   *
   * 降噪规则：第 1 次完整报（这是最需要知道的一次），之后静默，每 60 次
   * （退避封顶后约半小时）再提醒一次，恢复时由 open 报一行。
   * 理由是协议端可能整天没启动，逐次报一天能刷出几千行，
   * 而日志被淹没时，真正的错误也一起看不见了。
   */
  private reportFailure(code: number): void {
    const n = this.retry + 1;
    const reason = explainOneBotFailure(this.lastError, code);
    if (n === 1) {
      log.onebot.warn(`连接失败：${reason}。将自动重连，恢复时会提示`);
    } else if (n % 60 === 0) {
      log.onebot.warn(`仍未连上（已重试 ${n} 次）：${reason}`);
    } else {
      log.onebot.debug(`连接失败第 ${n} 次：${reason}`);
    }
    this.lastError = '';
  }

  /** 指数退避，封顶 30 秒。宿主随时可能在重启，不能死等。 */
  private scheduleReconnect(generation = this.generation): void {
    if (!this.isCurrent(generation) || this.retryTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.retry, 5));
    this.retry++;
    // 重连安排已由 reportFailure 一并说明，这里不再单独打一行
    this.retryTimer = setTimeout(() => {
      if (!this.isCurrent(generation)) return;
      this.retryTimer = null;
      this.openConnection();
    }, delay);
  }

  private handle(raw: string): void {
    let ev: OneBotEvent;
    try {
      ev = JSON.parse(raw) as OneBotEvent;
    } catch {
      return;
    }

    // 官方机器人只能发消息，做不了账号级操作。
    // 所以这几类事件必须由这一路接住，否则「自动入群审核」这类功能无从触发。
    if (ev.post_type === 'request') {
      this.handleRequest(ev);
      return;
    }
    if (ev.post_type === 'notice') {
      this.handleNotice(ev);
      return;
    }
    if (ev.post_type === 'meta_event') {
      this.handleMeta(ev);
      return;
    }

    // post_type 有两种：
    // - "message"      别人发来的
    // - "message_sent" 自己发出去的（SnowLuma 开了「上报自身消息」才会来）
    // 后者必须一起收，否则机器人自己发的消息这一路就永远看不见，
    // 只有一个机器人的测试群里也就永远配不成对。
    if (ev.post_type !== 'message' && ev.post_type !== 'message_sent') return;

    // 自己发的消息要保留。
    //
    // 原因：机器人自己的账号在两侧是同一个人，它发的消息官方那边也能收到，
    // 两侧就是同一句话，是配对的有效证据。
    // 直接丢掉会让「只有机器人一个人在的测试群」永远配不上对。
    // 防循环交给上层：业务转发时按 isSelf 跳过。
    //
    // 注意比的是**发送者**，不是 ev.self_id ——
    // 后者是每个事件都会带上的「机器人自己的 QQ 号」，拿它做比较恒等成立，
    // 会把群里的每一条消息都误判成自己发的（踩过）。
    // 机器人自己的 QQ 号：优先用配置值，没配就退到事件自带的 self_id
    // （协议端每条事件都会带上它，就是机器人自己的号）。
    //
    // 退到 self_id 这一步是必要的：config 里 selfId 默认是空串，
    // 而空串会让 Boolean(...) 为假、isSelf 恒假，于是机器人自己的消息
    // 被当成群友的——它会在两个通道各出现一次，自己跟自己完成配对，
    // 把「机器人号」错记成某个群友的 openid。
    const selfId = this.opts.selfId || (ev.self_id !== undefined ? String(ev.self_id) : '');
    const senderId = ev.sender?.user_id ?? ev.user_id;
    const isSelf =
      Boolean(selfId) &&
      (senderId !== undefined
        ? String(senderId) === selfId
        : ev.post_type === 'message_sent');

    // 抽文本，抽不到还有一道兜底。
    //
    // extractText 已经给已知的媒体段都放了占位符，正常情况下不会为空。
    // 但协议端将来可能推来没见过的段类型——那时候 text 就是空串，
    // 如果直接丢弃，这条消息在框架里等于不存在，连查都无从查起。
    // raw_message 通常还有可读内容（原文或 CQ 码），拿它兜一层。
    const extracted = extractText(ev.message, ev.raw_message);
    const text = extracted.trim() ? extracted : (ev.raw_message ?? '').trim();
    if (!text.trim()) {
      // 到这里说明连 raw 都是空的：这条消息确实没有任何可承载的内容。
      // 记一条 debug 而不是静默丢弃，将来出现「消息凭空消失」时能查到痕迹。
      log.onebot.debug('消息无可用文本，已跳过', {
        postType: ev.post_type,
        messageType: ev.message_type,
        segTypes: Array.isArray(ev.message)
          ? (ev.message as { type?: string }[]).map((s) => s?.type).join(',')
          : typeof ev.message,
      });
      return;
    }

    const isGroup = ev.message_type === 'group';
    const receivedAt = Date.now();

    const msg: UnifiedMessage = {
      id: String(ev.message_id ?? `${receivedAt}-${Math.random()}`),
      origin: 'onebot',
      kind: isGroup ? 'group' : 'private',
      groupId: isGroup && ev.group_id !== undefined ? String(ev.group_id) : undefined,
      userId: ev.user_id !== undefined ? String(ev.user_id) : undefined,
      nickname: ev.sender?.card || ev.sender?.nickname,
      role: (ev.sender?.role as UnifiedMessage['role']) ?? undefined,
      text,
      isSelf,
      // 由 core 的 resolveIdentifiers 统一填
      senderKey: '',
      senderIsQq: false,
      raw: ev,
      receivedAt,
    };

    // 同理必须是 info：这是排查「指令没反应」的第一现场
    log.onebot.info(
      `收到 ${isGroup ? '群' : '私'} ${msg.groupId ?? msg.userId}${isSelf ? '(自己)' : ''}: ${text.slice(0, 40)}`
    );
    this.opts.onMessage(msg);
  }

  /**
   * 加群邀请、入群申请、好友申请。
   *
   * 这三类只有真实账号能处理——官方机器人根本没有这些接口。
   * 所以它是「接收端机器人负责入群/审核」的能力入口。
   */
  /**
   * 账号自身的状态变化。
   *
   * 两类事件处理方式不同：
   * - heartbeat 每 30 秒一次，只更新时间和在线标志，绝不往外报（会刷屏）；
   * - lifecycle 只在连接建立/账号启用停用时来，这类必须往外报，
   *   因为「账号被顶下线」时 WebSocket 还活着，onStatus 察觉不到。
   */
  private handleMeta(ev: OneBotEvent): void {
    if (ev.meta_event_type === 'heartbeat') {
      this.lastHeartbeatAt = Date.now();
      if (ev.status && typeof ev.status.online === 'boolean') {
        const changed = this.accountOnline !== undefined && this.accountOnline !== ev.status.online;
        this.accountOnline = ev.status.online;
        // 状态翻转要立刻报，否则要等到下一次 lifecycle 才有人知道
        if (changed) {
          this.opts.onAccountState?.({
            state: ev.status.online ? 'online' : 'offline',
            reason: 'heartbeat',
            good: ev.status.good,
          });
        }
      }
      return;
    }

    if (ev.meta_event_type === 'lifecycle') {
      const sub = ev.sub_type ?? 'unknown';
      // connect / enable 视为上线，disable 视为下线
      const online = sub === 'connect' || sub === 'enable';
      this.accountOnline = online;
      this.lastHeartbeatAt = Date.now();
      this.opts.onAccountState?.({
        state: ev.sub_type ? (online ? 'online' : 'offline') : 'unknown',
        reason: sub,
      });
      return;
    }

    // 其他 meta_event 子类型暂不处理，但也不丢：让上层知道有未知状态来过
    this.opts.onAccountState?.({ state: 'unknown', reason: ev.meta_event_type ?? 'unknown' });
  }

  private handleRequest(ev: OneBotEvent): void {
    const type = ev.request_type;
    const flag = ev.flag ? String(ev.flag) : '';
    if (!flag) {
      log.onebot.warn('收到申请但缺少 flag，无法审批', { request_type: type });
      return;
    }

    let kind: UnifiedRequest['kind'];
    if (type === 'friend') {
      kind = 'friend';
    } else if (type === 'group') {
      // sub_type: add = 有人申请加群，invite = 有人邀请机器人进群
      kind = ev.sub_type === 'invite' ? 'group-invite' : 'group-apply';
    } else {
      log.onebot.debug(`未知申请类型 ${type}，忽略`);
      return;
    }

    const req: UnifiedRequest = {
      origin: 'onebot',
      kind,
      flag,
      groupId: ev.group_id !== undefined ? String(ev.group_id) : undefined,
      userId: ev.user_id !== undefined ? String(ev.user_id) : undefined,
      inviterId: kind === 'group-invite' && ev.user_id !== undefined ? String(ev.user_id) : undefined,
      comment: ev.comment,
      subType: ev.sub_type,
      raw: ev,
      receivedAt: Date.now(),
    };

    const label =
      kind === 'friend' ? '好友申请' : kind === 'group-invite' ? '邀请入群' : '入群申请';
    log.onebot.info(`${label}：群 ${req.groupId ?? '-'} 用户 ${req.userId ?? '-'}`, {
      附言: req.comment || '(无)',
    });

    this.opts.onRequest?.(req);
  }

  /** 进群、退群、禁言、撤回等账号级通知。 */
  private handleNotice(ev: OneBotEvent): void {
    const kind = ev.notice_type;
    if (!kind) return;

    const notice: UnifiedNotice = {
      origin: 'onebot',
      kind,
      subType: ev.sub_type,
      groupId: ev.group_id !== undefined ? String(ev.group_id) : undefined,
      userId: ev.user_id !== undefined ? String(ev.user_id) : undefined,
      operatorId: ev.operator_id !== undefined ? String(ev.operator_id) : undefined,
      targetId: ev.target_id !== undefined ? String(ev.target_id) : undefined,
      durationSec: typeof ev.duration === 'number' ? ev.duration : undefined,
      messageId: ev.message_id !== undefined ? String(ev.message_id) : undefined,
      // 匿名身份单独提出来。匿名状态下 userId 是 80000000 这种占位值，
      // 拿它禁言/认人都没用，真正能用的是 anonymous.flag。
      anonymous: ev.anonymous
        ? {
            id: ev.anonymous.id === undefined ? undefined : String(ev.anonymous.id),
            name: ev.anonymous.name,
            flag: ev.anonymous.flag,
          }
        : undefined,
      raw: ev,
      receivedAt: Date.now(),
    };

    log.onebot.debug(`通知 ${kind}/${ev.sub_type ?? '-'} 群 ${notice.groupId ?? '-'}`);
    this.opts.onNotice?.(notice);
  }

  /**
   * 主动发一条群消息。
   *
   * 这里只做「发出去」这件事，不管映射——映射是上层的事。
   * 但 L2 探测需要它，所以放在接收端旁边，共用同一连接。
   */
  async sendGroup(groupId: string, message: string): Promise<{ messageId?: string }> {
    return this.call('send_group_msg', { group_id: Number(groupId), message });
  }

  /**
   * 发一条私聊消息。
   *
   * 官方机器人那条线也能发私聊，但要求对方先跟机器人说过话（被动回复），
   * 而且必须用 openid；这条线直接用 QQ 号，不受这些限制，
   * 也不用等映射——所以私聊是最稳的通知通道。
   */
  async sendPrivate(userId: string, message: string): Promise<{ messageId?: string }> {
    return this.call('send_private_msg', { user_id: Number(userId), message });
  }

  /**
   * 发一条带 @ 的探针消息。
   *
   * 用于判断群是 L2 还是 L3：L2 群只推 @ 消息，只有 @ 了才知道推不推。
   */
  async sendGroupAt(groupId: string, targetQq: string, text: string): Promise<{ messageId?: string }> {
    return this.call('send_group_msg', {
      group_id: Number(groupId),
      message: [
        { type: 'at', data: { qq: targetQq } },
        { type: 'text', data: { text: ' ' + text } },
      ],
    });
  }

  /**
   * 通用 action 调用。
   *
   * 对外的正式入口：账号操作（审核申请、踢人、禁言、取群列表）都从这里走。
   * 不抛异常，失败也返回 ok:false —— 调用方多是事件处理器，
   * 抛出去会变成未捕获的 rejection，把整条接收链拖死。
   *
   * ## 自动重试的边界（重要）
   *
   * 只有「没连上」才重试，因为那种失败**确定没有发出任何东西**，重试是安全的。
   *
   * 超时**绝不重试**：超时意味着请求已经发出去了、只是没等到回复，
   * 协议端可能已经执行（比如消息已经发进群）。这时重试会变成发两条。
   * 这种情况返回的错误里带「结果未知」，让调用方自己决定要不要人工确认。
   *
   * retcode 业务错误也不重试：权限不足、群不存在这类问题重试一万次还是错。
   */
  async callAction<T = unknown>(
    action: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10000,
    retry = { attempts: 3, delaysMs: [500, 1500] }
  ): Promise<{ ok: boolean; data?: T; error?: string }> {
    const actionGeneration = this.actionGeneration;
    let lastError = '';

    for (let i = 0; i < Math.max(1, retry.attempts); i++) {
      if (this.closedByUser || actionGeneration !== this.actionGeneration) {
        return { ok: false, error: 'OneBot 连接已关闭或替换' };
      }
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        lastError = 'OneBot 未连接';
        // 还有下一次机会就等着——重连是后台在做的，可能正好连上
        if (i < retry.attempts - 1) {
          const wait = retry.delaysMs[i] ?? retry.delaysMs[retry.delaysMs.length - 1] ?? 1000;
          log.onebot.debug(`${action}：未连接，${wait}ms 后重试（第 ${i + 1}/${retry.attempts} 次）`);
          await sleep(wait);
          continue;
        }
        return { ok: false, error: lastError };
      }

      const r = await this.callActionOnce<T>(ws, action, params, timeoutMs);
      if (r.ok) return r;
      // 超时后不能重试：结果未知，重试可能造成重复
      if (r.error && r.error.includes('超时')) return r;
      // 业务错误不重试
      if (!r.error || !r.error.includes('未连接')) return r;
      lastError = r.error;
    }
    return { ok: false, error: lastError };
  }

  /** 单次发送并等待 echo 应答。 */
  private callActionOnce<T>(
    ws: WebSocket,
    action: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<{ ok: boolean; data?: T; error?: string }> {
    const echo = `h${Date.now()}${Math.random().toString(36).slice(2, 6)}`;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (r: { ok: boolean; data?: T; error?: string }) => {
        if (settled) return;
        settled = true;
        ws.removeEventListener('message', onMsg);
        clearTimeout(timer);
        resolve(r);
      };

      const onMsg = (ev: MessageEvent) => {
        let resp: { echo?: string; status?: string; retcode?: number; data?: unknown; message?: string; wording?: string };
        try {
          resp = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (resp.echo !== echo) return;

        if (resp.retcode === 0 || resp.status === 'ok') {
          finish({ ok: true, data: resp.data as T });
        } else {
          finish({ ok: false, error: resp.wording ?? resp.message ?? `retcode=${resp.retcode}` });
        }
      };

      const timer = setTimeout(
        () => finish({ ok: false, error: `${action} 超时(${timeoutMs}ms)，结果未知` }),
        timeoutMs
      );

      ws.addEventListener('message', onMsg);
      try {
        ws.send(JSON.stringify({ action, params, echo }));
      } catch (e) {
        finish({ ok: false, error: (e as Error).message });
      }
    });
  }

  /** 撤回消息。探针发完要立刻撤，免得群员看到。 */
  async deleteMsg(messageId: string): Promise<void> {
    await this.call('delete_msg', { message_id: Number(messageId) });
  }

  /** 底层调用，靠 echo 配对响应。 */
  private call(action: string, params: Record<string, unknown>): Promise<{ messageId?: string }> {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error('OneBot 未连接'));
        return;
      }
      const echo = `h${Date.now()}${Math.random().toString(36).slice(2, 6)}`;

      // 超时句柄必须存下来：成功/失败都要 clearTimeout，否则每调一次 action 就
      // 留一个 10 秒的悬空 timer。它不会泄漏内存，但会拖住 Node 进程退出
      // （测试套件因此从 0.2 秒变成 10.2 秒）。
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onMsg = (ev: MessageEvent) => {
        let resp: { echo?: string; status?: string; retcode?: number; data?: { message_id?: number | string }; message?: string };
        try {
          resp = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (resp.echo !== echo) return;
        if (timer !== undefined) clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        if (resp.retcode === 0 || resp.status === 'ok') {
          resolve({ messageId: resp.data?.message_id !== undefined ? String(resp.data.message_id) : undefined });
        } else {
          reject(new Error(resp.message ?? `retcode=${resp.retcode}`));
        }
      };

      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ action, params, echo }));

      timer = setTimeout(() => {
        ws.removeEventListener('message', onMsg);
        reject(new Error(`${action} 超时`));
      }, 10000);
    });
  }

  close(): void {
    this.closedByUser = true;
    this.generation++;
    this.actionGeneration++;
    this.retry = 0;
    this.lastError = '';
    this.lastHeartbeatAt = 0;
    this.accountOnline = undefined;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}
