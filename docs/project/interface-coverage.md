# 接口接入核查（2026-12-11）

回答一个问题：**官方文档里的 QQ 接口 + OneBot 的 action，框架到底接了哪些、漏了哪些。**

核查方法：以代码为准（`grep` 实际 `callAction` 与 `fetch` 调用点），不采信旧文档的标记。
旧文档 `onebot-capability-audit.md` 是审计时点的快照，那之后又接了 7 批能力，结论已过期。

---

## 一、OneBot：34 / 38（标准）+ 17 / 18（扩展可用）

### 1.1 标准 action 38 个

**已接 34 个**，全部经 `PluginContext` 暴露。

| 类别 | 总数 | 已接 | 明细 |
|---|---|---|---|
| 消息 | 7 | **7** | `send_private_msg` `send_group_msg` `send_msg` `delete_msg` `get_msg` `get_forward_msg` `send_like` |
| 群管 / 请求 | 12 | **12** | `set_group_kick` `set_group_ban` `set_group_anonymous_ban` `set_group_whole_ban` `set_group_admin` `set_group_anonymous` `set_group_card` `set_group_name` `set_group_leave` `set_group_special_title` `set_friend_add_request` `set_group_add_request` |
| 信息获取 | 17 | **15** | `get_login_info` `get_stranger_info` `get_friend_list` `get_group_info` `get_group_list` `get_group_member_info` `get_group_member_list` `get_group_honor_info` `get_credentials` `get_record` `get_image` `can_send_image` `can_send_record` `get_status` `get_version_info` |
| 元信息 | 2 | **0** | 见下方「故意不接」 |

**4 个缺口，分两类：**

| action | 状态 | 原因 |
|---|---|---|
| `get_cookies` | 被覆盖 | `get_credentials` 一次返回 `cookies` + `token` + `csrf_token`，等于这两个的合并版。单独接没有增量价值 |
| `get_csrf_token` | 被覆盖 | 同上 |
| `set_restart` | **故意不接** | 会让协议端重启，框架的 WS 连接跟着断。属于「一调就自伤」的操作，不该给插件 |
| `clean_cache` | **故意不接** | 同上，且会影响协议端业务 |

所以按「能接的都接了」算：**34 / 36 = 94%**。

### 1.2 扩展 action 21 个

其中 18 个实测可用，框架接了 **17 个**：

| action | 归属 | 状态 |
|---|---|---|
| `get_group_system_msg` | go-cqhttp | ✅ `ctx.getPendingRequests()` |
| `get_group_ignore_add_request` | go-cqhttp | ✅ `ctx.getIgnoredAddRequests()` |
| `get_doubt_friends_add_request` | go-cqhttp | ✅ `ctx.getDoubtFriendsAddRequest()` |
| `get_unidirectional_friend_list` | go-cqhttp | ✅ `ctx.getUnidirectionalFriendList()` |
| `get_group_file_system_info` | go-cqhttp | ✅ `ctx.getGroupFileSystemInfo()` |
| `get_group_root_files` | go-cqhttp | ✅ `ctx.getGroupRootFiles()` |
| `get_group_files_by_folder` | go-cqhttp | ✅ `ctx.getGroupFilesByFolder()` |
| `get_group_at_all_remain` | go-cqhttp | ✅ `ctx.getGroupAtAllRemain()` |
| `get_group_shut_list` | go-cqhttp | ✅ `ctx.getGroupShutList()` |
| `get_group_msg_history` | NapCat | ✅ `ctx.getGroupMsgHistory()` |
| `get_friend_msg_history` | NapCat | ✅ `ctx.getFriendMsgHistory()` |
| `_get_group_notice` | go-cqhttp | ✅ `ctx.getGroupNotice()` |
| `get_essence_msg_list` | go-cqhttp | ✅ `ctx.getEssenceMsgList()` |
| `get_group_info_ex` | 扩展 | ✅ `ctx.getGroupInfoEx()` |
| `get_recent_contact` | NapCat | ✅ `ctx.getRecentContact()` |
| `get_profile_like` | NapCat | ✅ `ctx.getProfileLike()` |
| `get_group_detail_info` | 扩展 | ⚪ **冗余**：与 `get_group_info_ex` 返回逐键相同的 10 个键，实测无一处差异。已由后者覆盖 |
| `get_online_clients` | go-cqhttp | ❌ **不可用**：报 `online-client fresh refresh is unavailable` |
| `get_group_notice`（无下划线） | — | ❌ 不存在，`unknown action` |
| `get_group_file_list` | — | ❌ 不存在 |
| `get_emoji_like` | — | ❌ 不存在 |
| `get_robot_uin_range` | — | ❌ 不存在 |
| `get_group_sign_list` | — | ❌ 不存在 |
| `get_stranger_info_batch` | — | ❌ 不存在 |

