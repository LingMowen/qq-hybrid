/**
 * 官方机器人 WS 接收端。
 *
 * 协议要点（实测确认）：
 * - GET /gateway 拿 wss 地址
 * - 连上先收 OP 10，里面给 heartbeat_interval（实测 41250ms）
 * - 发 OP 2 Identify：{ token: "QQBot xxx", intents, shard }
 * - 收 OP 0 READY，里面有 session_id
 * - 之后按 interval 发 OP 1 心跳，服务端回 OP 11 ACK
 *
 * 断线重连用 Resume（OP 6），带 session_id + seq，能补发断线期间的事件。
 * 但 session 有时效，太久就对不上，那时退回 Identify 重新开始。
 */

import type {
  UnifiedMessage,
  UnifiedInteraction,
  UnifiedRequest,
  InteractionResolved,
} from '../types/index.ts';
import { INTERACTION_NEEDS_ACK } from '../types/index.ts';
import { log } from '../core/log.ts';
import { fetchWithTimeout } from '../core/http.ts';
import { TokenManager } from '../core/token.ts';

const GATEWAY = 'https://api.bot.qq.com/gateway';

/**
 * 握手超时。
 *
 * WS 建好之后，「等 OP 10」和「发完 Identify 等 READY」这两段都没有天然的
 * 结束信号：网关要是收了连接却不回 HELLO，或者收了 Identify 却不回 READY，
 * 既不会有 close 事件，也不会有心跳（心跳是在 HELLO 里才拿到 interval 的），
 * 于是这个连接会永久停在「已连接但不可用」的状态——日志一行不写，ready 永远
 * false，看起来就像一切正常却一条消息都收不到。
 *
 * 15 秒是实测的宽裕值：正常握手在本机 200ms 内完成，跨网也远低于 15 秒。
 */
const HANDSHAKE_TIMEOUT_MS = 15_000;

/** OP 码。 */
const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

/** 群消息事件体（只列用得上的字段）。 */
interface GroupMessageEvent {
  id?: string;
  content?: string;
  group_id?: string;
  group_openid?: string;
  author?: {
    id?: string;
    member_openid?: string;
    member_nickname?: string;
    member_role?: string;
    union_openid?: string;
  };
  timestamp?: string;
  message_type?: number;
  message?: { id?: string; content?: string };
  /** 被动回复用 */
  msg_id?: string;
}

export interface OfficialRecvOptions {
  tokens: TokenManager;
  intents: number;
  onMessage: (msg: UnifiedMessage) => void;
  /** 群被添加、被移除、按钮点击等非消息事件。 */
  onNotice?: (type: string, data: unknown) => void;
  /**
   * 按钮点击。单独一路，因为官方要求 3 秒内必回执。
   *
   * 走 onNotice 会让插件先跑一轮，很容易超时——超时后用户那边一直转圈。
   * 所以这里单独给一个入口，由上层「先回执、再分发」。
   */
  onInteraction?: (interaction: UnifiedInteraction) => void;
  /**
   * 用户申请入群（`GROUP_JOIN_REQUEST`）。
   *
   * **只有机器人是群管理员时平台才会推这个事件**，而且它属于
   * `GROUP_MEMBER_EVENT (1<<24)` 这个 intent——intents 里不订阅就永远收不到，
   * 不是「收到后丢弃」。两种情况看起来一样（都没日志），排查时先确认 intent。
   */
  onRequest?: (req: UnifiedRequest) => void;
  onStatus?: (state: 'open' | 'close' | 'ready' | 'error', detail?: string) => void;
}

/**
 * 把官方的 INTERACTION_CREATE 事件体解析成统一结构。
 *
 * 官方字段名是下划线风格、且大量字段按场景互斥（群聊给 group_openid、
 * 单聊给 user_openid、频道给 guild_id）。这里把「有哪些」原样搬过来，
 * 不做场景推断——推断留给业务，框架只保证不丢字段。
 *
 * 结构完全不认识（没有 id）时返回 undefined，交上层当普通通知处理。
 */
