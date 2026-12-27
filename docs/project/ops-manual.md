# 运维手册

从项目根目录执行下列命令。钩子和 ID 的完整约定见 [接口契约](./interface-contract.md)。只想检查本机配置时用 `npm run status`。`npm start` 会加载插件并连接真实通道。

---

## 一、两条腿分别是什么

| | OneBot 真实账号 | QQ 官方机器人 |
|---|---|---|
| 接入 | 框架作为 WebSocket 客户端连接协议端，默认 `ws://127.0.0.1:3001/` | 用应用凭据换取访问令牌，通过 `/gateway` 取得 WebSocket 地址 |
| 接收 | 群聊、私聊、申请和通知，通常带数字群号和 QQ 号 | 已订阅且获授权的消息、入群申请、互动等事件，使用 openid |
| 发送和管理 | 账号私聊、符合回退条件的群文本、申请处理和群管理 | 优先发送群消息，也支持 Markdown、按钮、入群审批及部分群管理操作，受平台权限限制 |

### 群号、openid 和在群状态

**数字群号需要已确认的映射。** 官方接口按 `group_openid` 定位群，框架用 `mapping.file`（默认 `data/group-links.json`）查表。同文、时间接近、两路都看到了同一串挑战文本，都不会自动绑定群或用户。首次确认见第五节。

**在群状态单独检查。** 官方事件或支持直接传入官方标识的接口可用有效 `groupOpenid`（32 位十六进制）检查在群状态，无需先反查出数字群号。通过这项检查不会补建映射，要求群号的接口仍需群号。机器人在线、有旧映射或有接收档位，都不足以证明它还在这个群。

框架按 openid 缓存在群状态。官方入群、退群和群消息可更新状态，必要时查询 `bot_state`。在群缓存 60 秒，不在群缓存 30 秒。查询失败时沿用上次结果 10 秒，无历史结果则暂停该群业务。查询期间若收到更新的群事件，以事件为准。

---

## 二、启动

需要 Node.js **22.6.0 或更高版本**，支持 `--experimental-strip-types`。首次安装依赖后，按 [配置示例](../../config.example.md) 准备本地 `.env` 或 `config.json`。`config.json` 可省略，环境变量可覆盖对应配置，进程中已有的变量优先于 `.env`。

```powershell
node -v
npm install
npm run status
```

确认 `onebot.url` 指向实际服务端（可用 `QQH_ONEBOT_URL` 覆盖），并配置 `QQH_ONEBOT_TOKEN`、`QQH_OFFICIAL_APP_ID` 和 `QQH_OFFICIAL_SECRET` 或对应配置项。凭据只放在受控的本地环境，不要发到群里或提交到仓库。

### 只读状态

`npm run status` 读取本地配置和映射文件，打印静态摘要后退出。它不连接通道、不加载插件、不初始化文件日志，也不创建或修复映射文件。下面是输出字段示例，省略了说明文字 `note`。

```json
{
  "mode": "static",
  "realtime": false,
  "configValid": true,
  "mapping": { "readable": true, "groups": 2 }
}
```

- `configValid` 表示通过本地字段校验，不能验证凭据有效性。请读字段值，不能只看退出码。`config.json` 解析失败时可能直接报错。
- `mapping.readable` 表示文件可读取并解析。`mapping.groups` 统计 `groups` 的键数，不逐条验证映射。文件缺失或读不出时通常为 `false` 和 `0`，首次部署可尚无文件。已有部署突然归零时先查第七节。
- 确认服务在线要看**正在运行的进程**最近的连接、重连和状态日志。静态摘要不列实时连接状态、令牌或各群档位。

### 三种启动方式，选一种

| 方式 | 命令 | 默认输出 |
|---|---|---|
| 前台 | `npm start` | 终端 stdout |
| 后台脱离终端 | `node scripts/start-detached.mjs` | stdout 和 stderr 追加到 `logs/hybrid.log`，先建好 `logs/`，记下脚本打印的 PID |
| Windows 计划任务 | `npm run service:install` | 不重定向 stdout，需留档时配置 `log.file` |

`npm start` 执行 `node --experimental-strip-types --no-warnings src/main.ts`。常驻入口切换到项目根，读配置、初始化日志、校验配置，随后加载映射和插件，再连接两条通道。`plugin_init` 运行时连接可能还没建立。主进程每小时记录一次 `[core] 状态`，需要 `info` 或 `debug` 级别才能看到。

