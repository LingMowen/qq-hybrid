# 内部协议：统一信封与投递

> 收端给什么、发端要什么，中间用这一个形状对齐。

---

## 1. 为什么要归一化

两侧事件结构差得很远：

| | OneBot 11 | QQ 官方 |
|---|---|---|
| 事件判别 | `post_type` / `message_type` | `t`（如 `GROUP_AT_MESSAGE_CREATE`） |
| 群标识 | `group_id`（数字） | `group_openid`（32 位串） |
| 人标识 | `user_id`（数字 QQ 号） | `member_openid` / `user_openid` |
| 正文 | `message` 消息段数组 | `content` 纯文本 + `attachments` |
| 消息 id | `message_id`（数字） | `id`（字符串） |
| 昵称 | `sender.card` / `sender.nickname` | `author.username` |

插件不应该为每个协议写一遍解析。所以框架统一归一化成 **Envelope**。

---

## 2. Envelope 定义

```ts
export interface Envelope {
  /** 幂等键：同一条消息重复投递时用它去重 */
  key: string;
  /** 从哪条通道来的 */
  channel: 'onebot' | 'qq_official';
  /** 事件时间（毫秒） */
  at: number;

  /** 会话类型 */
  scene: 'group' | 'private' | 'channel';

  /** 收端数字群号（onebot 必有；official 侧靠映射补） */
  groupId?: number;
  /** 官方群 openid（official 必有；onebot 侧靠映射补） */
  groupOpenid?: string;

  /** 发送者数字 QQ 号（onebot 有） */
  userId?: number;
  /** 发送者 openid（official 有） */
  userOpenid?: string;
  /** 群名片/昵称，两侧尽力填 */
  nickname?: string;
  /** 群身份：owner / admin / member */
  role?: 'owner' | 'admin' | 'member';

  /** 触发这条事件的消息 id —— 被动回复要用 */
  triggerId?: string;
  /** 事件 id（官方用于响应按钮等事件） */
  eventId?: string;

  /** 正文，已剥掉 @ 标记并 trim */
  text: string;
  /** 原始消息段（onebot 的 message 数组），转发/渲染时用 */
  segments?: unknown[];
  /** 附件（图片、语音、文件） */
  attachments?: Array<{
    kind: 'image' | 'video' | 'voice' | 'file';
    url?: string;
    fileInfo?: string;
  }>;

  /** 是否 @ 了机器人 */
  mentionedBot?: boolean;
  /** 是不是机器人自己发的（回声抑制） */
  fromSelf?: boolean;
}
```

### 2.1 key 怎么算

```
onebot:        `ob:${post_type}:${message_id ?? event_id}`
qq_official:   `qo:${t}:${id}`
```

同一条消息可能被重复推送（官方明确说 `msg_id` 可能多次下发），所以**投递前必须查 key**。

---

## 3. 正文清洗规则

### 3.1 官方侧 @ 标记必须全局剥

这是实测踩过的坑：官方 `content` 里的 @ 标记**位置不固定**，只剥开头会漏。

```js
// 旧格式：<@32位openid>，位置不固定
// 实测三种：
//   "<@4D8F...> 你好呀"          ← 开头
//   " <@4D8F...> 肥鱼能咬吗"      ← 开头带前导空格
//   "那你看看这个是什么<@4D8F...> " ← 句尾！
const RE_AT_OLD = /<@!?[A-Za-z0-9_]+>/g;

// 新格式：<qqbot-at-user id="openid" />，目前只在发送侧见到，一并兼容
const RE_AT_NEW = /<qqbot-at-user[^>]*\/>/g;

function stripAt(s) {
  return s.replace(RE_AT_OLD, '').replace(RE_AT_NEW, '').trim();
}
```

漏掉的下场：指令匹配不上，回声里带一坨 openid。

### 3.2 OneBot 侧 @ 处理

OneBot 的 `message` 是段数组，`type: 'at'` 的段直接跳过；`raw_message` 里的 `[CQ:at,qq=xxx]` 用 `/\[CQ:[^\]]+\]/g` 剥。

判断「是否 @ 了机器人」：段里有 `type:'at'` 且 `data.qq === self_id`，或 `data.qq === 'all'`。

---

## 4. 投递协议

插件说「我要发这条」，框架决定「用什么方式发」。

### 4.1 投递请求

