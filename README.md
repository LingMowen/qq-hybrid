# qq-hybrid

**一个 QQ 号看、另一个机器人说。** 用真实 QQ 账号（OneBot）接收全部群消息与申请通知并执行账号操作，用 QQ 官方机器人把结果发回群里；插件只写业务，永远不碰 openid。

---

## 为什么拆两条腿

官方机器人收不到普通群消息（只有被 @ 的和私聊），个人号协议能收全量但发消息风险高。所以各取所长：

- **接收腿**：真实账号，收全量消息、收申请、审核入群加友、踢人、禁言、退群、取群列表
- **发送腿**：官方机器人，发群消息、Markdown、按钮回执、撤回自己发的消息

判据一句话：**官方 API 里没有的接口，一律走接收腿。**

代价是两条腿的 ID 体系不一致——官方接口只认 `group_openid`，而 openid 无法由群号反查。框架靠「两路看到同一句话」自动配对学习，学成了才发，没学成直接拒绝（不猜）。

---

## 架构

```
                    ┌──────────────────────────┐
   群里的真人  ───▶ │  QQ 服务端                │
                    └───────┬──────────┬───────┘
                            │          │
                  个人号协议 │          │ 官方机器人 API
                            ▼          ▼
              ┌──────────────────┐  ┌──────────────────────┐
              │ SnowLuma         │  │ api.bot.qq.com       │
              │ ws 127.0.0.1:3001│  │ wss api.sgroup.qq.com│
              └────────┬─────────┘  └──────────┬───────────┘
                       │                       │
        ┌──────────────┴───────────┬───────────┴──────────────┐
        │                          │                          │
        ▼                          ▼                          ▼
  ┌───────────┐            ┌──────────────┐           ┌──────────────┐
  │ 接收腿     │            │ 核心          │           │ 发送腿        │
  │ recv/     │──消息/申请─▶│ core/        │──要发群消息─▶│ recv/        │
  │ onebot.ts │   /通知     │ · mapping    │  （只给群号） │ official.ts  │
  │           │            │ · echo       │           │ + sender.ts  │
  │ 账号操作 ◀─┼────────────┤ · index      │           └──────────────┘
  └───────────┘   踢/禁言   └──────┬───────┘
                   /审核           │
                                   ▼
                          ┌─────────────────┐
                          │ 插件层            │
                          │ plugin/          │
                          │ 6 个钩子 + ctx    │
                          └─────────────────┘
                                   │
                          ┌────────▼────────┐
                          │ data/group-links│  群号 ↔ openid 映射
                          └─────────────────┘
```

关键点：**插件只拿到群号和 QQ 号**；群号到 openid 的翻译发生在 `sender` 内部。openid 不出现在插件、配置、日志的任何地方。

---

## 快速开始

需要 **Node 22.6 以上**（依赖 `--experimental-strip-types`）。

```powershell
git clone <repo> qq-hybrid
cd qq-hybrid
npm install

# 1) 填凭据。四个必填项见 config.example.md
copy .env.example .env      # 没有 .env.example 就照 config.example.md 手写一份

# 2) 启动
npm start
```

`npm start` 就是：

```
node --experimental-strip-types --no-warnings src/main.ts
```

看到下面两行说明两条腿都通了：

```
[ob] 已连接 ws://127.0.0.1:3001/
[off] READY, bot=天童爱丽丝(6937463993210628806), session=…
```

然后在要用的群里**正常说一句话**，两路都收到就会学出映射：

```
★ 新映射 群 1106748379 → C647DE8F888E91E0F59AF15719946A7B
```

没有这行之前，往那个群发消息会被拒绝——这是设计如此。

只读状态：

```powershell
npm run status     # 连上等约 6 秒，打印 JSON 后退出
```

### 常驻

