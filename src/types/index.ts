/**
 * 全框架共用的类型。
 *
 * 设计原则：内部一律用「人话」——群号是数字、消息是统一结构，
 * openid 只在发送层出现一次。业务代码永远不碰 openid。
 */

// ────────────────────────────────────────────────
// 群能力档位
// ────────────────────────────────────────────────

/**
 * 官方机器人对不同群的权限是逐群不同的，实测存在三种情况。
 *
 * - L1 全量：能收到 GROUP_MESSAGE_CREATE，群里每条消息都推过来 → 被动配对，零干预
 * - L2 提及：只能收到 GROUP_AT_MESSAGE_CREATE，必须 @ 才推 → 需要主动发一次 @ 探针
 * - L3 无：什么都不推（未授权 / 未加入 / 沙箱外）→ 只能人工标注映射
 */
export type Capability = 'L1' | 'L2' | 'L3';

// ────────────────────────────────────────────────
// 群映射
// ────────────────────────────────────────────────

export type MappingSource = 'manual' | 'pair' | 'at-msg';

export type Confidence = 'high' | 'medium' | 'low' | 'manual';

/** 一条「群号 ↔ group_openid」的映射记录。 */
export interface GroupLink {
  /** QQ 群号，如 "1106748379"。业务层只认这个。 */
  group_id: string;
  /** 官方侧的群标识。发送时必填，业务层不感知。 */
  group_openid: string;
  /** 该群的官方权限档位。决定后续能否被动配对、以及要不要发探针。 */
  capability: Capability;
  /** 这条映射是怎么来的。优先级 manual > pair > at-msg。 */
  source: MappingSource;
  confidence: Confidence;
  /** 首次建立时间（毫秒时间戳）。 */
  createdAt: number;
  /** 最后一次验证/更新时间。 */
  updatedAt: number;
  /** 配对时的证据，便于事后排查错配。 */
  evidence?: MappingEvidence;
}

export interface MappingEvidence {
  /** 归一化后的消息内容哈希，用于确认配对依据。 */
  contentHash?: string;
  /** 两侧收到同一条消息的时间差（毫秒）。越小越可信。 */
  deltaMs?: number;
  /** @ 探针用的 nonce。 */
  nonce?: string;
}

/** 映射表文件的整体结构。 */
export interface MappingTable {
  version: 1;
  /** key 是 group_id。 */
  groups: Record<string, GroupLink>;
  /** 用户级映射：QQ 号 ↔ member_openid。可选，用于私聊回复。 */
  users: Record<string, UserLink>;
}

export interface UserLink {
  /** QQ 号。 */
  user_id: string;
  /** 官方侧用户标识。 */
  user_openid: string;  /** 昵称，仅用于展示和排查。 */
  nickname?: string;
  source: MappingSource;
  updatedAt: number;
}

// ────────────────────────────────────────────────
// 统一消息信封
// ────────────────────────────────────────────────

/** 消息来自哪一侧。 */
export type Origin = 'onebot' | 'official';

/** 会话类型。 */
export type ChatKind = 'group' | 'private';

/**
 * 归一化后的消息。两侧的原始事件都先转成这个，再进路由。
 *
 * 注意 `groupId` 与 `groupOpenid` 的差异：
 * - OneBot 侧天生有 groupId，没有 openid
 * - 官方侧天生有 openid，没有 groupId
 * 所以两侧各有半个字段是空的，靠 mapping 补齐。
 */
export interface UnifiedMessage {
  /** 全局唯一 ID，用于去重和配对。 */
  id: string;
  /** 哪一侧收到的。 */
  origin: Origin;
  kind: ChatKind;

  /** QQ 群号。OneBot 侧有，官方侧要靠映射反查。 */
  groupId?: string;
  /** 官方群标识。官方侧有，OneBot 侧要靠映射正查。 */
  groupOpenid?: string;

