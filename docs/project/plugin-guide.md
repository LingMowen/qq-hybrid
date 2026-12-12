# 插件开发指南

只讲「怎么用最少的东西跑通一个插件」。钩子签名、`ctx` 每个方法的完整语义、数据结构、必守规则都在 [interface-contract.md](./interface-contract.md) 里，**以那份为准**，这里不抄第二遍。

---

## 一、三十秒上手

```
plugins/hello/
  plugin.json    清单
  index.mjs      入口（ESM）
```

`plugin.json` 里**所有字段都是可选的**，兜底规则：没写 `entry`/`main` 就用 `index.mjs`，没写 `displayName` 就用 `plugin`，再没有就用目录名。

```json
{
  "name": "hello",
  "displayName": "问好"
}
```

`index.mjs`——十行，能跑：

```js
// plugins/hello/index.mjs
export function plugin_onmessage(ctx, msg) {
  if (msg.text === '在吗') {
    ctx.reply(msg, '在');
    return true;        // 已处理，后面的插件不再看这条
  }
  // 不认识的别 return true，交回框架
}
```

放好目录，重启进程（`npm start`），日志里出现这行就成了：

```
[plugin] 已加载 hello（问好）
```

在群里发「在吗」，机器人回「在」。

---

## 二、目录放哪、什么时候加载

- 目录在 `plugin.dir` 下（默认 `plugins/`），**一个子目录一个插件**
- 以 `.` 或 `_` 开头的目录会被跳过，可以拿来做草稿
- 加载顺序就是目录名的排序；一个钩子返回 `true` 就短路，后面的插件收不到那条事件
- **改完插件不用重启**，见下面「二·一 热重载」

加载失败不会拖垮主进程，但那个插件会被跳过，日志里紧邻一条 error：`plugin.json 解析失败`、`找不到入口 xxx，跳过`、`没有导出任何钩子，跳过`。

### 二·一、热重载

进程启动后会盯着 `plugins/` 目录，改完文件保存即可生效：

```
22:29:52.541 INFO  [hot] demo-commands: 已热重载
```

保存后约 300 毫秒触发（编辑器一次保存常连着几个文件事件，这个窗口把它们的合成一次）。监听的只有 `.mjs` / `.js` / `.cjs` / `.json`；`.txt`、`.swp`、`.tmp`、以 `.` 开头的隐藏目录、`node_modules` 一律忽略。

**防抖之后还有一道指纹关**：窗口到了不等于马上重载，框架还会比一次目录内容指纹（文件名 + 字节数 + mtime）。指纹和上次重载时一样就不动——因为文件系统事件不等于内容变了，Windows 上杀软扫描、索引服务、只改了属性都会发事件。这道关是为了防止反复重载把插件自己的定时器一直重置（`setInterval` 每重载一次重新计时，插件就永远走不到真正干活那一步）。

所以：**改代码一定生效**（哪怕改完长度一样）；`touch` 只动时间戳、内容一字未改，**不会**重载；什么都没变却收到事件时当然也不会。

**新代码写坏时不会把线上功能弄没**：

```
ERROR [plugin] probe: 加载入口失败 {"error":"Unexpected token '{'"}
ERROR [hot]    probe: 新版本加载失败，已恢复旧版本继续运行
```

此时旧插件被重新拉起来继续跑，等你修好再保存一次就换过去。

关掉：`config.json` 写 `"plugin": { "hotReload": false }`（生产环境想彻底固定代码时用）。合并窗口可调：`hotReloadDebounceMs`。

**热重载对钩子有两条硬要求，否则重载后会静默失效：**

**① `plugin_init` 必须可重入。** 重载时会再调一次，如果它无条件 `setInterval` 而不先清旧的，重载十次就有十个定时器一起跑。

```js
// 对：先清再起
export async function plugin_init(ctx) {
  clearInterval(globalThis[KEY]);          // 清掉上一次的
  globalThis[KEY] = setInterval(tick, 30 * 60_000);
}

// 错：重载三次就有三个轮询
export async function plugin_init(ctx) {
  globalThis[KEY] = setInterval(tick, 30 * 60_000);   // 旧的永远没人清
}
```

**② `plugin_cleanup` 必须真的把定时器/连接/监听器清掉。** 它不是「最好有」，是热重载的前提——框架在加载新版本**之前**先调它。

