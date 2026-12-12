# 运维手册

面向把这套框架跑在自己机器上的人：怎么起、怎么停、怎么看、坏了怎么查。

契约层面的东西（钩子、ID 三层、必守规则）在 [interface-contract.md](./interface-contract.md)，这里不重复。

---

## 一、两条腿分别是什么

框架只做一件事：**一条腿看，一条腿说。**

| | 接收腿（OneBot） | 发送腿（官方机器人） |
|---|---|---|
| 身份 | 真实 QQ 账号 墨小晓 `3444282004` | 天童爱丽丝 QQ `4013264757`，bot `6937463993210628806` |
| 接入方式 | 连 SnowLuma 的 WS 服务端 `ws://127.0.0.1:3001/` | 直连 `api.bot.qq.com`，网关 `wss://api.sgroup.qq.com/websocket` |
| 凭据 | SnowLuma 的 `accessToken` | AppID `1904990250` + AppSecret |
| 能做什么 | 收全部群消息、收申请与通知；**审核入群/加友、踢人、禁言、退群、改名片、取群列表** | **发群消息**、发 Markdown、按钮回执（3 秒内）、撤回自己发的消息 |
| 不负责什么 | 发消息 | 审核、踢人、禁言（官方没有这些接口） |

一句话判据：**官方 API 里没有的接口，一律走接收腿。**

为什么要拆两条腿：单用个人号协议能收全量，但发消息靠协议逆向，风控严、封的是真人号；单用官方机器人合规稳定，但只能收到「@机器人」和私聊。拆开各取所长。

### 一个绕不过去的限制：openid

官方接口的路径参数只认 `{group_openid}`，**没有「群号查 openid」的接口**。所以群号和 openid 的关系只能靠观察学出来：

- 两条腿各自收到消息 → 内容归一化后相同、时间差 ≤ `mapping.pairWindowMs`（默认 5 秒）→ 认定为同一个群，写入映射表
- 学成了会打一条醒目的 `★ 新映射`
- 没学成的时候**拒绝发送**，不猜。发错群比发不出去严重得多

学成的映射落盘在 `data/group-links.json`。

---

## 二、启动

前提：Node **22.6 以上**（要 `--experimental-strip-types`），当前机器实测 `v22.12.0`。

```powershell
cd E:\编程\zibiapp\qq-hybrid
npm install
copy .env.example .env    # 没有 .env.example 就照 config.example.md 里那份手写
npm start
```

`npm start` 实际执行的就是：

```
node --experimental-strip-types --no-warnings src/main.ts
```

启动时会做这几件事：切 cwd 到项目根 → 读 `.env` 与 `config.json` → 校验必填项（`onebot.url` / `onebot.token` / `official.appId` / `official.clientSecret`，缺一个直接退出）→ 加载 `plugins/` → 连两条腿 → 每小时打一次状态。

**没有 `config.json` 也能起**，默认值见 [config.example.md](../../config.example.md)。

### 三种启动方式，选一种

| 方式 | 命令 | 日志去哪 | 适合 |
|---|---|---|---|
| 前台 | `npm start` | 终端（stdout） | 调试、看实时输出 |
| 后台脱离终端 | `node scripts/start-detached.mjs` | `logs/hybrid.log`（追加） | 手动常驻、需要日志文件 |
| 计划任务常驻 | `npm run service:install` | 不落文件，见下方说明 | 机器重启后自动起来 |

`start-detached.mjs` 会打印 PID 和日志路径，然后自己退出，进程留在后台。

计划任务版：任务名 `QQHybrid`，触发器是**开机 + 登录**，动作就是上面那条 node 命令，工作目录固定为项目根。脚本是幂等的，重复执行不会报错（内部先反注册再注册）。

> **两点必须知道**
> 1. 任务身份是当前登录用户（`Interactive`），所以「开机」这个触发器**实际生效时机是用户登录之后**。要真的无人登录也启动，得改成 SYSTEM 身份，那需要管理员权限并丢掉用户环境——不建议。
> 2. 计划任务**不会重定向 stdout**，所以它的日志不会进 `logs/hybrid.log`。要看日志就自己重定向，或者用 `start-detached.mjs`。

### 只读状态

```powershell
npm run status
```

它启动同一个入口、连上等约 6 秒、打印一份 JSON 后自动退出：

```json
{
  "onebot": "connected",
  "official": "ready",
  "token": "xxxxx...",
  "groups": [{ "群号": "1106748379", "openid": "C647…", "档位": "L1", "来源": "pair" }],
  "pending": { "count": 0, "windowMs": 5000 },
  "echo": { "count": 0, "windowMs": 10000 }
}
```