  /** 发送者 QQ 号。 */
  userId?: string;
  /** 发送者官方标识。 */
  userOpenid?: string;
  /** 发送者昵称。 */
  nickname?: string;
  /** 群内身份，官方侧会给。 */
  role?: 'owner' | 'admin' | 'member';

  /** 纯文本正文（已做基础清洗）。 */
  text: string;
  /**
   * 这条消息是不是机器人自己发的。
   *
   * 保留而不是丢弃：机器人自己的账号在两侧是同一个人，
   * 它发的消息两侧都能看到，照样是配对的有效证据。
   * 但业务转发必须跳过它，否则「转发 → 收到自己的转发 → 再转发」会无限循环。
   */
  isSelf?: boolean;
  /**
   * 发送者的**稳定标识**：优先真实 QQ 号，拿不到就用官方 openid。
   *
   * 为什么需要它：真实 QQ 号要靠 OneBot 那条腿，而那条腿可能长时间不在线
   * （比如被腾讯判验证失效下线）。这期间官方腿只有 openid，插件如果直接读
   * userId，黑名单、管理员判断、限流记录会全部落空——看起来像配置没生效。
   *
   * openid 是每个用户唯一且不变的独立标识，但按官方口径它**在机器人维度生效**：
   * 同一个用户对不同 appid 的机器人会是不同的 openid。对本框架够用——映射学到
   * 的就是本机器人自己的 openid，不会被别的机器人串号。等 OneBot 回来、映射
   * 学会 openid ↔ QQ 号之后，同一个人的 senderKey 会自动变成真实 QQ 号。
   *
   * 副作用要知道：**同一个人可能在两个时期有不同的 senderKey**
   * （先是 openid，后是 QQ 号）。需要跨时期追踪时，用 senderOpenid 对齐。
   */
  senderKey: string;
  /**
   * `senderKey` 是不是真实 QQ 号。
   *
   * `false` 表示当前是 openid 顶替（OneBot 那条腿不可用）。
   * 凡是"必须真实 QQ 号才能做"的动作（@ 某人、踢人、看资料卡），
   * 都要先检查这个标记，否则会因为拿 openid 当 QQ 号用而失败。
   */
  senderIsQq: boolean;

  /**
   * 这条消息是不是因为被 @ 才收到的（只有官方侧能判断）。
   *
   * 官方腿对每个群的权限不同：有的群推全量消息（L1），有的群只有在机器人
   * 被 @ 时才推（L2）。收到哪种事件就是哪种档位——`GROUP_MESSAGE_CREATE`
   * 说明推全量，`GROUP_AT_MESSAGE_CREATE` 说明只在被 @ 时给。
   * 这是判定档位的唯一可靠依据，所以必须带出来给配对用。
   */
  atOnly?: boolean;
  /** 原始事件体，供上层按需取用（如按钮回传、引用消息）。 */
  raw: unknown;

  /** 收到时间（毫秒时间戳）。配对靠它。 */
  receivedAt: number;
}

// ────────────────────────────────────────────────
// 路由与投递
// ────────────────────────────────────────────────

/** 路由决策：这条消息该怎么处理。 */
export type RouteDecision =
  | { action: 'send'; target: SendTarget; text: string; replyTo?: string }
  | { action: 'learn'; link: GroupLink }
  | { action: 'drop'; reason: string }
  | { action: 'warn'; reason: string };

/** 发送目标。 */
export interface SendTarget {
  kind: ChatKind;
  /** 群消息用群号（发给谁由框架查 openid）。 */
  groupId?: string;
  /** 私聊用 QQ 号。 */
  userId?: string;
  /** 被动回复用的事件 ID。 */
  msgId?: string;
  eventId?: string;
}

