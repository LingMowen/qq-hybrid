/**
 * 插件上下文：插件能用的一切都从这里拿。
 *
 * 普通群发送由 sendToGroup 按群号查映射。官方事件可提供 openid，
 * 未确认映射时可能没有对应的数字群号或 QQ 号。
 */

import type { ApproveResult, GroupMember, RequestKind, UnifiedMessage, UnifiedNotice, UnifiedRequest, Keyboard, UnifiedInteraction } from '../types/index.ts';
import { currentReplyMessage } from './reply-scope.ts';
import type { MappingStore } from '../route/mapping.ts';
import type {
  OfficialSender,
  OfficialGroupInfo,
  OfficialUserInfo,
  MediaFileType,
  JoinRequest,
  BotState,
  ReplyContext,
  CommandPanelItem,
} from '../send/official.ts';
import type { MessageDispatcher } from '../send/dispatch.ts';
import type { Moderation } from './moderation.ts';
import type {
  AtAllRemain,
  CanSendResult,
  Credentials,
  DoubtFriendRequest,
  EssenceMsg,
  FetchedMessage,
  ForwardNode,
  FriendProfile,
  GroupFileSystemInfo,
  GroupFilesResult,
  GroupHonorInfo,
  GroupInfoEx,
  GroupNotice,
  GroupShutMember,
  IgnoredAddRequest,
  LoginInfo,
  MediaFileResult,
  OneBotAccount,
  PendingRequest,
  PendingRequestsResult,
  ProfileLike,
  ProtocolStatus,
  RecentContact,
  SendMsgResult,
  StrangerProfile,
  UnidirectionalFriend,
  VersionInfo,
} from '../send/account.ts';
import { log, logger, type Logger } from '../core/log.ts';
import { renderHtmlToPng as renderHtmlToPngImpl, type RenderOptions } from '../render/chrome.ts';
import { renderReleaseCard, type CardPaging, type ReleaseCardData } from '../render/cards.ts';
import { pickChineseNotes } from '../render/notes.ts';

/** 插件里发消息的返回值。 */
export interface SendAck {
  ok: boolean;
  messageId?: string;
  /** 失败原因，插件可以据此决定要不要重试。 */
  error?: string;
  /**
   * 这条消息实际走了哪条腿。
   *
   * `official` = 官方机器人（能带按钮/菜单，但对群有权限档位要求）；
   * `onebot` = 真实账号（一定能发，但没有按钮这类官方能力）。
   *
   * 排查「消息发出去了但样式不对」时先看这里。
   */
  via?: 'official' | 'onebot';
}

/**
 * 插件自报的一项设置。
 *
 * 有 `say` 的项，点按钮等于**替用户在群里发了一遍那句话** —— 复用插件已经实现好的
 * 指令（连同它的权限判断、回执、副作用），设置中心不需要重写任何业务逻辑，
 * 也就不会出现「按钮改了但指令没跟上」的两套行为。
 */
/**
 * 插件配置项声明（对齐 kakake 的 plugin_config_schema）。
 *
 * 为什么需要它：plugin.json 的 defaults 只能表达「键 + 值」，说不出
 * 「这个布尔是干什么的、这个数字什么范围、这个枚举有哪几档」。
 * 把含义写进代码，设置面板才能把一个 key 渲染成中文标签 + 说明 + 可选值，
 * 而不是甩一脸英文键名。
 *
 * 与 plugin_settings 的分工：
 * - `plugin_config_schema` 描述**存下来的配置**（写进 data/plugin-settings/<id>.json）
 * - `plugin_settings` 提供**一次性的动作**（点一下等于在群里发那条指令）
 * 前者是状态，后者是动作，两种都会出现在设置面板里。
 */
export interface PluginConfigItem {
  /** 配置键，与 plugin.json 的 defaults、config.json 的键同名。 */
  key: string;
  /**
   * 控件类型：string 单行文本 / number 数字 / boolean 开关 /
   * select 单选 / multi-select 多选 / text 只读说明 / html 富文本说明。
   *
   * 群里没有富文本，`html` 和 `text` 都按纯文本显示，只是为了照搬 kakake 的声明。
   */
  type: 'string' | 'number' | 'boolean' | 'select' | 'multi-select' | 'text' | 'html';
  /** 中文标签，**不超过 10 字**。 */
  label: string;
  /** 一句话说明：这一项干什么、取值范围、有什么副作用。 */
  description?: string;
  /** 默认值。plugin.json 的 defaults 更优先，这里只作兜底。 */
  default?: unknown;
  /** select / multi-select 的可选值。 */
  options?: { label: string; value: string | number }[];
  /** 输入框占位提示。 */
  placeholder?: string;
  /** 改完是否立刻生效（框架会写盘并重载插件）。 */
  reactive?: boolean;
  /** 设置面板不展示，但仍参与默认值合并。 */
  hidden?: boolean;
}

export type PluginConfigSchema = PluginConfigItem[];

/**
 * 谁能用这一项。
 *
 * 四档从低到高：群成员 < 群管理员 < 群主 < 机器人管理员。
 * 判「够不够」用 `ctx.userLevel(msg)` 拿到实际等级后比大小，不要在插件里
 * 自己重新判一遍——两套判据必然跑偏。
 */
export type PluginNeed = 'member' | 'admin' | 'owner' | 'botAdmin';

export interface PluginSettingItem {
  /** 按钮文字。**不超过 5 字**：群里窄按钮，再长就被截。 */
  label: string;
  /** 点了之后当作群消息发出去的那句话，例如「版本设置 图片」。 */
  say: string;
  /** 这一项当前是否生效。给了就把按钮画成选中样式。 */
  active?: boolean;
  /**
   * 这一项谁能点，默认 `member`（所有人）。
   *
   * 不够权限的人点了**一句都不回**：面板是管理员触发出来的，普通成员看得见，
   * 但不能靠点按钮试探出「这里有管理入口」。
   */
  need?: PluginNeed;
  /** 旧写法，等价于 `need: 'admin'`（群主或群管理）。 */
  admin?: boolean;
}

export interface PluginSettingsGroup {
  /** 分组名，例如「发送形态」。 */
  name: string;
  items: PluginSettingItem[];
}

/**
 * 一个插件的设置菜单。
 *
 * 为什么由插件自己声明、而不是框架去猜：真实的功能开关往往不在 plugin.json 的
 * defaults 里（版本监控的发送形态、@全体都存在 data/ 下的另一个文件），
 * 框架读配置根本看不到它们。插件知道自己能调什么，让它自己说。
 */
export interface PluginSettings {
  /** 面板顶部一句话。不写就用 manifest 的 description。 */
  summary?: string;
  /**
   * 这个群的「查询入口」已经关掉了：把这些项从官方指令面板里摘掉。
   *
   * 由插件自己判断——菜单开没开只有它自己知道（存在它自己的数据文件里），
   * 注册方去猜只会猜错。
   */
  menuDisabled?: boolean;
  groups: PluginSettingsGroup[];
}

/** 插件一览：给「设置中心」这类需要俯瞰全局的插件用。 */
export interface PluginSummary {
  /** 插件目录名。config.json 里的配置 key 也是它。 */
  id: string;
  /** 显示名（displayName > plugin > name > 目录名）。 */
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  enabled: boolean;
  /** **合并后**的配置（plugin.json 的 defaults + config.json 的用户配置）。 */
  config: Record<string, unknown>;
  /** plugin.json 里声明的默认值，用来分辨「插件认得的项」和「用户自己加的项」。 */
  defaults: Record<string, unknown>;
  /**
   * 插件自己声明的配置项说明（plugin_config_schema）。
   *
   * 有了它，设置中心才能把 `prerelease` 渲染成「测试版：开」再附一句说明；
   * 没有就退回原始键名，功能不丢，只是不好读。
   */
  schema?: PluginConfigSchema;
}

export interface SetPluginConfigResult {
  ok: boolean;
  error?: string;
  /** 是否已重载生效。false = 只写了盘，等下次启动才生效。 */
  reloaded?: boolean;
}

/**
 * 框架的插件注册表。
 *
 * 单独定义而不是让这里去 import core —— core 已经 import 了本文件，
 * 反向依赖会成环。core 在造 ctx 时把自己的实现塞进来。
 */
export interface PluginRegistry {
  list(): PluginSummary[];
  get(id: string): Record<string, unknown> | undefined;
  set(id: string, patch: Record<string, unknown>): Promise<SetPluginConfigResult>;
  /** 启用 / 停用某个插件。立即生效，同时写回 config.json。 */
  setEnabled(id: string, enabled: boolean): Promise<SetPluginConfigResult>;
  /** 实时问某个插件要它的设置菜单。传了 groupId 才能按群返回当前状态。 */
  settings(id: string, groupId?: string): Promise<PluginSettings | undefined>;
  /** 把一条指令当成用户发的消息交给某个插件。 */
  run(id: string, msg: UnifiedMessage): Promise<boolean>;
}