`onebot` 是 `connected` / `disconnected`；`official` 是 `ready` / `not-ready`。

---

## 三、停止

| 场景 | 做法 |
|---|---|
| 前台（`npm start`） | `Ctrl+C`。入口注册了 SIGINT/SIGTERM，会优雅关闭两条连接 |
| 后台（`start-detached.mjs`） | `Stop-ScheduledTask` 用不上，得按命令行精确匹配后 `Stop-Process`（见下） |
| 计划任务 | `Stop-ScheduledTask -TaskName QQHybrid`，再 `npm run service:uninstall` 彻底摘掉 |

按命令行找进程，只杀本项目这一个，别用 `Get-Process node | Stop-Process` 一刀切：

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*src/main.ts*' -and $_.CommandLine -like '*qq-hybrid*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

反注册脚本自带这个动作，加 `-StopProcess` 就行：

```powershell
npm run service:uninstall -- -StopProcess
```

两个服务脚本都支持演练，只打印不动手：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-service.ps1 -DryRun
powershell -ExecutionPolicy Bypass -File scripts/uninstall-service.ps1 -DryRun
```

---

## 四、日志

### 在哪

| 来源 | 位置 |
|---|---|
| 前台运行 | 终端 stdout |
| `scripts/start-detached.mjs` | `logs/hybrid.log`（追加，重启不清空） |
| `scripts/listen-both.mjs` | `logs/listen.log` |
| 计划任务 | 不落文件 |

配置里的 `log.file` 和 `log.level` **目前不生效**——`src/core/log.ts` 里有 `initLog()`，但 `src/main.ts` 没有调用它。所以现在只有 stdout，级别固定在 `info`。这一段是框架侧待补的接线，补完后本节要更新。

### 长什么样

```
23:47:12.114 INFO  [off] READY, bot=天童爱丽丝(6937463993210628806), session=cc2f1da5-…
23:47:12.900 INFO  [core] 已启动。在群里说一句话，两路都看到就会自动建立映射。
23:47:13.002 DEBUG [ob] 收到 群 1106748379: 这里是测试群
```

`时间 级别 [标签] 正文 {额外 JSON}`。时间是**本地时间**，标签是固定短名：`core` / `ob`（OneBot）/ `off`（官方）/ `map` / `send` / `route` / `acct`，插件用的是自己的显示名。

### 滚动

日志只增不减，用独立脚本切：

```powershell
npm run logs:rotate                                   # 默认：保留 7 天，超过 2 天压缩
npm run logs:rotate -- --keep-days 30 --compress-days 3
npm run logs:rotate -- --dry-run                      # 只报告，不动文件
```

规则（按文件修改时间算年龄）：

- 年龄 ≥ `--keep-days`：`.log` 和 `.log.gz` 都删
- 年龄 ≥ `--compress-days`：压成同名 `.log.gz`，压缩成功后删原文件（流式 gzip，几 GB 也不会吃爆内存）
- 空文件（0 字节）不压缩，直接删
- **最近 `--active-min`（默认 10）分钟内被写过的文件跳过**

最后一条是防丢日志：Windows 上正在被 node 追加写入的日志**照样能被删掉**，删掉之后进程继续往一个已摘链的文件里写，那段时间的日志就永远看不到了。所以脚本不看「删除有没有报错」，而是主动避开刚写过的文件。

**稳妥做法**：停服后再跑，或者把 `--active-min` 调到大于进程的写入间隔。输出里出现 `! 跳过 xxx：N 分钟前还在写` 就是撞上了这条保护。

退出码：`0` 正常（含「没有可处理的文件」）、`1` 有文件处理失败、`2` 参数错误。

---

## 五、常见故障

### 5.1 OneBot 连不上

**症状**：日志里 `[ob] 连接错误`、`连接断开 (code=1006)`，然后反复 `2000ms 后重连（第 N 次）`，退避封顶 30 秒。

按顺序查：

1. **SnowLuma 在跑吗**。控制台 `http://127.0.0.1:5099/processes`，看 `3444282004` 这个号是否在线。
2. **3001 通吗**：
   ```powershell
   Test-NetConnection -ComputerName 127.0.0.1 -Port 3001
   ```
   服务端没起来的话这里是 `TcpTestSucceeded : False`。
3. **token 对不对**。`.env` 的 `QQH_ONEBOT_TOKEN` 必须等于
   `D:\我的世界服务器\群服互通\SnowLuma-v1.14.14-win-x64\config\onebot_3444282004.json` 里
   `networks.wsServers[0].accessToken`。改过 SnowLuma 那边就要同步改这边。
