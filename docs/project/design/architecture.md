# 架构总览

> 收端 OneBot，发端官方机器人。核心难点不是连两边，而是**两边对同一个群用的是不同的 id**。

---

## 1. 形态

```
        群成员
          │
          ▼
 ┌────────────────────┐
 │  OneBot 收端        │  NapCat / SnowLuma 反向 WS
 │  全量群消息 / 通知    │  group_id（数字）、user_id（数字）
 └────────┬───────────┘
          │ Envelope（归一化）
          ▼
 ┌────────────────────┐
 │  内核               │  映射表 · 投递决策 · 频控预算
 └────────┬───────────┘
          │ REST
          ▼
 ┌────────────────────┐
 │  官方发端           │  api.bot.qq.com
 │  群聊 / 单聊 / 按钮  │  group_openid（32 位串）、msg_id + msg_seq
 └────────────────────┘
```

---

## 2. 三个绕不过去的事实

这三条不是"注意事项"，是决定框架形状的硬约束。

### 2.1 官方只能用 openid 发，而你手里只有群号

OneBot 用 `group_id = 888888`，官方用 `group_openid = "A1B2..."`。
官方文档里**没有任何接口**能用群号换 openid —— 只能从事件里被动学。

详见 [mapping.md](mapping.md)。

### 2.2 `GROUP_ADD_ROBOT` 只给 openid，不给群号

```json
{
  "group_openid": "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4",
  "op_member_openid": "...",
  "timestamp": 1784570534
}
```

官方知道机器人进了哪个群，但不告诉你那是什么群。
OneBot 那边恰好反过来：知道群号，不知道 openid。

**两条路各自只有半个答案** —— 所以必须双路取证（时间配对 + 内容比对 + 人工标注）。

### 2.3 官方机器人必须自己在群里

只能往它已加入的群发消息。收端看到 A 群的消息，如果官方机器人不在 A 群，这条就发不回去。

> 「收到什么就能发到哪里」是**假命题**。投递前必须校验映射表。

---

## 3. 与 kakake 双生插件的关系

kakake 有专门为这个场景design的插件类型：**双生插件（`sssx-` 前缀）**。

它的机制正好是「一份代码，同时挂在 OneBot 和官方机器人两条连接上」：

| 能力 | 怎么用 |
|---|---|
| 判别协议 | `ctx.frameworkEnv.protocol` → `'onebot'` \| `'qq_official'` |
| 事件标记 | `event.onebot === true` / `event.qq_official === true` |
| 出站分流 | `ctx.actions.call(action, params)`，框架按连接类型自动路由 |
| 数据隔离 | 每个账号一份实例，`ctx.dataPath` 各存各的 |

**但注意**：不是"一个实例同时收两边"，是**两边各开一份实例**，`plugin_init` 各调一次。

这带来一个必须处理的问题：**映射表不能放在 `ctx.dataPath`**，否则两个实例互相看不见。方案见 [integration-kakake.md §4](integration-kakake.md)。

---

## 4. 模块划分

下面是**实际代码结构**（按 `src/` 真实目录生成，不是规划稿）。行数是当前值，
改代码后不必同步这个数字，但文件存在与否必须对得上。