/** 插件拿到的上下文。 */
export interface PluginContext {
  /** 只检查该群官方机器人成员关系，不依赖 QQ 号/网关是否在线。 */
  isGroupActive(groupIdOrOpenid: string): Promise<boolean>;
  /** 插件自己的名字，用于日志前缀。 */
  readonly name: string;
  /** 插件专属 logger，前缀自动带插件名。 */
  readonly logger: Logger;
  /**
   * 发一条群消息。
   *
   * 只给群号，不给 openid——查映射是框架的事。
   * 群号还没配过对时会返回 ok:false 并带上原因，不会瞎猜。
   */
  sendToGroup(groupId: string, text: string): Promise<SendAck>;
  /**
   * 发一条**带按钮**的群消息。
   *
   * 按钮是官方机器人独有的能力，真实账号那条腿挂不上去。
   * 所以这里**不做降级**：官方腿不可用就直接失败，
   * 而不是偷偷发一条没有按钮的普通消息（那样调用方会以为按钮生效了）。
   *
   * 用户点按钮后，框架会分发 `interaction` 事件，
   * 插件在 `plugin_oninteraction` 里接收，用 `interaction.resolved.buttonData` 区分是哪个按钮。
   */
  sendToGroupWithKeyboard(
    groupId: string,
    text: string,
    keyboard: Keyboard,
    reply?: ReplyContext
  ): Promise<SendAck>;
  /**
   * 发一条 **Markdown**（可同时带按钮）的群消息。
   *
   * 和 `sendToGroupWithKeyboard` 一样只走官方腿、不做降级：真实账号发不了
   * `msg_type=2`，硬降级成纯文本会让调用方以为排版生效了。
   *
   * 官方规定 `msg_type` 是单选，但 `keyboard` 与 `msg_type=2` 可以并存，
   * 所以「富文本 + 按钮」是能发出来的——这也是发版本公告这类消息的正确形态。
   *
   * 正文支持的语法以官方「Markdown 消息」页为准：标题、粗体/斜体/删除线、
   * 链接、图片（`![文字 #宽px #高px](url)`，尺寸可省，图片须公网可访问）、
   * 有序/无序/嵌套列表、块引用、`***` 分割线。**不支持表格**。
   */
  sendToGroupMarkdown(
    groupId: string,
    markdown: string,
    keyboard?: Keyboard,
    reply?: ReplyContext
  ): Promise<SendAck>;
  /**
   * 用 Markdown（可带按钮）回复刚才那条消息。
   *
   * 与 `sendToGroupMarkdown` 的区别只有一个：带上原消息的 msg_id 走**被动回复**。
   * 群主关掉「机器人主动在群聊内发言」的群里，主动消息会被平台拦（40034105），
   * 而被动回复照样能发——这类群里只能用它。
   */
  replyMarkdown(msg: UnifiedMessage, markdown: string, keyboard?: Keyboard): Promise<SendAck>;
  /**
   * 用**纯文本 + 按钮**回复刚才那条消息（被动回复）。
   *
   * 和 `replyMarkdown` 是同一个道理，区别只在消息形态：Markdown 被平台拒绝时
   * 这是唯一还能把按钮带出去的退路。之前只有主动版的 `sendToGroupWithKeyboard`，
   * 于是「主动消息被关」的群里降级路径必然失败，调用方只能干看着。
   */
  replyWithKeyboard(msg: UnifiedMessage, text: string, keyboard: Keyboard): Promise<SendAck>;
  /**
   * 这个群的官方主动消息现在是什么状态：`blocked` / `ok` / `unknown`。
   *
   * 群主关掉「机器人主动在群聊内发言」之后，不带 `msg_id` 的群消息一律被拒，
   * 只有被动回复能发出去。平台没有查询接口，这个状态是框架撞到错误后记下来的，
   * 之后一旦有主动消息成功就转成 `ok`。
   *
   * **`unknown` 不等于 `ok`**：刚启动时还没发过主动消息，谁也不知道开关开没开。
   * 插件拿它决定「要不要提醒群主」，把 unknown 当成正常会让提示彻底不出现。
   */
  officialProactiveState(groupId: string): 'blocked' | 'ok' | 'unknown';
  /**
   * 用互动事件（按钮点击）的 `event_id` 往群里发一条消息。
   *
   * 为什么需要它：`ackInteraction` 只能回一个 `{code:0}`，**带不了文字**——
   * 插件往 `plugin_oninteraction` 里返回字符串，用户那边什么也看不到。
   * 想让点击有反应，就得用这个 event_id 走被动回复再发一条。
   *
   * 只走官方通道：真实账号不认识 event_id。
   */
  replyByEvent(groupId: string, eventId: string, text: string): Promise<SendAck>;
  /**
   * 用官方通道发一条**主动**消息（不带 `msg_id`）。
   *
   * 和 `reply` 的唯一区别就是没有 `msg_id`：平台按主动消息处理，受「允许主动
   * 发送消息」开关约束。要验证那个开关有没有开，只能用这条——带 `msg_id`
   * 的回复走被动窗口，永远测不出真相。
   *
   * 没有 openid 映射的群一个请求都不发，直接返回失败。
   */
  sendGroupProactive(groupId: string, text: string): Promise<SendAck>;
  /**
   * 这个人在本插件眼里是什么身份：`member` / `admin` / `owner` / `botAdmin`。
   *
   * 机器人管理员来自配置文件（`config.admin.qqs|openids`），优先级最高；
   * 其余看消息自带的 `role`。**不要在插件里另写一套判据**——两套必然跑偏。
   */
  userLevel(msg: UnifiedMessage): PluginNeed;
  /** 够不够 `need` 这一档。传 `msg` 而不是 userId：官方侧只有 openid。 */
  allowAtLeast(msg: UnifiedMessage, need?: PluginNeed): boolean;
  /**
   * 注册 / 整份替换官方「指令面板」——用户在输入框敲 `/` 时弹出的那个列表。
   *
   * 官方硬限制：**一个机器人最多 20 个面板、一个面板最多 20 个元素、
   * name ≤14 字符（约 7 个汉字）**。`name` 就是「点一下填进输入框的那句话」，
   * 所以它必须是一条真能跑的指令，不能写成给人看的标题，否则点下去只会
   * 往输入框里塞一句机器人不认识的废话。
   *
   * 传 `panelId` 就整份替换，不传就新建。
   */
  syncCommandPanel(input: {
    panelId?: string;
    items: CommandPanelItem[];
    remark?: string;
    scope?: 'group' | 'c2c' | 'channel' | 'dm';
    targetType?: 'all' | 'specific';
    groupOpenids?: string[];
  }): Promise<{ ok: boolean; panelId?: string; error?: string; skipped?: string[] }>;
  /** 群号 → 官方 openid；未显式确认绑定时返回 undefined。 */
  groupOpenid(groupId: string): string | undefined;
  /** 列出已有的指令面板（调试与「已注册」回执用）。 */
  listCommandPanels(scope?: 'group' | 'c2c' | 'channel' | 'dm'): Promise<
    Array<{
      panel_id: string;
      scope?: string;
      target_type?: string;
      panel?: { items?: CommandPanelItem[]; remark?: string };
    }>
  >;
  /** 删掉一个指令面板。 */
  deleteCommandPanel(panelId: string): Promise<{ ok: boolean; error?: string }>;
  /**
   * 回复刚才那条消息所在的群/人。
   *
   * 群消息由 dispatcher 按绑定状态与发送策略选路，私聊走真实账号——
   * 私聊没有官方那条路（官方要求对方先说过话，且只认 openid）。
   */
  reply(msg: UnifiedMessage, text: string): Promise<SendAck>;
  /**
   * 主动给某个 QQ 号发私聊。
   *
   * 用的是真实账号，不需要 openid，也不要求对方先开口，
   * 所以「给管理员发告警」「给申请者发通知」这类主动通知走它最稳。
   */
  sendPrivate(userId: string, text: string): Promise<SendAck>;

  /**
   * 撤回一条**单聊**消息。传 QQ 号，不传 openid。
   *
   * 官方侧只能撤自己发的。与群消息撤回不同，这里必须知道跟谁的单聊
   * ——所以必须先由可信操作者核对 QQ 号与 openid，并显式写入用户绑定。
   */
  deletePrivateMessage(userId: string, messageId: string): Promise<SendAck>;

  /**
   * 查官方侧的**群信息**（群名、成员数、群分类）。
   *
   * 与 `getGroupInfo(groupId)` 的区别：那个走 OneBot、字段多但要求在线；
   * 这个走官方、只有 6 个字段，**OneBot 掉线时也能用**。
   * 主要用途是让日志不出现 `C647DE8F888E91E0...` 这种认不出的 openid。
   */
  getOfficialGroupInfo(groupId: string): Promise<OfficialGroupInfo | undefined>;

  /**
   * 查官方侧的**用户信息**（昵称、头像、是否允许主动私聊）。
   *
   * `allowProactiveMsg` 是 OneBot 拿不到的信息：官方单聊受被动回复窗口限制，
   * 窗口外想主动发，这个字段必须为 true。
   */
  getOfficialUserInfo(userId: string): Promise<OfficialUserInfo | undefined>;

  /**
   * 往群里发一条富媒体（图片/视频/语音/文件）。
   *
   * `url` 必须是**公网可访问**的地址，平台自己去下载。所以「转发群友发的图」
   * 直接把消息段里的 url 传进来就行——两条腿拿到的都是腾讯 CDN 的链接。
   *
   * `fileType`：1 图片（软限 20MB）、2 视频 mp4（30MB）、3 语音 silk（20MB）、
   * 4 文件（200MB）。超过软限平台会自动降级成文件卡片，不会失败但样子变了。
   *
   * 群查不到 openid 时直接失败；上传失败也失败。不会发出半条。
   */
  sendGroupMedia(groupId: string, url: string, fileType?: MediaFileType): Promise<SendAck>;

  /**
   * 往单聊发一条富媒体。传 QQ 号，框架内部查 openid。
   *
   * 单聊受被动回复窗口限制：窗口外主动发需要对方 `allowProactiveMsg` 为 true
   * （可用 `getOfficialUserInfo` 先查）。窗口内（对方刚说过话）不受限。
   */
  sendPrivateMedia(userId: string, url: string, fileType?: MediaFileType): Promise<SendAck>;

  /**
   * 查机器人在某个群里的状态。
   *
   * **要判断群档位（能不能收到全部消息）就该用这个**，不要用「发一条消息看
   * 有没有回音」那套探针：探针要发消息、要等、还可能被当成垃圾消息，
   * 而这个一次 GET 就给确定答案。
   *
   * 实测返回（测试群）：`recvMsgSetting:'all'`、`memberRole:'admin'`、
   * `allowProactiveMsg:true`。
   *
   * `memberRole` 尤其重要：入群申请事件和审批接口**都要求机器人是管理员**，
   * 在这之前没有任何办法查这件事，只能靠「申请收不到」去反推。
   *
   * 注意 L3（完全收不到事件）在这里看不出来——接口只会返回 all /
   * only_mention / mention_and_context 三种，L3 仍只能靠「发了没反应」判断。
   */
  getBotState(groupId: string): Promise<BotState | undefined>;

  /**
   * 拉取待审批的入群申请（官方腿）。
   *
   * **要求机器人是群管理员**，否则平台直接拒。分页用返回的 `nextCursor`，
   * 空串表示到底。一次最多 50 条，接口限 30 QPM。
   *
   * 这些申请人只有 openid 没有 QQ 号，要反查用 `resolveUser()`；
   * 但从没发过言的人查不到，这是正常的。
   */
  listJoinRequests(
    groupId: string,
    cursor?: string,
    limit?: number
  ): Promise<{ list: JoinRequest[]; nextCursor: string } | undefined>;

  /**
   * 审批一条入群申请（官方腿）。
   *
   * `joinRequestId` 一定要传：同一个人可能重复申请，只凭 openid 无法确定批哪一条。
   * `approve:false` 时可带 `rejectReason`，`addToBlacklist` 会顺手拉黑
   * （拉黑后此人不能再申请，慎用）。
   *
   * 与 OneBot 的 `setGroupAddRequest` 是**两套**：那边用 flag，这边用 joinRequestId，
   * 按 `req.origin` 分派，不要混用。
   */
  approveJoinRequest(
    groupId: string,
    memberOpenid: string,
    opts: {
      approve: boolean;
      joinRequestId?: string;
      rejectReason?: string;
      addToBlacklist?: boolean;
    }
  ): Promise<SendAck>;