```powershell
node scripts/start-detached.mjs      # 后台跑，日志进 logs/hybrid.log
npm run service:install              # 注册 Windows 计划任务 QQHybrid，开机+登录自启
npm run service:uninstall            # 反注册
npm run logs:rotate                  # 日志压缩清理（默认留 7 天、超 2 天压缩）
```

> 计划任务不重定向 stdout，所以它的日志不会进 `logs/hybrid.log`；要留文件就用 `start-detached.mjs`。

---

## 配置

三层，后面的覆盖前面的：

```
默认值（src/core/config.ts）  <  config.json  <  .env  <  同名环境变量
```

必填四项：`onebot.url`、`onebot.token`、`official.appId`、`official.clientSecret`，缺一个启动即退出。

完整键表、默认值、`.env` 变量对照、以及哪些项**不能**用环境变量覆盖，都在 **[config.example.md](./config.example.md)**。

---

## 目录结构

```
qq-hybrid/
├── src/
│   ├── main.ts              入口：装配、信号处理、status 子命令
│   ├── types/index.ts       全部共享类型
│   ├── core/
│   │   ├── config.ts        配置读取与校验（默认值就在这里）
│   │   ├── log.ts           日志（级别 / 标签 / 本地时间戳）
│   │   ├── token.ts         官方 access_token 刷新（提前 90 秒）
│   │   ├── dedup.ts         双路去重：同一条消息两侧都到，只处理一次
│   │   ├── echo.ts          回声抑制：挡住官方发出去又绕回来的那份
│   │   ├── http.ts          带超时与重试的 HTTP 封装
│   │   └── index.ts         核心装配：收 → 映射 → 路由 → 发
│   ├── recv/
│   │   ├── onebot.ts        接收腿：WS 客户端、重连退避、发 action
│   │   └── official.ts      发送腿：网关、鉴权、心跳、事件分发、交互
│   ├── route/
│   │   └── mapping.ts       群号 ↔ openid 映射，落盘 data/group-links.json
│   ├── send/
│   │   ├── official.ts      发消息的唯一出口：群号 → openid → 官方接口
│   │   ├── dispatch.ts      投递决策：被动回复还是主动消息
│   │   ├── limits.ts        频控、被动回复窗口与次数预算
│   │   ├── errors.ts        错误码归类与可读文案
│   │   ├── account.ts       门面：50 个方法转发到下面 8 个领域类
│   │   └── account/         OneBot 账号能力，按领域拆开
│   │       ├── base.ts      公共基类、共享失败记录槽
│   │       ├── request.ts   群成员管理与入群审核
│   │       ├── group.ts     群信息、公告、群设置、@全体
│   │       ├── member.ts    成员列表、详情、群荣誉、禁言名单
│   │       ├── file.ts      群文件
│   │       ├── message.ts   查消息、历史消息、精华、撤回、合并转发
│   │       ├── send.ts      发消息、发私聊、点赞
│   │       ├── profile.ts   登录信息、好友、资料卡点赞、最近会话
│   │       ├── media.ts     语音、图片、登录凭据
│   │       ├── mappers.ts   原始响应 → 对外类型的转换
│   │       └── types.ts     这层的全部类型
│   └── plugin/
│       ├── context.ts       插件上下文 ctx 的实现（50 多个方法）
│       └── loader.ts        发现、加载、分派、错误隔离
├── tests/                   测试，13 个文件 184 项断言
├── plugins/                 插件目录，一个子目录一个插件
│   ├── admin-review/        入群审核（含 dry-run 自测）
│   ├── auto-approve/        自动审核（黑名单 + 人数上限）
│   ├── demo-commands/       最小指令示例
│   ├── self-check/          自检
│   ├── version-monitor/     DSH 版本监控（要点按钮、每群图片/文字）
│   ├── settings-center/     设置中心：把各插件的设置渲染成群内面板
│   └── group-admin/         群聊管理（禁言/踢人/头衔 + 27 项群事件开关）
├── scripts/                 运维脚本（日志滚动、计划任务、探测、测试运行器）
├── data/                    运行时数据（映射表），不入库
├── logs/                    日志输出，不入库
├── docs/                    文档
├── config.example.md        配置键表与示例
└── package.json
```

