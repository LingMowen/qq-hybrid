# 接口契约

三条实现线（核心接线、示例插件、运维文档）共用的唯一真相。改这里之前先想清楚谁会受影响。

---

## 一、两条腿的分工

| 腿 | 身份 | 能力 | 不负责 |
|---|---|---|---|
| **接收腿**（OneBot / SnowLuma） | 真实 QQ 账号 墨小晓 `3444282004` | 收全部群消息、收申请与通知、**审核入群/加友、踢人、禁言、退群、改名片、取群列表** | 发消息不给它 |
| **发送腿**（QQ 官方机器人） | 天童爱丽丝 QQ `4013264757` / bot `6937463993210628806` | **发群消息**、发 Markdown、按钮回执、撤回自己发的消息 | 审核、踢人、禁言（官方无此接口） |

判据很简单：**官方 API 里没有的接口，一律走接收腿。**

---

## 二、ID 的三层

| 层 | 长什么样 | 谁看得见 |
|---|---|---|
| 群号 | `1106748379` | 插件、配置、日志、群成员 |
| QQ 号 | `3444282004` | 插件、配置、日志 |
| openid | `C647DE8F888E91E0F59AF15719946A7B` | **只有发送腿内部** |

**插件永远不接触 openid。** 给插件的只有群号和 QQ 号，发消息时由 `sendToGroup` 自己查映射。这是本项目与 kakake 最根本的差别——那边插件作者得自己处理 openid。

---

## 三、插件契约

### 目录

```
plugins/<name>/
  plugin.json   清单
  index.mjs     入口（ESM）
```

### plugin.json

```json
{
  "name": "auto-approve",
  "displayName": "自动审核",
  "plugin": "自动审核",
  "version": "0.1.0",
  "author": "本地",
  "description": "一句话说明这个插件干什么",
  "entry": "index.mjs",
  "defaults": { "任意键": "默认值" }
}
```

`defaults` 会和用户覆盖合并后通过 `ctx.config` 暴露。

### 钩子（全部可选）

| 钩子 | 签名 | 时机 | 返回值含义 |
|---|---|---|---|
| `plugin_init` | `(ctx) => void \| Promise<void>` | 插件加载后 | 无 |
| `plugin_cleanup` | `(ctx) => void \| Promise<void>` | 卸载/退出前 | 无 |
| `plugin_onmessage` | `(ctx, msg) => boolean \| void` | 收到消息 | `true` = 已处理，后续插件不再看 |
| `plugin_onrequest` | `(ctx, req) => boolean \| void` | 收到申请 | 同上 |
| `plugin_onnotice` | `(ctx, notice) => boolean \| void` | 收到通知 | 同上 |
| `plugin_onevent` | `(ctx, {type, data}) => void` | 其它事件 | 无短路 |

### ctx 的方法

| 方法 | 作用 | 走哪条腿 | 返回 |
|---|---|---|---|
| `ctx.logger` | `{info, warn, error, debug}`，前缀自动带插件名 | — | — |
| `ctx.config` | `plugin.json` defaults 与用户覆盖合并后 | — | `Record<string, unknown>` |
| `ctx.sendToGroup(groupId, text)` | 发群消息 | 官方机器人 | `SendAck` |
| `ctx.reply(msg, text)` | 回到消息来源：群消息当群发处理，私聊走真实账号 | 官方 → 未配对时退回真实账号 / 私聊走真实账号 | `SendAck` |
| `ctx.sendPrivate(userId, text)` | 主动私聊某个 QQ 号 | 真实账号 | `SendAck` |
| `ctx.resolveGroup(groupId)` | 查这个群能不能发、什么档位 | — | `{groupOpenid, capability}` \| `undefined` |
| `ctx.handleRequest(kind, flag, approve, reason?)` | 处理申请，`kind` = `'group-invite' \| 'group-apply' \| 'friend'` | 真实账号 | `ApproveResult` |
| `ctx.setGroupAddRequest(flag, subType, approve, reason?)` | 只处理入群申请 / 邀请（好友申请走 `handleRequest`） | 真实账号 | `{ok, error?}` |
| `ctx.getPendingRequests()` | 把服务端队列里**积压的**入群申请捞一遍 | 真实账号 | `PendingRequestsResult` |
| `ctx.kickMember(groupId, userId, rejectAddRequest?)` | 踢人 | 真实账号 | `ApproveResult` |
| `ctx.banMember(groupId, userId?, durationSec)` | 禁言，`0` 解除，`userId` 不传 = 全群 | 真实账号 | `ApproveResult` |
| `ctx.leaveGroup(groupId, dismiss?)` | 退群 / 解散 | 真实账号 | `ApproveResult` |
| `ctx.listGroups()` | 机器人所在的群 | 真实账号 | `[{groupId, groupName}]` |
| `ctx.getGroupInfo(groupId)` | 群名与人数（自动审核判断群满） | 真实账号 | `{groupName, memberCount?}` \| `undefined` |
| `ctx.getGroupMemberList(groupId)` | 群成员全量，`userId` 是真实 QQ 号 | 真实账号 | `GroupMember[]` |
| `ctx.getGroupMemberInfo(groupId, userId)` | 单查一个成员，要 `qqLevel`/`qage` 只能走它 | 真实账号 | `GroupMember` \| `undefined` |
| `ctx.getGroupNotice(groupId)` | 群公告，正文已解码 HTML 实体 | 真实账号 | `GroupNotice[]` |
| `ctx.renderReleaseCardPng(data, paging?, opts?)` | 把版本更新日志渲染成一张长图（内部先裁成中文段，裁空了返回 `undefined`） | 本机 Chrome 无头 | `Buffer` \| `undefined` |
| `ctx.renderHtmlToPng(html, opts?)` | 任意 HTML → PNG，整页长图 | 本机 Chrome 无头 | `Buffer` \| `undefined` |
| `ctx.sendGroupImage(groupId, data, fileName, keyboard?)` | 发一张本地图片（内部走分片上传再发送） | 官方机器人 | `SendAck` |