  /** 读映射，插件可以据此判断某个群能不能发。 */
  resolveGroup(groupId: string): { groupOpenid: string; capability: string } | undefined;

  /**
   * 由群 openid 反查群号。
   *
   * 为什么需要反向：按钮回调（`INTERACTION_CREATE`）里**只有 `groupOpenid`，
   * 没有群号**，而所有发送方法要的都是群号。没有这层反查，多级菜单点完
   * 就回不了话。查不到（群尚未显式确认绑定）返回 undefined，不要猜。
   */
  resolveGroupByOpenid(
    groupOpenid: string
  ): { groupId: string; capability: string } | undefined;

  /**
   * 群号 → 官方群 openid。
   *
   * 回调按钮（`action.type=1`）在只跑 WebSocket、没配 HTTP 回调地址的机器人上
   * 一点就报「请求第三方失败」，所以菜单改成了「指令型」按钮：点一下等于发
   * 一条 `@机器人 版本 正式版`。插件收到的是普通消息，要把它送回原来的菜单
   * 逻辑，而那条路要用 openid 定位群，所以这里给个反查。
   */
  groupOpenidOf(groupId: string): string | undefined;

  /**
   * 反查一个用户标识：QQ 号和 openid 都能传，两边都试。
   *
   * 为什么需要它：OneBot 那条腿可能长时间不在线（腾讯判验证失效下线），
   * 这期间插件只拿得到 openid、拿不到 QQ 号。插件若把用户标识写进配置
   * （黑名单、管理员白名单），离线时存的是 openid、在线时比对的是 QQ 号，
   * 两边永远对不上。所以比对前先过这一层，把两种标识都补齐。
   *
   * 两个字段都可能为空：完全陌生的标识返回 undefined。
   */
  resolveUser(idOrOpenid: string): { userId?: string; userOpenid?: string } | undefined;
  /** 插件自己的配置（plugin.json 里声明的 defaults 与用户覆盖合并后）。 */
  readonly config: Record<string, unknown>;
  /**
   * 列出所有已加载的插件。
   *
   * 给「设置中心」这类要看全局的插件用。业务插件别拿它做分发决策——
   * 插件之间不该互相耦合。
   */
  listPlugins(): PluginSummary[];

  /** 读某个插件**合并后**的配置。 */
  getPluginConfig(id: string): Record<string, unknown> | undefined;

  /**
   * 改某个插件的配置，并让它立刻生效。
   *
   * 写回 config.json 的 `plugin.config[<id>]`，然后只重载那一个插件：
   * 不动其他插件、不断两条通道的连接。写盘成功但重载失败时返回
   * `ok:true, reloaded:false`——改动已存，重启后会生效。
   */
  setPluginConfig(id: string, patch: Record<string, unknown>): Promise<SetPluginConfigResult>;
  /**
   * 启用 / 停用某个插件。
   *
   * 停用后它的消息处理、事件处理、定时任务全部不再执行，但模块仍留在
   * 内存里——再启用时不必重新加载，插件自己的内存状态（冷却表、计数）
   * 也还在。改动会写回 config.json，重启后依然有效。
   */
  setPluginEnabled(id: string, enabled: boolean): Promise<SetPluginConfigResult>;

  /**
   * 问某个插件要它的「设置菜单」。
   *
   * 传 groupId 是为了让插件能按群返回当前状态（版本监控的形态是每个群一份），
   * 不传就得到一份不带 active 的静态清单。
   */
  getPluginSettings(id: string, groupId?: string): Promise<PluginSettings | undefined>;

  /**
   * 把一条指令交给某个插件处理，等于替用户在群里发了一遍。
   *
   * 只在做「设置中心」这类聚合界面时用。业务插件不要互相调 —— 那会绕开
   * 消息分发顺序，出问题极难查。
   */
  runPluginCommand(id: string, msg: UnifiedMessage): Promise<boolean>;


  // ── 账号级动作 ──────────────────────────────────────────
  // 官方机器人没有这些接口，只能由接收端那个真实 QQ 账号执行。
  // 插件只描述「做什么」，协议参数由框架翻译，所以这里全是业务口径。

  /** 处理一条申请（入群邀请 / 入群申请 / 好友申请）。flag 必须原样带回。 */
  handleRequest(kind: RequestKind, flag: string, approve: boolean, reason?: string): Promise<ApproveResult>;
  /** 踢人。 */
  kickMember(groupId: string, userId: string, rejectAddRequest?: boolean): Promise<ApproveResult>;
  /**
   * 群管动作的统一入口：撤回 / 禁言 / 踢人。
   *
   * 为什么不复用下面的 kickMember / banMember：那两个是「账号动作」，
   * 只认 QQ 号，等于只能走真实账号。而官方机器人在群管理员身份下
   * 同样能禁言、踢人、撤回——这里按「真实账号优先，官方兜底」自动选路，
   * 插件只描述要做什么，不判断该走哪条腿。
   */
  readonly moderation: Moderation;
  /** 禁言。durationSec 传 0 解除；不传 userId 则全群。 */
  banMember(groupId: string, userId: string | undefined, durationSec: number): Promise<ApproveResult>;
  /** 退群。dismiss=true 为解散（仅群主）。 */
  leaveGroup(groupId: string, dismiss?: boolean): Promise<ApproveResult>;
  /** 查机器人所在的群列表。 */
  listGroups(): Promise<Array<{ groupId: string; groupName: string }>>;
  /**
   * 查单个群的信息，重点是人数。
   *
   * 自动审核要靠它判断群是否已满；没有这个方法，插件只能拿「未知」放行，
   * 上限就是摆设。
   */
  getGroupInfo(groupId: string): Promise<{ groupName: string; memberCount?: number } | undefined>;

  /**
   * 查群成员全量列表。
   *
   * 拿到的 userId 是**真实 QQ 号**——这是官方 API 给不了的：官方全线用 openid，
   * 且没有任何把 openid 换回 QQ 号的接口。所以凡是要「按 QQ 号认人」的业务
   * （白名单、活跃统计、@ 指定人、审核记录对账）都只能靠这个。
   *
   * 群号不存在或没权限时返回空数组，不抛异常。
   */
  getGroupMemberList(groupId: string): Promise<GroupMember[]>;

  /**
   * 查单个成员。人不在群里返回 undefined。
   * 比拉全量再找快得多，但只有确定要查某一个人才用它。
   */
  getGroupMemberInfo(groupId: string, userId: string): Promise<GroupMember | undefined>;

  /**
   * 查**队列里积压的**入群申请 / 邀请。
   *
   * 和 `request` 事件的分工：
   * - 事件只在发生那一刻推一次，框架当时没在线就永远收不到了；
   * - 这个接口去服务端把队列捞一遍，重启期间漏掉的也能补上。
   *
   * 两者都要用：事件负责实时响应，这个负责兜底补漏。
   *
   * 返回 `{ok:false}` 表示**这次查询失败了**，不等于"没人申请"——
   * 自动审核别把查询失败当成队列已清空，那样正好会在网络抖动时漏审。
   */
  getPendingRequests(): Promise<PendingRequestsResult>;

  /**
   * 处理一条申请（同意 / 拒绝）。
   *
   * `flag` 必须是 getPendingRequests 或 request 事件给的**原值**，
   * 服务端签发、自己拼会失败。`subType` 也要和 flag 第 5 段一致
   * （1 = 加群，2 = 邀请），不一致服务端直接拒这个调用。
   */
  setGroupAddRequest(
    flag: string,
    subType: 'add' | 'invite',
    approve: boolean,
    reason?: string
  ): Promise<{ ok: boolean; error?: string }>;

  /**
   * 取群公告。
   *
   * 返回的 `text` 已经解码过 HTML 实体——协议端给的是 `{text: "..."}` 对象，
   * 里面混着 `&nbsp;` 和 `&#10;`，不处理就是一堆乱字符。
   *
   * 按发布时间倒序排（最新在前）。没有公告或查询失败返回空数组。
   */
  getGroupNotice(groupId: string): Promise<GroupNotice[]>;

  // ── 群文件 ──────────────────────────────────────────
  // 官方机器人没有群文件接口，这两条也只能走 OneBot 那条真实账号线。

  /**
   * 查群文件根目录。
   *
   * 返回的 `files` 和 `folders` 是**两个独立的数组**，不要指望一个数组里带类型标记：
   * 文件和文件夹的字段本来就不同（文件夹有 totalFileCount，文件有 busid）。
   *
   * **这是慢接口**：空群 90ms，14 个文件 128ms，364 个文件 / 5.1GB 实测 3655ms，
   * 647 个文件 / 6.9GB 实测 6261ms。插件里别在消息回调的同步路径上等它，
   * 否则一条「查下群里有什么文件」的指令会让整个群卡住几秒。
   *
   * `{ok:false}` 表示查询失败，不等于目录为空——空目录是 `{ok:true, files:[], folders:[]}`。
   */
  getGroupRootFiles(groupId: string): Promise<GroupFilesResult>;

  /**
   * 查群文件某个文件夹的内容。
   *
   * `folderId` 必须是 getGroupRootFiles / 本方法返回的**原值**（形如
   * `/14985086-d7c0-4b96-9c25-d0e77700b0bc`，前导斜杠不能省）。
   * 返回结构和根目录一致：同样是 files / folders 两个数组。
   *
   * 注意：传一个不存在的 folderId 不会报错，而是回空列表——
   * 「空文件夹」和「ID 写错」从返回值上分不出来。
   */
  getGroupFilesByFolder(groupId: string, folderId: string): Promise<GroupFilesResult>;

  /**
   * 按消息 ID 查一条消息。
   *
   * 实时事件里自带完整消息体，但插件从自己的存储里翻出来的旧 id 只剩一个数字，
   * 要靠它还原原文、发送者、时间。实测 0–1ms。
   *
   * `text` 已经抽成纯文本（图片等媒体段留占位标记，和实时消息同一套抽取规则）；
   * 要取图片 url 或引用回复就用 `segments`。
   *
   * 查不到返回 undefined（id 不存在或已过期），不抛异常。
   */
  getMsg(messageId: string | number): Promise<FetchedMessage | undefined>;
  /**
   * 拉群历史消息（最近 N 条）。
   *
   * 返回结构和 `getMsg()` 完全一致，所以两者可以互换使用。
   * **不支持往前翻页**——只能拿最近 `count` 条；要更早的得靠 `message_seq` 逐条 `getMsg`。
   * 实测 93ms。
   */
  getGroupMsgHistory(groupId: string, count?: number): Promise<FetchedMessage[]>;