计划任务默认名 `QQHybrid`，使用当前用户的 `Interactive` 身份，带开机和登录触发器。无人登录时不能依赖它启动。安装脚本会替换同名任务，先确认任务归属。需要立即运行时可用 `Start-ScheduledTask -TaskName QQHybrid`。`Ready` 表示等待触发，`Running` 也只说明任务在运行。

---

## 三、停止

| 场景 | 做法 |
|---|---|
| 前台 | 按 `Ctrl+C`。入口收到 SIGINT / SIGTERM 后调用 `core.stop()` 并关闭日志 |
| 后台 | 用启动时记录的 PID 核对进程路径，确认仍为本项目后再按 PID 停止。强制停止可能跳过插件清理 |
| 计划任务 | `Stop-ScheduledTask -TaskName QQHybrid`，不再使用时再执行 `npm run service:uninstall` |

查看候选进程时兼容 Windows 路径的两种斜杠，避免误停其它 Node 进程。

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'src[\\/]main\.ts' } |
  Select-Object ProcessId, CommandLine
```

卸载脚本的 `-StopProcess` 只匹配同时包含项目根和 `src/main.ts` 的命令行，可能漏掉反斜杠路径或相对路径。操作后再核对进程。两个服务脚本都支持演练。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-service.ps1 -DryRun
powershell -ExecutionPolicy Bypass -File scripts/uninstall-service.ps1 -DryRun
```

---

## 四、日志

### 在哪

常驻入口在校验配置前调用 `initLog(cfg.log)`。`log.level` 默认 `info`，可选 `debug`、`info`、`warn`、`error`，也可用 `QQH_LOG_LEVEL` 覆盖。默认写 stdout。设置 `log.file` 后再向指定文件追加一份，三种启动方式都适用。父目录需预先创建且可写，文件打不开会影响启动。后台脚本已重定向输出，`log.file` 请选其它路径，避免重复写入同一个文件。

日志用本地时间，格式为 `时间 级别 [标签] 正文`，可附 JSON。常用标签包括 `[core]`、`[ob]`、`[off]`、`[map]`、`[send]`、`[plugin]`、`[hot]` 和插件显示名。日志可能包含会话标识、群号、openid、挑战文本和消息片段。分享前先脱敏，避免对外发送整份日志。

### 滚动

**按大小轮转**只作用于框架打开的 `log.file`。默认文件超过 5 MiB 后在下次写入前轮转，保留 `.1`、`.2`、`.3` 三份历史。可在启动前设置环境变量 `QQH_LOG_MAX_BYTES`（正数字节数）。后台脚本单独重定向的 `logs/hybrid.log` 不受这项限制。

**按时间清理**由独立脚本处理。默认扫描 `logs/` 下的 `.log` 和 `.log.gz`，不处理 `.log.1` 等编号备份。先演练，确认目录、保留期和活跃文件，再执行清理。

```powershell
npm run logs:rotate -- --dry-run
npm run logs:rotate                                   # 默认保留 7 天，满 2 天压缩
npm run logs:rotate -- --keep-days 30 --compress-days 3
```

按文件修改时间算年龄。最近 `--active-min`（默认 10）分钟内写过的文件跳过。达到 `--keep-days` 的日志删除，达到 `--compress-days` 的 `.log` 压成 `.log.gz` 并移除原文件，符合压缩条件的空日志直接删除。保留天数必须大于压缩天数。

长时间没有输出的进程也可能仍持有文件。稳妥做法是停服后再清理，或把 `--active-min` 调到大于写入间隔。退出码 `0` 表示正常，`1` 表示处理失败，`2` 表示参数错误。

---

## 五、常见故障

### 5.1 OneBot 连不上

`[ob] 连接失败` 后会自动退避重连，延迟上限 30 秒。重复失败可在 `debug` 级别查看。恢复时查 `[ob] 已连接`。

1. 确认协议端进程和真实账号在线。WebSocket 连通不保证账号可用。
2. 按实际地址检查协议端的 WS 服务是否开启、主机和端口是否匹配。默认本机端口可用 `Test-NetConnection -ComputerName 127.0.0.1 -Port 3001` 检查。
3. 核对路径和访问令牌。使用 SnowLuma 时对照对应的 `networks.wsServers` 项和 `QQH_ONEBOT_TOKEN`，不要打印令牌。
4. 已连接却无消息时检查协议端是否上报事件，再查群映射、在群状态和插件启停。账号在线与群可用要分开看。

