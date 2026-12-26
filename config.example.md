# 配置说明（config.example.md）

这是**配置说明文档**，不是能被程序读取的配置文件——JSON 不允许写注释，所以键的作用写在这里。

实际的配置文件放在项目根：`config.json`。没有这个文件也能启动，内置默认值会生效（但凭据必须在环境变量里给，否则启动校验过不去）。

值从哪来，优先级从高到低：

1. **环境变量**（`QQH_*`，见每行「环境变量」列）
2. **`.env` 文件**（放在**仓库根**，不是当前工作目录；已存在的环境变量不会被覆盖）
3. **`config.json`**（按 `cwd/config.json` 解析，`src/main.ts` 启动时会把 cwd 切到项目根）
4. **内置默认值**（下表「默认值」列）

`config.json` 是**深度合并**：只覆盖你写出来的键，没写的继续用默认值。

---

## onebot —— 接收腿（真实账号 / SnowLuma）

| 键 | 类型 | 默认值 | 环境变量 | 必填 | 作用 |
|---|---|---|---|---|---|
| `onebot.url` | string | `ws://127.0.0.1:3001/` | `QQH_ONEBOT_URL` | **是** | SnowLuma 的 WS **服务端**地址。本项目作为客户端连过去，属于并行旁听，不改 SnowLuma 任何配置 |
| `onebot.token` | string | `""` | `QQH_ONEBOT_TOKEN` | **是** | WS 鉴权 token。必须等于 SnowLuma `config/onebot_3444282004.json` 里 `networks.wsServers[0].accessToken`。客户端同时用 `?access_token=` 和 `Authorization: Bearer` 两种方式带上 |
| `onebot.selfId` | string | `""` | `QQH_ONEBOT_SELF_ID` | 否 | 接收腿机器人自己的 QQ 号（当前是 `3444282004`）。用来给消息标 `isSelf`。注意：**自己发的消息不会被丢弃**，它是双路配对的证据，防自激由上层按 `isSelf` 处理 |
| `onebot.allowSend` | boolean | `false` | 无 | 否 | 是否允许这个真实 QQ 号**发聊天消息**。默认关：私聊发送、群聊纯文本与纯 `text` 段、以及官方失败后的自动回退都会被挡下，错误前缀是 `QQ 号聊天发送已关闭`。**含 `at` 段的消息段照常放行**（`@全体`、入群欢迎 `@` 新人），撤回、禁言、踢人、入群审核、群资料与成员查询也不受影响。理由见 [决策](docs/project/decisions.md) |

## official —— 发送腿（官方机器人）

| 键 | 类型 | 默认值 | 环境变量 | 必填 | 作用 |
|---|---|---|---|---|---|
| `official.appId` | string | `""` | `QQH_OFFICIAL_APP_ID` | **是** | QQ 开放平台的机器人 AppID |
| `official.clientSecret` | string | `""` | `QQH_OFFICIAL_SECRET` | **是** | AppSecret。用来换 access_token：`POST https://api.bot.qq.com/app/getAppAccessToken` |
| `official.intents` | number | `100663296` | `QQH_OFFICIAL_INTENTS` | 否 | WebSocket 事件订阅位。默认值 = `(1<<25) \| (1<<26)` = `GROUP_AND_C2C_EVENT \| INTERACTION`，即群与单聊事件 + 按钮交互 |
| `official.sandbox` | boolean | `false` | **无**（只能写进 config.json） | 否 | 是否走沙箱环境。**这一项没有环境变量覆盖**，要改只能改 `config.json` |

## mapping —— 群号 ↔ group_openid 映射

| 键 | 类型 | 默认值 | 环境变量 | 必填 | 作用 |
|---|---|---|---|---|---|
| `mapping.file` | string | `data/group-links.json` | 无 | 否 | 映射表落盘位置，相对项目根。启动时读入内存，改动要重启进程才生效 |
| `mapping.pairWindowMs` | number | `5000` | 无 | 否 | 双路自动配对的时间窗（毫秒）。两条腿各自收到「内容归一化后相同」的消息，且时间差在这个窗口内，才认定为同一个群。窗口越大越容易配上，也越容易把不同群同时说的同一句话错配 |
| `mapping.queueSize` | number | `200` | 无 | 否 | 等待配对的候选队列长度。太小会在消息密集时过早丢弃候选 |

## fallback —— 官方失败时的自动回退