  /**
   * 群精华消息列表。
   *
   * 实测某群 34 条 / 596ms——偏慢，因为它把每条精华的完整消息体都取回来了。
   * 别在消息回调的同步路径上等它。
   *
   * `text` 已归一化（媒体段留占位符）；要原样就取 `segments`。
   */
  getEssenceMsgList(groupId: string): Promise<EssenceMsg[]>;

  /**
   * 查「被忽略」的入群申请。
   *
   * 这些申请在 QQ 客户端被点了「忽略」，**不在待审队列、也不能直接批准**。
   * 所以返回值里故意没有 `flag`——没有 flag 就调不了审批，只能让申请人重新申请。
   * 用它是「知道有哪些人被忽略了」，不是「把它们批了」。实测 117ms。
   */
  getIgnoredAddRequests(): Promise<IgnoredAddRequest[]>;

  /**
   * 群详情扩展：比 `getGroupInfo()` 多出建群时间、群等级、群简介、群备忘录、全员禁言状态。
   *
   * `groupMemo` 可能是很长的整段公告，别直接往群消息里贴。实测 1ms（本地缓存）。
   */
  getGroupInfoEx(groupId: string): Promise<GroupInfoEx | undefined>;

  // ============ 元信息与自我认知 ============

  /**
   * 机器人自己的 QQ 号与昵称。实测 0ms（本地缓存）。
   * 做自激检测时用它，别依赖配置里的 selfId——那个字段可以是空的。
   */
  getLoginInfo(): Promise<LoginInfo | undefined>;

  /**
   * 协议端运行状态。`online:true` 但 `good:false` 是真实存在的中间态。
   * `uptimeSec` 能看出协议端有没有刚重启过（内存态全丢）。实测 0ms。
   */
  getStatus(): Promise<ProtocolStatus | undefined>;

  /** 协议端名称与版本。排查「这个 action 不支持」时先看它。实测 0ms。 */
  getVersionInfo(): Promise<VersionInfo | undefined>;

  /**
   * 把更新日志渲染成一张整页长图（PNG 字节）。
   *
   * 内部三步：**只保留中文段** → markdown 转 HTML → 无头 Chrome 整页截图。
   *
   * 为什么由框架提供而不是插件自己拼：markdown 解析、转义、分页样式、整页截图
   * 这几件事跟具体插件无关，任何要发长文的插件都需要。插件只给数据。
   *
   * 注意：
   * - 用的是**本机已装的 Chrome/Edge**，没有引入 puppeteer 之类依赖。
   * - 一次渲染约 1–1.5 秒（含冷启动 profile），串行执行，别并发调。
   * - 页面高度不设上限，日志多长图就多长。太长的图在 QQ 里会被压缩，
   *   需要分页时把 `paging` 分开传、调多次。
   *
   * @returns PNG 字节；找不到浏览器或渲染失败返回 `undefined`
   */
  renderReleaseCardPng(
    data: ReleaseCardData,
    paging?: CardPaging,
    opts?: RenderOptions
  ): Promise<Buffer | undefined>;

  /**
   * 把一段 HTML 渲染成整页长图。给需要在框架里自己排版面的插件用。
   *
   * 同样走本机 Chrome/Edge + CDP 整页截图，返回 PNG 字节。
   */
  renderHtmlToPng(html: string, opts?: RenderOptions): Promise<Buffer | undefined>;

  /**
   * 把**本地图片字节**发到群里（分片上传 + 发消息，一个调用做完）。
   *
   * 与 `sendGroupMedia` 的区别：那个收公网 URL，这个收字节。渲染出来的图没有
   * 公网地址，只能走这条。
   *
   * 内部按官方四步走：`upload_prepare` → 逐片 PUT → `upload_part_finish` →
   * 合并拿 `file_info` → `msg_type=7` 发送。
   *
   * **查不到 openid 时一个请求都不发**，直接返回失败——和 `sendGroup` 同一条底线。
   * 配额不足时也不会白传一次文件（先查配额再上传）。
   *
   * @param fileName 文件名，影响平台侧展示与类型判断
   * @param keyboard 群消息可以挂按钮，用户点了会推 INTERACTION_CREATE
   */
  sendGroupImage(
    groupId: string,
    data: Uint8Array,
    fileName: string,
    keyboard?: Keyboard
  ): Promise<SendAck>;

  /**
   * 账号层最近一次失败的调用；没有失败过则为 null。
   *
   * 为什么需要它：`getGroupMemberList` 这类方法失败时返回 `[]`，`getGroupInfo`
   * 失败时返回 `undefined`——和「群里真的没人」「这个群真的没数据」在返回值上
   * 一模一样。想区分，就在拿到空结果后问一句这里。
   *
   * 注意它是**全局单槽**，不是按方法分开的：只要有任何一次调用失败就会被覆盖。
   * 所以只在发现空结果时立刻查，别在循环末尾统一查。
   */
  getLastError(): { action: string; label: string; error: string; at: number } | null;

  /** 清掉失败记录。轮询类插件在每轮开始时清一次，就能判断本轮有没有踩到错。 */
  clearLastError(): void;

  /** 协议端能不能发图片。`ok:false` 是「没问出来」，不等于「不能发」。 */
  /**
   * 这个群能不能发按钮。
   *
   * 按钮是官方机器人独有的能力：没有已确认的 openid 绑定或者 L3 档
   * （官方侧收不到任何事件，点了也不会有回调）都算不能。
   * 插件据此决定是画按钮，还是发一份「照着发这句」的文字清单 ——
   * 后者让真实账号那条腿（OneBot）也能用同一套功能。
   */
  canSendKeyboard(groupId: string): boolean;

  canSendImage(): Promise<CanSendResult>;
  /** 协议端能不能发语音。语义同上。 */
  canSendRecord(): Promise<CanSendResult>;

  // ============ 社交资料 ============

  /** 好友列表。展示名优先用 `remark`（用户自己起的备注），没有才退回 nickname。 */
  getFriendList(): Promise<FriendProfile[]>;

  /**
   * 陌生人详细资料（字段最全的用户接口，含 QID 与注册时间）。
   * **慢接口**（要打服务端），别在消息回调里对每条消息都调。
   */
  getStrangerInfo(userId: string, noCache?: boolean): Promise<StrangerProfile | undefined>;

  /** 点赞资料：总赞数 + 最近点赞的人。`userId` 省略时查自己。 */
  getProfileLike(userId?: string): Promise<ProfileLike | undefined>;

  /** 最近联系人。`count` 默认 10，钳制到 [1,100]。 */
  getRecentContact(count?: number): Promise<RecentContact[]>;

  /** 单向好友。协议端给的昵称是 base64，这里已解码。 */
  getUnidirectionalFriendList(): Promise<UnidirectionalFriend[]>;

  /** 被协议端判定为可疑、拦下的好友申请。 */
  getDoubtFriendsAddRequest(): Promise<DoubtFriendRequest[]>;

  // ============ 消息操作（走真实账号这条腿）============
  //
  // 与官方腿（sendToGroup）的区别：这条不需要 group_openid、不需要映射、
  // 不受官方发送配额限制，代价是以普通群成员身份发言。
  // 官方腿哑火时，这是唯一还能把话发出去的通道。

  /**
   * 用真实账号发群消息。这是双路里「稳的那条腿」。
   * @param message 文本，或 OneBot 消息段数组（可发图片/AT/表情）
   */
  sendGroupMsg(groupId: string, message: string | unknown[]): Promise<SendMsgResult>;

  /** 用真实账号发私聊（收 QQ 号，不是 openid）。 */
  sendMsg(userId: string, message: string | unknown[]): Promise<SendMsgResult>;

  /** 用真实账号撤回消息。时限通常 2 分钟。 */
  deleteMsg(messageId: string | number): Promise<SendMsgResult>;

  /**
   * 展开合并转发消息。
   * `id` 是 **forward 段的 id**（从 `raw.message` 里 type==='forward' 那段取），不是消息 ID。
   */
  getForwardMsg(id: string): Promise<ForwardNode[]>;

  /** 给好友资料卡点赞。`times` 硬上限 10（QQ 每天就这么多次）。 */
  sendLike(userId: string, times?: number): Promise<SendMsgResult>;

  /** 私聊历史消息。返回结构与群聊历史一致，插件可共用一套处理代码。 */
  getFriendMsgHistory(userId: string, count?: number): Promise<FetchedMessage[]>;

  // ============ 群管理（补充）============

  /** 全员禁言开关。管理员/群主才能调。 */
  setGroupWholeBan(groupId: string, enable: boolean): Promise<ApproveResult>;

  /** 设置/取消群管理员。 */
  setGroupAdmin(groupId: string, userId: string, enable: boolean): Promise<ApproveResult>;

  /** 群匿名聊天开关。 */
  setGroupAnonymous(groupId: string, enable: boolean): Promise<ApproveResult>;

  /**
   * 禁言一个**匿名**发言者。
   * 匿名消息的 `user_id` 是统一占位号（80000000），拿它禁言打不动任何人。
   * 必须用消息里的 `anonymous.flag`——从 `raw.anonymous.flag` 取。
   */
  setGroupAnonymousBan(
    groupId: string,
    anonymousFlag: string,
    durationSec: number
  ): Promise<ApproveResult>;

  /** 改群名。管理员/群主才能调。 */
  setGroupName(groupId: string, name: string): Promise<ApproveResult>;

  /**
   * 给成员设专属头衔。`durationSec` 传 -1 永久；空 title 是取消头衔。
   * 只有群主能给别人设，管理员只能给自己设。
   */
  setGroupSpecialTitle(
    groupId: string,
    userId: string,
    title: string,
    durationSec?: number
  ): Promise<ApproveResult>;

  /** 设置群名片。 */
  setGroupCard(groupId: string, userId: string, card: string): Promise<ApproveResult>;

  // ============ 群数据 ============

  /**
   * 群荣誉（龙王、群聊之火、快乐源泉等）。
   * 小群全部为空——`currentTalkative` 是 undefined、各 list 是 []，不是出错。
   */
  getGroupHonorInfo(groupId: string): Promise<GroupHonorInfo | undefined>;

  /**
   * 群文件容量：文件数、上限、已用空间、总空间。
   * 只用 100ms 左右，比 `getGroupRootFiles()`（3 秒级）快得多。
   */
  getGroupFileSystemInfo(groupId: string): Promise<GroupFileSystemInfo | undefined>;

  /** @全体 剩余次数。想 @全体 前先查，否则会被平台拒绝。 */
  getGroupAtAllRemain(groupId: string): Promise<AtAllRemain | undefined>;

  /** 当前被禁言的成员列表。没人被禁言时返回空数组。 */
  getGroupShutList(groupId: string): Promise<GroupShutMember[]>;

  // ============ 媒体与凭据 ============

