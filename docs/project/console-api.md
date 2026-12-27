# 机器人控制台：后端接口说明

前端在 `web/`，管整个机器人：总览、群（绑定、成员、插件操作、发消息）、入群申请、违禁词、插件、记录（操作记录、运行日志）、设置和重启。后端和登录还没有实现，这份说明写清楚页面需要什么。

- **只看页面**：`npm run dashboard` 会直接以演示模式打开，数据都是虚构的。
- **对照接口**：运行 `npm run console:mock`，打开 `http://127.0.0.1:3298/`，账号随意，密码填 `demo-owner`（机器人管理员）或 `demo-admin`（群管理员）。这是用假数据应答全部接口的参考后端，拿不准字段时直接看它返回什么。它的登录只是示意，不能当正式后端用。
- **接上真后端**：实现下面的接口，把 `web/index.html` 里的 `console-mode` 从 `demo` 改成 `live`。`demo*.js` 三个文件可以留着，`live` 模式不会用到里面的数据。
- 前端没有依赖，不需要构建，静态文件直接发出去就行。

## 一、放在哪里

```
浏览器 ──HTTPS──▶ 反向代理（Nginx / Caddy）──▶ 控制台服务（页面、登录、权限、操作记录）
                                                   │ 只在本机通信
                                                   ▼
                                              机器人进程（真正读写数据）
```

- **数据必须由机器人进程读写。** 插件的状态在内存里，直接改 `data/*.json` 不会生效，还会被覆盖。
- **不要在另一个进程里 `import` 违禁词插件。** 框架加载插件时带时间戳，另外导入会得到第二份独立状态，两边互相覆盖。要用框架已经加载的那个实例：`plugins.find(p => p.id === 'word-filter').hooks`。
- 控制台服务和机器人建议放在同一台服务器，用只监听 `127.0.0.1` 的 HTTP 或命名管道通信，并带一个共享密钥。机器人自己的管理端口不要映射到公网。
- 如果机器人留在家里的电脑、只有网页在云端，两边要走加密通道（如 WireGuard、Tailscale），不能把管理端口直接暴露出来。

## 二、必须做到的安全要求

页面会显示完整 QQ 号和消息原文，所以下面这些上公网前都要有：

1. 全站 HTTPS。会话用服务端 Session，Cookie 设 `HttpOnly`、`Secure`、`SameSite=Strict`，有过期时间。
2. 密码用 `scrypt` 或 `argon2` 存。连续输错要限制，超限回 `429` 并带 `Retry-After`（秒）。每个人用自己的账号，操作记录才分得清是谁。
3. **每个请求都在后端检查权限。** 前端隐藏按钮不算权限控制。
4. 写请求必须带 `X-Console: 1`，没有就拒绝；再校验 `Origin`。前端已经带了这个头。
5. 不要把密钥、token、`.env`、完整配置、申请的 `flag` 发给浏览器。
6. 不要接受浏览器传来的 `role`、`userId` 去构造群消息，也不要提供“执行任意群指令”的接口。插件操作只能执行插件**当前声明过**的那几条。
7. 请求体限制大小（64 KB 足够）。词条、QQ 号、数字范围都要在后端再校验一遍。
8. 消息原文和 QQ 号不要写进日志。

| 能做什么 | `botAdmin` 机器人管理员 | `admin` 群管理员 |
|---|---|---|
| 查看所有页面，包括违规原文 | 可以 | 可以 |
| 改自己有权管理的群的规则、词、信用分，处理入群申请 | 可以 | 可以 |
| 改全局规则和全局词 | 可以 | 不可以 |
| 管理自己有权的群：成员、全体禁言、发消息、插件操作 | 可以 | 可以 |
| 绑定群、启停插件、改插件设置、改机器人设置和管理员名单 | 可以 | 不可以 |
| 看运行日志、重启机器人 | 可以 | 不可以 |

## 三、通用约定

- 前缀 `/api/console`，请求和返回都是 JSON。时间一律是毫秒时间戳。群号、QQ 号一律是字符串。
- 查不到的值给 `null`，不要编一个，也不要省略字段。
- 出错返回 `{"error": "给人看的中文说明"}`，页面会直接显示。没登录或过期回 `401`，没权限回 `403`，内容不对回 `400`。
- 设置类接口统一返回 `{schema, own, base}`：
  - `schema`：就是 `plugin_config_schema`。数字项请带 `min`、`max`。
  - `own`：只放这一层改过的项。
  - `base`：不改时用的完整值。群的 `base` 是“默认值加全局设置”。
  - 保存时 `PATCH {键: 值}`，`null` 表示恢复成 `base`。先校验再保存，成功后返回新的 `{schema, own, base}`。

## 四、接口