/** 发送结果。 */
export interface SendResult {
  ok: boolean;
  /** 官方返回的消息 ID。 */
  messageId?: string;
  /** 失败原因。 */
  error?: string;
  /** 是否因为映射缺失被拒。 */
  rejectedByMapping?: boolean;
  /**
   * 是否被本群每分钟条数上限拦下。
   *
   * 单独标出来是因为它和「配额不足」不是一回事：配额是平台侧算的，
   * 这个是我们在发出去之前自己拦的，两条腿都还没试过。
   * 换通道也一样拦，所以 dispatcher 见到它不会回退。
   */
  rateLimited?: boolean;
  /**
   * 被判为「和刚发过的内容重复」而丢弃。
   *
   * 这种丢弃是**静默成功**：上层不该再补一句「发送失败」，否则重复检测反而
   * 制造出新消息。所以 ok 保持 true，只是群里什么都不会出现。
   */
  deduped?: boolean;
  /**
   * 这条消息实际从哪条通道发出去的。
   *
   * 两条通道对应**两个不同的 QQ 号**（官方机器人 / OneBot 机器人），
   * 群里看到的是不同发送者，所以必须能在日志和返回值里区分，
   * 否则「为什么是另一个号发的」会查不出来。
   */
  via?: 'official' | 'onebot';
  /** 依次试过的通道，用于诊断「回退了几次」。 */
  attempts?: Array<'official' | 'onebot'>;
}

// ────────────────────────────────────────────────
// 账号级能力（只有接收端机器人能做，官方机器人没有）
// ────────────────────────────────────────────────

/**
 * 这些事官方机器人做不到，只能靠接收端那个真实 QQ 账号：
 * 同意加群邀请、审核入群申请、同意好友申请、踢人、禁言、退群。
 *
 * 所以统一用 Account* 前缀，含义是「账号权限才能做的动作」。
 */

/** 加群/加好友申请的类型。 */
export type RequestKind = 'group-invite' | 'group-apply' | 'friend';

/**
 * 一条待处理的申请。
 *
 * - group-invite：有人邀请机器人进某个群
 * - group-apply ：有人申请加入机器人所在的群
 * - friend      ：有人申请加机器人为好友
 */
// ─────────────────────────── 消息按钮 keyboard ───────────────────────────

/** 按钮渲染样式。0 灰线框 / 1 蓝线框 / 3 白底红字 / 4 蓝底白字。 */
export type KeyboardButtonStyle = 0 | 1 | 3 | 4;

/** 按钮行为类型。0 跳转 / 1 回调（触发 INTERACTION_CREATE）/ 2 指令（自动 @bot）。 */
export type KeyboardActionType = 0 | 1 | 2;

/** 按钮可点击人群。0 指定用户 / 1 管理员 / 2 所有人 / 3 频道主。 */
export type KeyboardPermissionType = 0 | 1 | 2 | 3;

export interface KeyboardButtonRenderData {
  /** 按钮文字，**最多 10 个字**。 */
  label: string;
  /** 点击后显示的文字，不填则同 label。 */
  visited_label?: string;
  style?: KeyboardButtonStyle;
}

export interface KeyboardButtonModal {
  /** 弹窗内容，**最多 40 字，不能含网址**。 */
  content: string;
  /** 确认按钮文字，最多 4 字。 */
  confirm_text?: string;
  /** 取消按钮文字，最多 4 字。 */
  cancel_text?: string;
}

export interface KeyboardButtonAction {
  type: KeyboardActionType;
  /**
   * type=0 填 http(s) 或小程序 schema；
   * type=1 填回调数据（会出现在 INTERACTION_CREATE 的 `resolved.button_data`）；
   * type=2 填要插入输入框的指令文本（用户点后自动变成 `@机器人 <data>`）。
   */
  data?: string;
  /** type=2 时：点按钮是否直接发送（不落到输入框）。 */
  reply?: boolean;
  /** type=2 时：点按钮是否直接跳到输入框（需 reply=false）。 */
  enter?: boolean;
  /** type=2 时 =1 唤起手机端选图器（客户端 8983+）。 */
  anchor?: 1;
  permission: { type: KeyboardPermissionType; specify_user_ids?: string[] };
  /** 客户端不支持该按钮时的提示语。 */
  unsupport_tips: string;
  modal?: KeyboardButtonModal;
}