```ts
export interface DeliverRequest {
  /** 目标会话 */
  target: { groupId?: number; groupOpenid?: string; userOpenid?: string };
  /** 回复哪条消息（被动回复必需） */
  replyTo?: { triggerId?: string; eventId?: string };
  /** 内容 */
  message: OutboundMessage;
  /** 偏好：能被动就被动 */
  prefer?: 'passive' | 'active';
}

export type OutboundMessage =
  | { kind: 'text'; text: string }
  | { kind: 'markdown'; markdown: unknown }
  | { kind: 'image'; url?: string; fileInfo?: string }
  | { kind: 'buttons'; text: string; keyboard: Keyboard }
  | { kind: 'onebot-segments'; segments: unknown[] };
```

### 4.2 投递决策

```
1. 解析目标：groupId → groupOpenid（查 mapping）
   └─ 查不到 → 立刻失败 UNMAPPED_GROUP，告警，绝不猜

2. 判断被动窗口
   ├─ 有 replyTo.triggerId/eventId 且 距事件时间 < 窗口（群 60 分钟）
   │   └─ 且 该 triggerId 已用次数 < 上限（群 5 次 / 管理员 50 次）
   │       → mode = passive
   └─ 否则 → mode = active

3. 主动模式检查预算
   ├─ 本群今日已发 < 1000
   ├─ 本 Bot 当前 QPM < 60
   └─ 单关系 QPM < 20
   └─ 任一超限 → 排队或丢弃（按配置）

4. 按 OutboundMessage.kind 选 msg_type
   text     → msg_type=0
   markdown → msg_type=2
   image    → 先上传拿 file_info，再 msg_type=7
   buttons  → msg_type=2 + keyboard

5. 发请求，拿 msg_id
6. 记录：triggerId 的 msg_seq++、预算扣减、结果落日志
```

### 4.3 msg_seq 必须递增

官方规则：**相同的 `msg_id` + `msg_seq` 重复发送会失败**。

所以对一条 `msg_id` 回复多次，必须递增 `msg_seq`：

```ts
const seqMap = new Map<string, number>();   // triggerId → 已用到第几号

function nextSeq(triggerId: string): number {
  const cur = (seqMap.get(triggerId) ?? 0) + 1;
  seqMap.set(triggerId, cur);
  // 防无限增长：超过 200 个 key 时清最老的
  if (seqMap.size > 200) {
    const oldest = seqMap.keys().next().value;
    seqMap.delete(oldest);
  }
  return cur;
}
```

写死 `msg_seq: 1` 的后果：同一条消息第二次回复就发不出去。

---

## 5. 事件订阅与回调

### 5.1 收端要订阅的 OneBot 事件

| post_type | detail | 用途 |
|---|---|---|
| `message` | `group` | 主来源 |
| `message` | `private` | 私聊 |
| `message_sent` | — | 回声抑制 |
| `notice` | `group_increase` | **学 openid（手段 A）** |
| `notice` | `group_decrease` | 清理映射 |
| `meta_event` | `lifecycle` / `heartbeat` | 健康检查 |

### 5.2 官方侧要订阅的事件

| 事件 | Intent | 用途 |
|---|---|---|
| `GROUP_ADD_ROBOT` | `1<<25` | **学 openid（手段 A）** |
| `GROUP_DEL_ROBOT` | `1<<25` | 清理映射 |
| `GROUP_AT_MESSAGE_CREATE` | `1<<25` | 补学（手段 B）、接收指令 |
| `GROUP_MESSAGE_CREATE` | `1<<25` | 全量群消息（若权限允许） |
| `C2C_MESSAGE_CREATE` | `1<<25` | 私聊 |
| `INTERACTION_CREATE` | `1<<26` | 按钮点击 |

---

## 6. 按钮交互的特殊时序

按钮点击是**同步等待**的：官方要求 **3 秒内**响应 `PUT /interactions/{interaction_id}`，否则用户侧看到转圈然后失败。

所以：

```
收到 INTERACTION_CREATE
  ├─ 立刻回 200 ack（在 3 秒内）
  └─ 业务逻辑异步处理，处理完用普通发消息接口补结果
```

**绝对不能**在回调里做耗时操作（查数据库、画图、调外部 API）再响应。这是design约束，不是建议。

---

## 7. 回声抑制

两个通道都可能看到机器人自己发的消息：

- OneBot：`post_type === 'message_sent'`，或 `message` 里 `user_id === self_id`
- 官方：`author.bot === true`

统一在归一化时置 `fromSelf: true`，总线直接丢弃，不进插件。

不做这一步的后果：机器人和自己对话，无限循环。