> **这张表只列常用项。** 完整清单以 `src/plugin/context.ts` 的 `PluginContext` 接口为准
> —— 目前 50 多个方法，包含群文件、消息历史、精华、群荣誉、凭据、媒体下载等。
> 表里没写不等于没有，改插件前先翻接口定义。

「走哪条腿」= 这个动作真正由谁执行。官方机器人没有审核 / 踢人 / 禁言 / 成员列表 / 公告这些接口，标「真实账号」的全部经 OneBot action 落到 `3444282004` 上。

#### 方法签名

```ts
// 发送
sendToGroup(groupId: string, text: string): Promise<SendAck>;
reply(msg: UnifiedMessage, text: string): Promise<SendAck>;
sendPrivate(userId: string, text: string): Promise<SendAck>;
sendGroupImage(groupId: string, data: Uint8Array, fileName: string, keyboard?: Keyboard): Promise<SendAck>;

// 渲染（本机 Chrome 无头，整页长图）
renderReleaseCardPng(data: ReleaseCardData, paging?: CardPaging, opts?: RenderOptions): Promise<Buffer | undefined>;
renderHtmlToPng(html: string, opts?: RenderOptions): Promise<Buffer | undefined>;

// 申请
handleRequest(kind: RequestKind, flag: string, approve: boolean, reason?: string): Promise<ApproveResult>;
setGroupAddRequest(flag: string, subType: 'add' | 'invite', approve: boolean, reason?: string): Promise<{ ok: boolean; error?: string }>;
getPendingRequests(): Promise<PendingRequestsResult>;

// 群与成员
resolveGroup(groupId: string): { groupOpenid: string; capability: string } | undefined;
listGroups(): Promise<Array<{ groupId: string; groupName: string }>>;
getGroupInfo(groupId: string): Promise<{ groupName: string; memberCount?: number } | undefined>;
getGroupMemberList(groupId: string): Promise<GroupMember[]>;
getGroupMemberInfo(groupId: string, userId: string): Promise<GroupMember | undefined>;
getGroupNotice(groupId: string): Promise<GroupNotice[]>;

// 群管
kickMember(groupId: string, userId: string, rejectAddRequest?: boolean): Promise<ApproveResult>;
banMember(groupId: string, userId: string | undefined, durationSec: number): Promise<ApproveResult>;
leaveGroup(groupId: string, dismiss?: boolean): Promise<ApproveResult>;
```

```ts
type SendAck = { ok: boolean; messageId?: string; error?: string };
type ApproveResult = { ok: boolean; error?: string };
```

`SendAck` 和 `ApproveResult` 都不抛异常：失败一律落在 `ok:false` + `error` 上。**不检查 `ok` 就是把失败当成功。**

#### `getPendingRequests()` —— 补审积压申请

方法名和底层接口不是一对一：它调的是 `get_group_system_msg`，然后把 17 个协议字段翻成语义化的 `PendingRequest`。

```ts
type PendingRequestsResult =
  | { ok: true; list: PendingRequest[] }
  | { ok: false; error?: string };
```

三个必须记住的点：

1. **`ok:false` 不等于「没人申请」。** 刻意不用空数组表示失败——空数组分不清「队列真的空了」和「这次查询挂了」。自动审核把查询失败当成队列已清空，正好会在网络抖动时漏审。
2. **只返回 `checked === false` 的条目。** `checked:true` 的含义是「被人看过」，**不是「已处理」**：实测 29 条里 23 条 `checked:true` 却仍然躺在队列里。所以这个接口天然过滤掉了那 23 条，29 条里剩 6 条真待审。
3. **和 `request` 事件分工，两者都要用。** 事件只在发生那一刻推一次，重启窗口里进来的申请永远收不到；这个接口去服务端把队列捞一遍。事件负责实时响应，它负责兜底补漏——只接一个都会漏。