### 5.2 官方 token 过期 / 无效

遇到获取网关失败、HTTP 401 / 403 或握手反复超时，先查 `[off]` 日志。令牌有效期取自 `expires_in`，缺省按 7200 秒算。剩余时间进入 90 秒窗口后，下次取令牌时才刷新。长时间没有刷新日志本身不能说明故障。

检查应用 ID 和密钥是否属于同一应用、环境变量是否覆盖了预期配置，再核对系统时间与应用事件权限。连接成功可见 `READY` 或 `RESUMED`，随后若有断线或心跳超时，要以更新的日志为准。

### 5.3 群发不出去

先查插件拿到的 `ok`、`error`、`via` 和同一时段的 `[send]`、`[map]` 日志。

1. **核对群身份。** 按数字群号发送要能查到对应 `group_openid`。缺少绑定时按下方流程确认。不能靠回退到 OneBot 绕过在群检查。
2. **检查官方机器人是否在群。** 出现「官方机器人不在该群或尚未确认在群，本群业务已暂停」时，核对群号对应关系、平台成员状态和查询是否成功。有效官方 openid 可直接用于在群检查，规则见第一节。
3. **区分发送受限与去重。** 群文本优先走官方，达到回退条件、且 `fallback.enabled` 与 `onebot.allowSend` 都开启时才可能改由真实账号发送。这两个开关**默认都是 `false`**：真实账号发言在群里没有机器人标识，看起来就是本人说话，所以必须显式打开。Markdown、带按钮的群消息不走文本回退。检查主动发言权限、回复时效和额度。默认业务限制为每群每分钟 5 条，管理员触发的回复按身份豁免此项。默认 60 秒内同群同文可能合并或去重，`ok:true` 不保证新增一条消息。

#### 真实账号的发送开关

`onebot.allowSend` 挡的是「聊天」：私聊发送、群聊纯文本与纯 `text` 段、以及官方失败后的自动回退。
关着的时候**操作全部照常**：含 `at` 段的群消息（`@全体`、入群欢迎 `@` 新人）、撤回、禁言、踢人、入群审核、群资料与成员查询。
含 `at` 段之所以放行，是因为官方腿发不了任意 `@`，这是它唯一的实现通道；但只放行消息段数组里带 `at` 的那种，纯字符串仍然拦。
被挡下的调用会返回 `QQ 号聊天发送已关闭（config.json 的 onebot.allowSend 为 false）…`，
插件日志里能直接看到，不用翻源码。

需要真实账号真的开口时，`config.json` 里改两处再重启：

```jsonc
{
  "onebot": { "allowSend": true },   // 允许账号发消息
  "fallback": { "enabled": true }    // 允许官方失败时改走这条腿
}
```

只开 `allowSend` 不会让回退自动发生，它只影响插件主动调用账号发送的那条路；
只开 `fallback` 而没有 `allowSend` 也不会发出去。两者语义不同，别只改一个。

#### 首次确认群映射

以下是 `HybridCore` 实例方法，需通过持有该实例的受信任运维程序调用。常驻命令行没有内置确认子命令。挑战涉及真实群消息，先确认目标和操作授权。

1. 用 `core.issueMappingChallenge(groupId)` 为目标数字群号签发一次性文本 `nonce`，默认 120 秒有效。由操作者将原文送入目标群，确保官方侧能收到。
2. 用同一实例的 `core.pendingMappingChallenges()` 查看待确认候选。人工独立核对目标群号与官方 `group_openid`。任何人都可能转发 `nonce`，即使 `seen_onebot` 为真也不能直接确认。出现跨群、冲突或证据不足时先停下核查。
3. 确认无误后显式调用 `core.confirmMapping({ group_id, group_openid, capability })`，核对返回的 `ok` 和失败时的 `reason`。先查已有记录，不要自动强制覆盖。检查 `core.mapping.isReadOnly`、落盘结果和在群状态。用户映射另由可信操作者核实后调用 `core.mapping.upsertUser(...)` 维护。