export interface KeyboardButton {
  /** 按钮标识，回调时会在 `resolved.button_id` 里回来。 */
  id?: string;
  render_data: KeyboardButtonRenderData;
  action: KeyboardButtonAction;
  /**
   * 同组互斥：同一 group_id 的按钮，点其中一个其余的会变灰。
   * **只对 action.type=1（回调）有效**。
   */
  group_id?: string;
}

/** 消息按钮。`id`（平台预设模板）与 `content`（自定义）二选一。 */
export interface Keyboard {
  /** 平台预设键盘模板 id。与 content 互斥。 */
  id?: string;
  content?: { rows: { buttons: KeyboardButton[] }[] };
}

// ─────────────────────────── 互动交互 ───────────────────────────

/**
 * 互动类型。官方 `INTERACTION_CREATE.type`。
 *
 * 注意 11 和 12 要在 3 秒内 `PUT /interactions/{id}` 回执，
 * 其余类型**不需要也不能**回执——回了会被平台当成无效请求。
 */
export type InteractionType =
  | 11 // 消息按钮回调 INLINE_KEYBOARD
  | 12 // 单聊快捷菜单回调 CALLBACK_COMMAND
  | 13 // 消息反馈 MESSAGE_FEEDBACK
  | 14 // 清空会话
  | 15 // 故事集（进入/退出）
  | 16 // 切换模型
  | 18 // 用户授权
  | 19; // 群授权

/** 需要回执的类型集合。判断回执必须先过这一层，不能见到 id 就 PUT。 */
export const INTERACTION_NEEDS_ACK: ReadonlySet<number> = new Set([11, 12]);

/** 互动事件里被解析出来的按钮/菜单数据。 */
export interface InteractionResolved {
  /** 按钮的 action.data（发消息时设置的），或消息反馈场景的回调数据。 */
  buttonData?: string;
  /** 按钮 id（发消息时的 button.id）。 */
  buttonId?: string;
  /** 操作用户 ID。**只有频道场景有值**，群聊/单聊都拿不到。 */
  userId?: string;
  /** 功能 ID（仅快捷菜单，管理端设置）。 */
  featureId?: string;
  /** 被操作的消息 ID（频道为消息 openid；消息反馈为机器人消息 ID）。 */
  messageId?: string;
  /** 反馈选项：LIKE / UNLIKE（仅 type=13）。 */
  feedbackOpt?: 'LIKE' | 'UNLIKE';
  /** 反馈是否选中（仅 type=13）。 */
  checked?: boolean;
  /** 操作类型（type=15: ENTER_STORY/QUIT_STORY；type=16: 切换动作）。 */
  action?: string;
  /** 授权数据（仅 18/19）。 */
  authorizeData?: { optScene?: string; scope?: string };
}

/**
 * 归一化后的互动事件。
 *
 * 群聊场景下只有 `groupOpenid` + `groupMemberOpenid`，**没有 QQ 号**；
 * 要落到具体某人必须用 `PluginContext.resolveUser(openid)` 反查映射，
 * 查不到就只能以 openid 身份处理（这也是 senderKey/senderIsQq 存在的原因）。
 */