  /**
   * 取语音文件。
   * **前提：这个语音必须在协议端缓存里**。传一个从没收到过的 file id 会报
   * `record not found in cache`——正确用法是先从消息里拿 file id 再立刻调。
   * 依赖 ffmpeg。
   */
  getRecord(file: string, outFormat?: string): Promise<MediaFileResult>;

  /** 取图片文件。前提同 getRecord：必须在协议端缓存里。 */
  getImage(file: string): Promise<MediaFileResult>;

  /**
   * 取协议端持有的登录凭据（cookie + csrf token）。
   * **敏感数据**：拿到 cookie 等价于拿到这个 QQ 号的登录态。别写日志、别落盘。
   */
  getCredentials(domain?: string): Promise<Credentials | undefined>;

}

/** 插件可声明的生命周期钩子，名字与 kakake 一致，便于移植。 */
import type { PluginSchedule } from './scheduler.ts';

export interface PluginHooks {
  plugin_init?: (ctx: PluginContext) => void | Promise<void>;
  plugin_cleanup?: (ctx: PluginContext) => void | Promise<void>;
  /**
   * 收到一条消息。
   *
   * 返回 true 表示「这条我处理了」，框架不再交给后面的插件；
   * 返回 false 或 undefined 表示不感兴趣，继续往后传。
   */
  plugin_onmessage?: (ctx: PluginContext, msg: UnifiedMessage) => boolean | void | Promise<boolean | void>;
  /** 收到非消息事件（机器人入群等）。 */
  plugin_onevent?: (ctx: PluginContext, event: { type: string; data: unknown }) => void | Promise<void>;
  /**
   * 收到一条申请。
   *
   * 与消息一样允许短路：返回 true 表示「这条申请我处理了」，
   * 后面的插件不再看到它——否则「自动同意」和「自动拒绝」两个插件
   * 会先后对同一条申请下手，第二次调用必然因为 flag 失效而报错。
   */
  plugin_onrequest?: (ctx: PluginContext, req: UnifiedRequest) => boolean | void | Promise<boolean | void>;
  /**
   * 收到一条互动（用户点了消息按钮、用了快捷菜单、给了消息反馈…）。
   *
   * **只有 type=11（按钮）和 type=12（快捷菜单）需要回执**，而回执框架
   * 已经在分发**之前**就发掉了——官方只给 3 秒，等插件处理完一定超时。
   * 所以插件里**不要再回执**，直接处理业务就行。
   *
   * 群聊场景拿不到 QQ 号，只有 `groupMemberOpenid`；
   * 要定位到具体的人得用 `ctx.resolveUser(openid)` 反查映射。
   *
   * 返回 true 表示「这个互动我处理了」，后面的插件不再看到它
   * （同一个 interaction_id 只能回执一次，重复处理没有意义）。
   */
  plugin_oninteraction?: (
    ctx: PluginContext,
    interaction: UnifiedInteraction
  ) => boolean | void | Promise<boolean | void>;

  /** 收到一条通知（进出群、禁言、撤回等）。 */
  plugin_onnotice?: (ctx: PluginContext, notice: UnifiedNotice) => boolean | void | Promise<boolean | void>;

  /**
   * 自报「这个插件有哪些设置」。
   *
   * 设置中心靠它生成按钮；点按钮就是把 `say` 当成用户在群里发的一句话，
   * 交回本插件的 `plugin_onmessage` —— 行为和手打指令完全一致，没有第二套逻辑。
   *
   * `groupId` 是当前群，插件可以据此填 `active`（这个群的形态是图片还是文字）。
   * 返回 undefined 表示「没什么可设的」，设置中心就只显示它的 config。
   *
   * 这个方法会被反复调用（每次打开面板一次），**不要在里面做网络请求**。
   */
  plugin_settings?: (
    ctx: PluginContext,
    groupId?: string
  ) => PluginSettings | undefined | Promise<PluginSettings | undefined>;

  /**
   * 自报「我有哪些配置项、各自什么含义」。
   *
   * 这是一个**静态数组**（模块直接导出即可，不必是函数）：设置面板打开时
   * 框架直接读它，不用回调插件。写法对齐 kakake 的 `plugin_config_schema`，
   * 将来从 kakake 移植插件时，这份声明可以原样搬过来。
   */
  plugin_config_schema?: PluginConfigSchema;
  /**
   * 声明本插件的定时任务（cron 到点由框架调用）。
   *
   * 每 15 秒会被调用一次，**必须是纯计算**：不要在里面发网络请求、
   * 不要读写文件，否则每次对表都付一次 I/O 代价。
   * 表达式是 5 段 cron（分 时 日 月 周）；写错会在日志里报一次并跳过。
   */
  plugin_schedules?(ctx: PluginContext): PluginSchedule[];
}

/** 创建插件上下文。 */
/**
 * 把版本号之类的东西变成安全文件名。
 *
 * 版本号里可能带 `/`（`v1.8.2/hotfix`）、`:`（Windows 非法）、`*`、`?`，直接
 * 拼进路径轻则写失败、重则写到别的目录。这里只留字母数字与 `.-_`，其余替换成
 * 下划线；结果为空时给个兜底名。
 */