顺序不能反，原因是插件常把状态挂在 `globalThis` 上的同一个 key：先加载新的，新 `plugin_init` 把定时器写进那个槽位，紧接着旧 `plugin_cleanup` 读同一个槽位，`clearInterval` 拿到的就是**新定时器**——重载后插件彻底不工作了，而日志里「启动」和「已停止」紧挨着，看着还挺正常。

用全局 key 存定时器时，记得清理函数读的也必须是它自己那次写入的值，别假设槽位里还是自己的。

---

## 三、六个钩子

| 钩子 | 签名 | 时机 | 返回 `true` |
|---|---|---|---|
| `plugin_init` | `(ctx) => void \| Promise<void>` | 加载后 | 无意义 |
| `plugin_cleanup` | `(ctx) => void \| Promise<void>` | 卸载 / 退出前 | 无意义 |
| `plugin_onmessage` | `(ctx, msg) => boolean \| void` | 收到消息 | 已处理，后续插件不看 |
| `plugin_onrequest` | `(ctx, req) => boolean \| void` | 收到加好友 / 入群申请与邀请 | 同上 |
| `plugin_onnotice` | `(ctx, notice) => boolean \| void` | 收到通知（进群、退群、禁言…） | 同上 |
| `plugin_onevent` | `(ctx, event) => void` | 其它事件，`{type, data}` | 不看返回值 |

全部可选，导出一个就能跑。`plugin_init` 抛错会导致**整个插件被跳过**（其它钩子里的异常会被吞掉并记日志，不会影响框架）。

各钩子收到的对象结构见契约的「数据结构」一节。要点只有一条：**`msg.groupId` 是群号（`1106748379` 这种），不是 openid。**

---

## 四、`ctx` 上有什么

| 方法 | 一句话 | 返回 |
|---|---|---|
| `ctx.logger` | `{info, warn, error, debug}`，前缀自动带插件名 | — |
| `ctx.config` | `plugin.json` 的 `defaults` 与用户配置合并后 | `Record<string, unknown>` |
| `ctx.sendToGroup(groupId, text)` | 发群消息（走官方机器人） | `SendAck` |
| `ctx.reply(msg, text)` | 回到消息来源：群消息当群发，私聊自动走真实账号 | `SendAck` |
| `ctx.sendPrivate(userId, text)` | 主动私聊任意 QQ 号，不需要 openid、不要求对方先说话 | `SendAck` |
| `ctx.resolveGroup(groupId)` | 这个群能不能发、什么档位 | `{groupOpenid, capability}` \| `undefined` |
| `ctx.handleRequest(kind, flag, approve, reason?)` | 处理申请（含好友申请），`kind` 决定协议侧 `sub_type` | `{ok, error?}` |
| `ctx.setGroupAddRequest(flag, subType, approve, reason?)` | 只处理入群申请 / 邀请，`subType` 由你对 | `{ok, error?}` |
| `ctx.getPendingRequests()` | 把队列里积压的入群申请捞一遍 | `{ok:true, list}` \| `{ok:false, error?}` |
| `ctx.kickMember(groupId, userId, rejectAddRequest?)` | 踢人 | `{ok, error?}` |
| `ctx.banMember(groupId, userId?, durationSec)` | 禁言，`0` 解除，`userId` 不传 = 全群 | `{ok, error?}` |
| `ctx.leaveGroup(groupId, dismiss?)` | 退群 / 解散 | `{ok, error?}` |
| `ctx.listGroups()` | 机器人所在的群 | `[{groupId, groupName}]` |
| `ctx.getGroupInfo(groupId)` | 群名与人数（判断群是否满） | `{groupName, memberCount?}` \| `undefined` |
| `ctx.getGroupMemberList(groupId)` | 群成员全量，`userId` 是真实 QQ 号 | `GroupMember[]` |
| `ctx.getGroupMemberInfo(groupId, userId)` | 单查一个成员，`qqLevel`/`qage` 只有这条路可靠 | `GroupMember` \| `undefined` |
| `ctx.getGroupNotice(groupId)` | 群公告，`text` 已解码 HTML 实体 | `GroupNotice[]` |

`SendAck` = `{ok, messageId?, error?}`，`{ok, error?}` 就是 `ApproveResult`。**这些方法都不抛异常，失败只体现在 `ok:false` 上**——不看 `ok` 等于把失败当成功。