export interface UnifiedInteraction {
  origin: 'official';
  /** 事件 id，既是回执的 interaction_id，也是被动回复可用的 event_id。 */
  interactionId: string;
  /** 互动类型。 */
  type: InteractionType | number;
  /** 是否需要回执（由 type 推导，调用方据此决定要不要 PUT）。 */
  needsAck: boolean;
  /** 场景：c2c / group / guild。 */
  scene?: string;
  /** 0=频道 1=群聊 2=单聊。 */
  chatType?: number;
  /** 群 openid（仅群聊）。 */
  groupOpenid?: string;
  /** 群成员 openid（仅群聊）——点按钮的那个人。 */
  groupMemberOpenid?: string;
  /** 用户 openid（仅单聊）。 */
  userOpenid?: string;
  /**
   * 群内角色。
   *
   * 官方互动事件本身不带角色，只有 openid；NapCat 那条腿不在线时
   * `getGroupMemberInfo` 也查不了。由框架按 `config.admin` 名单补齐，
   * 插件只读这一个字段，不必各自去猜。
   */
  role?: 'owner' | 'admin' | 'member';
  /** 频道 / 子频道（仅频道）。 */
  guildId?: string;
  channelId?: string;
  /** 解析后的互动数据。 */
  resolved: InteractionResolved;
  /** 事件时间（RFC3339 原样保留）。 */
  timestamp?: string;
  applicationId?: string;
  raw: unknown;
  receivedAt: number;
}

/**
 * 一条申请（加好友 / 加群 / 被邀请进群）。
 *
 * **两条腿的「凭据」字段不一样，不能混用**：
 * - OneBot 用 `flag`（字符串，同意/拒绝时原样带回）
 * - 官方用 `joinRequestId`（审批时回传），申请人只有 `memberOpenid` 没有 QQ 号
 *
 * 所以 `flag` 改成可选。判断该用哪个之前先看 `origin`，
 * 拿错字段会得到一个「参数无效」，而不是一个明确的类型错误。
 */
export interface UnifiedRequest {
  origin: 'onebot' | 'official';
  kind: RequestKind;
  /** OneBot 侧的 flag，同意/拒绝时必须原样带回。官方来源没有这个字段。 */
  flag?: string;
  /** 官方侧的申请 ID，审批时回传。OneBot 来源没有这个字段。 */
  joinRequestId?: string;
  /** 官方侧的申请人 openid（OneBot 侧没有，用 userId 反查映射可得到）。 */
  memberOpenid?: string;
  /** 官方侧的群 openid。 */
  groupOpenid?: string;
  /** 官方侧的安全提示：可疑消息为 warning_tips，命中风控规则为 top_tips。 */
  riskTips?: string;
  /** 官方侧的申请来源：self_apply 主动申请 / invited 被邀请。 */
  applySource?: 'self_apply' | 'invited';
  /** 官方侧：申请人是不是机器人账号。 */
  isBot?: boolean;
  /** 官方侧：入群验证方式与内容。 */
  verifyInfo?: {
    method?: string;
    verifyMessage?: string;
    reviewQa?: Array<{ question?: string; answer?: string }>;
  };
  /** 群号（group-invite / group-apply 有）。官方来源拿不到真实群号，靠 groupOpenid 反查映射。 */
  groupId?: string;
  /** 申请人 QQ（group-apply / friend 有）。 */
  userId?: string;
  /** 邀请人 QQ（group-invite 有）。 */
  inviterId?: string;  /** 申请附言。 */
  comment?: string;
  /** 子类型，如 add / invite。 */
  subType?: string;
  raw: unknown;
  receivedAt: number;
}

/**
 * 一条通知（非消息、非申请）。
 *
 * 只保留业务上真正会用到的字段，其余塞进 raw。
 */
export interface UnifiedNotice {
  origin: 'onebot';
  /** group_increase / group_decrease / group_admin / group_ban / group_recall / friend_add / notify… */
  kind: string;
  subType?: string;
  groupId?: string;
  userId?: string;
  /** 操作者（谁踢的、谁禁言的）。 */
  operatorId?: string;
  /** 被处理的人（被踢的、被禁言的）。 */
  targetId?: string;
  /** 禁言时长（秒），0 表示解除。 */
  durationSec?: number;
  /** 撤回的消息 ID。 */
  messageId?: string;
  /**
   * 匿名身份。只有群主开了「匿名聊天」才有。
   *
   * 为什么单列出来：匿名发言时 `userId` 是 80000000 这种占位值，
   * 拿它去禁言、去认人都没意义。真实身份只能靠这里的 `flag`。
   * 不单列的话插件得自己去 `raw.anonymous` 里挖，十个有九个会漏。
   */
  anonymous?: { id?: string; name?: string; flag?: string };
  raw: unknown;
  receivedAt: number;
}