### 1.3 插件可见性

`src/plugin/context.ts` 返回对象里 **52 个成员**引用 `opts.account`，上面所有 ✅ 的方法都有对应的 ctx 方法。

---

## 二、官方机器人：6 / 100 接口，12 / 24 事件

数据来源：抓全站 `sitemap.xml`（424 页）→ `develop/api-v2` 子树 193 页逐页解析 → 端点去重后 **100 个**。
其中 v2 主线（QQ群 / 单聊）47 个、频道线（guild，另一个产品形态）53 个。

> **一处文档自身的不一致**：`autogen/` 索引页自称是完整接口清单，但 `/v2/media-images/*` 这 4 个只出现在 `server-inter/message/material-management.html`，索引页没收录。照索引对表会整类漏掉素材管理。

### 2.1 已接入的 6 个（全部是 v2 主线）

| 方法 | 路径 | 用途 | 位置 |
|---|---|---|---|
| POST | `/app/getAppAccessToken` | 换 access_token | `src/core/token.ts` |
| GET | `/gateway` | 取 WSS 接入点 | `src/recv/official.ts` |
| POST | `/v2/groups/{group_openid}/messages` | 发群消息（文本/Markdown/键盘） | `src/send/official.ts:83` |
| DELETE | `/v2/groups/{group_openid}/messages/{id}` | 撤自己的群消息（2 分钟内） | `src/send/official.ts:150` |
| POST | `/v2/users/{user_openid}/messages` | 发单聊 | `src/send/official.ts:112` |
| PUT | `/interactions/{interaction_id}` | 按钮回执（3 秒内） | `ackInteraction` |

### 2.2 该补的 5 个（发送链路的关键缺口）

按「官方腿能不能把话说完整」排序，这 5 个做完发送侧就齐了：

| 方法 | 路径 | 为什么重要 | 成本 |
|---|---|---|---|
| POST | `/v2/groups/{group_openid}/files` | **没有它就发不了图/语音/文件**，只能发纯文本和 Markdown 外链图。返回 `file_info` 供 `msg_type=7` 使用 | 中 |
| POST | `/v2/users/{user_openid}/files` | 单聊侧同上。官方号主动私聊发图必需 | 中 |
| DELETE | `/v2/users/{user_openid}/messages/{message_id}` | **单聊发错撤不回**。群侧已有，单聊缺一条腿，照抄 `official.ts:150` 改路径即可 | **低** |
| GET | `/v2/users/{user_openid}/info` | 拿昵称/头像。2026-11-16 才上线，直接决定日志和转发的可读性 | **低** |
| GET | `/v2/groups/{group_openid}/info` | 拿群名/群主/`union_group_openid`，做 openid ↔ 真实群号映射必用 | **低** |

### 2.3 中优先级

| 接口 | 用途 |
|---|---|
| `GET /v2/groups/{group_openid}/bot_state` | 发消息前判是否被禁言/还在群，能省掉一批 403 |
| `GET /v2/groups/{group_openid}/restrict_chat_setting` | 读禁言状态，用于「为什么发不出去」的诊断 |
| `POST /v2/users/{user_openid}/stream_messages` | 流式发送（打字机效果），有 LLM 回复才需要 |
| `POST /v2/generate_url_link` | 生成机器人分享/邀请链接 |
| `POST /v2/media-images/prepare` + `complete` | Markdown 内嵌图，避免公网图被盗链。依赖 `files` 先落地 |

### 2.4 不必接的

- **素材库的查/删**（`GET /v2/media-images`、`DELETE .../delete`）：运维查配额用
- **群管理 12 个**（`members`、`members/{id}`、`batch_remove_members`、`join_request_list`、`approval_join_request`、`member_blacklist`）：全部与 OneBot 重叠且更弱，多数还要求群管理员
- **入群自动审批策略 6 个**：控制台点几下就能配，不值得写代码
- **自定义菜单 2 个 / 指令面板 6 个**：一次性运营配置，且只对 C2C 场景生效
- **`/gateway/bot`**：单条 WS 连接不需要分片
- **频道线 53 个全部**：这是 QQ频道 产品，与「真实号收 + 官方号发」的 QQ群 场景不重叠。真要做频道线时，可按 `guild_id`/`channel_id` 独立成一套 client，与现有路径互不干扰