```
src/
├── main.ts                    入口：加载配置、装插件、起框架
├── types/index.ts             全部共享类型（消息、映射、配置、交互、发送结果）
├── core/
│   ├── config.ts              配置加载与校验（环境变量 > config.json > 默认值）
│   ├── log.ts                 结构化日志（本地时间戳，按 scope 分）
│   ├── token.ts               官方 AccessToken，2 小时刷新，提前 90 秒
│   ├── dedup.ts               双路去重：同一条消息两侧都会到，只处理一次
│   ├── echo.ts                回声抑制：机器人自己发的消息不再触发插件
│   ├── http.ts                带超时与重试的 HTTP 封装
│   └── index.ts               HybridCore：组装全部模块，对外只暴露它
├── recv/
│   ├── onebot.ts              OneBot v11 客户端（收事件）+ callAction（发 action）
│   └── official.ts            官方 WebSocket 客户端（OP10/2/6/11、事件分发、交互）
├── route/
│   └── mapping.ts             群号 ↔ group_openid、QQ ↔ openid 的配对与持久化
├── send/
│   ├── official.ts            官方发送（文本 / Markdown / 富媒体 / 按钮 / 撤回）
│   ├── dispatch.ts            投递决策：被动回复还是主动消息
│   ├── limits.ts              频控、被动回复窗口与次数预算
│   ├── errors.ts              错误码归类与本机可读文案
│   ├── account.ts             门面：50 个方法转发到下面 8 个领域类
│   └── account/               OneBot 的账号级能力，按领域拆开
│       ├── base.ts            共用基类：一次 action 调用 + 共享失败记录槽
│       ├── request.ts         群成员管理与入群审核
│       ├── group.ts           群本身：信息、公告、设置、@全体
│       ├── member.ts          群成员：列表、详情、荣誉、禁言名单
│       ├── file.ts            群文件
│       ├── message.ts         历史消息与消息查询
│       ├── send.ts            发送与点赞
│       ├── profile.ts         账号自身、好友、陌生人资料、最近会话
│       ├── media.ts           语音、图片、登录凭据
│       ├── mappers.ts         原始响应 → 对外类型的转换（纯函数）
│       └── types.ts           这一层的全部类型
├── plugin/
│   ├── loader.ts              插件发现、加载、错误隔离
│   └── context.ts             暴露给插件的 ctx（50 多个方法）
└── tests/ 之外：tests/ 在项目根
```

### 4.1 为什么 `send/account.ts` 是门面而不是集中实现

`send/account.ts` 从 2342 行拆成了「1 个门面 + 8 个领域类 + 映射层 + 类型层」。
门面里只剩 50 个单行转发：

```ts
getGroupInfo(groupId: string) {
  return this.group.getGroupInfo(groupId);
}
```

**为什么保留这一层转发**：`PluginContext` 的 50 多个方法名是对插件的公开契约
（`ctx.getGroupInfo(...)`）。如果让插件改写成 `ctx.account.group.getGroupInfo(...)`，
那是破坏性变更，插件代码也会变长。模块化要的是实现分文件，不是把公开 API 拆碎。

转发方法**不写返回类型**，交给 TypeScript 从领域类推断——领域类的返回类型就是
原来那个，推断结果等价，还能少一层重复声明（早先照抄返回类型时，`Promise<ApproveResult>`
这类名字都需要额外 import 进来）。

### 4.2 8 个领域类共享一个失败记录槽

`base.ts` 导出 `ErrorSink { lastError }`，门面构造时 `createErrorSink()` 建**一次**，
传给全部 8 个领域类。它们不各自继承出私有字段。

差别是实测出来的：继承私有字段的写法看起来一样、跑起来也「有值」，但
`clearLastError()` 只能清掉当前领域自己那份。插件先调群接口失败、再清一次、
再调资料接口，查到的会是群那次留下的旧错误——比没有这个字段更误导。

`call()` 成功时**不清** sink：调用方可能想统计「这一批里有几次失败」，逐次清掉
就看不到了。只在真的失败时覆盖成最新那条。

### 4.3 `--experimental-strip-types` 带来的硬约束

运行方式是 `node --experimental-strip-types`，那是 **strip-only** 模式：只删类型、
不做任何代码转换。因此**不能用构造函数参数属性**：

```ts
// 不行，运行时报 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX
constructor(protected readonly transport: ActionTransport) {}

// 只能这样
protected readonly transport: ActionTransport;
constructor(transport: ActionTransport) { this.transport = transport; }
```

同理 `enum`、`namespace`、装饰器参数元数据在这个模式下也都不可用。
**这条 `tsc` 查不出来，只有实际跑才炸**——所以每次改完都要真启动一次。

### 4.4 哪些是宿主无关的

`route/`、`types/`、`send/official.ts`、`send/dispatch.ts`、`send/limits.ts`
与宿主无关，无论挂 kakake 还是自建进程都能直接复用。`send/account/` 反过来——
它整层都依赖 OneBot 协议端存在。

---

## 5. 一次完整往返