`ctx.sendPrivate` / `getPendingRequests` / `setGroupAddRequest` / `getGroupNotice` 是四条新加的通道，能直接抄的写法在 [§七](#七四个新方法能直接抄的写法)。

参数细节、`kind` 的取值、哪些方法走哪条腿，全在 [interface-contract.md](./interface-contract.md)。这里只说三个最容易踩的点：

- **`ctx.config` 是合并后的结果**，读不到某个键说明 `defaults` 和用户配置里都没有，不是 `undefined` 有问题。
- **`sendToGroup` 返回的 `ok` 必须看**。群没配对时它返回 `{ok:false, error:'群 X 未配对…'}`，而不是抛异常——不检查就是把失败当成功。
- **`kickMember` / `banMember` / `leaveGroup` / `handleRequest` 都是不可逆的**。删人、禁言、退群在真号上留痕，写之前想清楚触发条件，别做成「任何消息都匹配」。

---

## 五、openid 不归你管

这是本框架和 kakake 最根本的差别，值得单独写一节。

插件拿到手的只有**群号**和**QQ 号**。openid 是官方接口的路径参数，形如 `C647DE8F888E91E0F59AF15719946A7B`，**插件永远看不到它，也不需要看到**：

- 发消息时，`ctx.sendToGroup(groupId, text)` 内部自己去映射表查 openid，查不到就返回失败
- 查映射、维护映射、学习映射，全是框架的事
- 插件的世界里只有群号，跟你在群里看到的那个数字一模一样

所以：**不要试图从 `msg` 里翻 openid，不要自己拼官方 API 请求，不要缓存 openid。** 想让某个群能发消息，做法是让那个群正常收到一句话，让框架去学，而不是在插件里硬编码一个 openid。

---

## 六、几个常见写法

**只处理群消息**（私聊事件也会进 `plugin_onmessage`）：

```js
if (msg.kind !== 'group' || !msg.groupId) return false;
```

**别跟自己的消息打架**。框架默认会把 `msg.isSelf === true` 的直接跳过，但如果你在插件里主动发消息，注意别把回复当新指令：

```js
if (msg.isSelf) return false;    // 保险起见写一行
```

**权限判断**用 `msg.role`，取值 `owner` / `admin` / `member`：

```js
if (msg.role !== 'owner' && msg.role !== 'admin') {
  await ctx.reply(msg, '这个指令只有管理员能用');
  return true;
}
```

**异步要 await**。钩子可以是 async，但框架调度时不会替你等太久，`sendToGroup` / `reply` 一律 `await`，然后看 `ok`：

```js
const ack = await ctx.reply(msg, text);
if (!ack.ok) ctx.logger.warn(`回复失败：${ack.error}`);
```

**前置声明配置**，让用户不用改代码就能调：

```json
"defaults": { "menuTitle": "可用指令", "adminOnly": true }
```

```js
const title = ctx.config.menuTitle ?? '可用指令';
```

---

## 七、四个新方法：能直接抄的写法

四条都是「真实账号那条腿」的能力，官方机器人给不了。全部返回对象、全部不抛异常，**每一处都要看 `ok`**。

### 7.1 补审积压的入群申请

`request` 事件只在发生那一刻推一次，重启窗口里进来的申请就永远收不到了。`getPendingRequests` 去服务端把队列捞一遍，两者配合才不漏。

```js
// plugins/approve-backlog/index.mjs
export async function plugin_init(ctx) {
  // plugin.json 里声明的 defaults：{"autoApproveGroups": []}
  const whitelist = ctx.config.autoApproveGroups ?? [];

  const r = await ctx.getPendingRequests();
  if (!r.ok) {
    // 查询失败 ≠ 没人申请。直接返回，下一轮再说，别当成队列已空。
    ctx.logger.warn(`队列查询失败，本轮不动：${r.error ?? '未知原因'}`);
    return;
  }

  const todo = r.list.filter((it) => it.flag && whitelist.includes(it.groupId));
  for (const it of todo) {
    // it.subType 是从 flag 第 5 段推出来的，原样回传即可
    const ack = await ctx.setGroupAddRequest(it.flag, it.subType, true);
    ctx.logger.info(
      ack.ok
        ? `同意 ${it.nickname ?? it.userId} 进 ${it.groupName ?? it.groupId}`
        : `处理 ${it.request} 失败：${ack.error}`
    );
  }
  ctx.logger.info(`积压 ${todo.length} 条，处理完毕`);
}
```

两点：`r.list` 里**只有 `checked:false` 的条目**（`checked:true` 是「被人看过」，不代表已处理）；`flag` 和 `groupId` 在类型上都是可选的，进来先判一次。

### 7.2 单条申请实时处理

事件那条路走 `plugin_onrequest`，用它的人少一步「查队列」，但要自己对上 `subType`。

```js
export async function plugin_onrequest(ctx, req) {
  if (req.kind === 'friend') return false;        // 好友申请不归这里管，交回框架

  // subType 必须和申请类型对上：邀请 → invite，申请加群 → add
  const subType = req.kind === 'group-invite' ? 'invite' : 'add';
  const ack = await ctx.setGroupAddRequest(req.flag, subType, true);

  if (!ack.ok) {
    ctx.logger.warn(`处理 ${req.kind} 失败：${ack.error}`);
    return false;                                  // 没成，让后面的插件再试
  }
  return true;                                     // 处理了才短路
}
```

`sub_type` 和 `flag` 第 5 段不一致时，服务端**不报参数错，直接拒绝**——所以别把 `'add'` 拿去试一条邀请。

### 7.3 读群公告

```js
export async function plugin_onmessage(ctx, msg) {
  if (msg.text !== '公告' || !msg.groupId) return false;

  const notices = await ctx.getGroupNotice(msg.groupId);
  if (!notices.length) {
    await ctx.reply(msg, '这个群没有公告，或者这次没取到');
    return true;
  }

  const top = notices[0];                                    // 最新在前
  const when = top.publishTime
    ? new Date(top.publishTime * 1000).toLocaleString('zh-CN')
    : '时间未知';
  await ctx.reply(msg, `最新公告（${when}）：\n${top.text.slice(0, 200)}`);

  // 入群须知：置顶 + 推送给新成员，两个标记一起才准
  const guide = notices.find((n) => n.pinned && n.sendToNewMembers);
  if (guide && msg.userId) await ctx.sendPrivate(msg.userId, guide.text);

  return true;
}
```

`text` 已经是解码后的正文——`&nbsp;`、`&#10;` 都被处理过，行尾空白和连续空行也清掉了，**不要再自己解一遍实体**。取不到公告时回的是空数组，不区分「没有」和「失败」。

### 7.4 主动私聊

```js
// 给管理员发告警：userId 就是 QQ 号，不是 openid，也不需要对方先说过话
const ack = await ctx.sendPrivate('3444282004', `[告警] 群 ${groupId} 有新申请`);
if (!ack.ok) ctx.logger.error(`告警没发出去：${ack.error}`);
```

对比一下三条发送通道，别用错：

| 通道 | 走谁 | 什么时候用 |
|---|---|---|
| `ctx.sendToGroup` | 官方机器人 | 群消息，正常业务 |
| `ctx.reply` | 群消息走官方（未配对退回真实账号）；私聊走真实账号 | 回复触发者 |
| `ctx.sendPrivate` | 真实账号 | 主动通知，对方没先开口也行 |

---

## 八、调试

1. 先看加载日志：`[plugin] 已加载 <目录名>（显示名）`。没有这行，插件根本没进内存。
2. 用 `ctx.logger.info(...)` 打点，不要去 `console.log`——`ctx.logger` 会带插件名前缀，一眼能看出是谁在说话。
3. `plugin_init` 里打一行「已就绪」加当时的配置，配置读错第一时间就能发现。
4. 消息进不来时先确认两件事：`msg.kind` 对不对；`msg.text` 是不是被判空了。**非文本消息的 `text` 不是空串**——图片是 `[image]`、语音是 `[record]`、卡片是 `[json]`，纯媒体消息照样进插件，原始段在 `msg.raw.message` 里。真正收不到只剩两种情况：`msg.isSelf === true` 被自己过滤了，或者协议端连 `raw_message` 都没给（这时日志里有一条 debug）。
5. 回复不出去就是 `ok:false`，原因在 `error` 里，按 [运维手册 5.3](./ops-manual.md#53-群发不出去) 排查。

---

## 九、仓库里现成的两个例子

| 插件 | 行数 | 看它学什么 |
|---|---|---|
| `plugins/demo-commands/` | 115 | 最小指令路由：菜单 → 数字指令 → 不认识的 `return false` |
| `plugins/auto-approve/` | 597 | 完整用法：申请审核（`plugin_onrequest`）、积压补审（`getPendingRequests`）、通知（`plugin_onnotice`）、配置项、群内管理指令、日志分段 |
| `plugins/admin-review/` | 799 | 管理侧全流程：公告、成员核查、批量处置 |

先读 `demo-commands`，再看 `auto-approve` 怎么把同一套东西组织成能上线的规模。