### 登录

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET /session` | | `{role, name}` |
| `POST /session` | `{account, password}` | `{role, name}` |
| `DELETE /session` | | `{}` |

### 总览 `GET /overview`

```json
{
  "channels": {
    "onebot":   {"state": "connected", "name": "昵称", "qq": "号码", "since": 0, "received": 1284},
    "official": {"state": "connected", "name": "昵称", "since": 0, "received": 96, "sent": 41}
  },
  "today": {"total": 5, "warning": 2, "block": 2, "severe": 1, "flood": 0},
  "events": [{"at": 0, "channel": "onebot", "ok": true, "text": "真实账号连上"}]
}
```

- `state` 是 `connected` 或 `disconnected`，来自 `core.onebot.connected`、`core.official.ready`。
- `received`、`sent` 是**最近一小时**的条数。框架现在没有计数，需要加一个。
- `today` 用插件的 `violationCounts({since: 今天零点})`。
- `events` 是最近的断开和重连，10 条以内，新的在前。

### 群

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET /groups` | | `[{id, name, members, real, bot, bound, level}]` |
| `POST /groups/:id/bind` | | `{nonce, expiresAt}` |
| `GET /groups/:id/bind` | | `{candidate: null 或 {openid, level}}` |
| `PUT /groups/:id/bind` | `{openid}` | 这个群的新数据 |

- `real` 是真实账号在不在群里。`bot` 是官方机器人在不在群里，没绑定时无从得知，给 `null`。`level` 是 `L1`、`L2`、`L3`。
- **`ctx.listGroups()` 会过滤掉没绑定的群。** 这里要列出全部，得直接用 `core.onebot.callAction('get_group_list')`，再和映射表对照。
- 三个绑定接口依次对应 `core.issueMappingChallenge`、`core.pendingMappingChallenges`、`core.confirmMapping`。确认时要检查 `openid` 确实是这个群当前的候选，不能相信浏览器随便传来的值。

### 群内管理

只对已绑定、官方机器人也在群里的群开放，其余回 `400`。每次都要检查登录者有没有这个群的权限。

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET /groups/:id/members?q=&filter=&before=` | | `{self, total, rows, next}` |
| `POST /groups/:id/members/:qq` | 见下表 | 这个人的新数据；移出群后回 `{}` |
| `POST /groups/:id/mute-all` | `{on}` | `{}` |
| `POST /groups/:id/messages` | `{text}` | `{}` |
| `GET /groups/:id/plugins` | | 插件操作列表 |
| `POST /groups/:id/plugins/:pid` | `{say}` | 执行后重新读取的插件操作列表 |

**成员**

- 每一行是 `{qq, nickname, card, title, role, joinedAt, lastSentAt, mutedUntil, isSelf}`。`self` 是真实账号在这个群里的身份，`isSelf` 标出真实账号自己。
- 来自 `getGroupMemberList`，它给的时间是秒，要乘 1000。大群有一两千人，后端要分页（每页 50 左右）并短时缓存，不要每次翻页都重新拉全量。
- `filter` 是 `admin`（群主和管理员）或 `muted`（禁言中）。`q` 匹配昵称、群名片、QQ 号。
- **`getGroupMemberList` 失败时返回空数组，和“没有人”分不清。** 群里至少有真实账号自己，所以空数组要当成查询失败，回错误。

| `action` | 其他字段 | 对应的框架函数 |
|---|---|---|
| `mute` | `minutes`，1–43200 | `banMember(群号, QQ, 秒)` |
| `unmute` | | `banMember(群号, QQ, 0)` |
| `card` | `text`，空表示清除 | `setGroupCard` |
| `title` | `text`，空表示取消 | `setGroupSpecialTitle`，真实账号必须是群主 |
| `kick` | `reject`，是否拒绝再次申请 | `kickMember` |

- 群主能管所有人，管理员只能管普通成员。后端要自己再查一遍身份，不能对真实账号自己动手。
- **调用 `banMember` 前必须确认 QQ 号不为空。** 缺了成员标识可能变成全体禁言。
- 全体禁言用 `setGroupWholeBan`。

**发消息**

- 用 `sendGroupProactive`，只走官方机器人，**不要**在失败时换成真实账号代发。
- 群主可能关掉了“机器人主动发言”，这时把原因写进 `error`。同样的话短时间重复发会被去重，这种情况也要告诉用户没有真的发出去。
- 长度限制 1000 字。操作记录里只记群和字数，不记全文。

**插件操作**

```json
[{
  "id": "group-admin", "name": "群聊管理", "summary": "一句话说明",
  "groups": [{"name": "自动动作", "items": [
    {"label": "入群欢迎", "say": "群管 开关 欢迎", "active": true, "allowed": true}
  ]}]
}]
```

- 来自插件的 `plugin_settings(ctx, 群号)`，用 `registry.settings` 读。`active` 没有就给 `null`。违禁词有单独页面，不用返回。
- 执行用 `registry.run(插件, 消息)`。消息由后端构造：`userId` 是**登录账号绑定的 QQ 号**，`role` 用 `getGroupMemberInfo` 现查。**不能为了让按钮能用而伪造身份**，这也是框架接口契约里的要求。
- 所以控制台账号要能绑定一个 QQ 号。没绑定，或这个人不在群里，就把需要权限的按钮 `allowed` 设为 `false`。
- 执行前重新读一遍 `plugin_settings`，`say` 必须和其中某一条完全一致，否则回 `400`。
- 插件的回复会发到群里，页面已经提醒过用户。

### 入群申请

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET /requests` | | `[{id, kind, groupId, groupName, qq, nickname, comment}]` |
| `POST /requests/:id` | `{approve, reason}` | `{}` |