/**
 * 把官方的 `GROUP_JOIN_REQUEST` 事件体解析成统一申请结构。
 *
 * 与 OneBot 的关键差别：
 * - 没有 QQ 号，只有 `member_openid`（要 QQ 号得靠 `mapping.userByOpenid()` 反查）
 * - 没有 `flag`，审批时回传的是 `join_request_id`
 * - 多了 `risk_tips`（平台给的风险提示）和 `verify_info`（验证方式+验证消息）
 *
 * 缺 `join_request_id` 或 `member_openid` 时返回 undefined——这两个缺一个
 * 就审批不了，交给上层当普通通知记日志，别硬造一条批不动的申请。
 */
export function parseJoinRequest(d: unknown): UnifiedRequest | undefined {
  if (!d || typeof d !== 'object') return undefined;
  const e = d as Record<string, any>;

  const joinRequestId = e.join_request_id ? String(e.join_request_id) : '';
  const memberOpenid = e.member_openid ? String(e.member_openid) : '';
  if (!joinRequestId || !memberOpenid) return undefined;

  const vi = (e.verify_info ?? {}) as Record<string, any>;
  const verifyInfo = {
    method: vi.method ? String(vi.method) : undefined,
    verifyMessage: vi.verify_message ? String(vi.verify_message) : undefined,
    reviewQa: Array.isArray(vi.review_qa_list)
      ? vi.review_qa_list.map((q: any) => ({
          question: q?.question ? String(q.question) : undefined,
          answer: q?.answer ? String(q.answer) : undefined,
        }))
      : undefined,
  };

  return {
    origin: 'official',
    kind: 'group-apply',
    joinRequestId,
    memberOpenid,
    groupOpenid: e.group_openid ? String(e.group_openid) : undefined,
    riskTips: e.risk_tips ? String(e.risk_tips) : undefined,
    applySource: e.apply_source === 'invited' ? 'invited' : 'self_apply',
    isBot: e.bot === true,
    verifyInfo,
    // 官方侧没有 QQ 号；如果这个 openid 已经配过对，上层能反查出 userId
    userId: undefined,
    receivedAt: Date.now(),
    raw: d,
  };
}

export function parseInteraction(d: unknown, eventId?: string): UnifiedInteraction | undefined {
  if (!d || typeof d !== 'object') return undefined;
  const e = d as Record<string, any>;
  // event_id 要用**推送事件顶层**的 `id`。回执接口只认这一层：
  // 之前取的是事件体 `d.id`，按钮回调里那个值平台不认，回执直接 40034025
  // 「event_id 只能来自 INTERACTION_CREATE / GROUP_ADD_ROBOT / GROUP_MSG_RECEIVE」。
  // 没有顶层 id 时（例如测试直接构造 d）才退回事件体里的 id。
  const id = eventId ? String(eventId) : e.id !== undefined ? String(e.id) : '';
  if (!id) return undefined;

  const type = typeof e.type === 'number' ? e.type : Number(e.type ?? 0);
  const data = (e.data ?? {}) as Record<string, any>;
  const r = (data.resolved ?? {}) as Record<string, any>;

  const resolved: InteractionResolved = {};
  if (r.button_data !== undefined) resolved.buttonData = String(r.button_data);
  if (r.button_id !== undefined) resolved.buttonId = String(r.button_id);
  if (r.user_id !== undefined) resolved.userId = String(r.user_id);
  if (r.feature_id !== undefined) resolved.featureId = String(r.feature_id);
  if (r.message_id !== undefined) resolved.messageId = String(r.message_id);
  if (r.feedback_opt === 'LIKE' || r.feedback_opt === 'UNLIKE') {
    resolved.feedbackOpt = r.feedback_opt;
  }
  if (r.checked !== undefined) resolved.checked = Boolean(r.checked);
  if (r.action !== undefined) resolved.action = String(r.action);
  if (r.authorize_data && typeof r.authorize_data === 'object') {
    const a = r.authorize_data as Record<string, any>;
    resolved.authorizeData = {
      optScene: a.opt_scene !== undefined ? String(a.opt_scene) : undefined,
      scope: a.scope !== undefined ? String(a.scope) : undefined,
    };
  }

  return {
    origin: 'official',
    interactionId: id,
    type,
    needsAck: INTERACTION_NEEDS_ACK.has(type),
    scene: e.scene !== undefined ? String(e.scene) : undefined,
    chatType: typeof e.chat_type === 'number' ? e.chat_type : undefined,
    groupOpenid: e.group_openid !== undefined ? String(e.group_openid) : undefined,
    groupMemberOpenid:
      e.group_member_openid !== undefined ? String(e.group_member_openid) : undefined,
    userOpenid: e.user_openid !== undefined ? String(e.user_openid) : undefined,
    guildId: e.guild_id !== undefined ? String(e.guild_id) : undefined,
    channelId: e.channel_id !== undefined ? String(e.channel_id) : undefined,
    resolved,
    timestamp: e.timestamp !== undefined ? String(e.timestamp) : undefined,
    applicationId: e.application_id !== undefined ? String(e.application_id) : undefined,
    raw: d,
    receivedAt: Date.now(),
  };
}