详见 [映射设计](./design/mapping.md)。

### 5.4 插件没反应

- 查看 `[plugin] 已加载` 和 `[core] 插件加载完成` 的启停汇总。已加载的插件可能在 `plugin.disabled` 中。
- 查清单、入口导入和初始化错误。只导出 `plugin_cleanup` 或 `plugin_schedules` 无法通过当前加载器的检查。
- 查群访问、消息来源、前置插件是否返回 `true`、权限判断和钩子超时。超时只结束等待，操作可能还在运行，别直接重复审批或发送。
- 重载后查 `[hot]` 和 `[plugin]`。排空、清理或初始化未结束时插件保持隔离。设置校验或试载失败时，框架保留原设置。停机时会重试明确失败的清理一次，仍未完成会记下插件 ID 并以非零退出码退出。详见 [插件开发指南](./plugin-guide.md)。

---

## 六、依赖的外部程序

需要能提供 OneBot WebSocket 服务的协议端和拥有相应权限的 QQ 官方机器人应用。使用 SnowLuma 时，本项目主动连接它的 WS 服务端。其它客户端的反向 WS 地址不用填进 `onebot.url`。官方网关由程序动态获取。不要把本机安装路径、个人账号或固定网关地址当成部署要求。

---

## 七、数据与状态

| 路径 | 内容 | 改动后如何生效 |
|---|---|---|
| `config.json`、`.env` | 本地配置和凭据 | 手改后重启 |
| `data/group-links.json` | 默认映射文件，`version: 1`，`groups` 和 `users` 分别以群号和 QQ 号为键，都是对象 | 通过当前实例确认后更新内存。外部恢复文件需停机，恢复后重启 |
| `plugins/<id>/` | 插件与清单 | 默认监听代码和清单变化，是否应用看重载结果 |
| `data/plugin-settings/<id>.json` | 插件设置覆盖，同名键优先于 `plugin.config` | 设置接口保存后尝试重载。手改文件需重启 |
| `logs/` | 后台输出及其它日志 | 按第四节管理 |

**映射丢失或损坏时先保护原文件。** 停掉写入该文件的实例，确认 `mapping.file`、权限和磁盘状态，保留现有文件及备份。常驻加载时，读取或解析失败会尝试把原文件改名为 `.corrupt-时间戳` 后缀的备份。结构损坏会先复制 `.invalid-时间戳` 备份，再写回清理后的表。备份失败时本次运行只读。只读或保存失败时，显式写入会返回失败，内存映射和待确认候选保留原状。

从独立的可信备份恢复，逐项核对群和用户对应关系。没有可靠备份时按第五节逐项人工确认。重启后复核日志、落盘记录和目标群在群状态。静态 `status` 不执行上述修复。

---

## 八、上线检查表

- [ ] Node.js 版本、WS 地址、应用配置和日志目录已核对。
- [ ] `npm run status` 显示 `configValid: true`，映射读取结果符合预期。
- [ ] 目标插件已部署、启用，未处于隔离状态。需要离线演练时运行 `npm run test:offline`。
- [ ] 只启动一个预期实例，日志可见 OneBot 已连接及官方 `READY` / `RESUMED`，未见后续断线。
- [ ] 按数字群号操作的目标已有人工确认的映射，官方机器人在群，必要权限已核对。
- [ ] 了解映射及设置的备份位置，`npm run logs:rotate -- --dry-run` 输出符合预期。

---

## 九、脚本一览

| 脚本 | 用途 |
|---|---|
| `scripts/start-detached.mjs` | 脱离终端启动，输出追加到 `logs/hybrid.log` |
| `scripts/rotate-logs.mjs` | 日志压缩与清理，支持 `--dry-run` |
| `scripts/install-service.ps1`、`scripts/uninstall-service.ps1` | 注册或卸载计划任务，支持 `-DryRun` |
| `scripts/run-offline-tests.mjs` | `npm run test:offline` 独立运行 7 个插件演练脚本，每个子进程最多 30 秒。缺文件、失败或超时都会使整体失败 |

`npm test` 使用另一入口 `scripts/run-tests.mjs`。离线演练不启动真实消息通道，不包含真实抓取或 Chrome 端到端脚本，也不能验证线上连通性。`plugins/` 默认被 Git 忽略，缺少演练脚本时先核对本地插件部署。
