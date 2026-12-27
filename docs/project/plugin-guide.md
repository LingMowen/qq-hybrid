# 插件开发指南

从一个群聊指令开始。完整的钩子签名、`ctx` 方法和数据结构见 [接口契约](./interface-contract.md)。

---

## 一、三十秒上手

在 `plugins/hello/` 下放两个文件。目录名 `hello` 是插件 ID，`plugin.json` 声明显示名。

```json
{
  "name": "hello",
  "displayName": "问好"
}
```

`index.mjs` 只处理有数字群号的群消息，并检查回复结果。

```js
export async function plugin_onmessage(ctx, msg) {
  if (msg.kind !== 'group' || !msg.groupId || msg.text !== '在吗') return false;
  const ack = await ctx.reply(msg, '在');
  if (!ack.ok) ctx.logger.warn('问好回复失败');
  return true;
}
```

在测试实例启动前放好目录。`npm start` 会连接真实通道。加载成功可看到 `[plugin] 已加载 hello（问好）`。在已确认映射、官方机器人在群且有发言权限的测试群中触发「在吗」，检查回复和日志。重复发同一句可能触发去重。

---

## 二、目录放哪、什么时候加载

- 在 `plugin.dir`（默认 `plugins/`）下一个子目录放一个插件。以 `.` 或 `_` 开头的目录会被跳过。`plugins/` 默认被 Git 忽略，部署时要另外确认文件齐全。
- 清单可选。入口依次取 `entry`、`main`、`index.mjs`。上下文显示名依次取 `displayName`、`plugin`、`name`、目录名。数字 `priority` 默认是 0，消息和事件先交给优先级高的插件，同级沿用加载顺序。非有限值按 0 处理并记录警告。
- 框架按发现顺序加载，不保证目录名字典序。消息或专用事件钩子及时返回 `true` 后，后续插件不再处理这条事件。别依赖文件名抢占指令。
- `plugin.disabled` 中的插件仍可能导入模块并执行初始化，框架会跳过其消息、事件和定时任务。避免在模块顶层或初始化时执行审批、发送等业务动作。首次启动时，插件加载早于通道连接。

### 二·一、热重载

启动时发现插件目录后，默认开启热重载。目录起初为空时，添加第一个插件后需要重启。`plugin.hotReload: false` 可关闭监听，`plugin.hotReloadDebounceMs` 调整事件合并窗口，默认 300 毫秒。

`.mjs`、`.js`、`.cjs`、`.json` 的文件事件可触发检查，隐藏路径、`node_modules` 和编辑器临时文件会被忽略。窗口结束后再比较目录指纹。常规文件按相对路径和内容 SHA-1 的前 16 个十六进制字符比较，等长改动也能识别，单改时间戳通常不重载。单文件超过 2 MiB 才改用大小和修改时间。

收到变化时，框架暂停旧实例的新调用，等待在途任务结束，执行 `plugin_cleanup`，再加载新入口。看 `[hot]` 和 `[plugin]` 日志确认结果。

- `已热重载` 表示已替换实例。仅入口导入使用新的 URL，修改被引用的依赖模块后也要核实实际行为。
- 新版加载失败时，旧版可能重新初始化。看到 `已恢复旧版本继续运行` 才能确认恢复成功。
- 旧实例尚未排空、清理未完成或超时的初始化仍在运行时，框架会保持隔离。等待实际操作结束并排查卡住的任务，修正后再触发加载，必要时受控重启。不要假设超时会自动取消操作或恢复旧版。

让 `plugin_init` 可重复调用，`plugin_cleanup` 只回收本实例创建的资源，并能在部分清理后重试。清理抛错会释放目录锁，超时仍在运行则继续隔离。停机时框架会重试明确失败的清理一次，仍未完成就记录错误并以非零状态退出。下面用模块变量保存定时器，避免清理到别的实例。周期业务优先用第三节的框架调度。

```js
let timer;
export function plugin_init(ctx) {
  clearInterval(timer);
  timer = setInterval(() => ctx.logger.debug('定时器运行中'), 30 * 60_000);
}
export function plugin_cleanup() {
  clearInterval(timer);
  timer = undefined;
}
```