4. **地址对不对**。`networks.wsServers[0]` 里 `host` 是 `127.0.0.1`、`port` 是 `3001`、`path` 是 `/`，拼出来就是 `ws://127.0.0.1:3001/`。
5. **服务端还开着吗**。`wsServers` 那条记录的 `enable` 之类开关被关掉的话，端口不会监听。

一个容易误判的现象：连上了但一条消息都没有。那不是连接问题——看 `networks.wsServers[0].messageFormat` 是不是 `array`（本项目按数组段解析，文本抽取的主路径就是数组）。

### 5.2 官方 token 过期 / 无效

**症状**：`[off] 获取网关失败 {"error":"HTTP 401"}` 或 `HTTP 403`，一直重连；或 `Identify` 发出后没有任何 `READY`。

token 的有效期是 **7200 秒**，框架会在**剩 90 秒**时自动换新的，正常不用管。持续失败按这个顺序查：

1. `[off] access_token 已刷新，NNNNs 后过期` 这条还在不在。这条断了说明根本拿不到 token。
2. `QQH_OFFICIAL_APP_ID` / `QQH_OFFICIAL_SECRET` 是否是**同一个应用**的一对，有没有多余空格或引号。
3. `official.sandbox` 是否和你在平台上选的环境一致。这一项**没有环境变量覆盖**，只能改 `config.json`。
4. 平台侧是否限制了这个 AppID 的 WS 连接数或事件权限。这一项取决于平台后台设置，**本机无法确认，需要看开放平台后台**。
5. 系统时间。token 和签名对时间敏感，时间偏太多会直接鉴权失败。

### 5.3 群发不出去

先看日志里有没有这一行：

```
[send] 拒绝发送：群 XXXX 没有 openid 映射  {"hint": "..."}
```

**有**：这个群还没学出映射。原因只有两种——

- 这个群两条腿没有同时看到过同一句话：让群里有人正常说一句（或者自己发一句），两路都收到就会自动配对，日志出现 `★ 新映射`
- 其中一条腿根本没通：先按 5.1 / 5.2 修连接，否则永远学不会

也可以手工补：编辑 `data/group-links.json`，把 `source` 写成 `manual`。

```json
{
  "version": 1,
  "groups": [
    {
      "group_id": "1106748379",
      "group_openid": "C647DE8F888E91E0F59AF15719946A7B",
      "capability": "L1",
      "source": "manual",
      "confidence": "high",
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "users": []
}
```

手工标注的优先级最高，自动配对**不会覆盖**它。注意映射表在启动时读进内存，**改完要重启进程**。

**没有**这一行，但消息确实没到群里：

- **档位不够**。看 `npm run status` 里这个群的 `档位`：`L1` 全量收、`L2` 只收被 @ 的、`L3` 什么都收不到。`L3` 群发送仍会执行，但永远不知道谁在说话，框架只记一条 warn。要确认某个群实际是哪一档，只能靠探针（先发普通消息看有没有回音，没反应再发 @ 消息）——每轮探针都是真在群里发消息，别常驻轮询。
- **频控与时效**。主动消息和被动回复的额度、时间窗不一样，硬数字见 [../reference/notes/constraints.md](../reference/notes/constraints.md) 与官方字段说明 [../reference/official-api/send-group-message.md](../reference/official-api/send-group-message.md)。
- **发出去又被撤回/删除**。官方侧只能撤回自己发的消息，第三方插手的可能性看平台日志。

### 5.4 插件没反应

- 启动日志有没有 `[plugin] 已加载 <目录名>（显示名）`。没有的话是加载失败，紧邻上面会有一条 `[plugin] <id>: …` 的 error。
- `没有导出任何钩子，跳过`：入口文件里一个钩子都没导出（`plugin_init` / `plugin_onmessage` / `plugin_onevent` / `plugin_onrequest` / `plugin_onnotice` 至少要有其一）。
- `找不到入口 index.mjs，跳过`：`plugin.json` 的 `entry`（或 `main`）指向的文件不存在。
- 被执行了但没回复：先看 `sendToGroup` / `reply` 的返回值 `ok`，按 5.3 处理。

---

## 六、依赖的外部程序