`subType` 不是协议端直接给的字段，是从 `flag` 第 5 段推出来的（`2` = `invite`，其它 = `add`）。

#### `setGroupAddRequest(flag, subType, approve, reason?)` —— 处理入群申请

```ts
setGroupAddRequest(
  flag: string,
  subType: 'add' | 'invite',
  approve: boolean,
  reason?: string
): Promise<{ ok: boolean; error?: string }>;
```

- `flag` 必须**原样回传**，服务端签发，自己拼必然失败。
- `subType` 必须和 `flag` 第 5 段一致（`1` = 加群 `add`，`2` = 邀请 `invite`）。**不一致时服务端直接拒绝这次调用**，而不是报参数错——所以别拿 `'add'` 去试。
- 拒绝时 `reason` 会带给对方；同意时它没有意义。
- 与 `handleRequest` 的分工：`handleRequest` 是业务口径（`kind` = `group-apply` / `group-invite` / `friend`，内部再翻成 `sub_type`），覆盖好友申请；`setGroupAddRequest` 更贴近协议，只干入群那两种，`subType` 由调用方自己对。**同一条申请只能处理一次**，第二次调用会因为 flag 失效而失败。

#### `getGroupNotice(groupId)` —— 群公告

```ts
getGroupNotice(groupId: string): Promise<GroupNotice[]>;
```

三个坑，代码里都已经处理掉，插件不用管：

1. **接口名带下划线**：`_get_group_notice`。不带下划线的那个回 `unknown action`。
2. **返回的 `message` 不是字符串，是 `{text}` 对象**。直接插值会得到 `[object Object]`；框架已经取的是 `message.text`。
3. **正文混着 HTML 实体**：`&nbsp;`、`&#10;`（换行）等。`text` 字段是**解码后**的结果，同时清掉了行尾空白、多余空行和连续空白。

返回数组按发布时间倒序（最新在前）；没有公告或查询失败返回**空数组**（这个接口不区分失败，需要区分时看日志里的 `取群公告失败`）。单次耗时约 0.5 秒。

#### `sendPrivate(userId, text)` —— 主动私聊

```ts
sendPrivate(userId: string, text: string): Promise<SendAck>;
```

这是官方腿结构性做不到的那条路：官方私聊要 `user_openid`、要好友关系、要对方先说过话（被动窗口）。这个方法走**真实账号**的 `send_private_msg`：

- **不需要 openid**，`userId` 就是 QQ 号（`3444282004` 这种）；
- **不要求对方先开口**，随时可发；
- 因此「给管理员发告警」「给申请者发审批结果」这类主动通知走它最稳。

`ctx.reply` 对私聊消息也会自动走到这里，所以插件回复私聊不需要自己分流。失败同样只体现在 `ok:false` + `error`。

### 数据结构

**msg**（`plugin_onmessage`）

```js
{
  id: string,               // 消息 id
  origin: 'onebot',
  kind: 'group' | 'private',
  groupId?: string,         // 群号，不是 openid
  userId?: string,          // QQ 号
  nickname?: string,
  role?: 'owner' | 'admin' | 'member',
  text: string,             // 已抽取的纯文本；媒体段留方括号占位符，见下方说明
  isSelf: boolean,          // 是不是机器人自己发的
  raw: any,                 // 原始事件，救急用
  receivedAt: number
}
```

**`text` 里会遇到什么** —— 非文本段不再变成空串，而是留一个方括号占位符：

| 段类型 | `text` 里的样子 |
|---|---|
| `text` | 原文 |
| `at` | `@QQ号` |
| `face`（系统表情） | `[face]` |
| 其余 17 类媒体段 | `[image]` `[mface]` `[record]` `[video]` `[file]` `[reply]` `[forward]` `[json]` `[xml]` `[dice]` `[rps]` `[poke]` `[shake]` `[contact]` `[location]` `[music]` `[node]` |

「有人发了一张图」抽出来就是 `[image]`，非空，能正常进插件——以前纯媒体消息会被抽成空串、整条丢掉，框架连「有人在群里发了东西」都不知道。协议端将来推来没见过的段类型时，`text` 退回 `raw_message` 兜底；只有连 `raw_message` 都为空才会丢弃，并记一条 debug。

所以别指望非文本消息的 `text` 是空串；要取图片真实地址、语音文件 id 这类东西，仍然进 `msg.raw.message` 里的原始段。

**req**（`plugin_onrequest`）