### 二·二、配置保存与应用

`ctx.config` 按键浅合并。优先级从低到高依次为清单 `defaults`、`config.json` 内的 `plugin.config[插件ID]`、`data/plugin-settings/<id>.json`。嵌套对象会整项替换。手改后两处文件需重启读取。

通过 `await ctx.setPluginConfig(id, patch)` 修改覆盖项时，`null` 删除该项覆盖，`undefined` 忽略。框架按 schema 校验已声明的键，数字可用 `min` / `max` 指定上下界，单选接受一个字符串或数字，多选接受值数组。同一插件的修改串行执行，试载成功后才原子保存覆盖。失败返回 `ok: false` 并保留原设置。关闭热重载时保存成功返回 `ok: true, reloaded: false`。启用热重载时，钩子内会与重载互等的调用直接返回失败。

---

## 三、钩子与声明

| 导出 | 参数 | 用途 |
|---|---|---|
| `plugin_init` | `ctx` | 初始化资源 |
| `plugin_cleanup` | `ctx` | 卸载、退出或初始化失败时清理资源 |
| `plugin_onmessage` | `ctx, msg` | 群聊和私聊消息 |
| `plugin_onrequest` | `ctx, req` | 好友申请、入群申请和邀请 |
| `plugin_onnotice` | `ctx, notice` | 进群、退群、禁言等通知 |
| `plugin_oninteraction` | `ctx, interaction` | 官方按钮等互动 |
| `plugin_onevent` | `ctx, event` | 接收 `{type, data}`，含本插件没声明专用钩子的事件。返回值不短路 |
| `plugin_settings` | `ctx, groupId?` | 提供设置面板和指令声明 |
| `plugin_schedules` | `ctx` | 同步返回任务数组，每项有 `name`、五段 `cron`、`run(ctx)` |
| `plugin_config_schema` | 数组 | 描述配置项，直接导出数组 |

至少提供一个加载器识别的入口。只有 `plugin_cleanup` 或 `plugin_schedules` 会被跳过。纯定时插件可另外导出 `plugin_init`。同一插件有专用事件钩子时，这条事件不会再交给它的 `plugin_onevent`。

**超时只结束框架等待。** 默认等待上限为 20 秒，可用 `PLUGIN_HOOK_TIMEOUT_MS` 调整。消息和事件钩子超时后，分发可继续到后面的插件。设置读取超时可能返回 `undefined`，按设置授权执行的指令会跳过。定时任务 `run` 超时后仍持有运行锁，直到实际任务结束。异步钩子应返回或 `await` 工作对应的 Promise，给外部请求设置自己的截止时间，对重复处理做好保护。

---

## 四、`ctx` 上有什么

下表列常用接口。发送、账号动作和远程查询要 `await`，结果列写的是等待后的值。

| 接口 | 用途 | 结果 |
|---|---|---|
| `ctx.logger`、`ctx.config` | 带显示名的日志和合并后的配置 | 本地对象 |
| `ctx.userLevel(msg)`、`ctx.allowAtLeast(msg, need)` | 判定身份等级、核对最低要求 | 等级、布尔值 |
| `ctx.sendToGroup(groupId, text)` | 按数字群号发送群文本 | `SendAck` |
| `ctx.reply(msg, text)` | 回复原消息，群文本优先官方，私聊需要 QQ 号 | `SendAck` |
| `ctx.replyMarkdown(msg, markdown, keyboard?)` | 官方群 Markdown 回复 | `SendAck` |
| `ctx.sendPrivate(userId, text)` | 真实账号私聊 | `SendAck` |
| `ctx.resolveGroup(groupId)` | 查数字群号映射 | `{groupOpenid, capability}` 或 `undefined` |
| `ctx.resolveGroupByOpenid(openid)` | 反查群号 | `{groupId, capability}` 或 `undefined` |
| `ctx.resolveUser(idOrOpenid)` | 查用户映射 | `{userId, userOpenid}` 或 `undefined` |
| `ctx.isGroupActive(groupIdOrOpenid)` | 检查官方机器人在群状态 | 布尔值 |
| `ctx.handleRequest(kind, flag, approve, reason?)` | OneBot 好友或群申请 | `{ok, error?}` |
| `ctx.setGroupAddRequest(flag, subType, approve, reason?)` | OneBot 入群申请或邀请 | `{ok, error?}` |
| `ctx.getPendingRequests()` | OneBot 群申请队列 | `{ok:true, list}` 或 `{ok:false, error?}` |
| `ctx.approveJoinRequest(groupId, memberOpenid, opts)` | 官方入群审批 | `SendAck` |
| `ctx.moderation` | 根据消息来源和可用身份处理撤回、禁言、踢人 | `targetOf`、`recall`、`mute`、`kick` 等方法 |
| `ctx.kickMember`、`ctx.banMember`、`ctx.leaveGroup` | 真实账号群管理 | `{ok, error?}` |
| `ctx.listGroups()`、`ctx.getGroupMemberList(groupId)`、`ctx.getGroupNotice(groupId)` | 查询群、成员、公告 | 数组，失败时可能为空 |
| `ctx.getGroupInfo(groupId)`、`ctx.getGroupMemberInfo(groupId, userId)` | 查询单个群或成员 | 对象或 `undefined` |