`send/account.ts` 只是门面，具体行为都在 `send/account/` 下的领域文件里。
新增一个账号方法要动三处：领域文件加实现 → 门面加转发 → `plugin/context.ts` 挂到 `ctx`。
详见 [记忆文档 §十一](./docs/memory/key-facts.md)。

---

## 文档

| 文档 | 内容 |
|---|---|
| [运维手册](./docs/project/ops-manual.md) | 两条腿分工、启动停止、日志与滚动、四类常见故障（OneBot 连不上 / 官方 token / 群发不出去 / 插件没反应）、外部依赖与端口 |
| [插件开发指南](./docs/project/plugin-guide.md) | 三十秒上手、六个钩子、`ctx` 方法、为什么插件不接触 openid、调试 |
| [接口契约](./docs/project/interface-contract.md) | **唯一真相**：钩子与 `ctx` 的完整签名、数据结构、必须守住的规则、群能力三档 |
| [架构设计](./docs/project/design/architecture.md) | 分层与数据流 |
| [映射机制](./docs/project/design/mapping.md) | 配对窗口、冲突解决、手工标注 |
| [文档总索引](./docs/README.md) | 全量文档导航 |

---

## 外部依赖

| 依赖 | 用途 | 端口 |
|---|---|---|
| [SnowLuma](https://github.com/SnowLuma/SnowLuma) | OneBot 实现，提供真实账号能力 | WS 服务端 `127.0.0.1:3001` |
| QQ 开放平台 | 官方机器人接口 | `api.bot.qq.com`、`wss://api.sgroup.qq.com/websocket` |
| kakake | 另一个既有服务，本项目**不接触** | `127.0.0.1:6700`（SnowLuma 连它，与本项目无关） |

SnowLuma 的 token 在它自己的配置里：`config/onebot_3444282004.json` → `networks.wsServers[0].accessToken`，要和 `.env` 的 `QQH_ONEBOT_TOKEN` 一致。

---

## 群聊管理的能力边界

`plugins/group-admin` 提供了禁言 / 解禁 / 全体禁言 / 踢人 / 设管 / 撤管 / 群名片 / 头衔 / 改名 / 撤回 / 统计 / 记录 / 开关 / 群发，以及 27 项按群开关的自动动作。**它有三条硬边界，必须在用之前知道**：

| 边界 | 表现 | 原因 |
|---|---|---|
| 群管动作只有普通 QQ 号能做 | 禁言/踢人失败时会回「普通 QQ 号那条腿没连上」 | 官方机器人没有这些接口 |
| 群事件只有普通 QQ 号能收到 | 官方机器人在线、OneBot 掉线时，入群欢迎**静默不触发** | `UnifiedNotice.origin` 只可能是 `onebot`，官方侧不推 notice |
| 8 项功能需要外部服务 | 打开时回执会写「当前未接入」，不会假装生效 | 图片鉴黄、视频解析、伪造聊天、表情制作、图转直链、问答、马甲系统、入群验证 |

定时任务（整点报时、群聊续火）跑在插件自己的 60 秒对表里，`plugin_cleanup` 会清掉定时器。框架目前没有独立调度器——只有一个插件要定时，先不把它塞进框架。

`@` 某人的消息一律走 `ctx.sendGroupMsg`（普通 QQ 号），因为 @ 靠消息段实现，官方机器人不认识它，发过去会变成字面量。

---

## 不做的事

- 不改 `src/` 之外的协议实现，不去逆向官方接口的私有能力
- 不在没有映射的情况下猜着发（宁可发不出去，也不发错群）
- 不碰 kakake 的端口与配置
- 插件层不引入 openid 概念