/** 申请审批的结果。 */
export interface ApproveResult {
  ok: boolean;
  error?: string;
}

// ────────────────────────────────────────────────
// 配置
// ────────────────────────────────────────────────

export interface Config {
  onebot: {
    /** WS 地址，如 ws://127.0.0.1:3001/ */
    url: string;
    /** AccessToken。 */
    token: string;
    /** 机器人自身 QQ 号，用于过滤自己发的消息。 */
    selfId: string;
    /**
     * 是否允许用这个真实 QQ 号**发消息**。默认 false。
     *
     * 关掉之后这条腿只剩「操作」能力：
     *
     * - 挡下：私聊发送（send_private_msg / send_msg）、群聊纯文本与纯 text 段
     *   （send_group_msg），以及官方失败后的自动回退。
     * - 照常：**含 `at` 段**的群消息（@全体、入群欢迎 @新人——官方腿发不了任意 @，
     *   这是它唯一能实现的通道）、撤回、禁言、踢人、入群审核、群资料与成员查询。
     *
     * 为什么默认关：这个号是**用户自己的 QQ**，它发言看起来就是本人在群里
     * 说话，而官方机器人那条腿有明确标识。默认只让官方腿发言，插件才不会
     * 无意中顶着用户的号开口。
     */
    allowSend?: boolean;
  };
  official: {
    appId: string;
    clientSecret: string;
    /** intents 位。默认 (1<<25)|(1<<26)。 */
    intents: number;
    /** 沙箱环境标识，仅影响日志提示。 */
    sandbox: boolean;
  };
  mapping: {
    /** 映射表文件路径。 */
    file: string;
    /** 配对时间窗（毫秒）。超过则不算同一条消息。 */
    pairWindowMs: number;
    /** 待配对队列的最大长度。 */
    queueSize: number;
  };
  /**
   * 管理员名单：只在 QQ 号那条腿不在线时兜底。
   *
   * 官方互动事件只给 openid，查群内角色要走 QQ 号通道（NapCat）；那条腿
   * 断了就没人能证明自己是群主，设置面板会把所有人挡在门外。名单里点过名
   * 的人在这时直接算管理员。在线时不看它——真实角色查得到，名单反而是可能
   * 过期的猜测，不能盖过真值。
   *
   * 这里只放「谁是管理员」，openid ↔ QQ 号的对照表仍然只有
   * data/group-links.json 的 users 一份。
   */
  admin: {
    /** 管理员 QQ 号。 */
    qqs: string[];
    /** 管理员 openid（群里点按钮拿到的是 group_member_openid）。 */
    openids: string[];
  };
  plugin: {
    /** 插件目录。 */
    dir: string;
    /** 按插件 id 给出各自的配置，会覆盖 plugin.json 里的 defaults。 */
    config: Record<string, Record<string, unknown>>;
    /**
     * 插件热重载。默认开；写 false 可彻底关掉（改插件后必须重启才生效）。
     *
     * 默认开是因为改插件重启框架的代价太大——会断掉两条腿的连接、
     * 清空待配对队列，改一行文案不值得。
     */
    hotReload?: boolean;
    /** 热重载的事件合并窗口（毫秒），默认 300。 */
    hotReloadDebounceMs?: number;
    /**
     * 被停用的插件 id。
     *
     * 停用不是「不加载」：模块仍在内存里，只是不参与消息、事件、定时任务
     * 三处分发。这样启停即时生效，也不必把插件的内存状态（冷却表、计数）
     * 清掉重来。写在这里而不是 data/ 下，是因为它描述的是「这台机器上
     * 哪些插件不该干活」，属于随仓库走的绿色设置。
     */
    disabled?: string[];
  };
  /**
   * 官方通道发不出去时回退到 QQ 号（OneBot）发送。
   *
   * 官方侧有硬配额（Bot 维度 60 qpm、单关系 20 qpm、每群每天 1000 条），
   * 还可能被群管理员单独关掉主动消息；这两类问题换 QQ 号都能发出去。
   *
   * 代价：两条通道是**两个不同的 QQ 号**，回退后群里看到的发送者会变。
   * 因为回退等于顶着**用户自己的 QQ 号**发言，默认关闭；要这个行为必须
   * 在 config.json 里显式写 true。
   */
  fallback: {
    /** 关掉就永远只用官方通道。**默认 false**。 */
    enabled: boolean;
    /**
     * 剩余额度低于这个数就提前回退。
     *
     * 0 = 撞到频控才回退；1 = 至少还留一条；调大可以在快见底时更早切，
     * 让群里看到的消息发送者更连续。
     */
    threshold: number;
  };
  send: {
    /**
     * 每个群每分钟最多发几条没人触发的消息（管理员触发的不计入）。0 = 不限。
     */
    groupPerMinute: number;
    /**
     * 同一段内容在这个秒数内重复出现就不再发。0 = 关闭。
     *
     * 只管群消息：私聊是一个人对一个机器人，重复与否由对话本身决定。
     */
    dedupeSeconds: number;
  };
  log: {
    level: 'debug' | 'info' | 'warn' | 'error';
    file?: string;
  };
}