### 2.5 WS 事件：24 个接了 12 个

**已处理 12 个**：`READY` `RESUMED` `GROUP_MESSAGE_CREATE` `GROUP_AT_MESSAGE_CREATE` `C2C_MESSAGE_CREATE` `GROUP_ADD_ROBOT` `GROUP_DEL_ROBOT` `GROUP_MSG_RECEIVE` `GROUP_MSG_REJECT` `FRIEND_ADD` `FRIEND_DEL` `INTERACTION_CREATE`

**未处理 12 个**，按重要性分：

| 事件 | 重要性 | 影响 |
|---|---|---|
| **`GROUP_JOIN_REQUEST`** | **高** | **官方侧也能收到入群申请（需机器人为群管理员），但现在被整条丢弃**。这意味着 `UnifiedRequest.origin` 永远只有 `onebot` —— 官方腿的申请能力等于没接 |
| `GROUP_MEMBER_ADD` / `GROUP_MEMBER_REMOVE` | 中 | 群里进出人，官方侧有事件但没转成 `UnifiedNotice`。OneBot 侧有等价通知，属于双通道冗余 |
| `C2C_MSG_RECEIVE` / `C2C_MSG_REJECT` | 中 | 用户开关单聊主动消息推送的状态变化。影响「能不能主动私聊」的判断 |
| `SUBSCRIBE_MESSAGE_STATUS` | 低 | 订阅消息模板授权状态 |
| `GUILD_CREATE` `GUILD_UPDATE` `GUILD_DELETE` `CHANNEL_CREATE` `CHANNEL_UPDATE` `CHANNEL_DELETE` | 无 | 频道线事件，与 QQ群 无关 |

**注意 `GROUP_JOIN_REQUEST` 这条**：它不是「官方没有」，而是「有但被丢了」。`src/recv/official.ts:371-422` 的 switch 里没有这个分支，事件到达后直接落空。要补的话，得先确认它能否映射到现有的 `UnifiedRequest`（官方只有 `member_openid`，没有 QQ 号，flag 结构也和 OneBot 不同）。

### 2.6 接收侧的字段级缺口

| 项 | 现状 |
|---|---|
| Markdown 接收 | 发送侧已接（`sendGroupMarkdown`），接收侧 `message_type=2` 未处理 |
| 引用消息 | `message_type=103` + `msg_elements` 未解析，收到只当普通文本 |
| 结构化卡片 | `message_type=3` + `ark_data` 未解析 |
| 附件 | `attachments` 字段未提取，图片消息的 URL 拿不到 |
| `@全体` | `<qqbot-at-everyone />` 未支持（需管理员，每群每天 1 次） |
| 图文卡片发送 | `msg_type=8` 未支持（发送侧只有 0 文本 / 2 Markdown / 7 富媒体） |

---

## 三、结论

**OneBot 侧基本齐了**：36 个「能接且该接」的标准 action，接了 34 个（2 个被合并覆盖）；18 个可用扩展接口接了 17 个（1 个是纯冗余）。
唯一结构性缺口是 `get_online_clients`，但接口本身不可用，不是框架的问题。

**官方侧 100 个接口接了 11 个（11%）**（2026-12-11 补了 5 个），但其中 53 个是频道线（QQ频道产品，与群聊无关），剩 47 个 v2 主线里接了 6 个。这个比例看着低，实际**不影响当前用法**——官方腿的定位是「发消息」，群管理、审核、成员数据全部走 OneBot（官方全是 openid，拿不到 QQ 号）。

原先判定「真正该补的只有 5 个」——**这 5 个已于 2026-12-11 全部补齐并实测通过**：

| 接口 | ctx 方法 | 实测 |
|---|---|---|
| `POST /v2/groups/{openid}/files` | `sendGroupMedia(groupId, url, fileType?)` | HTTP 200，URL 上传约 1s 返回 `file_info` |
| `POST /v2/users/{openid}/files` | `sendPrivateMedia(userId, url, fileType?)` | 同上（同一套逻辑，路径不同） |
| `DELETE /v2/users/{openid}/messages/{id}` | `deletePrivateMessage(userId, messageId)` | 端点存在，假 id 正确返回 `400 请求参数无效` |
| `GET /v2/users/{openid}/info` | `getOfficialUserInfo(userId)` | HTTP 200 / 261ms，昵称「凌墨问」+ 头像 + `allow_proactive_msg` |
| `GET /v2/groups/{openid}/info` | `getOfficialGroupInfo(groupId)` | HTTP 200 / 333ms，群名「2」+ 成员数 3 + 分类「游戏」 |