```js
{
  origin: 'onebot',
  kind: 'group-invite' | 'group-apply' | 'friend',
  flag: string,             // 凭证，处理时必须原样带回
  groupId?: string,
  userId?: string,
  inviterId?: string,
  comment?: string,
  subType?: string,
  raw: any,
  receivedAt: number
}
```

**notice**（`plugin_onnotice`）

```js
{
  origin: 'onebot',
  kind: string,             // group_increase / group_decrease / group_ban / ...
  subType?: string,
  groupId?: string,
  userId?: string,
  operatorId?: string,
  targetId?: string,
  durationSec?: number,
  messageId?: string,
  raw: any,
  receivedAt: number
}
```

**PendingRequest**（`getPendingRequests()` 的 `list` 元素）

```js
{
  request: string,          // 申请编号
  subType: 'add' | 'invite',// 由 flag 第 5 段推出，1=加群 add / 2=邀请 invite
  groupId?: string,
  groupName?: string,
  userId?: string,          // 申请人 QQ 号
  nickname?: string,
  comment?: string,         // 申请附言，多数为空
  flag?: string             // 处理时原样回传给 setGroupAddRequest
}
```

**GroupNotice**（`getGroupNotice()` 的元素）

```js
{
  noticeId?: string,
  senderId?: string,        // 发布者 QQ 号
  publishTime?: number,     // 秒级时间戳
  text: string,             // 已解码 HTML 实体的正文，唯一非可选字段
  pinned?: number | boolean,
  sendToNewMembers?: number | boolean,  // 是否推给新入群的人
  readNum?: number
}
```

**GroupMember**（`getGroupMemberList()` / `getGroupMemberInfo()` 的元素）

```js
{
  userId: string,           // 真实 QQ 号
  nickname: string,
  card: string,             // 没设名片就是空串
  role: 'owner' | 'admin' | 'member',
  level?: string,           // 群等级，字符串
  joinTime?: number,        // Unix 秒
  shutUpTimestamp?: number, // 0 = 没禁言
  title?: string,           // 专属头衔
  online?: boolean,         // 实测两个接口都不返回，恒 undefined
  isRobot?: boolean,
  qqLevel?: number,         // Q 等级：列表基本无值，单查 100%
  qage?: number,            // Q 龄：同上
  lastSentTime?: number
}
```

成员字段的取值规则必须记住，否则会写出「静默失效」的判断：

- **`qqLevel` / `qage` 只能靠 `getGroupMemberInfo`。** 1487 人的大群里，列表接口这两个字段只有 4 人和 3 人有值；单查是 100%。列表接口为了速度没查详情，这不是 bug。
- **`online` 两个接口都没有。** `undefined` 表示「协议端不提供」，**不是「离线」**，不要拿它判在线。
- `title` / `card` 在列表里大面积缺失（101/1487、205/1487），要准确值得单查。

---

## 四、必须守住的规则

1. **`flag` 不能改。** 它是 OneBot 侧那次申请的凭证，改了就失效。
2. **`sub_type` 必须和 `flag` 第 5 段一致。** `1` = 加群 `add`，`2` = 邀请 `invite`。不一致时服务端不会报参数错，而是直接拒绝这次调用——拿 `'add'` 去试一条邀请，只会得到一次无声失败。用 `getPendingRequests()` 拿到的 `subType` 是推出来的，可以直接信。
3. **没有映射就拒绝发送，绝不猜。** `sendToGroup` 在群未配对时返回 `ok:false`，不尝试兜底。
4. **自己的消息不进业务。** 默认 `msg.isSelf === true` 直接跳过，否则「回复 → 收到自己的回复 → 再回复」会自激。
5. **按钮回执先于业务。** 官方只给 3 秒，必须先 `PUT /interactions/{id}`，再去跑插件。
6. **框架层面的失败不能拖死接收链。** 所有事件处理器里的异常都要 catch 后打日志，不许冒泡成未捕获 rejection。
7. **适配器的能力差异要显式表达。** 一个群是 L1（全量消息）/ L2（只有 @）/ L3（啥也没有），映射里要记 `capability`，发送前按档位处理。
8. **`getPendingRequests()` 的 `ok:false` 不是「没人申请」。** 查询失败和队列已清空必须分开处理，否则网络抖动时正好漏审。

---

## 五、群能力三档

| 档 | 特征 | 能收到 | 发送策略 |
|---|---|---|---|
| L1 | 全量订阅 | 所有群消息，不用 @ | 正常发 |
| L2 | 仅提及 | 只有被 @ 的那条 | 发，但回复可能对应不上上下文 |
| L3 | 无事件 | 什么都收不到 | 仍可发，但永远不知道谁在说话；需要告警 |

判档靠**探针**：先发一条普通消息看有没有回音，没反应再发一条 @ 消息。只在首次启动和手动 `/hybrid scan` 时跑，不常驻轮询——每轮探针都是真发消息，刷屏且费额度。