export class OfficialReceiver {
  private readonly opts: OfficialRecvOptions;
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private firstHeartbeatTimer: NodeJS.Timeout | null = null;
  private retry = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private closedByUser = false;
  /** connect/close 都推进代次，旧请求与旧 socket 只可操作自己的连接。 */
  private generation = 0;
  private authenticated = false;

  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  /** 最近一次收到 OP11 心跳 ACK 的时间。0 表示本轮还没收到过。 */
  private lastAckAt = 0;
  /** 当前心跳间隔，看门狗要用。 */
  private heartbeatIntervalMs = 41250;
  /** 握手守卫定时器。OP 10 与 READY/RESUMED 之间生效。 */
  private handshakeTimer: NodeJS.Timeout | null = null;

  /**
   * 最近见过的消息 ID → 收到时间。
   *
   * 平台对同一个 intent 组合会把同一条群消息推两遍（日志里同一句正文
   * 相隔 1～50 毫秒出现两次，事件体完全一样）。不去重的话，上层会当成
   * 两条消息各处理一次：违禁词处罚两遍、回执两条。
   * 按消息 ID 拦一道最省事——比按正文判重准，不会误杀「同一个人真的连发」。
   */
  private recentMsgIds = new Map<string, number>();

  /** 记住一条消息 ID，返回 true 表示这个 ID 之前已经见过（重复投递）。 */
  private isRepeatedMessage(id: string): boolean {
    const now = Date.now();
    if (this.recentMsgIds.size > 400) {
      for (const [k, at] of this.recentMsgIds) {
        if (now - at > 60_000) this.recentMsgIds.delete(k);
      }
      while (this.recentMsgIds.size > 400) {
        const oldest = this.recentMsgIds.keys().next().value;
        if (oldest === undefined) break;
        this.recentMsgIds.delete(oldest);
      }
    }
    const seen = this.recentMsgIds.has(id);
    this.recentMsgIds.set(id, now);
    return seen;
  }

  constructor(opts: OfficialRecvOptions) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    const generation = ++this.generation;
    this.closedByUser = false;
    this.authenticated = false;
    this.stopHeartbeat();
    this.clearHandshakeGuard();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const previous = this.ws;
    this.ws = null;
    previous?.close();

    // 1) 问网关地址
    let gateway: string;
    try {
      const fetched = await this.fetchGateway(generation);
      if (fetched === null || !this.isCurrent(generation)) return;
      gateway = fetched;
    } catch (e) {
      if (!this.isCurrent(generation)) return;
      log.official.error(`获取网关失败`, { error: (e as Error).message });
      this.scheduleReconnect(generation);
      return;
    }