| 键 | 类型 | 默认值 | 环境变量 | 必填 | 作用 |
|---|---|---|---|---|---|
| `fallback.enabled` | boolean | `false` | 无 | 否 | 官方腿发不出去时，是否自动改用真实 QQ 号发送。**默认关**：回退等于顶着用户自己的号在群里发言，没有机器人标识。开着它必须同时把 `onebot.allowSend` 设为 `true`，否则回退这一步照样发不出去 |
| `fallback.threshold` | number | `1` | 无 | 否 | 剩余有效额度**不高于**这个数就提前回退，不必再撞一次频控。`0` = 撞到频控才回退，`1` = 至少留一条余量 |

## plugin —— 插件

| 键 | 类型 | 默认值 | 环境变量 | 必填 | 作用 |
|---|---|---|---|---|---|
| `plugin.dir` | string | `plugins` | 无 | 否 | 插件根目录，相对项目根。只扫描其下的**子目录**，`.` 和 `_` 开头的目录跳过 |
| `plugin.config` | object | `{}` | 无 | 否 | 按插件目录名分组、覆盖该插件 `plugin.json` 里 `defaults` 的值 |

`plugin.config` 的形状：

```json
{
  "plugin": {
    "config": {
      "demo-commands": { "menuTitle": "群助手指令" },
      "auto-approve": { "autoApprove": false }
    }
  }
}
```

键是**插件目录名**（不是 `displayName`）。每个插件的可用键见它自己的 `plugin.json` 的 `defaults`。

## log —— 日志

| 键 | 类型 | 默认值 | 环境变量 | 必填 | 作用 |
|---|---|---|---|---|---|
| `log.level` | `"debug" \| "info" \| "warn" \| "error"` | `"info"` | `QQH_LOG_LEVEL` | 否 | 最低输出级别。`debug` 会打出每条消息、每次心跳，排查时才开 |
| `log.file` | string | 未设置（只写 stdout） | 无 | 否 | 设了就把日志同时追加到这个文件 |

> **当前实现状态（2026-12-10 核实）**：`src/core/log.ts` 里定义了 `initLog()` / `closeLog()`，但 `src/main.ts` **没有调用**它们。所以现阶段 `log.level` 与 `log.file` 写进配置也**不会生效**——日志级别固定为 `info`，只输出到 stdout。
> 需要文件时用启动方式解决：`npm start` 自己重定向，或 `node scripts/start-detached.mjs`（它把 stdout 写到 `logs/hybrid.log`）。
> 这两项是框架侧的接线缺口，等 `src/` 那边补完后本节需要更新。

---

## 可以直接用的 config.json

把凭据改成你自己的。凭据建议放 `.env`，不要提交进仓库。

```json
{
  "onebot": {
    "url": "ws://127.0.0.1:3001/",
    "selfId": "3444282004",
    "allowSend": false
  },
  "official": {
    "appId": "你的AppID",
    "clientSecret": "你的AppSecret",
    "sandbox": false
  },
  "mapping": {
    "file": "data/group-links.json",
    "pairWindowMs": 5000
  },
  "fallback": {
    "enabled": false,
    "threshold": 1
  },
  "plugin": {
    "dir": "plugins",
    "config": {}
  },
  "log": {
    "level": "info"
  }
}
```

## 对应的 .env

放在**项目根**，和 `package.json` 同级。`.env` 已在 `.gitignore` 里。

```dotenv
QQH_ONEBOT_URL=ws://127.0.0.1:3001/
QQH_ONEBOT_TOKEN=换成SnowLuma里那个accessToken
QQH_ONEBOT_SELF_ID=3444282004
QQH_OFFICIAL_APP_ID=你的AppID
QQH_OFFICIAL_SECRET=你的AppSecret
QQH_OFFICIAL_INTENTS=100663296
QQH_LOG_LEVEL=info
```

`.env` 的解析很朴素：`KEY=VALUE` 一行一个，`#` 开头是注释，值两端的引号会被去掉。**已经存在的环境变量不会被 `.env` 覆盖**，所以命令行临时传值优先。

## 启动时的必填校验

`validateConfig()` 只拦这四项，缺任意一项就直接报错退出，不会带着空凭据去连：

- `onebot.url`
- `onebot.token`
- `official.appId`
- `official.clientSecret`

其余键都有可用的默认值，不填就是默认行为。