- 来自 `getPendingRequests()`，只返回 `actionable` 的。`kind` 是 `add`（申请）或 `invite`（被邀请）。
- **查询失败要回错误，不要回空数组**，否则会被当成没有人申请。
- `id` 用后端自己生成的编号，`flag` 留在后端。处理时调 `setGroupAddRequest`。

### 插件

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET /plugins` | | `[{id, name, version, description, priority, state, error, configurable}]` |
| `PATCH /plugins/:id` | `{enabled}` | 整个插件列表 |
| `GET`、`PATCH /plugins/:id/settings` | 见“通用约定” | `{schema, own, base}` |

- **顺序就是消息经过的顺序**：按 `priority` 从大到小，同级按加载顺序。首页线路图靠它画。
- `state` 是 `running`、`off`、`failed`。加载失败的插件不在框架的插件数组里，要用 `discoverPluginDirs()` 对照找出来。
- `configurable` 表示有没有 `plugin_config_schema`。
- 读写用 `HybridCore` 里现成的 `registry`（`list`、`set`、`setEnabled`），它目前只给插件用，需要开放给管理接口。保存失败时把它返回的 `error` 原样给页面。

### 违禁词

`:scope` 是群号，或者 `global` 表示全局。

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET /filter/scopes` | | `[{id, name, readOnly}]`，第一项是 `global`，只列已绑定的群 |
| `GET`、`PATCH /filter/:scope/settings` | 见“通用约定” | `{schema, own, base}` |
| `GET /filter/:scope/words` | | `{own: {档位: [词]}, inherited: 全局的词，全局自己为 null}` |
| `POST /filter/:scope/words` | `{op, bucket, word}` | 同上 |
| `POST /filter/:scope/test` | `{text, draft}` | `{hit: null 或 {level, bank, word}}` |
| `GET /filter/:scope/members` | | `[{id, qq, nickname, card, role, joinedAt, score, strikes, count, lastAt}]` |
| `PATCH /filter/:scope/members/:id` | `{score}` | 这个人的新数据 |

插件 0.4.0 已经准备好对应的导出函数，从 `hooks` 上直接调：

| 页面要的 | 插件函数 |
|---|---|
| 群的设置和词 | `groupState(群号)`、`resolveConfig(ctx, 群号)`、`loadWords()` |
| 改群的设置 | `saveGroupConfig(群号, patch)` |
| 改全局的设置 | 走框架的 `registry.set('word-filter', patch)` |
| 加词、删词、清空 | `editWords({groupId, op, bucket, word})`，不传群号就是全局 |
| 测一句话 | `detect(text, 配置, loadWords(群号))` |
| 信用分列表 | `memberRows(群号, 配置, ctx)` |
| 改信用分 | `adjustCredit(群号, QQ 号或 openid, 配置, 分数, ctx)` |

- `op` 是 `add`、`remove`、`clear`。`bucket` 是 `warning`、`block`、`severe`、`allow`，全局另有 `extraProfanity`、`extraPorn`。
- 动作类设置（如 `actBlock`）在 `own`、`base` 里用逗号字符串，例如 `"recall,ban,warn"`。`resolveConfig` 返回的是数组，要转一下。
- `recordDays` 只能在全局改，群的 `schema` 里去掉它。
- 测试时 `draft` 是页面上还没保存的改动，只用于这一次判断，**不能写入，也不能计违规**。
- 昵称、名片、身份、入群时间来自 `ctx.getGroupMemberInfo`。只有 openid 的人 `qq` 给 `null`。`members/:id` 的 `id` 由后端生成。

### 违规记录 `GET /violations?group=&level=&q=&before=`