    log.official.info(`连接网关 ${gateway}`);
    const ws = new WebSocket(gateway);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (!this.isCurrent(generation, ws)) return;
      log.official.debug('WS 已建立，等待 OP 10');
      this.opts.onStatus?.('open');
      // 从这里开始计时：HELLO 与 READY 两段都受它保护
      if (this.isCurrent(generation, ws)) this.startHandshakeGuard(generation, ws);
    });

    ws.addEventListener('message', (ev: MessageEvent) => {
      if (!this.isCurrent(generation, ws)) return;
      // handleFrame 是同步的，但它内部会发起 async 的握手请求。
      // 这里兜一层：任何同步异常都不能从事件监听器里逃逸成未捕获异常。
      try {
        this.handleFrame(String(ev.data), generation, ws);
      } catch (e) {
        log.official.error('处理帧时抛出异常', { error: (e as Error).message });
      }
    });

    ws.addEventListener('close', (ev: CloseEvent) => {
      if (!this.isCurrent(generation, ws)) return;
      this.ws = null;
      this.authenticated = false;
      this.clearHandshakeGuard();
      this.stopHeartbeat();
      log.official.warn(`WS 断开 (code=${ev.code})`);
      this.opts.onStatus?.('close', `code=${ev.code}`);
      this.scheduleReconnect(generation);
    });

    ws.addEventListener('error', (ev: Event) => {
      if (!this.isCurrent(generation, ws)) return;
      const m = (ev as unknown as { message?: string }).message ?? '';
      log.official.error('WS 错误', { detail: m });
      this.opts.onStatus?.('error', m);
    });
  }

  private isCurrent(generation: number, ws?: WebSocket): boolean {
    return !this.closedByUser && generation === this.generation && (ws === undefined || this.ws === ws);
  }

  private async fetchGateway(generation: number): Promise<string | null> {
    // 不重试：失败会立刻走 scheduleReconnect，重试只会拖长恢复时间。
    const authorization = await this.opts.tokens.authHeader();
    if (!this.isCurrent(generation)) return null;
    const res = await fetchWithTimeout(GATEWAY, {
      headers: { Authorization: authorization },
      timeoutMs: 10_000,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { url?: string };
    if (!data.url) throw new Error('gateway 响应无 url');
    return data.url;
  }

  private handleFrame(raw: string, generation: number, ws: WebSocket): void {
    let frame: { op: number; d?: unknown; s?: number; t?: string; id?: string };
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof frame.s === 'number') this.lastSeq = frame.s;

    switch (frame.op) {
      case OP.HELLO: {
        const d = frame.d as { heartbeat_interval?: number } | undefined;
        const interval = d?.heartbeat_interval ?? 41250;
        log.official.debug(`OP10 HELLO, interval=${interval}`);
        this.heartbeatIntervalMs = interval;
        // 刚握手成功，先给一个完整的宽限窗口，别立刻判定假死
        this.lastAckAt = Date.now();
        this.startHeartbeat(interval, generation, ws);
        // 这两个都是 async 且会打网络请求。掉线重连期间它们最容易被触发，
        // 一旦 reject 而不接住，Node 会当作未捕获异常直接结束进程。
        if (this.sessionId && this.lastSeq !== null) {
          void this.sendResume(generation, ws).catch((e) =>
            log.official.error('RESUME 失败', { error: (e as Error).message })
          );
        } else {
          void this.sendIdentify(generation, ws).catch((e) =>
            log.official.error('IDENTIFY 失败', { error: (e as Error).message })
          );
        }
        break;
      }

      case OP.HEARTBEAT_ACK:
        this.lastAckAt = Date.now();
        log.official.debug('OP11 心跳 ACK');
        break;

      case OP.HEARTBEAT: {
        // 服务端要求立刻心跳
        this.sendHeartbeat();
        break;
      }

      case OP.RECONNECT:
        log.official.warn('OP7 服务端要求重连');
        this.ws?.close();
        break;

      case OP.INVALID_SESSION:
        log.official.warn('OP9 session 失效，清空后重新 Identify');
        this.sessionId = null;
        this.lastSeq = null;
        this.ws?.close();
        break;

      case OP.DISPATCH:
        this.handleDispatch(frame.t ?? '', frame.d, frame.id);
        break;

      default:
        log.official.debug(`未知 OP ${frame.op}`);
    }
  }

  private async sendIdentify(generation: number, ws: WebSocket): Promise<void> {
    const token = await this.opts.tokens.get();
    if (!this.isCurrent(generation, ws) || ws.readyState !== WebSocket.OPEN) return;
    const payload = {
      op: OP.IDENTIFY,
      d: {
        token: `QQBot ${token}`,
        intents: this.opts.intents,
        shard: [0, 1],
        properties: {},
      },
    };
    log.official.info(`发送 Identify, intents=${this.opts.intents}`);
    ws.send(JSON.stringify(payload));
  }

  private async sendResume(generation: number, ws: WebSocket): Promise<void> {
    const sessionId = this.sessionId;
    const seq = this.lastSeq;
    const token = await this.opts.tokens.get();
    if (!this.isCurrent(generation, ws) || ws.readyState !== WebSocket.OPEN) return;
    const payload = {
      op: OP.RESUME,
      d: {
        token: `QQBot ${token}`,
        session_id: sessionId,
        seq,
      },
    };
    log.official.info(`发送 Resume, session=${this.sessionId}, seq=${this.lastSeq}`);
    ws.send(JSON.stringify(payload));
  }

  private startHeartbeat(intervalMs: number, generation: number, ws: WebSocket): void {
    this.stopHeartbeat();
    const tick = () => {
      if (!this.isCurrent(generation, ws)) return;
      this.checkHeartbeatAlive();
      if (this.isCurrent(generation, ws)) this.sendHeartbeat();
    };
    // 第一次稍微延迟，别和 Identify 挤在一起
    this.firstHeartbeatTimer = setTimeout(() => {
      this.firstHeartbeatTimer = null;
      tick();
    }, Math.min(2000, intervalMs / 2));
    this.heartbeatTimer = setInterval(tick, intervalMs);
  }

  private stopHeartbeat(): void {
    if (this.firstHeartbeatTimer) {
      clearTimeout(this.firstHeartbeatTimer);
      this.firstHeartbeatTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendHeartbeat(): void {
    // ws 已经进入 CLOSING/CLOSED 时 send() 会抛 InvalidStateError。
    // 这个函数跑在 setInterval 里，抛出来就是未捕获异常。
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      log.official.debug('心跳跳过：连接不在 OPEN 状态');
      return;
    }
    try {
      const payload = { op: OP.HEARTBEAT, d: this.lastSeq };
      this.ws.send(JSON.stringify(payload));
      log.official.debug(`心跳 seq=${this.lastSeq}`);
    } catch (e) {
      log.official.warn('发送心跳失败', { error: (e as Error).message });
    }
  }

  /**
   * 检查连接是不是假死。
   *
   * 断线有两种：一种是 TCP 断开，会触发 close 事件，现在已经能重连；
   * 另一种是「假死」——TCP 看着还好、socket 仍是 OPEN，但对端不再回包。
   * 后者不会触发 close，进程看起来好好的，实际一条消息都收不到。
   *
   * 判定：连续两个心跳周期都没等到 ACK，就主动断开触发重连。
   * 连续两个是刻意的：单个周期可能因为网络抖动延迟，判早了会无谓重连。
   */
  /**
   * 起一个握手守卫：从现在开始，若 HANDSHAKE_TIMEOUT_MS 内没走到 READY/RESUMED，
   * 就当这次连接已经废了，主动关掉并安排重连。
   *
   * 为什么要重复调 scheduleReconnect：close() 通常会触发 close 事件并重连，
   * 但半死的 socket 未必会触发事件，所以这里兜一手（和 checkHeartbeatAlive 同样处理）。
   */
  private startHandshakeGuard(generation: number, ws: WebSocket): void {
    this.clearHandshakeGuard();
    this.handshakeTimer = setTimeout(() => {
      if (!this.isCurrent(generation, ws)) return;
      this.handshakeTimer = null;
      log.official.warn(
        `握手 ${Math.round(HANDSHAKE_TIMEOUT_MS / 1000)} 秒未完成（未收到 READY/RESUMED），主动断开重连`
      );
      this.opts.onStatus?.('error', 'handshake timeout');
      if (!this.isCurrent(generation, ws)) return;
      try {
        ws.close();
      } catch {
        /* 已经坏了，忽略 */
      }
      this.scheduleReconnect(generation);
    }, HANDSHAKE_TIMEOUT_MS);
    // 别让这个定时器把进程钉住：框架退出时不需要等它
    this.handshakeTimer.unref?.();
  }

  private clearHandshakeGuard(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private checkHeartbeatAlive(): void {
    if (this.lastAckAt === 0) return;
    const silent = Date.now() - this.lastAckAt;
    const limit = this.heartbeatIntervalMs * 2;
    if (silent <= limit) return;

    log.official.warn(`心跳已 ${Math.round(silent / 1000)} 秒无 ACK，判定连接假死，主动重连`);
    this.stopHeartbeat();
    this.lastAckAt = 0;
    try {
      this.ws?.close();
    } catch {
      /* 已经坏了，忽略 */
    }
    // close 事件通常会被触发并走 scheduleReconnect；
    // 万一没触发（socket 已半死），这里兜一手，避免再也不重连。
    this.scheduleReconnect();
  }

  private handleDispatch(t: string, d: unknown, eventId?: string): void {
    switch (t) {
      case 'READY': {
        const data = d as { session_id?: string; user?: { id?: string; username?: string } };
        this.sessionId = data.session_id ?? null;
        this.authenticated = this.sessionId !== null;
        this.retry = 0;
        this.clearHandshakeGuard();
        log.official.info(`READY, bot=${data.user?.username}(${data.user?.id}), session=${this.sessionId}`);
        this.opts.onStatus?.('ready', data.session_id);
        break;
      }

      case 'RESUMED':
        this.authenticated = this.sessionId !== null;
        log.official.info('RESUMED，会话已恢复');
        this.clearHandshakeGuard();
        break;

      case 'GROUP_MESSAGE_CREATE':
      case 'GROUP_AT_MESSAGE_CREATE':
      case 'C2C_MESSAGE_CREATE': {
        this.handleMessage(t, d as GroupMessageEvent);
        break;
      }

      case 'INTERACTION_CREATE': {
        // 互动事件有九种类型：按钮、快捷菜单、消息反馈、清会话、故事集、
        // 切模型、用户授权、群授权……其中**只有 11（按钮）和 12（快捷菜单）
        // 需要回执**。以前这里是「有 id 就交给上层回执」，等于给反馈、授权
        // 这些事件也发了 PUT——平台会当成无效请求。
        // 所以先解析出类型，再让上层按 needsAck 决定发不发。
        const interaction = parseInteraction(d, eventId);
        if (!interaction) {
          log.official.warn('INTERACTION_CREATE 结构不认识，按通知处理', d);
          this.opts.onNotice?.(t, d);
          break;
        }
        if (interaction.type === 11 || interaction.type === 12) {
          // 这两种 3 秒内必须回执，单开一路先应答，不和普通通知抢
          this.opts.onInteraction?.(interaction);
        } else {
          // 其余类型不需要回执，也要让插件知道（点赞/反馈/授权是业务信号）
          log.official.debug(
            `互动 type=${interaction.type}（无需回执）` +
              (interaction.resolved.buttonData ? ` data=${interaction.resolved.buttonData}` : '')
          );
          this.opts.onInteraction?.(interaction);
        }
        break;
      }

      case 'GROUP_JOIN_REQUEST': {
        const req = parseJoinRequest(d);
        if (!req) {
          log.official.warn('GROUP_JOIN_REQUEST 缺关键字段，按通知处理', d);
          this.opts.onNotice?.(t, d);
          break;
        }
        const applicant = String((d as Record<string, unknown>).username ?? '').slice(0, 16);
        log.official.info(
          `入群申请 群=${(req.groupOpenid ?? '').slice(0, 8)}… ` +
            `申请人=${applicant || (req.memberOpenid ?? '').slice(0, 8)} ` +
            `来源=${req.applySource}` +
            (req.riskTips ? ` 风险=${req.riskTips}` : '') +
            (req.isBot ? ' [机器人账号]' : '')
        );
        this.opts.onRequest?.(req);
        break;
      }

      case 'GROUP_ADD_ROBOT':
      case 'GROUP_DEL_ROBOT':
      case 'GROUP_MSG_RECEIVE':
      case 'GROUP_MSG_REJECT':
      case 'FRIEND_ADD':
      case 'FRIEND_DEL':
        log.official.info(`事件 ${t}`, d);
        this.opts.onNotice?.(t, d);
        break;

      default:
        log.official.debug(`未处理事件 ${t}`);
    }
  }


  private handleMessage(t: string, d: GroupMessageEvent): void {
    const text = d.content ?? d.message?.content ?? '';
    const groupOpenid = d.group_openid ?? d.group_id;
    const isGroup = t.startsWith('GROUP_');

    const rawMsgId = d.id ?? d.message?.id;
    if (rawMsgId && this.isRepeatedMessage(String(rawMsgId))) {
      log.official.debug(`同一条消息重复投递，已丢弃：${String(rawMsgId)}`);
      return;
    }

    if (!text.trim()) {
      // 不能静默 return：纯图片/表情/富媒体消息也会进来，静默丢掉的话
      // 排查时「消息没到」和「到了但不认识」看起来完全一样。
      log.official.info(`群 ${groupOpenid} 收到无文本消息（${t}），已跳过`);
      return;
    }

    const msg: UnifiedMessage = {
      id: d.id ?? d.message?.id ?? `${Date.now()}-${Math.random()}`,
      origin: 'official',
      kind: isGroup ? 'group' : 'private',
      groupOpenid: isGroup ? groupOpenid : undefined,
      userOpenid: d.author?.member_openid ?? d.author?.id,
      nickname: d.author?.member_nickname,
      role: (d.author?.member_role as UnifiedMessage['role']) ?? undefined,
      text,
      // 下面两个由 core 的 resolveIdentifiers 统一填：那里能查到映射，
      // 而这里只有原始事件。
      senderKey: '',
      senderIsQq: false,
      raw: d,
      receivedAt: Date.now(),
    };

    // 事件类型本身就是群的档位凭据：
    // GROUP_MESSAGE_CREATE 说明这个群推全量（L1）；
    // GROUP_AT_MESSAGE_CREATE 说明只有被 @ 时才推（L2）。
    // 必须记到消息上——配对时靠它决定映射的 capability，写死会判错档位。
    const atOnly = t === 'GROUP_AT_MESSAGE_CREATE';
    if (isGroup) {
      msg.atOnly = atOnly;
      // 必须是 info：这是排查「我发指令怎么没反应」的唯一线索。
      // 之前是 debug，info 级别下什么都不输出，「消息没到」和「到了没处理」
      // 在日志里看起来完全一样，白排查半天。
      log.official.info(
        `群 ${groupOpenid} ${atOnly ? '@触发' : '全量'} 收到：${text.slice(0, 40)}`
      );
    }

    this.opts.onMessage(msg);
  }

  private scheduleReconnect(generation = this.generation): void {
    if (!this.isCurrent(generation) || this.retryTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.retry, 5));
    this.retry++;
    log.official.info(`${delay}ms 后重连（第 ${this.retry} 次）`);
    this.retryTimer = setTimeout(() => {
      if (!this.isCurrent(generation)) return;
      this.retryTimer = null;
      if (this.isCurrent(generation)) {
        void this.connect().catch((e) =>
          log.official.error('重连失败', { error: (e as Error).message })
        );
      }
    }, delay);
  }

  close(): void {
    this.closedByUser = true;
    this.generation++;
    this.authenticated = false;
    this.sessionId = null;
    this.lastSeq = null;
    this.lastAckAt = 0;
    this.retry = 0;
    this.stopHeartbeat();
    this.clearHandshakeGuard();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  get ready(): boolean {
    return this.authenticated && this.ws?.readyState === WebSocket.OPEN;
  }
}