/**
 * 群成员。
 *
 * 为什么要有这个东西：官方 API 全线以 openid 为主体，且没有任何
 * 「openid 换真实 QQ 号」的接口；成员列表接口还在内邀、一次只给 30 条。
 * OneBot 这边一次就能拿到全量真实 QQ 号，所以成员信息只能走这条腿。
 *
 * 字段按需收窄：原始返回里还有 area/age/sex/unfriendly 等，这里只留
 * 业务真正会用到的，其余不往上传，免得插件以为有稳定契约。
 */
export interface GroupMember {
  /** 真实 QQ 号。 */
  userId: string;
  /** QQ 昵称。 */
  nickname: string;
  /** 群名片，没设就是空串。 */
  card: string;
  /** 群身份。 */
  role: 'owner' | 'admin' | 'member';
  /** 等级，原样保留（这是字符串，不是数字）。 */
  level?: string;
  /** 入群时间，Unix 秒。 */
  joinTime?: number;
  /** 禁言到期时间，Unix 秒；0 表示没禁言。 */
  shutUpTimestamp?: number;
  /** 专属头衔。 */
  title?: string;
  /**
   * 这个成员此刻是否在线。
   *
   * 注意：**列表接口不返回这个字段**（实测某群 1487 人全部为 undefined），
   * 单查 `getGroupMemberInfo` 才有。
   * undefined 表示「实现没提供」而不是「离线」——不要拿它判断在线状态。
   */
  online?: boolean;
  /**
   * 对方本身是不是机器人。
   * 值来自协议端认定（不是猜的），用来避免机器人和机器人对刷。
   */
  isRobot?: boolean;
  /**
   * 群等级（QQ 的群内等级，如 71）。
   *
   * 重要：**列表接口几乎不返回它**。实测某群 1487 人里只有 3 个人有值，
   * 其余全是 undefined；而单查 `getGroupMemberInfo` 是 100% 有。
   * 所以拿到列表后这个字段基本是空的，需要的话要对具体成员单查——
   * 不要写 `member.qqLevel!` 这种假定一定存在的代码。
   */
  qqLevel?: number;
  /**
   * Q 龄（年）。
   *
   * 与 `qqLevel` 同样的情况：列表接口 1487 人里只有 2 个人有值，
   * 单查才有。需要就单查。
   */
  qage?: number;
  /** 最后一次发言时间，Unix 秒。做活跃度统计直接用它，不用自己记。 */
  lastSentTime?: number;
}
