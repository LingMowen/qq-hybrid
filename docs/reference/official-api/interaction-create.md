# 互动事件 INTERACTION_CREATE

> 来源：<https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/interaction_create.html>
> 抓取时间：2026-12-11

## 一句话

用户与机器人的**一切非文本交互**（点按钮、点快捷菜单、点赞踩、清会话、切模型、授权等）都走这一个事件；
其中只有**消息按钮(11)** 和 **快捷菜单(12)** 需要在 3 秒内回执，其余类型**不需要也不能**回执。

## 事件标识

| 项 | 值 |
|---|---|
| 事件名 | `INTERACTION_CREATE` |
| Intent | `INTERACTION` = `1 << 26` |

## 事件体字段

| 字段 | 类型 | 描述 |
|---|---|---|
| `id` | string | 事件 ID。既是**被动消息**的 `event_id`，也是互动回执的 `interaction_id` |
| `type` | integer | 互动类型，见下表 |
| `scene` | string | `c2c`=单聊，`group`=群聊，`guild`=频道 |
| `chat_type` | integer | `0`=频道，`1`=群聊，`2`=单聊 |
| `timestamp` | string | RFC3339 |
| `guild_id` | string | 频道 OpenID（仅频道） |
| `channel_id` | string | 子频道 OpenID（仅频道） |
| `user_openid` | string | 用户 OpenID（**仅单聊**） |
| `group_openid` | string | 群 OpenID（**仅群聊**） |
| `group_member_openid` | string | 群成员 OpenID（**仅群聊**） |
| `data` | InteractionData | 互动数据 |
| `version` | integer | 默认 1 |
| `application_id` | string | 机器人 AppID |

### type 取值

| 值 | 含义 | 需回执 PUT /interactions/{id} |
|---|---|---|
| 11 | 消息按钮回调 `INLINE_KEYBOARD` | **是** |
| 12 | 单聊快捷菜单回调 `CALLBACK_COMMAND` | **是** |
| 13 | 消息反馈 `MESSAGE_FEEDBACK`（点赞/点踩） | 否 |
| 14 | 清空会话 | 否 |
| 15 | 故事集（进出） | 否 |
| 16 | 切换模型 | 否 |
| 18 | 用户授权 | 否 |
| 19 | 群授权 | 否 |

> 官方原话：仅 `type=11`（消息按钮）和 `type=12`（快捷菜单）需要调用 `PUT /interactions/{interaction_id}` 回应；
> 其他类型（消息反馈、清空会话、进出故事集、切换模型、授权等）**无需回应**。
> 同一 `interaction_id` 只能回应一次，超时后失效。

## InteractionData

| 字段 | 类型 | 描述 |
|---|---|---|
| `type` | integer | 与外层 `type` 同义 |
| `resolved` | InteractionResolved | 解析后的互动数据 |

## InteractionResolved

| 字段 | 类型 | 描述 |
|---|---|---|
| `button_data` | string | 按钮的 `action.data` 值（发消息时设置的）；消息反馈场景下为回调数据 |
| `button_id` | string | 按钮的 `id` 值 |
| `user_id` | string | 操作用户 ID（**仅频道场景**） |
| `feature_id` | string | 功能 ID（仅快捷菜单，管理端设置） |
| `message_id` | string | 被操作的消息 ID（频道为消息 OpenID；消息反馈为机器人消息 ID） |
| `feedback_opt` | string | `LIKE`=点赞，`UNLIKE`=点踩（仅 type=13） |
| `checked` | integer | 反馈是否选中（仅 type=13） |
| `action` | string | 操作类型（type=15：`ENTER_STORY`/`QUIT_STORY`；type=16：切换动作） |
| `message_scene` | {ext: []string} | 消息场景（仅 type=13），`ext` 是 `"k=v"` 列表，如 `disable_net_search=1` |
| `authorize_data` | {opt_scene, scope} | 授权数据（仅 18/19）。`opt_scene`: `setting`=资料页设置 / `dialog`=弹窗授权；`scope`: `c2c_push` / `group_push` |

## 事件示例（单聊按钮）

```json
{
  "application_id": "1904842048",
  "chat_type": 2,
  "data": {
    "resolved": { "button_data": "confirm:once", "button_id": "allow-once" },
    "type": 11
  },
  "id": "1b13d569-4610-4ab9-bc51-feecc5def6d4",
  "scene": "c2c",
  "timestamp": "2026-07-20T21:53:54+08:00",
  "type": 11,
  "user_openid": "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4",
  "version": 1
}
```

## 与本框架的关系

- **群聊场景**：点按钮的人只有 `group_member_openid`，没有 QQ 号。
  要落到「某个人」必须走 `mapping.userByOpenid()` 反查；查不到就只能以 openid 身份处理。
- **回执口径**：必须按 `type` 分流，不能见 `INTERACTION_CREATE` 就 PUT。
- **被动回复**：事件 `id` 可直接作为发消息的 `event_id`，在事件到达后尽快使用
  （2026-11-17 起被动回复有效期 60 分钟，但按钮回执仍是 3 秒硬限制）。

## 发送侧：Keyboard（配套能力）

发消息时 `keyboard` 字段决定按钮怎么画。结构（`send-group-message.md`）：

```
keyboard
├── id            string    平台预设键盘模板 ID（与 content 互斥）
└── content
    └── rows      []Row
        └── buttons  []Button
            ├── id            string   同一键盘内唯一
            ├── render_data   {label(≤10字), visited_label, style}
            ├── action        {type, permission, data, ...}
            └── group_id      string   同组内点一个，其余变灰（仅 action.type=1 有效）
```

### action.type

| 值 | 行为 |
|---|---|
| 0 | 跳转按钮：http 或小程序 |
| 1 | **回调按钮**：回调后台接口，`data` 传给后台 → 触发 `INTERACTION_CREATE` |
| 2 | **指令按钮**：自动在输入框插入 `@bot data` |

### action.permission.type

| 值 | 含义 |
|---|---|
| 0 | 指定用户（配 `specify_user_ids`） |
| 1 | 管理员 |
| 2 | 所有人 |

### render_data.style

| 值 | 外观 |
|---|---|
| 0 | 灰色线框 |
| 1 | 蓝色线框 |
| 3 | 白底红字 |
| 4 | 蓝底白字 |

### action 其他字段

- `click_limit`（已废弃）可点击次数，0=无限
- `unsupport_tips` 版本过低时的提示文案
- `enter` / `reply` 指令按钮可用：点后直接发送 / 带引用回复本消息（版本 8983+）
- `anchor` 仅指令按钮，设为 1 时点击唤起手Q选图器（手机端 8983+，桌面端不支持）
- `modal` 二次确认 `{content(≤40字，不能有URL), confirm_text(≤4字), cancel_text(≤4字)}`

### 相关错误码

| 码 | 含义 |
|---|---|
| 305007 | 键盘样式参数错误 |
| 304103 / 40034005 | 消息 ID 已过期，不能回复 |
| 40034025 / 40034026 | event_id 无效 / 已过期 |
| 40034027 | 该事件不支持回复消息 |