```
1. 群里有人发「/投票 开始 今晚吃什么」
2. OneBot 收到 message/group：group_id=888888, user_id=10001, message_id=8888
3. normalize → Envelope{channel:'onebot', groupId:888888, triggerId:'8888', text:'/投票 开始 今晚吃什么'}
4. bus 派发给业务层
5. 业务产出回复，调 deliver({ target:{groupId:888888}, replyTo:{triggerId:'8888'}, message:{kind:'text',...} })
6. resolver：888888 → 查映射 → group_openid = "A1B2..."
   └─ 查不到 → 立即失败 UNMAPPED_GROUP + 告警（绝不猜）
7. 判断被动窗口：距事件 < 60 分钟 且 该 triggerId 已用 < 5 次 → mode=passive
8. 组装请求：{ content, msg_type:0, msg_id:'8888', msg_seq: nextSeq('8888') }
9. POST /v2/groups/{group_openid}/messages
10. 记录结果、扣预算、msg_seq++
```

---

## 6. 投递决策表

| 条件 | 动作 |
|---|---|
| openid 已知 + 窗口内 + 次数未用尽 | **被动回复**（带 `msg_id` + 递增 `msg_seq`） |
| openid 已知 + 窗口过期/次数用尽 | 主动消息（查 1000/群/天 与 QPM） |
| openid 未知 | **拒绝投递**，记 `UNMAPPED_GROUP`，提示补映射 |
| 多个官方机器人可用 | 按 `preferredBot` 配置 |

---

## 7. 频控与时效（摘要）

| 项 | 数字 |
|---|---|
| 群被动回复有效期 | 60 分钟 |
| 群被动回复次数 | 5 次（管理员 50 次） |
| 单聊被动 | 60 分钟 / 4 次 |
| 群主动消息 | 60 qpm / 20 qpm 单群 / 1000 条每天每群 |
| 按钮响应 | 3 秒内 |
| AccessToken | 7200 秒，提前 60 秒刷新 |

完整数字见 [../reference/notes/constraints.md](../../reference/notes/constraints.md)。

---

## 8. 部署形态

```
┌──────────────────────────────────────────┐
│              同一台机器                    │
│                                          │
│  NapCat ──反向WS──► kakake :8787          │
│                      │                   │
│                      ├─ sssx-plugin-hybrid（收 OneBot）
│                      │        │           │
│                      │        ▼           │
│                      │   data/hybrid-shared/group-links.json
│                      │        ▲           │
│                      └─ sssx-plugin-hybrid（发官方）
│                               │           │
└───────────────────────────────┼───────────┘
                                ▼
                        api.bot.qq.com
```

两套凭据互不相干：

- NapCat：OneBot `accessToken`（当前为空，只监听本机）
- 官方机器人：`appId` `1904990250` + `clientSecret`

---

## 9. 凭据管理

**不要**把 `appSecret` 写进代码或提交进仓库。

推荐从环境变量读：

```bash
QQ_BOT_APP_ID=1904990250
QQ_BOT_CLIENT_SECRET=<secret>
```

当前 kakake 把 `appSecret` **明文**存在它自己安装目录下的 `data/connections.json` 里（不是本项目的 `data/`）—— 那是宿主的行为，本框架不复刻。

---

## 10. 实现顺序

按这个顺序做，每一步都能独立验证：

```
1. 打通 token
   └─ 验证：能拿到 access_token，打印 expires_in

2. 手工标注一条映射
   └─ 验证：group-links.json 里有记录

3. 发一条纯文本到测试群
   └─ 验证：群里真的收到

4. 接 OneBot 事件，能打印出 Envelope
   └─ 验证：群里说话，日志有 groupId + text

5. 串起来：OneBot 收到 → 官方发出
   └─ 验证：@机器人 后，官方机器人回话

6. 做被动回复（带 msg_id + msg_seq）
   └─ 验证：同一 triggerId 连发两条，第二条不失败

7. 做映射自动学习（手段 A）
   └─ 验证：把机器人拉进一个新群，日志出现 paired

8. 做频控预算
   └─ 验证：超限被拦住而不是被平台打回

9. 按钮交互（可选）
   └─ 验证：点击 3 秒内有响应
```

**第 2 步不要跳过。** 先用人工标注跑通发送，再去啃自动学习——否则调试时分不清是映射问题还是发送问题。

---

## 11. 明确不做的事

- 不接管现有 `kakake-plugin-vote`（继续跑 OneBot）
- 不替代 NapCat / SnowLuma（它继续负责登录与协议）
- 不做消息持久化（业务插件自己决定）
- 不做 Web 管理界面（先用 kakake 自带的）
