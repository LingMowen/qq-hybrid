# 架构总览

`qq-hybrid` 是独立运行的 Node.js 进程。OneBot 真实账号和 QQ 官方机器人都能收事件，也都有发送能力。**同一个群在两条通道上的标识不同，消息 ID 也不能跨通道使用。**

## 1. 形态

```text
OneBot 协议端  ←── WebSocket 客户端 ──→ OneBotReceiver  ─┐
QQ 官方网关    ←── WebSocket 客户端 ──→ OfficialReceiver ─┤
                                                        ▼
                                       HybridCore → 插件钩子 / ctx
                                           │            │
                                  映射与在群状态     发送或群管
                                                        │
                                  ┌─────────────────────┴──────────────┐
                                  ▼                                    ▼
                         OfficialSender                          OneBot action
                         QQ 官方 REST                       复用 OneBot 连接
```

[入口](../../../src/main.ts)构造一个 [HybridCore](../../../src/core/index.ts)，两个接收器共用映射、群门禁和插件实例。框架主动连接配置指定的 OneBot WebSocket 地址，另行连接官方网关。早期的 [kakake 双生插件方案](integration-kakake.md)已放弃，部署时不需要 kakake 或跨实例共享目录。

## 2. 三个绕不过去的事实

### 2.1 群号与 openid 需要显式绑定

OneBot 给出 `group_id` 和 `user_id`，官方侧使用群和用户的 openid。`GROUP_ADD_ROBOT` 能说明机器人进入了哪个 `group_openid`，但事件里没有对应群号。两群可以同时出现相同文本，连随机挑战串也能被转发。

[MappingStore](../../../src/route/mapping.ts) 的 `feed()` 只记录观测和候选。运维可通过 `core.issueMappingChallenge(groupId)` 取挑战串，自行发到目标群，再用 `core.pendingMappingChallenges()` 核对候选。签发本身不发消息。人工核对后调用 `core.confirmMapping(...)` 写入 `manual` 群映射。用户绑定另走 `core.mapping.upsertUser(...)`。详见[映射方案](mapping.md)。

### 2.2 有映射还要确认机器人在群

[GroupAccess](../../../src/route/group-access.ts) 按群 openid 记录成员关系。官方群消息、官方入群申请、`GROUP_ADD_ROBOT` 和 `GROUP_MSG_RECEIVE` 提供在群证据。`GROUP_DEL_ROBOT` 将该群标为不在群。旧按钮点击本身不会重新放行业务。

- 按普通群号查询先要能解析出 openid。缺少映射时，群号路径过不了门禁，也不能靠切到 OneBot 发出去。
- 已知群 openid 可以直接查在群状态。**官方群消息即使只有 `groupOpenid` 也可能到达插件**。当 `msg.kind === 'group'` 且缺少 `msg.groupId` 时，[`ctx.reply()`](../../../src/plugin/context.ts) 返回 `ok: false` 并提示先确认群映射，即使已知发送者的 QQ 号也不会转为私聊。
- 在群和不在群分别缓存 60 秒和 30 秒。缓存失效后查 `getBotState()`，相同 openid 的并发查询共享结果。查询故障时沿用上次状态 10 秒，没有历史状态则拒绝。查询期间若有新的成员关系事件，以事件为准。

OneBot 的群申请、带群号的通知、群动作以及群消息发送也受门禁约束。`guardGroupActions()` 处理只有申请 `flag` 或消息 ID 的动作时，会先追溯目标群。映射里的 L1/L2/L3 描述接收能力，不能代替在群判断。

### 2.3 机器人在群与操作者有权限是两件事

插件用 `ctx.userLevel(msg)` 取身份，用 `ctx.allowAtLeast(msg, need)` 判断命令权限。等级从低到高为 `member`、`admin`、`owner`、`botAdmin`。全局 `admin.qqs` 和 `admin.openids` 名单优先于群内角色。`senderKey` 优先取 QQ 号，其次取用户 openid，绑定补齐后可能变化。

普通消息钩子应自行检查命令权限。`ctx.reply()` 的群分支和 `ctx.replyMarkdown()` 从本条消息计算 `fromAdmin`，随此次发送传入。直接调用其他发送入口不会自动继承上一条消息的身份。管理员豁免仅影响业务层每群每分钟条数，不解除在群检查、默认内容去重或官方主动配额。

## 3. 模块划分