function safeFileName(raw: string): string {
  const cleaned = String(raw ?? '')
    .replace(/[^\w.-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 80);
  return cleaned || 'card';
}

export function createContext(opts: {
  groupAllowed?: (groupIdOrOpenid: string) => Promise<boolean>;
  name: string;
  mapping: MappingStore;
  sender: OfficialSender;
  /** 带自动回退的发送入口，插件发消息应该用它而不是直接碰 sender。 */
  dispatcher: MessageDispatcher;
  /** 账号操作端，插件里所有审核/踢人/禁言都靠它落地。 */
  account: OneBotAccount;
  config: Record<string, unknown>;
  /**
   * 全局配置（`config.json` 整份）。
   *
   * 插件要判断「这个人是不是机器人管理员」就得看 `appConfig.admin.qqs` /
   * `admin.openids`——这些不在插件自己的 config 里。不给的话 `userLevel`
   * 只能退回群内身份，机器人管理员会被当成普通成员。
   */
  appConfig?: Record<string, unknown>;
  /** 插件注册表。不给的话 listPlugins 返回空、setPluginConfig 直接失败。 */
  registry?: PluginRegistry;  /** 群管通道。不给时撤回/禁言/踢人一律回「这张上下文没有接群管通道」。 */
  moderation?: Moderation;
  /**
   * 该群最近一条**官方腿**群消息的 msg_id。
   *
   * 同一句 @ 两条腿都会看到：OneBot 副本先到、先跑插件，官方副本随后被双路
   * 去重直接丢掉。可被动回复只认官方 msg_id，锚点一丢就退化成主动消息，
   * 在关掉「机器人主动发言」的群里一律 40034105。所以从 core 那边按群取回来。
   */
  officialAnchorOf?: (groupId: string) => { id: string; senderKey: string; at: number } | undefined;
}): PluginContext {
  const child = logger(opts.name);

  // ─────────────────────── 身份等级 ───────────────────────
  //
  // 四档：群成员 < 群管理 < 群主 < 机器人管理员。
  //
  // 「机器人管理员」只能来自配置文件（`config.admin.qqs` / `admin.openids`），
  // 因为它是**机器人的**管理员，不是群里的身份——群里再怎么升官也当不上。
  // 反过来，`msg.role` 在 OneBot 断线时会被 core 用 admin 名单兜底补成 'admin'
  // （见 `fallbackAdminRole`），所以先查名单能把这两种情况分开，不会把
  // 「因为断线被兜底成管理员」的人误认成群管理。
  const adminCfg = (opts.appConfig?.admin ?? {}) as { qqs?: unknown; openids?: unknown };
  const botAdminQqs = new Set((Array.isArray(adminCfg.qqs) ? adminCfg.qqs : []).map(String));
  const botAdminOpenids = new Set((Array.isArray(adminCfg.openids) ? adminCfg.openids : []).map(String));
  const LEVEL_RANK: Record<PluginNeed, number> = { member: 0, admin: 1, owner: 2, botAdmin: 3 };

  const userLevel = (msg: UnifiedMessage): PluginNeed => {
    const qq = msg?.userId ? String(msg.userId) : '';
    const oid = msg?.userOpenid ? String(msg.userOpenid) : '';
    if ((qq && botAdminQqs.has(qq)) || (oid && botAdminOpenids.has(oid))) return 'botAdmin';
    const role = (msg as unknown as { role?: string })?.role;
    if (role === 'owner') return 'owner';
    if (role === 'admin') return 'admin';
    return 'member';
  };

  const allowAtLeast = (msg: UnifiedMessage, need: PluginNeed = 'member') =>
    LEVEL_RANK[userLevel(msg)] >= (LEVEL_RANK[need] ?? 0);
  // 没注入群管通道时给一个明确的桩，而不是让插件在运行时撞 undefined。
  // 报「没有接通道」比报「Cannot read properties of undefined」有用得多。
  const moderation: Moderation =
    opts.moderation ?? {
      targetOf: (msg) => ({
        groupId: msg.groupId,
        userId: msg.userId,
        userOpenid: msg.userOpenid,
        groupOpenid: msg.groupOpenid,
        messageId: String(msg.id),
        origin: msg.origin,
      }),
      recall: async () => ({ ok: false, via: 'none', error: '这张上下文没有接群管通道' }),
      mute: async () => ({ ok: false, via: 'none', error: '这张上下文没有接群管通道' }),
      kick: async () => ({ ok: false, via: 'none', error: '这张上下文没有接群管通道' }),
    };

  // 下面全部用闭包常量而不是对象字面量的方法。
  //
  // 原因是 this：插件经常把 reply、sendToGroup 单独取出来存进变量，
  // 或者把 ctx 解构掉再用；方法写法一旦离开原对象，this 就是 undefined，
  // 运行期直接崩在「Cannot read properties of undefined」上，
  // 而闭包变量不会有这个问题。
  /**
   * 往群里发一条文本。
   *
   * 两条腿各有取舍，所以按能力从强到弱降级：
   *   ① 有 openid 映射 → 官方机器人（能带按钮、菜单，群里看得到官方身份）
   *   ② 没映射，或官方腿确定失败 → 按发送策略尝试真实账号（没有官方专属能力）
   *   ③ 都失败 → 返回错误，由插件决定怎么处理
   *
   * 群绑定必须由可信操作者核对后通过 confirmMapping 显式确认；
   * 两条通道看到相同消息不会自动建立绑定。全部发送路径仍受群门禁约束。
   */
  /**
   * 往群里发一条文本。
   *
   * 走 `dispatcher`：官方机器人优先，发不出去时回退到真实账号（QQ 号）。
   *
   * 为什么不再「任何失败都回退」：内容违规（消息带 URL、富媒体转存失败、
   * 被安全策略拒）换条通道一样发不出去，回退只会白吃另一条通道的额度，
   * 还把「内容有问题」这个真因伪装成成功。所以只有配额与权限问题才换路：
   *   - 额度耗尽 / 频控 / 被动回复超限 → 官方发不了，QQ 号能发
   *   - 群管理员关了主动消息（40034105）→ 同理
   *   - 群尚未显式确认绑定（无 openid）→ 由 dispatcher 决定是否可用账号通道
   *
   * 其余失败原样返回，由插件决定怎么告诉用户。
   */
  /**
   * 调用方没给 reply 时，看这次发送是不是发生在「处理某条消息」的过程中。
   *
   * 是的话就带上那条消息的 msg_id 走被动回复——群主关掉「机器人主动在群聊内发言」
   * 之后，这是唯一能把消息送进群的路。定时推送这类没有来消息可锚的发送，
   * 作用域里是空的，照旧走主动。
   */
  const autoReply = (groupId: string): ReplyContext | undefined => {
    const m = currentReplyMessage(groupId);
    if (!m) return undefined;
    const fromAdmin = allowAtLeast(m, 'admin');
    return m.origin === 'official' && m.id
      ? { msgId: m.id, fromAdmin }
      : fromAdmin ? { fromAdmin } : undefined;
  };

  const sendToGroup = async (groupId: string, text: string, reply?: ReplyContext): Promise<SendAck> => {
    const r = await opts.dispatcher.sendGroup(String(groupId), text, reply ?? autoReply(String(groupId)));

    if (!r.ok) {
      child.warn(`群 ${groupId} 发送失败`, {
        error: r.error,
        attempted: r.attempts,
        hint: '两条通道都试过了；内容类问题换通道也解决不了，所以可能没回退',
      });
      return { ok: false, error: r.error ?? '发送失败', via: r.via };
    }

    if (r.via === 'onebot') {
      // 群里看到的发送者变了，必须留痕
      child.info(`群 ${groupId} 由真实账号发出（官方通道没发出去）`);
    }
    return { ok: true, messageId: r.messageId, via: r.via };
  };

  const deletePrivateMessage = async (userId: string, messageId: string): Promise<SendAck> => {
    const openid = opts.mapping.userByQq(String(userId))?.user_openid;
    if (!openid) {
      child.warn(`用户 ${userId} 没有 openid 映射，单聊撤回发不出去`, {
        hint: '需要可信操作者核对 QQ 号与 openid 后显式写入用户绑定；聊天不会自动绑定',
      });
      return { ok: false, error: `用户 ${userId} 无 openid 映射` };
    }
    const r = await opts.sender.deletePrivateMessage(openid, messageId);
    if (!r.ok) child.warn(`单聊撤回失败：${r.error}`);
    return { ok: r.ok, error: r.error };
  };

  const getOfficialGroupInfo = async (groupId: string) => {
    const link = opts.mapping.byGroupId(String(groupId));
    if (!link) return undefined;
    return opts.sender.getGroupInfoByOpenid(link.group_openid);
  };

  const getOfficialUserInfo = async (userId: string) => {
    const openid = opts.mapping.userByQq(String(userId))?.user_openid;
    if (!openid) return undefined;
    return opts.sender.getUserInfo(openid);
  };

  const sendGroupMedia = async (
    groupId: string,
    url: string,
    fileType: MediaFileType = 1
  ): Promise<SendAck> => {
    const r = await opts.dispatcher.sendGroupMedia(String(groupId), url, fileType);
    if (!r.ok) {
      child.warn(`群富媒体发送失败：${r.error}`);
      return { ok: false, error: r.error ?? '发送失败' };
    }
    return { ok: true, messageId: r.messageId };
  };

  const sendPrivateMedia = async (
    userId: string,
    url: string,
    fileType: MediaFileType = 1
  ): Promise<SendAck> => {
    const openid = opts.mapping.userByQq(String(userId))?.user_openid;
    if (!openid) {
      child.warn(`用户 ${userId} 没有 openid 映射，单聊富媒体发不出去`);
      return { ok: false, error: `用户 ${userId} 无 openid 映射` };
    }
    const r = await opts.sender.sendPrivateMedia(openid, url, fileType);
    if (!r.ok) {
      child.warn(`单聊富媒体发送失败：${r.error}`);
      return { ok: false, error: r.error ?? '发送失败' };
    }
    return { ok: true, messageId: r.messageId };
  };

  const getBotState = async (groupId: string): Promise<BotState | undefined> => {
    const r = await opts.sender.getBotState(String(groupId));
    if (!r) child.warn(`查群内状态失败：${groupId}（无映射或接口报错）`);
    return r;
  };

  const listJoinRequests = async (
    groupId: string,
    cursor?: string,
    limit?: number
  ): Promise<{ list: JoinRequest[]; nextCursor: string } | undefined> => {
    const r = await opts.sender.listJoinRequests(String(groupId), cursor, limit);
    if (!r) child.warn(`拉取入群申请失败：群 ${groupId}（无映射或接口报错）`);
    return r;
  };

  const approveJoinRequest = async (
    groupId: string,
    memberOpenid: string,
    aopts: {
      approve: boolean;
      joinRequestId?: string;
      rejectReason?: string;
      addToBlacklist?: boolean;
    }
  ): Promise<SendAck> => {
    const r = await opts.sender.approveJoinRequest(String(groupId), memberOpenid, aopts);
    if (!r.ok) {
      child.warn(`审批入群申请失败：${r.error}`);
      return { ok: false, error: r.error ?? '审批失败' };
    }
    return { ok: true };
  };

  const sendToGroupWithKeyboard = async (
    groupId: string,
    text: string,
    keyboard: Keyboard,
    reply?: ReplyContext
  ): Promise<SendAck> => {
    const link = opts.mapping.byGroupId(groupId);
    if (!link) {
      child.warn(`群 ${groupId} 没有 openid 映射，按钮消息发不出去`, {
        hint: '需要可信操作者核对群号与 openid 后显式确认绑定；同文消息不会自动绑定',
      });
      return { ok: false, error: `群 ${groupId} 无映射，无法发送按钮消息` };
    }

    // L3 档的群官方侧收不到任何事件，按钮点不动——提前说清楚
    if (link.capability === 'L3') {
      child.warn(`群 ${groupId} 是 L3 档，按钮点了不会有回调`);
    }

    try {
      const r = await opts.dispatcher.sendGroupWithKeyboard(
        groupId,
        text,
        keyboard,
        reply ?? autoReply(String(groupId))
      );
      if (!r.ok) {
        child.warn(`按钮消息发送失败`, { error: r.error });
        return { ok: false, messageId: r.messageId, error: r.error, via: 'official' };
      }
      return { ok: true, messageId: r.messageId, via: 'official' };
    } catch (e) {
      child.error('按钮消息发送异常', { error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  };

  /**
   * 发 Markdown（可带按钮）。
   *
   * 与 `sendToGroupWithKeyboard` 同样是官方腿独占、不降级：
   * 真实账号那条腿没有 `msg_type=2`，降级成纯文本会静默丢掉全部排版。
   *
   * 映射由 `sender.sendGroupMarkdown` 内部查，这里只做「有没有映射」的
   * 提前拒绝，好让插件拿到一句能看懂的失败原因。
   */
  const sendToGroupMarkdown = async (
    groupId: string,
    markdown: string,
    keyboard?: Keyboard,
    reply?: ReplyContext
  ): Promise<SendAck> => {
    const link = opts.mapping.byGroupId(String(groupId));
    if (!link) {
      child.warn(`群 ${groupId} 没有 openid 映射，Markdown 发不出去`, {
        hint: '需要可信操作者核对群号与 openid 后显式确认绑定；同文消息不会自动绑定',
      });
      return { ok: false, error: `群 ${groupId} 无映射，无法发送 Markdown` };
    }

    // L3 档的群收不到任何事件，按钮点了不会有回调——提前说清楚
    if (link.capability === 'L3' && keyboard) {
      child.warn(`群 ${groupId} 是 L3 档，按钮点了不会有回调`);
    }

    try {
      const r = await opts.dispatcher.sendGroupMarkdown(
        String(groupId),
        markdown,
        keyboard,
        reply ?? autoReply(String(groupId))
      );
      if (!r.ok) {
        child.warn('Markdown 发送失败', { error: r.error });
        return { ok: false, messageId: r.messageId, error: r.error, via: 'official' };
      }
      return { ok: true, messageId: r.messageId, via: 'official' };
    } catch (e) {
      child.error('Markdown 发送异常', { error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  };


  /**
   * 用 Markdown（可带按钮）被动回复刚才那条群消息。
   *
   * 只走官方通道，不做降级：真实账号发不了 markdown，也挂不了按钮。
   * 没映射或没有 msg_id 时直接失败并说明原因，不静默退成主动消息——
   * 那会撞上 40034105，而调用方会以为「按钮没生效」。
   */
  /**
   * 构造被动回复上下文。
   *
   * 官方腿自己的消息直接用它自己的 id；但同一句 @ 常常是 OneBot 副本先到、
   * 先跑插件，官方副本随后被去重丢掉——而被动回复只认官方 msg_id。
   * 这时按群回退到最近一条官方锚点，并要求发送者对得上，避免挂到别人头上。
   */
  const replyCtxOf = (
    msg: UnifiedMessage,
    groupId: string,
    fromAdmin: boolean
  ): ReplyContext | undefined => {
    if (msg.origin === 'official' && msg.id) return { msgId: msg.id, fromAdmin };
    const a = opts.officialAnchorOf?.(groupId);
    if (a && (!a.senderKey || !msg.senderKey || a.senderKey === msg.senderKey)) {
      return { msgId: a.id, fromAdmin };
    }
    return fromAdmin ? { fromAdmin } : undefined;
  };

  const replyMarkdown = async (
    msg: UnifiedMessage,
    markdown: string,
    keyboard?: Keyboard
  ): Promise<SendAck> => {
    const groupId = String(msg.groupId ?? '');
    if (!groupId) {
      return { ok: false, error: '这条消息不在群里，Markdown 只能发群' };
    }
    const link = opts.mapping.byGroupId(groupId);
    if (!link) {
      child.warn(`群 ${groupId} 没有 openid 映射，被动 Markdown 发不出去`);
      return { ok: false, error: `群 ${groupId} 无映射，无法发送 Markdown` };
    }
    const fromAdmin = allowAtLeast(msg, 'admin');
    const rc = replyCtxOf(msg, groupId, fromAdmin);
    try {
      const r = await opts.dispatcher.sendGroupMarkdown(groupId, markdown, keyboard, rc);
      if (!r.ok) {
        child.warn('被动 Markdown 发送失败', { error: r.error });
        return { ok: false, messageId: r.messageId, error: r.error, via: 'official' };
      }
      return { ok: true, messageId: r.messageId, via: 'official' };
    } catch (e) {
      child.error('被动 Markdown 发送异常', { error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  };

  /**
   * 用「纯文本 + 按钮」被动回复刚才那条群消息。
   *
   * 与 `replyMarkdown` 只差消息形态（`msg_type` 不带 markdown）。
   * 存在的理由：主动消息被关的群里，Markdown 卡片一旦被平台拒，
   * 退路也必须是**被动**的，否则整条链路彻底没有出路。
   */
  const replyWithKeyboard = async (
    msg: UnifiedMessage,
    text: string,
    keyboard: Keyboard
  ): Promise<SendAck> => {
    const groupId = String(msg.groupId ?? '');
    if (!groupId) {
      return { ok: false, error: '这条消息不在群里，按钮消息只能发群' };
    }
    const link = opts.mapping.byGroupId(groupId);
    if (!link) {
      child.warn(`群 ${groupId} 没有 openid 映射，被动按钮消息发不出去`);
      return { ok: false, error: `群 ${groupId} 无映射，无法发送按钮消息` };
    }
    const fromAdmin = allowAtLeast(msg, 'admin');
    const rc = replyCtxOf(msg, groupId, fromAdmin);
    try {
      const r = await opts.dispatcher.sendGroupWithKeyboard(groupId, text, keyboard, rc);
      if (!r.ok) {
        child.warn('被动按钮消息发送失败', { error: r.error });
        return { ok: false, messageId: r.messageId, error: r.error, via: 'official' };
      }
      return { ok: true, messageId: r.messageId, via: 'official' };
    } catch (e) {
      child.error('被动按钮消息发送异常', { error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  };

  /**
   * 用按钮点击事件的 event_id 往群里发一条消息。
   *
   * 官方对 `INTERACTION_CREATE` 的回执只收 `{code}`，没有文字字段，
   * 所以「点一下有点反应」只能靠这条：拿 event_id 当被动回复的锚点。
   */
  const replyByEvent = async (
    groupId: string,
    eventId: string,
    text: string
  ): Promise<SendAck> => {
    if (!groupId) return { ok: false, error: '没有群号，event 回复发不出去' };
    if (!eventId) return { ok: false, error: '没有 eventId，event 回复发不出去' };
    const link = opts.mapping.byGroupId(String(groupId));
    if (!link) {
      child.warn(`群 ${groupId} 没有 openid 映射，event 回复发不出去`);
      return { ok: false, error: `群 ${groupId} 无映射` };
    }
    try {
      const r = await opts.dispatcher.sendGroupByEvent(String(groupId), eventId, text);
      if (!r.ok) {
        child.warn('event 被动回复失败', { groupId, error: r.error });
        return { ok: false, messageId: r.messageId, error: r.error, via: 'official' };
      }
      return { ok: true, messageId: r.messageId, via: 'official' };
    } catch (e) {
      child.error('event 被动回复异常', { error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  };

  /**
   * 官方通道发一条主动消息：显式传一个**没有 msgId** 的 ReplyContext。
   *
   * 不能直接用 `sendToGroup`：它会在 reply 为空时套 `autoReply`，把当前这条
   * 群消息的 msg_id 填进去，于是又变回被动回复——测出来的永远是「通」，跟
   * 群主有没有开主动消息开关毫无关系。
   */
  const sendGroupProactive = async (groupId: string, text: string): Promise<SendAck> => {
    if (!groupId) return { ok: false, error: '没有群号，主动消息发不出去' };
    const link = opts.mapping.byGroupId(String(groupId));
    if (!link) {
      child.warn(`群 ${groupId} 没有 openid 映射，主动消息发不出去`);
      return { ok: false, error: `群 ${groupId} 无映射` };
    }
    try {
      const r = await opts.dispatcher.sendGroup(String(groupId), text, { fromAdmin: true });
      if (!r.ok) {
        child.warn('主动消息发送失败', { groupId, error: r.error });
        return { ok: false, error: r.error, via: 'official' };
      }
      return { ok: true, messageId: r.messageId, via: 'official' };
    } catch (e) {
      child.error('主动消息发送异常', { error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  };

  /**
   * 注册 / 整份替换官方指令面板。
   *
   * 只认官方通道：这条腿才有 /v2/panels。没有 openid 映射的群照样能建**全局**
   * 面板（`target_type=all`），因为面板是挂在机器人身上的，不是挂在群上的。
   */
  const syncCommandPanel = async (input: {
    panelId?: string;
    items: CommandPanelItem[];
    remark?: string;
    scope?: 'group' | 'c2c' | 'channel' | 'dm';
    targetType?: 'all' | 'specific';
    groupOpenids?: string[];
  }): Promise<{ ok: boolean; panelId?: string; error?: string; skipped?: string[] }> => {
    const skipped: string[] = [];
    const items: CommandPanelItem[] = [];
    const panelLength = (text: string): number => [...text].reduce((n, ch) => n + (ch.codePointAt(0)! > 127 ? 2 : 1), 0);
    const clipDescription = (text: string): string => {
      let result = '', used = 0;
      for (const ch of text) {
        const width = panelLength(ch);
        if (used + width > 30) break;
        result += ch;
        used += width;
      }
      return result;
    };
    for (const raw of input.items ?? []) {
      const name = String(raw?.name ?? '').trim();
      // 超长的不截断：截断出来是一条半截指令，点了必然发错话。
      // 宁可不注册，也要在回执里说清哪几项被跳过了。
      if (!name || panelLength(name) > 14) {
        if (name) skipped.push(name);
        continue;
      }
      items.push({
        type: raw.type === 'link' ? 'link' : 'command',
        name,
        desc: raw.desc ? clipDescription(String(raw.desc)) : undefined,
        only_admin: raw.only_admin,
        link: raw.link,
      });
      if (items.length >= 20) break;
    }
    if (!items.length) return { ok: false, error: '没有可注册的项（都超长或为空）', skipped };

    if (input.panelId) {
      const r = await opts.sender.updateCommandPanel(input.panelId, items, input.remark);
      return { ok: r.ok, panelId: input.panelId, error: r.error, skipped };
    }
    const r = await opts.sender.createCommandPanel({
      scope: input.scope ?? 'group',
      targetType: input.targetType ?? 'all',
      groupOpenids: input.groupOpenids,
      items,
      remark: input.remark,
    });
    return { ok: r.ok, panelId: r.panelId, error: r.error, skipped };
  };

  const listCommandPanels = async (scope: 'group' | 'c2c' | 'channel' | 'dm' = 'group') => {
    try {
      return await opts.sender.listCommandPanels(scope);
    } catch (e) {
      child.warn('列指令面板失败', { error: (e as Error).message });
      return [];
    }
  };

  const deleteCommandPanel = async (panelId: string) => {
    try {
      return await opts.sender.deleteCommandPanel(panelId);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  };

  /**
   * 回一条消息。
   *
   * 群消息由 dispatcher 按已确认绑定与发送策略选择官方机器人或 OneBot；
   * 私聊没有官方那条路可走（官方要求对方先说过话且只认 openid），
   * 直接用真实账号发 —— 所以私聊反而是最稳的一条通道。
   */
  const reply = async (msg: UnifiedMessage, text: string): Promise<SendAck> => {
    if (msg.kind === 'group' && !msg.groupId) {
      return { ok: false, error: '群消息缺少群号，无法回复，请先确认群映射' };
    }
    if (msg.groupId) {
      // 官方侧的消息带着平台的 msg_id：带上它才是「被动回复」。
      // 不带就退化成主动消息——群主一关「机器人主动在群聊内发言」，
      // 立刻 40034105，而这类群里偏偏只有被动回复能发出去。
      // 官方侧 msg.id 就是平台 msg_id（见 recv/official.ts handleMessage）。
      // 与命令授权使用同一身份等级；配置中的 botAdmin 即使群内 role=member
      // 也保留业务限流豁免。普通成员不会因回复路径而获得管理员身份。
      const fromAdmin = allowAtLeast(msg, 'admin');
      const rc = replyCtxOf(msg, msg.groupId, fromAdmin);
      return sendToGroup(msg.groupId, text, rc);
    }

    // 私聊：必须知道发给谁。userId 在 OneBot 侧就是真实 QQ 号，可直接用。
    if (!msg.userId) {
      return { ok: false, error: '这条消息没有发送者标识，不知道回给谁' };
    }
    try {
      const r = await opts.account.sendPrivate(msg.userId, text);
      return { ok: r.ok, messageId: r.messageId, error: r.ok ? undefined : r.error };
    } catch (e) {
      child.error('私聊发送失败', { error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  };

  const resolveGroup = (groupId: string) => {
    const link = opts.mapping.byGroupId(groupId);
    if (!link) return undefined;
    return { groupOpenid: link.group_openid, capability: link.capability };
  };

  const resolveGroupByOpenid = (groupOpenid: string) => {
    const key = String(groupOpenid ?? '').trim();
    if (!key) return undefined;
    const link = opts.mapping.byOpenid(key);
    if (!link) return undefined;
    return { groupId: link.group_id, capability: link.capability };
  };

  const groupOpenidOf = (groupId: string) => {
    const key = String(groupId ?? '').trim();
    if (!key) return undefined;
    return opts.mapping.byGroupId(key)?.group_openid;
  };

  /**
   * 用户标识反查。先当 QQ 号查，查不到再当 openid 查。
   *
   * 两种标识长度和字符集差得远（QQ 号纯数字 5~12 位，openid 32 位大写十六进制），
   * 但这里不靠格式猜——两种都试一遍更稳，代价只是一次哈希查找。
   */
  const resolveUser = (idOrOpenid: string) => {
    const key = String(idOrOpenid ?? '').trim();
    if (!key) return undefined;
    const byQq = opts.mapping.userByQq(key);
    if (byQq) return { userId: byQq.user_id, userOpenid: byQq.user_openid };
    const byOpenid = opts.mapping.userByOpenid(key);
    if (byOpenid) return { userId: byOpenid.user_id, userOpenid: byOpenid.user_openid };
    return undefined;
  };

  // 账号动作保留 OneBotAccount 的参数语义；全群禁言要显式调用
  // setGroupWholeBan，不能给逐人 set_group_ban 省略 user_id。
  const handleRequest = (
    kind: RequestKind,
    flag: string,
    approve: boolean,
    reason?: string
  ): Promise<ApproveResult> => opts.account.handleRequest(kind, flag, approve, reason);

  const kickMember = (
    groupId: string,
    userId: string,
    rejectAddRequest?: boolean
  ): Promise<ApproveResult> => opts.account.kickMember(groupId, userId, rejectAddRequest);

  const banMember = (
    groupId: string,
    userId: string | undefined,
    durationSec: number
  ): Promise<ApproveResult> => {
    if (!Number.isFinite(durationSec)) return Promise.resolve({ ok: false, error: '禁言时长非法' });
    return userId === undefined
      ? opts.account.setGroupWholeBan(groupId, durationSec > 0)
      : opts.account.banMember(groupId, userId, durationSec);
  };

  const leaveGroup = (groupId: string, dismiss?: boolean): Promise<ApproveResult> =>
    opts.account.leaveGroup(groupId, dismiss);

  // 群列表现在直接返回 GroupInfoEx（account 层已统一成驼峰 + 全 10 键），无需再改形状。
  const listGroups = () => opts.account.listGroups();

  const getGroupInfo = (groupId: string) => opts.account.getGroupInfo(groupId);

  /**
   * 群号 → 官方 openid。
   *
   * 面板要用它决定「挂给哪个群」：不传 openid 就是全局面板，机器人所在的
   * 每个群打「/」都会弹出来，在不支持的群里点了只会没反应。
   */
  const groupOpenid = (groupId: string): string | undefined =>
    opts.mapping.byGroupId(groupId)?.group_openid;

  // 群文件与按 ID 查消息同样直通账号端：协议细节（busid、folder_id 前导斜杠、
  // 20 秒超时、message_id 转字符串）都在那边处理，插件层只做转发。
  const getGroupRootFiles = (groupId: string) => opts.account.getGroupRootFiles(groupId);
  const getGroupFilesByFolder = (groupId: string, folderId: string) =>
    opts.account.getGroupFilesByFolder(groupId, folderId);
  const getMsg = (messageId: string | number) => opts.account.getMsg(messageId);
  const getGroupMsgHistory = (groupId: string, count?: number) =>
    opts.account.getGroupMsgHistory(groupId, count);
  const getEssenceMsgList = (groupId: string) => opts.account.getEssenceMsgList(groupId);
  const getIgnoredAddRequests = () => opts.account.getIgnoredAddRequests();
  const getGroupInfoEx = (groupId: string) => opts.account.getGroupInfoEx(groupId);

  // 成员查询只能走真实账号那条腿：官方侧拿不到 QQ 号，这里必须直通 OneBot。
  const getGroupMemberList = (groupId: string) => opts.account.getGroupMemberList(groupId);
  const getGroupMemberInfo = (groupId: string, userId: string) =>
    opts.account.getGroupMemberInfo(groupId, userId);

  return {
    name: opts.name,
    isGroupActive: (key) => opts.groupAllowed ? opts.groupAllowed(String(key)) : Promise.resolve(true),
    logger: child,
    config: opts.config,
    sendToGroup,
    sendToGroupWithKeyboard,
    sendToGroupMarkdown,
    replyMarkdown,
    replyWithKeyboard,
  replyByEvent,
  sendGroupProactive,
    userLevel,
    allowAtLeast,
    syncCommandPanel,
    groupOpenid,
    listCommandPanels,
    deleteCommandPanel,
    reply,
    sendPrivate: async (userId: string, text: string): Promise<SendAck> => {
      try {
        const r = await opts.account.sendPrivate(userId, text);
        return { ok: r.ok, messageId: r.messageId, error: r.ok ? undefined : r.error };
      } catch (e) {
        child.error('私聊发送失败', { error: (e as Error).message });
        return { ok: false, error: (e as Error).message };
      }
    },
    resolveGroup,
    resolveGroupByOpenid,
    groupOpenidOf,
    resolveUser,
    handleRequest,
    moderation,
    kickMember,
    banMember,
    leaveGroup,
    listGroups,
    getGroupInfo,
    getGroupMemberList,
    getGroupMemberInfo,
    getPendingRequests: () => opts.account.getPendingRequests(),
    setGroupAddRequest: (flag, subType, approve, reason) =>
      opts.account.setGroupAddRequest(flag, subType, approve, reason),
    getGroupNotice: (groupId: string) => opts.account.getGroupNotice(groupId),
    getGroupRootFiles,
    getGroupFilesByFolder,
    getMsg,
    getGroupMsgHistory,
    getEssenceMsgList,
    getIgnoredAddRequests,
    getGroupInfoEx,

    // 元信息与自我认知
    getLoginInfo: () => opts.account.getLoginInfo(),
    getStatus: () => opts.account.getStatus(),
    getVersionInfo: () => opts.account.getVersionInfo(),
    getLastError: () => opts.account.getLastError(),
    clearLastError: () => opts.account.clearLastError(),
    // 判断只看映射与档位，不发任何请求：插件在渲染前就要用它决定画什么
    canSendKeyboard: (groupId: string) => {
      const link = opts.mapping.byGroupId(String(groupId));
      if (!link) return false;
      return link.capability !== 'L3';
    },

    // 主动消息权限没有查询接口，是发送层撞到 40034105 之后学回来的，这里只转出去
    officialProactiveState: (groupId: string) => opts.sender.proactiveState(String(groupId)),

    canSendImage: () => opts.account.canSendImage(),
    canSendRecord: () => opts.account.canSendRecord(),

    // 社交资料
    getFriendList: () => opts.account.getFriendList(),
    getStrangerInfo: (userId: string, noCache?: boolean) =>
      opts.account.getStrangerInfo(userId, noCache),
    getProfileLike: (userId?: string) => opts.account.getProfileLike(userId),
    getRecentContact: (count?: number) => opts.account.getRecentContact(count),
    getUnidirectionalFriendList: () => opts.account.getUnidirectionalFriendList(),
    getDoubtFriendsAddRequest: () => opts.account.getDoubtFriendsAddRequest(),

    // 消息操作
    sendGroupMsg: (groupId: string, message: string | unknown[]) =>
      opts.dispatcher.sendGroupSegments(String(groupId), message),
    sendMsg: (userId: string, message: string | unknown[]) =>
      opts.account.sendMsg(userId, message),
    deleteMsg: (messageId: string | number) => opts.account.deleteMsg(messageId),
    getForwardMsg: (id: string) => opts.account.getForwardMsg(id),
    sendLike: (userId: string, times?: number) => opts.account.sendLike(userId, times),
    getFriendMsgHistory: (userId: string, count?: number) =>
      opts.account.getFriendMsgHistory(userId, count),

    // 群管理（补充）
    setGroupWholeBan: (groupId: string, enable: boolean) =>
      opts.account.setGroupWholeBan(groupId, enable),
    setGroupAdmin: (groupId: string, userId: string, enable: boolean) =>
      opts.account.setGroupAdmin(groupId, userId, enable),
    setGroupAnonymous: (groupId: string, enable: boolean) =>
      opts.account.setGroupAnonymous(groupId, enable),
    setGroupAnonymousBan: (groupId: string, anonymousFlag: string, durationSec: number) =>
      opts.account.setGroupAnonymousBan(groupId, anonymousFlag, durationSec),
    setGroupName: (groupId: string, name: string) => opts.account.setGroupName(groupId, name),
    setGroupSpecialTitle: (
      groupId: string,
      userId: string,
      title: string,
      durationSec?: number
    ) => opts.account.setGroupSpecialTitle(groupId, userId, title, durationSec),
    setGroupCard: (groupId: string, userId: string, card: string) =>
      opts.account.setGroupCard(groupId, userId, card),

    // 群数据
    getGroupHonorInfo: (groupId: string) => opts.account.getGroupHonorInfo(groupId),
    getGroupFileSystemInfo: (groupId: string) => opts.account.getGroupFileSystemInfo(groupId),
    getGroupAtAllRemain: (groupId: string) => opts.account.getGroupAtAllRemain(groupId),
    getGroupShutList: (groupId: string) => opts.account.getGroupShutList(groupId),

    // 媒体与凭据
    getRecord: (file: string, outFormat?: string) => opts.account.getRecord(file, outFormat),
    getImage: (file: string) => opts.account.getImage(file),
    getCredentials: (domain?: string) => opts.account.getCredentials(domain),

    renderReleaseCardPng: async (
      data: ReleaseCardData,
      paging?: CardPaging,
      renderOpts?: RenderOptions
    ) => {
      // 先裁掉英文段：release notes 是「中文 + English」双段，不裁图会高出一倍
      const picked = pickChineseNotes(data.notes);
      if (picked.trimmed) {
        log.render.info(
          `更新日志裁剪 ${data.notes.length} → ${picked.notes.length} 字（${picked.reason}）`
        );
      }
      if (!picked.notes.trim()) {
        log.render.error('更新日志裁剪后是空的，不渲染（免得发出一张空白图）');
        return undefined;
      }
      const html = renderReleaseCard({ ...data, notes: picked.notes }, paging);
      return renderHtmlToPngImpl(html, `tmp/cards/${safeFileName(data.version)}.png`, renderOpts);
    },

    renderHtmlToPng: (html: string, renderOpts?: RenderOptions) =>
      renderHtmlToPngImpl(html, `tmp/cards/inline-${Date.now()}.png`, renderOpts),

    sendGroupImage: async (
      groupId: string,
      data: Uint8Array,
      fileName: string,
      keyboard?: Keyboard
    ): Promise<SendAck> => {
      const r = await opts.dispatcher.sendGroupImage(String(groupId), data, fileName, keyboard);
      if (!r.ok) {
        log.send.error(`群 ${groupId} 发图失败`, { error: r.error });
      }
      return { ok: r.ok, messageId: r.messageId, error: r.error };
    },
    deletePrivateMessage,
    getOfficialGroupInfo,
    getOfficialUserInfo,
    sendGroupMedia,
    sendPrivateMedia,
    listPlugins: () => opts.registry?.list() ?? [],
    getPluginConfig: (id: string) => opts.registry?.get(String(id)),
    getPluginSettings: async (id: string, groupId?: string) => {
      if (!opts.registry) return undefined;
      return opts.registry.settings(String(id), groupId);
    },
    runPluginCommand: async (id: string, msg: UnifiedMessage) => {
      if (!opts.registry) return false;
      return opts.registry.run(String(id), msg);
    },
    setPluginConfig: async (id: string, patch: Record<string, unknown>) => {
      if (!opts.registry) {
        // 测试里手搓的 ctx 没有注册表：明确失败，不要装作成功
        return { ok: false, error: '这张上下文没有接插件注册表' };
      }
      return opts.registry.set(String(id), patch ?? {});
    },
    setPluginEnabled: async (id: string, enabled: boolean) => {
      if (!opts.registry) {
        return { ok: false, error: '这张上下文没有接插件注册表' };
      }
      return opts.registry.setEnabled(String(id), Boolean(enabled));
    },
    getBotState,
    listJoinRequests,
    approveJoinRequest,
  };
}