**富媒体走的是 URL 上传通道，不是分片四步。** 官方文档把分片上传写成「推荐」，
但对转发场景来说 URL 上传才是对的路：两条腿拿到的图片地址都是腾讯 CDN，
公网可访问，不需要先下载到本地。分片那条路只有「文件在本地」时才需要。

**实测推翻了三处按文档写的字段名**（这条值得记：文档和实际返回不一致）：

| 我按文档写的 | 实际返回 |
|---|---|
| `group_fingerprint` | `group_finger_memo` |
| `member_count` | `group_member_num` |
| 返回体含 `user_openid` | **没有**，只有 `username` / `avatar` / `allow_proactive_msg` |

另一个只有实测才知道的字段：`allow_proactive_msg`。官方单聊受被动回复窗口限制，
窗口外主动发需要它为 true —— 这是 OneBot 侧完全拿不到的信息。

**统一约定**：这 5 个方法插件只传 QQ 号，框架内部用 `mapping.userByQq()` /
`mapping.byGroupId()` 换 openid；**查不到映射就返回失败，绝不猜**。
`tests/context-official.test.ts` 里有 12 项断言盯着这条约定。

**事件侧的真缺口已补（2026-12-11）**：`GROUP_JOIN_REQUEST` 曾经是「收不到也没接」，而且原因比预想的严重——它属于 `GROUP_MEMBER_EVENT (1<<24)` 这个 intent，而默认 intents 只订阅了 `(1<<25)|(1<<26)`，**这个事件从来就没到过进程**。所以早期判断「能被收到但现在被整条丢弃」是错的，实际情况是从源头就断了。

现在这一路是完整的：

| 环节 | 实现 |
|---|---|
| 订阅 | 默认 intents 加 `1<<24`（`.env` 里 `QQH_OFFICIAL_INTENTS` 也要同步，环境变量优先级最高会盖掉默认值） |
| 解析 | `parseJoinRequest()` 把官方字段映射成 `UnifiedRequest`（`origin:'official'`） |
| 分发 | `onRequest` 回调 → `core.onOfficialRequest()` 反查 userId/groupId → `dispatchEvent` → `plugin_onrequest` |
| 拉取 | `GET /v2/groups/{openid}/join_request_list` → `ctx.listJoinRequests()` |
| 审批 | `POST /v2/groups/{openid}/approval_join_request/{member_openid}` → `ctx.approveJoinRequest()` |

**两条腿的凭据不能混用**，这是这块最容易写错的地方：

| | OneBot | 官方 |
|---|---|---|
| 凭据 | `flag`（字符串） | `joinRequestId` |
| 申请人 | QQ 号 | `member_openid`（没有 QQ 号） |
| 审批方法 | `ctx.setGroupAddRequest(flag, ...)` | `ctx.approveJoinRequest(openid, {joinRequestId, ...})` |
| 附加信息 | `comment`（附言） | `verifyInfo.verifyMessage` + `riskTips` |

拿错字段不会得到类型错误，只会收到一个「参数无效」。所以 `applyRequest` 先看 `origin` 再分支。

实测（2026-12-11）：`GET .../join_request_list?limit=20` → HTTP 200 `{"list":[],"next_cursor":""}`（该群当时无待审申请，端点与管理员权限均正常）。`intents=117440512` 被平台接受，`READY` 正常返回。

**`resolveGroupOpenid()` 让两个标识都能用**：官方事件只带 `group_openid`，而插件习惯传 QQ 群号，配对没成功的群如果只认 QQ 号就彻底批不了申请。按格式区分（openid 是 32 位大写十六进制，QQ 号是纯数字）是安全的。

**`riskTips` 只提醒不自动拒**：`top_tips` 是「命中风控规则」，`warning_tips` 只是「可疑」。后者误杀率不低，拒错的代价是一个真人被挡在门外，所以交给管理员人工确认。

**两侧能力是互补而非重复**：官方能做而 OneBot 做不到的（Markdown、按钮、@全体、主动消息额度），和 OneBot 能做而官方做不到的（真实 QQ 号、群成员全量、任意人私聊、撤回别人消息），共同构成这个双路框架的价值。