| 位置 | 职责 |
|---|---|
| [core/](../../../src/core/) | 配置、日志、令牌、HTTP、回声抑制、双路去重与进程内各模块的组装 |
| [recv/](../../../src/recv/) 与 [types/](../../../src/types/index.ts) | 两个 WebSocket 客户端，归一化为 `UnifiedMessage`、`UnifiedRequest`、`UnifiedNotice`、`UnifiedInteraction` 等类型 |
| [route/](../../../src/route/) | 映射持久化、挑战候选、在群状态与 OneBot 群动作检查 |
| [send/](../../../src/send/) | 群级发送策略、官方 REST、主动配额、OneBot 账号门面与错误处理 |
| [plugin/](../../../src/plugin/) | 插件上下文、分发、群管、热重载与 cron 调度 |
| [render/](../../../src/render/) | Markdown、更新日志与图片卡片渲染 |

### 3.1 为什么保留账号门面

[OneBotAccount](../../../src/send/account.ts) 将请求转给 [account/](../../../src/send/account/) 下的 request、group、member、file、message、send、profile、media 八个领域类。实现可以拆分，插件仍能直接调用 `ctx.getGroupInfo(groupId)`。八个类共用一个 `ErrorSink`，失败会覆盖最近一次错误，成功不清空。需要判断某一轮调用是否出错时，可在这一轮开始前用 `clearLastError()` 清掉旧记录。

### 3.2 运行时约束

[启动脚本](../../../package.json)使用 `node --experimental-strip-types` 直接运行 TypeScript。该模式只擦除类型。需要生成赋值语句的构造函数参数属性不适用，应显式声明字段并在构造函数中赋值。仅做类型检查无法验证实际加载路径。

## 4. 一次完整往返

以已绑定群中的一条普通群消息为例。

1. 接收器生成 `UnifiedMessage`，保留 `origin` 和该来源的 `id`。内核跳过自身消息，按已有映射补齐群号和 QQ 号。
2. OneBot 侧先过滤已记录的官方发送回声。其余消息交给 `mapping.feed()` 观测，再检查在群状态。
3. [双路去重](../../../src/core/dedup.ts)在 1.2 秒内比较不同来源的群号、发送者标识和归一化正文。缺少群号、发送者或正文时不判重。两边身份尚未对齐时，同一条消息仍可能被处理两次。
4. [加载器](../../../src/plugin/loader.ts)使用分发开始时的插件快照，按清单 `priority` 降序调用可用插件的 `plugin_onmessage`，同优先级保持加载顺序。事件采用相同顺序。某个钩子返回 `true` 就停止往后分发。申请、通知、互动优先走各自的专用钩子，缺少专用钩子时才回落到该插件的 `plugin_onevent`。
5. 插件调用 `ctx.reply(msg, text)`。如果本次处理的是官方事件且有用户消息 ID，发送器可带 `msg_id` 和默认递增的 `msg_seq`。如果处理的是 OneBot 副本，**OneBot 的 `message_id` 不会变成官方 `msg_id`**，官方文本发送按主动消息处理。
6. 发送通过群级策略后，官方发送器按群号查映射，向 `POST /v2/groups/{group_openid}/messages` 投递。成功后记账并登记回声。普通文本失败时按下表判断是否再用真实账号发送。

## 5. 投递决策表

| 插件调用或操作 | 路径和条件 |
|---|---|
| `ctx.sendToGroup()`、有群号的 `ctx.reply()` | 普通群文本先走官方。官方失败、且 `fallback.enabled` 与 `onebot.allowSend` **都已开启**时，满足任一条件即可考虑 OneBot，即剩余有效额度不高于阈值（默认 1），或 `shouldFallback()` 命中。回退前再次检查在群状态，发送者会改变。两个开关默认都是 `false`：账号腿默认只做操作（`@全体`、撤回、禁言、踢人、审核、查询），不发言。 |
| 带按钮的群文本、Markdown、本地图片、URL 群媒体 | 走官方，经过群级策略，不自动改成 OneBot 纯文本。 |
| `ctx.replyByEvent()` | 官方 `event_id` 被动回复。允许重复内容，仍计入群级条数。需要 ACK 的互动由内核先发起回执，不等待插件处理。 |
| `ctx.sendGroupMsg()` | 走 OneBot `send_group_msg`，与其他群消息共用群级策略；`onebot.allowSend` 关闭时纯文本直接返回失败、不发起请求，但**含 `at` 段的消息段照样发出**（`@全体`、入群欢迎 `@` 新人只能由真实账号发，官方腿不支持任意 `@`）。 |
| `ctx.sendPrivate()`、有 QQ 号的私聊文本回复 | 走 OneBot 真实账号；受 `onebot.allowSend` 约束（默认关）。官方私聊媒体与官方私聊撤回需另查用户 openid 映射。 |
| 成员禁言、踢人 | [群管模块](../../../src/plugin/moderation.ts)优先尝试在线且标识齐全的 OneBot，有群和成员 openid 时可改走官方。全群禁言只走 OneBot。 |
| `ctx.moderation.recall()` | 只走消息的 `origin` 对应通道。来源缺失或非法时直接返回 `ok: false, via: 'none'`，不试投另一条通道。 |