```json
{
  "days": 30,
  "next": "下一页的游标，没有更多就是 null",
  "rows": [{
    "id": "", "at": 0, "groupId": "", "groupName": "", "qq": "", "nickname": "", "card": "",
    "level": "block", "bank": "ad", "word": "中转站", "text": "消息原文", "truncated": false,
    "actions": ["recall", "ban", "warn"], "failed": ["ban"], "muteMinutes": 30,
    "scoreBefore": 100, "scoreAfter": 75
  }]
}
```

- 用插件的 `violationRecords({groupId, level, query, before, limit})`。插件自己负责保存和到期删除，默认 30 天。
- 插件返回的 `next` 是对象 `{at, id}`，`before` 也要传对象。给页面时转成一个字符串（例如 `时间_编号`），页面会原样放进 `before` 传回来，后端再拆开。
- 需要转换：`failed` 是 `results` 里失败的动作，`muteMinutes` 是 `muteSeconds / 60`，`days` 是全局的 `recordDays`。刷屏记录的 `level` 是 `flood`，`bank` 和 `word` 是 `null`，照原样给就行。`muteSeconds` 为 `null` 时 `muteMinutes` 给 0。

### 操作记录 `GET /audit?before=`

返回 `{rows: [{id, at, who, action, target, detail, ok}], next}`，新的在前，每页 50 条左右。

控制台里每次写操作都要记，失败的也记（`ok: false`）。`who` 是登录账号的名字。建议和普通日志分开存，用 SQLite 就够。

### 运行日志 `GET /logs?level=&q=&before=`

返回 `{available, rows: [{id, time, level, scope, text}], next}`，新的在前，每页 100 条左右。

- 读 `config.log.file` 指向的文件。没有设置就回 `available: false`，`rows` 给空数组。从文件末尾往前读，不要整个读进内存。
- 每行的格式是 `时:分:秒.毫秒 级别 [来源] 内容`。`time` 只取时分秒，日志里没有日期，不要自己补。`level` 转成小写。
- 查询参数 `level` 是最低级别：`warn` 包括警告和错误，`error` 只有错误。
- **返回前必须脱敏**：去掉 token、密钥、`Authorization`、网址里的参数，以及消息原文和申请附言。`收到 `、`全量 收到` 开头的行，和 `收到申请` 里 `附言=` 后面的内容都带原文。
- 页面每 5 秒刷新一次，这个接口要快。

### 运行状态和重启

| 接口 | 返回 |
|---|---|
| `GET /runtime` | `{online, startedAt, canRestart, pendingRestart}` |
| `POST /restart` | `{}`，收到请求就返回，不用等重启完成 |

- `startedAt` 是机器人进程这次启动的时间。页面靠它变新来判断重启成功，最多等 90 秒。重启期间 `online` 给 `false`，控制台服务自己不能停。
- `pendingRestart` 表示有修改还没生效：上次启动以后，用下面的设置或管理员名单接口改过东西。
- **机器人自己退出后不会自动回来。** 要由控制台服务或守护程序负责：先通知机器人执行 `core.stop()` 正常收尾，等它退出，再启动新进程，并保证同时只有一个实例。Linux 上可以用 systemd 的 `Restart=always`。
- **Windows 上不要直接结束进程**，那样会跳过插件收尾，没写完的信用分和违规记录可能丢失。项目自带的计划任务只在异常退出时重试，正常退出不会拉起。
- 没有配置好这些之前，`canRestart` 给 `false`，页面会隐藏按钮。
- 重启命令要写死在后端，不能接受浏览器传来的命令或参数。连续重启要限制，例如 2 分钟一次。

### 机器人设置

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET`、`PATCH /settings` | 见“通用约定” | `{schema, own, base}` |
| `GET /admins` | | `[{qq, nickname}]` |
| `POST /admins` | `{qq}` | 整个名单 |
| `DELETE /admins/:qq` | | 整个名单 |

| 页面上的键 | `config.json` 里的位置 |
|---|---|
| `groupPerMinute`、`dedupeSeconds` | `send.groupPerMinute`、`send.dedupeSeconds` |
| `fallback` | `fallback.enabled` |
| `allowSend` | `onebot.allowSend` |
| 管理员名单 | `admin.qqs` |

- 写 `config.json` 用可靠性修复里新增的 `writeJsonAtomic`（`src/core/atomic-json.ts`），只改对应的键，其余原样保留。
- 框架启动时才读这些，页面上已经写明“重启后生效”。名单里至少留一个人。

## 五、建议的顺序

1. 合并可靠性修复（`fix/reliability` 分支的 PR），装上违禁词插件 0.4.0。两个要一起更新。
2. 登录、会话、权限，加上所有 `GET` 接口。先只在本机用。
3. 逐个开放写接口，同时做操作记录。先做设置和词库，再做成员管理、发消息、插件操作，最后做重启。
4. HTTPS 和登录限制都到位后，再映射到公网。