| 程序 | 作用 | 端口 / 路径 | 本项目怎么用它 |
|---|---|---|---|
| **SnowLuma** | OneBot 实现，提供真实账号的收消息与账号操作 | 安装目录 `D:\我的世界服务器\群服互通\SnowLuma-v1.14.14-win-x64\`；WS 服务端 `127.0.0.1:3001`；HTTP 服务端 `127.0.0.1:3000`（本项目不用） | 作为**客户端**连它的 3001，只读旁听。不改它任何配置 |
| **kakake** | 另一个既有服务，自己在跑投票插件 | `ws://127.0.0.1:6700/ws` | **本项目完全不碰**。SnowLuma 的 `networks.wsClients` 另外连着它，那是它们之间的事 |
| **QQ 开放平台** | 官方机器人接口 | `api.bot.qq.com`；WS 网关 `wss://api.sgroup.qq.com/websocket` | 发送腿直连 |

端口方向别搞反：**3001 是 SnowLuma 监听、本项目连过去**；**6700 是 SnowLuma 主动连 kakake**。所以本项目只需要 3001 可达，不需要碰 6700。

SnowLuma 的 token 位置，精确到字段：

```
D:\我的世界服务器\群服互通\SnowLuma-v1.14.14-win-x64\config\onebot_3444282004.json
  → networks.wsServers[0].accessToken
```

同一个文件里还有 `networks.httpServers[0]`（端口 3000，`enableWebSocket: false`）和 `networks.wsClients[0]`（指向 `ws://127.0.0.1:6700/ws`，这是 SnowLuma 连 kakake 的那条）。

SnowLuma 控制台：`http://127.0.0.1:5099/processes`。

> 该安装目录里还存在一个 `SnowLuma-v1.14.15-win-x64` 子目录（疑似升级包）。本项目连的是**外层 1.14.14** 的配置，升级前先确认新版本是否会覆盖 `config/onebot_3444282004.json`——覆盖了 token 会变，记得同步 `.env`。

---

## 七、数据与状态

| 路径 | 内容 | 改它需要重启吗 |
|---|---|---|
| `config.json` | 配置（可选） | 是 |
| `.env` | 凭据，优先级高于 `config.json` | 是 |
| `data/group-links.json` | 群号 ↔ openid 映射、档位、来源 | **是**（启动时读进内存，写盘是整体覆盖，先写 `.tmp` 再 rename） |
| `logs/` | 日志 | 否 |
| `plugins/<id>/` | 插件与清单 | **否**，保存即热重载（约 300ms；内容指纹没变不会重载）。但插件**配置**（`config.json` 的 `plugin.config`）改了要重启 |

`data/`、`logs/`、`.env` 都在 `.gitignore` 里，不会被提交。

**映射丢了怎么办**：删掉 `data/group-links.json` 重启，然后在每个要用发送腿的群里各说一句话，让它重新学。手工标注过的条目要自己留档。

---

## 八、上线检查表

- [ ] `node -v` ≥ 22.6
- [ ] `.env` 里四个必填项都填了：`QQH_ONEBOT_URL` / `QQH_ONEBOT_TOKEN` / `QQH_OFFICIAL_APP_ID` / `QQH_OFFICIAL_SECRET`
- [ ] `npm run status` 里 `onebot` 是 `connected`、`official` 是 `ready`
- [ ] 目标群已经出现在 `groups` 里，且 `档位` 不是 `L3`
- [ ] 在目标群发一句话，日志出现 `★ 新映射` 或该群本来就是 `manual`
- [ ] 计划任务：`Get-ScheduledTask -TaskName QQHybrid | Select-Object TaskName,State` 显示 `Ready`
- [ ] 日志滚动：`npm run logs:rotate -- --dry-run` 输出符合预期
- [ ] 明确知道 `data/group-links.json` 的备份在哪

---

## 九、脚本一览

| 脚本 | 用途 |
|---|---|
| `scripts/start-detached.mjs` | 脱离终端启动，stdout 写 `logs/hybrid.log` |
| `scripts/rotate-logs.mjs` | 日志压缩与清理（本文第四节） |
| `scripts/install-service.ps1` | 注册计划任务 `QQHybrid`，幂等，支持 `-DryRun` |
| `scripts/uninstall-service.ps1` | 反注册，支持 `-DryRun`、`-StopProcess` |
| `scripts/probe-onebot.mjs`、`probe-official.mjs`、`listen-both.mjs`、`test-send.mjs`、`fetch-official-docs.mjs` | 一次性探测与抓取工具，日常运维用不到，本次未逐一核对其行为，需要时看文件头注释 |

> 两个 `.ps1` 必须保持 **UTF-8 with BOM**。没有 BOM 时 Windows PowerShell 5.1 会按本地代码页解析，中文注释和提示会变乱码。编辑后用这个确认：
>
> ```powershell
> Format-Hex scripts\install-service.ps1 | Select-Object -First 1
> ```
>
> 前三个字节应该是 `EF BB BF`。