[调度器](../../../src/send/dispatch.ts)的 `shouldFallback()` 识别 `40034100`、`40034105`、`40034128`、`40034103`、配额不足、官方通道异常和映射拒绝标记。它只负责分类，不能越过前置群门禁。具体插件接口见[接口契约](../interface-contract.md)。

## 6. 频控与时效

| 层次 | 本地实现 |
|---|---|
| 群级业务策略 | 默认每群每分钟 5 条，默认 60 秒内同群同内容去重。开启去重且未要求允许重复时，在途同文共用一次发送。成功时后续调用在调度器层得到 `deduped: true`，失败时共享失败结果。 |
| [官方主动配额](../../../src/send/limits.ts) | 默认全局每分钟 60 条、单关系每分钟 20 条、每个关系北京时间每日 1000 条。主动发送先同步预占，成功按完成时间记账，失败释放。本地图片在上传前预占。 |
| [官方被动回复](../../../src/send/official.ts) | 请求中有 `msg_id` 或 `event_id` 时不扣本地主动额度。消息 POST 的网络重试次数为被动 1 次、主动 0 次。发送路径没有按本地时钟或回复次数自动转主动的步骤，平台仍可能拒绝。 |
| [AccessToken](../../../src/core/token.ts) | 按返回的 `expires_in` 计算有效期，缺省 7200 秒。取用时若剩余不超过 90 秒就刷新，并发刷新共享同一请求。 |

业务条数和官方主动额度都计入在途请求，防止并发发送同时占用最后一个名额。配额计数与回复序号保存在进程内，重启会清空本地记录，平台侧限制仍然有效。

## 7. 启动、重载与停止

- **启动**。入口切到项目根目录，读取配置。常驻模式初始化日志并校验配置，随后 `core.start()` 加载插件、按配置启动热重载和任务调度，再连接两条 WebSocket。`npm run status` 只读本地静态信息，提前返回，不连接通道或初始化插件。
- **钩子与任务**。`PLUGIN_HOOK_TIMEOUT_MS` 默认 20 秒。超时只结束框架的等待，原 Promise 仍可能产生副作用。消息分发可继续处理下一个插件。[调度器](../../../src/plugin/scheduler.ts)保留同一任务的运行锁直到实际结束。
- **热重载**。[重载器](../../../src/plugin/hot-reload.ts)按目录指纹判断变更，先暂停旧实例，等待在途工作结束并执行清理，再加载新版。排空、清理或初始化仍在运行时保持隔离。清理明确失败后释放目录锁，可再尝试清理。新版加载失败且没有未完成的初始化时，才尝试恢复旧版。
- **插件设置**。同一插件的修改串行执行。按 schema 校验后试载，成功才原子保存到 `data/plugin-settings/`。试载失败保留原设置。关闭热重载时可直接保存，返回 `reloaded: false`。
- **停止**。`SIGINT` 或 `SIGTERM` 触发 `core.stop()`。内核停止调度和文件监听，暂停插件，限时等待收尾，卸载插件后关闭两条连接。明确失败的清理重试一次。入口关闭日志后退出，仍有插件未完成清理时返回非零退出码。

## 8. 部署与凭据

[配置加载器](../../../src/core/config.ts)按环境变量、`config.json`、默认值的优先级取值。入口读取 `.env` 时只补充尚未设置的环境变量。OneBot 使用 `QQH_ONEBOT_URL` 和 `QQH_ONEBOT_TOKEN`，官方侧使用 `QQH_OFFICIAL_APP_ID` 和 `QQH_OFFICIAL_SECRET`。密钥不要写进代码或文档。

群和用户映射默认保存在 `data/group-links.json`。OneBot 协议端负责真实账号登录，框架负责连接和分发。部署与排查见[运维手册](../ops-manual.md)，插件开发见[插件指南](../plugin-guide.md)，设计取舍见[决策记录](../decisions.md)。