`SendAck` 包含 `ok`，还可能提供 `messageId`、`via` 和 `error`。检查失败信息，避免把空数组当成已确认没有记录。对审批、禁言、踢人和退群等会改变真实账号或群状态的操作，先核对来源、目标和操作者权限。

---

## 五、群号和 openid 怎么用

`msg.origin` 区分 `onebot` 与 `official`。`msg.groupId` 是数字群号字符串，`msg.userId` 是 QQ 号。官方消息可只有 `groupOpenid` 和 `userOpenid`，框架按已有映射补齐数字标识。`senderKey` 优先取 QQ 号，其次取用户 openid，缺失时为空串。`senderIsQq` 可判断它是否为 QQ 号。

- 按数字群号操作需要已确认的映射。`ctx.resolveGroup` 只能说明查到了绑定和档位，不能保证机器人仍在群或有发言权限。
- 在群检查也接受有效官方 `groupOpenid`（32 位十六进制）。只有 openid 的官方事件可能进入插件。需要数字群号的接口仍需先判断 `msg.groupId`，不能把 openid 填入这个字段。群消息缺少群号时，`ctx.reply` 返回 `ok:false`，即使已知 `userId` 也不会转成私聊。
- 同文和挑战 `nonce` 都不会自动写绑定。由可信操作者核实群号与官方标识后显式调用 `confirmMapping`，用户映射另用 `upsertUser`。流程见 [运维手册 5.3](./ops-manual.md#53-群发不出去)。插件不要硬编码映射或自行拼官方请求。

---

## 六、权限和回复

**按框架等级授权。** `ctx.userLevel(msg)` 由低到高为 `member`、`admin`、`owner`、`botAdmin`。`admin.qqs` 或 `admin.openids` 命中时优先判为 `botAdmin`，否则按 `msg.role` 判断群主或管理员，缺失时按普通成员处理。OneBot 断线时核心还可能用名单补齐缺失的 `role`。只比较 `msg.role` 会误判机器人管理员。

用 `ctx.allowAtLeast(msg, 'admin')` 允许群管理、群主和机器人管理员。只允许机器人管理员时传 `'botAdmin'`。指令入口自己校验权限，即使指令也在 `plugin_settings` 里声明了 `need`。

```js
export async function plugin_onmessage(ctx, msg) {
  if (msg.kind !== 'group' || !msg.groupId || msg.text !== '查看权限') return false;
  const text = ctx.allowAtLeast(msg, 'admin')
    ? `当前等级 ${ctx.userLevel(msg)}`
    : '此指令需要管理员权限';
  const ack = await ctx.reply(msg, text);
  if (!ack.ok) ctx.logger.warn('权限提示发送失败');
  return true;
}
```

**保留原消息。** `reply` 和 `replyMarkdown` 用传入的 `msg` 判断管理员身份，随本次回复传递业务限流豁免。只有官方来源且带 `msg.id` 时才传官方被动回复的 `msgId`。OneBot 消息 ID 不可替代。`sendToGroup` 不会继承上一条消息的身份。管理员仍受在群检查、平台权限、额度和同文去重约束。

---

## 七、四个常用写法

### 7.1 补查积压的入群申请

在通道就绪后的授权指令或定时任务中调用。下面只统计当前群可处理的申请。

```js
async function countPending(ctx, groupId) {
  const r = await ctx.getPendingRequests();
  if (!r.ok) {
    ctx.logger.warn('申请队列查询失败');
    return undefined;
  }
  return r.list.filter(it => it.groupId === groupId && it.actionable && it.flag).length;
}
```

`checked` 只表示是否有人看过。`checked:true` 也可能仍待处理。`actionable` 由是否有 `flag` 决定。队列会按群访问状态过滤，查询失败和零条待审应分开处理。

### 7.2 单条申请按来源处理

`plugin_onrequest` 收到的申请有不同处理凭据。OneBot 使用原始 `flag`，申请加群对应 `add`，邀请对应 `invite`。官方申请使用 `memberOpenid` 和 `joinRequestId`。下面的辅助函数只在上层已核对群、申请人、审批权限和明确决定后调用。不要在每次收到申请时无条件同意。

```js
async function reviewApplication(ctx, req, approve) {
  if (typeof approve !== 'boolean' || req.kind !== 'group-apply' || !req.groupId) return;
  if (req.origin === 'official' && req.memberOpenid && req.joinRequestId) {
    return ctx.approveJoinRequest(req.groupId, req.memberOpenid, {
      approve, joinRequestId: req.joinRequestId,
    });
  }
  if (req.origin === 'onebot' && req.flag) {
    return ctx.setGroupAddRequest(req.flag, 'add', approve);
  }
}
```

上层 `await` 后检查返回值。`undefined` 表示未发起操作，有结果时看 `ok`。处理结果不明时先复核状态，避免向两个通道重复提交。

### 7.3 读群公告

```js
export async function plugin_onmessage(ctx, msg) {
  if (msg.kind !== 'group' || !msg.groupId || msg.text !== '公告') return false;
  const notices = await ctx.getGroupNotice(msg.groupId);
  const text = notices[0]?.text.slice(0, 200) || '没有公告，或者这次没取到';
  const ack = await ctx.reply(msg, text);
  if (!ack.ok) ctx.logger.warn('公告回复失败');
  return true;
}
```

### 7.4 主动私聊

`ctx.sendPrivate` 走真实账号，目标必须是已核实的 QQ 号。发给预先配置的联系人时，先确认配置和对方的接收意愿。

```js
async function notifyAdmin(ctx, adminQq) {
  if (!adminQq) return;
  const ack = await ctx.sendPrivate(adminQq, '有新申请，请查看待审队列');
  if (!ack.ok) ctx.logger.warn('管理员通知未发出');
}
```

---

## 八、调试

1. 看 `[plugin] 已加载`、启停汇总和最近的 `[hot]` 日志。`npm run status` 只读本地配置与映射，不运行插件。
2. 用 `ctx.logger` 记录必要的分支和成功状态。不要输出整份配置、原始事件、令牌、申请凭据或个人标识。
3. 检查 `msg.origin`、`kind`、群号是否存在、在群状态和权限。自身消息、回声、重复消息以及已被前置插件处理的消息都可能到不了当前钩子。OneBot 的非文本消息可带 `[image]`、`[record]`、`[json]` 等占位符。
4. 回复失败看 `ok` 和 `error`。同群同文的并发请求可能共用一次发送，成功后窗口内的重复请求也可能被去重。`ok:true` 不等于每次都新增一条消息。
5. `npm run test:offline` 运行指定的插件离线演练，不会自动发现你新写的插件。可另外用模拟的 `ctx` 检查群号缺失、权限不足和发送失败等分支。

---

## 九、本地插件示例

本机装有下列插件时，可按用途阅读入口文件。

| 插件 | 看它学什么 |
|---|---|
| `plugins/demo-commands/` | 菜单、指令分发和设置声明 |
| `plugins/auto-approve/` | 申请、通知和群内管理指令 |
| `plugins/admin-review/` | 人工审核和成员核查 |
